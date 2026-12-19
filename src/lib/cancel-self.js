/**
 * Customer self-cancel (Build 090): the customer types "cancel" on WhatsApp, or taps Cancel on the order page
 * (inkkulture.in/pages/my-order). Allowed while the parcel is not packed yet and the courier has not picked it up:
 *  - COD: cancelled on the spot (Shiprocket booking stopped first, Shopify order cancelled, restocked) + confirmation.
 *  - Prepaid: not auto-cancelled (money has to go back): tagged cancel-requested, owner sees it, customer is told.
 * Packed / picked up: the customer is told it is already on its way.
 */
import { addTags, removeTags, cancelOrder } from './shopify.js';
import { sendText, logMsg } from './whatsapp.js';
import { stopShipment } from './ship-cancel.js';

const now = () => Math.floor(Date.now() / 1000);
const gidOf = (id) => `gid://shopify/Order/${id}`;

/** The order a typed "cancel" means: that number's newest order from the last 7 days that is still open. */
export async function latestOpenOrder(env, phone) {
  return env.DB.prepare("SELECT * FROM orders WHERE phone=? AND status IN ('placed','paid') AND created_at>? ORDER BY created_at DESC LIMIT 1")
    .bind(String(phone), now() - 7 * 86400).first();
}

/** { state: 'cancelled' | 'requested' | 'packed' | 'shipped' | 'already' , message } — also sends the WhatsApp message. */
export async function selfCancel(env, row, via = 'whatsapp', { silent = false } = {}) {
  const to = '91' + row.phone;
  const say = async (state, message) => {
    if (silent) return { state, message };
    await sendText(env, to, message).catch(() => {});
    await logMsg(env, { direction: 'out', phone: row.phone, trigger: 'self-cancel', status: state, orderName: row.order_name, preview: message.slice(0, 120) }).catch(() => {});
    return { state, message };
  };
  if (row.status === 'cancelled') return say('already', `Order ${row.order_name} is already cancelled.`);
  if (row.packed_at) return say('packed', `Order ${row.order_name} has already been packed and is about to ship, so it can't be cancelled now. If you don't want it, you can simply refuse the parcel at delivery.`);
  const gid = gidOf(row.order_id);
  if (row.method !== 'cod' || row.status === 'paid' || row.converted_at) {
    await addTags(env, gid, ['cancel-requested']).catch(() => {});
    await env.DB.prepare('UPDATE orders SET flagged_at=? WHERE order_id=?').bind(now(), row.order_id).run().catch(() => {});
    return say('requested', `We've received your cancellation request for order ${row.order_name}. Since it was paid online, our team will cancel it and refund the amount to your original payment method within 5-7 working days.`);
  }
  const claim = await env.DB.prepare("UPDATE orders SET status='cancelled' WHERE order_id=? AND status='placed' AND packed_at IS NULL RETURNING order_id").bind(row.order_id).first();
  if (!claim) return say('already', `Order ${row.order_name} can't be cancelled right now. Our team will message you shortly.`);
  const undo = () => env.DB.prepare("UPDATE orders SET status='placed' WHERE order_id=?").bind(row.order_id).run();
  const stop = await stopShipment(env, row.order_id, `Customer cancelled (${via})`);
  if (stop.state === 'picked') { await undo(); return say('shipped', `Order ${row.order_name} has already been picked up by the courier, so it can't be cancelled now. You can refuse the parcel at delivery.`); }
  try { await cancelOrder(env, gid, `Customer cancelled (${via})`); }
  catch (e) { if (stop.state !== 'error') { await undo(); throw e; } }
  await removeTags(env, gid, ['cod-unconfirmed']).catch(() => {});
  await addTags(env, gid, ['cod-cancelled-by-customer']).catch(() => {});
  return say('cancelled', `✅ Order ${row.order_name} has been cancelled as you asked. You won't be charged anything.\n\nChanged your mind? Order again anytime at inkkulture.in`);
}
