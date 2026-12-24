import test from 'node:test';
import assert from 'node:assert/strict';
const calls = []; let refuse = false;
globalThis.fetch = async (u, i) => { calls.push({ u: String(u), b: i?.body ? JSON.parse(i.body) : null }); const own = /graph\.facebook/.test(u); return new Response(JSON.stringify(own && refuse ? { error: { message: 'no' } } : own ? { messages: [{ id: 'wamid.1' }] } : { result: true, id: 'ik1' }), { status: own && refuse ? 400 : 200 }); };
const I = await import('./interakt.js');
const URL_ = 'https://graph.facebook.com/v21.0/140/messages';
const send = (name, type = 'template') => { calls.length = 0; return fetch(URL_, { method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', to: '919999999999', type, ...(type === 'text' ? { text: { body: 'x' } } : { template: { name, language: { code: 'en' }, components: [] } }) }) }); };
test('approved in our own account: Meta, billed to it; the rest: Interakt', async () => {
  I.configureInterakt({ wa: { transport: 'interakt', interakt_key: 'k', own_account: '1102439876092212', own_ready: ['a'] } });
  await send('a'); assert.equal(calls.length, 1); assert.match(calls[0].u, /graph/); assert.equal(calls[0].b.messaging_account_id, '1102439876092212');
  await send('b'); assert.equal(calls.length, 1); assert.match(calls[0].u, /interakt/);
  await send('', 'text'); assert.match(calls[0].u, /graph/); assert.equal(calls[0].b.messaging_account_id, undefined);
});
test('refused at once by Meta: goes out once through Interakt', async () => {
  refuse = true; const r = await send('a'); refuse = false;
  assert.deepEqual(calls.map((c) => /interakt/.test(c.u)), [false, true]); assert.equal(r.status, 200);
});
test('switched off: exactly as before', async () => {
  I.configureInterakt({ wa: { transport: 'interakt', interakt_key: 'k', own_ready: ['a'] } });
  await send('a'); assert.equal(calls.length, 1); assert.match(calls[0].u, /interakt/);
});
test('Interakt gone: own account alone', async () => {
  I.configureInterakt({ wa: { transport: 'meta', own_account: '1102439876092212', own_ready: ['a'] } });
  await send('a'); assert.equal(calls[0].b.messaging_account_id, '1102439876092212'); await send('b'); assert.match(calls[0].u, /graph/); assert.equal(calls[0].b.messaging_account_id, '1102439876092212');
  await send('', 'text'); assert.match(calls[0].u, /graph/); assert.equal(calls[0].b.messaging_account_id, '1102439876092212');
  calls.length = 0; await fetch(URL_, { method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: 'x' }) }); assert.equal(calls[0].b.messaging_account_id, undefined);
});
