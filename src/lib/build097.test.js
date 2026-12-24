import test from 'node:test';
import assert from 'node:assert/strict';
import { noFullCod } from './app.js';
import { handleConvertApi, payKey } from './wa-convert.js';

test('full Cash on Delivery is off in the over-70% RTO states; Settings can change the list or switch it off', () => {
  const l = noFullCod({});
  for (const s of ['UK', 'AP', 'JK', 'BR', 'KA', 'OR', 'RJ', 'TS']) assert.ok(l.includes(s), s);
  for (const s of ['MH', 'KL', 'MP', 'DL', 'SK']) assert.ok(!l.includes(s), s);
  assert.deepEqual(noFullCod({ SETTINGS: { checkout: { no_full_cod: 'ka, tn' } } }), ['KA', 'TN']);
  assert.deepEqual(noFullCod({ SETTINGS: { checkout: { no_full_cod: '' } } }), []);
});

test('pay online from the track page: Razorpay opens for the checkout\'s own online price and the payment lands once', async () => {
  const row = { order_id: '123456789', order_name: '#1', method: 'cod', status: 'placed', phone: '9876543210', first_name: 'A', total_paise: 82800, advance_paise: 0 };
  const made = [];
  const DB = { prepare(sql) { let a = []; const q = { bind(...x) { a = x; return q; },
    async first() { if (/FROM settings/.test(sql)) return null; if (/^SELECT \* FROM orders/.test(sql)) return { ...row }; if (/SET converted_at=/.test(sql)) { if (row.converted_at) return null; row.converted_at = a[0]; row.paid_paise = a[1]; return { order_id: row.order_id }; } return null; },
    async all() { return { results: /FROM settings/.test(sql) ? [{ k: 'convert', v: JSON.stringify({ mode: 'off', match: true }) }] : [] }; },
    async run() { if (/SET convert_txnid=/.test(sql)) [row.convert_txnid, row.convert_pct, row.convert_payable_paise, row.convert_started_at] = a; return {}; } }; return q; } };
  const env = { DB, ADMIN_TOKEN: 'x', ADMIN_SECRET: 's', SHOP_DOMAIN: 'x.myshopify.com', SHOPIFY_ADMIN_TOKEN: 't', RAZORPAY_KEY_ID: 'rzp_test_1', RAZORPAY_KEY_SECRET: 'sec' };
  const money = (n) => ({ shopMoney: { amount: String(n) } });
  globalThis.fetch = async (url, init = {}) => {
    const J = (d) => new Response(JSON.stringify(d));
    if (/api\.razorpay\.com/.test(url)) {
      if (init.method === 'POST' && /\/orders$/.test(url)) { const b = JSON.parse(init.body); made.push(b); return J({ id: 'order_1', amount: b.amount, receipt: b.receipt }); }
      if (/payments/.test(url)) return J({ items: [{ id: 'pay_1', status: 'captured', amount: 69900 }] });
      if (/receipt=/.test(url)) return J({ items: [{ id: 'order_1', created_at: 1 }] });
      return J({ id: 'order_1', amount: 69900, receipt: 'IKR-123456789' });
    }
    return J({ data: { order: { id: 'o', name: '#1', displayFinancialStatus: 'PENDING', displayFulfillmentStatus: 'UNFULFILLED', totalOutstandingSet: money(828), currentTotalPriceSet: money(828), currentSubtotalPriceSet: money(777),
      shippingLines: { nodes: [{ title: 'Shipping fee', originalPriceSet: money(51) }] }, lineItems: { nodes: [] } } } });
  };
  const k = await payKey(env, row.order_id), call = (b) => handleConvertApi(new Request('https://a/api/convert', { method: 'POST', body: JSON.stringify({ k, ...b }) }), env, { waitUntil() {} });
  const i = await call({ op: 'info' }); assert.equal(i.state, 'open'); assert.equal(i.total, 82800);
  const s = await call({ op: 'start' });
  assert.ok(s.checkout, JSON.stringify(s)); assert.equal(made[0].receipt, 'IKR-123456789'); assert.equal(made[0].amount, s.payable); assert.equal(s.payable, 69900); assert.equal(s.payu, undefined);
  const crypto = await import('node:crypto'); const sig = crypto.createHmac('sha256', 'sec').update('order_1|pay_1').digest('hex');
  assert.equal((await call({ op: 'paid', razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', razorpay_signature: 'bad' })).state, 'failed');
  assert.equal((await call({ op: 'paid', razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', razorpay_signature: sig })).state, 'paid');
  assert.equal(row.paid_paise, 69900);
  assert.equal((await call({ op: 'paid', razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', razorpay_signature: sig })).state, 'paid');
});

test('Partial COD: free delivery, no COD fee, and no 10% off (that is for full online payment)', async () => {
  const { priceParts, quoteBoth, pricingCfg } = await import('./pricing.js');
  const cfg = pricingCfg({ SETTINGS: { checkout: { cod_fee: 51 } } }, { pv: 2 }), lines = [{ unit: 44400, qty: 1, productType: 'x' }], q = quoteBoth(lines, cfg);
  assert.deepEqual([q.prepaid.total, priceParts(lines, cfg).total, q.cod.total], [39400, 44400, 49500]);
});

test('checkout steps go to Meta from the server too: known steps only, clean fields, ids of the browser event', async () => {
  const { pxStep } = await import('./app.js');
  const { sendPurchase } = await import('./meta.js');
  const e = await pxStep({}, { n: 'InitiateCheckout', id: 'ic_12345678', v: 444, c: [{ id: 123, quantity: 1, item_price: 444 }, { id: 'x' }], a: { sid: 'abcdef123456', fbp: 'fb.1.1700000000000.123', fbc: 'javascript:1' }, b: { phone: '98765 43210', name: 'Asha R Nair', state: 'Kerala', pincode: '682001' }, u: 'https://www.inkkulture.in/x' }, { ip: '1.2.3.4', ua: 'Safari' });
  assert.deepEqual([e.contents.length, e.fbp, e.fbc, e.phone, e.firstName, e.lastName, e.stateCode], [1, 'fb.1.1700000000000.123', undefined, '9876543210', 'Asha', 'R Nair', 'KL']);
  assert.equal(await pxStep({}, { n: 'Purchase', id: 'ic_12345678', v: 1 }), null);
  let sent; globalThis.fetch = async (u, i) => { sent = JSON.parse(i.body).data[0]; return new Response('{"events_received":1}'); };
  assert.equal((await sendPurchase({ META_PIXEL_ID: '1', META_CAPI_TOKEN: 't' }, e)).ok, true);
  assert.equal(sent.event_name, 'InitiateCheckout'); assert.equal(sent.event_id, 'ic_12345678'); assert.equal(sent.user_data.external_id.length, 2);
  assert.deepEqual(sent.custom_data.content_ids, ['123']); assert.equal(sent.custom_data.value, 444); assert.equal(sent.user_data.client_ip_address, '1.2.3.4');
});

test('Razorpay webhook: reachable without an Origin header, let in by its signature only', async () => {
  const { handle } = await import('./app.js'); const crypto = await import('node:crypto');
  const DB = { prepare(sql) { const q = { bind: () => q, first: async () => null, run: async () => ({}), all: async () => ({ results: /FROM settings/.test(sql) ? [{ k: 'pay', v: JSON.stringify({ rzp_webhook_secret: 'whsec-test' }) }] : [] }) }; return q; } };
  const env = { DB, STORE_ORIGINS: 'https://www.inkkulture.in' }, body = JSON.stringify({ event: 'payment.failed' }), sig = crypto.createHmac('sha256', 'whsec-test').update(body).digest('hex');
  const call = (h) => handle(new Request('https://app.inkkulture.in/api/rzp/webhook', { method: 'POST', body, headers: h }), env, { waitUntil() {} });
  assert.equal((await call({ 'X-Razorpay-Signature': sig })).status, 200);
  assert.equal((await call({ 'X-Razorpay-Signature': 'nope' })).status, 401);
  assert.equal((await call({})).status, 401);
});
