import type { Env } from '../env';
import {
  claimMetaPurchase,
  dueMetaPurchases,
  failMetaPurchase,
  markMetaPurchaseSent,
  metaPixelId,
  metaPurchaseItems,
  retryMetaPurchase,
} from '../repo/meta-capi';
import { getSecret } from '../repo/settings';

const MAX_EVENT_AGE_SECONDS = 7 * 24 * 60 * 60;
const MAX_ATTEMPTS = 8;
const API_VERSION = 'v27.0';

function safeCookie(value: unknown, type: 'fbp' | 'fbc'): string | null {
  if (typeof value !== 'string' || value.length > 500) return null;
  const pattern = type === 'fbp' ? /^fb\.\d+\.\d{10,16}\.\d{1,30}$/ : /^fb\.\d+\.\d{10,16}\.[A-Za-z0-9._-]{1,300}$/;
  return pattern.test(value) ? value : null;
}

function normalizePhone(phone: string): string | null {
  const digits = phone.replace(/\D/g, '').replace(/^0+/, '');
  return /^8801[3-9]\d{8}$/.test(digits) ? digits : null;
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function parseAttribution(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Send only events atomically queued for genuine web/landing orders at first confirmation. */
export async function flushMetaPurchaseOutbox(env: Env, limit = 10, now = new Date()): Promise<number> {
  const pixel = await metaPixelId(env);
  if (!pixel) return 0;
  const token = await getSecret(env, 'capi_access_token');
  if (!token) return 0;

  const nowIso = now.toISOString();
  const due = await dueMetaPurchases(env, nowIso, Math.max(1, Math.min(limit, 50)));
  let sent = 0;
  for (const order of due) {
    const leaseUntil = new Date(now.getTime() + 5 * 60_000).toISOString();
    if (!await claimMetaPurchase(env, order.outbox_id, nowIso, leaseUntil)) continue;
    const happenedAt = order.confirmed_at ?? order.created_at;
    const eventTime = Math.floor(Date.parse(happenedAt) / 1000);
    if (!Number.isFinite(eventTime) || eventTime > Math.floor(now.getTime() / 1000) || Math.floor(now.getTime() / 1000) - eventTime > MAX_EVENT_AGE_SECONDS) {
      await failMetaPurchase(env, order.outbox_id, 'Confirmation outside accepted event window');
      continue;
    }
    const phone = normalizePhone(order.phone);
    if (!phone) {
      await failMetaPurchase(env, order.outbox_id, 'Order phone could not be normalized for matching');
      continue;
    }
    try {
      const attribution = parseAttribution(order.utm);
      const userData: Record<string, unknown> = { ph: [await sha256(phone)] };
      const fbp = safeCookie(attribution.fbp, 'fbp');
      const fbc = safeCookie(attribution.fbc, 'fbc');
      if (fbp) userData.fbp = fbp;
      if (fbc) userData.fbc = fbc;
      const items = await metaPurchaseItems(env, order.order_id);
      const contents = items.map(item => ({ id: String(item.sku), quantity: Number(item.qty), item_price: Number(item.line_total_paisa) / 100 / Math.max(1, Number(item.qty)) }));
      const site = env.SITE_URL.replace(/\/$/, '');
      const event = {
        event_name: 'Purchase',
        event_time: eventTime,
        event_id: order.event_id,
        event_source_url: `${site}/checkout`,
        action_source: 'website',
        user_data: userData,
        custom_data: {
          currency: 'BDT',
          value: Number(order.total_paisa) / 100,
          order_id: order.order_no,
          content_type: 'product',
          content_ids: contents.map(item => item.id),
          contents,
          num_items: contents.reduce((sum, item) => sum + item.quantity, 0),
        },
      };
      const endpoint = `https://graph.facebook.com/${API_VERSION}/${pixel}/events?access_token=${encodeURIComponent(token)}`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [event] }),
      });
      const result = await response.json().catch(() => null) as { events_received?: number; error?: unknown } | null;
      if (!response.ok || result?.error || result?.events_received !== 1) {
        throw new Error(`Meta API rejected event (HTTP ${response.status})`);
      }
      await markMetaPurchaseSent(env, order.outbox_id, nowIso);
      sent++;
    } catch (error) {
      const nextAttempt = Number(order.attempts ?? 0) + 1;
      const terminal = nextAttempt >= MAX_ATTEMPTS;
      const delayMinutes = Math.min(360, 5 * (2 ** Math.min(nextAttempt - 1, 6)));
      const retryAt = new Date(now.getTime() + delayMinutes * 60_000).toISOString();
      const safeError = error instanceof Error ? error.message.slice(0, 240) : 'Meta API request failed';
      await retryMetaPurchase(env, order.outbox_id, retryAt, safeError, terminal);
      console.warn('Meta Purchase delivery failed', { orderId: order.order_no, attempt: nextAttempt, terminal, error: safeError });
    }
  }
  return sent;
}
