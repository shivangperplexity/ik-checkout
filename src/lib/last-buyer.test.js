import test from 'node:test';
import assert from 'node:assert/strict';
import { splitAddress, lastBuyer } from './last-buyer.js';

test('an order address goes back into the three boxes', () => {
  assert.deepEqual(splitAddress('B-302, Sai Residency, Sector 19, Kamothe', 'Near Hanuman Mandir'), { house: 'B-302, Sai Residency', area: 'Sector 19, Kamothe', landmark: 'Near Hanuman Mandir' });
  assert.deepEqual(splitAddress('12 Sai Apartment, MG Road Shivaji Nagar, Near School'), { house: '12 Sai Apartment', area: 'MG Road Shivaji Nagar', landmark: 'Near School' });
  assert.deepEqual(splitAddress('9-587/96/07 Anand checkpost colony'), { house: '9-587/96/07', area: 'Anand checkpost colony', landmark: '' });
  assert.deepEqual(splitAddress('', ''), { house: '', area: '', landmark: '' });
  const all = 'Flat 4, Green Park, Lane 7, Baner Road, Opp D-Mart, Pune'; const r = splitAddress(all);
  assert.equal([r.house, r.area, r.landmark].join(', '), all);
});

test('last address: only for a number with a real order', async () => {
  const env = (row) => ({ DB: { prepare: () => ({ bind: () => ({ first: async () => row }) }) } });
  assert.equal(await lastBuyer(env(null), '9876543210'), null);
  assert.equal(await lastBuyer(env({ order_id: '1' }), '12345'), null);
  const b = await lastBuyer(env({ order_id: '1', first_name: 'Rahul', city: 'Panvel' }), '9876543210', async () => ({ email: 'r@x.in', address: { name: 'Rahul Sharma', address1: 'B-302, Sai Residency, Sector 19', address2: 'Near Mandir', city: 'Navi Mumbai', zip: '410209' } }));
  assert.equal(b.name, 'Rahul Sharma'); assert.equal(b.pincode, '410209'); assert.equal(b.house, 'B-302, Sai Residency'); assert.equal(b.landmark, 'Near Mandir');
});
