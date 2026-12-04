/**
 * Build 090: JSON API behind the store page inkkulture.in/pages/my-order (the WhatsApp "Edit address" link now opens
 * the store page instead of our plain backend form). Same signed link (o + s) as /api/wa/addr.
 *   GET  /api/my-order?o=&s=            -> order summary, current address, can_edit, can_cancel
 *   POST /api/my-order?o=&s=  {action:'address', address:{name,address1,address2,pincode,city,state}}
 *   POST /api/my-order?o=&s=  {action:'cancel'}
 * Body is sent as text/plain JSON so the browser needs no CORS preflight.
 */
import { verifyAddr, linkShapeOk } from './wa-token.js';
import { withSettings } from './settings.js';
import { orderDetail, applySwaps } from './shopify.js';
import { canEdit, handleAddr } from './wa-address.js';
import { STATE_CODES } from './util.js';

const ORIGINS = /^https:\/\/(www\.)?inkkulture\.in$|^https:\/\/[a-z0-9-]+\.myshopify\.com$/;

function out(req, body, status = 200) {
  const o = req.headers.get('origin') || '';
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store',
    ...(ORIGINS.test(o) ? { 'access-control-allow-origin': o, vary: 'origin' } : {}) } });
}

async function summary(env, orderId, row) {
  const o = await orderDetail(env, orderId);
  const ce = await canEdit(env, o, orderId);
  const a = o?.shippingAddress || {};
  const cancelled = row.status === 'cancelled' || !!o?.cancelledAt;
  return {
    ok: true, order_name: row.order_name, phone: String(row.phone || '').replace(/^(\d{2})\d{5}/, '$1•••••'),
    method: row.method, paid: row.status === 'paid' || !!row.converted_at, cancelled, packed: !!row.packed_at,
    total: Number(o?.totalPriceSet?.shopMoney?.amount || 0),
    items: (await applySwaps(env, orderId, (o?.lineItems?.nodes || []).map((l) => ({ title: l.title, quantity: l.quantity, variantTitle: l.variantTitle || '', image: l.image?.url || '' }))))
      .map((l) => ({ title: l.title, qty: l.quantity, variant: l.variantTitle || '', image: l.image || '' })),
    address: { name: a.name || '', address1: a.address1 || '', address2: a.address2 || '', pincode: a.zip || '', city: a.city || '', state: a.province || '' },
    can_edit: !cancelled && ce.ok, can_cancel: !cancelled && !row.packed_at && ce.ok,
    states: [...new Set(Object.keys(STATE_CODES || {}))].map((k) => k.replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bAnd\b/g, 'and')),
  };
}

export async function handleMyOrder(req, env0) {
  const url = new URL(req.url);
  const orderId = String(url.searchParams.get('o') || ''), sig = String(url.searchParams.get('s') || '');
  if (!linkShapeOk(orderId, sig) || !(await verifyAddr(env0, orderId, sig))) return out(req, { ok: false, error: 'This link is not valid. Please use the link from your WhatsApp message.' }, 403);
  const env = await withSettings(env0);
  const row = await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(orderId).first();
  if (!row) return out(req, { ok: false, error: 'Order not found.' }, 404);
  try {
    if (req.method !== 'POST') return out(req, await summary(env, orderId, row));
    let b = {}; try { b = JSON.parse(await req.text()); } catch { b = {}; }
    if (b.action === 'cancel') {
      const { selfCancel } = await import('./cancel-self.js');
      const r = await selfCancel(env, row, 'order-page');
      const fresh = await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(orderId).first();
      return out(req, { ...(await summary(env, orderId, fresh)), result: r.state, message: r.message });
    }
    if (b.action === 'address') {
      const a = b.address || {};
      const form = new URLSearchParams({ name: a.name || '', address1: a.address1 || '', address2: a.address2 || '', pincode: a.pincode || '', city: a.city || '', state: a.state || '' });
      /* the existing form handler does the validation, the courier rebooking and the WhatsApp confirmation */
      const res = await handleAddr(new Request(`${url.origin}/api/wa/addr?o=${orderId}&s=${sig}`, { method: 'POST', body: form.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } }), env0);
      const html = await res.text();
      const okSaved = /Address updated/.test(html);
      const err = okSaved ? '' : ((html.match(/<p class="err">([^<]+)<\/p>/) || [])[1] || (/being saved/.test(html) ? 'Your address is being saved, please wait a minute.' : 'Could not save the address. Please check the details and try again.'));
      return out(req, { ...(await summary(env, orderId, row)), result: okSaved ? 'saved' : 'error', message: okSaved ? 'Address updated. We have sent you a confirmation on WhatsApp.' : err.replace(/&amp;/g, '&').replace(/&#39;/g, "'") });
    }
    return out(req, { ok: false, error: 'Unknown action' }, 400);
  } catch (e) {
    console.error('my-order', orderId, e.message);
    return out(req, { ok: false, error: 'Something went wrong. Please try again in a minute.' }, 500);
  }
}
