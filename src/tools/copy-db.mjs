// Copies the whole database to another Postgres: tables, data, keys, indexes, counters. The source is only read.
//   OLD_DATABASE_URL=... DATABASE_URL=... node tools/copy-db.mjs          (stops if the target already has orders)
//   ... --replace                                                          (empties the target first; for the final copy)
import pg from 'pg';
import copy from 'pg-copy-streams';
import { pipeline } from 'node:stream/promises';

const from = process.env.OLD_DATABASE_URL, to = process.env.DATABASE_URL, replace = process.argv.includes('--replace');
if (!from || !to) throw new Error('set OLD_DATABASE_URL and DATABASE_URL');
if (from === to) throw new Error('both addresses are the same');
const a = new pg.Client({ connectionString: from }), b = new pg.Client({ connectionString: to });
await a.connect(); await b.connect();
const qi = (s) => '"' + String(s).replace(/"/g, '""') + '"';
await a.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
const tables = (await a.query("SELECT c.oid, c.relname t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY 2")).rows;
const has = (await b.query("SELECT to_regclass('public.orders') r")).rows[0].r;
if (has && !replace && Number((await b.query('SELECT count(*) n FROM orders')).rows[0].n) > 0) { console.error('The target already has orders. Use --replace to overwrite it.'); process.exit(1); }
try {
  /* the old copy goes first, on its own: keeping both until the end could fill the small disk */
  await b.query('BEGIN'); await b.query('DROP SCHEMA public CASCADE'); await b.query('CREATE SCHEMA public'); await b.query('COMMIT');
  await b.query('BEGIN');
  for (const x of (await a.query("SELECT e.extname FROM pg_extension e WHERE extname NOT IN ('plpgsql','neon')")).rows) await b.query(`CREATE EXTENSION IF NOT EXISTS ${qi(x.extname)}`);
  const seqs = (await a.query("SELECT sequencename s, data_type::text dt, start_value sv, increment_by inc, last_value lv FROM pg_sequences WHERE schemaname='public'")).rows;
  for (const s of seqs) { await b.query(`CREATE SEQUENCE public.${qi(s.s)} AS ${s.dt} INCREMENT BY ${s.inc} START WITH ${s.sv}`); if (s.lv != null) await b.query('SELECT setval($1::regclass, $2::bigint, true)', ['public.' + qi(s.s), s.lv]); }
  let rows = 0; const bad = [];
  for (const { oid, t } of tables) {
    const cols = (await a.query('SELECT attname c, format_type(atttypid, atttypmod) ty, attnotnull nn, attidentity idn, attgenerated g, pg_get_expr(d.adbin, d.adrelid) def FROM pg_attribute x LEFT JOIN pg_attrdef d ON d.adrelid=x.attrelid AND d.adnum=x.attnum WHERE attrelid=$1 AND attnum>0 AND NOT attisdropped ORDER BY attnum', [oid])).rows;
    if (cols.some((c) => c.idn || c.g)) throw new Error(`${t} has an identity or generated column; not handled`);
    await b.query(`CREATE TABLE public.${qi(t)} (${cols.map((c) => `${qi(c.c)} ${c.ty}${c.def ? ' DEFAULT ' + c.def : ''}${c.nn ? ' NOT NULL' : ''}`).join(', ')})`);
    const list = cols.map((c) => qi(c.c)).join(',');
    await pipeline(a.query(copy.to(`COPY public.${qi(t)} (${list}) TO STDOUT`)), b.query(copy.from(`COPY public.${qi(t)} (${list}) FROM STDIN`)));
    for (const k of (await a.query("SELECT conname n, pg_get_constraintdef(oid) d FROM pg_constraint WHERE conrelid=$1 AND contype IN ('p','u','c')", [oid])).rows) await b.query(`ALTER TABLE public.${qi(t)} ADD CONSTRAINT ${qi(k.n)} ${k.d}`);
    for (const i of (await a.query('SELECT pg_get_indexdef(indexrelid) d FROM pg_index WHERE indrelid=$1 AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conindid=indexrelid)', [oid])).rows) await b.query(i.d);
    const n1 = Number((await a.query(`SELECT count(*) n FROM public.${qi(t)}`)).rows[0].n), n2 = Number((await b.query(`SELECT count(*) n FROM public.${qi(t)}`)).rows[0].n);
    rows += n2; if (n1 !== n2) bad.push(`${t}: ${n1} -> ${n2}`);
    console.log(`${t}: ${n2}`);
  }
  for (const x of (await a.query("SELECT s.relname s, t.relname t, x.attname c FROM pg_depend d JOIN pg_class s ON s.oid=d.objid AND s.relkind='S' JOIN pg_class t ON t.oid=d.refobjid JOIN pg_attribute x ON x.attrelid=t.oid AND x.attnum=d.refobjsubid JOIN pg_namespace n ON n.oid=s.relnamespace WHERE n.nspname='public' AND d.deptype='a'")).rows) await b.query(`ALTER SEQUENCE public.${qi(x.s)} OWNED BY public.${qi(x.t)}.${qi(x.c)}`);
  const fk = (await a.query("SELECT conrelid::regclass::text t, conname n, pg_get_constraintdef(oid) d FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace")).rows;
  for (const k of fk) await b.query(`ALTER TABLE ${k.t} ADD CONSTRAINT ${qi(k.n)} ${k.d}`);
  if (bad.length) throw new Error('counts differ: ' + bad.join(', '));
  await b.query('COMMIT'); await b.query('ANALYZE');
  console.log(`DONE: ${tables.length} tables, ${rows} rows, all counts match`);
} catch (e) { await b.query('ROLLBACK').catch(() => {}); console.error('STOPPED, the target is empty now, run it again:', e.message); process.exitCode = 1; }
await a.query('ROLLBACK').catch(() => {}); await a.end(); await b.end();
