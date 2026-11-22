import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './env';

let t: TestEnv;
const originalFetch = globalThis.fetch;
const metaRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
const ids: Record<string, number> = {};

beforeAll(async () => {
  t = await createTestEnv();
  const one = async (sql: string, ...p: unknown[]) => (await t.sql<{ id: number }>(sql, ...p))[0].id;
  ids.division = await one("SELECT id FROM geo_divisions WHERE name = 'Dhaka'");
  ids.district = await one("SELECT id FROM geo_districts WHERE name = 'Gazipur'");
  ids.upazila = await one('SELECT id FROM geo_upazilas WHERE district_id = ? ORDER BY id LIMIT 1', ids.district);
  ids.variant = await one("SELECT id FROM product_variants WHERE is_active = 1 AND stock > 5 ORDER BY id LIMIT 1");
  await t.adminJson('/settings', 'PUT', { pixel_id: '1873650957106332', capi_access_token: 'local-test-token-never-sent-to-meta' });
  // This fake endpoint exists only in the test process. No test data can reach Meta.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://graph.facebook.com/')) {
      metaRequests.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ events_received: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
});

afterAll(async () => { globalThis.fetch = originalFetch; await t?.dispose(); });

async function createOrder(phone: string, utm: Record<string, string> = {}) {
  const s = await t.checkoutSession();
  const r = await t.json('/api/checkout/place', {
    method: 'POST', headers: { cookie: s.cookie, 'cf-connecting-ip': '10.8.0.1' },
    body: { phone, name: 'Test Buyer', paymentMethod: 'cod', lines: [{ variantId: ids.variant, qty: 1 }], token: s.token, divisionId: ids.division, districtId: ids.district, upazilaId: ids.upazila, addressLine: 'House 3, Road 8, Gazipur', utm },
  });
  expect(r.status).toBe(201);
  return r.body as { orderId: number; orderNo: string };
}

async function confirm(orderId: number) {
  const result = await t.adminJson(`/orders/${orderId}/status`, 'POST', { to: 'confirmed' });
  expect(result.status).toBe(200);
  await t.settle();
}

describe('Meta Purchase CAPI outbox', () => {
  it('sends only once for a real confirmed web order, with order data and hashed phone', async () => {
    const order = await createOrder('01711111111', {
      fbp: 'fb.1.1720000000000.12345',
      fbc: 'fb.1.1720000000000.real-click-id',
    });
    await confirm(order.orderId);
    expect((await t.adminJson(`/orders/${order.orderId}/status`, 'POST', { to: 'confirmed' })).status).toBe(409);
    await t.settle();

    expect(metaRequests).toHaveLength(1);
    const event = (metaRequests[0].body.data as Array<Record<string, any>>)[0];
    expect(event).toMatchObject({ event_name: 'Purchase', event_id: order.orderNo, action_source: 'website', event_source_url: 'https://absvai.test/checkout' });
    expect(event.custom_data).toMatchObject({ currency: 'BDT', order_id: order.orderNo, value: expect.any(Number) });
    expect(event.user_data).toMatchObject({
      ph: [createHash('sha256').update('8801711111111').digest('hex')],
      fbp: 'fb.1.1720000000000.12345',
      fbc: 'fb.1.1720000000000.real-click-id',
    });
    expect(new URL(metaRequests[0].url).searchParams.get('access_token')).toBe('local-test-token-never-sent-to-meta');
    expect(JSON.stringify(metaRequests[0].body)).not.toContain('local-test-token-never-sent-to-meta');
    expect(await t.sql('SELECT id FROM meta_purchase_outbox WHERE order_id = ?', order.orderId)).toHaveLength(1);
  });

  it('does not queue or send Purchase for an order explicitly marked as test data', async () => {
    const order = await createOrder('01711111112');
    await t.sql('UPDATE orders SET is_test = 1 WHERE id = ?', order.orderId);
    const before = metaRequests.length;
    await confirm(order.orderId);
    expect(metaRequests).toHaveLength(before);
    expect(await t.sql('SELECT id FROM meta_purchase_outbox WHERE order_id = ?', order.orderId)).toHaveLength(0);
  });

  it('does not queue or send website Purchase for a staff-entered WhatsApp order', async () => {
    const order = await createOrder('01711111113');
    await t.sql("UPDATE orders SET source = 'whatsapp' WHERE id = ?", order.orderId);
    const before = metaRequests.length;
    await confirm(order.orderId);
    expect(metaRequests).toHaveLength(before);
    expect(await t.sql('SELECT id FROM meta_purchase_outbox WHERE order_id = ?', order.orderId)).toHaveLength(0);
  });
});
