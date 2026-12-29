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
export const AFTER = 4 * 3600, MAX_AGE = 72 * 3600, CANCEL_AFTER = 8 * 3600;   /* 27 Dec 2026 (owner): 8 h, was 4 */
/* v2 says "in 8 hours"; v1 ("in 4 hours") goes out only until Meta approves v2 */
export const FINAL = 'ik_order_confirm_final_v2', FINAL_OLD = 'ik_order_confirm_final_v1';

/* after: how old the order must be (the owner can ask for the reminder earlier: agent act=oc_remind_now); dry: only list */
export async function ocReminders(env, { max = 20, t = now(), after = AFTER, dry = false } = {}) {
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
      ORDER BY o.created_at LIMIT ?`).bind(t - after, t - MAX_AGE, max).all()).results || [];
  if (dry) return { dry: true, names: rows.map((o) => o.order_name) };
  const final = (await metaTemplate(env, FINAL).catch(() => null))?.status === 'APPROVED' ? FINAL : FINAL_OLD;
  let sent = 0, failed = 0;
  for (const o of rows) {
    /* mark first, so a slow send never goes out twice */
    await env.DB.prepare('UPDATE orders SET oc_reminded_at=? WHERE order_id=? AND oc_reminded_at IS NULL').bind(t, String(o.order_id)).run();
    /* 19 Dec: the final reminder (names the auto-cancel) once approved; the plain reminder until then (no auto-cancel follows it) */
    const r = await fireTrigger(env, 'order_confirm_reminder', { template: final, to: o.phone, vars: { name: (o.first_name || 'there').split(' ')[0], order: o.order_name, total: String(Math.round(Number(o.total_paise || 0) / 100)) }, orderId: o.order_id, orderName: o.order_name }).catch((e) => ({ error: e.message }));
    if (r.ok || r.deferred) sent++; else if (!r.skipped) failed++;
  }
  return { sent, failed, due: rows.length, names: rows.map((o) => o.order_name) };
}

/**
 * 19 Dec 2026 (owner; 8 hours since 27 Dec): 8 hours after the final reminder (ik_order_confirm_final_v2, which says so) with still no tap
 * of any kind, the COD order is cancelled (same steps as a customer cancel) and ik_order_autocancel_v1 tells the
 * customer, with an Order Again link. Only orders whose final reminder actually went out, 9 am to 9:30 pm IST.
 */
export async function ocAutoCancel(env, { max = 10, t = now() } = {}) {
  const { triggerConfig } = await import('./settings.js');
  if (!triggerConfig(env, 'order_autocancel').enabled) return { skipped: 'off' };
  if (!awake(t)) return { skipped: 'night' };
  const rows = (await env.DB.prepare(`SELECT o.* FROM orders o WHERE o.method='cod' AND o.status='placed' AND o.converted_at IS NULL
      AND COALESCE(o.advance_paise,0)=0 AND o.packed_at IS NULL AND o.shipped_at IS NULL AND o.order_id IS NOT NULL AND o.phone IS NOT NULL
      AND o.oc_reminded_at IS NOT NULL AND o.oc_reminded_at<? AND o.created_at>?
      AND EXISTS (SELECT 1 FROM messages m WHERE m.order_name=o.order_name AND m.direction='out' AND m.trigger='order_confirm_reminder' AND m.template IN (?,?) AND m.status IN ('sent','delivered','read'))
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.order_name=o.order_name AND m.direction='in')
      AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id=o.order_id AND LENGTH(COALESCE(s.awb,''))>0 AND COALESCE(s.status,'')<>'cancelled')
      ORDER BY o.created_at LIMIT ?`).bind(t - CANCEL_AFTER, t - MAX_AGE - 24 * 3600, FINAL, FINAL_OLD, max).all()).results || [];
  const { selfCancel } = await import('./cancel-self.js');
  const { fireTrigger } = await import('./whatsapp.js');
  let cancelled = 0, failed = 0;
  for (const o of rows) {
    try {
      const r = await selfCancel(env, o, 'auto: not confirmed in 12 h', { silent: true });
      if (r.state !== 'cancelled') { failed++; continue; }
      cancelled++;
      await fireTrigger(env, 'order_autocancel', { to: o.phone, vars: { name: (o.first_name || 'there').split(' ')[0], order: o.order_name, total: String(Math.round(Number(o.total_paise || 0) / 100)) }, orderId: o.order_id, orderName: o.order_name, force: true });
    } catch (e) { failed++; console.error('oc auto-cancel', o.order_name, e.message); }
  }
  return { cancelled, failed, due: rows.length };
}
