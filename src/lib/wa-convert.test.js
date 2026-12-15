import test from 'node:test';
import assert from 'node:assert/strict';
import { convertCfg, discountOrder, payKey, parseKey } from './wa-convert.js';

test('settings: dashboard wins, legacy env still works, values clamped', () => {
  assert.deepEqual(convertCfg({ SETTINGS: { convert: { mode: 'on', pct: 90, delay_min: -5, hours: 500, match: true, window_min: 0, gateway: 'payu', bonus_rs: 0 } } }),
    { mode: 'on', pct: 50, delay_min: 1, hours: 72, minutes: 30, template: 'cod_prepaid_offer_v3', match: true, window_min: 0, bonus_rs: 0, tiers: [[0, 10], [500, 15]], gateway: 'payu', after_confirm: true });
  /* Dec 2026 defaults: 60 min after the order, 2 h Razorpay link, checkout tier + ₹20 */
  const d = convertCfg({ SETTINGS: { convert: { mode: 'on' } } });
  assert.deepEqual([d.delay_min, d.window_min, d.bonus_rs, d.match, d.gateway], [60, 120, 20, 'tier', 'rzp_link']);
  assert.equal(convertCfg({ SETTINGS: { convert: { mode: 'on', minutes: 2 } } }).minutes, 5);
  assert.equal(convertCfg({ SETTINGS: { convert: { mode: 'on', minutes: 45 } } }).minutes, 45);
  assert.equal(convertCfg({}).mode, 'off');
  const legacy = convertCfg({ COD_CONVERT_HOURS: '6', COD_CONVERT_DISCOUNT: '10' });
  assert.deepEqual([legacy.mode, legacy.pct, legacy.delay_min, legacy.minutes], ['legacy', 10, 360, 720]);
});

test('pay key: signed, tamper-proof', async () => {
  const env = { ADMIN_TOKEN: 'x' };
  const k = await payKey(env, '123');
  assert.match(k, /^123-[a-f0-9]{12}$/);
  assert.equal(await parseKey(env, k), '123');
  assert.equal(await parseKey(env, k.replace('123-', '124-')), null);
  assert.equal(await parseKey(env, 'junk'), null);
});

/* Shopify order edit stand-in: a fixed discount takes its amount off (per line), a percent takes pct of the line */
function shopify(lines, total, { fixedPerUnit = false } = {}) {
  const st = { committed: null, begins: 0 };
  globalThis.fetch = async (url, init) => {
    const { query: q, variables: v } = JSON.parse(init.body);
    const ok = (d) => new Response(JSON.stringify({ data: d }));
    if (/orderEditBegin/.test(q)) { st.begins++; st.off = 0; return ok({ orderEditBegin: { calculatedOrder: { id: 'C', totalOutstandingSet: { shopMoney: { amount: String(total) } }, lineItems: { nodes: lines.map((l) => ({ id: l.id, quantity: l.q, discountedUnitPriceSet: { shopMoney: { amount: String(l.p) } } })) } }, userErrors: [] } }); }
    if (/orderEditAddLineItemDiscount/.test(q)) {
      const l = lines.find((x) => x.id === v.li);
      st.off += v.d.fixedValue ? Number(v.d.fixedValue.amount) * (fixedPerUnit ? l.q : 1) : (l.p * l.q * v.d.percentValue) / 100;
      return ok({ orderEditAddLineItemDiscount: { calculatedOrder: { id: 'C', totalOutstandingSet: { shopMoney: { amount: String(Math.round((total - st.off) * 100) / 100) } } }, userErrors: [] } });
    }
    if (/orderEditCommit/.test(q)) { st.committed = st.off; return ok({ orderEditCommit: { order: { id: 'o' }, userErrors: [] } }); }
    return ok({});
  };
  return st;
}
const env = { SHOP_DOMAIN: 'x.myshopify.com', SHOPIFY_ADMIN_TOKEN: 't' };

test('Shopify gets exactly what was paid: fixed amount on one line', async () => {
  const st = shopify([{ id: 'a', q: 1, p: 399 }, { id: 'b', q: 1, p: 499 }], 499);
  const r = await discountOrder(env, '1', { pct: 20, paidPaise: 39900, note: 'n' });
  assert.equal(r.edited, true); assert.equal(st.committed, 100);
});

test('a multi-quantity line whose fixed discount Shopify applies per unit', async () => {
  const st = shopify([{ id: 'a', q: 2, p: 399 }], 399, { fixedPerUnit: true });
  await discountOrder(env, '1', { pct: 20, paidPaise: 31900, note: 'n' });
  assert.equal(st.committed, 80);
});

test('never commits an edit whose total would not match the payment', async () => {
  const st = shopify([{ id: 'a', q: 3, p: 133 }], 399, { fixedPerUnit: true });
  await assert.rejects(discountOrder(env, '1', { pct: 10, paidPaise: 29900, note: 'n' }), /could not make Shopify's total match/);
  assert.equal(st.committed, null);
});

test('tier: 10% below ₹500, 15% from ₹500 (on the products)', async () => {
  const { tierPct } = await import('./convert-cfg.js');
  assert.equal(tierPct(undefined, 49999), 10);
  assert.equal(tierPct(undefined, 50000), 15);
  assert.equal(tierPct([[0, 10], [500, 15]], 109800), 15);
});

test('rzp link return signature: link_id|reference_id|status|payment_id', async () => {
  const { rzpLinkSignatureOk } = await import('./razorpay.js');
  const env = { SETTINGS: { pay: { rzp_key_id: 'rzp_test_x', rzp_key_secret: 'sec' } } };
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode('sec'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode('plink_1|IKL1|paid|pay_1')))].map((b) => b.toString(16).padStart(2, '0')).join('');
  assert.equal(await rzpLinkSignatureOk(env, { linkId: 'plink_1', referenceId: 'IKL1', status: 'paid', paymentId: 'pay_1', signature: sig }), true);
  assert.equal(await rzpLinkSignatureOk(env, { linkId: 'plink_1', referenceId: 'IKL1', status: 'paid', paymentId: 'pay_2', signature: sig }), false);
});
