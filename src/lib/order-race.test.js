import test from 'node:test';
import assert from 'node:assert/strict';
import { handle, saveOrder } from './app.js';
import { healMethod } from './shopify-import.js';

/* 25 Dec 2026, #3647: "Pay online" tapped 2 seconds after "Cash on delivery" while that order was still being made. */
test('two taps of one checkout: the second is told to wait, and the slot is free again afterwards', async () => {
  const once = new Set(), log = []; let hold, held = new Promise((r) => { hold = r; });
  const DB = { prepare(sql) { let a = []; const q = { bind: (...x) => { a = x; return q; }, all: async () => ({ results: [] }), run: async () => { if (/^DELETE FROM msg_once/.test(sql)) once.delete(a[0]); return {}; },
    first: async () => {
      if (/INTO rl/.test(sql)) return { n: 1 };
      if (/INTO msg_once/.test(sql)) { if (once.has(a[0])) return null; once.add(a[0]); log.push(a[0]); return { k: a[0] }; }
      if (/FROM msg_once/.test(sql)) return once.has(a[0]) ? { at: 1 } : null;
      if (/SELECT \* FROM orders WHERE idem/.test(sql)) { await held; return { idem: 'i1', status: 'placed', method: 'cod', order_name: '#1', phone: '9', total_paise: 1 }; }
      return null;
    } }; return q; } };
  const env = { DB, STORE_URL: 'https://www.inkkulture.in', STORE_ORIGINS: 'https://www.inkkulture.in' };
  const call = async (method) => (await handle(new Request('https://a/api/order', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://www.inkkulture.in' }, body: JSON.stringify({ idem: 'i1', method, lines: [] }) }), env)).json();
  const first = call('cod'); await new Promise((r) => setTimeout(r, 30));
  const second = await call('prepaid'); assert.equal(second.ok, false); assert.equal(second.busy, true);
  hold(); assert.equal((await first).orderName, '#1'); assert.equal(once.size, 0);
  assert.equal((await call('prepaid')).orderName, '#1', 'afterwards the same checkout answers with the order that exists'); assert.ok(log.every((k) => k === 'order:i1'));
});
test('a later try replaces how they pay, address and items; "waiting for payment" never overwrites a real order', async () => {
  let sql = ''; const DB = { prepare(s) { if (/INTO orders/.test(s)) sql = s; const q = { bind: () => q, run: async () => ({}), first: async () => null }; return q; } };
  await saveOrder({ DB }, { idem: 'i', a: {}, buyer: { state: 'Kerala' }, contents: [], method: 'cod' }, null, 'placed');
  for (const c of ['method', 'phone', 'email', 'pincode', 'city', 'state_code', 'contents_json']) assert.match(sql, new RegExp(`${c}=excluded\\.${c}`));
  assert.match(sql, /WHERE orders\.order_id IS NULL OR excluded\.order_id IS NOT NULL/);
});
test('our row says prepaid, Shopify says COD with nothing received: corrected; paid and converted orders are not touched', async () => {
  const hit = []; const env = { DB: { prepare: (s) => ({ bind: (id) => ({ first: async () => { hit.push([s, id]); return { order_name: '#3647' }; } }) }) } };
  const o = { name: '#3647', legacyResourceId: '1', displayFinancialStatus: 'PENDING', totalReceivedSet: { shopMoney: { amount: '0.0' } } };
  assert.equal(await healMethod(env, o, ['cod', 'ik-checkout']), true); assert.match(hit[0][0], /method='prepaid' AND converted_at IS NULL AND COALESCE\(advance_paise,0\)=0/);
  assert.equal(await healMethod(env, { ...o, displayFinancialStatus: 'PAID' }, ['cod']), false); assert.equal(await healMethod(env, o, ['prepaid']), false);
  assert.equal(await healMethod(env, { ...o, cancelledAt: 'x' }, ['cod']), false); assert.equal(hit.length, 1);
});
