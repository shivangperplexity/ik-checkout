/**
 * Wishlist reminder (22 Dec 2026). Hearts on the store save designs on the shopper's phone (no login). On the
 * wishlist page (inkkulture.in/pages/wishlist) "Set reminder" asks for the WhatsApp number, a 4-digit WhatsApp code
 * (the same code as COD checkout, lib/cod-otp.js) and a date. On that date, from 10 am IST, one WhatsApp message
 * goes out with the whole wishlist and an "Open my wishlist" button (template ik_wishlist_reminder_v1,
 * trigger wishlist_reminder). One reminder per number; it can be edited or switched off; it is skipped if the
 * number placed an order after setting it.
 *
 *   POST /api/wish/otp     { phone }               send the code
 *   POST /api/wish/verify  { phone, code }         -> { token }  (180 days, scope "wish")
 *   GET  /api/wish/me      Bearer                  the number's reminder
 *   POST /api/wish/save    Bearer { items, date }  set or change it
 *   POST /api/wish/items   Bearer { items }        the hearts changed: keep the reminder's list current
 *   POST /api/wish/off     Bearer                  switch it off
 *   GET  /api/wish/list?w= the list behind the WhatsApp button (opens it on any phone)
 */
import { json, cleanPhone } from './util.js';
import { makeToken, readToken } from './creators.js';

