import test from 'node:test';
import assert from 'node:assert/strict';
import { moved } from './hook-move.js';
test('only addresses on the old host move, path and query stay', () => {
  assert.equal(moved('https://ik-checkout.vercel.app/api/wa/webhook', 'https://app.inkkulture.in'), 'https://app.inkkulture.in/api/wa/webhook');
  assert.equal(moved('https://ik-checkout.vercel.app/api/x?k=1', 'https://app.inkkulture.in/'), 'https://app.inkkulture.in/api/x?k=1');
  assert.equal(moved('https://api.interakt.ai/hook', 'https://app.inkkulture.in'), null);
  assert.equal(moved('', 'https://app.inkkulture.in'), null);
});
