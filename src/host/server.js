// Runs the same app on any always-on Node host (Render): what Vercel did for us is done here.
//   - pages in public/ and the short addresses that vercel.json rewrites (/admin, /creator, /refer, /c/<code>, /review/<token> ...)
//   - every /api/* request goes to the same handler as before (api/[[...slug]].js)
//   - the two timers (every minute, every 5 minutes) run in this process, ONLY when CRON_ON=1. Never have them on in two
//     places at once (Vercel and here): customers could get a message twice.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)), PUB = path.join(HERE, '..', 'public');
const zip = promisify(gzip);
const PORT = Number(process.env.PORT || 3000), MAX_BODY = 10 * 1024 * 1024;

/* work that goes on after the answer is sent: @vercel/functions looks here for the host's waitUntil */
const later = new Set();
const keep = (p) => { const x = Promise.resolve(p).catch((e) => console.error('background', e?.message || e)).finally(() => later.delete(x)); later.add(x); };
globalThis[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: keep }) };
process.on('unhandledRejection', (e) => console.error('unhandledRejection', e?.message || e));
process.on('uncaughtException', (e) => { console.error('uncaughtException', e); process.exit(1); });

/* the app's keys come from the old host, encrypted, and are kept here (lib/env-move.js); before the app reads its settings */
if (process.env.NODE_ENV !== 'test' && process.env.DATABASE_URL) {
  try {
    const { default: pg } = await import('pg'), { takeKeys } = await import('../lib/env-move.js');
    const r = await takeKeys(process.env, async (url, sql, params) => { const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15000 }); await c.connect(); try { return (await c.query(sql, params)).rows; } finally { await c.end(); } });
    console.log(`keys: ${r.keys} from ${r.from}${r.note ? ' (' + r.note + ')' : ''}`);
  } catch (e) { console.error('keys: not taken,', e.message); }
}

const app = (await import(new URL('../api/' + encodeURIComponent('[[...slug]].js'), import.meta.url).href)).default;

const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', ico: 'image/x-icon', woff2: 'font/woff2', woff: 'font/woff', mp4: 'video/mp4', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', sh: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8' };
const PAGES = { '/sf.js': '/cw-sf.js', '/demo': '/cw-demo.html', '/partner': '/cw-partner.html', '/admin': '/admin.html', '/creator': '/creator.html', '/refer': '/refer.html' };
const TEXTY = /^(text\/|application\/(json|javascript)|image\/svg)/;

/** The visitor's address. The host's proxy adds it; a value the visitor sends himself is not trusted. */
export function clientIp(h, socketIp = '') {
  const cf = String(h['cf-connecting-ip'] || h['true-client-ip'] || '').trim();
  if (cf) return cf;
  const list = String(h['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return list[0] || String(socketIp).replace(/^::ffff:/, '');
}

/* HOLD=1: requests are arriving here, but the final copy of the database is not in yet. Everything that would read or
   write data gets "try again in 2 minutes" (WhatsApp, GoKwik and couriers send again by themselves), so nothing is
   written into a database that is about to be replaced. Opens by itself when the copy is done. */
let holding = process.env.HOLD === '1';
export const isHolding = () => holding;
/* who still uses the old Vercel address: path counts, printed every 10 minutes (no query, codes left out) */
const old = new Map();
const oldUse = (p) => { const k = p.startsWith('/api/') ? p.slice(0, 60) : '/' + p.split('/')[1]; old.set(k, (old.get(k) || 0) + 1); };
setInterval(() => { if (old.size) { console.log('old address used:', [...old].sort((x, y) => y[1] - x[1]).slice(0, 25).map(([k, n]) => `${k} ${n}`).join(', ')); old.clear(); } }, 600000).unref();
const isData = (p) => p.startsWith('/api/') || /^\/(c|review)\//.test(p);

const cache = new Map();
async function file(name) {
  const full = path.join(PUB, path.normalize(name));
  if (full !== PUB && !full.startsWith(PUB + path.sep)) return null;
  const s = await stat(full).catch(() => null);
  if (!s || !s.isFile()) return null;
  const hit = cache.get(full);
  if (hit && hit.at === s.mtimeMs) return hit;
  const body = await readFile(full), type = TYPES[path.extname(full).slice(1).toLowerCase()] || 'application/octet-stream';
  const f = { at: s.mtimeMs, body, type, etag: '"' + createHash('sha1').update(body).digest('base64url').slice(0, 20) + '"', gz: TEXTY.test(type) && body.length > 1024 ? await zip(body) : null };
  if (body.length < 3e6) cache.set(full, f);
  return f;
}

async function sendFile(req, res, name) {
  const f = await file(name);
  if (!f) return false;
  const font = name.startsWith('/fonts/'), sf = name === '/cw-sf.js';
  const h = { 'Content-Type': f.type, ETag: f.etag, Vary: 'Accept-Encoding', 'Cache-Control': font ? 'public, max-age=31536000, immutable' : sf ? 'public, max-age=300' : 'public, max-age=0, must-revalidate' };
  if (font || sf) h['Access-Control-Allow-Origin'] = '*';
  if (String(req.headers['if-none-match'] || '').includes(f.etag)) { res.writeHead(304, h); res.end(); return true; }
  const gz = f.gz && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  const body = gz ? f.gz : f.body;
  if (gz) h['Content-Encoding'] = 'gzip';
  h['Content-Length'] = body.length;
  res.writeHead(200, h);
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

async function readBody(req) {
  const parts = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 }); parts.push(c); }
  return Buffer.concat(parts);
}

