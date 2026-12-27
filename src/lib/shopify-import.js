/**
 * 30 Nov 2026: orders placed outside IK Checkout (GoKwik checkout, Shopify checkout) never went through /api/order, so
 * the dashboard never saw them. Every cron run pulls the last 3 days of Shopify orders and adds the ones the orders
 * table doesn't have yet. IK's own orders carry the ik-checkout tag (barter / partial ones are drafts), so those are skipped,
 * and any order_id already stored is skipped too. GoKwik verifies COD itself, so imported COD orders count as
 * confirmed (our 24 h "cod-unconfirmed" flag and WhatsApp confirm flow leave them alone).
 */
import { gql } from './shopify.orig.js';
import { cleanPhone } from './util.js';
import { fireTrigger } from './whatsapp.js';

const now = () => Math.floor(Date.now() / 1000);
const Q = `query($q:String!){ orders(first:200, sortKey:CREATED_AT, reverse:true, query:$q){ nodes{
  id legacyResourceId name statusPageUrl createdAt cancelledAt displayFinancialStatus sourceName tags paymentGatewayNames email phone
  totalPriceSet{ shopMoney{ amount } } totalReceivedSet{ shopMoney{ amount } } totalOutstandingSet{ shopMoney{ amount } }
  shippingAddress{ firstName lastName phone address1 address2 city province provinceCode zip }
  customAttributes{ key value }
  lineItems(first:30){ nodes{ title quantity variant{ legacyResourceId } originalUnitPriceSet{ shopMoney{ amount } } } }
} } }`;

export function sourceOf(o) {
  const s = [o.sourceName, ...(o.tags || []), ...(o.paymentGatewayNames || []), ...(o.customAttributes || []).map((a) => `${a.key} ${a.value}`)].join(' ').toLowerCase();
  return /gokwik|kwik/.test(s) ? 'gokwik' : 'shopify';
}
export function methodOf(o) {
  const g = [...(o.paymentGatewayNames || []), ...(o.tags || [])].join(' ').toLowerCase();
  if (/\bcod\b|cash/.test(g)) return 'cod';
  return String(o.displayFinancialStatus || '').toUpperCase() === 'PAID' ? 'prepaid' : 'cod';
}

/**
 * Shopify says "COD, nothing received" but our own row says prepaid (#3647, 25 Dec 2026): the courier would not collect the
 * cash. Shopify is right; correct our row. Orders paid online later (converted_at) or with an advance are left alone.
 */
export async function healMethod(env, o, tags) {
  if (!tags.includes('cod') || tags.includes('prepaid') || o.cancelledAt || String(o.displayFinancialStatus).toUpperCase() !== 'PENDING' || Number(o.totalReceivedSet?.shopMoney?.amount) > 0) return false;
  const r = await env.DB.prepare("UPDATE orders SET method='cod' WHERE order_id=? AND method='prepaid' AND converted_at IS NULL AND COALESCE(advance_paise,0)=0 RETURNING order_name").bind(String(o.legacyResourceId)).first().catch(() => null);
  if (r) console.error('order was prepaid here but COD in Shopify, corrected', o.name);
  return !!r;
}

