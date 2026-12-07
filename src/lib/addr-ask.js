/**
 * Incomplete address (Dec 2026, owner's rules):
 *  - Edit: the admin edits the shipping address from To ship / the packing screen (adminEditAddress). Booked but not
 *    picked up yet: the booking is stopped, the address changed and the parcel booked again, as the customer form does.
 *  - Ask: "Ask for complete address" sends the customer a WhatsApp asking them to type the full address IN THE CHAT
 *    (no form, no link). Nothing is parsed or saved automatically: the owner reads the reply and edits it himself.
 *  - Reply: the next message from that number after an ask marks the order "address replied" (dashboard badge +
 *    Shopify tag address-replied), and the customer gets a short "got it". The reply text is kept on the order.
 */
import { orderDetail, addTags, gql } from './shopify.js';
import { stateCode } from './util.js';

const now = () => Math.floor(Date.now() / 1000);
const gidOf = (id) => `gid://shopify/Order/${id}`;
export const ASK_TAG = 'address-incomplete-asked';
export const REPLY_TAG = 'address-replied';
const WINDOW = 7 * 86400;   /* a reply counts up to 7 days after the ask */

export async function ensureCols(env) {
  for (const c of ['addr_ask_at BIGINT', 'addr_reply_at BIGINT', 'addr_reply TEXT'])
    await env.DB.prepare(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ${c}`).run().catch(() => {});
}

export async function addrStatus(env, id) {
  await ensureCols(env);
  const r = await env.DB.prepare('SELECT addr_ask_at, addr_reply_at, addr_reply FROM orders WHERE order_id=?').bind(String(id)).first().catch(() => null);
  return { asked_at: Number(r?.addr_ask_at) || null, replied_at: Number(r?.addr_reply_at) || null, reply: r?.addr_reply || '' };
}

/** { id: 'asked' | 'replied' } for orders asked in the last 7 days (badges on the order list). */
export async function addrFlags(env) {
  await ensureCols(env);
  const rows = (await env.DB.prepare('SELECT order_id, addr_reply_at FROM orders WHERE addr_ask_at>?').bind(now() - WINDOW).all().catch(() => ({ results: [] }))).results || [];
  return Object.fromEntries(rows.map((r) => [String(r.order_id), r.addr_reply_at ? 'replied' : 'asked']));
}

/** Send the "your address is incomplete, type it here" message. Template first (works outside the 24 h window);
    inside the window plain text works too, so that is the fallback while the template waits for approval. */
export async function askAddress(env, id) {
  await ensureCols(env);
  const o = await env.DB.prepare('SELECT order_id, order_name, phone, first_name, status FROM orders WHERE order_id=?').bind(String(id)).first();
  if (!o) throw new Error('Order not found');
  if (o.status === 'cancelled') throw new Error('Order is cancelled');
  if (!o.phone) throw new Error('No phone number on this order');
  const { fireTrigger, sendText } = await import('./whatsapp.js');
  const name = o.first_name || 'there';
  /* Interakt can't send named templates: its {{1}} copy must be approved first (refreshed here once) */
  const I = await import('./interakt.js');
  const { triggerConfig } = await import('./settings.js');
  const tname = triggerConfig(env, 'addr_ask').name;
  let ready = !/_v1$/.test(tname) || I.aliasReady('address_incomplete_v1');   /* v2 is numbered: no copy needed */
  if (!ready) {
    try { const { action } = await import('./admin.js'); await action('wa_clone_positional')(env, { only: ['address_incomplete_v1'] }); const { withSettings } = await import('./settings.js'); await withSettings(env); } catch { /* falls back below */ }
    ready = I.aliasReady('address_incomplete_v1');
  }
  let r = ready ? await fireTrigger(env, 'addr_ask', { to: o.phone, vars: { name, order: o.order_name }, orderId: String(id), orderName: o.order_name, force: true }) : { ok: false, error: 'The WhatsApp template is still waiting for approval (usually a few minutes). Try again shortly.' };
  let via = 'template';
  if (!r.ok) {
    const t = await sendText(env, '91' + o.phone, `Hi ${name}, the delivery address on your Ink Kulture order ${o.order_name} is incomplete, so the courier may not be able to deliver it.\n\nPlease reply here in this chat with your full address: house / flat no, building, street, area, landmark, city and PIN code.`);
    if (!t.ok) throw new Error(r.error || r.skipped || t.error || 'WhatsApp did not send');
    r = t; via = 'text';
  }
  await env.DB.prepare('UPDATE orders SET addr_ask_at=?, addr_reply_at=NULL, addr_reply=NULL WHERE order_id=?').bind(now(), String(id)).run();
  await addTags(env, gidOf(id), [ASK_TAG]).catch(() => {});
  return { ok: true, via };
}

/** processInbound: a message from someone we asked. Returns true when it was taken as the address reply. */
export async function markAddressReply(env, phone, text) {
  if (!env.DB || !phone) return false;
  await ensureCols(env);
  const o = await env.DB.prepare("SELECT order_id, order_name FROM orders WHERE phone=? AND addr_ask_at>? AND addr_reply_at IS NULL AND COALESCE(status,'')<>'cancelled' ORDER BY addr_ask_at DESC LIMIT 1")
    .bind(String(phone).slice(-10), now() - WINDOW).first().catch(() => null);
  if (!o) return false;
  await env.DB.prepare('UPDATE orders SET addr_reply_at=?, addr_reply=? WHERE order_id=?').bind(now(), String(text || '').slice(0, 1000), String(o.order_id)).run();
  await addTags(env, gidOf(o.order_id), [REPLY_TAG]).catch(() => {});
  const { sendText } = await import('./whatsapp.js');
  await sendText(env, '91' + String(phone).slice(-10), `Thank you! We have got your address for order ${o.order_name}. Our team will update it and ship your order.`).catch(() => {});
  return true;
}

/** Admin edit of the shipping address. v: { name, address1, address2, city, state, pincode } */
export async function adminEditAddress(env, id, v0) {
  const { validate, canEdit } = await import('./wa-address.js');
  const s = (x, n) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const v = { name: s(v0.name, 80), address1: s(v0.address1, 120), address2: s(v0.address2, 120), pincode: s(v0.pincode, 6), city: s(v0.city, 60), state: s(v0.state, 60) };
  const err = validate(v);
  if (err) throw new Error(err);
  const row = await env.DB.prepare('SELECT order_id, order_name, phone FROM orders WHERE order_id=?').bind(String(id)).first();
  if (!row) throw new Error('Order not found');
  const o = await orderDetail(env, String(id));
  const ce = await canEdit(env, o, String(id));
  if (!ce.ok) throw new Error(ce.why === 'cancelled' ? 'Order is cancelled' : 'Already picked up by the courier: change it with the courier');
  let redo = '';
  if (ce.rec) {
    const { stopShipment } = await import('./ship-cancel.js');
    const st = await stopShipment(env, String(id), 'Address fix: address edited in the dashboard, booking again');
    if (st.state === 'picked') throw new Error('The courier has just picked it up');
    if (st.state === 'error') throw new Error('Could not cancel the courier booking: ' + (st.note || 'try again'));
    redo = ce.rec.provider === 'shipprime' ? 'shipprime' : 'shiprocket';
  }
  const a = o.shippingAddress || {};
  const [firstName, ...rest] = v.name.split(' ');
  const addr = { firstName, lastName: rest.join(' '), address1: v.address1, address2: v.address2, city: v.city, provinceCode: stateCode(v.state), zip: v.pincode, countryCode: 'IN', phone: a.phone || '+91' + row.phone };
  const d = await gql(env, 'mutation($input:OrderInput!){ orderUpdate(input:$input){ order{ id shippingAddress{ name address1 address2 city province zip } } userErrors{ field message } } }', { input: { id: gidOf(id), shippingAddress: addr } });
  const ue = d.orderUpdate?.userErrors || [];
  if (ue.length) {
    if (redo) { try { const { rebookAfterFix } = await import('./addr-fix.js'); await rebookAfterFix(env, String(id), redo); } catch { /* best effort */ } }
    throw new Error(ue.map((x) => x.message).join('; '));
  }
  await addTags(env, gidOf(id), ['address-edited-by-admin']).catch(() => {});
  await env.DB.prepare('UPDATE orders SET city=?, state_code=?, pincode=? WHERE order_id=?').bind(v.city, stateCode(v.state), v.pincode, String(id)).run().catch(() => {});
  let rebooked = null;
  if (redo) { try { const { rebookAfterFix } = await import('./addr-fix.js'); const r = await rebookAfterFix(env, String(id), redo); rebooked = r?.shipment?.awb ? { awb: r.shipment.awb, courier: r.shipment.courier || '' } : { error: r?.error || 'booking again failed' }; } catch (e) { rebooked = { error: String(e.message || e) }; } }
  return { ok: true, address: d.orderUpdate.order.shippingAddress, rebooked };
}