async function toApp(req, res, url) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (/^(x-vercel-|connection$|keep-alive$|transfer-encoding$|host$)/.test(k)) continue;
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x)); else if (v != null) headers.set(k, v);
  }
  const ip = clientIp(req.headers, req.socket.remoteAddress);
  headers.set('x-forwarded-for', ip); headers.set('x-real-ip', ip);
  if (req.headers['cf-ipcountry']) headers.set('x-vercel-ip-country', String(req.headers['cf-ipcountry']));
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const r = await app.fetch(new Request(url.href, { method: req.method, headers, body: hasBody ? await readBody(req) : undefined }));
  const out = {};
  r.headers.forEach((v, k) => { if (k !== 'set-cookie') out[k] = v; });
  const cookies = r.headers.getSetCookie?.() || []; if (cookies.length) out['set-cookie'] = cookies;
  let body = r.body && req.method !== 'HEAD' ? Buffer.from(await r.arrayBuffer()) : null;
  if (body && body.length > 1024 && !out['content-encoding'] && TEXTY.test(out['content-type'] || '') && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    body = await zip(body); out['content-encoding'] = 'gzip'; out.vary = out.vary ? out.vary + ', Accept-Encoding' : 'Accept-Encoding';
  }
  delete out['content-length'];
  if (body) out['content-length'] = body.length;
  res.writeHead(r.status, out);
  res.end(body || undefined);
}

export const server = http.createServer(async (req, res) => {
  try {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
    const url = new URL(req.url, 'https://' + host);
    let p; try { p = decodeURIComponent(url.pathname); } catch { p = url.pathname; }
    if (host === 'ik-checkout.vercel.app') oldUse(p);
    if (holding && isData(p)) {
      const health = p === '/api/health';
      res.writeHead(health ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(health ? {} : { 'Retry-After': '120' }) });
      return res.end(health ? '{"ok":true,"hold":true}' : '{"ok":false,"error":"Updating for a few minutes, please try again"}');
    }
    if (p === '/collab') { res.writeHead(307, { Location: 'https://www.inkkulture.in/pages/collab' + url.search }); return res.end(); }
    if (p === '/' && host === 'app.codwing.com') { url.pathname = '/api/cw/app'; return await toApp(req, res, url); }
    if (p.startsWith('/api/') || /^\/(c|review)\/[A-Za-z0-9]+\/?$/.test(p)) return await toApp(req, res, url);
    if (req.method === 'GET' || req.method === 'HEAD') { if (await sendFile(req, res, PAGES[p] || p)) return; }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found');
  } catch (e) {
    console.error('server', req.method, String(req.url).split('?')[0], e?.message || e);
    if (!res.headersSent) res.writeHead(e?.status || 500, { 'Content-Type': 'application/json' });
    res.end('{"ok":false,"error":"Something went wrong, please try again"}');
  }
});

