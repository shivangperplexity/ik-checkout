import test from 'node:test';
import assert from 'node:assert/strict';
import { ofdAgain } from './ofd-again.js';
const T = Math.floor(Date.parse('2026-12-29T16:10:00+05:30') / 1000);
function env0() {
  const rows = [{ order_id: '1', order_name: '#1', sent: JSON.stringify({ picked: 5, ofd: ['2026-12-28', '2026-12-29'] }) }, { order_id: '2', order_name: '#2', sent: JSON.stringify({ ofd: ['2026-12-28'] }) }];
  return { rows, DB: { prepare: (q) => ({ bind: (...a) => ({ all: async () => ({ results: rows.map((r) => ({ ...r })) }), run: async () => { assert.match(q, /^UPDATE ship_track/); rows.find((r) => r.order_id === a[1]).sent = a[0]; } }) }) } };
}
test('only parcels already told today, once a day, earlier days kept', async () => {
  const e = env0(), used = new Set(); const claim = async (_e, k) => (used.has(k) ? false : (used.add(k), true));
  assert.deepEqual((await ofdAgain(e, { dry: true, t: T, claim })).again, ['#1']);
  assert.equal(used.size, 0);
  assert.deepEqual((await ofdAgain(e, { t: T, claim })).again, ['#1']);
  assert.deepEqual(JSON.parse(e.rows[0].sent), { picked: 5, ofd: ['2026-12-28'] });
  e.rows[0].sent = JSON.stringify({ ofd: ['2026-12-29'] });          /* the message went out again */
  assert.deepEqual((await ofdAgain(e, { t: T, claim })).again, []);
  assert.equal((await ofdAgain(e, { t: T + 5 * 3600, claim })).skipped, 'only 8 am to 8 pm');
});
