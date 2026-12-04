// End-to-end: real browser, real local Worker. Three product shapes, a pre-order with advance, notify-me,
// and the admin smart upload form. Run with `npm run test:e2e`.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { launchBrowser, startServer } from './server.mjs';

let server;
let browser;

before(async () => { server = await startServer(); browser = await launchBrowser(); });
after(async () => { await browser?.close(); server?.stop(); });

// No ctx.route() here: Playwright request interception makes Chromium skip cross-document view transitions and report it
// as a page error. Fonts are self-hosted, so nothing external needs blocking.
async function phone() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return { ctx, page, errors };
}

async function waitFor(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 250))) { const v = fn(); if (v) return v; }
  throw new Error('timed out');
}

// The checkout is in Bangla: 1 name and mobile, 2 the address in the customer's own words (Bangla or English) and a
// note, 3 payment; the delivery-charge choices (each with its charge for this cart) sit in the order summary.
async function fillContact(page, number, name = 'Test Customer') {
  await page.waitForSelector('[data-co-lines] .co-line');
  await page.fill('input[name=phone]', number);
  await page.fill('input[name=name]', name);
}

async function chooseArea(page, name) {
  await page.click(`.area-option:has-text("${name}")`);
  await page.waitForFunction(n => !document.querySelector('[data-co-delivery]').hidden && document.querySelector('[data-co-delivery]').textContent.includes(n), name);
}

async function placeAndWait(page) {
  // The server silently rejects forms submitted within 3 seconds of the checkout session starting (bot check).
  await page.waitForFunction(() => performance.now() > 3500);
  await page.click('[data-place]');
  // Confirmation is a full navigation; the URL is enough to prove success. Waiting for `load`
  // can flake when a nonessential resource on the confirmation page is slow in CI.
  // Machine orders can spend longer in the local Worker while the order side effects flush on CI.
  await page.waitForURL(/\/order\/(AV|PRE)-\d{6}-\d{4}\?t=/, { waitUntil: 'domcontentloaded', timeout: 60000 });
  return decodeURIComponent(new URL(page.url()).pathname.split('/').pop());
}