/* ---------- timers ---------- */
const busy = {};
let timerDb;
/** True for exactly one server per route and minute (row in msg_once). If the database does not answer: false, no round. */
export async function mine(route, minute, db) {
  try {
    timerDb ||= db || (await import('../lib/db.js')).makeDb(process.env);
    const r = await (db || timerDb).prepare('INSERT INTO msg_once (k, at) VALUES (?, ?) ON CONFLICT (k) DO NOTHING RETURNING k').bind(`timer:${route}:${minute}`, Math.floor(Date.now() / 1000)).first();
    if (r && minute % 60 === 0) await (db || timerDb).prepare("DELETE FROM msg_once WHERE k LIKE 'timer:%' AND at < ?").bind(Math.floor(Date.now() / 1000) - 7200).run();
    return !!r;
  } catch (e) { console.error('timer lock', route, e?.message || e); return false; }
}
async function tick(route, limit) {
  if (busy[route] && Date.now() - busy[route] < limit) return;
  const t = busy[route] = Date.now();
  try {
    /* while a new version starts, the old one still runs for a minute: only one of them may do this minute's round */
    if (!(await mine(route, Math.floor(t / 60000)))) return;
    const r = await app.fetch(new Request('https://localhost' + route, { headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    await r.text();
    if (!r.ok) console.error('timer', route, r.status);
  } catch (e) { console.error('timer', route, e?.message || e); } finally { if (busy[route] === t) busy[route] = 0; }
}
export function startTimers() {
  if (holding) { console.log('timers are OFF (HOLD=1)'); return false; }
  if (process.env.CRON_ON !== '1' || !process.env.CRON_SECRET) { console.log('timers are OFF (CRON_ON is not 1)'); return false; }
  const next = () => setTimeout(() => {
    next();
    tick('/api/cron-q', 5 * 60000);
    if (new Date().getUTCMinutes() % 5 === 0) tick('/api/cron', 10 * 60000);
  }, 60000 - (Date.now() % 60000) + 500);
  next(); console.log('timers are ON');
  return true;
}

/* ---------- one-time database copy ----------
   With OLD_DATABASE_URL set, COPY_DB=<any new word> copies the old database here once at the next start (the word is
   remembered, so a restart does not repeat it). A word starting with "replace" overwrites a copy made earlier.
   Never while the timers are on: then this database is the live one. */
export async function copyOnce(env = process.env) {
  const word = String(env.COPY_DB || '');
  if (!word || !env.OLD_DATABASE_URL) return 'off';
  if (env.CRON_ON === '1') { console.error('copy: refused, this database is live (CRON_ON=1)'); return 'refused'; }
  const { default: pg } = await import('pg');
  const mark = async (fn) => { const c = new pg.Client({ connectionString: env.DATABASE_URL }); await c.connect(); try { return await fn(c); } finally { await c.end(); } };
  const done = await mark(async (c) => (await c.query("SELECT v FROM schema_meta WHERE k='copied'")).rows[0]?.v).catch(() => null);
  if (done === word) { if (holding && word.startsWith('replace')) { holding = false; console.log('hold: open'); } console.log('copy: already done for', word); return 'done before'; }
  const { spawn } = await import('node:child_process');
  console.log('copy: started');
  const code = await new Promise((ok) => spawn(process.execPath, [path.join(HERE, '..', 'tools', 'copy-db.mjs'), ...(word.startsWith('replace') ? ['--replace'] : [])], { stdio: 'inherit', env }).on('close', ok));
  if (code !== 0) { console.error('copy: FAILED, run it again with a new word'); return 'failed'; }
  await mark((c) => c.query("INSERT INTO schema_meta (k, v, at) VALUES ('copied', $1, $2) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v, at=EXCLUDED.at", [word, Math.floor(Date.now() / 1000)]));
  console.log('copy: finished');
  if (holding) { holding = false; console.log('hold: open'); }
  return 'copied';
}

if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, '0.0.0.0', () => { console.log('listening on', PORT); copyOnce().catch((e) => console.error('copy', e.message)); startTimers(); });
  /* a new version is starting: finish what is running, then stop */
  process.on('SIGTERM', () => { server.close(); server.closeIdleConnections?.(); Promise.race([Promise.allSettled([...later]), new Promise((r) => setTimeout(r, 20000))]).then(() => setTimeout(() => process.exit(0), 500)); });
}
