import test from 'node:test';
import assert from 'node:assert/strict';
/* its own file: settings are cached per process */

test('Razorpay webhook: reachable without an Origin header, let in by its signature only', async () => {
  const { handle } = await import('./app.js'); const crypto = await import('node:crypto');
  const DB = { prepare(sql) { const q = { bind: () => q, first: async () => null, run: async () => ({}), all: async () => ({ results: /FROM settings/.test(sql) ? [{ k: 'pay', v: JSON.stringify({ rzp_webhook_secret: 'whsec-test' }) }] : [] }) }; return q; } };
  const env = { DB, STORE_ORIGINS: 'https://www.inkkulture.in' }, body = JSON.stringify({ event: 'payment.failed' }), sig = crypto.createHmac('sha256', 'whsec-test').update(body).digest('hex');
  const call = (h) => handle(new Request('https://app.inkkulture.in/api/rzp/webhook', { method: 'POST', body, headers: h }), env, { waitUntil() {} });
  assert.equal((await call({ 'X-Razorpay-Signature': sig })).status, 200);
  assert.equal((await call({ 'X-Razorpay-Signature': 'nope' })).status, 401);
  assert.equal((await call({})).status, 401);
});
