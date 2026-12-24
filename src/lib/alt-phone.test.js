import test from 'node:test';
import assert from 'node:assert/strict';
import { withAltPhone, ALT_PHONE_KEY } from './shopify.js';

const addr = { name: 'Rahul Sharma', address1: 'B-302, Sai Residency', address2: 'Near Hanuman Mandir', phone: '+919876543210' };
const attr = (v) => [{ key: 'Checkout', value: 'x' }, { key: ALT_PHONE_KEY, value: v }];

test('the second number goes on address line 2, once', () => {
  const a = withAltPhone(addr, attr('9123456780'));
  assert.equal(a.address2, 'Near Hanuman Mandir, Alt no. 9123456780');
  assert.equal(a.phone, addr.phone);
  assert.equal(withAltPhone(a, attr('9123456780')).address2, a.address2);
  assert.equal(withAltPhone({ ...addr, address2: '' }, attr('9123456780')).address2, 'Alt no. 9123456780');
  assert.ok(withAltPhone({ ...addr, address2: 'x'.repeat(300) }, attr('9123456780')).address2.length <= 250);
});

test('no number, a wrong one, or the main number again: address unchanged', () => {
  for (const x of [null, [], attr(''), attr('12345'), attr('+91 98765 43210')]) assert.equal(withAltPhone(addr, x), addr);
});