const IST = 19800;
const now = () => Math.floor(Date.now() / 1000);
export const istDay = (ts = now()) => new Date((ts + IST) * 1000).toISOString().slice(0, 10);
export const istMin = (ts = now()) => { const d = new Date((ts + IST) * 1000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
export const SEND_FROM = 10 * 60, SEND_UNTIL = 21 * 60, MAX_ITEMS = 40, MAX_AHEAD = 120;

let ready = false;
async function ensure(env) {
  if (ready) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS wish_reminders (phone TEXT PRIMARY KEY, items TEXT NOT NULL DEFAULT '[]', remind_on TEXT NOT NULL,
    wkey TEXT UNIQUE NOT NULL, status TEXT NOT NULL DEFAULT 'on', created_at BIGINT, updated_at BIGINT, sent_at BIGINT, result TEXT)`).run();
  ready = true;
}

/** Only what the message and the page need: variant id, title, image and product link, all checked. */
export function cleanItems(list) {
  const out = [], seen = new Set();
  for (const x of Array.isArray(list) ? list : []) {
    const v = String(x?.v ?? '').replace(/\D/g, '');
    if (!v || v.length > 20 || seen.has(v)) continue;
    const t = String(x?.t ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const img = String(x?.img ?? '');
    const u = String(x?.u ?? '');
    out.push({ v, t: t || 'Tattoo design', img: /^https:\/\/(cdn\.shopify\.com|www\.inkkulture\.in|inkkulture\.in)\//.test(img) ? img.slice(0, 300) : '', u: /^\/products\/[a-z0-9-]{1,120}$/.test(u) ? u : '' });
    seen.add(v);
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

/** Reminder date: tomorrow (IST) up to MAX_AHEAD days ahead. */
export function okDate(d, today = istDay()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) return false;
  if (Number.isNaN(Date.parse(d + 'T00:00:00Z')) || addDays(d, 0) !== d) return false;
  return d > today && d <= addDays(today, MAX_AHEAD);
}

/** "Spider with Butterfly Wings, Lion, Clock & Roses and 2 more" (WhatsApp variables stay short, no new lines). */
export function designsText(items) {
  const names = items.map((x) => x.t.replace(/\s+Tattoo$/i, ''));
  if (names.length <= 3) return names.join(', ');
  return names.slice(0, 3).join(', ') + ` and ${names.length - 3} more`;
}

function newKey() {
  const a = new Uint8Array(9);
  crypto.getRandomValues(a);
  return [...a].map((b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
}
const masked = (p) => p.slice(0, 2) + 'xxxxxx' + p.slice(-2);
const view = (r) => r ? { on: r.status === 'on', remind_on: r.remind_on, count: JSON.parse(r.items || '[]').length, sent: !!r.sent_at } : null;

async function limit(env, k, max) {
  const r = await env.DB.prepare('INSERT INTO rl (ip, hr, n) VALUES (?,?,1) ON CONFLICT (ip, hr) DO UPDATE SET n=rl.n+1 RETURNING n').bind(k, Math.floor(Date.now() / 3600000)).first().catch(() => null);
  return !r || Number(r.n) <= max;
}

export async function handleWish(req, env) {
  const url = new URL(req.url), path = url.pathname;
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'x';
  const b = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  try {
    await ensure(env);
    if (path === '/api/wish/otp' && req.method === 'POST') {
      const phone = cleanPhone(b.phone);
      if (!phone) return json({ ok: false, error: 'Enter your 10-digit WhatsApp number' });
      if (!(await limit(env, 'wotp:' + ip, 12))) return json({ ok: false, error: 'Too many tries, please try again later' }, 429);
      const { sendOtp } = await import('./cod-otp.js');
      const r = await sendOtp(env, phone);
      return json(r.ok ? { ok: true, resend_in: r.resend_in } : { ok: false, error: r.fallback ? 'Could not send the WhatsApp code right now. Please try again in a few minutes.' : r.error, wait: r.wait });
    }
    if (path === '/api/wish/verify' && req.method === 'POST') {
      const phone = cleanPhone(b.phone);
      if (!phone) return json({ ok: false, error: 'Enter your 10-digit WhatsApp number' });
      if (!(await limit(env, 'wver:' + ip, 40))) return json({ ok: false, error: 'Too many tries, please try again later' }, 429);
      const { checkOtp } = await import('./cod-otp.js');
      const v = await checkOtp(env, phone, String(b.code || ''));
      if (!v.ok) return json({ ok: false, error: v.error, expired: !!v.expired });
      const row = await env.DB.prepare('SELECT * FROM wish_reminders WHERE phone=?').bind(phone).first();
      return json({ ok: true, token: await makeToken(env, phone, 180 * 86400, 'wish'), phone: masked(phone), reminder: view(row) });
    }
    if (path === '/api/wish/list') {
      const w = String(url.searchParams.get('w') || '');
      if (!/^[a-z0-9]{6,20}$/.test(w)) return json({ ok: false, error: 'This link has expired' });
      if (!(await limit(env, 'wlist:' + ip, 120))) return json({ ok: false, error: 'Too many tries, please try again later' }, 429);
      const row = await env.DB.prepare('SELECT items FROM wish_reminders WHERE wkey=?').bind(w).first();
      return json(row ? { ok: true, items: cleanItems(JSON.parse(row.items || '[]')) } : { ok: false, error: 'This link has expired' });
    }

    /* below: verified number */
    const phone = await readToken(env, String(req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), 'wish');
    if (!phone) return json({ ok: false, auth: true, error: 'Please verify your number again' }, 401);
    const row = await env.DB.prepare('SELECT * FROM wish_reminders WHERE phone=?').bind(phone).first();
    if (path === '/api/wish/me') return json({ ok: true, phone: masked(phone), reminder: view(row) });
    if (path === '/api/wish/save' && req.method === 'POST') {
      const items = cleanItems(b.items);
      if (!items.length) return json({ ok: false, error: 'Your wishlist is empty. Tap the heart on a design first.' });
      if (!okDate(b.date)) return json({ ok: false, error: 'Pick a date from tomorrow onwards' });
      const t = now();
      await env.DB.prepare(`INSERT INTO wish_reminders (phone, items, remind_on, wkey, status, created_at, updated_at, sent_at, result) VALUES (?,?,?,?, 'on', ?, ?, NULL, NULL)
        ON CONFLICT (phone) DO UPDATE SET items=EXCLUDED.items, remind_on=EXCLUDED.remind_on, status='on', updated_at=EXCLUDED.updated_at, sent_at=NULL, result=NULL`)
        .bind(phone, JSON.stringify(items), b.date, row?.wkey || newKey(), t, t).run();
      return json({ ok: true, reminder: { on: true, remind_on: b.date, count: items.length, sent: false } });
    }
    if (path === '/api/wish/items' && req.method === 'POST') {
      if (!row) return json({ ok: true, reminder: null });
      const items = cleanItems(b.items);
      await env.DB.prepare('UPDATE wish_reminders SET items=? WHERE phone=?').bind(JSON.stringify(items), phone).run();
      return json({ ok: true, reminder: { ...view(row), count: items.length } });
    }
    if (path === '/api/wish/off' && req.method === 'POST') {
      if (row) await env.DB.prepare("UPDATE wish_reminders SET status='off', updated_at=? WHERE phone=?").bind(now(), phone).run();
      return json({ ok: true, reminder: row ? { ...view(row), on: false } : null });
    }
    return json({ ok: false, error: 'not found' }, 404);
  } catch (e) {
    console.error('wish', path, e);
    return json({ ok: false, error: 'Something went wrong. Please try again.' }, 500);
  }
}

/**
 * Cron (every 5 min): from 10 am to 9 pm IST, send the reminders that are due (today or a missed earlier day).
 * Each row is claimed before sending, so one reminder is never sent twice. A number that ordered after setting
 * the reminder is skipped. A send WhatsApp defers (rate limit) is released and tried on the next run.
 */
export async function wishTick(env, { send = null, ts = now() } = {}) {
  if (!env.DB) return { skipped: 'nodb' };
  const m = istMin(ts);
  if (m < SEND_FROM || m >= SEND_UNTIL) return { skipped: 'hours' };
  await ensure(env);
  const today = istDay(ts);
  const { results } = await env.DB.prepare("SELECT * FROM wish_reminders WHERE status='on' AND sent_at IS NULL AND remind_on<=? ORDER BY remind_on LIMIT 15").bind(today).all();
  const fire = send || (async (args) => { const { fireTrigger } = await import('./whatsapp.js'); return fireTrigger(env, 'wishlist_reminder', args); });
  const out = { due: results.length, sent: 0, skipped: 0, failed: 0 };
  for (const r of results) {
    const claimed = await env.DB.prepare('UPDATE wish_reminders SET sent_at=? WHERE phone=? AND sent_at IS NULL RETURNING phone').bind(ts, r.phone).first();
    if (!claimed) continue;
    const items = cleanItems(JSON.parse(r.items || '[]'));
    const ordered = await env.DB.prepare('SELECT 1 AS x FROM orders WHERE phone=? AND order_id IS NOT NULL AND created_at>? LIMIT 1').bind(r.phone, Number(r.updated_at) || 0).first().catch(() => null);
    if (!items.length || ordered) {
      await env.DB.prepare('UPDATE wish_reminders SET result=? WHERE phone=?').bind(ordered ? 'skipped: ordered since' : 'skipped: empty wishlist', r.phone).run();
      out.skipped++;
      continue;
    }
    const res = await fire({ to: r.phone, orderName: 'wish-' + r.remind_on, vars: { designs: designsText(items), count: items.length === 1 ? '1 design' : `${items.length} designs`, wkey: r.wkey, image: items.find((x) => x.img)?.img || '' } }).catch((e) => ({ ok: false, error: String(e.message || e) }));
    if (res?.ok) { out.sent++; await env.DB.prepare('UPDATE wish_reminders SET result=? WHERE phone=?').bind('sent', r.phone).run(); }
    else if (res?.deferred || /not found or not approved/.test(String(res?.error || ''))) { await env.DB.prepare('UPDATE wish_reminders SET sent_at=NULL WHERE phone=?').bind(r.phone).run(); }
    else { out.failed++; await env.DB.prepare('UPDATE wish_reminders SET result=? WHERE phone=?').bind(String(res?.error || res?.skipped || 'not sent').slice(0, 200), r.phone).run(); }
  }
  return out;
}
