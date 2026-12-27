import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmLater, sendHeld, heldSweep } from './oc-later.js';

/* just enough of the orders / messages tables for these queries */
function fakeDb(order, inbound = false) {
  const run = (sql, a) => {
    if (sql.startsWith('UPDATE orders SET oc_later=?')) { if (a[1] !== order.order_id) return null; order.oc_later = a[0]; return { order_id: order.order_id }; }
    if (sql.startsWith('UPDATE orders SET oc_later=NULL')) { if (!order.oc_later) return null; order.oc_later = null; return { order_id: order.order_id }; }
    if (sql.startsWith('SELECT order_name')) return order.oc_later ? { ...order } : null;
    if (sql.startsWith('SELECT 1 AS x FROM messages')) return inbound ? { x: 1 } : null;
    if (sql.startsWith('SELECT order_id, oc_later')) return order.oc_later ? [{ ...order }] : [];
    throw new Error('query? ' + sql);
  };
  return { prepare: (sql) => ({ bind: (...a) => ({ first: async () => run(sql, a), all: async () => ({ results: run(sql, a) }) }) }) };
}
const mk = (x = {}) => ({ order_id: '1', order_name: '#1', status: 'placed', converted_at: null, oc_later: null, ...x });
const args = { to: '9999999999', vars: { name: 'A' }, orderId: '1', orderName: '#1' };

test('held for a minute, then sent exactly once', async () => {
  const o = mk(), env = { DB: fakeDb(o) }, sent = []; const fire = async (_e, k, a) => { sent.push([k, a.orderName]); return { ok: true }; };
  assert.equal((await confirmLater(env, 'cod_placed', args, { timer: false })).later, true);
  const at = JSON.parse(o.oc_later).at;
  assert.equal((await heldSweep(env, { t: at - 10, fire })).sent, 0);
  assert.equal((await heldSweep(env, { t: at + 21, fire })).sent, 1);
  assert.equal((await sendHeld(env, '1', { fire })).skipped, 'gone');
  assert.deepEqual(sent, [['cod_placed', '#1']]);
});
test('nothing for a cancelled, paid or answered order', async () => {
  for (const [x, inbound] of [[{ status: 'cancelled' }], [{ converted_at: 5 }], [{}, true]]) {
    const o = mk(x), env = { DB: fakeDb(o, inbound) }; await confirmLater(env, 'cod_placed', args, { timer: false });
    const r = await sendHeld(env, '1', { fire: async () => assert.fail('sent') }); assert.ok(r.skipped); assert.equal(o.oc_later, null);
  }
});