describe('storefront checkout', () => {
  it('weighed food: 1kg patali gur, Bangla checkout, the area charge adds itself to the total, COD', async () => {
    const { ctx, page, errors } = await phone();
    await page.goto(`${server.base}/p/khejur-patali-gur`);
    await page.click('[data-pdp-form] label:has-text("1kg")');
    assert.match(await page.textContent('.pdp-price [data-price]'), /৳720/);
    assert.match(await page.textContent('[data-unit]'), /৳720 \/ kg/);
    await page.click('[data-pdp-form] [data-pdp-order]');
    await page.waitForURL(/\/checkout\?buy=/);
    await fillContact(page, '01710000001');
    // Everything the customer reads is Bangla; no landmark box, no district or postcode lookups.
    const legends = await page.$$eval('.co-step legend', l => l.map(x => x.textContent.replace(/^[০-৯]/, '')));
    assert.deepEqual(legends, ['আপনার তথ্য', 'ডেলিভারি ঠিকানা', 'পেমেন্ট']);
    assert.equal(await page.$('[name=landmark], [name=postcode], select[name=districtId], [name=email]'), null);
    assert.match(await page.textContent('.co-head'), /অর্ডার সম্পন্ন করুন.*নিরাপদ অর্ডার/s);
    assert.equal(await page.textContent('[data-delivery]'), 'এলাকা বেছে নিন');
    // Each area shows what delivery costs for this cart: a flat ৳70 inside Rajbari, whatever the weight (1.2kg packed here).
    await page.waitForFunction(() => /রাজবাড়ীর ভিতরে.*৳৭০/s.test(document.querySelector('.area-option').textContent));
    await chooseArea(page, 'রাজবাড়ীর ভিতরে');
    assert.equal(await page.textContent('[data-delivery]'), '৳70');
    assert.equal(await page.textContent('[data-total]'), '৳790');
    assert.match(await page.textContent('[data-co-delivery]'), /ডেলিভারি চার্জ \(রাজবাড়ীর ভিতরে\): ৳70 · সর্বমোট ৳790/);
    await page.fill('textarea[name=addressLine]', 'বাসা ৭, রোড ৩, পাংশা, রাজবাড়ী');
    await page.locator('textarea[name=addressLine]').blur();
    // Incomplete-order capture: one row for this checkout as soon as the phone is valid.
    // The row starts on the phone blur and fills in as the customer keeps typing (debounced).
    const [row] = await waitFor(() => { const r = server.sql("SELECT status, name, subtotal_paisa FROM abandoned_checkouts WHERE phone = '8801710000001' AND name IS NOT NULL"); return r.length ? r : null; });
    assert.deepEqual(row, { status: 'new', name: 'Test Customer', subtotal_paisa: 72000 });
    const orderNo = await placeAndWait(page);
    assert.match(await page.textContent('h1'), /Thank you, Test!/);
    assert.equal(server.sql("SELECT COUNT(*) AS n FROM abandoned_checkouts WHERE phone = '8801710000001'")[0].n, 1);
    assert.equal(server.sql("SELECT status FROM abandoned_checkouts WHERE phone = '8801710000001'")[0].status, 'converted');
    const [o] = server.sql(`SELECT total_paisa, delivery_charge_paisa, district_name, address_line FROM orders WHERE order_no = '${orderNo}'`);
    assert.deepEqual(o, { total_paisa: 79000, delivery_charge_paisa: 7000, district_name: 'Rajbari', address_line: 'বাসা ৭, রোড ৩, পাংশা, রাজবাড়ী' });
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  it('“Order on WhatsApp” writes the whole checkout as a Bangla message and tells the shop', async () => {
    const { ctx, page, errors } = await phone();
    await page.goto(`${server.base}/p/khejur-patali-gur`);
    await page.click('[data-pdp-form] label:has-text("1kg")');
    await page.click('[data-pdp-form] [data-pdp-order]');
    await page.waitForURL(/\/checkout\?buy=/);
    await fillContact(page, '01710000009', 'WhatsApp Buyer');
    await chooseArea(page, 'রাজবাড়ীর ভিতরে');
    await page.fill('textarea[name=addressLine]', 'বাসা ৯, পাংশা, রাজবাড়ী');
    await page.waitForFunction(() => performance.now() > 3500); // the checkout session is ready
    // Stay on the page (no WhatsApp here): the message is read from the link the tap leaves behind.
    await page.evaluate(() => document.querySelector('[data-wa-order]').addEventListener('click', e => e.preventDefault()));
    await page.click('[data-wa-order]');
    const href = await page.getAttribute('[data-wa-order]', 'href');
    assert.match(href, /^https:\/\/wa\.me\/8801700000000\?text=/);
    const text = decodeURIComponent(href.split('text=')[1]);
    for (const part of ['অর্ডার করতে চাই', 'Khejur Patali Gur', '× ১ = ৳৭২০', 'ডেলিভারি চার্জ* (রাজবাড়ীর ভিতরে): ৳৭০', 'সর্বমোট: ৳৭৯০', 'ক্যাশ অন ডেলিভারি', 'WhatsApp Buyer', '01710000009', 'বাসা ৯, পাংশা, রাজবাড়ী']) {
      assert.ok(text.includes(part), `message has ${part}:\n${text}`);
    }
    const [row] = await waitFor(() => { const r = server.sql("SELECT json_extract(source, '$.via') AS via FROM abandoned_checkouts WHERE phone = '8801710000009'"); return r.length && r[0].via ? r : null; });
    assert.equal(row.via, 'whatsapp');
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  it('clothing: size + colour on the product page, cart, then an English address outside Dhaka', async () => {
    const { ctx, page, errors } = await phone();
    await page.goto(`${server.base}/p/mens-cotton-panjabi`);
    await page.click('[data-pdp-form] label:has-text("XL")');
    await page.click('[data-pdp-form] label:has-text("Navy")');
    await page.click('[data-pdp-form] [data-pdp-add]');
    await page.waitForSelector('[data-toast]:not([hidden])');
    await page.goto(`${server.base}/cart`);
    await page.waitForSelector('.cart-line');
    assert.match(await page.textContent('.cart-line'), /XL · Navy/);
    await page.click('.cart-summary a:has-text("Checkout")');
    await fillContact(page, '01710000002');
    await chooseArea(page, 'রাজবাড়ীর বাইরে');
    await page.fill('textarea[name=addressLine]', 'Village Bashail, Kalihati, Tangail');
    const orderNo = await placeAndWait(page);
    const [item] = server.sql(`SELECT i.sku, i.variant_label FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.order_no = '${orderNo}'`);
    assert.deepEqual(item, { sku: 'CLO-PNJB-XL-NAVY-0006', variant_label: 'XL · Navy' });
    const [o] = server.sql(`SELECT district_name, upazila_name FROM orders WHERE order_no = '${orderNo}'`);
    assert.deepEqual(o, { district_name: 'Tangail', upazila_name: 'Kalihati' }); // read from the address, for the dashboard map
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('absvai.cart')).length), 0); // cart cleared
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  it('machine with model options: Order Now from the card option picker, Bangla messages for missing details', async () => {
    const { ctx, page, errors } = await phone();
    await page.goto(`${server.base}/c/sealers`);
    await page.click('[data-product="electronic-impulse-sealer-pfs"] [data-action="order"]');
    await page.waitForSelector('#pick-sheet:not([hidden]) [data-s-order]');
    await page.click('#pick-sheet label:has-text("300mm")');
    await page.click('#pick-sheet [data-s-order]');
    await page.waitForURL(/\/checkout\?buy=/);
    await page.waitForSelector('[data-co-lines] .co-line');
    await page.click('[data-place]');
    assert.equal(await page.textContent('[data-co-error]'), 'সঠিক মোবাইল নম্বর লিখুন, যেমন 01712345678।');
    await fillContact(page, '01710000003');
    await page.click('[data-place]');
    assert.equal(await page.textContent('[data-co-error]'), 'ডেলিভারি এলাকা বেছে নিন।');
    await chooseArea(page, 'রাজবাড়ীর বাইরে');
    assert.equal(await page.textContent('[data-delivery]'), 'ফ্রি'); // ৳1,850 is over the free-delivery threshold
    await page.click('[data-place]');
    assert.match(await page.textContent('[data-co-error]'), /পুরো ঠিকানা লিখুন/);
    await page.fill('textarea[name=addressLine]', 'Shop 4, Rail Road Market, Jashore');
    const orderNo = await placeAndWait(page);
    const [item] = server.sql(`SELECT i.sku FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.order_no = '${orderNo}'`);
    assert.equal(item.sku, 'MCH-SEAL-300MM-0002');
    assert.equal(server.sql(`SELECT district_name FROM orders WHERE order_no = '${orderNo}'`)[0].district_name, 'Jashore');
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  it('pre-order with an advance by bKash transaction ID', async () => {
    const { ctx, page, errors } = await phone();
    await page.goto(`${server.base}/p/himsagar-mango-pre-order`);
    assert.match(await page.textContent('[data-avail]'), /Pre-order · ships from 2027-05-25/);
    await page.click('[data-pdp-form] [data-pdp-order]');
    await fillContact(page, '01710000004');
    await chooseArea(page, 'রাজবাড়ীর বাইরে');
    await page.waitForSelector('[data-advance]:not([hidden])');
    assert.match(await page.textContent('[data-advance-title]'), /এই অর্ডারে ৳200 অ্যাডভান্স লাগবে/);
    assert.match(await page.textContent('[data-advance-reasons]'), /প্রি-অর্ডারের অ্যাডভান্স/);
    assert.equal(await page.isChecked('input[value=manual_mobile]'), true);
    assert.equal(await page.textContent('[data-place]'), 'প্রি-অর্ডার কনফার্ম করুন');
    await page.fill('textarea[name=addressLine]', 'মহল্লা বালিয়াডাঙ্গা, চাঁপাইনবাবগঞ্জ সদর');
    await page.fill('input[name=advanceTrxId]', 'BK7Q2M9X1Z');
    const orderNo = await placeAndWait(page);
    assert.match(orderNo, /^PRE-/);
    const [o] = server.sql(`SELECT advance_status, advance_amount_paisa, advance_trx_id FROM orders WHERE order_no = '${orderNo}'`);
    assert.deepEqual(o, { advance_status: 'submitted', advance_amount_paisa: 20000, advance_trx_id: 'BK7Q2M9X1Z' });
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  it('account: sign up with a password (no code), order with the details filled in, invoice, forgot password', async () => {
    const { ctx, page, errors } = await phone();
    await page.goto(`${server.base}/account?signup=1`);
    const f = '[data-acct-form="signup"]';
    await page.fill(`${f} input[name=name]`, 'Account Buyer');
    await page.fill(`${f} input[name=phone]`, '01710000006');
    await page.fill(`${f} input[name=email]`, 'buyer@example.com');
    await page.fill(`${f} input[name=password]`, 'gur-2026');
    await page.click(`${f} button[type=submit]`);
    await page.waitForSelector('.acct-head');
    assert.match(await page.textContent('.acct-head h1'), /Account Buyer/);
    await page.goto(`${server.base}/p/khejur-patali-gur`);
    await page.click('[data-pdp-form] [data-pdp-order]');
    await page.waitForURL(/\/checkout\?buy=/);
    await page.waitForFunction(() => document.querySelector('[name=phone]').value === '01710000006');
    assert.match(await page.textContent('[data-co-account]'), /buyer@example\.com/);
    await chooseArea(page, 'রাজবাড়ীর বাইরে');
    await page.fill('textarea[name=addressLine]', 'বাসা ৩, সদর, টাঙ্গাইল');
    const orderNo = await placeAndWait(page);
    assert.equal(server.sql(`SELECT customer_email FROM orders WHERE order_no = '${orderNo}'`)[0].customer_email, 'buyer@example.com');
    const invoice = await page.getAttribute('[data-invoice]', 'href');
    await page.goto(`${server.base}/account`);
    assert.match(await page.textContent('.acct-orders'), new RegExp(orderNo));
    await page.goto(`${server.base}${invoice}`);
    assert.match(await page.textContent('.sheet'), /অর্ডার রসিদ[\s\S]*Account Buyer[\s\S]*সর্বমোট/);
    // Sign out, then sign in with the mobile number; forgot password sets a new one with the emailed code.
    await page.goto(`${server.base}/account`);
    await page.click('[data-logout]');
    await page.waitForSelector('[data-acct-form="signin"]');
    await page.click('[data-forgot]');
    await page.fill('[data-acct-form="forgot"] input[name=email]', 'buyer@example.com');
    // Development has no Resend: the code comes back in the answer (live, it arrives by email).
    const [resp] = await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/account/reset-code')), page.click('[data-acct-form="forgot"] button[type=submit]')]);
    const { devCode } = await resp.json();
    assert.match(devCode, /^\d{6}$/);
    await page.fill('[data-acct-form="reset"] input[name=code]', devCode);
    await page.fill('[data-acct-form="reset"] input[name=password]', 'new-gur-27');
    await page.click('[data-acct-form="reset"] button[type=submit]');
    await page.waitForSelector('.acct-head');
    await page.click('[data-logout]');
    await page.waitForSelector('[data-acct-form="signin"]');
    await page.fill('[data-acct-form="signin"] input[name=login]', '01710000006');
    await page.fill('[data-acct-form="signin"] input[name=password]', 'new-gur-27');
    await page.click('[data-acct-form="signin"] button[type=submit]');
    await page.waitForSelector('.acct-head');
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  it('cards open their option picker at once, from the page itself (no request)', async () => {
    const { ctx, page, errors } = await phone();
    await page.goto(`${server.base}/c/sealers`);
    const requests = [];
    page.on('request', r => { if (r.url().includes('/api/catalog/products/')) requests.push(r.url()); });
    await page.click('[data-product="electronic-impulse-sealer-pfs"] [data-action="add"]');
    await page.waitForSelector('#pick-sheet:not([hidden]) label:has-text("300mm")', { timeout: 1000 });
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  it('out-of-season product: no buy buttons, Notify me works', async () => {
    const { ctx, page } = await phone();
    await page.goto(`${server.base}/p/langra-mango`);
    assert.equal(await page.isVisible('[data-pdp-form] [data-pdp-add]'), false);
    await page.fill('#notify-phone', '01710000005');
    await page.click('#notify button[type=submit]');
    await page.waitForFunction(() => /back in season/.test(document.querySelector('#notify [data-msg]').textContent));
    await ctx.close();
  });

  it('the announcement shows once on a phone (no duplicated marquee copy)', async () => {
    const { ctx, page, errors } = await phone();
    await page.goto(`${server.base}/`);
    await page.waitForSelector('.announce');
    // The markup keeps two spans (one is an aria-hidden scroll aid). On a phone exactly one must be visible —
    // the old mobile marquee showed both, so a short message like "অর্ডার করুন" appeared twice.
    const visible = await page.$$eval('.announce-track span', els => els.filter(e => getComputedStyle(e).display !== 'none').length);
    assert.equal(visible, 1);
    assert.ok((await page.textContent('.announce-track span:not([aria-hidden])')).trim().length > 0);
    assert.deepEqual(errors, []);
    await ctx.close();
  });
});

describe('admin smart upload form', () => {
  it('sets up the owner, adds a food product on one page, and only publishes it once best-before is filled in', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${server.base}/admin/`);
    await page.fill('input[name=token]', 'e2e-setup-token');
    await page.fill('input[name=name]', 'Owner');
    await page.fill('input[name=email]', 'owner@absvai.test');
    await page.fill('input[name=password]', 'correct-horse-42');
    await page.click('#auth button');
    await page.waitForSelector('.stages');
    // Simple menu by default, with charts on the overview.
    const menu = await page.$$eval('.nav a', a => a.map(x => x.textContent.trim()));
    assert.ok(menu.includes('Products') && menu.includes('Categories') && !menu.includes('Audit log'));
    await page.waitForSelector('#ch-sales svg');

    await page.goto(`${server.base}/admin/#/products?new=1`);
    await page.waitForSelector('.over #q-cat');
    await page.selectOption('.over #q-cat', { label: 'Organic & Seasonal Food' });
    await page.waitForSelector('.over [data-attr="weight"] .chip');
    await page.setInputFiles('.over #q-files', { name: 'honey.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') });
    await page.fill('.over #q-name', 'Sundarban Honey');
    await page.fill('.over #q-short', 'Raw mangrove honey from the Sundarbans.');
    await page.click('.over [data-attr="weight"] .chip[data-val="500g"]');
    await page.fill('.over [data-attr="weight"] [data-custom-in]', '750g'); // a weight that is not in the list
    await page.click('.over [data-attr="weight"] [data-custom]');
    assert.equal(await page.$$eval('.over tr[data-row]', r => r.length), 2);
    await page.fill('.over #q-same', '550');
    await page.click('.over #q-same-go');
    for (const i of [0, 1]) await page.fill(`.over tr[data-row] [data-r=stock] >> nth=${i}`, '10');
    await page.fill('.over #q-parcel', '700');
    await page.click('.over [name=q-dl][value=charge]'); // every product says how delivery works
    // Only the details food needs, never Size, Colour or Warranty.
    const asked = await page.$$eval('.over [data-spec]', x => x.map(i => i.dataset.spec));
    assert.deepEqual(asked.sort(), ['batch_no', 'best_before', 'ingredients', 'origin', 'storage']);
    await page.fill('.over [data-spec="origin"]', 'Sundarbans');
    await page.fill('.over [data-spec="batch_no"]', 'Batch S-1');
    await page.fill('.over [data-spec="ingredients"]', '100% raw honey');
    await page.fill('.over [data-spec="storage"]', 'Keep the lid closed.');

    await page.click('.over-foot #q-pub');
    await page.waitForFunction(() => /best-before/.test(document.getElementById('toast').textContent));
    assert.match(await page.textContent('#q-status'), /draft/);
    await page.fill('.over [data-spec="best_before"]', '2027-12-31');
    await page.click('.over-foot #q-pub');
    await page.waitForFunction(() => /published/.test(document.getElementById('q-status').textContent));

    const rows = server.sql("SELECT v.sku, v.price_paisa, v.packed_weight_grams FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.slug = 'sundarban-honey' ORDER BY v.sort_order");
    assert.equal(rows.length, 2);
    assert.match(rows[0].sku, /^ORG-SHNY-500G-\d{4}$/);
    assert.deepEqual(rows.map(r => [r.price_paisa, r.packed_weight_grams]), [[55000, 700], [55000, 700]]);
    const pdp = await (await fetch(`${server.base}/p/sundarban-honey`)).text();
    assert.match(pdp, /৳1,100 \/ kg/);
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  it('enters a Messenger order by hand, confirms, packs and sends it to the courier', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => d.accept('SF-E2E-12345'));
    await page.goto(`${server.base}/admin/`);
    await page.fill('input[name=email]', 'owner@absvai.test');
    await page.fill('input[name=password]', 'correct-horse-42');
    await page.click('#auth button');
    await page.waitForSelector('.stages');
    assert.equal(await page.$$eval('.stages .stage', s => s.length), 11); // 8 stages + on hold, returns to scan, incomplete

    await page.goto(`${server.base}/admin/#/manual`);
    await page.waitForSelector('#mo');
    await page.click('summary:has-text("Paste chat")');
    await page.fill('#chat', 'Customer: amar number 01799-887766, please send 1kg gur');
    await page.click('#find');
    await page.click('#found [data-ph="01799887766"]');
    assert.equal(await page.inputValue('input[name=phone]'), '01799887766');
    await page.fill('input[name=name]', 'Messenger Buyer');
    await page.selectOption('select[name=source]', 'messenger');
    await page.fill('#psearch', 'patali');
    await page.click('#presults .result:has-text("1kg")');
    await page.fill('input[name=postcode]', '1209');
    await page.waitForFunction(() => document.querySelector('select[name=districtId]').value !== '');
    await page.selectOption('select[name=upazilaId]', { label: 'Dhaka South City Corporation' });
    await page.fill('input[name=addressLine]', 'Flat 3B, Road 9, Dhanmondi');
    await page.waitForFunction(() => /Total ৳/.test(document.querySelector('#quote').textContent));
    await page.click('#place');
    await page.waitForURL(/#\/orders\/\d+$/);
    const id = Number(page.url().split('/').pop());
    const [o] = server.sql(`SELECT status, source, phone FROM orders WHERE id = ${id}`);
    assert.deepEqual(o, { status: 'new', source: 'messenger', phone: '8801799887766' });

    // Confirm via a logged call, then pack and hand to Steadfast from the order panel.
    await page.waitForSelector('.over #call-go');
    await page.selectOption('.over #call-out', 'confirmed');
    await page.click('.over #call-go');
    await page.waitForFunction(() => !document.querySelector('.over .notice') || !/Before confirming/.test(document.querySelector('.over').textContent));
    for (const to of ['confirmed', 'packed']) {
      await page.selectOption('.over #to', to);
      await page.click('.over #move');
      await page.waitForFunction(st => document.querySelector('.over-head h2').textContent.includes(st), to);
    }
    await page.selectOption('.over #to', 'in_courier');
    await page.selectOption('.over #courier', 'steadfast');
    await page.fill('.over #tracking', 'SF-E2E-12345');
    await page.click('.over #move');
    await page.waitForFunction(() => document.querySelector('.over-head h2').textContent.includes('in courier'));
    const [shipped] = server.sql(`SELECT status, courier, tracking_id, invoice_no IS NOT NULL AS invoiced FROM orders WHERE id = ${id}`);
    assert.deepEqual(shipped, { status: 'in_courier', courier: 'steadfast', tracking_id: 'SF-E2E-12345', invoiced: 1 });
    assert.deepEqual(server.sql(`SELECT kind FROM stock_movements WHERE order_id = ${id} ORDER BY id`).map(r => r.kind), ['reserve', 'sale']);
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  it('drafts the Bangla WhatsApp message for a new order, then edits the order: quantity and free delivery', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${server.base}/admin/`);
    await page.fill('input[name=email]', 'owner@absvai.test');
    await page.fill('input[name=password]', 'correct-horse-42');
    await page.click('#auth button');
    await page.waitForSelector('.stages');
    const [o] = server.sql("SELECT id, order_no, total_paisa FROM orders WHERE status = 'new' AND delivery_charge_paisa > 0 ORDER BY id LIMIT 1");
    await page.goto(`${server.base}/admin/#/orders/${o.id}`);
    await page.waitForSelector('.over .wa-card #wa-text');
    assert.match(await page.inputValue('#wa-text'), new RegExp(`আসসালামু আলাইকুম[\\s\\S]*আপনার অর্ডারটি আমরা পেয়েছি[\\s\\S]*${o.order_no}[\\s\\S]*"হ্যাঁ"`));
    assert.equal(await page.getAttribute('.wa-card [data-wa="verify"]', 'aria-pressed'), 'true');
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/admin-whatsapp.png`, fullPage: false });
    await page.click('.wa-card [data-wa="confirmed"]');
    assert.match(await page.inputValue('#wa-text'), /কনফার্ম হয়েছে/);
    await page.fill('#wa-text', `${await page.inputValue('#wa-text')}\nআজই পাঠাচ্ছি।`);
    await page.evaluate(() => document.querySelector('#wa-send').addEventListener('click', e => e.preventDefault()));
    await page.click('#wa-send');
    const href = await page.getAttribute('#wa-send', 'href');
    assert.match(href, /^https:\/\/wa\.me\/8801\d{9}\?text=/);
    assert.ok(decodeURIComponent(href.split('text=')[1]).endsWith('আজই পাঠাচ্ছি।'));
    await waitFor(() => server.sql(`SELECT 1 FROM order_events WHERE order_id = ${o.id} AND kind = 'whatsapp'`).length);

    await page.click('.over #edit-order');
    await page.waitForSelector('.over #ef [data-q="0"]');
    await page.fill('.over [data-q="0"]', '2');
    await page.dispatchEvent('.over [data-q="0"]', 'change');
    await page.check('.over #efree');
    await page.waitForFunction(() => /New total/.test(document.querySelector('#esum').textContent));
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/admin-edit.png` });
    await page.click('.over-foot #esave');
    await page.waitForFunction(() => /Saved: /.test(document.getElementById('toast').textContent));
    const [after] = server.sql(`SELECT delivery_charge_paisa, (SELECT qty FROM order_items WHERE order_id = ${o.id} ORDER BY id LIMIT 1) AS qty FROM orders WHERE id = ${o.id}`);
    assert.deepEqual(after, { delivery_charge_paisa: 0, qty: 2 });
    // The order panel shows the edit in its history and the message follows the new total.
    await page.waitForFunction(() => /Edited/.test(document.querySelector('.over .timeline').textContent));
    assert.match(await page.inputValue('#wa-text'), /ফ্রি/);
    assert.deepEqual(errors, []);
    await ctx.close();
  });
});

describe('admin Website & banners page', () => {
  // Regression: a missing mount point (e.g. the Second banner card) once made bannerEditor crash the whole page.
  // All three banner editors, the food-business band and Save must render, with no page error.
  it('renders all three banner editors, the food-business band and Save', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${server.base}/admin/`);
    await page.fill('input[name=email]', 'owner@absvai.test');
    await page.fill('input[name=password]', 'correct-horse-42');
    await page.click('#auth button');
    await page.waitForSelector('.stages');

    await page.goto(`${server.base}/admin/#/website`);
    assert.match(await page.textContent('.page-head h1'), /Website & banners/);
    // Each banner editor mounts and draws into its own list (a banner card, or the "+ Add" button when empty) —
    // proving none got a null element and crashed. The demo seed ships a second banner, so #bn-promo shows a card.
    await page.waitForSelector('#bn-home .bn-card, #bn-home .bn-add');
    await page.waitForSelector('#bn-pop .bn-card, #bn-pop .bn-add');
    await page.waitForSelector('#bn-promo .bn-card, #bn-promo .bn-add'); // the Second banner card that had gone missing
    // The "For small food businesses" band and the Save button are there too.
    assert.ok(await page.$('#biz-on'));
    assert.ok(await page.$('#biz-kicker'));
    assert.ok(await page.$('#save'));
    assert.deepEqual(errors, []);
    await ctx.close();
  });
});
