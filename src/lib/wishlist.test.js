import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanItems, okDate, designsText, wishTick, istDay } from './wishlist.js';

test('cleanItems keeps only safe fields, no duplicates', () => {
  const out = cleanItems([
    { v: '123', t: ' Spider  Tattoo ', img: 'https://cdn.shopify.com/a.png', u: '/products/spider' },
    { v: '123', t: 'dup' },
    { v: 'x9', t: 'Lion', img: 'https://evil.example/x.png', u: 'https://evil.example' },
    { v: '', t: 'none' },
  ]);
  assert.deepEqual(out, [
    { v: '123', t: 'Spider Tattoo', img: 'https://cdn.shopify.com/a.png', u: '/products/spider' },
    { v: '9', t: 'Lion', img: '', u: '' },
  ]);
});

test('okDate: tomorrow to 120 days ahead, real dates only', () => {
  assert.equal(okDate('2026-12-23', '2026-12-22'), true);
  assert.equal(okDate('2026-12-22', '2026-12-22'), false);
  assert.equal(okDate('2026-02-30', '2026-01-01'), false);
  assert.equal(okDate('2027-06-30', '2026-12-22'), false);
  assert.equal(okDate('x', '2026-12-22'), false);
});

test('designsText shortens long lists', () => {
  assert.equal(designsText([{ t: 'A Tattoo' }, { t: 'B' }]), 'A, B');
  assert.equal(designsText([{ t: 'A' }, { t: 'B' }, { t: 'C' }, { t: 'D' }, { t: 'E' }]), 'A, B, C and 2 more');
});

function fakeDb(rows, { ordered = false } = {}) {
  const st = { rows };
  return {
    st,
    prepare(sql) {
      let args = [];
      const o = {
        bind(...a) { args = a; return o; },
        async run() {
          if (/^UPDATE wish_reminders SET result=/.test(sql)) { const r = st.rows.find((x) => x.phone === args[1]); r.result = args[0]; }
          if (/SET sent_at=NULL/.test(sql)) { const r = st.rows.find((x) => x.phone === args[0]); r.sent_at = null; }
          return {};
        },
        async first() {
          if (/RETURNING phone/.test(sql)) { const r = st.rows.find((x) => x.phone === args[1] && !x.sent_at); if (!r) return null; r.sent_at = args[0]; return { phone: r.phone }; }
          if (/FROM orders/.test(sql)) return ordered ? { x: 1 } : null;
          return null;
        },
        async all() { return { results: st.rows.filter((x) => x.status === 'on' && !x.sent_at && x.remind_on <= args[0]) }; },
      };
      return o;
    },
  };
}
const ts10 = Date.parse('2026-12-27T05:00:00Z') / 1000; /* 10:30 IST */

test('wishTick sends a due reminder once, with the list and key', async () => {
  const rows = [{ phone: '9987453483', status: 'on', sent_at: null, remind_on: '2026-12-27', wkey: 'abc123def', updated_at: 1, items: JSON.stringify([{ v: '1', t: 'Spider Tattoo', img: 'https://cdn.shopify.com/s.png' }, { v: '2', t: 'Lion' }]) }];
  const env = { DB: fakeDb(rows) };
  const calls = [];
  const send = async (a) => { calls.push(a); return { ok: true }; };
  const r1 = await wishTick(env, { send, ts: ts10 });
  const r2 = await wishTick(env, { send, ts: ts10 + 300 });
  assert.equal(r1.sent, 1);
  assert.equal(r2.due, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].vars, { designs: 'Spider, Lion', count: '2 designs', wkey: 'abc123def', image: 'https://cdn.shopify.com/s.png' });
});

test('wishTick waits for 10 am, skips after an order, retries a deferred send', async () => {
  const mk = () => [{ phone: '9000000001', status: 'on', sent_at: null, remind_on: '2026-12-27', wkey: 'k1k1k1k1', updated_at: 1, items: '[{"v":"1","t":"A"}]' }];
  const early = Date.parse('2026-12-27T03:00:00Z') / 1000; /* 8:30 IST */
  assert.equal((await wishTick({ DB: fakeDb(mk()) }, { send: async () => ({ ok: true }), ts: early })).skipped, 'hours');
  const db = fakeDb(mk(), { ordered: true });
  const r = await wishTick({ DB: db }, { send: async () => ({ ok: true }), ts: ts10 });
  assert.equal(r.skipped, 1); assert.match(db.st.rows[0].result, /ordered/);
  const db2 = fakeDb(mk());
  await wishTick({ DB: db2 }, { send: async () => ({ ok: false, deferred: true }), ts: ts10 });
  assert.equal(db2.st.rows[0].sent_at, null);
});

test('istDay is the Indian date', () => {
  assert.equal(istDay(Date.parse('2026-12-26T19:00:00Z') / 1000), '2026-12-27');
});