export async function importShopifyOrders(env, { days = 3, only = '' } = {}) {
  if (!env.DB) return { skipped: true };
  await env.DB.prepare('ALTER TABLE orders ADD COLUMN IF NOT EXISTS page_url TEXT').run().catch(() => {});
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const d = await gql(env, Q, { q: only ? `name:${String(only).replace(/^#/, '')}` : `created_at:>='${since}'` });
  const list = d?.orders?.nodes || [];
  const out = { seen: list.length, added: [], ...(only ? { found: list.map((o) => ({ name: o.name, src: o.sourceName, fin: o.displayFinancialStatus, tags: o.tags, cancelled: o.cancelledAt })) } : {}) };
  for (const o of list) {
    const tags = (o.tags || []).map((t) => String(t).toLowerCase());
    if (await healMethod(env, o, tags)) (out.healed ||= []).push(o.name);
    /* IK Checkout's own orders carry the ik-checkout tag (barter / partial ones are draft orders) */
    if (o.cancelledAt || String(o.displayFinancialStatus).toUpperCase() === 'VOIDED' || (o.sourceName === 'shopify_draft_order' && !tags.some((t) => t.startsWith('reopened-from'))) || (tags.includes('ik-checkout') && !tags.some((t) => t.startsWith('reopened-from'))) || tags.some((t) => t.startsWith('barter'))) continue;
    /* give a just-placed order a couple of minutes, so a checkout that writes its own row first always wins */
    /* (GoKwik never writes its own row, so its orders are taken at once) */
    if (sourceOf(o) !== 'gokwik' && Date.parse(o.createdAt) > Date.now() - 2 * 60000) continue;
    const id = String(o.legacyResourceId);
    /* 1 Dec 2026: GoKwik partial COD (e.g. #2810): what was paid online is the advance, so COD due = outstanding only */
    const paidNow = Math.round((Number(o.totalReceivedSet?.shopMoney?.amount) || 0) * 100);
    const partial = String(o.displayFinancialStatus || '').toUpperCase() === 'PARTIALLY_PAID' && paidNow > 0;
    const have = await env.DB.prepare('SELECT advance_paise, client_ua FROM orders WHERE order_id=? LIMIT 1').bind(id).first().catch(() => null);
    const att = Object.fromEntries((o.customAttributes || []).map((x) => [x.key, x.value]));
    if (have) {
      if (partial && Number(have.advance_paise || 0) !== paidNow) await env.DB.prepare("UPDATE orders SET advance_paise=?, method='cod' WHERE order_id=?").bind(paidNow, id).run().catch(() => {});
      if (!have.client_ua && att.user_agent) await env.DB.prepare('UPDATE orders SET client_ip=?, client_ua=?, page_url=? WHERE order_id=?').bind(String(att.customer_ip || '').slice(0, 64) || null, String(att.user_agent).slice(0, 400), String(att.full_url || '').slice(0, 500) || null, id).run().catch(() => {});
      await notifyOnce(env, o, { partial, paidNow }).catch((e) => console.error('import notify', o.name, e.message));
      continue;
    }
    const a = o.shippingAddress || {}, c = {}; /* no customer{} field: the app has no read_customers scope */
    const phone = cleanPhone(String(a.phone || o.phone || c.phone || '')) || '';
    const src = sourceOf(o), method = methodOf(o);
    const lines = (o.lineItems?.nodes || []).map((l) => ({ id: l.variant?.legacyResourceId ? String(l.variant.legacyResourceId) : '', quantity: Number(l.quantity) || 1, item_price: Number(l.originalUnitPriceSet?.shopMoney?.amount) || 0, title: l.title }));
    const at = Math.floor(Date.parse(o.createdAt) / 1000) || now();
    const r = await env.DB.prepare(`INSERT INTO orders (idem, order_id, order_gid, order_name, status_url, method, total_paise, phone, email, first_name, last_name, city, state_code, pincode, source_url, contents_json, status, created_at, confirmed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, ?, ?) ON CONFLICT (idem) DO NOTHING`)
      .bind('shop-' + id, id, o.id, o.name, o.statusPageUrl || '', method, Math.round((Number(o.totalPriceSet?.shopMoney?.amount) || 0) * 100), phone, o.email || '',
        a.firstName || c.firstName || '', a.lastName || c.lastName || '', a.city || '', a.provinceCode || '', String(a.zip || '').replace(/\D/g, '').slice(0, 6), src, JSON.stringify(lines), method === 'prepaid' ? 'paid' : 'placed', at, now())
      .run().catch((e) => { console.error('shopify import', o.name, e.message); return null; });
    if (r && partial) await env.DB.prepare('UPDATE orders SET advance_paise=? WHERE order_id=?').bind(paidNow, id).run().catch(() => {});
    if (r && att.user_agent) await env.DB.prepare('UPDATE orders SET client_ip=?, client_ua=?, page_url=? WHERE order_id=?').bind(String(att.customer_ip || '').slice(0, 64) || null, String(att.user_agent).slice(0, 400), String(att.full_url || '').slice(0, 500) || null, id).run().catch(() => {});
    if (r) await notifyOnce(env, o, { partial, paidNow }).catch((e) => console.error('import notify', o.name, e.message));
    if (r) out.added.push(`${o.name} (${src}, ${method})`);
  }
  if (out.added.length) console.log('shopify import added', out.added.join(', '));
  return out;
}

/** 1 Dec 2026: GoKwik / Shopify-checkout orders got no WhatsApp. Send the matching one once (orders from the last 3 h):
 * prepaid -> payment received, partial COD -> advance received, COD -> order placed (check address). */
