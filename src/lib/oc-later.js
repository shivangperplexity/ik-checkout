/**
 * 27 Dec 2026 (owner): the order check (Confirm My Order) used to land in the same second as the checkout code, while
 * the shopper was still going back to the browser, so many never saw it. It now goes out one minute after the order.
 *
 * The message waits in orders.oc_later (JSON). Two things can send it, whichever comes first, never both (the row is
 * claimed): a 60 s timer in this process, and the every-minute job (/api/cron-q) if the server restarted meanwhile.
 * Nothing is sent if the order was cancelled, paid online or already answered on WhatsApp within that minute.
 */
export const DELAY = 60;
const now = () => Math.floor(Date.now() / 1000);

/** Put the message on hold and start the timer. If it can't be stored, it goes out at once as before. */
export async function confirmLater(env, fallbackKey, args, { delay = DELAY, timer = true } = {}) {
  const id = String(args.orderId || '');
  let held = null;
  try { held = await env.DB.prepare('UPDATE orders SET oc_later=? WHERE order_id=? RETURNING order_id').bind(JSON.stringify({ at: now() + delay, key: fallbackKey, args }), id).first(); } catch (e) { console.error('oc later', e.message); }
  if (!held) { const { fireOrderConfirm } = await import('./wa-oc.js'); return fireOrderConfirm(env, fallbackKey, args); }
  if (timer) setTimeout(() => { sendHeld(env, id).catch((e) => console.error('oc later send', args.orderName, e.message)); }, delay * 1000).unref?.();
  return { ok: true, later: true };
}

/** Send one held message (once). */
export async function sendHeld(env, id, { fire } = {}) {
  const o = await env.DB.prepare('SELECT order_name, status, converted_at, oc_later FROM orders WHERE order_id=? AND oc_later IS NOT NULL').bind(String(id)).first();
  if (!o) return { skipped: 'gone' };
  const mine = await env.DB.prepare('UPDATE orders SET oc_later=NULL WHERE order_id=? AND oc_later IS NOT NULL RETURNING order_id').bind(String(id)).first();
  if (!mine) return { skipped: 'gone' };
  if (o.status !== 'placed' || o.converted_at) return { skipped: 'not open' };
  if (await env.DB.prepare("SELECT 1 AS x FROM messages WHERE order_name=? AND direction='in' LIMIT 1").bind(o.order_name).first()) return { skipped: 'answered' };
  const h = JSON.parse(o.oc_later);
  const send = fire || (await import('./wa-oc.js')).fireOrderConfirm;
  return send(env, h.key, h.args);
}

/** Every minute: whatever is due and still held (a restart lost its timer). 20 s grace so the timer goes first. */
export async function heldSweep(env, { t = now(), fire } = {}) {
  const rows = (await env.DB.prepare('SELECT order_id, oc_later FROM orders WHERE oc_later IS NOT NULL AND created_at>? LIMIT 20').bind(t - 3 * 3600).all()).results || [];
  let sent = 0;
  for (const r of rows) {
    let at = 0; try { at = Number(JSON.parse(r.oc_later).at) || 0; } catch { /* due */ }
    if (at + 20 > t) continue;
    try { if ((await sendHeld(env, r.order_id, { fire })).ok) sent++; } catch (e) { console.error('oc held', r.order_id, e.message); }
  }
  return { sent, held: rows.length };
}
