import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { seal, open, packKeys, takeKeys, KEYS, HOST_ONLY } from './env-move.js';
const OLD = 'postgresql://u:old-secret-pass@ep-a-pooler.neon.tech/db?sslmode=require', OLD2 = 'postgresql://u:old-secret-pass@ep-a.neon.tech/db', OWN = 'postgresql://v:own-secret-pass@dpg-x/db';

test('sealed keys open only with the same database password', () => {
  const s = seal({ WA_TOKEN: 'abc123xyz' }, OLD);
  assert.ok(!s.includes('abc123xyz') && !Buffer.from(s, 'base64').toString('latin1').includes('abc123xyz'));
  assert.deepEqual(open(s, OLD2), { WA_TOKEN: 'abc123xyz' });
  assert.throws(() => open(s, OWN));
  assert.throws(() => seal({}, 'postgresql://u@h/db'));
});

test('only the old production host packs, once', async () => {
  const rows = []; let wrote = 0;
  const DB = { prepare: (q) => { let a = []; const st = { bind: (...x) => { a = x; return st; }, run: async () => { if (/^INSERT/.test(q)) { rows.push(a); wrote++; } }, first: async () => (rows[0] ? { id: 1 } : null) }; return st; } };
  const env = { DB, DATABASE_URL: OLD, WA_TOKEN: 't1', AGENT_KEY: 'k', NOT_LISTED: 'x' };
  assert.equal((await packKeys({ ...env, DATABASE_URL: OWN })).skipped, 'not the old host');
  assert.equal((await packKeys({ ...env, VERCEL_ENV: 'preview' })).skipped, 'not the old host');
  assert.equal((await packKeys({ ...env, OLD_DATABASE_URL: OLD })).skipped, 'not the old host');
  assert.deepEqual(await packKeys(env), { packed: 2 }); assert.equal((await packKeys(env)).skipped, 'done'); assert.equal(wrote, 1);
  assert.deepEqual(open(rows[0][0], OLD), { AGENT_KEY: 'k', WA_TOKEN: 't1' });
});

test('the new host takes them, then keeps its own copy', async () => {
  const db = { [OLD]: seal({ ADMIN_TOKEN: 'real', WA_TOKEN: 't' }, OLD) };
  const query = async (url, sql, p) => { if (/^INSERT/.test(sql)) { db[url] = p[0]; return []; } if (/^UPDATE/.test(sql)) { db[url] = ''; return []; } if (/^SELECT/.test(sql)) return db[url] ? [{ v: db[url] }] : []; return []; };
  const env = { DATABASE_URL: OWN, OLD_DATABASE_URL: OLD, ADMIN_TOKEN: 'generated' };
  assert.deepEqual(await takeKeys(env, query), { from: 'old host', keys: 2 }); assert.equal(env.ADMIN_TOKEN, 'real'); assert.equal(db[OLD], '');
  assert.equal((await takeKeys({ DATABASE_URL: 'postgresql://z:third-pass-xx@h/db', OLD_DATABASE_URL: OLD }, query)).keys, 0);
  delete db[OLD]; const later = { DATABASE_URL: OWN };
  assert.deepEqual(await takeKeys(later, query), { from: 'own database', keys: 2 }); assert.equal(later.WA_TOKEN, 't');
});

test('every setting the code reads is moved, or is host-only on purpose', () => {
  const root = new URL('../', import.meta.url).pathname, seen = new Set();
  const walk = (d) => { for (const n of readdirSync(d)) { if (n === 'node_modules' || n === 'public' || n === 'host' || n === 'tools') continue; const p = d + '/' + n; if (statSync(p).isDirectory()) walk(p); else if (/\.js$/.test(n) && !/\.test\.js$/.test(n)) for (const m of readFileSync(p, 'utf8').matchAll(/\benv\??\.([A-Z][A-Z0-9_]{2,})/g)) seen.add(m[1]); } };
  walk(root);
  const left = [...seen].filter((k) => !KEYS.includes(k) && !HOST_ONLY.includes(k) && !['SETTINGS', 'NODE_ENV', 'PORT'].includes(k));
  assert.deepEqual(left, []);
});
