import type { Env } from '../env';

export type PurchaseOrder = {
  outbox_id: number;
  event_id: string;
  order_id: number;
  order_no: string;
  phone: string;
  total_paisa: number;
  confirmed_at: string | null;
  created_at: string;
  utm: string;
  attempts: number;
};
export type PurchaseItem = { sku: string; qty: number; line_total_paisa: number };

export async function metaPixelId(env: Env): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'pixel_id' AND is_secret = 0").first<{ value: string }>();
  return row?.value && /^\d{10,20}$/.test(row.value) ? row.value : null;
}

export async function dueMetaPurchases(env: Env, now: string, limit: number): Promise<PurchaseOrder[]> {
  return (await env.DB.prepare(
    `SELECT q.id AS outbox_id, q.event_id, o.id AS order_id, o.order_no, o.phone, o.total_paisa,
            o.confirmed_at, o.created_at, o.utm, q.attempts
       FROM meta_purchase_outbox q JOIN orders o ON o.id = q.order_id
      WHERE ((q.status = 'pending' AND q.next_attempt_at <= ?) OR (q.status = 'sending' AND q.lease_until <= ?)) AND o.is_test = 0
        AND o.source IN ('web','landing')
      ORDER BY q.id LIMIT ?`,
  ).bind(now, now, limit).all<PurchaseOrder>()).results;
}

export async function claimMetaPurchase(env: Env, id: number, now: string, leaseUntil: string): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE meta_purchase_outbox SET status = 'sending', attempts = attempts + 1, lease_until = ?
      WHERE id = ? AND ((status = 'pending' AND next_attempt_at <= ?) OR (status = 'sending' AND lease_until <= ?))`,
  ).bind(leaseUntil, id, now, now).run();
  return (result.meta.changes ?? 0) > 0;
}

export async function metaPurchaseItems(env: Env, orderId: number): Promise<PurchaseItem[]> {
  return (await env.DB.prepare('SELECT sku, qty, line_total_paisa FROM order_items WHERE order_id = ? ORDER BY id').bind(orderId).all<PurchaseItem>()).results;
}

export async function failMetaPurchase(env: Env, id: number, error: string): Promise<void> {
  await env.DB.prepare("UPDATE meta_purchase_outbox SET status = 'failed', lease_until = NULL, last_error = ? WHERE id = ? AND status = 'sending'")
    .bind(error, id).run();
}

export async function markMetaPurchaseSent(env: Env, id: number, sentAt: string): Promise<void> {
  await env.DB.prepare("UPDATE meta_purchase_outbox SET status = 'sent', sent_at = ?, lease_until = NULL, last_error = NULL WHERE id = ? AND status = 'sending'")
    .bind(sentAt, id).run();
}

export async function retryMetaPurchase(env: Env, id: number, nextAttemptAt: string, error: string, terminal: boolean): Promise<void> {
  await env.DB.prepare(
    `UPDATE meta_purchase_outbox SET status = ?, next_attempt_at = ?, lease_until = NULL, last_error = ? WHERE id = ? AND status = 'sending'`,
  ).bind(terminal ? 'failed' : 'pending', nextAttemptAt, error, id).run();
}
