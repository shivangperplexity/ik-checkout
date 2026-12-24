import test from 'node:test';
import assert from 'node:assert/strict';
import { arrange, bigFirst } from './merch.js';

test('earners lead, every 4th is a slow seller (rotating), sold out last', () => {
  const p = (id, score, available = true) => ({ id, score, available });
  const list = [p('a', 900), p('b', 800), p('c', 700), p('d', 600), p('e', 0), p('f', 0), p('g', 0), p('h', 0), p('i', 0), p('x', 999, false)];
  const r = arrange(list, { seed: 0 });
  assert.deepEqual(r.slice(0, 4), ['a', 'b', 'c', 'e']);
  assert.equal(r[r.length - 1], 'x');
  assert.equal(r.length, list.length);
  assert.notDeepEqual(arrange(list, { seed: 1 }).slice(0, 4), r.slice(0, 4));     /* a different slow seller tomorrow */
  assert.deepEqual(arrange(list, { mix: false }).slice(0, 4), ['a', 'b', 'c', 'd']);
});

test('big designs lead with a small one in every row, new ones early, sold out last, nothing lost', () => {
  const list = [];
  for (let i = 0; i < 30; i++) list.push({ id: 'B' + i, price: 777, score: 1000 - i });
  for (let i = 0; i < 70; i++) list.push({ id: 's' + i, price: 444, score: 5000 - i });
  list.push({ id: 'sNew', price: 444, score: 0, fresh: true }, { id: 'Bout', price: 999, score: 9999, available: false });
  const r = bigFirst(list, { seed: 3 }), rows = (n) => Array.from({ length: n }, (_, k) => r.slice(k * 3, k * 3 + 3));
  for (const row of rows(8)) assert.equal(row.filter((x) => x[0] === 'B').length, 2);
  assert.deepEqual(rows(3).map((x) => x.map((y) => y[0]).join('')), ['BBs', 'BsB', 'sBB']);
  assert.equal(r[0], 'B0'); assert.equal(r[2], 's0'); assert.ok(r.indexOf('sNew') < 6);
  assert.equal(r[24][0], 'B'); assert.equal(r[25][0], 's');
  assert.equal(r[r.length - 1], 'Bout');
  assert.equal(new Set(r).size, list.length);
  assert.deepEqual(bigFirst([{ id: 'a', price: 444, score: 1 }, { id: 'b', price: 444, score: 2 }]), ['b', 'a']);
});
