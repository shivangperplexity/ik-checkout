/**
 * 15 Dec 2026 (owner): a COD order whose customer has not tapped anything on the order check (ik_order_confirm_v1)
 * within 4 hours gets one reminder (ik_order_confirm_reminder_v1) with the same Confirm / Edit Address / Cancel
 * buttons. Once per order (orders.oc_reminded_at), only 9 am to 9:30 pm IST (a night order gets it in the morning),
 * only for orders up to 3 days old, never for confirmed, cancelled, paid, packed or booked orders, and only once Meta
 * has approved the template. orders.confirmed_at is set at checkout for every COD order, so "not confirmed" means
 * no tap of any kind on WhatsApp (no inbound message for the order).
 */
import { awake } from './cod-warning.js';
const now = () => Math.floor(Date.now() / 1000);
export const AFTER = 4 * 3600, MAX_AGE = 72 * 3600;

export async function ocReminders(env, { max = 20, t = now() } = {}) {
  const { triggerConfig } = await import('./settings.js');
  const cfg = triggerConfig(env, 'order_confirm_reminder');
  if (!cfg.enabled) return { skipped: 'off' };
  if (!awake(t)) return { skipped: 'night' };
  const { fireTrigger, metaTemplate } = await import('./whatsapp.js');
  if ((await metaTemplate(env, cfg.name).catch(() => null))?.status !== 'APPROVED') return { skipped: 'template not approved' };
  const rows = (await env.DB.prepare(`SELECT o.* FROM orders o WHERE o.method='cod' AND o.status='placed' AND o.converted_at IS NULL
      AND COALESCE(o.advance_paise,0)=0 AND o.packed_at IS NULL AND o.shipped_at IS NULL AND o.oc_reminded_at IS NULL AND o.order_id IS NOT NULL AND o.phone IS NOT NULL
      AND o.created_at<? AND o.created_at>?
      AND EXISTS (SELECT 1 FROM messages m WHERE m.order_name=o.order_name AND m.direction='out' AND m.trigger='order_confirm' AND m.status IN ('sent','delivered','read'))
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.order_name=o.order_name AND m.direction='in')
      AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id=o.order_id AND LENGTH(COALESCE(s.awb,''))>0 AND COALESCE(s.status,'')<>'cancelled')
      ORDER BY o.created_at LIMIT ?`).bind(t - AFTER, t - MAX_AGE, max).all()).results || [];
  let sent = 0, failed = 0;
  for (const o of rows) {
    /* mark first, so a slow send never goes out twice */
    await env.DB.prepare('UPDATE orders SET oc_reminded_at=? WHERE order_id=? AND oc_reminded_at IS NULL').bind(t, String(o.order_id)).run();
    const r = await fireTrigger(env, 'order_confirm_reminder', { to: o.phone, vars: { name: (o.first_name || 'there').split(' ')[0], order: o.order_name, total: String(Math.round(Number(o.total_paise || 0) / 100)) }, orderId: o.order_id, orderName: o.order_name }).catch((e) => ({ error: e.message }));
    if (r.ok || r.deferred) sent++; else if (!r.skipped) failed++;
  }
  return { sent, failed, due: rows.length };
}
