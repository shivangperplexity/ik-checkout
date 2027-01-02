import test from 'node:test';
import assert from 'node:assert/strict';
import { whyNot, couponPrice, couponOffer, HOLD } from './coupons.js';
import { quoteRef } from './referral.js';
import { quoteBoth, pricingCfg } from './pricing.js';

const T = 1_800_000_000;
test('coupon: one paid order only, held for the same shopper', () => {
  assert.equal(whyNot({ status: 'active' }, {}, T), '');
  assert.match(whyNot({ status: 'used' }, { phone: '9876543210' }, T), /already been used/);
  const held = { status: 'held', phone: '9876543210', sid: 's1', held_at: T - 60 };
  assert.equal(whyNot(held, { phone: '9876543210' }, T), '');
  assert.equal(whyNot(held, { sid: 's1' }, T), '');
  assert.match(whyNot(held, { phone: '9000000000', sid: 's2' }, T), /another order/);
  assert.equal(whyNot({ ...held, held_at: T - HOLD - 1 }, {}, T), '');
  assert.match(whyNot(null, {}, T), /not valid/);
});

test('coupon: 25% takes the place of the 10%, online only', async () => {
  const lines = [{ unit: 44900, qty: 2, productType: 'Semi-Permanent Tattoo' }];
  const q = quoteBoth(lines, pricingCfg({}, { pv: 2 }));
  const env = { DB: { prepare: () => ({ bind: (c) => ({ first: async () => (c === 'INK25ABCDEF' ? { code: c, pct: 25, status: 'active' } : c === 'INK25USEDXX' ? { code: c, pct: 25, status: 'used' } : null) }) }) } };
  const r = await quoteRef(env, q, { ref: 'ink25 abcdef' });
  assert.equal(r.prepaid.prepaid, 0);
  assert.equal(r.prepaid.ref, 11200);
  assert.equal(r.prepaid.total, 44900 - 11200);
  assert.deepEqual(r.cod, q.cod);
  assert.deepEqual(r.ref, { code: 'INK25ABCDEF', name: '', amount: 11200, kind: 'coupon', pct: 25 });
  const u = await quoteRef(env, q, { ref: 'INK25USEDXX' });
  assert.equal(u.prepaid.total, q.prepaid.total);
  assert.match(u.ref_why, /already been used/);
  assert.equal(await couponOffer(env, 'RIYA123'), null);
});

test('coupon: never worse than the usual online discount', () => {
  assert.equal(couponPrice({ afterBogo: 15000, prepaid: 5000, total: 10000 }, 25).total, 10000);
});
