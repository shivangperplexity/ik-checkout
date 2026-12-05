/**
 * GoKwik abandoned carts straight from the GoKwik merchant dashboard API (30 Nov 2026), because the abandoned-cart
 * webhook was not delivering. Uses the merchant's dashboard login cookies: settings 'gk_cookies' (pasted in the
 * dashboard, More -> GoKwik fetch abandoned) or the GK_DASH_COOKIES env var. Cookies are never kept in the repo.
 * The list call has no customer details; the detail call per cart has phone / name / email / address.
 * Rows are cached in gk_dash and each cart with a phone becomes a lead (step 'gokwik') so WhatsApp nudges work.
 */
import { cleanPhone } from './util.js';

const API = 'https://api.gokwik.co/v3/api/dashboard/orders/Abandoned-cart';
const now = () => Math.floor(Date.now() / 1000);
const istDate = (ms) => new Date(ms + 5.5 * 3600000).toISOString().slice(0, 10);

async function cookiesOf(env) {
  const r = await env.DB.prepare("SELECT v FROM settings WHERE k='gk_cookies'").first().catch(() => null);
  let v = r?.v; try { v = JSON.parse(v); } catch {}
  return String(v || env.GK_DASH_COOKIES || '').trim();
}
export async function setCookies(env, cookies) {
  const c = String(cookies || '').trim().replace(/^cookie:\s*/i, '');
  if (!/KWIKSESSIONTOKEN|token=/.test(c)) throw new Error('These do not look like GoKwik dashboard cookies');
  await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('gk_cookies', ?) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v").bind(JSON.stringify(c)).run();
  return { ok: true };
}
export async function gkGet(env, url) {
  const cookie = await cookiesOf(env);
  if (!cookie) throw new Error('No GoKwik cookies saved yet');
  const r = await fetch(url, { headers: {
    accept: 'application/json, text/plain, */*', 'merchant-mid': env.GK_MID || '19otyf56erbw', origin: 'https://dashboard.gokwik.co', referer: 'https://dashboard.gokwik.co/',
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36', cookie } });
  await rollCookies(env, cookie, r).catch(() => {});
  if (r.status === 401 || r.status === 403) throw new Error('GoKwik login expired: paste fresh cookies');
  if (!r.ok) throw new Error('GoKwik HTTP ' + r.status);
  return r.json();
}
/** Rolling session: when GoKwik answers with Set-Cookie (refreshed token), fold the new values into the saved cookie
 *  string, so the login the cron keeps using every 5 min stays alive without anyone pasting cookies again. */
async function rollCookies(env, cookie, r) {
  const set = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
  if (!set.length) return;
  const jar = new Map(cookie.split(/;\s*/).filter(Boolean).map((kv) => { const i = kv.indexOf('='); return [kv.slice(0, i), kv.slice(i + 1)]; }));
  let changed = false;
  for (const line of set) {
    const kv = line.split(';')[0]; const i = kv.indexOf('='); if (i < 1) continue;
    const k = kv.slice(0, i).trim(), v = kv.slice(i + 1).trim();
    if (/max-age=0|expires=thu, 01 jan 1970/i.test(line) || !v) continue;
    if (jar.get(k) !== v) { jar.set(k, v); changed = true; }
  }
  if (!changed) return;
  const next = [...jar].map(([k, v]) => k + '=' + v).join('; ');
  await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('gk_cookies', ?) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v").bind(JSON.stringify(next)).run();
  console.log('gokwik cookies refreshed', set.map((l) => l.split('=')[0]).join(','));
}
/* the resume-checkout link: GoKwik's field name isn't documented, so take the first http(s) value under a url / link key */
function findLink(o) {
  if (!o || typeof o !== 'object') return '';
  for (const [k, v] of Object.entries(o)) if (/url|link/i.test(k) && typeof v === 'string' && /^https?:\/\//.test(v) && !/image|img|cdn|\.(png|jpe?g|webp)/i.test(v)) return v;
  return '';
}
/** Latest GoKwik dashboard cart for a phone (for the WhatsApp nudge: name, products, resume link). */
export async function cartForPhone(env, phone) {
  await ensure(env);
  const r = await env.DB.prepare('SELECT data FROM gk_dash WHERE phone=? ORDER BY created_at DESC LIMIT 1').bind(phone).first().catch(() => null);
  return r ? JSON.parse(r.data) : null;
}
async function ensure(env) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS gk_dash (id TEXT PRIMARY KEY, created_at TEXT, phone TEXT, data TEXT, fetched_at BIGINT)').run().catch(() => {});
}

/** Pull carts from the last `days` days; fetch details for up to `max` carts not yet fetched. */
export async function syncAbandoned(env, { days = 2, max = 30 } = {}) {
  await ensure(env);
  const end = istDate(Date.now()), start = istDate(Date.now() - (days - 1) * 86400000);
  const list = [];
  for (let page = 1; page <= 10; page++) {
    const j = await gkGet(env, `${API}?page=${page}&sortKey=created_at&sortOrder=-1&pageSize=50&start_dt=${start}&end_dt=${end}&is_multi_platform=false&mode=live`);
    const arr = j?.data?.response || (Array.isArray(j?.data) ? j.data : []);
    list.push(...arr);
    if (arr.length < 50) break;
  }
  let fetched = 0, leads = 0;
  for (const c of list) {
    const id = String(c.id);
    const have = await env.DB.prepare('SELECT phone FROM gk_dash WHERE id=?').bind(id).first().catch(() => null);
    let d = null;
    if ((!have || !have.phone) && fetched < max) {
      const j = await gkGet(env, `${API}/${id}?created_at=${encodeURIComponent(c.created_at)}&request_id=${c.request_id}&cart_source=${c.cart_source || 'checkout1.0'}&is_multi_platform=false&mode=live`).catch((e) => ({ err: e.message }));
      if (j?.err && /expired/.test(j.err)) throw new Error(j.err);
      d = j?.data?.[0] || null; fetched++;
    } else if (have) continue;
    const row = {
      id, created_at: c.created_at, updated_at: c.updated_at, drop_stage: c.drop_stage || '', source: c.mkt_source || '', total: Number(c.total_price) || 0, discount: Number(c.total_discount) || 0,
      items: (c.items || []).map((i) => ({ title: String(i.title || ''), q: Number(i.quantity) || 1, p: Math.round((Number(i.price) || 0) / 100) })),
      phone: cleanPhone(String(d?.['Customer.phone'] || d?.['Address.phone'] || '')) || '', name: [d?.['Customer.firstname'], d?.['Customer.lastname']].filter(Boolean).join(' ').slice(0, 80),
      link: findLink(d) || findLink(c),
      email: d?.['Customer.email'] || '', city: d?.['Address.city'] || '', state: d?.['Address.state'] || '', pincode: String(d?.['Address.pincode'] || '').slice(0, 6),
    };
    await env.DB.prepare('INSERT INTO gk_dash (id, created_at, phone, data, fetched_at) VALUES (?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET phone=EXCLUDED.phone, data=EXCLUDED.data, fetched_at=EXCLUDED.fetched_at')
      .bind(id, row.created_at, row.phone, JSON.stringify(row), now()).run();
    if (row.phone) {
      const lines = row.items.map((i) => ({ title: i.title, quantity: i.q, price: i.p }));
      const t = Math.floor(Date.parse(row.updated_at || row.created_at) / 1000) || now();
      await env.DB.prepare(`INSERT INTO leads (phone,name,pincode,cart_json,utm_json,step,status,created_at,updated_at) VALUES (?,?,?,?,?,?, 'open',?,?)
         ON CONFLICT(phone) DO UPDATE SET name=COALESCE(NULLIF(excluded.name,''),leads.name),pincode=COALESCE(NULLIF(excluded.pincode,''),leads.pincode),cart_json=excluded.cart_json,step=excluded.step,
         status=CASE WHEN leads.status='ordered' THEN 'ordered' ELSE 'open' END,updated_at=GREATEST(leads.updated_at,excluded.updated_at)`)
        .bind(row.phone, row.name, row.pincode, JSON.stringify(lines).slice(0, 4000), JSON.stringify({ source: 'gokwik-dash', drop: row.drop_stage }), 'gokwik', t, t).run().catch((e) => console.error('gk lead', e.message));
      leads++;
    }
  }
  return { carts: list.length, fetched, leads };
}

/** Cached rows for the dashboard page, newest first, with "ordered since" from the orders table. */
export async function listAbandoned(env, { days = 7 } = {}) {
  await ensure(env);
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const rows = ((await env.DB.prepare('SELECT data FROM gk_dash WHERE created_at>? ORDER BY created_at DESC LIMIT 500').bind(since).all()).results || []).map((r) => JSON.parse(r.data));
  const phones = [...new Set(rows.map((r) => r.phone).filter(Boolean))];
  const ordered = new Set();
  for (const p of phones) {
    const o = await env.DB.prepare('SELECT 1 FROM orders WHERE phone=? AND created_at>? LIMIT 1').bind(p, now() - (days + 2) * 86400).first().catch(() => null);
    if (o) ordered.add(p);
  }
  return rows.map((r) => ({ ...r, ordered: ordered.has(r.phone) }));
}

/* 1 Dec 2026: GoKwik's RTO risk per order (dashboard "orders/all": rto_risk_flag High / Medium / Low / Control,
   rto_score, rto_reason), matched to our orders by moid = Shopify order id. Rule (owner): a High risk COD order
   is not shipped; partial COD (advance paid) and prepaid orders ship whatever the risk. */
export const isHighRisk = (o) => /high/i.test(String(o?.gk_risk || '')) && String(o?.method) === 'cod' && !(Number(o?.advance_paise) > 0) && !o?.converted_at;
export async function ensureRiskCols(env) {
  for (const c of ['gk_risk TEXT', 'gk_score REAL', 'gk_reason TEXT']) await env.DB.prepare(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ${c}`).run().catch(() => {});
}
export async function syncRisk(env, { days = 2 } = {}) {
  await ensureRiskCols(env);
  const end = istDate(Date.now()), start = istDate(Date.now() - (days - 1) * 86400000);
  let seen = 0, set = 0, high = [], first = '';
  for (let page = 1; page <= 10; page++) {
    const j = await gkGet(env, `https://api.gokwik.co/v3/api/dashboard/orders/all?page=${page}&pageSize=50&sortKey=created_at&sortOrder=-1&start_dt=${start}&end_dt=${end}&is_multi_platform=false&mode=live`);
    const arr = j?.data?.orders || j?.data?.response || [];
    /* GoKwik sometimes ignores page= and returns page 1 again: stop instead of re-reading it 10 times */
    if (page > 1 && arr[0] && String(arr[0].id) === first) break;
    if (page === 1) first = String(arr[0]?.id || '');
    for (const o of arr) {
      seen++;
      const moid = String(o.moid || ''); if (!moid) continue;
      const flag = String(o.rto_risk_flag || '').trim();
      const r = await env.DB.prepare('UPDATE orders SET gk_risk=?, gk_score=?, gk_reason=? WHERE order_id=? AND COALESCE(gk_risk,\'\')<>?')
        .bind(flag, Number(o.rto_score) || 0, String(o.rto_reason || '').slice(0, 200), moid, flag).run().catch(() => null);
      if (r?.meta?.changes || r?.changes) set++;
      if (/high/i.test(flag)) if (!high.includes(String(o.order_name || moid))) high.push(String(o.order_name || moid));
    }
    if (arr.length < 50) break;
  }
  return { seen, set, high };
}
