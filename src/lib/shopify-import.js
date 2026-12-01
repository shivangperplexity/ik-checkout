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
const Q = `query($q:String!){ orders(first:50, sortKey:CREATED_AT, reverse:true, query:$q){ nodes{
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

export async function importShopifyOrders(env, { days = 3 } = {}) {
  if (!env.DB) return { skipped: true };
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const d = await gql(env, Q, { q: `created_at:>='${since}'` });
  const list = d?.orders?.nodes || [];
  const out = { seen: list.length, added: [] };
  for (const o of list) {
    const tags = (o.tags || []).map((t) => String(t).toLowerCase());
    /* IK Checkout's own orders carry the ik-checkout tag (barter / partial ones are draft orders) */
    if (o.cancelledAt || String(o.displayFinancialStatus).toUpperCase() === 'VOIDED' || o.sourceName === 'shopify_draft_order' || tags.includes('ik-checkout') || tags.some((t) => t.startsWith('barter'))) continue;
    /* give a just-placed order a couple of minutes, so a checkout that writes its own row first always wins */
    if (Date.parse(o.createdAt) > Date.now() - 2 * 60000) continue;
    const id = String(o.legacyResourceId);
    /* 1 Dec 2026: GoKwik partial COD (e.g. #2810): what was paid online is the advance, so COD due = outstanding only */
    const paidNow = Math.round((Number(o.totalReceivedSet?.shopMoney?.amount) || 0) * 100);
    const partial = String(o.displayFinancialStatus || '').toUpperCase() === 'PARTIALLY_PAID' && paidNow > 0;
    const have = await env.DB.prepare('SELECT advance_paise FROM orders WHERE order_id=? LIMIT 1').bind(id).first().catch(() => null);
    if (have) {
      if (partial && Number(have.advance_paise || 0) !== paidNow) await env.DB.prepare("UPDATE orders SET advance_paise=?, method='cod' WHERE order_id=?").bind(paidNow, id).run().catch(() => {});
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
  const sent = await env.DB.prepare("SELECT 1 FROM messages WHERE order_name=? AND direction='out' AND trigger IN ('cod_placed','cod_confirm','prepaid_paid','partial_paid') LIMIT 1").bind(o.name).first().catch(() => null);
  if (sent) return;
  const a = o.shippingAddress || {};
  const phone = cleanPhone(String(a.phone || o.phone || '')) || '';
  if (!phone) return;
  const total = Math.round((Number(o.totalPriceSet?.shopMoney?.amount) || 0) * 100);
  const base = { name: a.firstName || 'there', order: o.name };
  const ids = { to: phone, orderId: String(o.legacyResourceId), orderName: o.name };
  const fin = String(o.displayFinancialStatus || '').toUpperCase();
  if (partial) return fireTrigger(env, 'partial_paid', { ...ids, vars: { ...base, total: rs(paidNow), balance: rs(Math.max(0, total - paidNow)) } });
  if (fin === 'PAID' && methodOf(o) === 'prepaid') return fireTrigger(env, 'prepaid_paid', { ...ids, vars: { ...base, total: rs(total), edd: '4-7 days' } });
  return fireTrigger(env, 'cod_placed', { ...ids, vars: { ...base, total: rs(total), edd: '4-7 days', address: [a.address1, a.address2, a.city, a.province, a.zip].filter(Boolean).join(', ').replace(/\s+/g, ' ').slice(0, 200), phone: '+91 ' + phone } });
}
