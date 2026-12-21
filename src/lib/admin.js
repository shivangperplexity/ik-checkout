import { json, hmacSha256hex, sha256hex, safeEqual, cleanPhone } from './util.js';
import { trackUrlOf, spConnected, spPlan, spBook, spWallet, spPickup, spWebhookUrl, spWebhookSecret, SP_COURIERS, SP_DEFAULT_PREFER, spPrefer } from './shipprime.js';
import { getSettings, putSetting, TRIGGERS, VAR_LABELS, triggerConfig } from './settings.js';
const convertCfgOf = (f) => { try { return { mode: f.SETTINGS?.convert?.mode === 'on' ? 'on' : 'off' }; } catch { return { mode: 'off' }; } };
async function withSettingsFresh(env) { return { ...env, SETTINGS: await getSettings(env, true) }; }
import { orderForShipping, packingItems, activeFulfilments, updateTracking, cancelFulfilmentsFor } from './shopify.js';
import { codPrefer, planBasics, planShipment, bookShipment, publicRec, srPickups, ndrList, ndrAction, cancelShipment, refreshDocs, srConnected, srWallet } from './shiprocket.js';
import { packCfg, PACK_DEFAULTS, IN } from './packing.js';
import { pickOption } from './rates.js';
import { normState } from './revenue.js';
import { cfg as cfgShip, courierBlocked, eddDate } from './shipping.js';
import { isCollab } from './collab.js';
import { labelPdf } from './labels.js';
import { stopShipment, sweepCancelled, syncCancelledOrders, syncFulfilledOrders } from './ship-cancel.js';
import { stageOf, LABEL as STAGE_LABEL, refreshShipment, refreshDue, requestPickup, manifestUrl } from './ship-status.js';
import { audit as shipAudit, listIssues as shipIssues, fix as shipFix, dismissIssue, KINDS as ISSUE_KINDS, FIX_LABEL } from './ship-audit.js';
import { orderDetail, shipOrder, searchProducts, addTags, removeTags, cancelOrder, gql, ordersDelivCount } from './shopify.js';
const shopOrderShip = shipOrder;
import { fireTrigger, waGet, logMsg, viaG4w, metaFromDashboard, clearMetaCache, cartLink } from './whatsapp.js';
import * as g4w from './go4whatsup.js';
import { rupees } from './pricing.js';
import { metaCfg, pixelInfo, capiStats, resendDue, resendPurchases, META_DEFAULTS } from './meta.js';
import { nudgeOrders, nudgeBlock, lastMsgAt } from './cod-nudge.js';
import { codDue, cfg as partialCfg, decide as partialDecide, riskyPins, reasonText as partialReason, DEFAULTS as PARTIAL_DEFAULTS } from './partial-cod.js';

const now = () => Math.floor(Date.now() / 1000);
const digits = (x) => String(x || '').replace(/\D/g, '');
export const STEPS = ['cart', 'open', 'phone', 'pin', 'address', 'pay', 'submit', 'done'];
const STEP_LABEL = { cart: 'Cart (has items)', open: 'Opened checkout popup', phone: 'Entered phone number', pin: 'Entered PIN code', address: 'Filled address', pay: 'Chose payment method', submit: 'Tapped pay / place order', done: 'Order placed' };

/* ---------------- auth ---------------- */
const secretOf = (env) => env.ADMIN_SECRET || 'ik-admin|' + (env.DATABASE_URL || env.POSTGRES_URL || 'x');
const b64 = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s) => decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/'))));
async function makeToken(env, email) {
  const p = b64(JSON.stringify({ e: email, x: now() + 14 * 86400 }));
  return p + '.' + (await hmacSha256hex(secretOf(env), p));
}
async function checkToken(env, req) {
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
  const [p, sig] = t.split('.');
  if (!p || !sig || !safeEqual(await hmacSha256hex(secretOf(env), p), sig)) return null;
  try { const o = JSON.parse(unb64(p)); return o.x > now() ? o : null; } catch { return null; }
}
async function hashPw(salt, pw) { return sha256hex(`${salt}|${pw}|${secretOf({})}`); }

export async function handleLogin(req, env) {
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
  const hr = Math.floor(Date.now() / 3600000);
  const r = await env.DB.prepare('INSERT INTO rl (ip,hr,n) VALUES (?,?,1) ON CONFLICT(ip,hr) DO UPDATE SET n=rl.n+1 RETURNING n').bind('login:' + ip, hr).first();
  if ((r?.n || 1) > 15) return json({ ok: false, error: 'Too many attempts. Try again in an hour.' }, 429);
  const b = await req.json().catch(() => ({}));
  const email = String(b.email || '').trim().toLowerCase();
  const pw = String(b.password || '');
  let admin = (await getSettings(env, true)).admin;
  if (!admin) { /* first run: seed the test login */
    const salt = Math.random().toString(36).slice(2);
    admin = { email: 'shivangperplexity@gmail.com', salt, hash: await hashPw(salt, 'TEST123') };
    await putSetting(env, 'admin', admin);
  }
  if (email !== admin.email || !safeEqual(await hashPw(admin.salt, pw), admin.hash)) return json({ ok: false, error: 'Wrong email or password' }, 401);
  return json({ ok: true, token: await makeToken(env, email), email });
}

/* ---------------- tracking from the storefront ---------------- */
export async function handleTrack(req, env) {
  if (!env.DB) return json({ ok: true });
  const b = await req.json().catch(() => ({}));
  const sid = String(b.sid || '').slice(0, 40);
  const type = String(b.type || '').slice(0, 20);
  if (!sid || !STEPS.concat(['left', 'fail', 'method', 'upi', 'ping', 'view']).includes(type)) return json({ ok: false }, 400);
  /* 27 Nov 2026: a scraper network opens product pages from ~150 foreign IPs a minute (desktop, 1 view, no referrer).
     Shopify drops it from its analytics; we drop it here: page views / pings from outside India, or from a
     headless / bot browser, are not stored unless the visitor has given a phone (a real checkout). */
  {
    const cc = String(req.headers.get('x-vercel-ip-country') || '').toUpperCase();
    const uaBot = /headless|bot\b|crawl|spider|slurp|lighthouse|python|curl|wget|phantom|puppeteer|playwright/i.test(String(req.headers.get('user-agent') || ''));
    if ((type === 'view' || type === 'ping') && !cleanPhone(b.phone) && ((cc && cc !== 'IN') || uaBot)) return json({ ok: true, skipped: true });
  }
  /* Build 071x: every visitor (page views), with IP + browser so the same person in two tabs shows once */
  const ip = String(req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || '').split(',')[0].trim().slice(0, 64) || null;
  const ua = String(req.headers.get('user-agent') || '').slice(0, 160) || null;
  const vid = b.vid ? String(b.vid).slice(0, 40) : null;
  const t = now();
  const rank = STEPS.indexOf(type);
  const lines = Array.isArray(b.cart) ? b.cart.slice(0, 20).filter((l) => !/^partial payment$/i.test(String(l.t || '').trim())).map((l) => ({ t: String(l.t || '').slice(0, 80), q: +l.q || 1, p: +l.p || 0 })) : null;
  const value = lines ? lines.reduce((s, l) => s + l.p * l.q, 0) : null;
  const utm = b.utm && typeof b.utm === 'object' ? JSON.stringify(b.utm).slice(0, 800) : null;
  const src = b.utm?.utm_source ? String(b.utm.utm_source).slice(0, 40) : b.utm?.fbclid ? 'facebook' : null;
  const phone = cleanPhone(b.phone);
  await env.DB.prepare(
    `INSERT INTO sessions (sid,phone,name,device,cart_json,cart_value,step,max_step,method,source,utm_json,page,first_seen,last_seen,ip,ua,vid,views)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(sid) DO UPDATE SET phone=COALESCE(excluded.phone,sessions.phone), name=COALESCE(NULLIF(excluded.name,''),sessions.name),
       cart_json=COALESCE(excluded.cart_json,sessions.cart_json), cart_value=COALESCE(?,sessions.cart_value),
       step=CASE WHEN ?>=0 THEN excluded.step ELSE sessions.step END, max_step=GREATEST(sessions.max_step,excluded.max_step),
       method=COALESCE(excluded.method,sessions.method), source=COALESCE(sessions.source,excluded.source), utm_json=COALESCE(sessions.utm_json,excluded.utm_json),
       page=COALESCE(excluded.page,sessions.page), last_seen=excluded.last_seen,
       ip=COALESCE(excluded.ip,sessions.ip), ua=COALESCE(sessions.ua,excluded.ua), vid=COALESCE(sessions.vid,excluded.vid), views=COALESCE(sessions.views,0)+excluded.views`,
  ).bind(sid, phone, String(b.name || '').slice(0, 60), String(b.device || '').slice(0, 10), lines ? JSON.stringify(lines) : null, value ?? 0, rank >= 0 ? type : null, type === 'view' || type === 'ping' ? -1 : Math.max(rank, 0), b.method ? String(b.method).slice(0, 10) : null, src, utm, b.page ? String(b.page).slice(0, 200) : null, t, t, ip, ua, vid, type === 'view' ? 1 : 0, value, rank)
    .run();
  if (type !== 'ping' && type !== 'cart' && type !== 'view') await env.DB.prepare('INSERT INTO events (sid,ts,type,data) VALUES (?,?,?,?)').bind(sid, t, type, JSON.stringify(b.data || {}).slice(0, 300)).run();
  if (type === 'done') await env.DB.prepare("UPDATE sessions SET ordered=1, max_step=7 WHERE sid=?").bind(sid).run();
  return json({ ok: true });
}
export async function markSessionOrdered(env, sid, orderName) {
  if (!sid || !env.DB) return;
  await env.DB.prepare('UPDATE sessions SET ordered=1, max_step=7, step=?, order_name=? WHERE sid=?').bind('done', orderName || '', sid).run();
}

/* ---------------- risk score ---------------- */
export function scoreOrder(o, all) {
  const f = [];
  const add = (w, why) => f.push({ w, why });
  const total = (o.total_paise || 0) / 100;
  const others = all.filter((x) => x.phone === o.phone && x.txnid !== o.txnid);
  const before = others.filter((x) => x.created_at < o.created_at);
  if (o.method === 'cod' && Number(o.advance_paise) > 0) {
    add(6, `Partial COD: ₹${Number(o.advance_paise) / 100} paid online, rest on delivery`);
    if (o.confirmed_at) add(-12, 'Advance paid (counts as confirmed)');
  } else if (o.method === 'cod') {
    add(18, 'Cash on delivery');
    if (total > 3000) add(20, 'High COD value (over Rs 3,000)'); else if (total > 1500) add(10, 'COD value over Rs 1,500');
    if (!o.email) add(4, 'No email given');
    if (!o.confirmed_at && o.created_at < now() - 86400) add(18, 'Not confirmed on WhatsApp after 24h');
    if (o.confirmed_at) add(-30, 'Confirmed on WhatsApp');
  } else add(-22, 'Prepaid (paid online)');
  const cancelled = others.filter((x) => x.status === 'cancelled').length;
  if (cancelled) add(Math.min(40, 25 * cancelled), `${cancelled} earlier cancelled order(s) from this number`);
  const good = before.filter((x) => ['paid', 'placed'].includes(x.status) && x.shipped_at).length;
  if (good) add(-12, 'Repeat customer with shipped orders');
  if (others.some((x) => Math.abs(x.created_at - o.created_at) < 86400)) add(20, 'Another order from this number within 24h');
  const pinMates = all.filter((x) => x.pincode === o.pincode && x.phone !== o.phone && Math.abs(x.created_at - o.created_at) < 86400);
  if (pinMates.length >= 3) add(14, `${pinMates.length} orders from different numbers to this PIN in 24h`);
  const nm = `${o.first_name || ''} ${o.last_name || ''}`.trim();
  if (/\d/.test(nm) || /^(.)\1+$/.test(nm.replace(/\s/g, '')) || (nm.length < 4)) add(14, 'Name looks fake or too short');
  if (/(\d)\1{5,}/.test(o.phone || '') || /1234567|9876543|0123456/.test(o.phone || '')) add(25, 'Phone number looks fake');
  const hr = new Date((o.created_at + 19800) * 1000).getUTCHours();
  if (hr >= 0 && hr < 5) add(6, 'Ordered between midnight and 5am');
  const score = Math.max(0, Math.min(100, 12 + f.reduce((s, x) => s + x.w, 0)));
  const level = score >= 65 ? 'high' : score >= 35 ? 'medium' : 'low';
  const advice = { high: 'Call or WhatsApp to verify before shipping. Consider asking for prepaid.', medium: 'Ship once the customer confirms on WhatsApp.', low: 'Safe to ship.' }[level];
  return { score, level, factors: f.filter((x) => x.w !== 0).sort((a, b) => b.w - a.w), advice };
}
async function recentOrders(env, days = 90) {
  return (await env.DB.prepare("SELECT * FROM orders WHERE created_at>? AND status NOT IN ('pending_payment','failed','completing') ORDER BY created_at DESC LIMIT 800").bind(now() - days * 86400).all()).results;
}
const num = (v) => Number(v) || 0;
/** Orders that have a live (not cancelled) Shiprocket AWB. They count as shipped even if the Shopify fulfilment step failed. */
/* IST calendar day of a unix time, YYYY-MM-DD */
const ikDay = (t) => new Date((Number(t) + 19800) * 1000).toISOString().slice(0, 10);
/* our real delivery rate, last 60 days of parcels with a final outcome, COD and prepaid apart (shrunk toward a prior when few) */
async function deliveryRates(env) {
  const rows = (await env.DB.prepare(`SELECT CASE WHEN o.method='cod' THEN 'cod' ELSE 'prepaid' END m, s.stage, COUNT(*) n
    FROM shipments s JOIN orders o ON o.order_id = s.order_id
    WHERE s.stage IN ('delivered','rto') AND COALESCE(s.status,'') <> 'cancelled' AND s.created_at > ?::bigint GROUP BY 1, 2`).bind(Math.floor(Date.now() / 1000) - 60 * 86400).all()).results;
  const out = {};
  for (const [m, prior] of [['cod', 0.55], ['prepaid', 0.9]]) {
    const d = rows.filter((r) => r.m === m && r.stage === 'delivered').reduce((a, r) => a + Number(r.n), 0);
    const t = rows.filter((r) => r.m === m).reduce((a, r) => a + Number(r.n), 0);
    out[m] = { p: Math.round(((d + prior * 10) / (t + 10)) * 1000) / 1000, n: t };
  }
  return out;
}
/* Meta ad spend per IST day across the order dates shown (one insights call, cached 20 min) */
let SPEND_C = { at: 0, key: '', map: null };
async function dailyAdSpend(env, orders) {
  const days = orders.map((o) => ikDay(o.created_at)).sort();
  if (!days.length) return {};
  const since = days[0], until = days[days.length - 1], key = since + '|' + until;
  if (SPEND_C.key === key && Date.now() - SPEND_C.at < 20 * 60 * 1000) return SPEND_C.map;
  const M = await import('./meta-ads.js');
  const f = env.SETTINGS?.meta ? env : { ...env, SETTINGS: await getSettings(env) };
  const c = M.adsCfg(f);
  if (!c.token) return null;
  const rows = await M.all(f, `${c.account}/insights`, { level: 'account', time_increment: '1', fields: 'spend', time_range: JSON.stringify({ since, until }) }, 400);
  const map = {};
  for (const r of rows || []) map[r.date_start] = Number(r.spend) || 0;
  SPEND_C = { at: Date.now(), key, map };
  return map;
}
/* Shiprocket's serviceability per courier network (Delhivery, Xpressbees ...) for one order: the "delivers here" hint
   ShipPrime's plan uses (ShipPrime itself confirms a PIN only when it books). null when Shiprocket has no answer. */
async function spHintFrom(plan) {
  if (!plan || !((plan.options || []).length || (plan.excluded || []).length)) return null;
  const { familyOf } = await import('./courier-report.js');
  const hint = {};
  for (const o of [...(plan.options || []), ...(plan.excluded || [])]) {
    const f = familyOf(o.courier); if (!f) continue;
    const d = o.eddDate || eddDate(o.edd);
    const iso = d ? new Date(d.getTime() + 19800000).toISOString().slice(0, 10) : '';
    const h = (hint[f] = hint[f] || { ok: true, date: '' });
    if (iso && (!h.date || iso < h.date)) h.date = iso;
  }
  return hint;
}
async function spHintFor(fresh, order, row) {
  if (!srConnected(fresh)) return null;
  try { return await spHintFrom(await planShipment(fresh, order, row, { pickOption })); } catch (e) { return null; }
}
async function bookedMap(env) {
  const rows = (await env.DB.prepare("SELECT order_id, awb, courier, fulfil_error, cancel_state, charge_paise, stage, provider FROM shipments WHERE awb IS NOT NULL AND awb<>'' AND COALESCE(status,'')<>'cancelled'").all()).results;
  return Object.fromEntries(rows.map((r) => [String(r.order_id), r]));
}
function orderOut(o, all) {
  const r = scoreOrder(o, all);
  return {
    id: o.order_id, name: o.order_name, txnid: o.txnid, method: o.method, status: o.status, total: num(o.total_paise) / 100, phone: o.phone, customer: `${o.first_name || ''} ${o.last_name || ''}`.trim(),
    city: o.city, pincode: o.pincode, state: o.state_code, created_at: num(o.created_at), confirmed_at: num(o.confirmed_at) || null, shipped_at: num(o.shipped_at) || null, packed_at: num(o.packed_at) || null, tracking: o.tracking || '',
    risk: r.score, level: r.level,
    advance: num(o.advance_paise) / 100, cod_due: codDue(o) / 100, gk_risk: String(o.gk_risk || '').trim(), gk_reason: o.gk_reason || '',
    sr_risk: o.sr_risk || '', sr_score: o.sr_score == null ? null : Number(o.sr_score), sr_reason: o.sr_reason || '', sr_addr: o.sr_addr || '',
    /* pay-online offer: paid (converted, with what they paid), or open until convert_expires_at */
    converted: !!o.converted_at, paid_online: o.converted_at ? num(o.paid_paise) / 100 : 0, marked_prepaid: /^manual/.test(String(o.convert_txnid || '')),
    collab: isCollab(o.source_url), otp: !!o.otp_at,
    offer_until: !o.converted_at && num(o.convert_expires_at) > now() ? num(o.convert_expires_at) : null, offer_sent: num(o.convert_offer_at) || null,
    nudge_count: num(o.nudge_count), nudged_at: num(o.nudged_at) || null, last_msg_at: lastMsgAt(o), nudge_block: o.method === 'cod' && !o.confirmed_at ? nudgeBlock(o) : '',
  };
}

/** Called right after an order exists: tag Shopify if risky and ping the admin. */
export async function afterOrderRisk(env, row, order) {
  try {
    const all = await recentOrders(env, 90);
    const o = all.find((x) => x.txnid === row.txnid);
    if (!o) return;
    const r = scoreOrder(o, all);
    const gid = order.id || `gid://shopify/Order/${order.legacyResourceId}`;
    await addTags(env, gid, ['risk-' + r.level]);
    const total = rupees(row.total ?? row.total_paise);
    const tasks = [fireTrigger(env, 'admin_new_order', { to: env.WA_ADMIN_PHONE, vars: { order: order.name, total, method: row.method === 'cod' ? 'COD' : 'Prepaid', risk: `${r.score} (${r.level})` }, orderName: order.name })];
    if (r.score >= 65) tasks.push(fireTrigger(env, 'admin_high_risk', { to: env.WA_ADMIN_PHONE, vars: { order: order.name, risk: String(r.score), reasons: r.factors.filter((x) => x.w > 0).slice(0, 3).map((x) => x.why).join('; ') }, orderName: order.name }));
    await Promise.all(tasks);
  } catch (e) { console.error('risk', e); }
}

/* ---------------- RPC ---------------- */
async function runRates(env, { pin, cod, amount, weight_g }) {
  const { compareRates } = await import('./rates.js');
  const fresh = await withSettingsFresh(env);
  if (weight_g) fresh.SETTINGS = { ...fresh.SETTINGS, shipping: { ...fresh.SETTINGS.shipping, weight_g } };
  return { pin, cod, amount, ...(await compareRates(fresh, { pin, cod, amount })) };
}
const dayOut = (d) => (d ? d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) : '');
function ratesOut(r) {
  const tag = (o) => o && `${o.provider}|${o.courier}`;
  return {
    ok: true, pin: r.pin, cod: r.cod, policy: r.policy, tolerance_days: r.toleranceDays, connected: r.connected, errors: r.errors,
    pick: tag(r.pick), cheapest: tag(r.cheapest), fastest: tag(r.fastest),
    options: r.options.map((o) => ({ key: tag(o), provider: o.providerLabel, courier: o.courier, charge: o.charge, freight: o.freight, cod_fee: o.cod, edd: dayOut(o.eddDate), days: o.eddDate ? Math.max(1, Math.round((o.eddDate - Date.now()) / 86400000)) : null })),
    saving_vs_dearest: r.options.length > 1 ? Math.round((Math.max(...r.options.map((o) => o.charge ?? 0)) - (r.pick?.charge ?? 0)) * 100) / 100 : 0,
  };
}
export async function shipCtx(env, id) {
  const row = await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(String(id)).first();
  if (!row) throw new Error('Order not found');
  if (row.status === 'cancelled') throw new Error('This order is cancelled');
  const fresh = await withSettingsFresh(env);
  const order = await orderForShipping(env, row.order_id);
  if (!order) throw new Error('Order not found in Shopify');
  if (order.cancelled) throw new Error('This order is cancelled in Shopify');
  return { fresh, row, order };
}
/* envelope sizes are edited in inches in the dashboard and stored in cm */
function packUi(p) {
  const c = packCfg(p), r2 = (n) => Math.round(n * 100) / 100;
  return { a_l: r2(c.env_a[0] / IN), a_b: r2(c.env_a[1] / IN), cap_a: c.cap_a, b_l: r2(c.env_b[0] / IN), b_b: r2(c.env_b[1] / IN), cap_b: c.cap_b, pad_cm: c.pad_cm, base_h_cm: c.base_h_cm, step_h_cm: c.step_h_cm, roll_l: c.roll[0], roll_b: c.roll[1], roll_h: c.roll[2], env_weight_g: c.env_weight_g, tattoo_weight_g: c.tattoo_weight_g };
}
function packFromUi(u) {
  const n = (v, d, lo = 0.1, hi = 200) => { const x = Number(v); return Number.isFinite(x) && x >= lo && x <= hi ? x : d; };
  const d = packUi({});
  return { env_a_l: n(u.a_l, d.a_l) * IN, env_a_b: n(u.a_b, d.a_b) * IN, cap_a: Math.round(n(u.cap_a, d.cap_a, 1, 50)), env_b_l: n(u.b_l, d.b_l) * IN, env_b_b: n(u.b_b, d.b_b) * IN, cap_b: Math.round(n(u.cap_b, d.cap_b, 1, 50)),
    pad_cm: n(u.pad_cm, d.pad_cm, 0, 20), base_h_cm: n(u.base_h_cm, d.base_h_cm), step_h_cm: n(u.step_h_cm, d.step_h_cm, 0, 20), roll_l: n(u.roll_l, d.roll_l), roll_b: n(u.roll_b, d.roll_b), roll_h: n(u.roll_h, d.roll_h), env_weight_g: n(u.env_weight_g, d.env_weight_g, 0, 500), tattoo_weight_g: n(u.tattoo_weight_g, d.tattoo_weight_g, 1, 1000) };
}
const mask = (v) => (v ? '••••••' + String(v).slice(-4) : '');
const IST = 19800;

async function liveData(env) {
  const t = now();
  const all = (await env.DB.prepare('SELECT * FROM sessions WHERE last_seen>? ORDER BY last_seen DESC LIMIT 300').bind(t - 1800).all()).results;
  /* Build 071x: two tabs / two sessions of the same person (same IP + same browser, or same visitor id) show as one card */
  const seen = new Map(), rows = [];
  for (const s of all) {
    const k = s.vid ? 'v' + s.vid : s.ip && s.ua ? 'i' + s.ip + '|' + s.ua : 's' + s.sid;
    const k2 = s.ip && s.ua ? 'i' + s.ip + '|' + s.ua : null;
    const hit = seen.get(k) || (k2 && seen.get(k2));
    if (hit) { hit._tabs++; if (num(s.max_step) > num(hit.max_step) || (!hit.phone && s.phone)) Object.assign(hit, s, { _tabs: hit._tabs, last_seen: Math.max(num(hit.last_seen), num(s.last_seen)) }); continue; }
    const r = { ...s, _tabs: 1 }; rows.push(r); seen.set(k, r); if (k2) seen.set(k2, r);
  }
  const mapped = rows.slice(0, 150).map((s) => ({
    sid: s.sid.slice(0, 8), phone: s.phone, name: s.name, device: s.device, step: s.step || (num(s.max_step) < 0 ? 'view' : 'cart'), max_step: num(s.max_step), method: s.method, source: s.source || 'direct',
    cart: JSON.parse(s.cart_json || '[]'), value: num(s.cart_value), ordered: !!s.ordered, order: s.order_name, last_seen: num(s.last_seen), first_seen: num(s.first_seen), active: t - num(s.last_seen) < 90,
    page: s.page || '', ip: s.ip || '', views: num(s.views), tabs: s._tabs,
  }));
  /* When each phone was last nudged, so the Live tab can show it next to the Nudge button. */
  const phones = [...new Set(mapped.map((s) => s.phone).filter(Boolean))];
  if (phones.length) {
    const ls = (await env.DB.prepare(`SELECT phone, nudged_at FROM leads WHERE phone IN (${phones.map(() => '?').join(',')})`).bind(...phones).all()).results;
    const by = Object.fromEntries(ls.map((l) => [l.phone, num(l.nudged_at) || null]));
    mapped.forEach((s) => { s.nudged_at = s.phone ? by[s.phone] || null : null; });
  }
  return { now: t, active: mapped.filter((s) => s.active && !s.ordered && s.value > 0).length, visitors: mapped.filter((s) => s.active).length, sessions: mapped };
}

async function analytics(env, days) {
  const since = now() - days * 86400;
  const q = (sql, ...a) => env.DB.prepare(sql).bind(...a).all().then((r) => r.results);
  const [funnel, left, daily, sources, devices, orders, msgs, leads] = await Promise.all([
    q('SELECT max_step, COUNT(*) n FROM sessions WHERE first_seen>? AND max_step>=0 GROUP BY max_step', since),
    q('SELECT max_step, COUNT(*) n, COALESCE(SUM(cart_value),0) v FROM sessions WHERE first_seen>? AND ordered=0 AND max_step>=0 GROUP BY max_step', since),
    q(`SELECT ((created_at+${IST})/86400) d, COUNT(*) n, SUM(total_paise) v, SUM(CASE WHEN method='cod' THEN 1 ELSE 0 END) cod FROM orders WHERE created_at>? AND status NOT IN ('pending_payment','failed','completing','cancelled') GROUP BY 1 ORDER BY 1`, since),
    q("SELECT COALESCE(source,'direct') s, COUNT(*) sessions, SUM(ordered) orders FROM sessions WHERE first_seen>? GROUP BY 1 ORDER BY 2 DESC LIMIT 8", since),
    q("SELECT COALESCE(NULLIF(device,''),'unknown') d, COUNT(*) sessions, SUM(ordered) orders FROM sessions WHERE first_seen>? GROUP BY 1", since),
    q("SELECT method, status, COUNT(*) n, SUM(total_paise) v FROM orders WHERE created_at>? AND status NOT IN ('pending_payment','failed','completing') GROUP BY 1,2", since),
    q('SELECT trigger, status, COUNT(*) n FROM messages WHERE ts>? AND direction=\'out\' GROUP BY 1,2', since),
    q("SELECT COUNT(*) n FROM leads WHERE status='open' AND updated_at>?", since),
  ]);
  const byStep = Array(8).fill(0);
  funnel.forEach((r) => { byStep[num(r.max_step)] = num(r.n); });
  const reached = byStep.map((_, i) => byStep.slice(i).reduce((s, x) => s + x, 0));
  const kept = orders.filter((o) => o.status !== 'cancelled');
  const rev = kept.reduce((s, o) => s + num(o.v), 0);
  const cnt = kept.reduce((s, o) => s + num(o.n), 0);
  return {
    days, funnel: STEPS.map((s, i) => ({ step: s, label: STEP_LABEL[s], n: reached[i] })),
    left: STEPS.map((s, i) => { const r = left.find((x) => num(x.max_step) === i); return { step: s, label: STEP_LABEL[s], n: r ? num(r.n) : 0, value: r ? num(r.v) / 100 : 0 }; }).filter((x) => x.step !== 'done'),
    daily: daily.map((r) => ({ day: new Date(num(r.d) * 86400000).toISOString().slice(0, 10), orders: num(r.n), revenue: num(r.v) / 100, cod: num(r.cod) })),
    sources, devices,
    kpi: {
      orders: cnt, revenue: rev / 100, aov: cnt ? rev / cnt / 100 : 0, cod: kept.filter((o) => o.method === 'cod').reduce((s, o) => s + num(o.n), 0), prepaid: kept.filter((o) => o.method !== 'cod').reduce((s, o) => s + num(o.n), 0),
      cancelled: orders.filter((o) => o.status === 'cancelled').reduce((s, o) => s + num(o.n), 0), sessions: reached[0], conv: reached[0] ? (cnt / reached[0]) * 100 : 0, open_leads: num(leads[0]?.n),
    },
    messages: msgs,
  };
}

/**
 * Mark a booked order fulfilled in Shopify (tracking = the Shiprocket AWB) and send the WhatsApp "shipped" message.
 * Never throws: returns '' when done, otherwise the reason (also saved on the shipment so the dashboard can show it).
 */
/**
 * Mark orders packed (or not). Only orders that are not shipped / cancelled. The Shopify order gets a "packed" tag
 * so the state is visible there too (best effort). Returns per-order results.
 */
export async function packOrders(env, ids, packed) {
  ids = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))].slice(0, 200);
  if (!ids.length) throw new Error('Select at least one order');
  const rows = (await env.DB.prepare(`SELECT order_id, order_name, status, shipped_at, packed_at FROM orders WHERE order_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results;
  const booked = await bookedMap(env).catch(() => ({}));
  const t = now(), results = [];
  for (const id of ids) {
    const o = rows.find((r) => String(r.order_id) === id);
    if (!o) { results.push({ id, name: id, ok: false, note: 'Order not found' }); continue; }
    if (o.status === 'cancelled') { results.push({ id, name: o.order_name, ok: false, note: 'Cancelled' }); continue; }
    if (booked[id] && booked[id].cancel_state === 'picked') { results.push({ id, name: o.order_name, ok: false, note: 'Already picked up by the courier' }); continue; }
    await env.DB.prepare('UPDATE orders SET packed_at=? WHERE order_id=?').bind(packed ? t : null, id).run();
    const gid = `gid://shopify/Order/${id}`;
    try { if (packed) await addTags(env, gid, ['packed']); else await removeTags(env, gid, ['packed']); } catch { /* tag is cosmetic */ }
    results.push({ id, name: o.order_name, ok: true, note: packed ? 'Packed' : 'Not packed' });
  }
  return results;
}

/** Cancel one order: Shiprocket pickup first (never after the courier has it), then the Shopify order. Throws with a plain reason. */
async function cancelOne(env, id) {
  const gid = `gid://shopify/Order/${id}`;
  const stop = await stopShipment(env, id, 'Cancelled from the dashboard');
  if (stop.state === 'picked') throw new Error('The courier has already picked this parcel up, so it cannot be cancelled here. Ask Shiprocket for RTO.');
  if (stop.state === 'error') {
    /* Shiprocket is down: remember it; the cron (every few minutes) cancels the pickup and then the Shopify order */
    await env.DB.prepare("UPDATE shipments SET cancel_state='queued', cancel_note=?, updated_at=? WHERE order_id=? AND COALESCE(status,'')<>'cancelled'").bind('Cancel queued: ' + String(stop.note || '').slice(0, 300), now(), String(id)).run();
    return { queued: true, note: 'Queued: Shiprocket is not responding right now, so the pickup and then the order are cancelled automatically within a few minutes' };
  }
  await cancelOrder(env, gid, 'Cancelled from Ink Kulture dashboard');
  await env.DB.prepare("UPDATE orders SET status='cancelled', packed_at=NULL WHERE order_id=?").bind(String(id)).run();
  return { queued: false };
}

/** Live (not cancelled) shipment rows for these order ids. */
async function shipRecs(env, ids, max) {
  ids = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))].slice(0, max);
  if (!ids.length) throw new Error('Select at least one shipment');
  return (await env.DB.prepare(`SELECT * FROM shipments WHERE order_id IN (${ids.map(() => '?').join(',')}) AND awb IS NOT NULL AND awb<>'' AND COALESCE(status,'')<>'cancelled'`).bind(...ids).all()).results;
}

/** The WhatsApp tracking row follows the live AWB: a new AWB (rebook) restarts it, the same AWB leaves it alone. */
async function syncTrackRow(env, id, awb, courier, url) {
  const t = now();
  await env.DB.prepare(`INSERT INTO ship_track (order_id, awb, courier, url, status, sent, checked_at, done, updated_at) VALUES (?,?,?,?,NULL,'{}',0,FALSE,?)
    ON CONFLICT (order_id) DO UPDATE SET awb=excluded.awb, courier=excluded.courier, url=excluded.url, status=NULL, sent='{}', checked_at=0, done=FALSE, updated_at=excluded.updated_at
    WHERE ship_track.awb IS DISTINCT FROM excluded.awb OR ship_track.done = TRUE`).bind(String(id), String(awb), courier, url || `https://shiprocket.co/tracking/${awb}`, t).run().catch(() => {});
}

/**
 * Make Shopify show this order as shipped with the live Shiprocket AWB. Idempotent:
 *  - not fulfilled yet            -> fulfilmentCreate
 *  - fulfilled with the same AWB  -> nothing to do
 *  - fulfilled with another AWB   -> after a rebook: retarget the fulfilment's tracking to the new AWB (or undo + refulfil)
 * Returns '' on success or the reason it could not (kept on the shipment row; the cron retries).
 */
export async function fulfilBooked(env, id) {
  const rec = await env.DB.prepare('SELECT * FROM shipments WHERE order_id=?').bind(String(id)).first();
  if (!rec?.awb) return 'No Shiprocket AWB for this order yet';
  const courier = rec.courier || (rec.provider === 'shipprime' ? 'ShipPrime' : 'Shiprocket'), awb = String(rec.awb), url = trackUrlOf(rec);
  let err = '';
  /* Shopify's "Shipping confirmation" email (tracking link) goes to customers who gave an email; mail.ship=false turns it off */
  const notify = ((env.SETTINGS || await getSettings(env)).mail || {}).ship !== false;
  try { await ACTIONS.ship(env, { id, company: courier, number: awb, url, notify }); }
  catch (e) {
    err = String(e.message || e);
    if (/Nothing left to fulfil/.test(err)) {
      try {
        const f = await activeFulfilments(env, String(id));
        const same = f.list.find((x) => x.numbers.includes(awb)), other = f.list.find((x) => !x.numbers.includes(awb));
        if (!same && other) {                                    // rebooked: Shopify still carries the old AWB
          try { await updateTracking(env, other.id, { company: courier, number: awb, url }); }
          catch (e2) {
            if (!/Access denied/i.test(String(e2.message))) throw e2;
            await cancelFulfilmentsFor(env, String(id), other.numbers[0]);     // may need write_fulfillments; its own message explains
            await shipOrder(env, String(id), { company: courier, number: awb, url, notify: false });
          }
        }
        if (same || other || (f.status && f.status !== 'UNFULFILLED')) err = '';   // Shopify shows it shipped (with this AWB where it can)
      } catch (e3) { err = String(e3.message || e3); }
    }
  }
  if (!err) {
    await env.DB.prepare('UPDATE orders SET shipped_at=COALESCE(shipped_at, ?), tracking=? WHERE order_id=?').bind(now(), `${courier} ${awb}`, String(id)).run();
    await syncTrackRow(env, id, awb, courier, url);
  }
  await env.DB.prepare('UPDATE shipments SET fulfil_error=? WHERE order_id=?').bind(err ? err.slice(0, 400) : null, String(id)).run();
  return err;
}

/** People for a Meta customer list: phone with 91, first/last name, city, state code, PIN. Opted-out numbers are left out. */
async function audienceRows(env, kind) {
  const q = async (sql, ...v) => (await env.DB.prepare(sql).bind(...v).all()).results;
  const t = now(), p10 = (x) => String(x || '').replace(/\D/g, '').slice(-10);
  const opt = new Set((await q('SELECT phone FROM wa_optout')).map((r) => p10(r.phone)));
  const rows = new Map();
  const add = (r) => { const ph = p10(r.phone); if (!/^[6-9]\d{9}$/.test(ph) || rows.has(ph) || opt.has(ph)) return; const [fn, ...ln] = String(r.name || r.first_name || '').trim().split(/\s+/); rows.set(ph, { phone: '91' + ph, fn: fn || '', ln: r.last_name || ln.join(' ') || '', ct: r.city || '', st: r.state_code || '', zip: r.pincode || '' }); };
  if (kind === 'nonbuyers') {
    const buyers = new Set((await q("SELECT phone FROM orders WHERE order_id IS NOT NULL AND status<>'cancelled'")).map((r) => p10(r.phone)));
    for (const r of await q('SELECT phone, name, pincode FROM leads WHERE updated_at>?', t - 90 * 86400)) if (!buyers.has(p10(r.phone))) add(r);
    for (const r of await q("SELECT DISTINCT phone FROM messages WHERE direction='in' AND ts>?", t - 90 * 86400)) if (!buyers.has(p10(r.phone))) add(r);
  } else if (kind === 'buyers') {
    for (const r of await q("SELECT phone, first_name, last_name, city, state_code, pincode FROM orders WHERE order_id IS NOT NULL AND status<>'cancelled' ORDER BY created_at DESC")) add(r);
  } else if (kind === 'rto') {
    /* people Meta should stay away from: parcels that came back, and orders cancelled before dispatch */
    for (const r of await q("SELECT o.phone, o.first_name, o.last_name, o.city, o.state_code, o.pincode FROM orders o JOIN shipments s ON s.order_id=o.order_id WHERE s.stage IN ('rto','returned','rto_delivered') ORDER BY o.created_at DESC")) add(r);
    for (const r of await q("SELECT phone, first_name, last_name, city, state_code, pincode FROM orders WHERE order_id IS NOT NULL AND status='cancelled' ORDER BY created_at DESC")) add(r);
  } else {
    /* delivered parcels + every prepaid order: the people who actually pay */
    for (const r of await q("SELECT o.phone, o.first_name, o.last_name, o.city, o.state_code, o.pincode FROM orders o JOIN shipments s ON s.order_id=o.order_id WHERE s.stage='delivered' ORDER BY o.created_at DESC")) add(r);
    for (const r of await q("SELECT phone, first_name, last_name, city, state_code, pincode FROM orders WHERE order_id IS NOT NULL AND method='prepaid' AND status='paid' ORDER BY created_at DESC")) add(r);
  }
  return [...rows.values()];
}

const ACTIONS = {
  async live(env) { return liveData(env); },
  /* CodWing: one Shopify app per seller (lib/cw/apps.js). Secrets are pasted by the owner on app.codwing.com/partner. */
  async cw_apps(env) {
    const { APPS_DDL, listApps } = await import('./cw/apps.js');
    for (const q of ['CREATE TABLE IF NOT EXISTS cw_shops (shop TEXT PRIMARY KEY, token_box TEXT, scopes TEXT, installed_at BIGINT, uninstalled_at BIGINT, settings TEXT, secrets_box TEXT, updated_at BIGINT)', ...APPS_DDL]) await env.DB.prepare(q).run();
    return listApps(env);
  },
  async cw_app_save(env, b = {}) {
    const { APPS_DDL, saveApp } = await import('./cw/apps.js');
    for (const q of APPS_DDL) await env.DB.prepare(q).run().catch(() => {});
    return { app: await saveApp(env, b) };
  },
  /* Diagnostics: checkout failures ('fail' events) and step events per hour, for "why did conversion drop" */
  async checkout_fails(env, b = {}) {
    const hours = Math.min(96, Math.max(1, Number(b.hours) || 48)); const since = now() - hours * 3600;
    const q = (sql, ...a) => env.DB.prepare(sql).bind(...a).all().then((r) => r.results).catch((e) => [{ error: String(e.message), sql: sql.slice(0, 60) }]);
    const [fails, steps, orders] = await Promise.all([
      q("SELECT ts, sid, data FROM events WHERE type='fail' AND ts>?::bigint ORDER BY ts DESC LIMIT 200", since),
      q(`SELECT ((ts+${IST})/3600)%24 h, ((ts+${IST})/86400) d, type, COUNT(*) n FROM events WHERE ts>?::bigint AND type IN ('open','phone','submit','done','fail') GROUP BY 1,2,3 ORDER BY 2,1`, since),
      q(`SELECT ((created_at+${IST})/86400) d, method, status, COUNT(*) n FROM orders WHERE created_at>?::bigint GROUP BY 1,2,3 ORDER BY 1`, since),
    ]);
    const [otps, stuck] = await Promise.all([
      q(`SELECT ((sent_at+${IST})/86400) d, COUNT(*) sent, SUM(CASE WHEN verified_at IS NOT NULL THEN 1 ELSE 0 END) verified, SUM(CASE WHEN COALESCE(drank,0)>=9 THEN 1 ELSE 0 END) undelivered, SUM(CASE WHEN COALESCE(drank,0) BETWEEN 2 AND 8 THEN 1 ELSE 0 END) delivered FROM cod_otps WHERE sent_at>?::bigint GROUP BY 1 ORDER BY 1`, since),
      q(`SELECT ((first_seen+${IST})/86400) d, COALESCE(method,'unknown') method, step, COUNT(*) n FROM sessions WHERE first_seen>?::bigint AND ordered=0 AND max_step>=6 GROUP BY 1,2,3 ORDER BY 1`, since),
    ]);
    const partials = await q(`SELECT ((created_at+${IST})/86400) d, status, state_code, pincode, partial_reason, advance_paise, total_paise, ((created_at+${IST})%86400)/3600 h FROM orders WHERE created_at>?::bigint AND advance_paise IS NOT NULL ORDER BY created_at DESC LIMIT 60`, since);
    const byMsg = {}; for (const f of fails) { let m = ''; try { const d = JSON.parse(f.data || '{}'); m = String(d.error || d.msg || d.reason || f.data).slice(0, 120); } catch { m = String(f.data).slice(0, 120); } byMsg[m] = (byMsg[m] || 0) + 1; }
    return { ok: true, hours, fail_count: fails.length, by_message: Object.entries(byMsg).sort((a, b2) => b2[1] - a[1]), recent: fails.slice(0, 40).map((f) => ({ at: new Date((Number(f.ts) + IST) * 1000).toISOString().slice(5, 16), data: f.data })), steps: b.steps ? steps : undefined, orders, otps, stuck, partials };
  },
  /* Diagnostics: every checkout session that got past the cart in the last hours, event by event (phones shown as last 4) */
  /* Paid UPI attempts that never became orders (the cron does the last 48 h; this can look further back) */
  async payu_sweep(env, b = {}) {
    const { payuSweep } = await import('./app.js');
    return { ok: true, ...(await payuSweep(env, { maxAge: Math.min(14, Number(b.days) || 2) * 86400, limit: Math.min(150, Number(b.limit) || 40) })) };
  },
  /* What PayU's UPI intent looks like (a ₹1 probe attempt that is never paid): which parameters the UPI app receives */
  async upi_probe(env) {
    const { buildPayuForm, upiIntent } = await import('./payu.js');
    const txnid = 'probe' + Date.now();
    const payu = await buildPayuForm(env, { txnid, amount: '1.00', productinfo: 'Ink Kulture probe', firstname: 'Probe', email: 'orders@inkkulture.in', phone: '9999999999', surl: `${env.WORKER_URL}/api/payu/return`, furl: `${env.WORKER_URL}/api/payu/return` });
    try { const u = await upiIntent(env, payu.fields, '', 'Mozilla/5.0 (Linux; Android 14) Mobile'); const q = Object.fromEntries(new URL(u.uri.replace('upi://pay?', 'https://x/?')).searchParams); return { ok: true, params: Object.keys(q), pa: q.pa, pn: q.pn, mc: q.mc, mode: q.mode, purpose: q.purpose, has_sign: !!q.sign, tr: q.tr, tn: q.tn, am: q.am }; }
    catch (e) { return { ok: false, error: String(e.message).slice(0, 400) }; }
  },
  /* Same-hours funnel for the last N days (IST days, cut at the current hour so today compares fairly), by method */
  async funnel_days(env, b = {}) {
    const days = Math.min(14, Math.max(2, Number(b.days) || 4));
    const t = now(), hNow = new Date((t + IST) * 1000).getUTCHours(), cut = b.full ? 24 : hNow + 1;
    const q = (sql, ...a) => env.DB.prepare(sql).bind(...a).all().then((r) => r.results).catch((e) => [{ error: String(e.message) }]);
    const rows = await q(`SELECT ((first_seen+${IST})/86400) d, COALESCE(method,'-') m, max_step s, ordered o, COUNT(*) n FROM sessions WHERE first_seen>?::bigint AND max_step>=0 AND ((first_seen+${IST})%86400)/3600 < ? GROUP BY 1,2,3,4`, t - days * 86400, cut);
    const otp = await q(`SELECT ((sent_at+${IST})/86400) d, COUNT(*) sent, SUM(CASE WHEN verified_at IS NOT NULL THEN 1 ELSE 0 END) ok FROM cod_otps WHERE sent_at>?::bigint AND ((sent_at+${IST})%86400)/3600 < ? GROUP BY 1`, t - days * 86400, cut);
    const ords = await q(`SELECT ((created_at+${IST})/86400) d, method, status, COUNT(*) n FROM orders WHERE created_at>?::bigint AND ((created_at+${IST})%86400)/3600 < ? GROUP BY 1,2,3`, t - days * 86400, cut);
    const out = {};
    for (const r of rows) {
      if (r.error) return { ok: false, error: r.error };
      const day = new Date(Number(r.d) * 86400000).toISOString().slice(0, 10), x = (out[day] ||= { sessions: 0, reached: {}, cod: { pay: 0, submit: 0, done: 0 }, online: { pay: 0, submit: 0, done: 0 } });
      const n = Number(r.n), st = Number(r.s); x.sessions += n;
      STEPS.forEach((name, i) => { if (st >= i) x.reached[name] = (x.reached[name] || 0) + n; });
      const k = r.m === 'cod' ? 'cod' : r.m === '-' ? null : 'online';
      if (k) { if (st >= 5) x[k].pay += n; if (st >= 6) x[k].submit += n; if (Number(r.o)) x[k].done += n; }
    }
    for (const r of otp) { const day = new Date(Number(r.d) * 86400000).toISOString().slice(0, 10); if (out[day]) out[day].otp = { sent: Number(r.sent), verified: Number(r.ok) }; }
    for (const r of ords) { const day = new Date(Number(r.d) * 86400000).toISOString().slice(0, 10); if (out[day]) (out[day].orders ||= {})[r.method + ':' + r.status] = Number(r.n); }
    return { ok: true, until_hour: cut, days: out };
  },
  async journey(env, b = {}) {
    const hours = Math.min(24, Math.max(1, Number(b.hours) || 3)); const since = now() - hours * 3600;
    const q = (sql, ...a) => env.DB.prepare(sql).bind(...a).all().then((r) => r.results).catch((e) => [{ error: String(e.message) }]);
    const t = (x) => new Date((Number(x) + IST) * 1000).toISOString().slice(11, 19);
    const mask = (p) => (p ? '…' + String(p).slice(-4) : '');
    const ev = await q("SELECT ts, sid, type, data FROM events WHERE ts>?::bigint AND type NOT IN ('ping','view') ORDER BY ts ASC LIMIT 1500", since);
    const by = {};
    for (const e of ev) { (by[e.sid] ||= []).push(t(e.ts) + ' ' + e.type + (e.data && e.data !== '{}' && !/^\{"cart"/.test(e.data) ? ' ' + String(e.data).slice(0, 140) : '')); }
    const sess = await q("SELECT sid, phone, method, step, max_step, ordered, order_name, source FROM sessions WHERE last_seen>?::bigint AND max_step>=2 ORDER BY last_seen DESC LIMIT 60", since);
    const orders = await q("SELECT created_at, method, status, order_name, phone, total_paise FROM orders WHERE created_at>?::bigint ORDER BY created_at DESC LIMIT 60", since);
    const otps = await q("SELECT phone, sent_at, verified_at, drank, tries FROM cod_otps WHERE sent_at>?::bigint ORDER BY sent_at DESC LIMIT 60", since).catch(() => []);
    /* prepaid health: per IST day, and PayU's own answer for the latest unpaid attempts */
    const prepaid = await q(`SELECT ((created_at+${IST})/86400) d, status, COUNT(*) n FROM orders WHERE method='prepaid' AND created_at>?::bigint GROUP BY 1,2 ORDER BY 1`, now() - 7 * 86400);
    let payu = [];
    if (b.payu) {
      const { verifyPayment } = await import('./payu.js');
      const pend = await q(`SELECT txnid, created_at, phone, status FROM orders WHERE (method='prepaid' OR COALESCE(advance_paise,0)>0) AND created_at>?::bigint ${b.payu_days ? "AND status IN ('pending_payment','failed')" : ''} ORDER BY created_at DESC LIMIT 80`, b.payu_days ? now() - Math.min(14, Number(b.payu_days)) * 86400 : since);
      payu = await Promise.all(pend.map(async (p) => ({ at: new Date((Number(p.created_at) + IST) * 1000).toISOString().slice(5, 16), phone: mask(p.phone), ours: p.status, payu: await verifyPayment(env, p.txnid).then((v) => v || 'not found').catch((e) => 'err ' + e.message) })));
    }
    return { ok: true, hours, prepaid: prepaid.map((r) => ({ day: new Date(Number(r.d) * 86400000).toISOString().slice(0, 10), status: r.status, n: Number(r.n) })), payu,
      sessions: sess.map((x) => ({ sid: String(x.sid).slice(0, 8), phone: mask(x.phone), method: x.method, step: x.step, max: x.max_step, ordered: x.ordered, order: x.order_name, src: x.source, events: (by[x.sid] || []).slice(-25) })),
      orders: orders.map((o) => ({ at: t(o.created_at), method: o.method, status: o.status, name: o.order_name, phone: mask(o.phone), rs: Math.round(Number(o.total_paise) / 100) })),
      otps: Array.isArray(otps) ? otps.map((o) => ({ phone: mask(o.phone), sent: t(o.sent_at), verified: o.verified_at ? t(o.verified_at) : null, drank: o.drank, tries: o.tries })) : otps };
  },
  async analytics(env, b) { return analytics(env, Math.min(90, Math.max(1, +b.days || 7))); },
  async orders(env, b) {
    const [all, booked] = await Promise.all([recentOrders(env, 90), bookedMap(env).catch(() => ({}))]);
    /* orders cancelled in Shopify / by another COD app: catch them now (user-triggered loads only; the cron does the rest) */
    if (b.fresh) {
      try {
        const open = all.filter((o) => !o.shipped_at && !booked[String(o.order_id)] && o.status !== 'cancelled' && o.order_id).slice(0, 150).map((o) => String(o.order_id));
        const gone = new Set(await syncCancelledOrders(env, open));
        all.forEach((o) => { if (gone.has(String(o.order_id))) o.status = 'cancelled'; });
        /* ... and orders Shopify already shows as fulfilled (shipped another way): they leave "To ship" too */
        const shipped = new Set(await syncFulfilledOrders(env, open.filter((id) => !gone.has(id))));
        all.forEach((o) => { if (shipped.has(String(o.order_id))) { o.shipped_at = o.shipped_at || now(); o.tracking = o.tracking || 'Fulfilled in Shopify'; } });
      } catch (e) { console.error('orders cancel sync', e.message); }
    }
    let list = all.map((o) => {
      const x = orderOut(o, all), s = booked[String(o.order_id)];
      if (s) { x.booked = true; x.awb = s.awb; x.courier = s.courier; x.fulfil_error = s.fulfil_error || ''; }
      x.shipped = !!(x.shipped_at || x.booked);   // shipped_at is only set once Shopify is fulfilled; a booked AWB is shipped too
      return x;
    });
    /* GoKwik's deliver_order_count (Shopify order attribute) for orders not shipped yet, shown on To ship */
    try {
      const ids = list.filter((x) => !x.shipped && x.status !== 'cancelled' && x.id).slice(0, 200).map((x) => String(x.id));
      const dm = ids.length ? await ordersDelivCount(env, ids) : {};
      list.forEach((x) => { const v = dm[String(x.id)]; x.deliv = v === undefined ? null : v; });
    } catch (e) { console.error('deliv count', e.message); }
    /* customers who tapped "Address is correct" on the old address check, or Confirm on the order-confirm message (OC_OK) */
    try {
      const names = list.filter((x) => !x.shipped && x.status !== 'cancelled' && x.name).slice(0, 300).map((x) => String(x.name));
      if (names.length) {
        const { results } = await env.DB.prepare("SELECT DISTINCT order_name FROM messages WHERE template IN ('ADDR_OK','OC_OK') AND direction='in' AND order_name = ANY(?)").bind(names).all();
        const ok = new Set((results || []).map((r) => String(r.order_name)));
        list.forEach((x) => { x.addr_ok = ok.has(String(x.name)); });
      }
    } catch (e) { console.error('addr ok', e.message); }
    /* chip counts on the Orders tab: confirmed (or prepaid) but not shipped, and COD still waiting for confirmation */
    const live = list.filter((o) => !o.shipped && o.status !== 'cancelled');
    const counts = { toship: live.filter((o) => o.method !== 'cod' || o.confirmed_at).length, unconfirmed: live.filter((o) => o.method === 'cod' && !o.confirmed_at).length, collab: list.filter((o) => o.collab && o.status !== 'cancelled').length };
    if (b.filter === 'collab') list = list.filter((o) => o.collab);
    if (b.filter === 'high') list = list.filter((o) => o.level === 'high');
    if (b.filter === 'toship') list = list.filter((o) => !o.shipped && o.status !== 'cancelled' && (o.method !== 'cod' || o.confirmed_at));
    if (b.filter === 'unshipped') list = list.filter((o) => !o.shipped && o.status !== 'cancelled').map((o) => ({ ...o, ready: o.method !== 'cod' || !!o.confirmed_at }));
    if (b.filter === 'unconfirmed') list = list.filter((o) => o.method === 'cod' && !o.confirmed_at && !o.shipped && o.status !== 'cancelled');
    let profit = null;
    if (b.filter === 'shipped') {
      const everyone = list;
      list = list.filter((o) => o.shipped);
      /* Expected profit per shipped order, outcome-aware:
       *   delivered  -> total - items x product cost - CAC - courier (all-in)
       *   RTO        -> -(courier out + return fee) - CAC   (the parcel comes back, the tattoos are reused)
       *   on the way -> p x delivered + (1-p) x RTO, p = our real delivery rate (last 60 days, COD / prepaid apart)
       * CAC = that IST day's real Meta spend / orders placed that day (barter collabs excluded and at Rs 0); the Settings figure only as fallback.
       * Courier = the all-in per-parcel cost from Settings when set, else the courier's quote + 18% GST. */
      const pf = (env.SETTINGS || await getSettings(env)).profit || {};
      const unitCost = num(pf.unit_cost ?? 40), cacSet = num(pf.cac ?? 80), rtoFee = num(pf.rto_fee);
      const allIn = { cod: num(pf.ship_cod), prepaid: num(pf.ship_prepaid) };
      const GST = 1.18, r2 = (x) => Math.round(x * 100) / 100;
      const payOf = (o) => (o.method === 'cod' ? 'cod' : 'prepaid');
      /* ShipPrime quotes already include GST; Shiprocket quotes do not */
      const quote = (o) => { const s = booked[String(o.id)]; return s && num(s.charge_paise) > 0 ? (num(s.charge_paise) / 100) * (s.provider === 'shipprime' ? 1 : GST) : 0; };
      const quotes = list.map(quote).filter(Boolean);
      const estShip = quotes.length ? Math.round(quotes.reduce((a, c) => a + c, 0) / quotes.length) : num(pf.ship_estimate) || 75;
      const [rates, spend] = await Promise.all([deliveryRates(env).catch(() => null), dailyAdSpend(env, list).catch((e) => { console.error('profit spend', e.message); return null; })]);
      const P = { cod: rates?.cod?.p ?? 0.55, prepaid: rates?.prepaid?.p ?? 0.9 };
      const perDay = {};
      everyone.forEach((o) => { if (!o.collab) perDay[ikDay(o.created_at)] = (perDay[ikDay(o.created_at)] || 0) + 1; });
      const sum = { n: 0, revenue: 0, units: 0, product: 0, cac: 0, shipping: 0, net: 0, known: 0, unknown: 0, collab: 0, delivered: 0, rto: 0, transit: 0, net_delivered: 0, net_rto: 0, net_transit: 0, cac_real: 0 };
      list.forEach((o) => {
        const row = all.find((x) => String(x.order_id) === String(o.id)) || {};
        let units = 0; try { units = JSON.parse(row.contents_json || '[]').reduce((s, c) => s + (Number(c.quantity) || 0), 0); } catch { units = 0; }
        if (!units) units = 1;
        const m = payOf(o), q = quote(o), s = booked[String(o.id)] || {};
        const ship = r2(allIn[m] || q || estShip), est = !allIn[m] && !q;
        const d = ikDay(o.created_at), real = !!(spend && spend[d] != null && perDay[d]);
        const oCac = o.collab ? 0 : r2(real ? spend[d] / perDay[d] : cacSet);   /* a barter collab came from a creator, not from paid ads */
        const product = units * unitCost;
        const win = o.total - product - oCac - ship, lose = -(ship + rtoFee) - oCac;
        const outcome = s.stage === 'delivered' ? 'delivered' : s.stage === 'rto' ? 'rto' : 'transit';
        const p = outcome === 'delivered' ? 1 : outcome === 'rto' ? 0 : P[m];
        const net = r2(p * win + (1 - p) * lose);
        o.profit = { units, product, cac: oCac, cac_real: real, shipping: ship, net, est, outcome, p: r2(p) };
        sum.n++; sum.revenue += o.total; sum.units += units; sum.product += product; sum.cac += oCac; sum.shipping += ship; sum.net += net;
        sum[outcome]++; sum['net_' + outcome] += net; if (real && !o.collab) sum.cac_real++;
        if (est) sum.unknown++; else sum.known++;
        if (o.collab) sum.collab++;
      });
      profit = { ...sum, unit_cost: unitCost, cac_per_order: cacSet, cac_avg: sum.n - sum.collab ? r2(sum.cac / (sum.n - sum.collab)) : 0, ship_estimate: estShip, ship_all_in: allIn, rto_fee: rtoFee,
        p_cod: P.cod, p_prepaid: P.prepaid, rates_n: { cod: rates?.cod?.n || 0, prepaid: rates?.prepaid?.n || 0 }, avg: sum.n ? Math.round(sum.net / sum.n) : 0 };
      Object.keys(profit).forEach((k) => { if (typeof profit[k] === 'number') profit[k] = Math.round(profit[k] * 100) / 100; });
    }
    if (b.filter === 'packed') list = list.filter((o) => o.packed_at && o.status !== 'cancelled');
    if (b.q) { const q = String(b.q).toLowerCase(); list = list.filter((o) => `${o.name} ${o.phone} ${o.customer} ${o.pincode}`.toLowerCase().includes(q)); }
    return { orders: list.slice(0, 200), profit, counts };
  },
  async order(env, b) {
    const all = await recentOrders(env, 365);
    const o = all.find((x) => String(x.order_id) === String(b.id));
    if (!o) throw new Error('Order not found');
    const r = scoreOrder(o, all);
    let shop = null;
    try { shop = await orderDetail(env, o.order_id); } catch (e) { shop = { error: String(e.message || e) }; }
    const msgs = (await env.DB.prepare('SELECT ts,direction,trigger,template,status,error FROM messages WHERE phone=? ORDER BY ts DESC LIMIT 15').bind(o.phone).all()).results;
    const sess = o.sid ? await env.DB.prepare('SELECT source,device,first_seen,page FROM sessions WHERE sid=?').bind(o.sid).first() : null;
    return { order: orderOut(o, all), risk: r, shop, messages: msgs, session: sess };
  },
  async pack(env, b) {
    const results = await packOrders(env, b.ids, b.packed !== false);
    /* auto-print: the labels of the orders just marked packed go to the packing Mac's printer (lib/print-agent.js) */
    let printing = 0;
    if (b.packed !== false && b.server_print !== false) { try { const { onPacked } = await import('./print-agent.js'); printing = await onPacked(env, results); } catch (e) { console.error('auto print', e.message); } }
    return { ok: true, results, printing };
  },
  /** Label printer: status, setting, setup command, recent jobs. */
  async printer_info(env) {
    const P = await import('./print-agent.js');
    const s = await P.printerState(env);
    const base = String(env.WORKER_URL || '').replace(/\/$/, '');
    return { ok: true, auto: s.auto, tune: await P.printTune(env), ready: !!(s.key || s.stationOn), online: s.online, seen: s.seen, station: s.stationOn ? s.station : null, command: s.key && base ? P.setupCommand(base, s.key) : '', jobs: await P.recentJobs(env) };
  },
  /** Make (or with fresh, replace) the agent key and return the setup command. */
  async printer_setup(env, b) {
    const P = await import('./print-agent.js');
    const base = String(env.WORKER_URL || '').replace(/\/$/, '');
    if (!/^https:\/\//.test(base)) throw new Error('WORKER_URL (this app\'s https address) is not set');
    const key = await P.printerKey(env, !!b.fresh);
    return { ok: true, command: P.setupCommand(base, key) };
  },
  async printer_auto(env, b) { const P = await import('./print-agent.js'); await P.setAuto(env, !!b.on); return { ok: true }; },
  /** Bluetooth print quality (darkness, speed, size, direction): the packing Mac picks it up within 10 minutes. */
  /** What the printer gets for one order's label: printed area from the top of the label, in mm (no printing). */
  async print_check(env, b) {
    const P = await import('./print-agent.js'), T = await import('./tspl-render.js');
    const pdf = await P.readyLabel(env, String(b.order_id || ''));
    const r = await T.pdfToTspl(pdf, { ...(await P.printTune(env)), bbox: true });
    return { ok: true, pages: r.pages, label_mm: [r.W / 8, r.H / 8], boxes: r.boxes, head: new TextDecoder().decode(r.bytes.slice(0, 200)).split('BITMAP')[0] };
  },
  async printer_tune(env, b) { const P = await import('./print-agent.js'); return { ok: true, tune: await P.setTune(env, b || {}) }; },
  /** Send labels to the printer now (order drawer / Shipments bar / reprint). */
  async print_labels(env, b) {
    const P = await import('./print-agent.js');
    const s = await P.printerState(env);
    if (!s.key && !s.stationOn) throw new Error('Set up the label printer first (Settings, Label printer)');
    const n = await P.enqueuePrint(env, b.ids, 'manual');
    return { ok: true, queued: n, online: s.online || s.stationOn };
  },
  async printer_test(env) {
    const P = await import('./print-agent.js');
    const s = await P.printerState(env);
    if (!s.key && !s.stationOn) throw new Error('Set up the label printer first');
    await env.DB.prepare('INSERT INTO print_jobs (order_id, order_name, reason, created_at, tries) VALUES (?,?,?,?,0)').bind('', 'test', 'Test from the dashboard', now()).run();
    return { ok: true, online: s.online || s.stationOn };
  },
  /** Print station (a phone / computer with the Bluetooth printer): report the last label, check in, take the next one. */
  async print_station(env, b) {
    const P = await import('./print-agent.js');
    if (b.done) await P.jobDone(env, b.done, !!b.ok, b.msg);
    await P.stationBeat(env, String(b.name || 'Bluetooth printer'), !!b.off);
    if (b.off) return { ok: true, job: null };
    const job = await P.nextJob(env);
    if (!job) return { ok: true, job: null };
    return { ok: true, job: { id: job.id, order: job.order, pdf: Buffer.from(job.pdf).toString('base64') } };
  },
  /** Which Shopify app the dashboard token belongs to, and the scopes it really has (so a missing one can be named). */
  async shopify_scopes(env) {
    const d = await gql(env, '{ currentAppInstallation { app { title } accessScopes { handle } } shop { myshopifyDomain } }');
    const scopes = (d.currentAppInstallation?.accessScopes || []).map((x) => x.handle).sort();
    const need = ['write_fulfillments', 'write_merchant_managed_fulfillment_orders', 'write_orders', 'read_orders', 'write_draft_orders', 'read_products', 'write_products'];
    return { ok: true, app: d.currentAppInstallation?.app?.title || '', shop: d.shop?.myshopifyDomain || '', scopes, missing: need.filter((x) => !scopes.includes(x)) };
  },
  /* ---- WhatsApp assistant ---- */
  async save_ai(env, b) {
    const s = await getSettings(env, true);
    const a = { ...s.ai };
    if (b.enabled !== undefined) a.enabled = !!b.enabled;
    const { PROVIDERS, aiCfg } = await import('./wa-ai.js');
    if (b.provider !== undefined && PROVIDERS[b.provider]) { if (b.provider !== a.provider) { a.key = ''; a.model = ''; } a.provider = b.provider; }
    if (b.key !== undefined && !String(b.key).startsWith('••')) a.key = String(b.key).trim();
    if (b.model !== undefined) a.model = String(b.model).trim().slice(0, 100);
    if (b.knowledge !== undefined) a.knowledge = String(b.knowledge).slice(0, 12000);
    if (b.rpm !== undefined) a.rpm = Math.max(1, Math.min(100, Number(b.rpm) || 20));
    if (b.rpd !== undefined) a.rpd = Math.max(10, Math.min(20000, Number(b.rpd) || 800));
    if (a.enabled && !aiCfg({ ...env, SETTINGS: { ...s, ai: a } }).key) throw new Error('Paste the ' + PROVIDERS[a.provider || 'groq'].label.split(' (')[0] + ' API key first.');
    await putSetting(env, 'ai', a);
    return { ok: true };
  },
  /** Swap one line of an order for another product (customer request) without editing the Shopify order:
   *  b = { order: "#2906" or id, from: "<line title>", to_variant: "<variant id>" }. Saves settings.item_swaps and the
   *  dashboard's contents_json, so packing / Shiprocket / label show the new item. */
  /** Today's delivery run from tracking scans: { ofd, delivered, failed, still_out }. b = { date: 'YYYY-MM-DD' } optional */
  /** Why Delivered events do / don't go to Meta: delivered parcels of the last 7 days and their dv_at state */
  async meta_dv_check(env) {
    const t = Math.floor(Date.now() / 1000);
    const rows = (await env.DB.prepare(`SELECT s.order_id, s.order_name AS sname, s.delivered_at, s.tracked_at, o.order_name, o.dv_at, o.idem FROM shipments s
      LEFT JOIN orders o ON o.order_id=s.order_id WHERE s.stage='delivered' AND COALESCE(s.delivered_at, s.tracked_at, 0) > ? ORDER BY s.delivered_at DESC LIMIT 60`).bind(t - 7 * 86400).all()).results;
    return { ok: true, n: rows.length, no_order_row: rows.filter((r) => !r.idem).map((r) => r.sname), sent: rows.filter((r) => r.dv_at).length, pending: rows.filter((r) => r.idem && !r.dv_at).map((r) => r.order_name) };
  },
  async ndr_escalate(env, b) { const m = await import('./ofd-today.js'); return m.escalateFake(env, b || {}); },
  async inbound_for(env, b) { const m = await import('./ofd-today.js'); return m.inboundFor(env, b || {}); },
  async ofd_today(env, b) { const m = await import('./ofd-today.js'); return m.ofdToday(env, b || {}); },
  /** The customer's order page link (edit address / cancel) for one order: b = { order: "#2906" } */
  async order_link(env, b) {
    const name = '#' + String(b.order || '').replace(/^#/, '');
    const row = await env.DB.prepare('SELECT order_id FROM orders WHERE order_name=?').bind(name).first();
    if (!row) throw new Error('Order not in the dashboard yet');
    const { addrLink } = await import('./wa-token.js');
    return { ok: true, link: await addrLink(env, row.order_id) };
  },
  async swap_item(env, b) {
    const name = '#' + String(b.order || '').replace(/^#/, '');
    const row = await env.DB.prepare('SELECT order_id, contents_json FROM orders WHERE order_name=? OR order_id=?').bind(name, String(b.order)).first();
    if (!row) throw new Error('Order not in the dashboard yet');
    const { gql } = await import('./shopify.orig.js');
    const v = (await gql(env, `query($id:ID!){ productVariant(id:$id){ legacyResourceId title sku product{ title featuredImage{ url } } inventoryItem{ measurement{ weight{ value unit } } } } }`,
      { id: `gid://shopify/ProductVariant/${String(b.to_variant).replace(/\D/g, '')}` })).productVariant;
    if (!v) throw new Error('Variant not found');
    const w = v.inventoryItem?.measurement?.weight; const G = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.35, POUNDS: 453.6 };
    const to = { title: v.product.title, variantTitle: v.title === 'Default Title' ? '' : v.title, sku: v.sku || '', image: v.product.featuredImage?.url || '', weightG: w ? Math.round(Number(w.value) * (G[w.unit] || 1)) : 0 };
    const cur = await env.DB.prepare("SELECT v FROM settings WHERE k='item_swaps'").first().catch(() => null);
    const all = cur ? JSON.parse(cur.v || '{}') : {};
    all[row.order_id] = [...(all[row.order_id] || []).filter((x) => x.from !== b.from), { from: b.from, to, at: Date.now() }];
    await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('item_swaps', ?) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v").bind(JSON.stringify(all)).run();
    let lines = []; try { lines = JSON.parse(row.contents_json || '[]'); } catch { lines = []; }
    let hit = false;
    lines = lines.map((l) => (String(l.title).toLowerCase() === String(b.from).toLowerCase() ? (hit = true, { ...l, id: String(v.legacyResourceId), title: to.title, swapped_from: l.title }) : l));
    await env.DB.prepare('UPDATE orders SET contents_json=? WHERE order_id=?').bind(JSON.stringify(lines), row.order_id).run();
    return { ok: true, order_id: row.order_id, line_found: hit, to };
  },
  /** Send one free-text WhatsApp message now and return the provider's own answer (diagnoses "sent but not received"). */
  async wa_text_test(env, b) {
    const to = digits(b.to).slice(-10);
    if (to.length !== 10) throw new Error('Enter a 10-digit number');
    const { sendText, viaG4w } = await import('./whatsapp.js');
    const fresh = await withSettingsFresh(env);
    const { withSettings } = await import('./settings.js');
    const e2 = await withSettings(fresh);
    const text = String(b.text || 'Test message from Ink Kulture').slice(0, 1000);
    const res = await sendText(e2, '91' + to, text);
    await logMsg(e2, { direction: 'out', phone: to, trigger: 'ai-test', status: res.ok ? 'accepted' : 'failed', wamid: res.id || '', error: res.ok ? '' : `${res.via}: ${res.error}`, preview: text });
    const lastIn = await env.DB.prepare("SELECT ts FROM messages WHERE phone=? AND direction='in' ORDER BY ts DESC LIMIT 1").bind(to).first().catch(() => null);
    return { ok: true, sent: res.ok, via: res.via || (viaG4w(e2) ? 'g4w' : 'meta'), id: res.id || '', error: res.error || '', last_in: Number(lastIn?.ts) || null };
  },
  /* ---- Chats tab (lib/inbox.js): chats the assistant handed off, unanswered messages, manual replies ---- */
  async inbox_list(env, b) {
    const { inboxList } = await import('./inbox.js');
    const { checkPin, hasPin } = await import('./inbox-hide.js');
    /* Build 066: filter 'hidden' = the locked chats, only with the right lock code */
    if (b.filter === 'hidden') {
      const c = await checkPin(env, b.pin);
      if (!c.ok) return { ok: false, locked: true, error: c.error };
      return { ok: true, hidden: true, chats: (await inboxList(env, { hiddenView: true, q: String(b.q || '').slice(0, 60) })).map((x) => ({ ...x, hidden: true })) };
    }
    return { ok: true, has_lock: await hasPin(env), chats: await inboxList(env, { filter: ['needs', 'handoff', 'all', 'every'].includes(b.filter) ? b.filter : 'needs', q: String(b.q || '').slice(0, 60) }) };
  },
  /** Build 066: hide / unhide a chat behind the lock code (first hide sets the code: new_pin). */
  async inbox_hide(env, b) { const { setHidden } = await import('./inbox-hide.js'); return setHidden(env, { phone: b.phone, hide: b.hide !== false, pin: b.pin, new_pin: b.new_pin }); },
  async inbox_count(env) { const { inboxCount } = await import('./inbox.js'); return { ok: true, ...(await inboxCount(env)) }; },
  async inbox_thread(env, b) {
    const { inboxThread } = await import('./inbox.js');
    const { hiddenSet } = await import('./inbox-hide.js');
    const th = await inboxThread(await withSettingsFresh(env), b.phone, b.pin);
    return { ok: true, ...th, hidden: (await hiddenSet(env)).has(th.phone) };
  },
  async inbox_send(env, b) {
    const { inboxSend } = await import('./inbox.js');
    const { withSettings } = await import('./settings.js');
    return inboxSend(await withSettings(await withSettingsFresh(env)), b.phone, b.text, { done: !!b.done, pin: b.pin });
  },
  /** done: hand the chat back to the assistant. takeover: keep the assistant quiet on it (24 h, renewed by each reply). */
  async inbox_state(env, b) {
    const { resolveHandoff, openHandoff } = await import('./inbox.js');
    if (b.state === 'done') await resolveHandoff(env, b.phone); else await openHandoff(env, b.phone, 'taken over by the team');
    return { ok: true };
  },
  /** Customers whose last plain-text message has no answer yet, with today's usage and limits. */
  async ai_backlog(env) {
    const { backlog, budget } = await import('./wa-ai.js');
    const fresh = await withSettingsFresh(env);
    const { hiddenSet } = await import('./inbox-hide.js');
    const hidden = await hiddenSet(env);
    return { ok: true, rows: (await backlog(fresh)).filter((r) => !hidden.has(String(r.phone || '').replace(/\D/g, '').slice(-10))), budget: await budget(fresh) };
  },
  /** Queue these phones for an answer (only those still inside WhatsApp's window are accepted). */
  async ai_enqueue(env, b) {
    const { enqueue, backlog } = await import('./wa-ai.js');
    const fresh = await withSettingsFresh(env);
    const ok = new Set((await backlog(fresh)).filter((r) => r.in_window).map((r) => r.phone));
    const phones = (Array.isArray(b.phones) ? b.phones : []).map((p) => digits(p).slice(-10)).filter((p) => ok.has(p)).slice(0, 100);
    for (const p of phones) await enqueue(fresh, p, null, 'backlog');
    return { ok: true, queued: phones.length };
  },
  /** Answer a few queued phones now (the dashboard calls this repeatedly, showing progress). */
  async ai_drain(env) {
    const { withSettings } = await import('./settings.js');
    const { drainQueue } = await import('./wa-ai.js');
    return { ok: true, ...(await drainQueue(await withSettings(await withSettingsFresh(env)), { max: 4, gapMs: 3000 })) };
  },
  /** The models the saved key can use, with the one the assistant would pick. */
  async ai_models(env) {
    const { listModels, pickModel, aiCfg } = await import('./wa-ai.js');
    const fresh = await withSettingsFresh(env);
    const ids = await listModels(fresh);
    return { ok: true, models: ids, current: aiCfg(fresh).model, suggested: pickModel(ids, aiCfg(fresh).provider) };
  },
  /** Try the assistant without sending anything: { text, phone? } -> its reply, with the order context it saw. */
  async ai_test(env, b) {
    const { aiAnswer, customerOrders, aiCfg } = await import('./wa-ai.js');
    const fresh = await withSettingsFresh(env);
    if (!aiCfg(fresh).key) throw new Error('No API key saved yet');
    const phone = digits(b.phone).slice(-10);
    const thread = Array.isArray(b.thread) ? b.thread.filter((m) => m && /^(user|assistant)$/.test(m.role)).map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 600) })).slice(-8) : [];
    const a = await aiAnswer(fresh, { phone, text: String(b.text || 'How long does it last?'), thread, dry: b.dry !== false });
    return { ok: true, reply: a.text, handoff: a.handoff, usage: a.usage, model: a.model, switched: a.switched, orders: phone ? await customerOrders(fresh, phone).catch(() => '') : '' };
  },
  async save_profit(env, b) {
    const unit_cost = Number(b.unit_cost), cac = Number(b.cac);
    if (!(unit_cost >= 0 && unit_cost < 100000) || !(cac >= 0 && cac < 100000)) throw new Error('Enter amounts in rupees');
    /* all-in courier cost per parcel (freight + GST + COD charge) and the return fee per RTO; blank = 0 = use the courier quote + GST */
    const opt = (v) => { const x = Number(v); return v === '' || v == null ? 0 : x >= 0 && x < 10000 ? x : NaN; };
    const ship_cod = opt(b.ship_cod), ship_prepaid = opt(b.ship_prepaid), rto_fee = opt(b.rto_fee);
    if ([ship_cod, ship_prepaid, rto_fee].some(Number.isNaN)) throw new Error('Enter courier amounts in rupees');
    await putSetting(env, 'profit', { ...((await getSettings(env, true)).profit || {}), unit_cost, cac, ship_cod, ship_prepaid, rto_fee });
    return { ok: true };
  },
  /** Re-rank the main collections now (lib/ranking.js); also runs daily on the cron. */
  async rank_now(env) {
    const { rankAll } = await import('./ranking.js');
    return { ok: true, status: await rankAll(env, { force: true }) };
  },
  /** Meta tracking: real orders vs Purchases Meta accepted, the pixel they go to, and what Meta says about it. */
  async meta_status(env, b) {
    const fresh = await withSettingsFresh(env);
    const c = metaCfg(fresh);
    const days = Math.max(1, Math.min(60, Number(b.days) || 14));
    const [stats, info, envInfo, due] = await Promise.all([
      capiStats(fresh, days),
      pixelInfo(fresh, c.pixelId),
      env.META_PIXEL_ID && env.META_PIXEL_ID !== c.pixelId ? pixelInfo(fresh, env.META_PIXEL_ID) : null,
      resendDue(fresh, { anyTries: true }),
    ]);
    return { ok: true, pixel: c.pixelId, env_pixel: env.META_PIXEL_ID || '', test_code: c.testCode, env_test_ignored: !!env.META_TEST_EVENT_CODE, browser: c.browser, token: !!c.token,
      ads_token: fresh.SETTINGS?.meta?.ads_token ? '••••' + String(fresh.SETTINGS.meta.ads_token).slice(-4) : (env.META_ADS_TOKEN ? 'env' : ''), ads_max_daily: fresh.SETTINGS?.meta?.ads_max_daily || 1750, ads_max_total: fresh.SETTINGS?.meta?.ads_max_total || 1750, ads_target_cpa: fresh.SETTINGS?.meta?.ads_target_cpa || 80,
      info, env_info: envInfo, resend_due: due.length, ...stats };
  },
  async save_meta(env, b) {
    const s = await getSettings(env, true);
    const m = { ...META_DEFAULTS, ...(s.meta || {}) };
    if (b.pixel_id !== undefined) {
      const id = String(b.pixel_id || '').replace(/\D/g, '');
      if (id && !/^\d{10,20}$/.test(id)) throw new Error('A Meta pixel / dataset ID is 15–16 digits');
      m.pixel_id = id;
    }
    if (b.test_code !== undefined) m.test_code = String(b.test_code || '').trim().slice(0, 40);
    if (b.browser !== undefined) m.browser = !!b.browser;
    if (b.ads_token !== undefined && !String(b.ads_token).startsWith('••')) m.ads_token = String(b.ads_token).replace(/^Bearer\s+/i, '').trim().slice(0, 1000);
    if (b.ads_max_daily !== undefined) m.ads_max_daily = Math.max(100, Math.min(100000, Math.round(+b.ads_max_daily || 1750)));
    if (b.ads_max_total !== undefined) m.ads_max_total = Math.max(100, Math.min(200000, Math.round(+b.ads_max_total || 1750)));
    if (b.ads_ceiling !== undefined) m.ads_ceiling = Math.max(500, Math.min(500000, Math.round(+b.ads_ceiling || 5000))); /* autopilot: total/day never above this */
    if (b.ads_target_cpa !== undefined) m.ads_target_cpa = Math.max(1, Math.min(10000, Math.round(+b.ads_target_cpa || 80)));
    /* night pause window, IST hours 0-23 (autopilot pauses ads from ads_night_from until ads_night_to) */
    for (const k of ['ads_night_from', 'ads_night_to']) {
      if (b[k] === undefined) continue;
      const h = Number(b[k]);
      if (!Number.isInteger(h) || h < 0 || h > 23) throw new Error(`${k} must be an hour 0-23`);
      m[k] = h;
    }
    await putSetting(env, 'meta', m);
    return { ok: true, meta: { ...m, ads_token: m.ads_token ? '••••' + m.ads_token.slice(-4) : '' } };
  },
  /** Send purchases from the last 7 days that never reached the current pixel (rejected, or sent to another pixel). */
  async meta_resend(env) {
    return { ok: true, ...(await resendPurchases(await withSettingsFresh(env), { limit: 400, anyTries: true })) };
  },
  /** Partial COD settings (lib/partial-cod.js). */
  async save_partial(env, b) {
    const c = { ...PARTIAL_DEFAULTS };
    if (!['off', 'test', 'risky', 'all'].includes(b.mode)) throw new Error('Pick a mode');
    c.mode = b.mode;
    c.advance = Math.round(Number(b.advance));
    if (!(c.advance >= 1 && c.advance <= 2000)) throw new Error('Advance must be between ₹1 and ₹2,000');
    c.test_phones = String(b.test_phones || '').split(/[\s,;]+/).map((x) => x.replace(/\D/g, '').slice(-10)).filter((x) => /^[6-9]\d{9}$/.test(x)).join(', ');
    if (c.mode === 'test' && !c.test_phones) throw new Error('Add at least one test mobile number');
    for (const k of ['vague_address', 'rto_pin', 'history']) c[k] = !!b[k];
    c.high_value = Math.max(0, Math.round(Number(b.high_value) || 0));
    c.pins = String(b.pins || '').split(/[\s,;]+/).map((x) => x.replace(/\D/g, '')).filter((x) => x.length >= 1 && x.length <= 6).join(', ');
    c.rto_rate = Math.max(1, Math.min(100, Math.round(Number(b.rto_rate) || 35)));
    c.rto_min = Math.max(1, Math.min(50, Math.round(Number(b.rto_min) || 2)));
    c.night = !!b.night;
    c.states = String(b.states || '').toUpperCase().split(/[\s,;]+/).filter((x) => /^[A-Z]{2}$/.test(x)).join(', ');
    c.advance_low = Math.max(1, Math.min(c.advance, Math.round(Number(b.advance_low) || 49)));
    c.history_cancel = b.history_cancel !== false;
    await putSetting(env, 'partial', c);
    return { ok: true, partial: c };
  },
  /** Try the rules on an address before switching them on: { phone, pincode, address1, address2, total (₹) }. */
  async partial_check(env, b) {
    const fresh = await withSettingsFresh(env);
    if (b.draft) fresh.SETTINGS = { ...fresh.SETTINGS, partial: { ...fresh.SETTINGS.partial, ...b.draft } };
    const total = Math.round((Number(b.total) || 499) * 100);
    const d = await partialDecide(fresh, { phone: cleanPhone(b.phone) || '', pincode: String(b.pincode || ''), address1: String(b.address1 || ''), address2: String(b.address2 || '') }, total);
    return { ok: true, ...d, advance: d.advance / 100, balance: d.balance / 100, reasons: d.reasons.map((r) => ({ key: r, text: partialReason(r) + (r.includes(':') ? ' (' + r.split(':').slice(1).join(':').replace(/_/g, ' ') + ')' : '') })) };
  },
  /** PIN codes with returns over the last 180 days, worst first, and whether the current threshold flags them. */
  async partial_pins(env) {
    const fresh = await withSettingsFresh(env);
    const c = partialCfg(fresh);
    const pins = await riskyPins(fresh, c);
    const stats = (await env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN COALESCE(advance_paise,0)>0 THEN 1 ELSE 0 END) AS p FROM orders WHERE method='cod' AND created_at>? AND status NOT IN ('pending_payment','failed','completing')").bind(now() - 30 * 86400).first()) || {};
    const pend = (await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE COALESCE(advance_paise,0)>0 AND status IN ('pending_payment','failed') AND created_at>?").bind(now() - 30 * 86400).first()) || {};
    return { ok: true, pins, rto_rate: c.rto_rate, rto_min: c.rto_min, last30: { cod: num(stats.n), partial: num(stats.p), dropped: num(pend.n) } };
  },
  /** Packing screen: what goes in each parcel (design image, size, SKU, quantity) and the envelope / roll it needs. */
  async pack_list(env, b) {
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String).filter(Boolean))].slice(0, 150);
    if (!ids.length) throw new Error('Select at least one order');
    const [items, rows, fresh, booked] = await Promise.all([packingItems(env, ids), env.DB.prepare(`SELECT order_id, method, packed_at, pincode, city, total_paise, advance_paise, converted_at, convert_expires_at, status, gk_risk, gk_score, sr_risk, sr_score, sr_reason, sr_addr FROM orders WHERE order_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all().then((r) => r.results), withSettingsFresh(env), bookedMap(env).catch(() => ({}))]);
    const cfg = packCfg(fresh.SETTINGS?.shipping?.pack);
    return { ok: true, orders: ids.map((id) => {
      const it = items[id], o = rows.find((r) => String(r.order_id) === id) || {};
      if (!it) return { id, missing: true };
      let parcel = ''; try { parcel = packOrder(it.items, cfg).label; } catch { parcel = ''; }
      const s = booked[id] || null;
      return { id, name: it.name, first_name: it.first_name, city: it.city || o.city || '', pincode: o.pincode || '', gk_risk: String(o.gk_risk || '').trim(), hold_risk: /high/i.test(String(o.gk_risk || '')) && codDue(o) > 0 && !(num(o.advance_paise) > 0), cod: codDue(o) > 0,
        sr_risk: o.sr_risk || '', sr_score: o.sr_score == null ? null : Number(o.sr_score), sr_reason: o.sr_reason || '', sr_addr: o.sr_addr || '',
        pay_open_until: o.method === 'cod' && !o.converted_at && num(o.convert_expires_at) > now() ? num(o.convert_expires_at) : null, advance: num(o.advance_paise) / 100, packed_at: num(o.packed_at) || null, parcel, awb: s ? s.awb : '', courier: s ? s.courier : '', provider: s ? (s.provider || 'shiprocket') : '', addr: it.addr || null,
        items: it.items.map((x) => ({ title: x.title, qty: x.quantity, size: x.variantTitle, sku: x.sku, image: x.image })) };
    }) };
  },
  async confirm(env, b) {
    const gid = `gid://shopify/Order/${b.id}`;
    await removeTags(env, gid, ['cod-unconfirmed']); await addTags(env, gid, ['cod-confirmed', 'Address confirmed']);
    await env.DB.prepare('UPDATE orders SET confirmed_at=?, addr_tagged_at=? WHERE order_id=?').bind(now(), now(), String(b.id)).run();
    return { ok: true };
  },
  /** Unconfirmed COD: send the WhatsApp confirmation again (Yes / Cancel buttons). ids: Shopify order ids. */
  async cod_nudge(env, b) {
    const ids = Array.isArray(b.ids) ? b.ids : b.id ? [b.id] : [];
    if (!ids.length) throw new Error('No orders to nudge');
    const results = await nudgeOrders(env, ids);
    return { results, sent: results.filter((r) => r.ok).length };
  },
  async cancel(env, b) { const c = await cancelOne(await withSettingsFresh(env), b.id); return { ok: true, queued: !!c?.queued, note: c?.note || '' }; },
  /** Shipments tab: cancel these orders (Shiprocket pickup first, then Shopify). Per-order results, nothing stops the batch. */
  async cancel_orders(env, b) {
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String).filter(Boolean))].slice(0, 100);
    if (!ids.length) throw new Error('Select at least one order');
    const fresh = await withSettingsFresh(env), results = [];
    for (const id of ids) {
      const o = await env.DB.prepare('SELECT order_name, status FROM orders WHERE order_id=?').bind(id).first();
      const name = o?.order_name || id;
      if (!o) { results.push({ id, name, ok: false, note: 'Order not found' }); continue; }
      if (o.status === 'cancelled') { results.push({ id, name, ok: false, note: 'Already cancelled' }); continue; }
      try { const c = await cancelOne(fresh, id); results.push({ id, name, ok: true, queued: !!c?.queued, note: c?.queued ? c.note : 'Cancelled' });
        if (b.reason) { try { await addTags(env, `gid://shopify/Order/${id}`, ['cancel: ' + String(b.reason).slice(0, 40)]); } catch { /* best effort */ } } }
      catch (e) { results.push({ id, name, ok: false, note: String(e.message || e).slice(0, 200) }); }
    }
    return { ok: true, results };
  },
  async ship(env, b) {
    const company = String(b.company || '').trim(), number = String(b.number || '').trim();
    if (!company || !number) throw new Error('Enter courier name and tracking number');
    const o = await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(String(b.id)).first();
    if (!o) throw new Error('Order not found');
    try { await shopOrderShip(env, b.id, { company, number, url: String(b.url || '').trim(), notify: b.notify !== false }); }
    catch (e) {
      /* Shopify already shows it shipped with this very number (fulfilled by another app or by hand): just record it here */
      if (!/Nothing left to fulfil/.test(String(e.message))) throw e;
      const f = await activeFulfilments(env, String(b.id));
      if (!f.list.some((x) => x.numbers.includes(number))) throw e;
    }
    await env.DB.prepare('UPDATE orders SET shipped_at=?, tracking=? WHERE order_id=?').bind(now(), `${company} ${number}`, String(b.id)).run();
    const w = b.whatsapp === false ? { ok: false, skipped: 'silent' } : await fireTrigger(env, 'order_shipped', { to: o.phone, vars: { name: o.first_name, order: o.order_name, courier: company, tracking: number }, orderName: o.order_name });
    return { ok: true, whatsapp: w };
  },
  /**
   * What the WhatsApp retargeting brought in (days: 7 / 30 / 90):
   *   abandoned  checkout-reminder messages (trigger abandoned_cart) and the orders the same number placed within 72 h after
   *   convert    COD orders offered the pay-online discount (cod_to_prepaid) and how many paid online
   */
  async retarget_stats(env, b) {
    const days = [7, 30, 90].includes(Number(b?.days)) ? Number(b.days) : 30, since = now() - days * 86400, WIN = 72 * 3600;
    const sent = (await env.DB.prepare("SELECT phone, MIN(ts) AS ts, COUNT(*) AS n FROM messages WHERE trigger='abandoned_cart' AND direction='out' AND COALESCE(status,'') NOT IN ('failed','skipped') AND ts>? GROUP BY phone").bind(since).all()).results;
    const phones = sent.map((r) => r.phone);
    let recovered = [];
    if (phones.length) {
      const orders = (await env.DB.prepare(`SELECT order_name, phone, first_name, total_paise, method, status, created_at, advance_paise FROM orders WHERE phone IN (${phones.map(() => '?').join(',')}) AND created_at>? AND status NOT IN ('pending_payment','failed','completing')`).bind(...phones, since).all()).results;
      const first = Object.fromEntries(sent.map((r) => [r.phone, num(r.ts)]));
      const seen = new Set();
      recovered = orders.filter((o) => { const t = first[o.phone]; return t && num(o.created_at) > t && num(o.created_at) - t < WIN; })
        .sort((a, c) => num(c.created_at) - num(a.created_at))
        .filter((o) => { const k = o.phone; if (seen.has(k)) return false; seen.add(k); return true; })   // one recovery per person
        .map((o) => ({ name: o.order_name, customer: o.first_name || '', total: num(o.total_paise) / 100, method: num(o.advance_paise) > 0 ? 'partial' : o.method, cancelled: o.status === 'cancelled', hours: Math.max(0, Math.round((num(o.created_at) - first[o.phone]) / 3600)), at: num(o.created_at) }));
    }
    const kept = recovered.filter((o) => !o.cancelled);
    const conv = (await env.DB.prepare("SELECT COUNT(*) AS offered, SUM(CASE WHEN converted_at IS NOT NULL THEN 1 ELSE 0 END) AS paid, SUM(CASE WHEN converted_at IS NOT NULL THEN COALESCE(paid_paise,0) ELSE 0 END) AS paise FROM orders WHERE convert_offer_at>?").bind(since).first()) || {};
    return { ok: true, days,
      abandoned: { reminded: sent.length, recovered: kept.length, cancelled: recovered.length - kept.length, revenue: Math.round(kept.reduce((a, o) => a + o.total, 0)), rate: sent.length ? Math.round((kept.length * 1000) / sent.length) / 10 : 0, orders: recovered.slice(0, 30) },
      convert: { offered: num(conv.offered), paid: num(conv.paid), revenue: Math.round(num(conv.paise) / 100), rate: num(conv.offered) ? Math.round((num(conv.paid) * 1000) / num(conv.offered)) / 10 : 0 } };
  },
  async leads(env) {
    const rows = (await env.DB.prepare("SELECT phone,name,pincode,cart_json,utm_json,step,updated_at,nudged_at FROM leads WHERE status='open' AND updated_at>? ORDER BY updated_at DESC LIMIT 200").bind(now() - 7 * 86400).all()).results;
    return { leads: rows.map((l) => ({ ...l, cart: JSON.parse(l.cart_json || '[]').length, updated_at: num(l.updated_at), nudged_at: num(l.nudged_at) || null })) };
  },
  /* GoKwik abandoned carts from the GoKwik dashboard API (lib/gokwik-dash.js) */
  /** One button: fetch GoKwik abandoned carts, then nudge every cart phone never sent an abandoned-cart message
   *  (not ordered since). b.days (1-7), at most 60 sends per click. */
  async gk_nudge_all(env, b) {
    const m = await import('./gokwik-dash.js');
    const days = Math.min(Number(b && b.days) || 3, 7);
    const sync = await m.syncAbandoned(env, { days, max: 40 }).catch((e) => ({ error: String(e.message || e) }));
    const rows = await m.listAbandoned(env, { days });
    const out = { sync, sent: [], skipped: 0, failed: [] };
    const seen = new Set();
    for (const r of rows) {
      const p = String(r.phone || '');
      if (!p || r.ordered || seen.has(p)) { out.skipped++; continue; }
      seen.add(p);
      const was = await env.DB.prepare("SELECT 1 FROM messages WHERE phone=? AND trigger IN ('abandoned_cart','abandoned_blast') AND direction='out' AND COALESCE(status,'') NOT IN ('failed','skipped') LIMIT 1").bind(p).first().catch(() => null);
      if (was) { out.skipped++; continue; }
      if (out.sent.length >= 60) break;
      out.sent.push(p);
    }
    /* Dec 2026: not all at once. Queued, one every 10 min (±25 s), sent by /api/cron-q (lib/nudge-queue.js) */
    const Q = await import('./nudge-queue.js');
    const q = await Q.enqueue(env, out.sent);
    return { ok: true, ...out, queued: q.queued, already: q.already, first_at: q.first_at, last_at: q.last_at };
  },
  async nudge_queue(env, b) { const Q = await import('./nudge-queue.js'); if (b && b.stop) await Q.clearQueue(env, 'nudge'); return { ok: true, ...(await Q.queueState(env)) }; },
  /** Promo blast (lib/promo-blast.js): {start:true} queues every never-ordered number, {stop:true} stops it, {} = status. */
  async promo_blast(env, b) {
    const Q = await import('./nudge-queue.js');
    const P = await import('./promo-blast.js');
    let started = null;
    if (b && b.stop) await Q.clearQueue(env, 'promo');
    if (b && b.start) started = await P.startPromo(env, { limit: Number(b.limit) || 5000 });
    if (b && b.count) return { ok: true, audience: (await P.audience(env)).length };
    const sent = await env.DB.prepare("SELECT template, COUNT(*) AS n FROM messages WHERE trigger='promo_blast' AND direction='out' GROUP BY template").all().catch(() => ({ results: [] }));
    return { ok: true, started, ...(await Q.queueState(env, 'promo')), sent: sent.results || [] };
  },
  /* Incomplete address (lib/addr-ask.js): edit it, ask the customer to type it in the chat, see the reply */
  async addr_edit(env, b) { const A = await import('./addr-ask.js'); return A.adminEditAddress(await withSettingsFresh(env), String(b.id || ''), b.address || {}); },
  async addr_ask(env, b) { const A = await import('./addr-ask.js'); const { withSettings } = await import('./settings.js'); return A.askAddress(await withSettings(await withSettingsFresh(env)), String(b.id || '')); },
  async addr_status(env, b) { const A = await import('./addr-ask.js'); const s = await A.addrStatus(env, String(b.id || '')); let address = null; try { const { orderDetail } = await import('./shopify.js'); address = (await orderDetail(env, String(b.id))).shippingAddress || null; } catch { /* shown without */ } return { ok: true, ...s, address }; },
  async addr_flags(env) { const A = await import('./addr-ask.js'); return { ok: true, flags: await A.addrFlags(env) }; },
  async gk_dash(env, b) {
    const m = await import('./gokwik-dash.js');
    let sync = null;
    if (b && b.refresh) sync = await m.syncAbandoned(env, { days: Math.min(Number(b.days) || 2, 7), max: 40 }).catch((e) => ({ error: String(e.message || e) }));
    return { sync, rows: await m.listAbandoned(env, { days: Number(b && b.days) || 7 }) };
  },
  async gk_cookies_set(env, b) {
    const m = await import('./gokwik-dash.js'); const r = await m.setCookies(env, b && b.cookies);
    /* pull the RTO status straight away instead of waiting for the next cron */
    const risk = await m.syncRisk(env, { days: 3 }).catch((e) => ({ error: String(e.message || e) }));
    return { ...(r || {}), risk };
  },
  /** Send Meta a CAPI Purchase (with customer data) for imported GoKwik orders; b.days re-imports first to pick up IP / browser. */
  async gk_capi_sweep(env, b) {
    const m = await import('./shopify-import.js');
    const imp = b && b.days ? await m.importShopifyOrders(env, { days: Math.min(Number(b.days) || 3, 7) }) : null;
    return { ok: true, imp: imp && { seen: imp.seen, added: imp.added?.length }, ...(await m.gkCapiSweep(env, { max: Math.min(Number(b && b.max) || 40, 150) })) };
  },
  /* Pull GoKwik / Shopify-checkout orders now (the Orders page calls this on open; cron does it too). */
  async import_shopify(env, b) {
    const m = await import('./shopify-import.js');
    return m.importShopifyOrders(env, { days: Math.min(Number(b && b.days) || 3, 14), only: (b && b.only) || '' });
  },
  /* GoKwik abandoned carts (30 Nov 2026): raw webhook hits from gk_events + the leads they created, plus GoKwik checkout clicks. */
  /** Read-only GET on the GoKwik dashboard API (path under api.gokwik.co), trimmed. For finding fields like the RTO risk. */
  async gk_get(env, b) {
    const p = String(b.path || '');
    if (!/^\/v\d\/api\/dashboard\/[\w\-\/?=&.%:,]+$/.test(p)) throw new Error('path must start with /vN/api/dashboard/');
    const { gkGet } = await import('./gokwik-dash.js');
    const j = await gkGet(env, 'https://api.gokwik.co' + p).catch((e) => ({ err: String(e.message || e) }));
    return { ok: true, j: JSON.stringify(j).slice(0, Number(b.max) || 6000) };
  },
  /** Pull GoKwik RTO risk onto our orders now (also runs on the cron). */
  async gk_risk_sync(env, b) { const m = await import('./gokwik-dash.js'); return { ok: true, ...(await m.syncRisk(env, { days: Math.min(Number(b?.days) || 2, 7) })) }; },
  async gk_abandoned(env, b) {
    const since = now() - (Number(b && b.days) || 30) * 86400;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS gk_events (id SERIAL PRIMARY KEY, at BIGINT, phone TEXT, body TEXT)').run().catch(() => {});
    const ev = (await env.DB.prepare('SELECT id,at,phone,body FROM gk_events WHERE at>? ORDER BY id DESC LIMIT 300').bind(since).all()).results || [];
    const pick = (o, ks) => { for (const k of ks) { const v = k.split('.').reduce((a, p) => (a == null ? a : a[p]), o); if (v != null && v !== '') return v; } return ''; };
    const rows = ev.map((r) => {
      let j = {}; try { j = JSON.parse(r.body || '{}'); } catch { j = {}; }
      const d = j.data || j.payload || j.cart || j;
      const items = pick(d, ['line_items', 'items', 'cart.items', 'cart.line_items', 'products']) || [];
      const list = (Array.isArray(items) ? items : []).map((x) => String(x.title || x.name || x.product_title || '').slice(0, 60) + (Number(x.quantity || x.qty || 1) > 1 ? ' ×' + Number(x.quantity || x.qty) : '')).filter(Boolean);
      const total = Number(pick(d, ['total_price', 'cart_total', 'total', 'amount', 'cart.total_price', 'order_total'])) || 0;
      return { id: r.id, at: num(r.at), phone: r.phone || '', name: String(pick(d, ['name', 'customer.name', 'customer.first_name', 'first_name', 'shipping_address.first_name']) || '').slice(0, 60),
        pincode: String(pick(d, ['pincode', 'zip', 'shipping_address.zip', 'shipping_address.pincode', 'address.pincode']) || '').slice(0, 6),
        items: list, total: total > 100000 ? Math.round(total / 100) : total, event: String(pick(d, ['event', 'event_type', 'type', 'status']) || j.event || j.type || '').slice(0, 40), raw: String(r.body || '').slice(0, 1500) };
    });
    const ordered = rows.length ? (await env.DB.prepare("SELECT phone FROM leads WHERE step='gokwik' AND status='ordered'").all()).results.map((x) => x.phone) : [];
    const clicks = (await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE method='GoKwik' AND last_seen>?").bind(since).first().catch(() => null)) || {};
    return { rows: rows.map((r) => ({ ...r, ordered: ordered.includes(r.phone) })), clicks: num(clicks.n), days: Number(b && b.days) || 30 };
  },
  /* Manual nudge from the Abandoned or Live tab. Works even when automatic nudges are switched off. */
  /** Abandoned checkouts whose reminder never reached them (failed / not sent), no order since: send one template.
      { dry, steps: [...], limit, template, days }. Newest first. Marketing STOP opt-outs are skipped by fireTrigger. */
  /** Abandoned-cart reminders by template: sent, reached (delivered/read), orders within 48 h of the message. */
  async reminder_stats(env, b) {
    const since = now() - (Number(b.days) || 60) * 86400;
    const r = (await env.DB.prepare(`SELECT m.template,
        count(*)::int AS sent,
        count(*) FILTER (WHERE m.status IN ('delivered','read'))::int AS reached,
        count(*) FILTER (WHERE m.status='read')::int AS read,
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM orders o WHERE o.phone=m.phone AND o.created_at BETWEEN m.ts AND m.ts+172800 AND o.status NOT IN ('pending_payment','failed')))::int AS orders,
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM orders o WHERE o.phone=m.phone AND o.created_at BETWEEN m.ts AND m.ts+172800 AND o.status NOT IN ('pending_payment','failed') AND o.method<>'cod'))::int AS prepaid
      FROM messages m WHERE m.trigger IN ('abandoned_cart','abandoned_blast') AND m.direction<>'in' AND m.ts>? AND coalesce(m.template,'')<>''
      GROUP BY 1 ORDER BY 5 DESC`).bind(since).all()).results;
    return { ok: true, rows: r.map((x) => ({ ...x, conv_pct: x.reached ? Math.round((x.orders * 1000) / x.reached) / 10 : null })) };
  },
  /** Inbound WhatsApp messages asking to cancel, with the phone's latest orders + shipment state. Read-only. */
  async wa_cancel_msgs(env, b = {}) {
    const since = now() - (Number(b.days) || 7) * 86400;
    const msgs = (await env.DB.prepare(`SELECT phone, ts, substring(coalesce(preview,''),1,140) AS p FROM messages WHERE direction='in' AND ts>?
      AND (preview ~* '(cancel|cancle|cancal|cansel|nahi chahiye|nhi chahiye|nahi chaiye|nhi chaiye|don.?t want|not want|रद्द|band karo|mat bhejo)') ORDER BY ts DESC LIMIT 80`).bind(since).all()).results;
    const out = {};
    for (const m of msgs) {
      const p = String(m.phone);
      if (!out[p]) {
        const ph = p.slice(-10);
        const orders = (await env.DB.prepare(`SELECT o.order_id, o.order_name, o.method, o.total_paise, o.status, o.created_at, s.awb, s.courier, s.status AS ship, s.pickup, s.pack
          FROM orders o LEFT JOIN shipments s ON s.order_id=o.order_id WHERE right(o.phone,10)=? AND o.order_id IS NOT NULL ORDER BY o.created_at DESC LIMIT 3`).bind(ph).all()).results;
        out[p] = { msgs: [], orders };
      }
      out[p].msgs.push({ ts: m.ts, p: m.p });
    }
    return { ok: true, n: Object.keys(out).length, rows: out };
  },
  /** Thumbnails (base64 JPEG) of PUBLISHED review photos, for design mockups. Read-only. */
  async review_thumbs(env, b = {}) {
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Boolean).slice(0, 8);
    if (!ids.length) return { ok: false, error: 'ids' };
    const rows = (await env.DB.prepare(`SELECT p.id, p.thumb_b64 FROM review_photos p JOIN reviews r ON r.id=p.review_id WHERE r.status='published' AND p.id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results;
    return { ok: true, rows: rows.map((r) => ({ id: r.id, b64: String(r.thumb_b64 || '').replace(/^data:[^,]*,/, '') })) };
  },
  /** Add or update an order taken outside the checkout (track page only; see site.js manualOrders). */
  async manual_order_set(env, b = {}) {
    const r = await env.DB.prepare("SELECT v FROM settings WHERE k='manual_orders'").first().catch(() => null);
    let list = []; try { list = JSON.parse(r?.v || '[]'); } catch { list = []; }
    const name = String(b.name || '').trim(); if (!/^#\d+$/.test(name) || !b.phone) return { ok: false, error: 'name (#1234) and phone needed' };
    const i = list.findIndex((m) => m.name === name), cur = i >= 0 ? list[i] : { created_at: now() };
    const next = { ...cur, ...b, phone: String(b.phone || cur.phone).replace(/\D/g, '').slice(-10) };
    if (i >= 0) list[i] = next; else list.push(next);
    await env.DB.prepare("INSERT INTO settings (k,v) VALUES ('manual_orders',?) ON CONFLICT (k) DO UPDATE SET v=excluded.v").bind(JSON.stringify(list)).run();
    return { ok: true, order: next };
  },
  /** RTO by order week x provider x courier x method (read-only, for trend analysis). */
  async rto_trend(env) {
    const rows = (await env.DB.prepare(`SELECT to_char(to_timestamp(o.created_at) AT TIME ZONE 'Asia/Kolkata','IYYY-IW') AS wk,
        COALESCE(s.provider,'shiprocket') AS prov, COALESCE(s.courier,'') AS courier, o.method,
        (o.confirmed_at IS NOT NULL) AS conf, COUNT(*) AS n,
        SUM(CASE WHEN s.stage='delivered' THEN 1 ELSE 0 END) AS dl,
        SUM(CASE WHEN s.stage='rto' OR s.rto THEN 1 ELSE 0 END) AS rto,
        SUM(CASE WHEN COALESCE(s.stage,'') NOT IN ('delivered','rto','cancelled') AND NOT COALESCE(s.rto,false) THEN 1 ELSE 0 END) AS open,
        ROUND(AVG(o.total_paise)/100) AS aov
      FROM orders o JOIN shipments s ON s.order_id=o.order_id
      WHERE COALESCE(s.awb,'')<>'' AND COALESCE(s.status,'')<>'cancelled' AND o.created_at > ?
      GROUP BY 1,2,3,4,5 ORDER BY 1`).bind(now() - 120 * 86400).all()).results;
    return { ok: true, rows };
  },
  async msg_stats(env, b) {
    const since = now() - (Number(b.mins) || 30) * 60;
    const r = (await env.DB.prepare(`SELECT trigger, status, substring(coalesce(error,''),1,60) AS err, count(*)::int AS n FROM messages WHERE ts>? AND direction<>'in' GROUP BY 1,2,3 ORDER BY 4 DESC LIMIT 40`).bind(since).all()).results;
    return { ok: true, rows: r };
  },
  async abandon_blast(env, b) {
    const e = await withSettingsFresh(env);
    const since = now() - (Number(b.days) || 30) * 86400;
    const rows = (await env.DB.prepare(`SELECT l.phone, l.name, l.pincode, l.cart_json, l.step, l.updated_at FROM leads l
      WHERE l.status='open' AND l.updated_at>? AND l.pincode ~ '^[0-9]{6}$'
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.phone=l.phone AND o.status NOT IN ('pending_payment','failed'))
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.phone=l.phone AND m.trigger='abandoned_cart' AND m.status IN ('sent','delivered','read'))
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.phone=l.phone AND m.trigger='abandoned_blast')
      ORDER BY l.updated_at DESC LIMIT 1000`).bind(since).all()).results;
    const steps = {}; for (const r of rows) steps[r.step || '-'] = (steps[r.step || '-'] || 0) + 1;
    const want = Array.isArray(b.steps) && b.steps.length ? new Set(b.steps) : null;
    const pick = rows.filter((r) => !want || want.has(r.step || '-')).slice(0, Math.min(60, Number(b.limit) || 40));
    if (b.dry) return { ok: true, candidates: rows.length, steps, would_send: pick.length };
    const { fireTrigger, cartLink } = await import('./whatsapp.js');
    const out = { sent: 0, failed: 0, skipped: 0, errors: {} };
    const t0 = Date.now();
    for (const r of pick) {
      if (Date.now() - t0 > 45000) break;
      let items = 'your cart';
      try { const L = JSON.parse(r.cart_json || '[]'); const n = L.map((x) => x.title || x.name).filter(Boolean); if (n.length) items = n.slice(0, 3).join(', '); } catch { /* keep */ }
      const name = String(r.name || '').split(' ')[0] || 'there';
      const x = await fireTrigger(e, 'abandoned_cart', { to: r.phone, vars: { name, items, link: await cartLink(e, r.phone) }, force: true, template: String(b.template || 'checkout_reminder_ex_offer') }).catch((er) => ({ ok: false, error: er.message }));
      await env.DB.prepare("INSERT INTO messages (ts, direction, phone, trigger, template, status, preview) VALUES (?, 'out', ?, 'abandoned_blast', ?, ?, ?)").bind(now(), r.phone, String(b.template || 'checkout_reminder_ex_offer'), x.ok ? 'queued' : 'failed', String(x.error || x.skipped || '').slice(0, 200)).run().catch(() => {});
      if (x.skipped) out.skipped++; else if (x.ok) out.sent++; else { out.failed++; const k = String(x.error || '').slice(0, 90); out.errors[k] = (out.errors[k] || 0) + 1; }
    }
    return { ok: true, picked: pick.length, ...out };
  },
  async nudge(env, b) {
    const phone = cleanPhone(b.phone);
    if (!phone) throw new Error('No valid phone number');
    const l = await env.DB.prepare('SELECT * FROM leads WHERE phone=?').bind(phone).first();
    const sess = l ? null : await env.DB.prepare('SELECT name FROM sessions WHERE phone=? ORDER BY last_seen DESC LIMIT 1').bind(phone).first();
    const name = String((l?.name || sess?.name || '').split(' ')[0] || 'there');
    const done = await env.DB.prepare("SELECT order_name FROM orders WHERE phone=? AND created_at>? AND status NOT IN ('pending_payment','failed') ORDER BY created_at DESC LIMIT 1").bind(phone, now() - 6 * 3600).first();
    if (done && !b.anyway) throw new Error(`This customer already ordered (${done.order_name}) in the last 6 hours`);
    /* GoKwik carts: their own resume link, product names and the customer's name from the GoKwik dashboard pull */
    const gk = await import('./gokwik-dash.js').then((m) => m.cartForPhone(env, phone)).catch(() => null);
    let items = 'your Ink Kulture cart';
    const its = gk?.items?.length ? gk.items.map((i) => (i.q > 1 ? i.q + ' x ' : '') + i.title.replace(/ - [\d.]+ ?×.*$/, '')) : JSON.parse(l?.cart_json || '[]').map((i) => i.title || i.name).filter(Boolean);
    if (its.length) items = its.slice(0, 3).join(', ').slice(0, 120) + (its.length > 3 ? ' +' + (its.length - 3) + ' more' : '');
    const nm = String((gk?.name || '').split(' ')[0] || '') || name;
    /* the watcher's second nudge (lib/abandon-watch.js): a different wording from the one they already got */
    let template = '';
    if (b.avoid) {
      const { triggerConfig } = await import('./settings.js');
      const vs = (triggerConfig(env, 'abandoned_cart').variants || []).filter((x) => x && x !== b.avoid);
      if (vs.length) template = vs[Number(phone.slice(-4)) % vs.length];
    }
    const r = await fireTrigger(env, 'abandoned_cart', { to: phone, vars: { name: nm, items, link: gk?.link || await cartLink(env, phone) }, force: true, template });
    if (r.skipped) throw new Error(r.skipped === 'nowa' ? 'WhatsApp is not connected yet' : r.skipped === 'optout' ? 'This customer replied STOP to WhatsApp offers' : r.skipped === 'nophone' ? 'No phone' : 'Not sent: ' + r.skipped);
    if (!r.ok) throw new Error('WhatsApp refused it: ' + (r.error || 'see the message log'));
    if (l) await env.DB.prepare('UPDATE leads SET nudged_at=? WHERE phone=?').bind(now(), phone).run();
    return { ok: true, template: r.template };
  },
  /** Read-only: address edits / edit attempts vs the booking time, so a parcel booked on an old address is caught. */
  async addr_audit(env) {
    const rows = (await env.DB.prepare(`SELECT m.ts, m.order_name, m.template, m.status, o.order_id, o.phone, s.awb, s.courier, s.provider, s.created_at AS booked_at, s.stage, s.status AS ship_status, s.picked_at, s.cancel_state
      FROM messages m JOIN orders o ON o.order_name=m.order_name LEFT JOIN shipments s ON s.order_id=o.order_id
      WHERE m.direction='in' AND m.trigger='address' AND m.ts > ? ORDER BY m.ts DESC LIMIT 300`).bind(Math.floor(Date.now() / 1000) - 30 * 86400).all()).results;
    return { ok: true, rows: rows.map((r) => ({ ...r, after_booking: !!(r.booked_at && Number(r.ts) > Number(r.booked_at)) })) };
  },
  /** Read-only: every message to / from one phone in the last 7 days (no previews: they can hold addresses). */
  async phone_log(env, b) {
    const ph = String(b.phone || '').replace(/\D/g, '').slice(-10);
    if (ph.length !== 10) throw new Error('phone');
    return { ok: true, rows: (await env.DB.prepare("SELECT id, ts, direction, trigger, template, status, order_name, wamid, error FROM messages WHERE RIGHT(phone,10)=? AND ts>? ORDER BY id").bind(ph, Math.floor(Date.now() / 1000) - 7 * 86400).all()).results };
  },
  /* Outgoing WhatsApp failures by trigger and error code (last N days) */
  async msg_fails(env, b = {}) {
    const days = Math.min(30, Math.max(1, Number(b.days) || 7));
    const rows = (await env.DB.prepare(`SELECT trigger, template, COALESCE(NULLIF(substring(error from '([0-9]{5,6})'), ''), left(COALESCE(error,''), 40)) code, status, COUNT(*) n FROM messages WHERE direction='out' AND ts>? GROUP BY 1,2,3,4 ORDER BY 5 DESC`).bind(now() - days * 86400).all()).results;
    const by = {};
    for (const r of rows) { const k = r.trigger + ' | ' + r.template; const x = (by[k] ||= { sent: 0, failed: {} }); if (r.status === 'failed') x.failed[r.code || '?'] = (x.failed[r.code || '?'] || 0) + Number(r.n); else x.sent += Number(r.n); }
    return { ok: true, days, by };
  },
  async messages(env) {
    /* Build 066: hidden chats stay out of the message log too */
    const { hiddenSet } = await import('./inbox-hide.js');
    const hidden = await hiddenSet(env);
    const rows = (await env.DB.prepare(`SELECT * FROM messages ORDER BY id DESC LIMIT ${150 + hidden.size * 50}`).all()).results;
    return { messages: rows.filter((m) => !hidden.has(String(m.phone || '').replace(/\D/g, '').slice(-10))).slice(0, 150) };
  },
  async settings(env) {
    const cronAt = Number((await env.DB.prepare("SELECT v FROM settings WHERE k='cron_at'").first().catch(() => null))?.v) || 0, cronVia = String((await env.DB.prepare("SELECT v FROM settings WHERE k='cron_via'").first().catch(() => null))?.v || '').replace(/"/g, '');
    const s = await getSettings(env, true);
    const w = s.wa;
    return {
      cron_at: cronAt, cron_via: cronVia,
      profit: s.profit,
      checkout: { cod: s.checkout?.cod !== false, mode: s.checkout?.cod === false ? 'off' : (s.checkout?.cod_mode === 'organic' ? 'organic' : 'all') },
      partial: partialCfg({ SETTINGS: s }),
      rank: await (async () => { try { return JSON.parse((await env.DB.prepare("SELECT v FROM settings WHERE k='rank_status'").first())?.v || 'null'); } catch { return null; } })(),
      ai: await (async () => { const { PROVIDERS, aiCfg, DEFAULT_KNOWLEDGE } = await import('./wa-ai.js'); const c = aiCfg({ ...env, SETTINGS: s }); return { enabled: !!s.ai.enabled, provider: c.provider, key: mask(s.ai.key), has_key: !!c.key, model: c.model, rpm: Number(s.ai.rpm) || 20, rpd: Number(s.ai.rpd) || 800, knowledge: s.ai.knowledge || '', default_knowledge: DEFAULT_KNOWLEDGE, providers: Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, { label: v.label, model: v.model, keyUrl: v.keyUrl, free: v.free }])) }; })(),
      wa: { phone_id: w.phone_id, waba_id: w.waba_id, admin_phone: w.admin_phone, lang: w.lang, token: mask(w.token), app_secret: mask(w.app_secret), verify_token: w.verify_token, has_token: !!(w.token || env.WA_TOKEN), connected: !!((w.phone_id || env.WA_PHONE_ID) && (w.token || env.WA_TOKEN)) || viaG4w(env) },
      webhook: 'https://ik-checkout.vercel.app/api/wa/webhook',
      /* Go4WhatsUp (BSP) takes over sending as soon as G4W_API_KEY + G4W_SECURE_KEY are set in Vercel. */
      transport: viaG4w({ ...env, SETTINGS: s }) ? 'g4w' : 'meta',
      /* which Meta fields are still empty in the dashboard */
      meta_missing: [['phone_id', 'Phone number ID'], ['waba_id', 'WhatsApp Business Account ID'], ['token', 'Permanent access token'], ['app_secret', 'App secret']].filter(([k]) => !w[k]).map(([, l]) => l),
      g4w: { on: viaG4w({ ...env, SETTINGS: s }), webhook: env.G4W_WEBHOOK_SECRET ? `${String(env.WORKER_URL || 'https://ik-checkout.vercel.app').replace(/\/$/, '')}/api/wa/g4w?k=${env.G4W_WEBHOOK_SECRET}` : '',
        ids: Object.entries(s.g4w_ids || {}).map(([n, id]) => n + ' = ' + id).join('\n'),
        header_image: !!env.WA_HEADER_IMAGE, autocancel_hours: Number(env.COD_AUTOCANCEL_HOURS || 0), convert_hours: Number(env.COD_CONVERT_HOURS || 0), convert_pct: Number(env.COD_CONVERT_DISCOUNT || 10) },
      triggers: Object.entries(TRIGGERS).map(([key, t]) => ({ key, label: t.label, to: t.to, when: t.when, buttons: !!t.buttons, allVars: t.vars, ...triggerConfig({ ...env, SETTINGS: s }, key) })),
      var_labels: VAR_LABELS,
      upsells: s.upsells, upi_logos: s.upi_logos, email: s.admin?.email,
      shipping: { origin_pin: s.shipping.origin_pin, weight_g: s.shipping.weight_g, connected: !!(s.shipping.shiprocket_email && s.shipping.shiprocket_password),
        shiprocket_email: s.shipping.shiprocket_email, shiprocket_password: mask(s.shipping.shiprocket_password), shiprocket_ok: !!(s.shipping.shiprocket_email && s.shipping.shiprocket_password), shiprocket_couriers: s.shipping.shiprocket_couriers,
        policy: s.shipping.policy, tolerance_days: s.shipping.tolerance_days, shiprocket_block: s.shipping.shiprocket_block ?? null,
        cod_prefer: codPrefer(s.shipping), cod_prefer_extra: s.shipping.cod_prefer_extra ?? 25,
        sr_pickup: s.shipping.sr_pickup || '', sr_fallback_email: s.shipping.sr_fallback_email || '', pack: packUi(s.shipping.pack),
        shipprime_token: mask(s.shipping.shipprime_token), shipprime_ok: !!s.shipping.shipprime_token, shadowfax_token: mask(s.shipping.shadowfax_token), shadowfax_ok: !!s.shipping.shadowfax_token, shadowfax_env: s.shipping.shadowfax_env || 'live',
        sp_dash_token: mask(s.shipping.sp_dash_token), sp_dash_ok: !!s.shipping.sp_dash_token, sp_ndr_auto: s.shipping.sp_ndr_auto !== false, ndr_night_at: s.shipping.ndr_night_at || '23:00', shipprime_prefer: spPrefer(s.shipping),
        ship_default: s.shipping.ship_default === 'shipprime' ? 'shipprime' : 'shiprocket', sp_pickup: s.shipping.sp_pickup || null,
        sp_webhook_url: spWebhookUrl(env), sp_webhook_secret: await spWebhookSecret(env), sp_couriers: SP_COURIERS },
    };
  },
  /** Payments: Razorpay keys + which gateway takes new online payments. */
  /** WhatsApp through Interakt (number moved there). Test = a real template to admin_phone when `test` is set. */
  /** Copy every approved template from the old WhatsApp account to the new one (Meta template migration, same business). */
  async wa_migrate_templates(env, b) {
    const e = await withSettingsFresh(env);
    const src = String(b.from || '2954439494913942'), dst = String(b.to || '1055106754265763');
    const out = [];
    let page = 0;
    for (;;) {
      const r = await fetch(`https://graph.facebook.com/v21.0/${dst}/migrate_message_templates`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${e.WA_TOKEN}` }, body: JSON.stringify({ source_waba_id: src, page_number: page }) });
      const j = await r.json().catch(() => ({}));
      out.push({ page, status: r.status, migrated: (j.migrated_templates || []).length, failed: j.failed_templates || {}, error: j.error?.message || '' });
      if (!r.ok || !(j.migrated_templates || []).length || page >= 10) break;
      page++;
    }
    return { ok: true, out };
  },
  /** Interakt can't fill named ({{name}}) templates: make a {{1}}-style copy "<name>_p" of each named template and
      remember the variable order, so lib/interakt.js sends the copy with the values in that order. */
  async wa_clone_positional(env, b) {
    const e = await withSettingsFresh(env); const { waGet } = await import('./whatsapp.js');
    const W = e.WA_WABA_ID;
    const j = await waGet(e, `${W}/message_templates?fields=name,language,category,status,parameter_format,components&limit=200`);
    const all = j.data || [], have = new Set(all.map((x) => x.name));
    const alias = { ...(e.SETTINGS.wa?.interakt_alias || {}) }, out = [];
    for (const tp of all.filter((x) => x.parameter_format === 'NAMED' && x.status === 'APPROVED' && (!b.only || b.only.includes(x.name)))) {
      const nn = tp.name + '_p';
      const order = [], ex = [];
      const comps = [];
      for (const c of tp.components || []) {
        if (c.type === 'BODY' || (c.type === 'HEADER' && c.format === 'TEXT')) {
          const samples = Object.fromEntries((c.example?.body_text_named_params || c.example?.header_text_named_params || []).map((p) => [p.param_name, p.example]));
          const local = [];
          const text = String(c.text || '').replace(/{{\s*([a-z0-9_]+)\s*}}/gi, (m, n) => { local.push(n); return `{{${local.length}}}`; });
          const cc = { type: c.type, ...(c.format ? { format: c.format } : {}), text };
          if (local.length) cc.example = c.type === 'BODY' ? { body_text: [local.map((n) => String(samples[n] || 'x'))] } : { header_text: local.map((n) => String(samples[n] || 'x')) };
          if (c.type === 'BODY') order.push(...local); else cc._h = local;
          comps.push(cc);
        } else if (c.type === 'HEADER') { comps.push({ type: 'HEADER', format: c.format, example: c.example }); }
        else comps.push(c);
      }
      const hdr = comps.find((c) => c._h); const horder = hdr ? hdr._h : []; if (hdr) delete hdr._h;
      const cp = all.find((x) => x.name === nn);
      alias[tp.name] = { name: nn, body: order, header: horder, ready: cp?.status === 'APPROVED' };
      if (cp) { out.push({ name: nn, created: false, status: cp.status }); continue; }
      const r = await fetch(`https://graph.facebook.com/v21.0/${W}/message_templates`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${e.WA_TOKEN}` },
        body: JSON.stringify({ name: nn, language: tp.language, category: tp.category, components: comps }) });
      const rj = await r.json().catch(() => ({}));
      out.push({ name: nn, created: r.ok, status: rj.status || '', error: rj.error?.error_user_msg || rj.error?.message || '' });
    }
    await putSetting(env, 'wa', { ...(e.SETTINGS.wa || {}), interakt_alias: alias });
    return { ok: true, out };
  },
  async wa_debug(env, b) {
    const e = await withSettingsFresh(env); const { waGet } = await import('./whatsapp.js');
    const g = (p) => waGet(e, p).catch((x) => ({ error: String(x.message || x).slice(0, 200) }));
    const W = String(b?.waba || e.WA_WABA_ID);
    if (b?.named) { const j = await g(`${W}/message_templates?fields=name,parameter_format,status&limit=200`); return { ok: true, named: (j.data || []).filter((x) => x.parameter_format === 'NAMED').map((x) => x.name + ':' + x.status), notApproved: (j.data || []).filter((x) => x.status !== 'APPROVED').map((x) => x.name + ':' + x.status), total: (j.data || []).length }; }
    const [apps, ph, wabas, nums] = await Promise.all([g(`${W}/subscribed_apps`), g(`${e.WA_PHONE_ID}?fields=display_phone_number,platform_type,status,webhook_configuration,code_verification_status,name_status`), g(`${W}?fields=name,owner_business_info,on_behalf_of_business_info`), g(`${W}/phone_numbers?fields=id,display_phone_number,status`)]);
    return { ok: true, waba: W, phone: e.WA_PHONE_ID, apps, ph, wabas, nums };
  },
  async interakt_settings(env) {
    const s = await getSettings(env, true), w = s.wa || {};
    return { ok: true, on: w.transport === 'interakt', key: w.interakt_key ? '••••••' + String(w.interakt_key).slice(-4) : '', secret: w.interakt_secret ? '••••••' + String(w.interakt_secret).slice(-4) : '',
      webhook: `${env.WORKER_URL || 'https://ik-checkout.vercel.app'}/api/interakt/webhook`, waba_id: w.waba_id || env.WA_WABA_ID || '', phone_id: w.phone_id || env.WA_PHONE_ID || '' };
  },
  async save_interakt(env, b) {
    const s = await getSettings(env, true), w = { ...(s.wa || {}) };
    if (b.key !== undefined && !String(b.key).startsWith('••')) w.interakt_key = String(b.key).replace(/^Basic\s+/i, '').trim().slice(0, 300);
    if (b.secret !== undefined && !String(b.secret).startsWith('••')) w.interakt_secret = String(b.secret).trim().slice(0, 200);
    if (b.waba_id !== undefined && /^\d{6,25}$/.test(String(b.waba_id).trim())) w.waba_id = String(b.waba_id).trim();
    if (b.inbound !== undefined) w.interakt_inbound = !!b.inbound;
    if (b.on !== undefined) {
      if (b.on && !w.interakt_key) throw new Error('Paste the Interakt API key first');
      w.transport = b.on ? 'interakt' : (w.transport === 'interakt' ? 'meta' : w.transport);
    }
    await putSetting(env, 'wa', w);
    return { ok: true, on: w.transport === 'interakt' };
  },
  async interakt_test(env, b) {
    const e = await withSettingsFresh(env);
    const to = String(b.to || e.SETTINGS.wa?.admin_phone || '').replace(/\D/g, '').slice(-10);
    if (!to) throw new Error('No phone to test with');
    if (b.raw && b.log_only) { /* record a message already sent (no new send) */
      await env.DB.prepare('INSERT INTO messages (ts,direction,phone,trigger,template,status,order_name,wamid,error,preview) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .bind(now(), 'out', to, 'manual', String(b.raw.name || ''), 'sent', String(b.order || ''), String(b.id || ''), '', String(b.log || '').slice(0, 1000)).run();
      return { ok: true, logged: true };
    }
    if (b.raw) {
      const r = await fetch('https://api.interakt.ai/v1/public/message/', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + e.SETTINGS.wa.interakt_key }, body: JSON.stringify({ countryCode: '+91', phoneNumber: to, type: 'Template', template: b.raw }) });
      const body = await r.text();
      /* b.log: also show the message in Chats (preview text), as a sent template */
      if (b.log && r.ok) { let id = ''; try { id = JSON.parse(body).id || ''; } catch { /* */ }
        await env.DB.prepare('INSERT INTO messages (ts,direction,phone,trigger,template,status,order_name,wamid,error,preview) VALUES (?,?,?,?,?,?,?,?,?,?)')
          .bind(now(), 'out', to, 'manual', String(b.raw.name || ''), 'sent', String(b.order || ''), id, '', String(b.log).slice(0, 1000)).run(); }
      return { ok: true, status: r.status, body };
    }
    if (b.template) {
      const r = await fetch(`https://graph.facebook.com/v21.0/${e.WA_PHONE_ID}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${e.WA_TOKEN}` },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: '91' + to, type: 'template', template: { name: String(b.template), language: { code: 'en' }, components: (b.body || []).length ? [{ type: 'body', parameters: b.body.map((x) => ({ type: 'text', text: String(x) })) }] : [] } }) });
      const j = await r.json().catch(() => ({}));
      return { ok: true, result: r.ok ? { ok: true, id: j.messages?.[0]?.id } : { ok: false, error: j.error?.message || JSON.stringify(j).slice(0, 200) } };
    }
    const { sendText } = await import('./whatsapp.js');
    return { ok: true, result: await sendText(e, '91' + to, 'Ink Kulture test via Interakt ' + new Date().toISOString().slice(11, 19)) };
  },
  async pay_settings(env) {
    const s = await getSettings(env, true), p = s.pay || {};
    const m = (x) => (x ? '••••••' + String(x).slice(-4) : '');
    return { ok: true, gateway: p.gateway === 'razorpay' ? 'razorpay' : 'payu', rzp_key_id: p.rzp_key_id || '', rzp_key_secret: m(p.rzp_key_secret), rzp_webhook_secret: m(p.rzp_webhook_secret), webhook_url: 'https://ik-checkout.vercel.app/api/rzp/webhook', rzp_ok: !!(p.rzp_key_id && p.rzp_key_secret), payu_ok: !!env.PAYU_KEY };
  },
  async rzp_debug(env) {
    const { rzp } = await import('./razorpay.js'); const e = await withSettingsFresh(env);
    const o = await rzp(e, 'GET', '/orders?count=5'), p = await rzp(e, 'GET', '/payments?count=5');
    return { ok: true, live: String(e.SETTINGS.pay?.rzp_key_id || '').slice(0, 9), orders: (o.items || []).map((x) => ({ id: x.id, amount: x.amount, status: x.status, attempts: x.attempts, receipt: x.receipt, at: x.created_at })),
      payments: (p.items || []).map((x) => ({ id: x.id, order: x.order_id, amount: x.amount, status: x.status, method: x.method, err: [x.error_code, x.error_description, x.error_reason, x.error_step].filter(Boolean).join(' | '), at: x.created_at })) };
  },
  async save_payment(env, b) {
    const s = await getSettings(env, true), p = { ...(s.pay || {}) };
    if (b.rzp_key_id !== undefined) p.rzp_key_id = String(b.rzp_key_id).trim().slice(0, 60);
    if (b.rzp_key_secret !== undefined && !String(b.rzp_key_secret).startsWith('••')) p.rzp_key_secret = String(b.rzp_key_secret).trim().slice(0, 100);
    if (b.rzp_webhook_secret !== undefined && !String(b.rzp_webhook_secret).startsWith('••')) p.rzp_webhook_secret = String(b.rzp_webhook_secret).trim().slice(0, 200);
    if (b.gateway !== undefined) p.gateway = b.gateway === 'razorpay' ? 'razorpay' : 'payu';
    if (p.gateway === 'razorpay') {
      if (!p.rzp_key_id || !p.rzp_key_secret) throw new Error('Add the Razorpay Key ID and Key Secret first');
      const { rzp } = await import('./razorpay.js');
      try { await rzp({ SETTINGS: { pay: p } }, 'GET', '/orders?count=1'); } catch (e) { throw new Error('Razorpay refused these keys: ' + e.message.replace(/^Razorpay: /, '') + '. Nothing was switched.'); }
    }
    await putSetting(env, 'pay', p);
    return { ok: true, gateway: p.gateway || 'payu', live: String(p.rzp_key_id || '').startsWith('rzp_live_') };
  },
  async save_shipping(env, b) {
    const s = await getSettings(env, true);
    const sh = { ...s.shipping };
    if (b.origin_pin !== undefined && /^\d{6}$/.test(String(b.origin_pin).trim())) sh.origin_pin = String(b.origin_pin).trim();
    if (b.weight_g !== undefined) sh.weight_g = Math.max(10, Math.min(5000, +b.weight_g || 50));
    if (b.shiprocket_email !== undefined) sh.shiprocket_email = String(b.shiprocket_email).trim().slice(0, 200);
    if (b.shiprocket_password && !String(b.shiprocket_password).startsWith('••')) sh.shiprocket_password = String(b.shiprocket_password).trim();
    if (b.shiprocket_block !== undefined) sh.shiprocket_block = String(b.shiprocket_block).replace(/[^\w |,&.-]/g, '').trim().slice(0, 200);
    if (b.cod_prefer !== undefined) sh.cod_prefer = String(b.cod_prefer).replace(/[^\w |,&.-]/g, '').trim().slice(0, 120);
    if (b.cod_prefer_extra !== undefined) sh.cod_prefer_extra = Math.max(0, Math.min(500, Math.round(Number(b.cod_prefer_extra) || 0)));
    for (const k of ['shiprocket_couriers']) {
      if (b[k] === undefined) continue;
      const v = String(b[k]).trim().slice(0, 200);
      try { if (v) new RegExp(v, 'i'); } catch { throw new Error('"' + v + '" is not a valid courier filter. Use names separated by |, like delhivery|xpressbees'); }
      sh[k] = v;
    }
    if (b.sr_pickup !== undefined) sh.sr_pickup = String(b.sr_pickup).trim().slice(0, 120);
    if (b.sr_fallback_email !== undefined) sh.sr_fallback_email = String(b.sr_fallback_email).trim().slice(0, 200);
    if (b.pack && typeof b.pack === 'object') sh.pack = packFromUi(b.pack);
    if (b.policy !== undefined) sh.policy = b.policy === 'fastest' ? 'fastest' : 'cheapest';
    if (b.tolerance_days !== undefined) sh.tolerance_days = Math.max(0, Math.min(10, Math.round(+b.tolerance_days || 0)));
    /* ShipPrime: API token (Profile > API Setup), courier order, default carrier for bulk booking, pickup address */
    if (b.shadowfax_token !== undefined && !String(b.shadowfax_token).startsWith('••')) sh.shadowfax_token = String(b.shadowfax_token).replace(/^Token\s+/i, '').trim().slice(0, 500);
    if (b.shadowfax_env !== undefined) sh.shadowfax_env = b.shadowfax_env === 'staging' ? 'staging' : 'live';
    if (b.shipprime_token !== undefined && !String(b.shipprime_token).startsWith('••')) sh.shipprime_token = String(b.shipprime_token).replace(/^Bearer\s+/i, '').trim().slice(0, 2000);
    if (b.sp_dash_token !== undefined && !String(b.sp_dash_token).startsWith('••')) {
      const { parseDashToken } = await import('./sp-ndr.js');
      const tok = parseDashToken(b.sp_dash_token);
      if (String(b.sp_dash_token).trim() && !tok) throw new Error('That is not a ShipPrime dashboard token. Open app.shipprime.live/api/auth/session while logged in and paste the whole page (or the "token" value).');
      sh.sp_dash_token = tok;
    }
    if (b.sp_ndr_auto !== undefined) sh.sp_ndr_auto = !!b.sp_ndr_auto;
    if (b.ndr_night_at !== undefined && /^(1[89]|2[0-3]):[0-5]\d$/.test(String(b.ndr_night_at))) sh.ndr_night_at = String(b.ndr_night_at);
    if (b.auto_book !== undefined) sh.auto_book = { ...(sh.auto_book || {}), on: !!b.auto_book };
    if (b.sr_remit_path !== undefined) sh.sr_remit_path = /^v1\/[\w/.-]+$/.test(String(b.sr_remit_path)) ? String(b.sr_remit_path) : '';
    if (b.shipprime_prefer !== undefined) sh.shipprime_prefer = String(b.shipprime_prefer).toUpperCase().split(/[|,\s]+/).filter((c) => SP_COURIERS.includes(c)).join('|');
    if (b.ship_default !== undefined) sh.ship_default = b.ship_default === 'shipprime' ? 'shipprime' : 'shiprocket';
    if (b.sp_pickup && typeof b.sp_pickup === 'object') {
      const a = b.sp_pickup, d = (x) => String(x || '').replace(/\D/g, '');
      const v = { name: String(a.name || '').trim().slice(0, 200), phone: d(a.phone).slice(-10), address1: String(a.address1 || '').trim().slice(0, 250), address2: String(a.address2 || '').trim().slice(0, 250), city: String(a.city || '').trim().slice(0, 100), state: String(a.state || '').trim().slice(0, 100), pincode: d(a.pincode).slice(0, 6) };
      const any = Object.values(v).some(Boolean);
      if (any && (!v.name || v.phone.length !== 10 || !v.address1 || !v.city || !v.state || v.pincode.length !== 6)) throw new Error('ShipPrime pickup address: fill name, 10-digit phone, address, city, state and 6-digit PIN (or leave it all empty to use the Shiprocket pickup location).');
      sh.sp_pickup = any ? v : null;
    }
    await putSetting(env, 'shipping', sh);
    return { ok: true };
  },
  async shipping_test(env, b) { // kept for older dashboards: same answer as the rate comparison
    return ACTIONS.shipping_rates(env, { pin: String(b.pin || '').trim() || '411001', cod: true });
  },
  /* Compare every connected carrier for one PIN. Read-only: nothing is booked. */
  async shipping_rates(env, b) {
    const pin = String(b.pin || '').trim();
    if (!/^\d{6}$/.test(pin)) throw new Error('Enter a 6-digit PIN code');
    return ratesOut(await runRates(env, { pin, cod: !!b.cod, amount: +b.amount || 499, weight_g: +b.weight_g || 0 }));
  },
  /* ---- Ship from the dashboard with Shiprocket (cheapest courier, automatic parcel size) ---- */
  /** Preview: parcel size, every Shiprocket courier with price + date, and the one that would be booked. Books nothing. */
  async ship_plan(env, b) {
    const { fresh, row, order } = await shipCtx(env, b.id);
    const existing = await env.DB.prepare('SELECT * FROM shipments WHERE order_id=?').bind(String(b.id)).first();
    const spOn = spConnected(fresh);
    if (!srConnected(fresh) && !spOn) throw new Error('No carrier connected yet. Add the Shiprocket API user or the ShipPrime API token in Settings, Shipping carriers.');
    let plan;
    try {
      if (!srConnected(fresh)) throw new Error('Shiprocket is not connected.');
      plan = await planShipment(fresh, order, row, { pickOption, allowNever: !!b.allow_never });
    } catch (e) {
      if (!spOn) throw e;
      const base = planBasics(fresh, order, row);
      plan = { ...base, options: [], pick: null, fallback: '', why: 'Shiprocket: ' + String(e.message || e), excluded: [], onlyNever: false, risk_note: '' };
    }
    /* ShipPrime side by side. It only confirms a PIN when it books, so Shiprocket's answer for the same courier
       networks (Delhivery, Xpressbees ...) tells which ones deliver here and when; a ShipPrime problem never hides
       the Shiprocket plan */
    let spOut = { connected: spOn };
    if (spOn) {
      try {
        const hint = await spHintFrom(plan);
        const p = await spPlan(fresh, order, row, { hint });
        const day = (iso) => (iso ? dayOut(new Date(iso + 'T06:00:00Z')) : '');
        spOut = { connected: true, pick: p.pick ? p.pick.code : '', note: p.alloc_note || '', error: p.error || '', pickup: `${p.pickup.city} ${p.pickup.pincode}`, weight_g: p.pack.weight_g, prefer: spPrefer(fresh.SETTINGS.shipping),
          checked: !!hint, edd: p.edd ? { min: p.edd.min, max: p.edd.max, based: p.edd.basedOn, from: day(p.range.from), to: day(p.range.to) } : null,
          options: p.rates.map((r) => ({ code: r.code, courier: r.courier, charge: r.charge, forward: r.forward, cod_fee: r.cod, rto: r.rto, ok: r.ok, via: r.via,
            arrives: r.date ? day(r.date) : p.range ? (p.range.from === p.range.to ? day(p.range.from) : day(p.range.from) + ' – ' + day(p.range.to)) : '' })) };
      } catch (e) { spOut = { connected: true, options: [], error: String(e.message || e) }; }
    }
    return { ok: true, sfx: !!String(fresh.SETTINGS.shipping.shadowfax_token || '').trim(), allow_never: !!b.allow_never, only_never: !!plan.onlyNever, pack: plan.pack, pin: plan.pin, cod: plan.cod, pick: plan.pick ? plan.pick.id : '', ready: !!fresh.SETTINGS.shipping.sr_pickup,
      sp: spOut, ship_default: fresh.SETTINGS.shipping.ship_default === 'shipprime' && spOn ? 'shipprime' : 'shiprocket',
      shipment: publicRec(existing && existing.awb && existing.status !== 'cancelled' ? existing : null),
      options: plan.options.map((o) => ({ key: o.id, provider: 'Shiprocket', courier: o.courier, charge: o.charge, cod_fee: o.cod, edd: dayOut(o.eddDate), days: o.eddDate ? Math.max(1, Math.round((o.eddDate - Date.now()) / 86400000)) : null, excluded: o.excluded || '' })),
      fallback: plan.fallback || '', why: plan.why || '', excluded: plan.excluded || [], convert_on: convertCfgOf(fresh).mode === 'on', risk_note: plan.risk_note || '' };
  },
  /** Book it: Shiprocket order -> AWB (cheapest courier) -> pickup -> label, then Shopify fulfilment + WhatsApp. */
  async ship_book(env, b) {
    /* one booking at a time per order: parallel calls each made their own AWB (#1951 got three) */
    const { claim, release } = await import('./once.js');
    const lock = `book:${String(b.id)}`;
    if (!(await claim(env, lock, 120))) throw new Error('This order is already being booked, wait a minute and refresh');
    try { return await ACTIONS.ship_book_now(env, b); } finally { await release(env, lock); }
  },
  async ship_book_now(env, b) {
    const { fresh, row, order } = await shipCtx(env, b.id);
    /* GoKwik RTO risk High + plain COD: do not ship (partial COD / prepaid ship anyway). b.force to override. */
    if (!b.force) { const G = await import('./gokwik-dash.js'); if (G.isHighRisk(row)) throw new Error(`${row.order_name}: GoKwik RTO risk High${row.gk_reason ? ' (' + row.gk_reason + ')' : ''}. Not shipped. Ask for prepaid / partial, or cancel.`); }
    /* Dec 2026: a pay-online link is still open: wait for it (the customer may still pay), unless forced */
    if (!b.force && row.method === 'cod' && !row.converted_at && num(row.convert_expires_at) > now()) {
      const { untilText } = await import('./wa-convert.js');
      throw new Error(`${row.order_name}: pay-online link open till ${untilText(num(row.convert_expires_at))}. Don't pack / ship yet; it books after that (or when they pay).`);
    }
    fresh.SETTINGS.shipping = { ...fresh.SETTINGS.shipping, sr_fallback_email: fresh.SETTINGS.shipping.sr_fallback_email || fresh.SETTINGS.admin?.email || '' };
    /* carrier: what the button said; bulk booking (no provider) uses Settings > Shipping carriers > default carrier */
    const chosen = !b.auto && (b.provider === 'shipprime' || b.provider === 'shiprocket' || b.provider === 'shadowfax');
    const provider = chosen ? b.provider : (b.auto || (fresh.SETTINGS.shipping.ship_default === 'shipprime' && spConnected(fresh)) ? 'shipprime' : 'shiprocket');
    let r, routeNote = '';
    /* bulk / automatic booking to nearby areas: Shiprocket Xpressbees DS, else ShipPrime Delhivery Air (lib/near-route.js) */
    const N = await import('./near-route.js'), nc = N.nearCfg(fresh);
    if (!chosen && !b.tpl && !b.courier_id && N.isNear(nc, row.pincode || order.pincode) && srConnected(fresh) && fresh.SETTINGS.shipping.sr_pickup) {
      try { r = await bookShipment(fresh, order, row, { pickOption, onlyRe: nc.courier }); }
      catch (e) {
        const rec = await env.DB.prepare('SELECT * FROM shipments WHERE order_id=?').bind(String(row.order_id)).first();
        if (rec?.awb && rec.status !== 'cancelled') throw e;   // the AWB exists: never book a second one
        if (rec && rec.provider !== 'shipprime') {
          if (rec.sr_order_id) await cancelShipment(fresh, rec).catch((x) => console.log('near route sr cancel', row.order_name, String(x.message).slice(0, 100)));
          await env.DB.prepare("DELETE FROM shipments WHERE order_id=? AND COALESCE(awb,'')=''").bind(String(row.order_id)).run();
        }
        if (!spConnected(fresh)) throw e;
        routeNote = `Shiprocket Xpressbees DS failed (${String(e.message || e).slice(0, 140)}), booked ShipPrime ${nc.fallback || 'by priority'}`;
        const x = await spBook(fresh, order, row, { tpl: nc.fallback, hint: nc.fallback ? null : await spHintFor(fresh, order, row) }); r = { ...x, shipment: publicRec(x.rec), note: [routeNote, x.note].filter(Boolean).join('; ') };
      }
    }
    /* 12 Dec 2026 (owner): an order worth more than shipping.bd_above (default Rs 600, 0 = off) goes Blue Dart first, via
       Shiprocket, wherever Blue Dart delivers (cheapest Blue Dart option). Not served / any error: the normal route below. */
    const bdMin = Number(fresh.SETTINGS.shipping.bd_above ?? 600);
    if (!r && !chosen && !b.tpl && !b.courier_id && bdMin > 0 && num(row.total_paise) / 100 > bdMin && srConnected(fresh) && fresh.SETTINGS.shipping.sr_pickup) {
      try {
        const { planShipment } = await import('./shiprocket.js');
        const p = await planShipment(fresh, order, row, { pickOption, want: /blue\s?dart/i });
        if (p.pick) {
          r = await bookShipment(fresh, order, row, { pickOption, courierId: String(p.pick.id) });
          r.note = [`Blue Dart first (order above ₹${bdMin}): ${p.pick.courier} ₹${p.pick.charge}`, r.note].filter(Boolean).join('; ');
        }
      } catch (e) {
        const rec = await env.DB.prepare('SELECT * FROM shipments WHERE order_id=?').bind(String(row.order_id)).first();
        if (rec?.awb && rec.status !== 'cancelled') throw e;
        if (rec && rec.provider !== 'shipprime') {
          if (rec.sr_order_id) await cancelShipment(fresh, rec).catch(() => {});
          await env.DB.prepare("DELETE FROM shipments WHERE order_id=? AND COALESCE(awb,'')=''").bind(String(row.order_id)).run();
        }
        routeNote = `Blue Dart failed (${String(e.message || e).slice(0, 100)}), normal route used`;
        r = null;
      }
    }
    /* automatic booking (owner, 24 Nov 2026): Shiprocket when its cheapest non-DTDC courier costs under
       shipping.sr_auto_max (₹90), else ShipPrime. DTDC is never used. */
    const srMax = Number(fresh.SETTINGS.shipping.sr_auto_max ?? 90);
    if (!r && b.auto && srMax > 0 && srConnected(fresh) && fresh.SETTINGS.shipping.sr_pickup) {
      try {
        const { planShipment } = await import('./shiprocket.js');
        const p = await planShipment(fresh, order, row, { pickOption, want: /^(?!.*\bdtdc\b)/i });
        if (p.pick && Number(p.pick.charge) > 0 && Number(p.pick.charge) < srMax) {
          r = await bookShipment(fresh, order, row, { pickOption, courierId: String(p.pick.id) });
          r.note = [`Shiprocket ${p.pick.courier} ₹${p.pick.charge} (under ₹${srMax})`, r.note].filter(Boolean).join('; ');
        }
      } catch (e) {
        const rec = await env.DB.prepare('SELECT * FROM shipments WHERE order_id=?').bind(String(row.order_id)).first();
        if (rec?.awb && rec.status !== 'cancelled') throw e;
        if (rec && rec.provider !== 'shipprime') {
          if (rec.sr_order_id) await cancelShipment(fresh, rec).catch(() => {});
          await env.DB.prepare("DELETE FROM shipments WHERE order_id=? AND COALESCE(awb,'')=''").bind(String(row.order_id)).run();
        }
        routeNote = `Shiprocket failed (${String(e.message || e).slice(0, 120)}), booked ShipPrime`;
        r = null;
      }
    }
    if (r) { /* booked above */ }
    else if (provider === 'shadowfax') { const { sfxBook } = await import('./shadowfax.js'); const x = await sfxBook(fresh, order, row); r = { ...x, shipment: publicRec(x.rec) }; }
    else if (provider === 'shipprime') { const x = await spBook(fresh, order, row, { tpl: String(b.tpl || ''), hint: await spHintFor(fresh, order, row) }); r = { ...x, shipment: publicRec(x.rec), note: [routeNote, x.note].filter(Boolean).join('; ') }; }
    else r = await bookShipment(fresh, order, row, { pickOption, allowNever: !!b.allow_never, courierId: String(b.courier_id || '') });
    /* the AWB exists with the carrier either way; Shopify is fulfilled now, or the reason is kept and the cron retries */
    const fulfil = r.already && row.shipped_at ? '' : await fulfilBooked(env, b.id);
    return { ok: true, shipment: r.shipment, already: !!r.already, fulfilment_error: fulfil, note: r.note || '' };
  },
  /** Cancel an extra ShipPrime AWB that is not this order's live booking (made by a duplicate booking). */
  async sp_cancel_orphan(env, b) {
    const id = String(b.id || ''), awb = String(b.awb || '').trim();
    if (!id || !/^\w{6,40}$/.test(awb)) throw new Error('order id and AWB');
    const live = await env.DB.prepare("SELECT awb, order_name, courier FROM shipments WHERE order_id=? AND COALESCE(status,'')<>'cancelled'").bind(id).first();
    if (live?.awb === awb) throw new Error('That is the live booking of this order, not an extra one');
    const { spCancel } = await import('./shipprime.js');
    await spCancel(await withSettingsFresh(env), { awb, provider: 'shipprime' });
    await env.DB.prepare('INSERT INTO ship_old_awbs (awb, order_id, order_name, courier, cancelled_at) VALUES (?,?,?,?,?) ON CONFLICT (awb) DO NOTHING').bind(awb, id, live?.order_name || '', live?.courier || '', now()).run().catch(() => {});
    return { ok: true, cancelled: awb, live: live?.awb || '' };
  },
  async sr_docs(env, b) {
    const rec = await env.DB.prepare('SELECT * FROM shipments WHERE order_id=?').bind(String(b.id)).first();
    if (!rec?.sr_shipment_id && rec?.provider !== 'shipprime' && rec?.provider !== 'shadowfax') throw new Error('This order was not booked from the dashboard');
    const d = await refreshDocs(await withSettingsFresh(env), rec);
    await env.DB.prepare('UPDATE shipments SET label_url=?, pickup=?, updated_at=? WHERE order_id=?').bind(d.label_url, d.pickup, now(), String(b.id)).run();
    return { ok: true, ...d };
  },
  async sr_cancel(env, b) {
    const r = await stopShipment(await withSettingsFresh(env), b.id, 'Shipment cancelled from the dashboard');
    if (r.state === 'none') throw new Error('No live shipment for this order');
    if (r.state === 'picked') throw new Error('The courier has already picked this parcel up, so it cannot be cancelled. Ask Shiprocket for RTO.');
    if (r.state === 'error') throw new Error(r.note);
    return { ok: true, note: r.note };
  },
  /** ShipPrime connection check: the wallet (also proves the token works). Books nothing. */
  /** ShipPrime raw rate rows for a PIN (which couriers it says are serviceable), COD and prepaid. */
  async sp_rates_raw(env, b) {
    const { sp: spRaw } = await import('./shipprime.js');
    const out = {};
    for (const cod of [true, false]) {
      const q = new URLSearchParams({ pickupPincode: '410206', deliveryPincode: String(b.pin || '411038'), weightGrams: String(b.g || 230), paymentMethod: cod ? 'COD' : 'PREPAID' });
      if (cod) q.set('collectibleAmount', '450');
      const j = await spRaw(env, 'GET', '/v1/forward/rates?' + q);
      const arr = Array.isArray(j) ? j : j?.data?.rates || j?.data || j?.rates || [];
      out[cod ? 'cod' : 'prepaid'] = (Array.isArray(arr) ? arr : []).map((x) => { const o = {}; for (const k of Object.keys(x)) if (typeof x[k] !== 'object') o[k] = x[k]; return o; }).filter((x) => /SHADOW|EKART/i.test(JSON.stringify(x)));
      if (!Array.isArray(arr)) out.shape = JSON.stringify(j).slice(0, 400);
    }
    return { ok: true, ...out };
  },
  /** Shadowfax: is a PIN serviceable (also proves the token). Books nothing. */
  async sfx_test(env, b) { const { sfxServiceable } = await import('./shadowfax.js'); const e = await withSettingsFresh(env); const r = await sfxServiceable(e, String(b.pin || '400051')); const p = await sfxServiceable(e, String(b.from || '410206'), 'seller_pickup').catch((x) => ({ ok: false, services: [], raw: String(x.message) })); return { ok: true, serviceable: r.ok, services: r.services, pickup_ok: p.ok, pickup_services: p.services, raw: JSON.stringify(r.raw).slice(0, 600) }; },
  async sp_test(env) {
    const fresh = await withSettingsFresh(env);
    if (!spConnected(fresh)) throw new Error('Paste the ShipPrime API token first');
    const w = await spWallet(fresh);
    let pickup = null; try { pickup = await spPickup(fresh); } catch (e) { pickup = { error: String(e.message || e) }; }
    return { ok: true, wallet: w, pickup };
  },
  async sr_pickups(env) { return { ok: true, pickups: await srPickups(await withSettingsFresh(env)) }; },
  /** Read-only look at Shiprocket's raw answer (NDR list, tracking) for checking what the courier really did. */
  async sr_peek(env, b) {
    const p = String(b.path || '');
    if (!/^(ndr\/all(\?[\w=&-]*)?|ndr\/[\w-]+|courier\/track\/awb\/\w+|orders\/show\/\d+)$/.test(p)) throw new Error('Only NDR / tracking paths can be read here');
    const { sr } = await import('./shiprocket.js');
    return { ok: true, data: await sr(await withSettingsFresh(env), 'GET', p) };
  },
  /**
   * Shipments tab. range: today | yesterday | 7d | 30d | all (by booking date, IST); stage: one of STAGES or 'all';
   * q: order / AWB / name / phone. Counts per stage are for the range; "attention" is across all dates.
   */
  /** Every active AWB in the Shipments dashboard's 90-day window, not just its first 500 visible rows. */
  async ship_sync_list(env) {
    const rows = (await env.DB.prepare(`SELECT order_id, provider FROM shipments
      WHERE awb IS NOT NULL AND awb<>'' AND COALESCE(status,'')<>'cancelled' AND created_at > ?
        AND COALESCE(stage,'pickup_pending') NOT IN ('delivered','rto','lost','cancelled') AND NOT COALESCE(rto,false)
      ORDER BY created_at DESC, order_id DESC`).bind(now() - 90 * 86400).all()).results;
    return { ok: true, ids: rows.map((r) => String(r.order_id)), total: rows.length,
      shipprime: rows.filter((r) => r.provider === 'shipprime').length };
  },
  async shipments(env, b) {
    const t = now(), DAY = 86400, today0 = Math.floor((t + 19800) / DAY) * DAY - 19800;
    const range = ['today', 'yesterday', '7d', '30d', 'all'].includes(b.range) ? b.range : 'all';
    const from = { today: today0, yesterday: today0 - DAY, '7d': today0 - 6 * DAY, '30d': today0 - 29 * DAY, all: 0 }[range];
    const to = range === 'yesterday' ? today0 : t + DAY;
    /* Dashboard reads must be side-effect free. Tracking refreshes run on the 5-minute cron or via the explicit full-sync action. */
    const rows = (await env.DB.prepare(`SELECT s.*, t.status AS track_status, o.method, o.first_name, o.last_name, o.city, o.pincode, o.total_paise, o.phone, o.packed_at, o.contents_json, o.advance_paise, o.converted_at, o.gk_risk, o.gk_score, o.gk_reason, o.status AS order_status, o.state_code,
        rv.src_label, rv.src_detail, rv.region
        FROM shipments s LEFT JOIN ship_track t ON t.order_id = s.order_id LEFT JOIN orders o ON o.order_id = s.order_id LEFT JOIN rev_orders rv ON rv.order_id = s.order_id
        WHERE s.awb IS NOT NULL AND s.awb<>'' AND s.created_at > ? ORDER BY s.created_at DESC`).bind(t - 90 * DAY).all()).results;
    const all = rows.map((r) => {
      /* not checked yet: only trust an older reading if the parcel was clearly delivered / returned */
      const legacy = stageOf(r.track_status || '');
      const stage = r.status === 'cancelled' ? 'cancelled' : (r.stage || (['delivered', 'rto'].includes(legacy) ? legacy : 'pickup_pending'));
      return { ...publicRec(r), stage, stage_label: STAGE_LABEL[stage] || stage, sr_status: r.sr_status || '', edd: r.edd || estEdd(r, stage), edd_est: !r.edd && !!estEdd(r, stage), ndr_choice: r.ndr_choice || '', ndr_date: r.ndr_date || '', total_paise: num(r.total_paise), contents_json: r.contents_json || '',
        cancel_state: r.cancel_state || '', cancel_note: r.cancel_note || '', customer: `${r.first_name || ''} ${r.last_name || ''}`.trim(), city: r.city || '', pincode: r.pincode || '',
        cod: codDue({ ...r, status: r.order_status }) > 0, cod_due: codDue({ ...r, status: r.order_status }) / 100, advance: num(r.advance_paise) / 100, total: num(r.total_paise) / 100, gk_risk: String(r.gk_risk || '').trim(), gk_reason: r.gk_reason || '',
        cod_mismatch: r.cod_paise != null && r.sr_total_paise != null && Math.abs(num(r.cod_paise) - num(r.sr_total_paise)) > 100 ? { ours: num(r.cod_paise) / 100, shiprocket: num(r.sr_total_paise) / 100 } : null, phone: r.phone || '', booked_at: num(r.created_at), tracked_at: num(r.tracked_at) || null, packed_at: num(r.packed_at) || null,
        picked_at: num(r.picked_at) || null, delivered_at: num(r.delivered_at) || null, verified_at: num(r.verified_at) || null,
        attempts: r.attempts == null ? null : num(r.attempts), attempt_notes: r.attempt_notes || '',
        source: r.src_label || '', source_detail: r.src_detail || '', state: normState(r.region, r.state_code),
        /* cash the courier collects on this parcel: what it was booked to collect (a later pay-online conversion does not change a parcel already out) */
        cod_amt: r.cod_paise != null ? num(r.cod_paise) / 100 : codDue({ ...r, status: r.order_status }) / 100 };
    });
    const inRange = all.filter((x) => x.booked_at >= from && x.booked_at < to);
    /* a search narrows the stage chips' counts too, so a chip's number always matches the list it opens */
    const q = String(b.q || '').toLowerCase().trim(), q0 = q.replace(/\s+/g, '');
    const hit = (x) => { if (!q) return true; const h = `${x.order_name} ${x.awb} ${x.customer} ${x.phone} ${x.pincode} ${x.courier}`.toLowerCase(); return h.includes(q) || h.replace(/\s+/g, '').includes(q0); };
    const inQ = q ? inRange.filter(hit) : inRange, allQ = q ? all.filter(hit) : all;
    const counts = Object.fromEntries(Object.keys(STAGE_LABEL).map((k) => [k, 0]));
    inQ.forEach((x) => { counts[x.stage] = (counts[x.stage] || 0) + 1; });
    const toPack = (x) => (x.stage === 'pickup_pending' || x.stage === 'pickup_failed') && !x.packed_at;   // "To pack": booked, courier not here yet, not packed
    counts.to_pack = inQ.filter(toPack).length;
    const todayIso = new Date((today0 + 19800) * 1000).toISOString().slice(0, 10);
    const dueToday = (x) => ['transit', 'ofd', 'ndr'].includes(x.stage) && x.edd === todayIso;   // courier's own estimate says today
    counts.due_today = allQ.filter(dueToday).length;
    let list = b.stage === 'to_pack' ? inQ.filter(toPack).sort((a, c) => a.booked_at - c.booked_at) : b.stage === 'due_today' ? allQ.filter(dueToday) : b.stage && b.stage !== 'all' ? inQ.filter((x) => x.stage === b.stage) : inQ;
    const live = all.filter((x) => x.stage !== 'cancelled');
    const liveR = inRange.filter((x) => x.stage !== 'cancelled'), rto = liveR.filter((x) => x.stage === 'rto');
    /* expected profit for the parcels in range (same assumptions as Orders > Shipped): total - items x product cost - CAC - courier charge */
    const pf = (await getSettings(env)).profit || { unit_cost: 40, cac: 80 };
    const units = (x) => { try { return Math.max(1, JSON.parse(x.contents_json || '[]').reduce((a, c) => a + (Number(c.quantity) || 0), 0)); } catch { return 1; } };
    const profit = liveR.reduce((a, x) => a + (x.total_paise / 100 - units(x) * num(pf.unit_cost) - num(pf.cac) - x.charge), 0);
    const profitDelivered = liveR.filter((x) => x.stage === 'delivered').reduce((a, x) => a + (x.total_paise / 100 - units(x) * num(pf.unit_cost) - num(pf.cac) - x.charge), 0);
    /* an RTO loses the CAC and the courier charge; a partial-COD advance stays with us and offsets it */
    const rtoLoss = rto.reduce((a, x) => a + num(pf.cac) + x.charge - (x.advance || 0), 0);
    /* COD cash: collected = delivered COD parcels (delivered in the range), to collect = COD parcels still on the way (any date) */
    const OPEN_STAGES = ['delivered', 'rto', 'lost', 'cancelled'];
    const sumCod = (xs) => Math.round(xs.reduce((a, x) => a + (x.cod_amt || 0), 0));
    const codDel = all.filter((x) => x.stage === 'delivered' && x.cod_amt > 0 && (x.delivered_at || x.booked_at) >= from && (x.delivered_at || x.booked_at) < to);
    const codOpen = all.filter((x) => !OPEN_STAGES.includes(x.stage) && x.cod_amt > 0);
    const codRto = inRange.filter((x) => x.stage === 'rto' && x.cod_amt > 0);
    let codUnshipped = { n: 0, amount: 0 };
    try {
      const shippedIds = new Set(all.filter((x) => x.stage !== 'cancelled').map((x) => String(x.order_id)));
      const ords = (await env.DB.prepare("SELECT order_id, method, status, total_paise, advance_paise, converted_at, shipped_at FROM orders WHERE method='cod' AND created_at > ?").bind(t - 30 * DAY).all()).results;
      const wait = ords.filter((o) => o.status !== 'cancelled' && !num(o.shipped_at) && !shippedIds.has(String(o.order_id)) && codDue(o) > 0);
      codUnshipped = { n: wait.length, amount: Math.round(wait.reduce((a, o) => a + codDue(o), 0) / 100) };
    } catch (e) { console.error('cod unshipped', e.message); }
    const cod = { collected: sumCod(codDel), collected_n: codDel.length, to_collect: sumCod(codOpen), to_collect_n: codOpen.length,
      out_for_delivery: sumCod(codOpen.filter((x) => x.stage === 'ofd')), rto: sumCod(codRto), rto_n: codRto.length, unshipped: codUnshipped.amount, unshipped_n: codUnshipped.n };
    const blockList = cfgShip({ ...env, SETTINGS: await getSettings(env) }).shiprocketBlock;
    let wallet = null, walletErr = '';
    try { wallet = await srWallet(await withSettingsFresh(env), !!b.fresh_wallet); } catch (e) { walletErr = String(e.message || e).slice(0, 120); }
    const pubList = list.slice(0, 500).map(({ contents_json, total_paise, ...x }) => x);
    return { ok: true, range, shipments: pubList, total: list.length, counts, all_in_range: inQ.length, searching: q, wallet, wallet_error: walletErr,
      attention: {
        pickup_failed: live.filter((x) => x.stage === 'pickup_failed').length,
        pickup_late: live.filter((x) => x.stage === 'pickup_pending' && x.booked_at < t - DAY).length,
        /* Blue Dart has left parcels for a week (pickup exception, 15-23 Oct): flag them after 36 h so you can escalate */
        bluedart_late: live.filter((x) => (x.stage === 'pickup_pending' || x.stage === 'pickup_failed') && /blue ?dart/i.test(x.courier || '') && x.booked_at < t - 36 * 3600).map((x) => x.order_name),
        pending_pickups: live.filter((x) => x.stage === 'pickup_pending' || x.stage === 'pickup_failed').length,
        to_pack: live.filter((x) => (x.stage === 'pickup_pending' || x.stage === 'pickup_failed') && !x.packed_at).sort((a, b) => a.booked_at - b.booked_at).map((x) => x.order_id),
        ndr: live.filter((x) => x.stage === 'ndr').length,
        unverified: live.filter((x) => (x.stage === 'pickup_pending' || x.stage === 'pickup_failed') && !x.verified_at).length,
        due_today: counts.due_today,
        cancelled_after_pickup: all.filter((x) => x.cancel_state === 'picked' && !['delivered', 'rto'].includes(x.stage)).length,
        /* booked with a courier on the never-use list (e.g. Blue Dart) and not picked up yet: cancel and re-book */
        blocked: live.filter((x) => x.provider !== 'shipprime' && (x.stage === 'pickup_pending' || x.stage === 'pickup_failed') && courierBlocked(x.courier, blockList)).length,
        /* ShipPrime has no NDR API: these failed deliveries need a re-attempt / return in ShipPrime, Manage NDR */
        shipprime_ndr: live.filter((x) => x.provider === 'shipprime' && x.stage === 'ndr').map((x) => x.order_name + (x.ndr_choice ? ` (customer: ${x.ndr_choice}${x.ndr_date ? ' ' + x.ndr_date : ''})` : '')),
        blocked_name: String(blockList || '').split(/[|,]/)[0].trim(),
      },
      cod,
      today: { booked: all.filter((x) => x.booked_at >= today0).length, picked: all.filter((x) => x.picked_at && x.picked_at >= today0).length,
        delivered: all.filter((x) => x.delivered_at && x.delivered_at >= today0).length, pickup_pending: live.filter((x) => x.stage === 'pickup_pending').length,
        packed: all.filter((x) => x.packed_at && x.packed_at >= today0).length },
      stats: { booked: liveR.length, /* RTO % of parcels that finished (delivered or returned): parcels still on the way are not counted, else a recent range showed ~1% */
        rto_pct: (() => { const fin = liveR.filter((x) => x.stage === 'delivered').length + rto.length; return fin ? Math.round(rto.length * 1000 / fin) / 10 : 0; })(),
        rto_cost: Math.round(rto.reduce((a, x) => a + x.charge, 0)), spend: Math.round(liveR.reduce((a, x) => a + x.charge, 0)),
        profit: Math.round(profit), profit_delivered: Math.round(profitDelivered), rto_loss: Math.round(rtoLoss), delivered: liveR.filter((x) => x.stage === 'delivered').length } };
  },
  /**
   * Verify a packed parcel by the barcode on its label. code: the scanned text (AWB, or the Shiprocket order id
   * "1571" / "1571-R1234"); expect: optional order id the parcel is supposed to be. Returns one of
   *   ok              the label is the live booking of a parcel waiting for pickup (marked verified)
   *   wrong           the label belongs to another order than the one expected
   *   cancelled       the label is from a cancelled booking: print the current label (current_awb) or it cannot ship
   *   order_cancelled the order itself is cancelled: do not ship it
   *   picked          Shiprocket already shows this parcel picked up / delivered
   *   unknown         no booking has this code
   */
  async verify_scan(env, b) {
    const raw = String(b.code || '').trim();
    if (!raw) throw new Error('Nothing scanned');
    const t = now(), digits = raw.replace(/\D/g, '');
    const pub = (r) => ({ order_id: String(r.order_id), order_name: r.order_name, awb: r.awb || '', courier: r.courier || '', stage: r.status === 'cancelled' ? 'cancelled' : (r.stage || 'pickup_pending'), verified_at: num(r.verified_at) || null, packed_at: num(r.packed_at) || null, customer: `${r.first_name || ''} ${r.last_name || ''}`.trim(), order_status: r.order_status || '' });
    const Q = `SELECT s.*, o.status AS order_status, o.first_name, o.last_name, o.packed_at FROM shipments s LEFT JOIN orders o ON o.order_id = s.order_id`;
    /* 1. by AWB (exact, then the digits only: some couriers print a prefix/suffix round it) */
    let recs = (await env.DB.prepare(`${Q} WHERE s.awb=? OR s.awb=? ORDER BY (COALESCE(s.status,'')<>'cancelled') DESC, s.created_at DESC`).bind(raw, digits || raw).all()).results;
    /* 2. by order number ("#1571", "1571", "1571-R0421" from the Shiprocket order barcode) */
    let byOrder = false;
    if (!recs.length) {
      const m = /^#?\s*(\d{3,6})(?:-R\d{3,5})?$/i.exec(raw);
      if (m) { recs = (await env.DB.prepare(`${Q} WHERE s.order_name=? OR s.order_name=? ORDER BY (COALESCE(s.status,'')<>'cancelled') DESC, s.created_at DESC`).bind('#' + m[1], m[1]).all()).results; byOrder = true; }
    }
    /* 3. an AWB from a booking that was cancelled and since rebooked (its row was replaced) */
    if (!recs.length) {
      const old = await env.DB.prepare('SELECT * FROM ship_old_awbs WHERE awb=? OR awb=?').bind(raw, digits || raw).first().catch(() => null);
      if (old) {
        const cur = await env.DB.prepare(`${Q} WHERE s.order_id=?`).bind(String(old.order_id)).first();
        const order = { order_id: String(old.order_id), order_name: old.order_name, awb: old.awb, courier: old.courier || '', stage: 'cancelled', customer: cur ? `${cur.first_name || ''} ${cur.last_name || ''}`.trim() : '' };
        if (cur && cur.order_status === 'cancelled') return { ok: true, state: 'order_cancelled', code: raw, order, note: `${old.order_name} is cancelled. Do not ship this parcel.` };
        const liveCur = cur && cur.awb && cur.status !== 'cancelled' ? pub(cur) : null;
        return { ok: true, state: 'cancelled', code: raw, order, current: liveCur,
          note: liveCur ? `Old label: this booking of ${old.order_name} was cancelled. The current AWB is ${liveCur.awb} (${liveCur.courier}). Print the new label and stick it on.` : `This booking of ${old.order_name} was cancelled and it has no live booking. Book it again from the Orders tab before shipping.` };
      }
      return { ok: true, state: 'unknown', code: raw, note: 'No booking has this code. Is it a Shiprocket label from this account?' };
    }
    const live = recs.find((r) => r.awb && r.status !== 'cancelled') || null;
    const hit = byOrder ? (live || recs[0]) : recs.find((r) => r.awb === raw || r.awb === digits) || recs[0];
    const order = pub(hit), exp = b.expect ? String(b.expect) : '';
    if (hit.order_status === 'cancelled') return { ok: true, state: 'order_cancelled', code: raw, order, note: `${hit.order_name} is cancelled. Do not ship this parcel.` };
    if (exp && exp !== String(hit.order_id)) {
      const e = await env.DB.prepare('SELECT order_name FROM orders WHERE order_id=?').bind(exp).first();
      return { ok: true, state: 'wrong', code: raw, order, expected: { order_id: exp, order_name: e?.order_name || exp }, note: `This label is ${hit.order_name}, not ${e?.order_name || 'the expected order'}.` };
    }
    if (hit.status === 'cancelled' || (byOrder && !live)) {
      const cur = live ? pub(live) : null;
      return { ok: true, state: 'cancelled', code: raw, order, current: cur,
        note: cur ? `Old label: this booking of ${hit.order_name} was cancelled. The current AWB is ${cur.awb} (${cur.courier}). Print the new label and stick it on.` : `This booking of ${hit.order_name} was cancelled and it has no live booking. Book it again from the Orders tab before shipping.` };
    }
    const stage = hit.stage || 'pickup_pending';
    if (!['pickup_pending', 'pickup_failed'].includes(stage)) return { ok: true, state: 'picked', code: raw, order, note: `${hit.order_name}: Shiprocket already shows this parcel as ${STAGE_LABEL[stage] || stage}.` };
    await env.DB.prepare('UPDATE shipments SET verified_at=? WHERE order_id=?').bind(t, String(hit.order_id)).run();
    order.verified_at = t;
    return { ok: true, state: 'ok', code: raw, order, note: `${hit.order_name} · ${order.customer} · ${hit.courier} ${hit.awb}. Ready for pickup.` };
  },
  /** Un-verify (scanned by mistake). */
  async verify_clear(env, b) { await env.DB.prepare('UPDATE shipments SET verified_at=NULL WHERE order_id=?').bind(String(b.id)).run(); return { ok: true }; },
  /** Every parcel still waiting for pickup (or pickup failed), any date: the ids the "Cancel all pending pickups" button works through. */
  async ship_pending_ids(env) {
    const rows = (await env.DB.prepare(`SELECT order_id FROM shipments WHERE awb IS NOT NULL AND awb<>'' AND COALESCE(status,'')<>'cancelled'
        AND COALESCE(stage,'pickup_pending') IN ('pickup_pending','pickup_failed') AND COALESCE(cancel_state,'')<>'picked' AND created_at > ? ORDER BY created_at`).bind(now() - 45 * 86400).all()).results;
    return { ok: true, ids: rows.map((r) => String(r.order_id)) };
  },
  /** Check a bounded batch against its actual carrier. Report failed checks instead of pretending every AWB refreshed. */
  async ship_refresh(env, b) {
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String).filter(Boolean))];
    if (!ids.length) throw new Error('Select at least one shipment');
    if (ids.length > 80) throw new Error('Check at most 80 shipments per batch');
    const recs = await shipRecs(env, ids, 80), fresh = await withSettingsFresh(env);
    const seen = new Set(recs.map((r) => String(r.order_id)));
    const skipped = ids.filter((id) => !seen.has(id));
    let i = 0, checked = 0;
    const failed = [];
    await Promise.all(Array.from({ length: Math.min(4, recs.length) }, async () => {
      while (i < recs.length) {
        const r = recs[i++];
        try { await refreshShipment(fresh, r, null, { strict: true }); checked++; }
        catch (e) {
          const error = String(e.message || e).slice(0, 160);
          console.error('ship_refresh', r.order_id, error);
          failed.push({ id: String(r.order_id), error });
        }
      }
    }));
    return { ok: true, refreshed: checked, asked: ids.length, skipped, failed };
  },
  /** Ask the courier to come (again); optional date YYYY-MM-DD. */
  async ship_pickup(env, b) {
    const date = String(b.date || '').trim();
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Date must look like 2026-10-20');
    const recs = (await shipRecs(env, b.ids, 100)).filter((r) => r.sr_shipment_id);
    if (!recs.length) throw new Error('Select shipments that are waiting for pickup');
    return { ok: true, results: await requestPickup(await withSettingsFresh(env), recs, date) };
  },
  /** Cancel shipments that are not picked up yet. The order goes back to "To ship"; it is not cancelled. */
  /** Shadowfax parcels not picked up yet: cancel at Shadowfax, book again on ShipPrime (tpl, default Delhivery Air). { dry, tpl, limit } */
  async sfx_cancel_awb(env, b) {
    const { sfxCancel } = await import('./shadowfax.js');
    await sfxCancel(await withSettingsFresh(env), { awb: String(b.awb) });
    return { ok: true, cancelled: String(b.awb) };
  },
  async order_flags(env, b) {
    const names = (b.names || []).map((n) => '#' + String(n).replace(/^#/, ''));
    const r = (await env.DB.prepare(`SELECT o.order_name, o.packed_at, s.provider, s.awb, s.courier, s.status FROM orders o LEFT JOIN shipments s ON s.order_id=o.order_id WHERE o.order_name = ANY(?)`).bind(names).all()).results;
    return { ok: true, rows: r.map((x) => ({ ...x, packed: !!x.packed_at, packed_ist: x.packed_at ? new Date((Number(x.packed_at) + 19800) * 1000).toISOString().slice(0, 16).replace('T', ' ') : '' })) };
  },
  async sfx_to_sp(env, b) {
    const rows = (await env.DB.prepare(`SELECT order_id, order_name, awb, status, stage, picked_at FROM shipments WHERE provider='shadowfax' AND status<>'cancelled' ORDER BY created_at`).all()).results;
    const todo = rows.filter((r) => !r.picked_at && !['picked', 'in_transit', 'ofd', 'delivered', 'rto', 'ndr'].includes(String(r.stage || '')));
    if (b.dry) return { ok: true, total: rows.length, movable: todo.map((r) => `${r.order_name} ${r.awb} ${r.stage || ''}`), skipped: rows.filter((r) => !todo.includes(r)).map((r) => `${r.order_name} ${r.stage}`) };
    const fresh = await withSettingsFresh(env), out = [], t0 = Date.now();
    for (const r of todo.slice(0, Number(b.limit) || 20)) {
      if (Date.now() - t0 > 50000) { out.push({ name: r.order_name, ok: false, note: 'time up, run again' }); break; }
      const x = !r.awb ? await env.DB.prepare("DELETE FROM shipments WHERE order_id=? AND provider='shadowfax' AND COALESCE(awb,'')=''").bind(r.order_id).run().then(() => ({ state: 'cancelled' }))
        : await stopShipment(fresh, r.order_id, 'Moved from Shadowfax to ShipPrime').catch((e) => ({ state: 'error', note: e.message }));
      if (x.state !== 'cancelled') { out.push({ name: r.order_name, ok: false, note: 'cancel: ' + (x.note || x.state) }); continue; }
      try {
        const k = await ACTIONS.ship_book_now(env, { id: r.order_id, provider: 'shipprime', tpl: String(b.tpl || 'DELHIVERY_AIR') });
        out.push({ name: r.order_name, ok: true, awb: k.shipment?.awb || '', courier: k.shipment?.courier || '' });
      } catch (e) { out.push({ name: r.order_name, ok: false, note: 'book: ' + String(e.message).slice(0, 160) }); }
    }
    return { ok: true, results: out };
  },
  async ship_cancel(env, b) {
    const recs = await shipRecs(env, b.ids, 100), fresh = await withSettingsFresh(env), results = [];
    for (const r of recs) {
      const x = await stopShipment(fresh, r.order_id, 'Shipment cancelled from the dashboard');
      results.push({ id: r.order_id, name: r.order_name, ok: x.state === 'cancelled', note: x.state === 'picked' ? 'Already picked up, cannot cancel' : x.state === 'error' ? x.note : x.note || 'Cancelled' });
    }
    return { ok: true, results };
  },
  async ship_manifest(env, b) {
    const recs = (await shipRecs(env, b.ids, 200)).filter((r) => r.sr_shipment_id);
    return { ok: true, url: await manifestUrl(await withSettingsFresh(env), recs) };
  },
  /** Called by the dashboard every few minutes while it is open: runs the cron work if nobody did in the last 4 minutes. */
  async tick(env) {
    const last = Number((await env.DB.prepare("SELECT v FROM settings WHERE k='cron_at'").first())?.v) || 0, t = now();
    if (t - last < 240) return { ok: true, ran: false, last };
    const { runCron } = await import('./app.js');
    const r = await runCron(env, 'dashboard');
    return { ok: true, ran: true, last: t, result: r };
  },
  /* ---- Reconciliation: Shopify x Shiprocket x this dashboard. Lists every mismatch with a one-click fix. ---- */
  /** Open issues; with run=true the audit is run first (days: how far back, default 45). */
  async audit(env, b) {
    const fresh = await withSettingsFresh(env);
    const r = b.run ? await shipAudit(fresh, { days: Math.min(120, Math.max(1, +b.days || 45)) }) : { issues: await shipIssues(fresh) };
    const { issues, audited_at } = r.issues;
    const open = issues.filter((x) => !x.dismissed_at);
    return { ok: true, checked: r.checked || 0, audited_at, issues, open: open.length, shop: String(fresh.SHOP_DOMAIN || env.SHOP_DOMAIN || '').replace(/\.myshopify\.com.*$/, ''), by_kind: open.reduce((a, x) => ((a[x.kind] = (a[x.kind] || 0) + 1), a), {}),
      kinds: Object.fromEntries(Object.entries(ISSUE_KINDS).map(([k, v]) => [k, { sev: v.sev, title: v.title, why: v.why, fixes: v.fixes }])), fix_labels: FIX_LABEL };
  },
  /** Apply one fix to one order: { id, fix }. Returns what is left for that order. */
  async audit_fix(env, b) {
    if (b.fix === 'dismiss') { await dismissIssue(env, b.id, b.kind, !!b.undo); return { ok: true, note: b.undo ? 'Restored' : 'Dismissed', left: [] }; }
    return shipFix(await withSettingsFresh(env), { id: b.id, fix: b.fix }, { fulfilBooked });
  },
  async ndr_list(env) {
    const f = await withSettingsFresh(env);
    const list = await ndrList(f).catch((e) => { console.error('ndr_list sr', e.message); return []; });
    /* ShipPrime NDRs too: open ones, plus ones re-opened in the last 4 days (so the last re-attempt stays visible) */
    try {
      const S = await import('./sp-ndr.js');
      if (S.dashCfg(f).token) {
        const recent = now() - 4 * 86400, at = (v) => { const t = Date.parse(String(v || '')); return Number.isNaN(t) ? 0 : Math.floor(t / 1000); };
        for (const o of await S.ndrOrders(f, { days: 30 })) {
          if (!o.awb || !(S.isOpenNdr(o) || (o.action_taken && at(o.updated) > recent))) continue;
          list.push({ awb: o.awb, order: o.order, reason: o.reason, attempts: o.attempts || null, tries: o.tries, date: o.updated, provider: 'shipprime', courier: o.courier, sp_done: !!o.action_taken });
        }
      }
    } catch (e) { console.error('ndr_list sp', e.message); }
    const mine = Object.fromEntries((await env.DB.prepare("SELECT awb, order_name, ndr_choice, ndr_choice_at, ndr_date, ndr_by, ndr_attempt, ndr_asked_at, attempts AS scan_attempts FROM shipments WHERE awb IS NOT NULL AND LENGTH(awb) > 0").all()).results.map((r) => [r.awb, r]));
    /* Shiprocket keeps a parcel in its NDR list until the courier's next attempt, even after a re-attempt was asked for.
       Count it as handled when a choice was made after this failed attempt (same attempt number, or made after it was raised). */
    const handled = (x, m) => {
      if (!m || !m.ndr_choice || !m.ndr_choice_at) return false;
      const at = num(m.ndr_choice_at);
      if (now() - at > 4 * 86400) return false;
      if (x.attempts && m.ndr_attempt) return x.attempts <= num(m.ndr_attempt);
      const raised = Math.floor(Date.parse(String(x.date || '').replace(' ', 'T') + (/[zZ+]/.test(x.date) ? '' : '+05:30')) / 1000);
      return Number.isFinite(raised) ? at >= raised - 60 : true;
    };
    /* what the automatic rules will do with each (lib/ndr-rules.js), from the same state the cron uses */
    const { ndrCfg, planNdr, classifyNdr, CATEGORIES } = await import('./ndr-rules.js');
    const cfg = ndrCfg(f);
    const autoRows = list.length ? (await env.DB.prepare(`SELECT * FROM ndr_auto WHERE awb IN (${list.map(() => '?').join(',')})`).bind(...list.map((x) => x.awb)).all()).results : [];
    const pay = list.length ? Object.fromEntries((await env.DB.prepare(`SELECT s.awb, o.method, o.advance_paise, o.converted_at FROM shipments s JOIN orders o ON o.order_id=s.order_id WHERE s.awb IN (${list.map(() => '?').join(',')})`).bind(...list.map((x) => x.awb)).all()).results.map((r) => [r.awb, r.method !== 'cod' || num(r.advance_paise) > 0 || !!r.converted_at])) : {};
    return { ok: true, auto: cfg.mode, ndr: list.map((x) => { const m = mine[x.awb];
      const k = x.attempts ? 'a' + x.attempts : 'd' + String(x.date || '').slice(0, 10);
      const st = autoRows.find((r) => r.awb === x.awb && r.k === k);
      const sp = x.provider === 'shipprime';
      /* ShipPrime parcels follow the ShipPrime auto re-open (lib/sp-ndr.js), not the Shiprocket NDR rules */
      const plan = m && !sp ? planNdr(cfg, x, st || {}, m, !!pay[x.awb]) : null;
      const cat = classifyNdr(x.reason);
      return { ...x, delivery_attempts: Math.max(num(x.tries) || num(x.attempts) || 0, num(m?.scan_attempts) || 0) || null, order_name: m?.order_name || String(x.order || ''), done: sp ? x.sp_done : handled(x, m), failed_at: x.date || '',
        last_reattempt_at: m?.ndr_choice === 'reattempt' ? num(m.ndr_choice_at) || null : null, choice: m?.ndr_choice || '', choice_at: num(m?.ndr_choice_at) || null, choice_date: m?.ndr_date || '', choice_by: m?.ndr_by || '',
        category: cat, category_label: CATEGORIES[cat].label, paid: !!pay[x.awb],
        plan: plan ? { act: plan.act, why: plan.why, due: plan.due || null, then: plan.then || '' } : null, asked_at: num(m?.ndr_asked_at) || null, auto_action: st?.action || '', auto_error: st?.error || '' }; }) };
  },
  /** Pay-online offer (lib/wa-convert.js): settings, template status, results. */
  /** Every pay-online offer in the window: was the WhatsApp delivered / read, was the pay page opened, did they pay */
  async convert_report(env, b) {
    const since = Math.floor(Date.now() / 1000) - (Number(b.days) || 7) * 86400;
    const rows = (await env.DB.prepare(`SELECT o.order_id, o.order_name, o.created_at, o.convert_offer_at, o.convert_expires_at, o.convert_started_at, o.convert_viewed_at, o.converted_at, o.paid_paise, o.total_paise, o.status, o.method, o.shipped_at,
        (SELECT json_agg(json_build_object('t', m.template, 's', m.status, 'e', m.error, 'ts', m.ts) ORDER BY m.id) FROM messages m WHERE m.order_name = o.order_name AND m.trigger = 'cod_to_prepaid') AS msgs
      FROM orders o WHERE o.convert_offer_at > ? ORDER BY o.convert_offer_at DESC`).bind(since).all()).results;
    return { ok: true, rows: rows.map((r) => ({ order: r.order_name, created: num(r.created_at), offered: num(r.convert_offer_at), mins_after_order: Math.round((num(r.convert_offer_at) - num(r.created_at)) / 60), until: num(r.convert_expires_at), viewed: num(r.convert_viewed_at) || null, pay_started: !!r.convert_started_at, paid: !!r.converted_at, total: num(r.total_paise) / 100, status: r.status, shipped: !!r.shipped_at, msgs: typeof r.msgs === 'string' ? JSON.parse(r.msgs) : r.msgs || [] })) };
  },
  /** Pay-online offer to every confirmed COD order that is not packed or shipped, open till b.until (epoch). b.dry = count only */
  async convert_bulk(env, b) {
    const { bulkOffer } = await import('./wa-convert.js');
    const e = await withSettingsFresh(env);
    const j = await ACTIONS.orders(e, { filter: 'unshipped' });
    const ids = (j.orders || []).filter((o) => o.method === 'cod' && !o.converted && o.confirmed_at && !o.packed_at && !o.shipped && o.status !== 'cancelled').map((o) => String(o.id));
    return bulkOffer(e, ids, { until: Number(b.until), dry: !!b.dry });
  },
  /** Send a test pay-online offer (real Razorpay link, quoted from a recent COD order) to the owner's WhatsApp */
  async convert_test(env, b) {
    const { sendTestOffer } = await import('./wa-convert.js');
    const e = await withSettingsFresh(env);
    return sendTestOffer(e, { to: b.to || e.SETTINGS?.wa?.admin_phone || env.WA_ADMIN_PHONE, order: b.order || '', rupees: Number(b.rupees) || 0 });
  },
  /** Test the pay page's API for one order (as the page does on open, without counting it as a view) */
  async convert_probe(env, b) {
    const C = await import('./wa-convert.js');
    const o = await env.DB.prepare('SELECT order_id FROM orders WHERE order_name=?').bind(String(b.order || '')).first();
    if (!o) throw new Error('No such order');
    const link = await C.storePayLink(await withSettingsFresh(env), o.order_id);
    const k = /k=([^&]+)/.exec(link)?.[1] || '';
    const r = await C.handleConvertApi(new Request('https://x/api/convert', { method: 'POST', body: JSON.stringify({ k, op: 'probe' }) }), env, {});
    return { ok: true, link_shape: link.replace(/k=.*/, 'k=…'), api: r };
  },
  /**
   * When the COD still out there should reach us: each live COD parcel's expected delivery (courier's own date, else
   * pickup + that courier's median transit from our delivered parcels), then payout = ShipPrime next day (03:00 wallet
   * settlement) / Shiprocket delivery + 8 days. Unshipped COD orders: pickup tomorrow + the overall median.
   */
  async cod_forecast(env, b) {
    const DAY = 86400, t = Math.floor(Date.now() / 1000), rto = Math.min(1, Math.max(0, Number(b.rto ?? 0.5)));
    const iso = (ts) => new Date((ts + 19800) * 1000).toISOString().slice(0, 10);
    const istTs = (d) => Math.floor(Date.parse(d + 'T12:00:00+05:30') / 1000);
    const hist = (await env.DB.prepare(`SELECT COALESCE(provider,'shiprocket') AS provider, courier, delivered_at - picked_at AS d FROM shipments WHERE delivered_at IS NOT NULL AND picked_at IS NOT NULL AND delivered_at > picked_at AND created_at > ?`).bind(t - 60 * DAY).all()).results;
    const med = (a) => { if (!a.length) return 4 * DAY; const x = a.map(Number).sort((p, q) => p - q); return x[Math.floor(x.length / 2)]; };
    const byC = {}; hist.forEach((h) => { (byC[h.courier || '?'] ||= []).push(h.d); });
    const allMed = med(hist.map((h) => h.d)), transit = (c) => (byC[c] && byC[c].length >= 3 ? med(byC[c]) : allMed);
    const live = (await env.DB.prepare(`SELECT s.order_id, s.order_name, COALESCE(s.provider,'shiprocket') AS provider, s.courier, COALESCE(s.stage,'pickup_pending') AS stage, s.edd, s.picked_at, s.created_at, s.cod_paise,
        o.method, o.total_paise, o.advance_paise, o.converted_at, o.status
      FROM shipments s JOIN orders o ON o.order_id = s.order_id
      WHERE s.awb IS NOT NULL AND s.awb<>'' AND COALESCE(s.status,'')<>'cancelled' AND COALESCE(s.stage,'pickup_pending') IN ('pickup_pending','pickup_failed','transit','ofd','ndr') AND s.created_at > ?`).bind(t - 60 * DAY).all()).results;
    const unshipped = (await env.DB.prepare(`SELECT o.order_id, o.order_name, o.method, o.total_paise, o.advance_paise, o.converted_at, o.status, o.created_at FROM orders o
      WHERE o.method='cod' AND o.converted_at IS NULL AND o.status NOT IN ('cancelled','failed','pending_payment','completing') AND o.shipped_at IS NULL AND o.created_at > ?
        AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id=o.order_id AND s.awb IS NOT NULL AND s.awb<>'' AND COALESCE(s.status,'')<>'cancelled')`).bind(t - 30 * DAY).all()).results;
    const days = {}, add = (d, cod, kind) => { const x = (days[d] ||= { cod: 0, n: 0, shipprime: 0, shiprocket: 0, unshipped: 0 }); x.cod += cod; x.n++; x[kind] += cod; };
    const tomorrow = t + DAY;
    let skipped = 0;
    for (const r of live) {
      const cod = (r.cod_paise != null ? Number(r.cod_paise) : codDue(r)) / 100; if (!(cod > 0)) { skipped++; continue; }
      let del = r.edd && /^\d{4}-\d{2}-\d{2}/.test(r.edd) ? istTs(r.edd.slice(0, 10)) : 0;
      if (!del) del = r.stage === 'ofd' ? t : r.stage === 'ndr' ? t + 2 * DAY : (Number(r.picked_at) || tomorrow) + transit(r.courier);
      if (del < t) del = r.stage === 'ndr' ? t + 2 * DAY : tomorrow;
      const pay = r.provider === 'shipprime' ? del + DAY : del + 8 * DAY;
      add(iso(pay), cod, r.provider === 'shipprime' ? 'shipprime' : 'shiprocket');
    }
    for (const r of unshipped) { const cod = codDue(r) / 100; if (!(cod > 0)) continue; add(iso(tomorrow + allMed + DAY), cod, 'unshipped'); }
    const out = Object.keys(days).sort().map((d) => ({ date: d, parcels: days[d].n, cod: Math.round(days[d].cod), expected: Math.round(days[d].cod * (1 - rto)), shipprime: Math.round(days[d].shipprime), shiprocket: Math.round(days[d].shiprocket), unshipped: Math.round(days[d].unshipped) }));
    return { ok: true, rto, median_transit_days: Math.round((allMed / DAY) * 10) / 10, by_courier: Object.fromEntries(Object.entries(byC).map(([k, v]) => [k, { n: v.length, days: Math.round((med(v) / DAY) * 10) / 10 }])), live: live.length, unshipped: unshipped.length, skipped_prepaid: skipped, days: out,
      total: { cod: out.reduce((a, x) => a + x.cod, 0), expected: out.reduce((a, x) => a + x.expected, 0) } };
  },
  async convert_settings(env) {
    const { convertCfg, convertStats } = await import('./wa-convert.js');
    const f = await withSettingsFresh(env);
    const { withSettings } = await import('./settings.js');
    const e2 = await withSettings(f);
    const { metaTemplate } = await import('./whatsapp.js');
    const tpl = async (n) => { try { const t = await metaTemplate(e2, n); return t ? { name: n, status: t.status, category: t.category || '' } : { name: n, status: 'MISSING' }; } catch (e) { return { name: n, status: 'UNKNOWN', error: String(e.message || e).slice(0, 120) }; } };
    return { ok: true, cfg: convertCfg(f), stats: await convertStats(env), templates: [await tpl('cod_prepaid_offer_v3'), await tpl('cod_prepaid_offer_v2')], trigger_on: triggerConfig(f, 'cod_to_prepaid').enabled, store: env.STORE_URL || '' };
  },
  async save_convert(env, b) {
    const { CONVERT_DEFAULTS } = await import('./wa-convert.js');
    const c = { ...CONVERT_DEFAULTS, mode: b.mode === 'on' ? 'on' : 'off', pct: Math.min(50, Math.max(1, Math.round(Number(b.pct) || 20))),
      minutes: Math.max(5, Math.min(72 * 60, Math.round(Number(b.minutes) || CONVERT_DEFAULTS.minutes))),
      delay_min: Math.max(1, Math.min(24 * 60, Math.round(Number(b.delay_min) || CONVERT_DEFAULTS.delay_min))), match: b.match !== false };
    await putSetting(env, 'convert', c);
    return { ok: true, cfg: c };
  },
  /** Submit the cod_prepaid_offer template to Meta for approval. */
  async convert_template(env) {
    const { OFFER_TEMPLATE, OFFER_TEMPLATE_V3 } = await import('./wa-convert.js');
    const r = await ACTIONS.wa_create_templates(env, { templates: [OFFER_TEMPLATE_V3, OFFER_TEMPLATE] });
    const { clearMetaCache } = await import('./whatsapp.js'); clearMetaCache();
    return { ok: true, ...r };
  },
  /** Send the offer for one order now (dashboard button), ignoring the delay; the window starts now. */
  async convert_send(env, b) {
    const { sendOffer, offerState, convertCfg } = await import('./wa-convert.js');
    const { withSettings } = await import('./settings.js');
    const e2 = await withSettings(await withSettingsFresh(env));
    const st = await offerState(e2, String(b.id));
    if (st.state !== 'open') throw new Error({ paid: 'Already paid online', booked: 'Already booked with the courier: it stays COD', cancelled: 'Order cancelled', not_cod: 'Not a COD order', expired: 'The offer window has ended', missing: 'Order not found' }[st.state] || st.state);
    const r = await sendOffer(e2, st.row, { ...convertCfg(e2), mode: 'on' });
    if (r?.skipped) throw new Error('Shopify says this order is paid, fulfilled or cancelled');
    if (r && r.ok === false) throw new Error(r.error || 'WhatsApp did not send it');
    return { ok: true };
  },
  /** "Mark as prepaid": the customer paid another way. amount in ₹ (blank = the whole COD balance), ref = UPI / bank ref. */
  /** Maharashtra buyer quality by city: orders, prepaid share, delivered vs RTO (shipped parcels only). */
  async city_quality(env, b) {
    const q = async (sql, ...v) => (await env.DB.prepare(sql).bind(...v).all()).results;
    const rows = await q("SELECT o.city, o.pincode, o.method, o.total_paise, s.stage FROM orders o LEFT JOIN shipments s ON s.order_id=o.order_id WHERE o.order_id IS NOT NULL AND o.status<>'cancelled' AND (o.state_code='MH' OR o.pincode LIKE '4%')");
    const norm = (c, pin) => { c = String(c || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim(); const P = String(pin || '');
      if (/navi mumbai|kharghar|panvel|ulwe|nerul|vashi|airoli|belapur|kamothe|seawoods|ghansoli|kopar/.test(c) || /^4(00703|00705|00706|00708|00709|00614|10206|10208|10209|10210|10218|10221)/.test(P)) return 'Navi Mumbai/Panvel';
      if (/thane|kalyan|dombivli|bhiwandi|ulhasnagar|ambernath|badlapur|mira|bhayandar|vasai|virar/.test(c) || /^4(006|012|013|016|014|21)/.test(P)) return 'Thane/MMR outer';
      if (/mumbai|bombay/.test(c) || /^400/.test(P)) return 'Mumbai';
      if (/pune|pimpri|chinchwad/.test(c) || /^41[01]/.test(P)) return 'Pune';
      return c ? c.split(' ')[0] : 'unknown'; };
    const g = new Map();
    for (const r of rows) { const k = norm(r.city, r.pincode); const x = g.get(k) || { city: k, orders: 0, prepaid: 0, aov: 0, del: 0, rto: 0 };
      x.orders++; if (r.method !== 'cod') x.prepaid++; x.aov += Number(r.total_paise || 0) / 100;
      if (r.stage === 'delivered') x.del++; if (['rto', 'returned', 'rto_delivered'].includes(r.stage)) x.rto++; g.set(k, x); }
    const out = [...g.values()].filter((x) => x.orders >= (Number(b.min) || 8)).map((x) => ({ city: x.city, orders: x.orders, prepaid_pct: Math.round(100 * x.prepaid / x.orders), aov: Math.round(x.aov / x.orders), rto_pct: x.del + x.rto ? Math.round(100 * x.rto / (x.del + x.rto)) : null, closed: x.del + x.rto }));
    return { ok: true, total: rows.length, cities: out.sort((a, b2) => b2.orders - a.orders).slice(0, 40) };
  },
  /** Collection order "mostly expensive, a cheap bestseller now and then": designs from Rs 499 up by price (high first,
   *  bestsellers first within a price), and after every `every` of them one cheaper design in bestseller order.
   *  b.handles = collection handles (default: every collection with 5+ products). Sets sort to MANUAL. */
  async scatter_sort(env, b) {
    const { gql } = await import('./shopify.js');
    const every = Math.max(1, Math.min(6, Number(b.every) || 3)), cut = Number(b.cut) || 499;
    let handles = Array.isArray(b.handles) ? b.handles : null;
    if (!handles) { const d = await gql(env, `{ collections(first:100){ nodes{ handle productsCount{ count } } } }`); handles = d.collections.nodes.filter((c) => c.productsCount.count >= 5).map((c) => c.handle); }
    const out = [];
    for (const h of handles) {
      let id = null, list = [], after = null;
      do {
        const d = await gql(env, `query($h:String!,$a:String){ collectionByHandle(handle:$h){ id products(first:250, after:$a, sortKey:BEST_SELLING){ pageInfo{ hasNextPage endCursor } nodes{ id status priceRangeV2{ minVariantPrice{ amount } } } } } }`, { h, a: after });
        const c = d.collectionByHandle; if (!c) break; id = c.id;
        list.push(...c.products.nodes.map((n, i) => ({ id: n.id, p: Number(n.priceRangeV2.minVariantPrice.amount), r: list.length + i, on: n.status === 'ACTIVE' })));
        after = c.products.pageInfo.hasNextPage ? c.products.pageInfo.endCursor : null;
      } while (after);
      if (!id) { out.push({ h, err: 'not found' }); continue; }
      const on = list.filter((x) => x.on), off = list.filter((x) => !x.on);
      let hi = on.filter((x) => x.p >= cut).sort((a, b2) => b2.p - a.p || a.r - b2.r), lo = on.filter((x) => x.p < cut).sort((a, b2) => a.r - b2.r);
      if (b.mix) {
        /* mix mode: not strictly by price and not by sales. Big designs rotate across price levels (1099, 899, 699, 1099...)
           in a seeded random order inside each level; cheap ones are a seeded shuffle. Same seed = same order. */
        let seed = Number(b.seed) || 17; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
        const shuf = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
        const lv = [...new Set(hi.map((x) => x.p))].sort((a, b2) => b2 - a).map((pr) => shuf(hi.filter((x) => x.p === pr)));
        const h2 = []; while (lv.some((l) => l.length)) for (const l of lv) if (l.length) h2.push(l.shift());
        hi = h2; lo = shuf(lo);
      }
      const ord = []; let i = 0, j = 0;
      while (i < hi.length || j < lo.length) { for (let k = 0; k < every && i < hi.length; k++) ord.push(hi[i++]); if (j < lo.length) ord.push(lo[j++]); if (i >= hi.length) while (j < lo.length) ord.push(lo[j++]); }
      ord.push(...off);
      await gql(env, `mutation($c:CollectionInput!){ collectionUpdate(input:$c){ userErrors{ message } } }`, { c: { id, sortOrder: 'MANUAL' } });
      let err = null;
      for (let s0 = 0; s0 < ord.length; s0 += 250) {
        const r = await gql(env, `mutation($id:ID!,$m:[MoveInput!]!){ collectionReorderProducts(id:$id, moves:$m){ userErrors{ message } } }`, { id, m: ord.slice(s0, s0 + 250).map((x, k) => ({ id: x.id, newPosition: String(s0 + k) })) });
        const ue = r.collectionReorderProducts?.userErrors || []; if (ue.length) err = ue[0].message;
      }
      out.push({ h, n: ord.length, hi: hi.length, lo: lo.length, top: ord.slice(0, 8).map((x) => x.p).join(','), ...(err ? { err } : {}) });
    }
    return { ok: true, out };
  },
  /** Undo bulk_reprice: every product tagged "repriced-nov17" goes back up by Rs 100 (all cuts were -100; no 349 existed),
   *  the compare-at price we added (= old price) is cleared, and the tag removed. 50 products per call; call until left=0. */
  async revert_reprice(env, b) {
    const { gql } = await import('./shopify.js');
    const TAG = 'repriced-nov17';
    const d = await gql(env, `{ products(first:50, query:"tag:${TAG}"){ nodes{ id title tags variants(first:30){ nodes{ id price compareAtPrice } } } } }`);
    const out = [];
    for (const p of d.products.nodes) {
      if (!(p.tags || []).includes(TAG)) continue;
      const vs = p.variants.nodes.map((v) => { const nw = Math.round(Number(v.price)), old = nw + 100, ca = Math.round(Number(v.compareAtPrice || 0));
        return { id: v.id, price: String(old), compareAtPrice: ca === old || ca === 0 ? null : String(ca) }; });
      const r = await gql(env, `mutation($p:ID!,$v:[ProductVariantsBulkInput!]!){ productVariantsBulkUpdate(productId:$p, variants:$v){ userErrors{ message } } }`, { p: p.id, v: vs });
      const ue = r.productVariantsBulkUpdate?.userErrors || [];
      if (ue.length) { out.push({ t: p.title, err: ue[0].message }); continue; }
      await gql(env, `mutation($id:ID!,$t:[String!]!){ tagsRemove(id:$id, tags:$t){ userErrors{ message } } }`, { id: p.id, t: [TAG] });
      out.push({ t: p.title, v: vs.map((x) => x.price).join(',') });
    }
    return { ok: true, done: out.length, errors: out.filter((x) => x.err), sample: out.slice(0, 5) };
  },
  /** Text replace in Shopify pages (body + SEO title/description): b.handles, b.from, b.to */
  async page_replace(env, b) {
    const { gql } = await import('./shopify.js'); const out = [];
    for (const h of b.handles || []) {
      const d = await gql(env, `query($q:String!){ pages(first:1, query:$q){ nodes{ id body t: metafield(namespace:"global", key:"title_tag"){ value } s: metafield(namespace:"global", key:"description_tag"){ value } } } }`, { q: 'handle:' + h });
      const pg = d.pages.nodes[0]; if (!pg) { out.push({ h, err: 'not found' }); continue; }
      const rep = (x) => String(x || '').split(b.from).join(b.to);
      const mf = [['title_tag', pg.t?.value], ['description_tag', pg.s?.value]].filter(([, v]) => v).map(([key, v]) => ({ namespace: 'global', key, type: 'single_line_text_field', value: rep(v) }));
      const r = await gql(env, `mutation($id:ID!,$p:PageUpdateInput!){ pageUpdate(id:$id, page:$p){ userErrors{ message } } }`, { id: pg.id, p: { body: rep(pg.body), metafields: mf } });
      out.push({ h, err: r.pageUpdate?.userErrors?.[0]?.message || null });
    }
    return { ok: true, out };
  },
  /** Raw courier tracking for a few recent parcels (OFD/delivered), to see which scans carry the delivery agent's name/phone. */
  async track_raw(env, b) {
    const { trackRaw } = await import('./shiprocket.js').catch(() => ({}));
    const sp = await import('./shipprime.js');
    let rows = b.awb ? [{ awb: b.awb, courier: b.courier || '', provider: 'shipprime' }] : (await env.DB.prepare("SELECT awb, courier, provider FROM shipments WHERE provider='shipprime' AND awb<>'' AND stage IN ('ofd','delivered','ndr') AND tracked_at > ? ORDER BY tracked_at DESC LIMIT 40").bind(Math.floor(Date.now() / 1000) - 3 * 86400).all()).results;
    const seen = new Set(), out = [];
    for (const r of rows) {
      const c = String(r.courier || '').toLowerCase().replace(/\s+/g, ' ');
      if (!b.awb && (seen.has(c) || seen.size >= 4)) continue; seen.add(c);
      try { const j = await sp.spTrackRaw(env, r.awb, r.courier); const txt = JSON.stringify(j); out.push({ awb: r.awb, courier: r.courier, phones: [...new Set(txt.match(/(?<!\d)[6-9]\d{9}(?!\d)/g) || [])].slice(0, 5), raw: txt.slice(0, Number(b.chars) || 2500) }); }
      catch (e) { out.push({ awb: r.awb, courier: r.courier, err: String(e.message || e).slice(0, 200) }); }
    }
    return { ok: true, out };
  },
  /** One-off price cut (17 Nov 2026): 349 -> 299, 499 -> 399, every other price above 349 -> minus 100. The old price
   *  becomes the compare-at price (unless a higher one is set). Done products get the tag "repriced-nov17" and are
   *  skipped, so running it again never cuts twice. Pages of 50 products; pass `after` from the last reply; dry = preview. */
  async bulk_reprice(env, b) {
    const { gql } = await import('./shopify.js');
    const TAG = 'repriced-nov17';
    const map = (p) => (p === 349 ? 299 : p === 499 ? 399 : p > 349 ? p - 100 : p);
    const d = await gql(env, `query($a:String){ products(first:50, after:$a, query:"status:active"){ pageInfo{ hasNextPage endCursor } nodes{ id title tags variants(first:30){ nodes{ id price compareAtPrice } } } } }`, { a: b.after || null });
    const out = [];
    for (const p of d.products.nodes) {
      if ((p.tags || []).includes(TAG)) continue;
      const vs = p.variants.nodes.map((v) => {
        const old = Math.round(Number(v.price)), nw = map(old);
        if (nw === old) return null;
        const ca = Math.round(Number(v.compareAtPrice || 0));
        return { id: v.id, price: String(nw), compareAtPrice: String(ca > old ? ca : old), old };
      }).filter(Boolean);
      if (!vs.length) continue;
      const row = { t: p.title, v: [...new Set(vs.map((x) => x.old + '→' + x.price))].join(', ') };
      if (!b.dry) {
        const r = await gql(env, `mutation($p:ID!,$v:[ProductVariantsBulkInput!]!){ productVariantsBulkUpdate(productId:$p, variants:$v){ userErrors{ message } } }`, { p: p.id, v: vs.map(({ old, ...x }) => x) });
        const ue = r.productVariantsBulkUpdate?.userErrors || [];
        if (ue.length) row.err = ue[0].message;
        else await gql(env, `mutation($id:ID!,$t:[String!]!){ tagsAdd(id:$id, tags:$t){ userErrors{ message } } }`, { id: p.id, t: [TAG] }).catch(() => {});
      }
      out.push(row);
    }
    return { ok: true, dry: !!b.dry, next: d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null, changed: out };
  },
  /** Close a paid attempt that has no Shopify order (e.g. paid by UPI, then ordered again as COD and that order was settled). No refund. */
  async close_attempt(env, b) {
    const r = await env.DB.prepare("UPDATE orders SET status='cancelled', partial_reason=COALESCE(partial_reason,'') || ? WHERE txnid=? AND order_name IS NULL AND status IN ('paid_needs_attention','pending_payment','failed')")
      .bind(' | closed from dashboard' + (b.note ? ': ' + String(b.note).slice(0, 200) : ''), String(b.txnid || '')).run();
    if (!(r.meta?.changes ?? r.changes ?? 1)) throw new Error('No open paid attempt with that transaction id');
    return { ok: true };
  },
  async mark_prepaid(env, b) {
    const { manualPrepaid } = await import('./wa-convert.js');
    const { withSettings } = await import('./settings.js');
    const e2 = await withSettings(await withSettingsFresh(env));
    const amt = b.amount === undefined || b.amount === null || String(b.amount).trim() === '' ? null : Math.round(Number(b.amount) * 100);
    return manualPrepaid(e2, String(b.id), { amountPaise: amt, ref: b.ref, notify: !!b.notify });
  },
  /** Automatic NDR rules: settings, what they would do right now, and the last automatic actions. */
  async ndr_rules(env) {
    const { ndrCfg, CATEGORIES } = await import('./ndr-rules.js');
    const f = await withSettingsFresh(env);
    const log = (await env.DB.prepare('SELECT * FROM ndr_auto WHERE first_seen>? ORDER BY first_seen DESC LIMIT 60').bind(now() - 14 * 86400).all()).results;
    const stats = { total: log.length, reattempt: 0, return: 0, manual: 0, customer: 0 };
    log.forEach((r) => { if (r.action && stats[r.action] !== undefined) stats[r.action]++; });
    const sel = log.length ? (await env.DB.prepare(`SELECT awb, ndr_by, stage, delivered_at FROM shipments WHERE awb IN (${log.map(() => '?').join(',')})`).bind(...log.map((r) => r.awb)).all()).results : [];
    const by = Object.fromEntries(sel.map((r) => [r.awb, r]));
    log.forEach((r) => { const x = by[r.awb]; r.outcome = x?.delivered_at || x?.stage === 'delivered' ? 'delivered' : x?.stage === 'rto' ? 'rto' : x?.stage || ''; if (!r.action && x?.ndr_by === 'customer') stats.customer++; });
    stats.delivered = log.filter((r) => r.outcome === 'delivered').length;
    stats.rto = log.filter((r) => r.outcome === 'rto').length;
    let refusedTpl = { status: 'UNKNOWN' };
    try { const { withSettings } = await import('./settings.js'); const { metaTemplate } = await import('./whatsapp.js'); const t = await metaTemplate(await withSettings(f), 'ndr_refused_check'); refusedTpl = t ? { status: t.status } : { status: 'MISSING' }; } catch (e) { refusedTpl = { status: 'UNKNOWN', error: String(e.message || e).slice(0, 120) }; }
    /* autopilot: its templates, and what it did over the same 14 days */
    const { PILOT_TEMPLATE_NAMES } = await import('./ndr-pilot.js');
    const pilotTpls = [];
    try { const { withSettings } = await import('./settings.js'); const { metaTemplate } = await import('./whatsapp.js'); const e2 = await withSettings(f); for (const n of PILOT_TEMPLATE_NAMES) { const t = await metaTemplate(e2, n).catch(() => undefined); pilotTpls.push({ name: n, status: t === undefined ? 'UNKNOWN' : t ? t.status : 'MISSING', category: t?.category || '' }); } } catch { /* shown as unknown */ }
    const since = now() - 14 * 86400;
    const pc = async (sql, ...a) => num((await env.DB.prepare(sql).bind(...a).first().catch(() => null))?.n);
    stats.pilot = {
      nudged: await pc("SELECT COUNT(*) AS n FROM ndr_auto WHERE nudged_at>? AND COALESCE(pilot_note,'') NOT LIKE 'no nudge%' AND COALESCE(pilot_note,'') NOT LIKE 'nudge failed%'", since),
      told: await pc("SELECT COUNT(*) AS n FROM ndr_auto WHERE told_at>? AND COALESCE(pilot_note,'') NOT LIKE 'announcement failed%'", since),
      replies: await pc("SELECT COUNT(*) AS n FROM messages WHERE ts>? AND direction='out' AND template LIKE 'ndr-%' AND trigger='ai'", since),
      booked: await pc("SELECT COUNT(*) AS n FROM messages WHERE ts>? AND direction='in' AND trigger LIKE 'ndr-pilot-%' AND template='REATTEMPT'", since),
      saves: await pc("SELECT COUNT(*) AS n FROM shipments WHERE ndr_save_at>?", since),
      saved: await pc("SELECT COUNT(*) AS n FROM shipments WHERE ndr_save_at>? AND (stage='delivered' OR delivered_at IS NOT NULL)", since),
      committed: await pc("SELECT COUNT(*) AS n FROM shipments WHERE ndr_commit_at>?", since),
      fake: await pc("SELECT COUNT(*) AS n FROM shipments WHERE ndr_fake>0 AND ndr_commit_at>?", since),
    };
    return { ok: true, pilot_tpls: pilotTpls, ai_on: !!(f.SETTINGS?.ai?.enabled && (f.SETTINGS?.ai?.key || env.GROQ_API_KEY || env.CEREBRAS_API_KEY || env.OPENROUTER_API_KEY || env.GEMINI_API_KEY || env.ANTHROPIC_API_KEY)), cfg: ndrCfg(f), categories: Object.fromEntries(Object.entries(CATEGORIES).map(([k, v]) => [k, v.label])), log, stats, ship_failed_on: triggerConfig(f, 'ship_failed').enabled, refused_on: triggerConfig(f, 'ndr_refused').enabled, refused_tpl: refusedTpl };
  },
  /** Submit ndr_refused_check ("Do you still want it?" with Yes / Cancel buttons) to Meta. */
  async ndr_template(env) {
    const { REFUSED_TEMPLATE } = await import('./ndr-ask.js');
    const r = await ACTIONS.wa_create_templates(env, { templates: [REFUSED_TEMPLATE] });
    const { clearMetaCache } = await import('./whatsapp.js'); clearMetaCache();
    return { ok: true, ...r };
  },
  /* ---------------- Reviews (lib/reviews.js) ---------------- */
  async reviews(env, b) {
    const R = await import('./reviews.js');
    const { photoSig } = await import('./review-page.js');
    const r = await R.adminList(env, b || {});
    const base = String(env.WORKER_URL || '').replace(/\/$/, '');
    for (const rv of r.reviews) rv.photos = rv.photos.map((id) => ({ id, thumb: `${base}/api/review/photo?id=${id}&s=t&k=${photoSig(env, id)}`, full: `${base}/api/review/photo?id=${id}&s=f&k=${photoSig(env, id)}` }));
    const { metaTemplate } = await import('./whatsapp.js');
    const { withSettings } = await import('./settings.js');
    const tpl = await metaTemplate(await withSettings(env), R.REVIEW_TEMPLATE).catch(() => undefined);
    r.template = tpl ? tpl.status : (env.WA_WABA_ID || (await withSettings(env)).WA_WABA_ID ? 'MISSING' : 'UNKNOWN');
    return r;
  },
  async seo_alts(env, b) { const R = await import('./seo-fix.js'); return { ok: true, ...(await R.fixAlts(env, { dry: b?.dry !== false, full: !!b?.full })) }; },
  async seo_collections(env, b) { const R = await import('./seo-fix.js'); return { ok: true, ...(await R.applyCollections(env, { dry: b?.dry !== false })) }; },
  async seo_check(env, b) { const R = await import('./seo-fix.js'); return { ok: true, ...(await R.seoCheck(env, { urls: Array.isArray(b?.urls) ? b.urls : [], theme: b?.theme || '', grep: Array.isArray(b?.grep) ? b.grep : [], ikx: !!b?.ikx })) }; },
  async seo_articles(env, b) { const R = await import('./seo-fix.js'); return { ok: true, ...(await R.applyArticles(env, { dry: b?.dry !== false })) }; },
  async seo_products(env) { const R = await import('./seo-fix.js'); return { ok: true, ...(await R.productAudit(env)) }; },
  async seo_descriptions(env, b) { const R = await import('./seo-fix.js'); return { ok: true, ...(await R.fixDescriptions(env, { dry: b?.dry !== false, limit: Math.min(300, Number(b?.limit) || 300), redo: !!b?.redo })) }; },
  async sp_pnl(env) { const R = await import('./sp-pnl.js'); return { ok: true, ...(await R.spPnl(env)) }; },
  /** Read-only: recent ShipPrime bookings with the courier asked vs booked (book_note). */
  async sp_book_notes(env, b) {
    const since = Math.floor(Date.now() / 1000) - Math.min(7, Math.max(1, Number(b?.days) || 1)) * 86400;
    const rows = (await env.DB.prepare(`SELECT s.order_name, s.courier, s.book_note, COALESCE(s.cod_paise,0) > 0 AS cod, s.created_at, s.stage, o.state_code, o.pincode
      FROM shipments s LEFT JOIN orders o ON o.order_id = s.order_id WHERE s.provider='shipprime' AND s.created_at >= ? ORDER BY s.created_at DESC LIMIT 200`).bind(since).all()).results;
    return { ok: true, n: rows.length, rows };
  },
  async review_seo_sync(env, b) { const R = await import('./review-seo.js'); return { ok: true, ...(await R.reviewSeoSync(env, { force: true, dry: !!b?.dry })) }; },
  async review_set(env, b) { const R = await import('./reviews.js'); return R.adminSet(env, b); },
  async review_delete(env, b) { const R = await import('./reviews.js'); return R.adminDelete(env, b); },
  async review_cfg(env, b) { const R = await import('./reviews.js'); return { ok: true, cfg: await R.saveReviewCfg(env, b || {}) }; },
  /** Test: a real review link and the real WhatsApp message to any number (marked test, never on the website). */
  async review_test(env, b) {
    const R = await import('./reviews.js');
    const { withSettings } = await import('./settings.js');
    return R.adminTest(await withSettings(await withSettingsFresh(env)), b || {});
  },
  /** "Ask past customers": everyone delivered before the launch becomes due now (still one per customer, 10 am - 8 pm). */
  async review_backfill(env) {
    const R = await import('./reviews.js');
    const cfg = await R.saveReviewCfg(env, { backfill_at: Math.floor(Date.now() / 1000) });
    return { ok: true, cfg, due: await R.countDue(env, cfg) };
  },
  /** Scan Shopify + tracking now (dashboard "Refresh"), and send what is due if sending is on. */
  async review_scan(env, b) {
    const R = await import('./reviews.js');
    const { withSettings } = await import('./settings.js');
    const e2 = await withSettings(await withSettingsFresh(env));
    const out = { scan: await R.scanShopify(e2, { pages: Math.min(8, Number(b?.pages) || 4) }), track: await R.checkTracking(e2, { max: 30 }) };
    if (b?.send) out.send = await R.sendDue(e2);
    return { ok: true, ...out };
  },
  /** Submit the review request template to WhatsApp Manager (also done by the server on its own). */
  async review_template(env, b) {
    const R = await import('./reviews.js');
    const { withSettings } = await import('./settings.js');
    const { metaTemplate, clearMetaCache } = await import('./whatsapp.js');
    const base = String(env.WORKER_URL || '').replace(/\/$/, '');
    if (!/^https:\/\//.test(base)) throw new Error('WORKER_URL (this app\'s https address) is not set');
    const have = await metaTemplate(await withSettings(await withSettingsFresh(env)), R.REVIEW_TEMPLATE).catch(() => null);
    if (have && have.status !== 'REJECTED' && !b?.force) return { ok: true, created: [{ name: R.REVIEW_TEMPLATE, status: have.status }] };
    const r = await ACTIONS.wa_create_templates(env, { templates: [R.reviewTemplate(base)] });
    clearMetaCache();
    return { ok: true, ...r };
  },
  /** Home tab: what needs doing today (lib/assistant.js). */
  async home(env) { const { homeStats } = await import('./assistant.js'); return { ok: true, ...(await homeStats(env, ACTIONS)) }; },
  /** Dashboard assistant: answers from live numbers, prepares ship / NDR lists that the owner confirms (lib/assistant.js). */
  async assistant(env, b) {
    const { assistant } = await import('./assistant.js');
    const { withSettings } = await import('./settings.js');
    return { ok: true, ...(await assistant(await withSettings(await withSettingsFresh(env)), ACTIONS, b)) };
  },
  /** Real revenue (lib/revenue.js): delivered orders' value, RTO losses; the first call starts the Shopify scan. */
  async revenue(env, b) {
    const R = await import('./revenue.js');
    const f = await withSettingsFresh(env);
    /* read Shopify for up to ~20 s per call; the page calls again while a pass is under way */
    if (b.scan) await R.revenueScan(f, { pages: 40, force: !!b.force, budgetMs: 20000 });
    else { const st = await env.DB.prepare("SELECT v FROM settings WHERE k='rev_scan'").first().catch(() => null); if (!st || JSON.parse(st.v || '{}').cursor) await R.revenueScan(f, { pages: 40, budgetMs: 20000 }); }
    return { ok: true, ...(await R.revenueReport(f, { range: ['all', '7d', '30d', 'month'].includes(b.range) ? b.range : 'all' })) };
  },
  /** Real revenue page: the profit numbers and an AI-written plan (lib/profit-ai.js). */
  async revenue_ai(env) {
    const { profitAdvice } = await import('./profit-ai.js');
    const { withSettings } = await import('./settings.js');
    return { ok: true, ...(await profitAdvice(await withSettings(await withSettingsFresh(env)), ACTIONS)) };
  },
  /** RTO % and profit by shipping (pickup) date, with the owner's change markers (lib/revenue.js shipCohorts). */
  /** Courier report (lib/courier-report.js). scan: read Shopify again first (fills the courier name on old orders). */
  async courier_report(env, b) {
    const R = await import('./revenue.js');
    let scan = null;
    if (b.scan) scan = await R.revenueScan(await withSettingsFresh(env), { pages: 40, force: !!b.force, budgetMs: 20000 });
    const { courierReport } = await import('./courier-report.js');
    const st = JSON.parse((await env.DB.prepare("SELECT v FROM settings WHERE k='rev_scan'").first().catch(() => null))?.v || '{}');
    return { ...(await courierReport(env)), scan, scanning: !!st.cursor };
  },
  /** RTO by where the customer came from (Instagram ad, bio link, direct...) and by state */
  async rto_breakdown(env, b) {
    const { rtoBreakdown } = await import('./revenue.js');
    return { ok: true, ...(await rtoBreakdown(env, { range: String(b.range || 'all') })) };
  },
  async rto_pins(env, b) { const { rtoPins } = await import('./revenue.js'); return { ok: true, ...(await rtoPins(env, { min: b.min })) }; },
  async revenue_cohorts(env, b) {
    const { shipCohorts } = await import('./revenue.js');
    return { ok: true, ...(await shipCohorts(await withSettingsFresh(env), { group: b.group === 'week' ? 'week' : 'day', days: Math.min(400, Math.max(14, Number(b.days) || 120)) })) };
  },
  /** Change markers on the cohort charts: [{ date: 'YYYY-MM-DD', label }] */
  async revenue_marks(env, b) {
    const cur = JSON.parse((await env.DB.prepare("SELECT v FROM settings WHERE k='rev_marks'").first().catch(() => null))?.v || '[]');
    let list = Array.isArray(cur) ? cur : [];
    if (b.add) { const d = String(b.add.date || ''), l = String(b.add.label || '').trim().slice(0, 60); if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !l) throw new Error('Pick a date and write what changed'); list = [...list.filter((m) => !(m.date === d && m.label === l)), { date: d, label: l }]; }
    if (b.remove) list = list.filter((m) => !(m.date === b.remove.date && m.label === b.remove.label));
    list.sort((a, c) => (a.date < c.date ? -1 : 1));
    await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('rev_marks', ?) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v").bind(JSON.stringify(list.slice(-40))).run();
    return { ok: true, marks: list };
  },
  async revenue_cfg(env, b) {
    const s = await getSettings(env, true), v = Number(b.nimbus_freight);
    if (!(v >= 0 && v < 1000)) throw new Error('Enter the average NimbusPost freight per parcel in rupees');
    await putSetting(env, 'profit', { ...(s.profit || {}), nimbus_freight: v });
    return { ok: true };
  },
  async assistant_history(env) { const { history } = await import('./assistant.js'); return { ok: true, messages: await history(env, 40) }; },
  async assistant_note(env, b) { const { remember } = await import('./assistant.js'); await remember(env, 'assistant', '[Done from the dashboard] ' + String(b.content || '').slice(0, 4000)); return { ok: true }; },
  async assistant_clear(env) { const { forget } = await import('./assistant.js'); await forget(env); return { ok: true }; },
  /** How-to-apply video on delivery (lib/apply-guide.js): status, set the video link, submit the template, send a test. */
  async apply_guide(env, b) {
    const A = await import('./apply-guide.js');
    const { withSettings, putSetting, getSettings } = await import('./settings.js');
    const { metaTemplate, clearMetaCache, fireTrigger } = await import('./whatsapp.js');
    const s = await getSettings(env, true);
    if (b.video !== undefined) {
      const v = String(b.video || '').trim();
      if (v && !A.ytId(v)) throw new Error('Paste a YouTube link to the how-to video (youtu.be/… or youtube.com/watch?v=…)');
      await putSetting(env, 'apply', { ...s.apply, video: v });
    }
    const e2 = await withSettings(await withSettingsFresh(env));
    const video = A.applyVideo(e2);
    let tpl = await metaTemplate(e2, A.APPLY_TEMPLATE).catch(() => null);
    let created = null;
    if (b.submit && (!tpl || tpl.status === 'REJECTED' || b.force)) {
      created = (await ACTIONS.wa_create_templates(env, { templates: [A.applyTemplate()] })).created;
      clearMetaCache();
      tpl = await metaTemplate(e2, A.APPLY_TEMPLATE).catch(() => null);
    }
    let test = null;
    if (b.test) {
      const to = cleanPhone(b.to) || cleanPhone(e2.WA_ADMIN_PHONE);
      if (!to) throw new Error('Enter a 10-digit number for the test');
      test = await fireTrigger(e2, 'ship_delivered', { to, vars: { name: 'Test', order: '#TEST', ytid: A.ytId(video) }, orderName: '#TEST', force: true });
    }
    return { ok: true, video, text: A.APPLY_TEXT, template: A.APPLY_TEMPLATE, status: tpl ? tpl.status : (created?.[0]?.status || 'NOT SUBMITTED'), created, test, on: triggerConfig(e2, 'ship_delivered').enabled };
  },
  /** The "confirm or it is cancelled" reminder template (lib/cod-warning.js). */
  async cod_warning_template(env, b) {
    const W = await import('./cod-warning.js');
    const { withSettings } = await import('./settings.js');
    const { metaTemplate, clearMetaCache } = await import('./whatsapp.js');
    const have = await metaTemplate(await withSettings(await withSettingsFresh(env)), W.WARN_TEMPLATE).catch(() => null);
    if (have && have.status !== 'REJECTED' && !b?.force) return { ok: true, created: [{ name: W.WARN_TEMPLATE, status: have.status }] };
    const r = await ACTIONS.wa_create_templates(env, { templates: [W.warningTemplate()] });
    clearMetaCache();
    return { ok: true, ...r };
  },
  /** WhatsApp OTP for COD: submit the authentication template (lib/cod-otp.js) if it is not in WhatsApp Manager yet. */
  async cod_otp_template(env, b) {
    const O = await import('./cod-otp.js');
    const { withSettings } = await import('./settings.js');
    const { metaTemplate, clearMetaCache } = await import('./whatsapp.js');
    const have = await metaTemplate(await withSettings(await withSettingsFresh(env)), O.OTP_TEMPLATE).catch(() => null);
    if (have && have.status !== 'REJECTED' && !b?.force) return { ok: true, created: [{ name: O.OTP_TEMPLATE, status: have.status }] };
    const r = await ACTIONS.wa_create_templates(env, { templates: [O.otpTemplate()] });
    clearMetaCache();
    return { ok: true, ...r };
  },
  /** Give a number store credit by hand (gift / test); told on WhatsApp by the credit sweep once the template is approved. */
  async credit_gift(env, b) {
    const R = await import('./referral.js');
    const phone = String(b.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    if (!/^[6-9]\d{9}$/.test(phone)) throw new Error('phone: 10-digit Indian mobile');
    const paise = Math.round((Number(b.rupees) || 0) * 100); if (!(paise >= 100 && paise <= 100000)) throw new Error('rupees: 1 to 1000');
    const t = Math.floor(Date.now() / 1000), key = 'gift:' + phone + ':' + t;
    await env.DB.prepare('INSERT INTO credits (phone, amount_paise, left_paise, reason, ref_idem, created_at, expires_at) VALUES (?,?,?,?,?,?,?)')
      .bind(phone, paise, paise, String(b.reason || 'Gift from Ink Kulture').slice(0, 120), key, t, t + R.CREDIT_DAYS * 86400).run();
    return { ok: true, phone, rupees: paise / 100, balance: await R.creditBalance(env, phone), expires: R.dateIst(t + R.CREDIT_DAYS * 86400) };
  },
  /** Tell one number about its waiting credit now (owner test / support), outside the 9-21 window. */
  async credit_tell(env, b) {
    const R = await import('./referral.js'); const { fireTrigger } = await import('./whatsapp.js');
    const phone = String(b.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    const t = Math.floor(Date.now() / 1000);
    const c = await env.DB.prepare("SELECT c.id, c.amount_paise, c.expires_at, (SELECT MAX(first_name) FROM orders o WHERE o.phone=c.phone) AS first_name FROM credits c WHERE c.phone=? AND c.told_at IS NULL AND c.left_paise>0 AND c.expires_at>? ORDER BY c.created_at LIMIT 1").bind(phone, t).first();
    if (!c) return { ok: false, error: 'no untold credit on this number' };
    const r = await fireTrigger(await withSettingsFresh(env), 'dlv_credit', { to: phone, vars: { name: String(b.name || c.first_name || '').split(/\s+/)[0] || 'there', amount: String(Math.round(c.amount_paise / 100)), till: R.dateIst(c.expires_at) }, force: true });
    if (r?.ok) await env.DB.prepare('UPDATE credits SET told_at=? WHERE id=?').bind(t, c.id).run();
    return { ok: !!r?.ok, result: r };
  },
  /** Every credit row and use for one number (support / debugging). */
  async credit_history(env, b) {
    const phone = String(b.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    const credits = (await env.DB.prepare('SELECT id, amount_paise, left_paise, reason, ref_idem, created_at, expires_at, told_at FROM credits WHERE phone=? ORDER BY id DESC LIMIT 50').bind(phone).all()).results;
    const uses = (await env.DB.prepare('SELECT idem, amount, took, status, order_id, created_at, used_at FROM credit_uses WHERE phone=? ORDER BY created_at DESC LIMIT 50').bind(phone).all()).results;
    const orders = (await env.DB.prepare('SELECT idem, order_name, method, status, total_paise, created_at FROM orders WHERE phone=? ORDER BY created_at DESC LIMIT 10').bind(phone).all()).results;
    return { ok: true, phone, credits, uses, orders };
  },
  /** Put back the credit held by an online checkout that was never paid (support / testing). */
  async credit_release(env, b) {
    const R = await import('./referral.js');
    const o = await env.DB.prepare("SELECT idem, status FROM orders WHERE idem=?").bind(String(b.idem || '')).first();
    if (!o) throw new Error('order not found'); if (!['pending_payment', 'failed', 'cancelled'].includes(o.status)) throw new Error('order is ' + o.status + '; only unpaid / cancelled holds are released');
    return { ok: await R.releaseCredit(env, o.idem) };
  },
  /** Hours (IST) in which waiting credit notices go out; owner 3 Nov: from 6 am. */
  async credit_window(env, b) {
    const f = await withSettingsFresh(env); const c = { ...(f.SETTINGS?.checkout || {}) };
    if (b.from != null) c.credit_tell_from = Math.max(0, Math.min(23, Number(b.from)));
    if (b.to != null) c.credit_tell_to = Math.max(1, Math.min(24, Number(b.to)));
    await putSetting(env, 'checkout', c); return { ok: true, from: c.credit_tell_from ?? 9, to: c.credit_tell_to ?? 21 };
  },
  async credit_status(env) {
    const t = Math.floor(Date.now() / 1000);
    const q = async (sql) => (await env.DB.prepare(sql).bind(t).first()) || {};
    const [dlv, untold, told] = await Promise.all([
      q("SELECT COUNT(*) AS n, COUNT(DISTINCT phone) AS people, COALESCE(SUM(amount_paise),0)/100 AS rupees FROM credits WHERE ref_idem LIKE 'dlv:%' AND expires_at>?"),
      q("SELECT COUNT(*) AS n FROM credits WHERE told_at IS NULL AND left_paise>0 AND expires_at>? AND (ref_idem LIKE 'dlv:%' OR ref_idem LIKE 'gift:%')"),
      q("SELECT COUNT(*) AS n FROM credits WHERE told_at IS NOT NULL AND expires_at>?"),
    ]);
    let tpl = 'unknown'; try { const { metaTemplate } = await import('./whatsapp.js'); const R = await import('./referral.js'); tpl = (await metaTemplate(await withSettingsFresh(env), R.DLV_TEMPLATE))?.status || 'missing'; } catch (e) { tpl = 'error: ' + e.message; }
    return { ok: true, delivery_credits: dlv, waiting_to_tell: Number(untold.n) || 0, told: Number(told.n) || 0, template: tpl };
  },
  /** Refer and earn: submit the invite + credit-added templates (lib/referral.js) that are not in WhatsApp Manager yet. */
  async referral_templates(env, b) {
    const R = await import('./referral.js');
    const { withSettings } = await import('./settings.js');
    const { metaTemplate, clearMetaCache } = await import('./whatsapp.js');
    const e2 = await withSettings(await withSettingsFresh(env));
    const want = [];
    for (const t of R.referralTemplates()) { const have = await metaTemplate(e2, t.name).catch(() => null); if (!have || have.status === 'REJECTED' || b?.force) want.push(t); }
    if (!want.length) return { ok: true, created: [] };
    const r = await ACTIONS.wa_create_templates(env, { templates: want });
    clearMetaCache();
    return { ok: true, ...r };
  },
  async support_templates(env, b) {
    const S = await import('./site.js');
    const { withSettings } = await import('./settings.js');
    const { metaTemplate, clearMetaCache } = await import('./whatsapp.js');
    const e2 = await withSettings(await withSettingsFresh(env));
    const want = [];
    for (const t of S.supportTemplates()) { const have = await metaTemplate(e2, t.name).catch(() => null); if (!have || have.status === 'REJECTED' || b?.force) want.push(t); }
    if (!want.length) return { ok: true, created: [] };
    const r = await ACTIONS.wa_create_templates(env, { templates: want });
    clearMetaCache();
    return { ok: true, ...r };
  },
  /* ---- Creator program (lib/creators.js) ---- */
  async creator_templates(env, b) {
    const C = await import('./creators.js');
    const { withSettings } = await import('./settings.js');
    const { metaTemplate, clearMetaCache } = await import('./whatsapp.js');
    const e2 = await withSettings(await withSettingsFresh(env));
    const want = [];
    for (const t of C.creatorTemplates(C.APP(env))) { const have = await metaTemplate(e2, t.name).catch(() => null); if (!have || have.status === 'REJECTED' || b?.force) want.push(t); }
    if (!want.length) return { ok: true, created: [] };
    const r = await ACTIONS.wa_create_templates(env, { templates: want });
    clearMetaCache();
    return { ok: true, ...r };
  },
  async creators(env) { const C = await import('./creators.js'); return C.adminList(await withSettingsFresh(env)); },
  async creator_approve(env, b) { const C = await import('./creators.js'); const { withSettings } = await import('./settings.js'); return C.approve(await withSettings(await withSettingsFresh(env)), b.id, { code: b.code || '' }); },
  async creator_reject(env, b) { const C = await import('./creators.js'); return C.reject(env, b.id, b.note || ''); },
  async creator_paid(env, b) { const C = await import('./creators.js'); return C.markPaid(env, b.id, b.amount, b.ref || ''); },
  async creator_payout_reset(env, b) { await env.DB.prepare('UPDATE creators SET payout=NULL, payout_at=NULL WHERE id=?').bind(Number(b.id)).run(); return { ok: true }; },
  async save_creators(env, b) {
    const s = await getSettings(env, true), cur = { ...(s.creators || {}) };
    const rs = (v, lo, hi) => Math.round(Math.max(lo, Math.min(hi, Number(v) || 0)) * 100);
    if (b.on !== undefined) cur.on = !!b.on;
    if (b.follower_off !== undefined) cur.follower_off = rs(b.follower_off, 0, 500);
    if (b.cash !== undefined) cur.cash = rs(b.cash, 0, 1000);
    if (b.credit !== undefined) cur.credit = rs(b.credit, 0, 2000);
    if (b.min_payout !== undefined) cur.min_payout = rs(b.min_payout, 0, 10000);
    await putSetting(env, 'creators', cur);
    return { ok: true };
  },
  /** Refer and earn: numbers for the dashboard (codes, invites, referral orders, credit given / used, top referrers). */
  /* website help chat log + the track page admin key (lib/site.js) */
  async site_chats(env, b) {
    const days = Math.min(90, Math.max(1, Number(b.days) || 14));
    const rows = (await env.DB.prepare('SELECT session, role, text, handoff, page, city, created_at FROM site_chats WHERE created_at>? ORDER BY id DESC LIMIT 2000').bind(Math.floor(Date.now() / 1000) - days * 86400).all()).results;
    const by = {};
    for (const r of rows.reverse()) { const s = by[r.session] = by[r.session] || { session: r.session, city: r.city || '', page: r.page || '', first: Number(r.created_at), last: 0, handoff: false, msgs: [] }; s.msgs.push({ role: r.role, text: r.text, at: Number(r.created_at) }); s.last = Number(r.created_at); if (r.handoff) s.handoff = true; if (!s.city && r.city) s.city = r.city; }
    const key = await env.DB.prepare("SELECT 1 AS x FROM settings WHERE k='site_admin_key'").first().catch(() => null);
    const blast = await env.DB.prepare("SELECT v FROM settings WHERE k='track_blast'").first().catch(() => null);
    let tb = null; try { tb = blast ? JSON.parse(blast.v) : null; } catch { tb = null; }
    return { ok: true, chats: Object.values(by).sort((a, c) => c.last - a.last).slice(0, 300), questions: rows.filter((r) => r.role === 'user').length, has_key: !!key, blast: tb ? { sent: tb.sent, skipped: tb.skipped, done: (tb.done || []).length, finished: !!tb.finished } : null };
  },
  async site_admin_key(env, b) {
    const k = String(b.key || '').trim();
    if (k.length < 8 || /\./.test(k)) throw new Error('Use at least 8 characters, no dot');
    const { hmacSha256hex } = await import('./util.js');
    await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('site_admin_key', ?) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v").bind(await hmacSha256hex(env.ADMIN_SECRET || env.CRON_SECRET || 'ik', 'sitekey:' + k)).run();
    return { ok: true };
  },
  /* product order on the main collections (lib/merch.js) */
  async merch(env, b) { const M = await import('./merch.js'); const r = await M.merchandise(env, { apply: !!b.apply }); if (b.apply) await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('merch_auto', '1') ON CONFLICT (k) DO UPDATE SET v='1'").run(); return r; },
  /* barter collab orders from /collab (lib/barter.js) */
  async barter(env) { const B = await import('./barter.js'); return B.barterList(await withSettingsFresh(env)); },
  /** Submit the order-update templates with a delivery estimate (lib/notify-templates.js). */
  async notify_templates_submit(env, b = {}) {
    const N = await import('./notify-templates.js');
    const { templateDetails } = await import('./wa-migrate.js');
    const have = new Map((await templateDetails(env, env.WA_WABA_ID, N.ALL.map((t) => t.name)).catch(() => [])).map((t) => [t.name, t.status]));
    const todo = N.ALL.filter((t) => !have.has(t.name) || (b.force && have.get(t.name) === 'REJECTED'));
    /* wa_create_templates takes 4 at a time */
    const created = [];
    for (let i = 0; i < todo.length; i += 4) created.push(...(await ACTIONS.wa_create_templates(env, { templates: todo.slice(i, i + 4) })).created);
    const { clearMetaCache } = await import('./whatsapp.js'); clearMetaCache();
    return { ok: true, created, status: Object.fromEntries(N.ALL.map((t) => [t.name, created.find((c) => c.name === t.name)?.status || have.get(t.name) || 'NOT SUBMITTED'])) };
  },
  /** Booked parcels: courier, pickup day, expected delivery, ShipPrime tracking link and the how-to-apply steps.
      items: [{ id, edd }]; pickup: 'Mon, 2 Nov'. Once per order, 9 am - 8 pm IST only. */
  async notify_booked(env, b) {
    const h = new Date(Date.now() + 19800000).getUTCHours();
    if (h < 9 || h >= 20) throw new Error('Customer messages go out 9 am - 8 pm only');
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 60);
    const pickup = String(b.pickup || '').slice(0, 40);
    if (!items.length || !pickup) throw new Error('Give items and the pickup day');
    const { withSettings } = await import('./settings.js');
    const { fireTrigger } = await import('./whatsapp.js');
    const { spTrackUrl } = await import('./shipprime.js');
    const A = await import('./apply-guide.js');
    const e2 = await withSettings(await withSettingsFresh(env));
    const ytid = A.ytId(A.applyVideo(e2));
    const out = [];
    for (const it of items) {
      const id = String(it.id || '');
      const o = await env.DB.prepare('SELECT order_name, phone, first_name, status FROM orders WHERE order_id=?').bind(id).first();
      const sh = await env.DB.prepare("SELECT awb, courier, provider FROM shipments WHERE order_id=? AND COALESCE(status,'')<>'cancelled'").bind(id).first();
      if (!o || !sh?.awb) { out.push({ id, name: o?.order_name, ok: false, note: !o ? 'order not found' : 'not booked' }); continue; }
      if (o.status === 'cancelled') { out.push({ id, name: o.order_name, ok: false, note: 'cancelled' }); continue; }
      const dup = await env.DB.prepare("SELECT 1 FROM messages WHERE trigger='ship_booked' AND order_name=? AND status NOT IN ('failed','skipped') LIMIT 1").bind(o.order_name).first();
      if (dup && !b.again) { out.push({ id, name: o.order_name, ok: false, note: 'already sent' }); continue; }
      const courier = String(sh.courier || '').replace(/\s+(Premium|Surface|Air)$/i, '') || 'our courier';
      const r = await fireTrigger(e2, 'ship_booked', { to: o.phone, vars: { name: o.first_name || 'there', order: o.order_name, courier, pickup, edd: String(it.edd || '4-7 days after pickup').slice(0, 60), track: await (await import('./self-cancel.js')).trackLink(env, id), ytid }, orderName: o.order_name, force: true });
      out.push({ id, name: o.order_name, ok: !!r.ok, note: r.ok ? 'sent' : r.error || r.skipped || '' });
      if (r.deferred) break;
    }
    return { ok: true, results: out };
  },
  /** Address is a link: stop the pickup, ask the customer for the written address; it is booked again when they save it. */
  async addr_fix(env, b) {
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String).filter(Boolean))].slice(0, 20);
    if (!ids.length) throw new Error('Select an order');
    const { startFix } = await import('./addr-fix.js');
    const fresh = await withSettingsFresh(env);
    const results = [];
    for (const id of ids) results.push(await startFix(fresh, id).catch((e) => ({ id, ok: false, note: String(e.message || e) })));
    return { ok: true, results };
  },
  async wa_template_details(env, b) { const { templateDetails } = await import('./wa-migrate.js'); return { ok: true, rows: (await templateDetails(env, env.WA_WABA_ID, b.names || [])).map((t) => ({ name: t.name, status: t.status, category: t.category, components: t.components })) }; },
  /** WhatsApp down mode: no COD OTP, COD orders count as confirmed at checkout (lib/cod-otp.js waDown). b.on true/false */
  async wa_down(env, b) {
    const { putSetting } = await import('./settings.js');
    const cur = JSON.parse((await env.DB.prepare("SELECT v FROM settings WHERE k='cod_otp'").first().catch(() => null))?.v || 'null') || {};
    cur.wa_down = !!b.on;
    await putSetting(env, 'cod_otp', cur);
    return { ok: true, cod_otp: cur };
  },
  /* Meta ad account money left + low-balance WhatsApp alert, lib/ads-balance.js */
  async ads_balance(env, b = {}) { const B = await import('./ads-balance.js'); return { ok: true, ...(await B.check(env, { below: b.below })) }; },
  /* Delhivery tracking-link WhatsApp, lib/dlv-links.js */
  async dlv_links(env) { const D = await import('./dlv-links.js'); return D.overview(env); },
  async dlv_links_setup(env, b = {}) { const D = await import('./dlv-links.js'); return D.setup(env, { at: Number(b.at) }); },
  async dlv_links_tick(env) { const D = await import('./dlv-links.js'); return { ok: true, ...(await D.dlvTick(env)) }; },
  /* ₹50 credit (CREDIT50) for abandoned checkouts, lib/credit-blast.js */
  async credit50(env) { const C = await import('./credit-blast.js'); return C.overview(env); },
  async credit50_setup(env, b = {}) { const C = await import('./credit-blast.js'); return C.setup(env, { validDays: Math.min(30, Math.max(1, Number(b.valid_days) || 7)), days: Math.min(90, Math.max(1, Number(b.days) || 30)) }); },
  async credit50_start(env) { const C = await import('./credit-blast.js'); return C.start(env); },
  async credit50_pause(env) { const C = await import('./credit-blast.js'); return C.pause(env); },
  async credit50_tick(env) { const C = await import('./credit-blast.js'); return { ok: true, ...(await C.creditTick(env)) }; },
  async broadcast(env) { const B = await import('./broadcast.js'); return B.overview(env); },
  async broadcast_submit(env, b) { const B = await import('./broadcast.js'); return B.submit(env, b.video || (await B.state(env)).video, Array.isArray(b.only) ? b.only : null); },
  async broadcast_start(env, b = {}) { const B = await import('./broadcast.js'); return B.start(env, { now: !!b.now }); },
  /** one batch right away (the cron sends the rest every 5 min) */
  async broadcast_tick(env) { const B = await import('./broadcast.js'); const { withSettings } = await import('./settings.js'); return { ok: true, ...(await B.broadcastTick(await withSettings(await withSettingsFresh(env)))) }; },
  async broadcast_pause(env) { const B = await import('./broadcast.js'); return B.pause(env); },
  async courier_scorecard(env) { const A = await import('./allocate.js'); return A.scorecard(env); },
  async barter_retry(env, b) { const B = await import('./barter.js'); const r = await B.makeDraft(env, b.id); if (!r.ok) throw new Error(r.error); return r; },
  async barter_decide(env, b) { const B = await import('./barter.js'); return B.barterDecide(env, b.id, b.approve === true); },
  async merch_restore(env, b) { const M = await import('./merch.js'); await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('merch_auto', '0') ON CONFLICT (k) DO UPDATE SET v='0'").run(); return M.restore(env, String(b.handle || 'frontpage')); },
  /* Instagram comment -> DM (lib/ig-dm.js) */
  async ig(env) { const I = await import('./ig-dm.js'); return I.igDashboard(env); },
  async ig_save(env, b) { const I = await import('./ig-dm.js'); return I.igSave(env, b); },
  async ig_connect(env) { const I = await import('./ig-dm.js'); return { ok: true, url: await I.connectUrl(env) }; },
  async ig_bio_backlog(env, b = {}) { const I = await import('./ig-dm.js'); return { ok: true, ...(await I.bioBacklog(env, { days: Number(b.days) || 3, max: Number(b.max) || 80, dry: !!b.dry })) }; },
  /* IG comments tab (lib/ig-comments.js): real comments from all reels, reply, followers with 10k+ */
  async ig_comments(env, b = {}) { const C = await import('./ig-comments.js'); return C.commentsFeed(env, { reels: Number(b.reels) || 25, all: !!b.all }); },
  async ig_reply(env, b = {}) { const C = await import('./ig-comments.js'); return C.replyComment(env, b.id, b.message); },
  async ig_big(env, b = {}) { const C = await import('./ig-comments.js'); return C.bigFollowers(env, { check: !!b.check }); },
  async ig_disconnect(env) { const I = await import('./ig-dm.js'); await I.saveIg(env, { token: '', user_id: '', username: '', on: false }); return I.igDashboard(env); },
  async referrals(env) { const R = await import('./referral.js'); return R.referralStats(env); },
  /** Refer and earn: a customer's code (made if missing) and credit, by phone. */
  async referral_lookup(env, b) {
    const R = await import('./referral.js');
    const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
    const o = await env.DB.prepare('SELECT first_name FROM orders WHERE phone=? ORDER BY created_at DESC LIMIT 1').bind(phone).first();
    const rc = await R.codeFor(env, phone, o?.first_name || b.name || '');
    if (!rc) throw new Error('Enter a 10-digit mobile number');
    return { ok: true, code: rc.code, link: R.refLink(rc.code), credit: (await R.creditBalance(env, phone)) / 100, invited_at: rc.invited_at || null };
  },
  /** Submit the NDR autopilot templates (nudge, booked again, final attempt) that are not in WhatsApp Manager yet. */
  async ndr_pilot_templates(env, b) {
    const { pilotTemplates, PILOT_TEMPLATE_NAMES } = await import('./ndr-pilot.js');
    const { withSettings } = await import('./settings.js');
    const { metaTemplate, clearMetaCache } = await import('./whatsapp.js');
    const e2 = await withSettings(await withSettingsFresh(env));
    const want = [];
    for (const t of pilotTemplates()) { const have = await metaTemplate(e2, t.name).catch(() => null); if (!have || have.status === 'REJECTED' || b?.force) want.push(t); }
    if (!want.length) return { ok: true, created: PILOT_TEMPLATE_NAMES.map((n) => ({ name: n, status: 'EXISTS' })) };
    const r = await ACTIONS.wa_create_templates(env, { templates: want });
    clearMetaCache();
    return { ok: true, ...r };
  },
  async save_ndr(env, b) {
    const { ndrCfg } = await import('./ndr-rules.js');
    const c = ndrCfg({ SETTINGS: { ndr: b } });
    await putSetting(env, 'ndr', c);
    return { ok: true, cfg: c };
  },
  /** Run the NDR rules now (dry = only show what would happen). */
  /**
   * Nightly NDR work list (the 11 pm run): what needs a hand in the courier panels after the automatic Shiprocket
   * re-attempts. Read-only.
   *   sr_escalate  Shiprocket NDRs where Shiprocket refused the re-attempt because "the courier didn't attempt
   *                delivery" (a fake attempt): these can only be escalated in the Shiprocket panel
   *   sr_failed    other Shiprocket re-attempt errors
   *   sp           ShipPrime parcels in NDR (ShipPrime has no NDR API: re-attempt in its Manage NDR page), with the
   *                customer's own answer when they gave one (cancel = leave it)
   */
  async ndr_night(env) {
    const f = await withSettingsFresh(env);
    const list = await ndrList(f).catch(() => []);
    const awbs = list.map((x) => x.awb);
    const errs = awbs.length ? Object.fromEntries((await env.DB.prepare(`SELECT awb, error, action FROM ndr_auto WHERE awb IN (${awbs.map(() => '?').join(',')}) ORDER BY first_seen`).bind(...awbs).all()).results.map((r) => [r.awb, r])) : {};
    const names = awbs.length ? Object.fromEntries((await env.DB.prepare(`SELECT awb, order_name, courier FROM shipments WHERE awb IN (${awbs.map(() => '?').join(',')})`).bind(...awbs).all()).results.map((r) => [r.awb, r])) : {};
    const sr_escalate = [], sr_failed = [];
    for (const x of list) {
      const e = errs[x.awb]?.error || '';
      const row = { order: names[x.awb]?.order_name || x.order, awb: x.awb, courier: names[x.awb]?.courier || '', attempts: x.attempts, reason: x.reason, raised: x.date };
      if (/did(?:n'?t| not) attempt/i.test(e)) sr_escalate.push(row); else if (e && !errs[x.awb]?.action) sr_failed.push({ ...row, error: e.slice(0, 160) });
    }
    const sp = (await env.DB.prepare(`SELECT s.order_name, s.awb, s.courier, s.attempts, s.sr_status, s.ndr_choice, s.ndr_by, s.ndr_choice_at, s.tracked_at
        FROM shipments s JOIN orders o ON o.order_id=s.order_id
        WHERE s.provider='shipprime' AND s.stage='ndr' AND COALESCE(s.status,'')<>'cancelled' AND COALESCE(s.rto,false)=false AND COALESCE(o.status,'')<>'cancelled'
        ORDER BY s.tracked_at DESC LIMIT 60`).all()).results.map((r) => ({
      order: r.order_name, awb: r.awb, courier: r.courier, attempts: r.attempts, status: String(r.sr_status || '').slice(0, 120),
      customer: r.ndr_by && r.ndr_by !== 'auto' && r.ndr_by !== 'team' ? r.ndr_choice : '',
    }));
    let sp_dash = null;
    try { const S = await import('./sp-ndr.js'); if (S.dashCfg(f).token) { const rows = await S.ndrOrders(f, { days: 30 }); sp_dash = { open: rows.filter(S.isOpenNdr).map((o) => `${o.order} ${o.courier} · ${o.reason} · attempts ${o.attempts}`), run: await S.autoReattempt(f) }; } } catch (e) { sp_dash = { error: e.message }; }
    return { ok: true, at: now(), sr_open: list.length, sr_escalate, sr_failed, sp, sp_dash };
  },
  async track_link(env, b) { const C = await import('./self-cancel.js'); return { ok: true, url: await C.trackLink(env, String(b.id || '')) }; },
  async insights(env, b) { const I = await import('./insights.js'); return I.insights(env, { days: Math.min(180, Math.max(14, Number(b?.days) || 90)) }); },
  async auto_book_preview(env) { const B = await import('./auto-book.js'); const l = await B.readyOrders(await withSettingsFresh(env)); return { ok: true, cfg: B.bookCfg(await withSettingsFresh(env)), ready: l.map((r) => ({ name: r.order_name, method: r.method, state: r.state_code, at: Number(r.created_at) })) }; },
  /**
   * Customer lists for Meta custom audiences (CSV in Meta's column names; Meta hashes on upload).
   *   nonbuyers  started the checkout (leads) or wrote on WhatsApp in the last 90 days and never ordered; minus STOP
   *   buyers     everyone who ordered (not cancelled)    delivered  parcels delivered (best lookalike seed)
   */
  async audience_csv(env, b) {
    const kind = ['nonbuyers', 'buyers', 'delivered'].includes(b.kind) ? b.kind : 'nonbuyers';
    const rows = await audienceRows(env, kind);
    const esc = (v) => /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v);
    const csv = ['phone,fn,ln,ct,st,zip,country', ...rows.map((r) => [r.phone, r.fn, r.ln, r.ct, r.st, r.zip, 'IN'].map(esc).join(','))].join('\n');
    return { ok: true, rows: rows.length, csv };
  },
  /* Delivered COD parcels one by one (AWB, delivery day, cash due), for matching against a courier's payout file */
  async cod_delivered(env, b) { const R = await import('./remittance.js'); const IST2 = 19800; return { ok: true, rows: (await R.deliveredCod(env, { days: Math.min(180, Number(b?.days) || 30) })).filter((r) => !b?.provider || r.provider === b.provider).map((r) => ({ ...r, day: new Date((r.delivered_at + IST2) * 1000).toISOString().slice(0, 16) })) }; },
  async cod_remittance(env, b) { const R = await import('./remittance.js'); return { ok: true, ...(await R.remittance(await withSettingsFresh(env), { days: Math.min(180, Math.max(7, Number(b?.days) || 60)) })) }; },
  /** Shiprocket wallet passbook (read-only), compact rows + totals by charge type. */
  async sr_statement(env, b) {
    const { srGetUrl } = await import('./shiprocket.js'); const f = await withSettingsFresh(env);
    const from = String(b?.from || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10)), to = String(b?.to || new Date().toISOString().slice(0, 10));
    const rows = [];
    for (let page = 1; page <= 10; page++) {
      const r = await srGetUrl(f, `https://apiv2.shiprocket.in/v1/external/account/details/statement?per_page=100&page=${page}&from=${from}&to=${to}`);
      const d = r.body?.data; if (!Array.isArray(d) || !d.length) break;
      rows.push(...d.filter((x) => x.created_at).map((x) => ({ at: x.created_at, awb: x.awb_code, ch: x.charge || x.action, desc: String(x.description || '').slice(0, 60), dr: Number(x.debit_amount) || 0, cr: Number(x.credit_amount) || 0 })));
      if (d.length < 100) break;
    }
    const by = {}; for (const x of rows) { const k = x.ch || x.desc; (by[k] ||= { n: 0, dr: 0, cr: 0 }); by[k].n++; by[k].dr += x.dr; by[k].cr += x.cr; }
    return { ok: true, from, to, n: rows.length, by, rows: b?.rows ? rows.slice(0, Number(b.rows)) : undefined };
  },
  /** Finds Shiprocket's COD remittance endpoint: tries read-only GETs and reports status + top-level keys only. */
  async sr_remit_probe(env, b) {
    const { srGetUrl } = await import('./shiprocket.js'); const f = await withSettingsFresh(env);
    const urls = Array.isArray(b?.urls) && b.urls.length ? b.urls.filter((u) => /^v1\/external\/account\/details\/[\w/?&=.%:,-]+$/.test(String(u))).slice(0, 15) : ['v1/external/account/details/remittance', 'v1/external/remittance', 'v1/external/account/details/remittance_summary', 'v1/external/billing/remittance', 'v1/account/details/remittance', 'v1/account/details/remittance_summary', 'v1/remittance', 'v1/billing/remittance', 'v1/settings/remittance', 'v1/account/details/statement', 'v1/external/account/details/statement'];
    const out = [];
    for (const u of urls) { try { const r = await srGetUrl(f, 'https://apiv2.shiprocket.in/' + u); const d = r.body?.data ?? r.body; out.push({ u, status: r.status, keys: d && typeof d === 'object' ? Object.keys(Array.isArray(d) ? d[0] || {} : d).slice(0, 25) : String(d).slice(0, 80), n: Array.isArray(d) ? d.length : undefined, sample: b?.sample && Array.isArray(d) && d[0] ? Object.fromEntries(Object.entries(d[0]).filter(([k]) => !/name|phone|address|email/i.test(k))) : undefined, msg: String(r.body?.message || (r.body?.error ? JSON.stringify(r.body.error) : '')).slice(0, 200) }); } catch (e) { out.push({ u, error: e.message.slice(0, 100) }); } }
    return { ok: true, out };
  },
  /* ---------- ShipPrime NDR through its dashboard API (lib/sp-ndr.js) ---------- */
  /** ShipPrime spend from our own bookings (charge quoted at booking) + its full wallet ledger (all pages) */
  async sp_spend(env) {
    const rows = (await env.DB.prepare(`SELECT s.status, COALESCE(s.stage,'') AS stage, s.courier, s.charge_paise, s.rto, s.created_at, s.picked_at, o.method
        FROM shipments s LEFT JOIN orders o ON o.order_id = s.order_id WHERE s.provider='shipprime' AND s.awb IS NOT NULL AND s.awb<>''`).all()).results;
    const sum = (f) => { const x = rows.filter(f); return { n: x.length, rs: Math.round(x.reduce((a, r) => a + (Number(r.charge_paise) || 0), 0)) / 100 }; };
    const by = {}; for (const r of rows) { const k = (r.status === 'cancelled' ? 'cancelled' : r.stage || 'pickup_pending'); (by[k] ||= { n: 0, rs: 0 }); by[k].n++; by[k].rs += (Number(r.charge_paise) || 0) / 100; }
    const cour = {}; for (const r of rows.filter((x) => x.status !== 'cancelled')) { const k = r.courier || '?'; (cour[k] ||= { n: 0, rs: 0 }); cour[k].n++; cour[k].rs += (Number(r.charge_paise) || 0) / 100; }
    const ts = rows.map((r) => Number(r.created_at)).filter(Boolean);
    let ledger = [];
    try {
      const { dash, dashCfg } = await import('./sp-ndr.js'); const c = dashCfg(await withSettingsFresh(env));
      for (let off = 0; off < 1000; off += 100) { const t = await dash(await withSettingsFresh(env), 'GET', `/transactions?shop_id=${c.shop}&limit=100&offset=${off}`); const l = t.transactions || []; ledger = ledger.concat(l.map((x) => ({ at: x.created_at, type: x.transaction_type, ref: x.reference_type, amount: Number(x.amount || 0), cod: Number(x.cod_collected || 0), csv: x.payment_data_link || '' }))); if (l.length < 100) break; }
    } catch (e) { ledger = [{ error: e.message }]; }
    return { ok: true, first: ts.length ? Math.min(...ts) : null, last: ts.length ? Math.max(...ts) : null, all: sum(() => true), live: sum((r) => r.status !== 'cancelled'), picked: sum((r) => r.status !== 'cancelled' && r.picked_at), rto: sum((r) => r.rto), by_stage: by, by_courier: cour, ledger };
  },
  /* SEO blog engine (lib/blog.js) */
  async blog_status(env) { const B = await import('./blog.js'); return B.blogStatus(env); },
  async blog_now(env, b) { const B = await import('./blog.js'); return { ok: true, ...(await B.blogTick(await withSettingsFresh(env), { force: true, dry: !!b.dry })) }; },
  async blog_save(env, b) {
    const { blogCfg, BLOG_DEFAULTS } = await import('./blog.js');
    const cur = blogCfg(env), n = { ...cur };
    if (b.on != null) n.on = !!b.on;
    if (b.per_day != null) n.per_day = Math.max(1, Math.min(30, Number(b.per_day) || BLOG_DEFAULTS.per_day));
    if (b.from != null) n.from = Math.max(0, Math.min(23, Number(b.from) || 0));
    if (b.to != null) n.to = Math.max(1, Math.min(24, Number(b.to) || 24));
    await putSetting(env, 'blog', n); return { ok: true, blog: n };
  },
  /* record a post published outside the engine (e.g. via the Shopify connector) so dedupe/history sees it */
  async blog_record(env, b) {
    const { shingles, istDay, nowSec } = await import('./blog.js');
    const have0 = b.handle && await env.DB.prepare('SELECT id FROM blog_posts WHERE handle=?').bind(b.handle).first();
    if (have0) { await env.DB.prepare('UPDATE blog_posts SET topic=?, angle=?, audience=? WHERE id=?').bind(b.topic || '', b.angle || '', b.audience || '', have0.id).run(); return { ok: true, updated: true }; }
    if (b.handle && !b.body_html) {
      /* app token lacks read_content: read the public Atom feed, which carries the full body */
      const r = await fetch('https://www.inkkulture.in/blogs/news.atom', { headers: { 'user-agent': 'ik-checkout' } });
      const xml = await r.text();
      const ent = xml.split('<entry>').slice(1).find((e) => e.includes(`/blogs/news/${b.handle}"`) || e.includes(`/blogs/news/${b.handle}<`));
      if (!ent) return { ok: false, error: 'article not in feed' };
      const un = (t) => t.replace(/^<!\[CDATA\[|\]\]>$/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
      const title = un((ent.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
      const body = un((ent.match(/<content type="html">([\s\S]*?)<\/content>/) || [])[1] || '');
      const id = ((ent.match(/<id>([\s\S]*?)<\/id>/) || [])[1] || '').trim();
      b = { ...b, title, body_html: body, tags: b.tags || [], article_id: id };
    }
    if (!b.title || !b.handle || !b.body_html) return { ok: false, error: 'title, handle, body_html required' };
    const words = String(b.body_html).replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
    await env.DB.prepare('INSERT INTO blog_posts (day, title, handle, topic, angle, audience, words, tags, article_id, shingles, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .bind(istDay(), b.title, b.handle, b.topic || '', b.angle || '', b.audience || '', words, (b.tags || []).join(','), b.article_id || '', JSON.stringify(shingles(b.body_html)), nowSec()).run();
    return { ok: true, words };
  },
  async sp_ndr_status(env) {
    const S = await import('./sp-ndr.js'); const f = await withSettingsFresh(env); const c = S.dashCfg(f);
    if (!c.token) return { ok: true, connected: false };
    const exp = S.tokenExpiry(c.token), last = f.SETTINGS?.sp_ndr_last || null;
    try { const rows = await S.ndrOrders(f, { days: 30 }); return { ok: true, connected: true, auto: c.auto, expires: exp, last_cron: last, open: rows.filter(S.isOpenNdr).length, rows }; }
    catch (e) { return { ok: true, connected: false, auto: c.auto, expires: exp, last_cron: last, error: e.message }; }
  },
  async pin_warm(env, b) { const E = await import('./edd.js'); const { withSettings } = await import('./settings.js');
    if (b?.pins) { const f = await withSettings(await withSettingsFresh(env)); return { ok: true, rows: await Promise.all(String(b.pins).split(',').map(async (p) => ({ pin: p, cod: await E.deliveryEstimate(f, { pin: p.trim(), cod: true }), pp: await E.deliveryEstimate(f, { pin: p.trim() }) }))) }; }
    return { ok: true, ...(await E.pinWarm(await withSettings(await withSettingsFresh(env)), { budgetMs: Math.min(40000, Number(b?.ms) || 20000) })) }; },
  async ndr_lag(env, b) { const L = await import('./ndr-lag.js'); return { ok: true, ...(await L.ndrLag(await withSettingsFresh(env), { days: Math.min(90, Number(b?.days) || 30), max: Math.min(200, Number(b?.max) || 150), awb: String(b?.awb || ''), provider: String(b?.provider || '') })) }; },
  async sp_ndr_rto_list(env) { const S = await import('./sp-ndr.js'); return { ok: true, rows: await S.ndrOrders(await withSettingsFresh(env), { type: 'RTO', days: 60 }) }; },
  /** Delivery Tomorrow: which parcels would get it now (no messages sent). */
  async dt_preview(env) { const { tomorrowSweep } = await import('./wa-oc.js'); return { ok: true, ...(await tomorrowSweep(await withSettingsFresh(env), { dry: true })) }; },
  /** A test of the order check or Delivery Tomorrow for one order, sent to `to` (the owner's own number). */
  async oc_test(env, b) {
    const to = String(b.to || '').replace(/\D/g, '').slice(-10);
    if (!/^\d{10}$/.test(to)) throw new Error('to: a 10-digit number');
    const o = await env.DB.prepare('SELECT * FROM orders WHERE order_id=? OR order_name=?').bind(String(b.order || ''), String(b.order || '')).first();
    if (!o) throw new Error('order not found');
    const { fireTrigger } = await import('./whatsapp.js');
    const pay = String(Math.max(0, Math.round((Number(o.total_paise) - (Number(o.advance_paise) || 0)) / 100)));
    const f = await withSettingsFresh(env);
    const key = ['delivery_tomorrow', 'order_confirm_pay'].includes(b.which) ? b.which : 'order_confirm';
    const vars = key === 'delivery_tomorrow' ? { name: o.first_name || 'there', amount: pay } : { name: o.first_name || 'there', order: o.order_name, total: pay, address: [o.city, o.pincode].filter(Boolean).join(', ') + ' (test)' };
    await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('oc_test_owner', ?) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v").bind(JSON.stringify({ phone: to, order: String(o.order_id), at: now() })).run();
    return { ok: true, key, vars, result: await fireTrigger(f, key, { to, vars, orderId: String(o.order_id), orderName: o.order_name + ' (test)', force: true }) };
  },
  async sp_ndr_run(env, b) { const S = await import('./sp-ndr.js'); return { ok: true, ...(await S.autoReattempt(await withSettingsFresh(env), { force: true, dry: !!b.dry })) }; },
  /** One ShipPrime NDR by AWB: action 'reattempt' | 'rto' | 'contact' (phone / address for the next attempt). */
  async sp_ndr_do(env, b) {
    const S = await import('./sp-ndr.js'); const f = await withSettingsFresh(env);
    const o = b.sp_id ? { sp_id: String(b.sp_id) } : await S.byAwb(f, String(b.awb || ''));
    if (!o) throw new Error('This AWB is not in ShipPrime Manage NDR (last 30 days)');
    const act = String(b.action || 'reattempt');
    let r;
    if (act === 'reattempt') r = await S.reattempt(f, o.sp_id);
    else if (act === 'rto') r = await S.markRto(f, o.sp_id);
    else if (act === 'contact') r = await S.updateContact(f, o.sp_id, b.contact || {});
    else throw new Error('action: reattempt | rto | contact');
    if (b.awb && act !== 'contact') await env.DB.prepare('UPDATE shipments SET ndr_choice=?, ndr_choice_at=?, ndr_by=?, updated_at=? WHERE awb=?').bind(act === 'rto' ? 'return' : 'reattempt', now(), 'team', now(), String(b.awb)).run().catch(() => {});
    return { ok: true, sp_id: o.sp_id, response: r?.message || 'Done' };
  },
  async sp_ndr_history(env, b) { const S = await import('./sp-ndr.js'); return { ok: true, data: await S.history(await withSettingsFresh(env), String(b.sp_id || '')) }; },
  /* ---------- packing alerts to the team (lib/pack-alert.js) ---------- */
  async pack_alert_status(env) {
    const P = await import('./pack-alert.js'); const f = await withSettingsFresh(env); const c = P.packCfg(f);
    const rows = await P.toPack(f);
    return { ok: true, cfg: c, pickup: P.pickupText(c), slots: P.SLOTS, to_pack: rows.length, orders: P.orderList(rows, 60) };
  },
  async pack_alert_save(env, b) {
    const s = await getSettings(env, true); const sh = { ...s.shipping };
    const P = await import('./pack-alert.js');
    const cur = { ...P.PACK_DEFAULTS, ...(sh.pack_alert || {}) };
    if (b.on !== undefined) cur.on = !!b.on;
    if (b.to !== undefined) cur.to = String(Array.isArray(b.to) ? b.to.join(',') : b.to).split(/[,;\n]+/).map((x) => x.replace(/\D/g, '').slice(-10)).filter((x) => /^[6-9]\d{9}$/.test(x)).slice(0, 5);
    if (b.packed_to !== undefined) cur.packed_to = String(Array.isArray(b.packed_to) ? b.packed_to.join(',') : b.packed_to).split(/[,;\n]+/).map((x) => x.replace(/\D/g, '').slice(-10)).filter((x) => /^[6-9]\d{9}$/.test(x)).slice(0, 5);
    if (b.pickup !== undefined) { if (!/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(String(b.pickup))) throw new Error('pickup like 12:30-18:00'); cur.pickup = String(b.pickup); }
    sh.pack_alert = cur; await putSetting(env, 'shipping', sh);
    return { ok: true, cfg: P.packCfg({ SETTINGS: { shipping: sh } }) };
  },
  /** Send the "to pack" reminder now (9 am - 8 pm), whatever the time slot. */
  async pack_alert_now(env) {
    const h = new Date(Date.now() + 19800000).getUTCHours();
    if (h < 9 || h >= 20) throw new Error('Team alerts go out 9 am - 8 pm only');
    const P = await import('./pack-alert.js'); return { ok: true, ...(await P.packAlerts(await withSettingsFresh(env), { force: true })) };
  },
  /* ---------- Meta Marketing API (lib/meta-ads.js) ---------- */
  /* ---- ads studio (lib/ads-studio.js, dashboard → More → Meta ads) ---- */
  async ads_tree(env, b) { const A = await import('./ads-studio.js'); return { ok: true, ...(await A.tree(await withSettingsFresh(env), { preset: String(b.preset || 'last_7d') })) }; },
  /** Read-only Meta ad creative metadata: image, copy, headline, no tokens or mutations. */
  async ads_creative_detail(env, b) {
    const A = await import('./meta-ads.js'), fresh = await withSettingsFresh(env);
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter((id) => /^\d{6,25}$/.test(id)).slice(0, 10);
    if (!ids.length) throw new Error('Provide valid ad IDs');
    const ads = await Promise.all(ids.map(async (id) => {
      try {
        const a = await A.graph(fresh, 'GET', id, { fields: 'id,name,creative{id,name,image_url,thumbnail_url,body,title,object_story_spec,asset_feed_spec}' });
        const c = a.creative || {}, story = c.object_story_spec || {}, link = story.link_data || {}, photo = story.photo_data || {}, tpl = story.template_data || {}, feed = c.asset_feed_spec || {};
        let largeThumbnail = '';
        if (/^\d{6,25}$/.test(String(c.id || ''))) {
          try { const h = await A.graph(fresh, 'GET', String(c.id), { fields: 'thumbnail_url', thumbnail_width:720, thumbnail_height:720 }); largeThumbnail = h.thumbnail_url || ''; } catch { /* best-effort only */ }
        }
        return { id: a.id, name: a.name, creative_id: c.id || '', large_thumbnail: largeThumbnail,
          image: c.image_url || link.picture || photo.url || tpl.image_url || tpl.picture || tpl.child_attachments?.[0]?.picture || '', thumbnail: c.thumbnail_url || '',
          text: tpl.message || link.message || photo.caption || c.body || feed.bodies?.[0]?.text || '',
          headline: tpl.name || link.name || c.title || feed.titles?.[0]?.text || '',
          link: tpl.link || link.link || '',
          feed_images: (feed.images || []).slice(0, 10).map((x) => ({ url: x.url || '', hash: x.hash || '' })),
          attachment_images: (tpl.child_attachments || []).slice(0, 10).map((x) => ({ picture: x.picture || x.image_url || '', name: x.name || '', description: x.description || '' })),
          template_keys: Object.keys(tpl),
          format: Object.keys(story).filter((k) => k.endsWith('_data')) };
      } catch (e) { return { id, error: String(e.message || e).slice(0, 180) }; }
    }));
    return { ok: true, ads };
  },
  async ads_ad_status(env, b) { const A = await import('./ads-studio.js'); return { ok: true, ...(await A.adStatus(await withSettingsFresh(env), b.id, b.status)) }; },
  async ads_template(env, b) { const A = await import('./ads-studio.js'); const f = await withSettingsFresh(env); const t = await A.bestAd(f, String(b.adset_id || '')); return { ok: true, template: t ? await A.templateOf(f, t.id) : null }; },
  async ads_video_start(env, b) { const A = await import('./ads-studio.js'); return { ok: true, ...(await A.videoStart(await withSettingsFresh(env), b)) }; },
  async ads_video_chunk(env, b) { const A = await import('./ads-studio.js'); return { ok: true, ...(await A.videoChunk(await withSettingsFresh(env), b)) }; },
  async ads_video_finish(env, b) { const A = await import('./ads-studio.js'); return { ok: true, ...(await A.videoFinish(await withSettingsFresh(env), b)) }; },
  async ads_video_info(env, b) { const A = await import('./ads-studio.js'); return { ok: true, ...(await A.videoInfo(await withSettingsFresh(env), b)) }; },
  async ads_review(env, b) { const A = await import('./ads-studio.js'); return { ok: true, ...(await A.adReview(await withSettingsFresh(env), b)) }; },
  async ads_video_ad(env, b) { const A = await import('./ads-studio.js'); return { ok: true, ...(await A.createVideoAd(await withSettingsFresh(env), b)) }; },
  async ads_probe(env) { const A = await import('./meta-ads.js'); return { ok: true, ...(await A.probe(await withSettingsFresh(env))) }; },
  async ads_overview(env, b) { const A = await import('./meta-ads.js'); return { ok: true, ...(await A.overview(await withSettingsFresh(env), { preset: String(b.preset || 'last_7d'), all: !!b.all })) }; },
  async ads_status(env, b) { const A = await import('./meta-ads.js'); return { ok: true, ...(await A.setStatus(await withSettingsFresh(env), b.id, b.status)) }; },
  async ads_budget(env, b) { const A = await import('./meta-ads.js'); return { ok: true, ...(await A.setBudget(await withSettingsFresh(env), b.id, b.daily)) }; },
  async ads_copy_adset(env, b) { const A = await import('./meta-ads.js'); return { ok: true, ...(await A.copyAdset(await withSettingsFresh(env), { adset_id: b.adset_id, name: b.name, daily_rupees: b.daily })) }; },
  async ads_identities(env) { const A = await import('./meta-ads.js'); return { ok: true, rows: await A.identities(await withSettingsFresh(env)) }; },
  async ads_ig_media(env, b) { const A = await import('./meta-ads.js'); return { ok: true, rows: await A.igMedia(await withSettingsFresh(env), { limit: +b.limit || 30 }) }; },
  async ads_ig_ad(env, b) { const A = await import('./meta-ads.js'); return { ok: true, ...(await A.igAd(await withSettingsFresh(env), b)) }; },
  async ads_suggest(env) { const A = await import('./meta-ads.js'); return { ok: true, ...(await A.suggestions(await withSettingsFresh(env))) }; },
  /** Customer list straight to Meta (hashed), no CSV download. kind: nonbuyers | buyers | delivered */
  async ads_audience_sync(env, b) {
    const kind = ['nonbuyers', 'buyers', 'delivered', 'rto'].includes(b.kind) ? b.kind : null;
    if (!kind) throw new Error('kind: nonbuyers | buyers | delivered | rto');
    const A = await import('./meta-ads.js');
    const names = { nonbuyers: 'IK - checkout/chat, no purchase (90d)', buyers: 'IK - all buyers', delivered: 'IK - delivered + prepaid customers', rto: 'IK - RTO + cancelled (exclude)' };
    return { ok: true, ...(await A.uploadAudience(await withSettingsFresh(env), names[kind], await audienceRows(env, kind))) };
  },
  /** 1% India lookalike of a custom audience (by name); returns the existing one when already there. */
  async ads_lookalike(env, b) {
    const A = await import('./meta-ads.js'); const f = await withSettingsFresh(env); const c = A.adsCfg(f);
    const list = await A.all(f, `${c.account}/customaudiences`, { fields: 'id,name,subtype' }, 1000);
    const seed = list.find((a) => a.name === b.seed_name && a.subtype === 'CUSTOM'); if (!seed) throw new Error('seed audience not found: ' + b.seed_name);
    const name = b.name || `${b.seed_name} - LAL 1% IN`;
    const have = list.find((a) => a.name === name && a.subtype === 'LOOKALIKE'); if (have) return { ok: true, id: have.id, name, existed: true };
    const r = await A.graph(f, 'POST', `${c.account}/customaudiences`, { name, subtype: 'LOOKALIKE', origin_audience_id: seed.id, lookalike_spec: { type: 'similarity', country: 'IN', ratio: Number(b.ratio) || 0.01 } });
    return { ok: true, id: r.id, name, created: true };
  },
  /** Delivered custom conversion in Meta (built on the Delivered server event) so ad sets can optimise for it. */
  async ads_delivered_setup(env) {
    const A = await import('./meta-ads.js'); const { metaCfg } = await import('./meta.js'); const f = await withSettingsFresh(env); const c = A.adsCfg(f); const m = metaCfg(f);
    const list = await A.all(f, `${c.account}/customconversions`, { fields: 'id,name,rule' }, 200);
    const have = list.find((x) => x.name === 'Delivered'); if (have) return { ok: true, id: have.id, existed: true };
    const r = await A.graph(f, 'POST', `${c.account}/customconversions`, { name: 'Delivered', event_source_id: m.pixelId, custom_event_type: 'PURCHASE', rule: JSON.stringify({ and: [{ event: { eq: 'Delivered' } }, { or: [{ currency: { i_contains: 'INR' } }] }] }), description: 'Parcel delivered (server event from IK checkout)' });
    return { ok: true, id: r.id, created: true };
  },
  /** PrepaidPurchase custom conversion in Meta (built on the PrepaidPurchase server event, lib/meta.js prepaidSweep)
      so an ad set can optimise for buyers who pay up front. Idempotent. */
  async ads_prepaid_campaign(env, b) {
    const A = await import('./meta-ads.js'); const f = await withSettingsFresh(env);
    const cc = await ACTIONS.ads_prepaid_setup(env);
    return { ok: true, ...(await A.prepaidCampaign(f, { ...b, cc_id: cc.id })) };
  },
  async ads_prepaid_setup(env) {
    const A = await import('./meta-ads.js'); const { metaCfg } = await import('./meta.js'); const f = await withSettingsFresh(env); const c = A.adsCfg(f); const m = metaCfg(f);
    const list = await A.all(f, `${c.account}/customconversions`, { fields: 'id,name,rule' }, 200);
    const have = list.find((x) => x.name === 'PrepaidPurchase'); if (have) return { ok: true, id: have.id, existed: true };
    const r = await A.graph(f, 'POST', `${c.account}/customconversions`, { name: 'PrepaidPurchase', event_source_id: m.pixelId, custom_event_type: 'PURCHASE', rule: JSON.stringify({ and: [{ event: { eq: 'PrepaidPurchase' } }, { or: [{ currency: { i_contains: 'INR' } }] }] }), description: 'Paid online, partial COD advance or COD converted to prepaid (server event from IK checkout)' });
    return { ok: true, id: r.id, created: true };
  },
  async ads_auto(env, b) {
    const A = await import('./ads-auto.js'); const f = await withSettingsFresh(env); const m = f.SETTINGS?.meta || {};
    if (b.run === 'reel') return { ok: true, ...(await A.reelTick(f, { force: true })) };
    if (b.run === 'night') return { ok: true, ...(await A.nightTick(f)) };
    if (b.run === 'losers') return { ok: true, ...(await A.loserTick(f, { force: !!b.force })) };
    if (b.run === 'rebalance') return { ok: true, ...(await A.rebalanceTick(f, { force: !!b.force, dry: !!b.dry })) };
    if (b.run === 'reels_list') return { ok: true, reels: await A.recentReels(f) };
    return { ok: true, cfg: A.autoCfg(f), hour_ist: A.istHour(), night: m.ads_night || null, log: (m.ads_auto || {}).log || [], reels: (m.ads_auto || {}).reels || {} };
  },
  /** Any Marketing API read, or a POST (create / update). No DELETE: removals stay with the owner. */
  /** Scale / test split: new campaign "Scale" (ABO) with a copy of the test ad set holding only the winning ads;
      winners paused in the test ad set; budgets moved. { from_adset, ads:[ids], scale_daily, test_daily, name }. */
  async ads_scale_setup(env, b) {
    const A = await import('./meta-ads.js'); const e = await withSettingsFresh(env); const g = (m, p, x) => A.graph(e, m, p, x || {});
    const acct = (await g('GET', String(b.from_adset), { fields: 'account_id' })).account_id;
    const steps = [];
    await A.setBudget(e, String(b.from_adset), Number(b.test_daily)); /* lower the test ad set first (daily cap guard) */
    steps.push({ test_budget: b.test_daily });
    let campId = b.campaign, adset = b.adset;
    if (!campId) { campId = (await g('POST', `act_${acct}/campaigns`, { name: String(b.name || 'Scale'), objective: 'OUTCOME_SALES', status: 'PAUSED', special_ad_categories: [], buying_type: 'AUCTION', is_adset_budget_sharing_enabled: false })).id; }
    const camp = { id: campId };
    steps.push({ campaign: camp.id });
    if (!adset) {
      const cp = await g('POST', `${b.from_adset}/copies`, { campaign_id: camp.id, deep_copy: false, status_option: 'PAUSED' });
      adset = cp.copied_adset_id || cp.ad_object_ids?.find((o) => o.ad_object_type === 'ad_set')?.copied_id;
      if (!adset) return { ok: false, steps, raw: cp };
    }
    await g('POST', adset, { name: `${b.name || 'Scale'} - Maharashtra` });
    await A.setBudget(e, adset, Number(b.scale_daily));
    steps.push({ adset });
    for (const id of b.ads || []) {
      const c = await g('POST', `${id}/copies`, { adset_id: adset, status_option: 'ACTIVE' });
      const nid = c.copied_ad_id || c.ad_object_ids?.find((o) => o.ad_object_type === 'ad')?.copied_id;
      steps.push({ from: id, ad: nid || c });
    }
    await g('POST', adset, { status: 'ACTIVE' });
    await g('POST', camp.id, { status: 'ACTIVE' });
    for (const id of b.ads || []) await g('POST', id, { status: 'PAUSED' });
    steps.push({ paused_in_test: (b.ads || []).length });
    return { ok: true, steps };
  },
  async ads_api(env, b) {
    const A = await import('./meta-ads.js');
    const m = String(b.method || 'GET').toUpperCase();
    if (!['GET', 'POST'].includes(m)) throw new Error('GET or POST only');
    const data = await A.graph(await withSettingsFresh(env), m, String(b.path || ''), b.params && typeof b.params === 'object' ? b.params : {});
    /* Meta puts the access token into paging URLs; never echo it */
    const scrub = (o) => { if (o && typeof o === 'object') { for (const k of Object.keys(o)) { if (typeof o[k] === 'string' && /access_token=/.test(o[k])) o[k] = o[k].replace(/access_token=[^&]+/g, 'access_token=***'); else scrub(o[k]); } } return o; };
    return { ok: true, data: scrub(data) };
  },
  async ig_reels(env) { const I = await import('./ig-dm.js'); return { ok: true, rows: await I.reelsReport(await withSettingsFresh(env)) }; },
  async cancel_requests(env) { const C = await import('./self-cancel.js'); return { ok: true, rows: await C.listRequests(env) }; },
  async cancel_request_close(env, b) { const C = await import('./self-cancel.js'); return C.closeRequest(env, b.id, b.how === 'cancel' ? 'cancel' : 'dismiss'); },
  async ndr_run(env, b) {
    const { autoNdr } = await import('./ndr-rules.js');
    const { withSettings } = await import('./settings.js');
    const f = await withSettings(await withSettingsFresh(env));
    const result = await autoNdr(f, { dry: !!b.dry });
    /* ShipPrime NDRs go through its own dashboard API: run that too, so "Run now" covers both carriers */
    let sp = null;
    try { const S = await import('./sp-ndr.js'); if (S.dashCfg(f).token) sp = await S.autoReattempt(f, { force: true, dry: !!b.dry }); } catch (e) { sp = { error: String(e.message || e).slice(0, 200) }; }
    return { ok: true, result, sp };
  },
  /** action: 'reattempt' (optionally with a new date/phone) or 'return' (start RTO). */
  async ndr_do(env, b) {
    /* ShipPrime parcels: through its dashboard API (lib/sp-ndr.js) */
    const prov = (await env.DB.prepare('SELECT provider FROM shipments WHERE awb=?').bind(String(b.awb || '')).first().catch(() => null))?.provider;
    if (prov === 'shipprime') {
      const r = await ACTIONS.sp_ndr_do(env, { awb: b.awb, action: b.action_type === 'return' ? 'rto' : 'reattempt' });
      return { ok: true, response: (b.action_type === 'return' ? 'Marked RTO in ShipPrime' : 'Re-opened in ShipPrime') + (r.response && r.response !== 'Done' ? ' · ' + r.response : ''), deferred_date: '' };
    }
    const action = b.action_type === 'return' ? 'return' : 're-attempt';
    const date = String(b.deferred_date || '').trim();
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Date must look like 2026-10-20');
    const r = await ndrAction(await withSettingsFresh(env), { awb: String(b.awb || ''), action, phone: String(b.phone || '').replace(/\D/g, '').slice(-10), deferred_date: date, comments: String(b.comments || '').slice(0, 200) });
    /* remember it, so the NDR card shows "re-attempt requested" instead of asking again (Shiprocket lists it until the next attempt) */
    await env.DB.prepare('UPDATE shipments SET ndr_choice=?, ndr_choice_at=?, ndr_date=?, ndr_by=?, ndr_attempt=?, updated_at=? WHERE awb=?')
      .bind(action === 'return' ? 'return' : 'reattempt', now(), r.deferred_date || date || null, 'team', Number(b.attempts) || null, now(), String(b.awb || '')).run().catch(() => {});
    return { ok: true, response: (r.message || 'Sent') + (r.deferred_date ? ' · delivery on ' + r.deferred_date : ''), deferred_date: r.deferred_date || '' };
  },
  async save_wa(env, b) {
    const s = await getSettings(env, true);
    const w = { ...s.wa };
    for (const k of ['phone_id', 'waba_id', 'admin_phone', 'lang', 'verify_token']) if (b[k] !== undefined) w[k] = String(b[k]).trim().slice(0, 200);
    if (b.transport === 'meta' || b.transport === 'g4w') w.transport = b.transport;
    for (const k of ['token', 'app_secret']) if (b[k] && !String(b[k]).startsWith('••')) w[k] = String(b[k]).trim();
    if (!w.verify_token) w.verify_token = 'ik_' + Math.random().toString(36).slice(2, 12);
    await putSetting(env, 'wa', w);
    return { ok: true };
  },
  /** Switch one WhatsApp message on / off without touching the others' saved settings. */
  async trigger_toggle(env, b) {
    if (!TRIGGERS[b.key]) throw new Error('Unknown message');
    const prev = (await getSettings(env, true)).templates || {};
    await putSetting(env, 'templates', { ...prev, [b.key]: { ...(prev[b.key] || {}), enabled: !!b.on } });
    return { ok: true, key: b.key, on: !!b.on };
  },
  /** Point one trigger at another template name (keeps everything else). */
  async set_trigger_tpl(env, b) {
    const s = await getSettings(env, true), t = { ...(s.templates || {}) };
    if (!TRIGGERS[b.key]) throw new Error('unknown trigger');
    t[b.key] = { ...(t[b.key] || { enabled: true, lang: 'en', vars: TRIGGERS[b.key].vars }), ...(b.name ? { name: String(b.name).trim().slice(0, 100) } : {}) };
    if (Array.isArray(b.variants)) t[b.key].variants = b.variants.map((x) => String(x).trim()).filter(Boolean).slice(0, 20);
    await putSetting(env, 'templates', t);
    return { ok: true, trigger: t[b.key] };
  },
  async save_triggers(env, b) {
    const t = {};
    const prev = (await getSettings(env, true)).templates || {};
    for (const [k, v] of Object.entries(b.triggers || {})) if (TRIGGERS[k]) {
      t[k] = { enabled: !!v.enabled, name: String(v.name || '').trim().slice(0, 100), lang: String(v.lang || 'en').slice(0, 10), vars: (v.vars || []).filter((x) => TRIGGERS[k].vars.includes(x)) };
      /* keep a saved rotation list (templates.<key>.variants) unless the dashboard sends a new one */
      const variants = Array.isArray(v.variants) ? v.variants : prev[k]?.variants;
      if (Array.isArray(variants)) t[k].variants = variants.map((x) => String(x).trim().slice(0, 100)).filter(Boolean).slice(0, 12);
    }
    await putSetting(env, 'templates', t);
    return { ok: true };
  },
  async wa_test(env) {
    if (viaG4w(env)) {
      /* Probe each Go4WhatsUp API separately: plans differ in which ones they allow. */
      g4w.clearTemplateCache();
      const cr = await g4w.credits(env).then((j) => ({ j })).catch((e) => ({ error: e.message }));
      const tl = await g4w.listTemplates(env).then((list) => ({ list })).catch((e) => ({ error: e.message }));
      const bal = cr.j?.message?.credits ?? cr.j?.message?.balance ?? cr.j?.credits ?? cr.j?.balance;
      const manual = env.SETTINGS?.g4w_ids || {};
      const list = tl.list || [];
      const names = new Set([...list.map((x) => String(x.templateName || x.name || '').toLowerCase()), ...Object.keys(manual)]);
      const wanted = new Set();
      for (const k of Object.keys(TRIGGERS)) { const c = triggerConfig(env, k); if (c.enabled) { wanted.add(c.name); (c.variants || []).forEach((n) => wanted.add(n)); } }
      const templates = [
        { name: 'API check: wallet credits (getOrgCredits)', language: cr.error || (bal !== undefined ? 'balance ' + bal : ''), status: cr.error ? 'BLOCKED' : 'WORKS' },
        { name: 'API check: list templates (getApproveTemplates)', language: tl.error || list.length + ' approved', status: tl.error ? 'BLOCKED' : 'WORKS' },
        ...list.map((x) => ({ name: x.templateName || x.name, language: x._id ? 'id ' + x._id : '', status: 'APPROVED' })),
        ...Object.entries(manual).filter(([n]) => !list.some((x) => String(x.templateName || x.name || '').toLowerCase() === n)).map(([n, id]) => ({ name: n, language: 'id ' + id + ' (typed in)', status: 'APPROVED' })),
        ...[...wanted].filter((n) => !names.has(String(n).toLowerCase())).map((n) => ({ name: n, language: 'needed by an active message', status: tl.error ? 'ID NEEDED' : 'NOT APPROVED YET' })),
      ];
      return { ok: true, name: 'Go4WhatsUp', number: '+91 99874 53483', quality: cr.error && tl.error ? 'API blocked by plan' : 'connected', templates };
    }
    if (!env.WA_PHONE_ID || !env.WA_TOKEN) throw new Error('Add Phone number ID and access token first');
    clearMetaCache();
    /* Plain-language checks of everything Meta needs before a message can go out. */
    const checks = [];
    const row = (name, ok, note) => checks.push({ name, language: note || '', status: ok ? 'WORKS' : 'BLOCKED' });
    let appId = '';
    try {
      const d = (await waGet(env, `debug_token?input_token=${encodeURIComponent(env.WA_TOKEN)}`)).data || {};
      appId = String(d.app_id || '');
      const scopes = d.granular_scopes || [];
      const has = (sc) => scopes.find((x) => x.scope === sc);
      const forWaba = (sc) => { const x = has(sc); return x && (!x.target_ids || !env.WA_WABA_ID || x.target_ids.includes(String(env.WA_WABA_ID))); };
      row('Token is valid', !!d.is_valid, d.expires_at ? 'expires ' + new Date(d.expires_at * 1000).toISOString().slice(0, 10) : 'never expires');
      row('Permission to SEND messages (whatsapp_business_messaging)', forWaba('whatsapp_business_messaging'), has('whatsapp_business_messaging') && !forWaba('whatsapp_business_messaging') ? 'granted, but not for this WhatsApp account: assign the account to the system user, then make a new token' : has('whatsapp_business_messaging') ? '' : 'missing: generate a new token and tick it');
      row('Permission to read templates (whatsapp_business_management)', forWaba('whatsapp_business_management'), has('whatsapp_business_management') ? '' : 'missing: generate a new token and tick it');
    } catch (e) { row('Token check', false, e.message); }
    let me = {};
    try { me = await waGet(env, `${env.WA_PHONE_ID}?fields=display_phone_number,verified_name,quality_rating,code_verification_status,platform_type,status`); row('Phone number ID works', true, `${me.display_phone_number || ''} ${me.verified_name || ''} · ${me.platform_type || ''} ${me.status || ''}`.trim()); }
    catch (e) { row('Phone number ID works', false, e.message); }
    if (env.WA_WABA_ID) {
      try { const nums = (await waGet(env, `${env.WA_WABA_ID}/phone_numbers?fields=id,display_phone_number`)).data || []; row('Phone number belongs to this WhatsApp account', nums.some((n) => String(n.id) === String(env.WA_PHONE_ID)), nums.map((n) => n.display_phone_number + ' = ' + n.id).join(', ')); }
      catch (e) { row('Phone number belongs to this WhatsApp account', false, e.message); }
      /* One field at a time: some fields are only visible to a Business Solution Provider, and one refusal must not hide the rest. */
      const field = async (f) => { try { return (await waGet(env, `${env.WA_WABA_ID}?fields=${f}`))[f.split('{')[0]]; } catch (e) { return { error: e.message.slice(0, 120) }; } };
      const owner = await field('owner_business_info');
      const own = await field('ownership_type');
      const review = await field('account_review_status');
      const verif = await field('business_verification_status');
      const fund = await field('primary_funding_id');
      const obo = await field('on_behalf_of_business_info');
      row('Owner of this WhatsApp account', !owner?.error, owner?.error || `${owner?.name || '?'} (${owner?.id || ''})${own && !own.error ? ' · ' + own : ''}`);
      /* Meta fills on_behalf_of with the owner itself on accounts the business owns directly: that is not a partner. */
      const partner = obo && !obo.error && (obo.id || obo.name) && !(owner && !owner.error && ((obo.id && obo.id === owner.id) || (!obo.id && obo.name === owner.name))) && own !== 'SELF';
      row('Managed by a partner on your behalf', !partner, obo?.error ? 'cannot read: ' + obo.error : partner ? `yes: ${obo.name || obo.id}. Only that partner's app can send` : 'no (you own it)');
      row('Account review / verification', !(review && !review.error && review === 'REJECTED'), `review ${review?.error ? '?' : review || '?'} · business verification ${verif?.error ? '?' : verif || '?'}`);
      row('Payment method readable', !!fund && !fund.error, fund?.error ? 'hidden: ' + fund.error.slice(0, 60) + (partner ? ' (a partner such as AiSensy likely pays through its own credit line)' : ' (normal for your own account: check WhatsApp Manager → Payment settings has a card)') : fund ? 'funding id ' + fund : 'none set: add a card in WhatsApp Manager → Payment settings');
      try { const apps = (await waGet(env, `${env.WA_WABA_ID}/subscribed_apps`)).data || []; const ids = apps.map((a) => String(a.whatsapp_business_api_data?.id || a.id || '')); row('Your app is linked to the WhatsApp account', appId ? ids.includes(appId) : apps.length > 0, appId && !ids.includes(appId) ? 'press "Connect replies to this WhatsApp account"' : apps.map((a) => a.whatsapp_business_api_data?.name || '').filter(Boolean).join(', ')); }
      catch (e) { row('Your app is linked to the WhatsApp account', false, e.message); }
    } else row('WhatsApp Business Account ID saved', false, 'add it in card 1');
    let templates = [];
    if (env.WA_WABA_ID) {
      try { templates = (await waGet(env, `${env.WA_WABA_ID}/message_templates?fields=name,status,language,category&limit=100`)).data || []; } catch (e) { templates = [{ name: 'Could not list templates: ' + e.message, status: '' }]; }
    }
    return { ok: true, number: me.display_phone_number || '', name: me.verified_name || '', quality: me.quality_rating || '?', templates: [...checks, ...templates] };
  },
  /* template name -> Go4WhatsUp template _id, for plans where the listing API is blocked */
  async save_g4w_ids(env, b) {
    const ids = {};
    for (const line of String(b.text || '').split(/\n+/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*[=:,\s]\s*([A-Za-z0-9_-]{6,})\s*$/);
      if (m) ids[m[1].toLowerCase()] = m[2];
    }
    await putSetting(env, 'g4w_ids', ids);
    g4w.clearTemplateCache();
    return { ok: true, count: Object.keys(ids).length };
  },
  /* Dashboard "Try a template": send one template by name + ID to one number and show Go4WhatsUp's raw answer. */
  async wa_try_template(env, b) {
    if (!(env.G4W_API_KEY && env.G4W_SECURE_KEY)) throw new Error('Go4WhatsUp keys are not set in Vercel');
    const name = String(b.name || '').trim(), id = String(b.id || '').trim(), to = cleanPhone(b.to);
    if (!name) throw new Error('Enter the template name');
    if (!to) throw new Error('Enter a 10-digit number');
    /* variables: the ones the checkout uses for this template, else the reminder set */
    let vars = ['name', 'items', 'link'], media = true;
    for (const k of Object.keys(TRIGGERS)) { const c = triggerConfig(env, k); if (c.name === name || (c.variants || []).includes(name)) { vars = c.vars; media = !!TRIGGERS[k].media; } }
    const sample = { name: 'Shivang', order: '#TEST', items: 'God\u2019s Plan Script', total: '449.00', link: env.STORE_URL || 'https://www.inkkulture.in', confirm: env.STORE_URL, pay: env.STORE_URL, pct: '10', newtotal: '404.10', courier: 'Delhivery', tracking: 'TEST123' };
    const body = Object.fromEntries(vars.map((k) => [k, sample[k] ?? '-']));
    const image = media && !b.noimage ? (env.WA_HEADER_IMAGE || (await searchProducts(env, '').catch(() => [])).find((p) => p.image)?.image || '') : '';
    try {
      const r = b.plain
        ? await g4w.sendTemplatePlainRaw(env, { id: id || (await g4w.templateId(env, name)), to })
        : await g4w.sendTemplate(env, { name, id, to, body, fileUrl: image, raw: true });
      await logMsg(env, { phone: to, trigger: 'try', template: name, status: 'sent', preview: JSON.stringify(body).slice(0, 300) });
      return { sent: true, used_id: r.payload.templateId, api: r.api, vars: b.plain ? {} : body, image: b.plain ? '' : image, response: r.response };
    } catch (e) {
      await logMsg(env, { phone: to, trigger: 'try', template: name, status: 'failed', error: String(e.message || e) });
      return { sent: false, api: b.plain ? 'sendTemplate' : image ? 'sendAttachmentWithVariable' : 'sendTemplateWithVariable', used_id: id || '(looked up by name)', vars: b.plain ? {} : body, image: b.plain ? '' : image, error: String(e.message || e) };
    }
  },
  /* Point the WhatsApp account's webhooks at this app (POST /{waba}/subscribed_apps), so replies reach /api/wa/webhook. */
  /* ---- moving the number into an account the business owns ---- */
  async wa_accounts(env) {
    const { accessibleAccounts } = await import('./wa-migrate.js');
    return await accessibleAccounts(env);
  },
  /* Switch to a number in another WhatsApp account the business owns (the old number moved, or a new SIM).
     b.number: the number to use (optional, last 10 digits are matched). b.waba: account ID, if the token's account list misses it. */
  async wa_finish_migration(env, b = {}) {
    const { accessibleAccounts } = await import('./wa-migrate.js');
    const s = await getSettings(env, true);
    const w = { ...s.wa };
    const cur = String(w.waba_id || '');
    /* the account templates get copied from: the partner-run one, kept across repeated presses */
    const old = String(w.prev_waba || cur);
    const want = digits(b.number).slice(-10);
    const { accounts } = await accessibleAccounts(env);
    const extra = digits(b.waba);
    if (extra && !accounts.some((a) => a.id === extra)) {
      const acc = { id: extra, name: '', numbers: [] };
      try { acc.name = (await waGet(env, `${extra}?fields=name`)).name || ''; } catch { /* name hidden */ }
      try { acc.numbers = (await waGet(env, `${extra}/phone_numbers?fields=id,display_phone_number,verified_name,status,platform_type`)).data || []; } catch (e) { throw new Error(`Can't read WhatsApp account ${extra}: ${e.message}. Assign it to the system user (Business settings → System users → Assign assets).`); }
      accounts.push(acc);
    }
    const pool = accounts.filter((a) => a.id !== old).flatMap((a) => (a.numbers || []).map((n) => ({ a, n })));
    let hit;
    if (want) hit = pool.find((x) => digits(x.n.display_phone_number).endsWith(want));
    else if (pool.length === 1) hit = pool[0];
    else hit = pool.find((x) => digits(x.n.display_phone_number).endsWith('7559353503'));
    if (!hit) {
      const seen = pool.map((x) => x.n.display_phone_number).join(', ');
      throw new Error(want
        ? `+91 ${want} isn't in any WhatsApp account this token can reach${seen ? ` (found: ${seen})` : ''}. Add it in Meta (app → WhatsApp → API Setup → Add phone number), assign the new WhatsApp account to the system user, then try again.`
        : pool.length ? `Several numbers found (${seen}). Type the one to use and press again.` : 'No new WhatsApp account found. Add the number in Meta (app → WhatsApp → API Setup → Add phone number) and assign the new WhatsApp account to the system user, then try again.');
    }
    const phoneId = String(hit.n.id);
    /* A number added through API Setup is verified but not always registered for sending. Register it with a
       new two-step PIN (shown once, kept in settings) unless Meta already reports it as connected. */
    let registered = String(hit.n.status || '').toUpperCase() === 'CONNECTED';
    let pin = '', regError = '';
    if (!registered) {
      /* reuse the saved PIN: a number moved between accounts keeps its two-step PIN */
      pin = w.pin || String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/register`, { method: 'POST', headers: { Authorization: `Bearer ${env.WA_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', pin }) });
      const j = await res.json().catch(() => ({}));
      registered = !!j.success;
      if (!registered) regError = j.error?.error_user_msg || j.error?.message || 'HTTP ' + res.status;
      else { w.pin = pin; w.pin_phone = phoneId; }
    }
    w.prev_waba = old; w.waba_id = hit.a.id; w.phone_id = phoneId; w.number = digits(hit.n.display_phone_number);
    await putSetting(env, 'wa', w);
    clearMetaCache();
    let linked = false;
    try { const r = await fetch(`https://graph.facebook.com/v21.0/${hit.a.id}/subscribed_apps`, { method: 'POST', headers: { Authorization: `Bearer ${env.WA_TOKEN}` } }); linked = !!(await r.json().catch(() => ({}))).success; } catch { /* shown as not linked */ }
    return { ok: true, waba: hit.a.id, name: hit.a.name, phone_id: phoneId, number: hit.n.display_phone_number, status: hit.n.status, from: old, linked, registered, pin: registered && pin ? pin : '', reg_error: regError };
  },
  /* ---- Meta's supported number migration between two WhatsApp accounts the token can manage ----
     Keeps display name, quality, limits and approved templates. Needs: display name approved, two-step
     verification turned OFF on the number, and a payment method (card or prepaid funds) on the destination. */
  async wa_move_check(env, b) {
    const s = await getSettings(env, true);
    const w = s.wa || {};
    const dest = digits(b.dest);
    const out = { number: '', name_status: '', dest_ok: false, dest_name: '', notes: [] };
    try {
      const p = await waGet(env, `${w.phone_id}?fields=display_phone_number,verified_name,name_status,status`);
      out.number = p.display_phone_number; out.name_status = p.name_status || '';
      if (!/APPROVED|AVAILABLE_WITHOUT_REVIEW/.test(out.name_status)) out.notes.push(`Display name "${p.verified_name}" is ${out.name_status || 'not approved yet'}. Meta only allows the move once it is approved.`);
    } catch (e) { out.notes.push('Could not read the current number: ' + e.message); }
    if (dest) {
      try { const d = await waGet(env, `${dest}?fields=name`); out.dest_ok = true; out.dest_name = d.name || ''; } catch (e) { out.notes.push(`Can't reach WhatsApp account ${dest}: ${e.message}`); }
      if (dest === String(w.waba_id)) out.notes.push('That is the account the number is already in.');
    } else out.notes.push('Enter the WhatsApp account ID to move to.');
    out.notes.push('Before sending the code: WhatsApp Manager → Phone numbers → ⚙ on the number → Two-step verification → Turn off.');
    return out;
  },
  async wa_move_start(env, b) {
    const s = await getSettings(env, true);
    const w = { ...s.wa };
    const dest = digits(b.dest);
    if (!dest) throw new Error('Enter the WhatsApp account ID to move to');
    if (dest === String(w.waba_id)) throw new Error('The number is already in that account');
    const num = digits(b.number || w.number).slice(-10);
    if (!/^\d{10}$/.test(num)) throw new Error('Enter the 10-digit number to move');
    const post = async (path, body) => {
      const r = await fetch(`https://graph.facebook.com/v21.0/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${env.WA_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.error) throw new Error((j.error?.error_user_msg || j.error?.message || 'HTTP ' + r.status) + (j.error?.code ? ` (#${j.error.code}${j.error.error_subcode ? '/' + j.error.error_subcode : ''})` : ''));
      return j;
    };
    /* Meta requires an app subscribed to the destination's webhooks before a Cloud API number can move in. */
    await post(`${dest}/subscribed_apps`).catch(() => {});
    const m = await post(`${dest}/phone_numbers`, { cc: '91', phone_number: num, migrate_phone_number: true });
    if (!m.id) throw new Error('Meta did not return a phone number ID');
    await post(`${m.id}/request_code`, { code_method: b.voice ? 'VOICE' : 'SMS', language: 'en_US' });
    w.move = { dest, phone_id: String(m.id), from_waba: String(w.waba_id || ''), number: num, at: Date.now() };
    await putSetting(env, 'wa', w);
    return { ok: true, phone_id: String(m.id), sent: b.voice ? 'call' : 'SMS', to: '+91 ' + num };
  },
  async wa_move_verify(env, b) {
    const s = await getSettings(env, true);
    const w = { ...s.wa };
    const mv = w.move;
    if (!mv?.phone_id) throw new Error('Press "Send code" first');
    const code = digits(b.code);
    if (code.length !== 6) throw new Error('Enter the 6-digit code from the SMS');
    const post = async (path, body) => {
      const r = await fetch(`https://graph.facebook.com/v21.0/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${env.WA_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.error) throw new Error((j.error?.error_user_msg || j.error?.message || 'HTTP ' + r.status) + (j.error?.code ? ` (#${j.error.code}${j.error.error_subcode ? '/' + j.error.error_subcode : ''})` : ''));
      return j;
    };
    await post(`${mv.phone_id}/verify_code`, { code });
    const pin = w.pin || String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    await post(`${mv.phone_id}/register`, { messaging_product: 'whatsapp', pin });
    w.prev_waba = mv.from_waba || w.waba_id; w.waba_id = mv.dest; w.phone_id = mv.phone_id; w.pin = pin; w.pin_phone = mv.phone_id; w.number = '91' + mv.number;
    delete w.move;
    await putSetting(env, 'wa', w);
    clearMetaCache();
    return { ok: true, waba: w.waba_id, phone_id: w.phone_id, pin };
  },
  async wa_template_detail(env, b) {
    const { templateDetails } = await import('./wa-migrate.js');
    const s = await getSettings(env, true);
    const names = String(b.names || '').split(',').map((x) => x.trim()).filter(Boolean);
    return { templates: await templateDetails(env, s.wa.waba_id || env.WA_WABA_ID, names) };
  },
  /* Submit new templates (b.templates = [{name, category, parameter_format, components}]) to the current account. */
  async wa_create_templates(env, b) {
    const { createTemplate, accessibleAccounts } = await import('./wa-migrate.js');
    const s = await getSettings(env, true);
    const waba = s.wa.waba_id || env.WA_WABA_ID;
    const list = Array.isArray(b.templates) ? b.templates.slice(0, 4) : [];
    if (!list.length) throw new Error('No templates given');
    let appId = '';
    try { appId = (await accessibleAccounts(env)).appId; } catch { /* only needed for image headers */ }
    if (!appId) appId = String(b.app_id || '');
    const sampleImage = b.sample_image || env.WA_HEADER_IMAGE || (await searchProducts(env, '').catch(() => [])).find((p) => p.image)?.image || '';
    const out = [];
    for (const tpl of list) {
      if (!/^[a-z0-9_]{1,512}$/.test(tpl.name || '')) { out.push({ name: tpl.name, status: 'FAILED', error: 'name must be lowercase letters, digits and _' }); continue; }
      try { const r = await createTemplate(env, { waba, appId, tpl, sampleImage }); out.push({ name: tpl.name, status: r.status || 'PENDING', category: r.category || '', id: r.id }); }
      catch (e) { out.push({ name: tpl.name, status: 'FAILED', error: String(e.message || e).slice(0, 300) }); }
    }
    return { created: out };
  },
  /** 20 Dec 2026 (owner: offer is now Buy 2 Get 1): resubmit the approved templates whose text names the offer. */
  async wa_templates_b2g1(env) {
    const N = await import('./notify-templates.js'); const R = await import('./referral.js');
    const { templateDetails, editTemplate, accessibleAccounts } = await import('./wa-migrate.js');
    const s = await getSettings(env, true); const waba = s.wa.waba_id || env.WA_WABA_ID;
    const want = [N.ABANDON_EX_M, N.ABANDON_EX_F, N.ABANDON_EX_N, ...R.referralTemplates().filter((t) => t.name === R.DLV_TEMPLATE)];
    const have = await templateDetails(env, waba, want.map((t) => t.name));
    let appId = ''; try { appId = (await accessibleAccounts(env)).appId; } catch { /* image headers only */ }
    const sampleImage = env.WA_HEADER_IMAGE || (await searchProducts(env, '').catch(() => [])).find((p) => p.image)?.image || '';
    const out = [];
    for (const tpl of want) {
      const cur = have.find((t) => t.name === tpl.name);
      if (!cur) { out.push({ name: tpl.name, status: 'NOT FOUND' }); continue; }
      if (!JSON.stringify(cur.components || []).includes('Buy 1 Get 1')) { out.push({ name: tpl.name, status: cur.status, skipped: 'already updated' }); continue; }
      try { const r = await editTemplate(env, { appId, id: cur.id, tpl, sampleImage }); out.push({ name: tpl.name, ok: !!r.success, status: 'IN REVIEW' }); }
      catch (e) { out.push({ name: tpl.name, status: 'FAILED', error: String(e.message || e).slice(0, 300) }); }
    }
    const { clearMetaCache } = await import('./whatsapp.js'); clearMetaCache();
    return { ok: true, edited: out };
  },
  /** 20 Dec 2026: every live template that still names the old offer (abandoned-checkout *_offer rotation etc.):
      same text with Buy 2 Get 1, edited in place so names and senders stay the same. */
  async wa_templates_b2g1_all(env, b = {}) {
    const { templateDetails, editTemplate, accessibleAccounts } = await import('./wa-migrate.js');
    const s = await getSettings(env, true); const waba = s.wa.waba_id || env.WA_WABA_ID;
    /* b.to 'b1g1' (21 Dec 2026, owner brought Buy 1 Get 1 back) reverses the swap */
    const back = b.to === 'b1g1', [fa, fb, ta, tb] = back ? ['2', 'B2G1', '1', 'B1G1'] : ['1', 'B1G1', '2', 'B2G1'];
    const OLD = new RegExp(`Buy ${fa} Get 1|BUY ${fa} GET 1|${fb}`);
    const fix = (t) => String(t).replace(new RegExp(`Buy ${fa} Get 1`, 'g'), `Buy ${ta} Get 1`).replace(new RegExp(`BUY ${fa} GET 1`, 'g'), `BUY ${ta} GET 1`).replace(new RegExp(fb, 'g'), tb);
    const rows = (await templateDetails(env, waba, [])).filter((t) => t.status !== 'DELETED' && OLD.test(JSON.stringify(t.components || [])));
    let appId = ''; try { appId = (await accessibleAccounts(env)).appId; } catch { /* image headers only */ }
    const sampleImage = env.WA_HEADER_IMAGE || (await searchProducts(env, '').catch(() => [])).find((p) => p.image)?.image || '';
    const out = [];
    /* Meta lets an active template be edited once per 24 h: park a template that says so for 3 h so the batch moves on */
    const wait = { ...(s.wa_tpl_wait || env.SETTINGS?.wa_tpl_wait || {}) }, nowS = Math.floor(Date.now() / 1000);
    const todo = rows.filter((t) => !(wait[t.name] > nowS));
    for (const t of todo.slice(0, Number(b.limit) || 4)) {
      const components = (t.components || []).map((c) => {
        const x = { ...c }; if (x.text) x.text = fix(x.text);
        if (x.type === 'HEADER' && x.format === 'IMAGE') delete x.example;
        if (x.type === 'BUTTONS') x.buttons = (x.buttons || []).map((b) => ({ ...b, text: b.text ? fix(b.text) : b.text }));
        return x;
      });
      try { const r = await editTemplate(env, { appId, id: t.id, tpl: { components }, sampleImage }); out.push({ name: t.name, ok: !!r.success }); console.log('b2g1 template edited', t.name, !!r.success); }
      catch (e) { out.push({ name: t.name, error: String(e.message || e).slice(0, 200) }); console.log('b2g1 template failed', t.name, String(e.message || e).slice(0, 200)); wait[t.name] = nowS + 3 * 3600; }
    }
    if (out.some((o) => o.error)) await putSetting(env, 'wa_tpl_wait', wait).catch(() => {});
    const { clearMetaCache } = await import('./whatsapp.js'); clearMetaCache();
    return { ok: true, found: rows.length, edited: out };
  },
  async wa_copy_templates(env) {
    const { copyTemplates, accessibleAccounts } = await import('./wa-migrate.js');
    const s = await getSettings(env, true);
    if (!s.wa.prev_waba) throw new Error('Press "I\'ve moved the number: finish setup" first');
    const { appId } = await accessibleAccounts({ ...env, WA_TOKEN: s.wa.token || env.WA_TOKEN }).catch(() => ({ appId: '' }));
    const fallbackImage = env.WA_HEADER_IMAGE || (await searchProducts(env, '').catch(() => [])).find((p) => p.image)?.image || '';
    return await copyTemplates({ ...env, WA_TOKEN: s.wa.token || env.WA_TOKEN }, { from: s.wa.prev_waba, to: s.wa.waba_id, appId, fallbackImage, max: 3 });
  },
  async wa_subscribe(env) {
    if (!env.WA_WABA_ID || !env.WA_TOKEN) throw new Error('Save the WhatsApp Business Account ID and the access token first');
    const res = await fetch(`https://graph.facebook.com/v21.0/${env.WA_WABA_ID}/subscribed_apps`, { method: 'POST', headers: { Authorization: `Bearer ${env.WA_TOKEN}` } });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.success) throw new Error(j.error?.message || 'HTTP ' + res.status);
    return { ok: true };
  },
  async wa_send_test(env, b) {
    const key = String(b.trigger);
    if (!TRIGGERS[key]) throw new Error('Unknown template');
    const to = cleanPhone(b.to) || cleanPhone(env.WA_ADMIN_PHONE);
    if (!to) throw new Error('Enter a 10-digit number to send the test to');
    const sample = { name: 'Test', order: '#TEST', total: '499.00', courier: 'Delhivery', tracking: 'TEST123', items: 'Test item', link: env.STORE_URL, method: 'COD', risk: '40 (medium)', reasons: 'test',
      pct: String(env.COD_CONVERT_DISCOUNT || 10), newtotal: '449.00', confirm: env.STORE_URL, pay: env.STORE_URL };
    /* Image-header templates need a picture: use a real product shot for the test. */
    if (key === 'ship_delivered') { const A = await import('./apply-guide.js'); sample.ytid = A.ytId(A.applyVideo(env)); }
    else if (TRIGGERS[key].media && (!env.WA_HEADER_IMAGE || b.image_q)) sample.image = (await searchProducts(env, String(b.image_q || '')).catch(() => [])).find((p) => p.image)?.image || '';
    if (b.image_q) sample.items = (await searchProducts(env, String(b.image_q)).catch(() => []))[0]?.title || sample.items;
    /* b.template: test one exact template (no rotation) instead of whatever today's rotation picks for this number. */
    const pick = /^[a-z0-9_]{1,512}$/.test(String(b.template || '')) ? String(b.template) : '';
    const forced = { ...env, SETTINGS: { ...env.SETTINGS, templates: { ...env.SETTINGS.templates, [key]: { ...(env.SETTINGS.templates?.[key] || {}), enabled: true, name: pick || triggerConfig(env, key).name, ...(pick ? { variants: [pick] } : {}) } } } };
    const r = await fireTrigger(forced, key, { to, vars: sample, orderId: '0', orderName: '#TEST' });
    return r;
  },
  async products(env, b) { return { products: await searchProducts(env, String(b.q || '').trim()) }; },
  async save_upsells(env, b) {
    const list = (Array.isArray(b.upsells) ? b.upsells : []).slice(0, 6).map((u) => ({
      variantId: String(u.variantId).replace(/\D/g, ''), title: String(u.title || '').slice(0, 100), image: String(u.image || '').slice(0, 400), price: +u.price || 0,
      pct: Math.max(0, Math.min(80, +u.pct || 0)), headline: String(u.headline || '').slice(0, 80), enabled: u.enabled !== false, minCart: Math.max(0, +u.minCart || 0),
    })).filter((u) => u.variantId);
    await putSetting(env, 'upsells', list);
    return { ok: true };
  },
  /** Settings > Cash on delivery: { mode: 'all' | 'organic' | 'off' } (or the older { cod: true|false }).
      organic = shoppers who came from an ad pay online; everyone else keeps COD. off = no COD (and no partial COD). */
  async save_checkout(env, b) {
    const mode = typeof b.cod === 'boolean' && !b.mode ? (b.cod ? 'all' : 'off') : b.mode;
    if (!['all', 'organic', 'off'].includes(mode)) throw new Error('Pick who gets Cash on delivery');
    const c = { ...((await getSettings(env, true)).checkout || {}), cod: mode !== 'off', cod_mode: mode === 'organic' ? 'organic' : 'all' };
    /* Build 071: flat COD shipping fee in rupees (pricing.js reads checkout.cod_fee; default ₹29) */
    if (b.cod_fee != null) { const v = Math.round(Number(b.cod_fee)); if (!(v >= 0 && v <= 500)) throw new Error('Shipping fee must be ₹0-500'); c.cod_fee = v; }
    /* Nov 17 2026: online-payment discount (% and flat ₹, whichever is more) and delivery fee below a free-delivery threshold */
    const rng = (k, max, label) => { if (b[k] == null || b[k] === '') return; const v = Math.round(Number(b[k])); if (!(v >= 0 && v <= max)) throw new Error(label); c[k] = v; };
    rng('prepaid_pct', 50, 'Online discount must be 0-50%'); rng('prepaid_flat', 500, 'Online flat discount must be ₹0-500');
    rng('ship_fee', 500, 'Delivery fee must be ₹0-500'); rng('free_ship_above', 10000, 'Free delivery threshold must be ₹0-10000');
    await putSetting(env, 'checkout', c);
    return { ok: true, checkout: { cod: c.cod, mode, cod_fee: c.cod_fee ?? 29, prepaid_pct: c.prepaid_pct ?? 10, prepaid_flat: c.prepaid_flat ?? 50, ship_fee: c.ship_fee ?? 0, free_ship_above: c.free_ship_above ?? 0 } };
  },
  async save_logos(env, b) {
    /* Build 066: every UPI app tile of the checkout; keys not sent keep their saved logo (b.merge) */
    const keys = ['gpay', 'phonepe', 'paytm', 'any', 'navi', 'supermoney', 'cred', 'bhim', 'amazonpay', 'mobikwik', 'slice'];
    const l = b.merge ? { ...(env.SETTINGS?.upi_logos || {}) } : {};
    for (const k of keys) if (!b.merge || (b.logos || {})[k] != null) l[k] = String((b.logos || {})[k] || '').trim().slice(0, 500);
    await putSetting(env, 'upi_logos', l);
    return { ok: true };
  },
  async change_password(env, b) {
    const s = await getSettings(env, true);
    if (!safeEqual(await hashPw(s.admin.salt, String(b.current || '')), s.admin.hash)) throw new Error('Current password is wrong');
    if (String(b.next || '').length < 8) throw new Error('New password must be at least 8 characters');
    const salt = Math.random().toString(36).slice(2);
    await putSetting(env, 'admin', { ...s.admin, salt, hash: await hashPw(salt, String(b.next)) });
    return { ok: true };
  },
};

/** For tests: one dashboard action by name. */
export const action = (name) => ACTIONS[name];

/** For the signed agent endpoint (lib/agent.js): the same actions as the dashboard, minus the password change. */
export async function runAction(env, action, b = {}) {
  const fn = ACTIONS[action];
  if (!fn || action === 'change_password') throw new Error('unknown action');
  return fn(env, b);
}

export async function handleRpc(req, env) {
  const who = await checkToken(env, req);
  if (!who) return json({ ok: false, error: 'unauthorized' }, 401);
  const b = await req.json().catch(() => ({}));
  const fn = ACTIONS[b.action];
  if (!fn) return json({ ok: false, error: 'unknown action' }, 400);
  /* timing: the browser sees it (Server-Timing), and slow actions are logged so the dashboard's slow spots show up */
  const t0 = Date.now();
  const done = (res) => {
    const ms = Date.now() - t0;
    try { res.headers.set('Server-Timing', `rpc;desc="${b.action}";dur=${ms}`); } catch { /* immutable headers */ }
    if (ms > 1500) console.warn('slow rpc', b.action, ms + 'ms');
    return res;
  };
  try { return done(json({ ok: true, ...(await fn(env, b)) })); } catch (e) { return done(json({ ok: false, error: String(e.message || e) }, 200)); }
}

/** POST /api/admin/label {id} -> that order's label as a PDF (binary, so it is not an RPC action). The browser joins many into one file. */
export async function handleLabel(req, env) {
  if (!(await checkToken(env, req))) return json({ ok: false, error: 'unauthorized' }, 401);
  const b = await req.json().catch(() => ({}));
  try {
    const pdf = await labelPdf(await withSettingsFresh(env), b.id);
    return new Response(pdf, { status: 200, headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' } });
  } catch (e) { return json({ ok: false, error: String(e.message || e) }); }
}

/* ---------------- cron: abandoned nudge + COD reminder ---------------- */
export async function runAutomations(env) {
  /* 21 Dec 2026: WhatsApp templates back to Buy 1 Get 1 (owner said "Publish + send" on 21 Dec), 4 per run until none says Buy 2 Get 1 */
  try { const { claim } = await import('./once.js'); if (!env.SETTINGS?.wa_b1g1_back_done && await claim(env, 'wa:b1g1_back_batch', 240)) { const r = await ACTIONS.wa_templates_b2g1_all(env, { limit: 4, to: 'b1g1' }); console.log('b1g1 templates left', r.found); if (!r.found) await putSetting(env, 'wa_b1g1_back_done', 1); } } catch (e) { console.error('b1g1 templates', String(e.message || e)); }
  const out = { nudged: 0, reminded: 0 };
  const t = now();
  const istMin = (() => { const d = new Date((t + 19800) * 1000); return d.getUTCHours() * 60 + d.getUTCMinutes(); })();
  /* marketing nudge: 9 am - 10 pm IST only; a cart left at night is nudged in the morning (6 h look-back) */
  if (triggerConfig(env, 'abandoned_cart').enabled && istMin >= 9 * 60 && istMin < 22 * 60) {
    /* 1 Dec 2026: only carts from the GoKwik dashboard fetch (step 'gokwik'), 10 minutes after the cart was left
       (the cron runs every 5 minutes). Skipped when the phone has ordered since. */
    const rows = (await env.DB.prepare("SELECT * FROM leads WHERE step='gokwik' AND status='open' AND nudged_at IS NULL AND updated_at<? AND updated_at>? LIMIT 30").bind(t - 10 * 60, t - 6 * 3600).all()).results;
    const { guessGender } = await import('./gender.js');
    for (const l of rows) {
      await env.DB.prepare('UPDATE leads SET nudged_at=? WHERE phone=?').bind(t, l.phone).run();
      const done = await env.DB.prepare("SELECT 1 FROM orders WHERE phone=? AND created_at>? AND status NOT IN ('pending_payment','failed') LIMIT 1").bind(l.phone, Number(l.updated_at) - 3600).first().catch(() => null);
      if (done) { await env.DB.prepare("UPDATE leads SET status='ordered' WHERE phone=?").bind(l.phone).run(); continue; }
      const gk = await import('./gokwik-dash.js').then((m) => m.cartForPhone(env, l.phone)).catch(() => null);
      /* "jaise woh chhod ke gayi / gaya": wording by the name's likely gender, neutral when unsure */
      const g = guessGender(l.name);
      const template = g === 'm' ? 'checkout_reminder_ex_m_offer' : g === 'f' ? 'checkout_reminder_ex_f_offer' : 'checkout_reminder_ex_offer';
      await fireTrigger(env, 'abandoned_cart', { to: l.phone, template, vars: { name: String((gk?.name || l.name || '').split(' ')[0] || 'there'), items: 'your Ink Kulture cart', link: gk?.link || await cartLink(env, l.phone) } });
      out.nudged++;
    }
  }
  if (triggerConfig(env, 'cod_reminder').enabled) {
    const rows = (await env.DB.prepare("SELECT * FROM orders WHERE method='cod' AND status='placed' AND confirmed_at IS NULL AND reminded_at IS NULL AND created_at<? AND created_at>? LIMIT 30").bind(t - 20 * 3600, t - 5 * 86400).all()).results;
    for (const o of rows) {
      await env.DB.prepare('UPDATE orders SET reminded_at=? WHERE txnid=?').bind(t, o.txnid).run();
      await fireTrigger(env, 'cod_reminder', { to: o.phone, vars: { name: o.first_name, order: o.order_name, total: rupees(o.total_paise) }, orderId: o.order_id, orderName: o.order_name });
      out.reminded++;
    }
  }
  /* Orders cancelled in Shopify or by another COD app, so they leave "To ship" here too */
  try {
    const open = (await env.DB.prepare("SELECT order_id FROM orders WHERE order_id IS NOT NULL AND shipped_at IS NULL AND status NOT IN ('cancelled','failed','pending_payment','completing') AND created_at>? ORDER BY created_at DESC LIMIT 300").bind(t - 30 * 86400).all()).results;
    out.cancelSynced = (await syncCancelledOrders(env, open.map((r) => String(r.order_id)))).length;
    out.fulfilSynced = (await syncFulfilledOrders(env, open.map((r) => String(r.order_id)))).length;
  } catch (e) { console.error('cancel-sync', e); }
  /* Shipments tab: keep every live parcel's Shiprocket status fresh (pickup-stage ones every 15 min) */
  try { out.shipRefresh = await refreshDue(env); } catch (e) { console.error('ship-refresh', e); }
  /* messages Meta accepted then failed for a rate limit: back through the normal path once (lib/wa-resend.js) */
  try { const { resendFailed } = await import('./wa-resend.js'); const r = await resendFailed(env); if (r.done || r.skipped) out.waResend = r; } catch (e) { console.error('wa-resend', e); }
  try { const { confirmedSweep } = await import('./meta.js'); const r = await confirmedSweep(env); if (r.sent || r.failed) out.confirmedPurchase = r; } catch (e) { console.error('confirmed purchase', e); }
  try { const { prepaidSweep } = await import('./meta.js'); const r = await prepaidSweep(env); if (r.sent || r.failed) out.prepaidPurchase = r; } catch (e) { console.error('prepaid purchase', e); }
  /* 11 Dec 2026 (owner: prepaid-optimised ads): make sure the PrepaidPurchase custom conversion exists (checked every 6 h) */
  try { const { claim } = await import('./once.js'); if (await claim(env, 'meta:prepaid_cc', 6 * 3600)) console.log('prepaid custom conversion', JSON.stringify(await ACTIONS.ads_prepaid_setup(env))); } catch (e) { console.error('prepaid custom conversion', String(e.message || e)); }
  try { const { deliveredSweep } = await import('./meta.js'); const r = await deliveredSweep(env); if (r.sent || r.failed) out.delivered = r; } catch (e) { console.error('delivered event', e); }
  /* ShipPrime NDR auto re-open (lib/sp-ndr.js), before the slower jobs below; every real run is kept in settings
     'sp_ndr_last' (shown by sp_ndr_status) so a silent skip or error is visible */
  try {
    const { autoReattempt } = await import('./sp-ndr.js');
    let r; try { r = await autoReattempt(env); } catch (e) { r = { error: String(e.message || e).slice(0, 300) }; }
    if (r.reopened?.length || r.failed?.length) out.spNdr = r;
    if (r.skipped !== 'ran this half hour') {
      await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('sp_ndr_last', ?) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v").bind(JSON.stringify({ at: now(), ...r })).run().catch(() => {});
      if (r.error || (r.skipped && !/outside|waiting for/.test(r.skipped))) console.error('sp ndr cron', JSON.stringify(r));
    }
  } catch (e) { console.error('sp ndr', e); }
  /* a test send asked for from the database (settings 'oc_test_req' = {"order","to"}): both new templates, once */
  try {
    const q = await env.DB.prepare("DELETE FROM settings WHERE k='oc_test_req' RETURNING v").first().catch(() => null);
    if (q) {
      const b = JSON.parse(String(q.v));
      const res = {};
      if (b.which === 'convert_bulk') {
        /* the pay-online offer to recent COD orders that are not packed or booked yet (owner, 15 Dec 2026) */
        const ids = (await env.DB.prepare(`SELECT o.order_id FROM orders o WHERE o.method='cod' AND o.status='placed' AND o.converted_at IS NULL AND COALESCE(o.advance_paise,0)=0
            AND o.packed_at IS NULL AND o.shipped_at IS NULL AND o.order_id IS NOT NULL AND o.created_at > ?
            AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id=o.order_id AND LENGTH(COALESCE(s.awb,''))>0 AND COALESCE(s.status,'')<>'cancelled')`).bind(Number(b.since) || now() - 86400).all()).results.map((r) => String(r.order_id));
        const { bulkOffer } = await import('./wa-convert.js');
        try { res.bulk = await bulkOffer(await withSettingsFresh(env), ids, { until: Number(b.until) || now() + 7200 }); res.bulk.ids = ids.length; } catch (e) { res.bulk = { error: e.message }; }
      } else if (b.which === 'convert') { try { res.convert = await ACTIONS.convert_test(env, { to: b.to, order: b.order || '' }); } catch (e) { res.convert = { error: e.message }; } }
      else for (const which of (b.which ? [b.which] : ['order_confirm', 'delivery_tomorrow'])) { try { res[which] = (await ACTIONS.oc_test(env, { ...b, which })).result; } catch (e) { res[which] = { error: e.message }; } }
      await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('oc_test_last', ?) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v").bind(JSON.stringify({ at: now(), ...res })).run();
    }
  } catch (e) { console.error('oc test', e.message); }
  /* replies that failed (Meta 131042, 16-17 Dec 2026) sent again, owner-approved: settings 'tap_replay_req' =
     {"taps":[{"order":"<order_id>","action":"OC_CANCEL"|"ADDR_EDIT"}]}. Each tap is handled as if the customer had
     just tapped it (same checks: cancelled / shipped orders get the usual answer), once; results in 'tap_replay_last'. */
  try {
    const q = await env.DB.prepare("DELETE FROM settings WHERE k='tap_replay_req' RETURNING v").first().catch(() => null);
    if (q) {
      const b = JSON.parse(String(q.v));
      const fresh = await withSettingsFresh(env);
      const res = [];
      for (const t of (b.taps || []).slice(0, 20)) {
        const o = await env.DB.prepare('SELECT order_id, order_name, phone FROM orders WHERE order_id=?').bind(String(t.order)).first().catch(() => null);
        if (!o) { res.push({ order: t.order, error: 'no order' }); continue; }
        const rep = { action: t.action === 'ADDR_EDIT' ? 'EDIT' : t.action, orderId: String(o.order_id), from: '91' + o.phone };
        const since = Math.floor(Date.now() / 1000) - 2;
        try {
          if (t.action === 'ADDR_EDIT') { const A = await import('./wa-address.js'); await A.handleAddressReply(fresh, rep); }
          else if (t.action === 'OC_CANCEL') { const O = await import('./wa-oc.js'); await O.handleOcReply(fresh, rep); }
          /* the customer tapped Cancel but the "are you sure?" never reached them; the owner chose to cancel (17 Dec 2026) */
          /* Edit Address tapped but the link never went (17 Dec 2026): the approved "type your full address here" template */
          else if (t.action === 'ADDR_ASK') { const r = await ACTIONS.addr_ask(env, { id: o.order_id }); res.push({ order: o.order_name, action: t.action, via: r.via }); continue; }
          else if (t.action === 'OWNER_CANCEL') { const row = await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(String(o.order_id)).first(); const C = await import('./cancel-self.js'); const r = await C.selfCancel(fresh, row, 'tapped Cancel on WhatsApp, owner cancelled'); res.push({ order: o.order_name, action: t.action, state: r.state }); continue; }
          else { res.push({ order: o.order_name, error: 'action not allowed' }); continue; }
          const m = await env.DB.prepare("SELECT status, error FROM messages WHERE direction='out' AND phone=? AND ts>=? ORDER BY ts DESC LIMIT 1").bind(String(o.phone), since).first().catch(() => null);
          res.push({ order: o.order_name, action: t.action, status: m?.status || 'no-log', error: m?.error || '' });
        } catch (e) { res.push({ order: o.order_name, error: String(e.message || e).slice(0, 200) }); }
      }
      await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('tap_replay_last', ?) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v").bind(JSON.stringify({ at: Math.floor(Date.now() / 1000), res })).run();
    }
  } catch (e) { console.error('tap replay', e.message); }
  /* status of the 15 Dec templates, kept in settings 'tpl_status_new' every 10 min until all are decided */
  try {
    const { claim } = await import('./once.js');
    const prev = await env.DB.prepare("SELECT v FROM settings WHERE k='tpl_status_new'").first().catch(() => null);
    const names = ['ik_order_confirm_v4', 'ik_order_confirm_v1','ik_delivery_tomorrow_v1', 'ship_delivery_failed_v2', 'ndr_nudge_v2', 'ndr_rescheduled_v2', 'ndr_last_attempt_v2', 'ik_order_confirm_v2', 'ik_order_confirm_reminder_v1', 'ik_order_confirm_v3', 'ik_order_update_v1', 'ik_cancel_check_v1', 'ik_pick_date_v1'];
    const done = prev && names.every((n) => String(prev.v).includes(n)) && !/PENDING|IN_REVIEW|MISSING/.test(String(prev.v));
    if (!done && await claim(env, 'tplst:' + Math.floor(now() / 600), 600)) {
      const { templateDetails } = await import('./wa-migrate.js');
      const rows = await templateDetails(env, env.WA_WABA_ID, names);
      const st = Object.fromEntries(names.map((n) => { const r = rows.find((x) => x.name === n); return [n, r ? r.status + (r.rejected_reason && r.rejected_reason !== 'NONE' ? ' ' + r.rejected_reason : '') : 'MISSING']; }));
      await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('tpl_status_new', ?) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v").bind(JSON.stringify({ at: now(), ...st })).run();
    }
  } catch (e) { console.error('tpl status', e.message); }
  /* the day before the expected delivery: "Delivery Tomorrow" with the tattoo's picture (COD, lib/wa-oc.js) */
  try { const { tomorrowSweep } = await import('./wa-oc.js'); const r = await tomorrowSweep(env); if (r.sent?.length || r.failed?.length) out.deliveryTomorrow = r; } catch (e) { console.error('delivery tomorrow', e.message); }
  /* ads autopilot (lib/ads-auto.js): night pause 23-06 IST, daily +₹50/100 on the best ad set, one strong reel → ad per day */
  try { const A = await import('./ads-auto.js'); const f = await withSettingsFresh(env); const r = { night: await A.nightTick(f), scale: await A.scaleTick(f), reel: await A.reelTick(f) }; r.losers = await A.loserTick(await withSettingsFresh(env)); r.rebalance = await A.rebalanceTick(await withSettingsFresh(env)); if (Object.values(r).some((x) => !x.skipped && !x.idle)) out.adsAuto = r; } catch (e) { console.error('ads auto', e.message); }
  /* once a day: refresh the Meta seed (delivered + prepaid) and exclusion (RTO + cancelled) customer lists */
  try {
    const { claim } = await import('./once.js');
    if (await claim(env, 'aud:daily', 86400 - 600)) {
      const A = await import('./meta-ads.js'); const f = await withSettingsFresh(env);
      out.audiences = { delivered: await A.uploadAudience(f, 'IK - delivered + prepaid customers', await audienceRows(env, 'delivered')), rto: await A.uploadAudience(f, 'IK - RTO + cancelled (exclude)', await audienceRows(env, 'rto')) };
    }
  } catch (e) { console.error('audience refresh', e.message); }
  try { const { blogTick } = await import('./blog.js'); const r = await blogTick(env); if (r.published || r.error) out.blog = r; } catch (e) { console.error('blog', e.message); }
  try { const { packAlerts } = await import('./pack-alert.js'); const r = await packAlerts(env); if (r.pending || r.packed) out.packAlert = r; } catch (e) { console.error('pack alert', e); }
  try { const { autoBook } = await import('./auto-book.js'); const r = await autoBook(env); if (r.booked?.length || r.failed?.length) out.autoBook = r; } catch (e) { console.error('auto book', e); }
  try { if (new Date().getUTCMinutes() % 15 < 5) { const { check } = await import('./ads-balance.js'); const r = await check(env); if (r.alerted || r.err) out.ads_balance = r; } } catch (e) { console.error('ads balance', e.message); }
  try { const { dlvTick } = await import('./dlv-links.js'); const r = await dlvTick(env); if (r.sent || r.failed) out.dlv_links = r; } catch (e) { console.error('dlv links tick', e.message); }
  try { const { creditTick } = await import('./credit-blast.js'); const r = await creditTick(env); if (r.sent || r.failed) out.credit50 = r; } catch (e) { console.error('credit50 tick', e.message); }
  try { const { broadcastTick } = await import('./broadcast.js'); const r = await broadcastTick(env); if (r.sent || r.failed) out.broadcast = r; } catch (e) { console.error('broadcast', e); }
  try { const { trackBlast } = await import('./track-blast.js'); const r = await trackBlast(env); if (r.sent !== undefined && !r.finished) out.trackBlast = r; } catch (e) { console.error('track blast', e); }
  try { const { merchCron } = await import('./merch.js'); const r = await merchCron(env); if (r.collections) out.merch = r.collections.map((c) => [c.handle, c.moves]); } catch (e) { console.error('merch', e); }
  try { const { igRefresh } = await import('./ig-dm.js'); const r = await igRefresh(env); if (r.refreshed || r.error) out.ig = r; } catch (e) { console.error('ig refresh', e); }
  try { const { creatorSweep } = await import('./creators.js'); const r = await creatorSweep(env); if (r.placed || r.earned || r.void || r.vouchers) out.creators = r; } catch (e) { console.error('creators', e); }
  try { const { referralSweep } = await import('./referral.js'); const r = await referralSweep(env); if (r.released || r.credited || r.void || r.invited) out.referral = r; } catch (e) { console.error('referral', e); }
  /* Cancelled orders whose parcel is still booked: cancel the pickup (or flag it if the courier already has it) */
  try { const sw = await sweepCancelled(env); out.cancelSweep = sw; if (sw.retry || sw.late) console.log('cancel-sweep', JSON.stringify(sw)); } catch (e) { console.error('cancel-sweep', e); }
  /* Shiprocket health in the logs (temporary diagnostics for the cancel 503s) */
  try {
    if (new Date().getUTCMinutes() < 5) {   /* about once an hour; logged only when something is off */
      const { srProbe } = await import('./shiprocket.js'); const p = await srProbe(env);
      if (!/^ok/.test(p.wallet) || !/^ok/.test(p.awb_cancel_endpoint) || /^5\d\d/.test(p.create_endpoint || '') || /^5\d\d/.test(p.cancel_endpoint || '') || (p.stuck || []).length) console.log('shiprocket probe', JSON.stringify(p));
    }
  } catch (e) { console.error('shiprocket probe', e.message); }
  /* WhatsApp assistant: answer phones queued by the rate limit (spaced, a few per run) */
  try { const { drainQueue, aiOn } = await import('./wa-ai.js'); if (aiOn(env)) out.aiQueue = await drainQueue(env, { max: 6, gapMs: 2500 }); } catch (e) { console.error('ai-queue', e); }
  /* Product order in Bestsellers / All Tattoos / Home page: sold out last, a few bigger designs up top (daily) */
  try { const r = await resendPurchases(env, { limit: 40 }); if (r.tried) out.capi = r; } catch (e) { console.error('capi retry', e); }
  try { const { rankAll } = await import('./ranking.js'); const r = await rankAll(env); if (!r.skipped) out.rank = { ok: r.ok, error: r.error }; } catch (e) { console.error('rank', e); }
  /* Reconciliation audit (Shopify x Shiprocket x here) every ~30 minutes; it only records issues, the owner fixes them from the Shipments tab */
  try {
    const last = Number((await env.DB.prepare("SELECT v FROM settings WHERE k='ship_audit_at'").first())?.v) || 0;
    if (t - last > 29 * 60) { const a = await shipAudit(env, { days: 45, max: 300 }); out.audit = { checked: a.checked, found: a.found }; }
  } catch (e) { console.error('ship-audit', e); }
  /* Shiprocket bookings that are not fulfilled in Shopify yet (the step failed, or the page was closed mid-way): retry a few per run */
  try {
    const stuck = (await env.DB.prepare(`SELECT s.order_id FROM shipments s JOIN orders o ON o.order_id = s.order_id
      WHERE s.awb IS NOT NULL AND s.awb<>'' AND COALESCE(s.status,'')<>'cancelled' AND o.shipped_at IS NULL AND COALESCE(o.status,'')<>'cancelled' AND s.created_at>?
      ORDER BY s.created_at LIMIT 5`).bind(t - 14 * 86400).all()).results;
    out.fulfilled = 0;
    for (const s of stuck) if (!(await fulfilBooked(env, s.order_id))) out.fulfilled++;
  } catch (e) { console.error('fulfil-retry', e); }
  /* last: delivery dates for every PIN in India, a slice each run in the time left (lib/edd.js pinWarm; 60 s limit) */
  try {
    const budget = Math.min(12000, (28 - (now() - t)) * 1000);
    if (budget > 3000) { const { pinWarm } = await import('./edd.js'); const r = await pinWarm(env, { budgetMs: budget }); if (r.done || r.failed) out.pinWarm = r; }
  } catch (e) { console.error('pin warm', e.message); }
  return out;
}

/* Courier gave no delivery date: our own estimate from the pickup day (Mumbai/Thane next day, rest of Maharashtra
   +2, other states +4), Sundays skipped. Only for parcels on the way. */
function estEdd(r, stage) {
  if (!['transit', 'ofd'].includes(stage) || !r.picked_at) return '';
  const pin = String(r.pincode || '');
  let n = /^(400\d{3}|40110\d|421\d{3}|410[2]\d{2}|4007\d{2})$/.test(pin) ? 1 : /^4[0-4]\d{4}$/.test(pin) && !/^403/.test(pin) ? 2 : 4;
  let d = new Date((Number(r.picked_at) + 19800) * 1000);
  while (n > 0) { d = new Date(+d + 86400000); if (d.getUTCDay() !== 0) n--; }
  return d.toISOString().slice(0, 10);   /* a past date = running late */
}