const rs = (p) => String(Math.round(p / 100));
async function notifyOnce(env, o, { partial, paidNow }) {
  if (Date.parse(o.createdAt) < Date.now() - 3 * 3600000) return;
  if ((o.tags || []).some((t) => String(t).startsWith('reopened-from'))) return; /* re-created orders: the customer already got their messages */
  const sent = await env.DB.prepare("SELECT 1 FROM messages WHERE order_name=? AND direction='out' AND trigger IN ('cod_placed','cod_confirm','order_confirm','prepaid_paid','partial_paid') LIMIT 1").bind(o.name).first().catch(() => null);
  if (sent) return;
  /* our own checkout's order check is on its way (one minute after the order, lib/oc-later.js) */
  if (await env.DB.prepare('SELECT 1 AS x FROM orders WHERE order_name=? AND oc_later IS NOT NULL LIMIT 1').bind(o.name).first().catch(() => null)) return;
  const a = o.shippingAddress || {};
  const phone = cleanPhone(String(a.phone || o.phone || '')) || '';
  if (!phone) return;
  const total = Math.round((Number(o.totalPriceSet?.shopMoney?.amount) || 0) * 100);
  const base = { name: a.firstName || 'there', order: o.name };
  const ids = { to: phone, orderId: String(o.legacyResourceId), orderName: o.name };
  const fin = String(o.displayFinancialStatus || '').toUpperCase();
  if (partial) return fireTrigger(env, 'partial_paid', { ...ids, vars: { ...base, total: rs(paidNow), balance: rs(Math.max(0, total - paidNow)) } });
  if (fin === 'PAID' && methodOf(o) === 'prepaid') return fireTrigger(env, 'prepaid_paid', { ...ids, vars: { ...base, total: rs(total), edd: '4-7 days' } });
  const { fireOrderConfirm } = await import('./wa-oc.js');
  return fireOrderConfirm(env, 'cod_placed', { ...ids, vars: { ...base, total: rs(total), edd: '4-7 days', address: [a.address1, a.address2, a.city, a.province, a.zip].filter(Boolean).join(', ').replace(/\s+/g, ' ').slice(0, 200), phone: '+91 ' + phone } });
}

/**
 * 4 Dec 2026: GoKwik's own Meta Purchase events carry no customer data (phone / email / name: ~2 of 80 events), so Meta
 * matched only ~30% of sales to ads (CPP looked 136 vs 53-61 when IK Checkout sent them). GoKwik's Facebook purchase
 * event is switched off; this sends one server Purchase per imported order instead, with phone, email, name, city,
 * state, pincode, the shopper's IP + browser (GoKwik puts them on the order), and fbc when a session from the same IP
 * came in on an ad click. event_id gk_<order id>, dated at the order time. Cron runs it; Meta takes up to 7 days back.
 * 24 Dec 2026 (owner): only once the customer has confirmed on WhatsApp or paid (meta.js committed()).
 */
export async function gkCapiSweep(env, { max = 40 } = {}) {
  if (!env.DB) return { skipped: 'no db' };
  const M = await import('./meta.js');
  const cfg = M.metaCfg(env);
  if (!cfg.pixelId || !cfg.token) return { skipped: 'no pixel' };
  await env.DB.prepare('ALTER TABLE orders ADD COLUMN IF NOT EXISTS page_url TEXT').run().catch(() => {});
  const t = now();
  const rows = (await env.DB.prepare(`SELECT * FROM orders WHERE idem LIKE 'shop-%' AND capi_at IS NULL AND order_name IS NOT NULL AND status IN ('placed','paid')
      AND created_at > ? AND created_at < ? AND ${M.committed(env, t - 7 * 86400)} ORDER BY created_at LIMIT ?`).bind(t - 7 * 86400 + 3600, t - 180, max).all()).results || [];
  const out = { sent: 0, failed: 0, errors: [] };
  for (const r of rows) {
    const eventId = 'gk_' + r.order_id;
    await env.DB.prepare('UPDATE orders SET event_id=? WHERE idem=? AND event_id IS NULL').bind(eventId, r.idem).run().catch(() => {});
    let fbc = r.fbc || '';
    if (!fbc && r.client_ip) {
      const s = await env.DB.prepare('SELECT utm_json, first_seen FROM sessions WHERE ip=? AND last_seen BETWEEN ? AND ? ORDER BY last_seen DESC LIMIT 5')
        .bind(r.client_ip, Number(r.created_at) - 6 * 3600, Number(r.created_at) + 900).all().catch(() => ({ results: [] }));
      for (const x of s.results || []) { let u = {}; try { u = JSON.parse(x.utm_json || '{}'); } catch { u = {}; } if (u.fbclid) { fbc = M.fbcOf('', u.fbclid, Number(x.first_seen) * 1000); break; } }
    }
    const contents = (() => { try { return JSON.parse(r.contents_json || '[]').map((c) => ({ id: c.id, quantity: c.quantity, item_price: c.item_price })); } catch { return []; } })();
    const res = await M.sendPurchase(env, {
      eventId, orderName: r.order_name, valuePaise: r.total_paise, phone: r.phone, email: r.email, firstName: r.first_name, lastName: r.last_name,
      city: r.city, stateCode: r.state_code, pincode: r.pincode, fbc: fbc || undefined, ip: r.client_ip || undefined, ua: r.client_ua || undefined,
      sourceUrl: r.page_url || 'https://inkkulture.in/', contents, numItems: contents.reduce((s, c) => s + (Number(c.quantity) || 1), 0),
      eventTime: Math.max(Number(r.created_at) || t, t - 7 * 86400 + 3600),
    });
    await M.recordCapi(env, eventId, res);
    if (res.ok) out.sent++; else { out.failed++; if (out.errors.length < 3) out.errors.push(`${r.order_name}: ${res.error}`); }
    if (res.skipped) break;
  }
  return out;
}
