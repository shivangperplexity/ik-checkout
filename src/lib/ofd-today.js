/** Today's delivery run, from each parcel's own tracking scans (IST): how many went out for delivery today,
 *  how many of those were delivered, how many failed (NDR) and how many are still out. */
import { trackRaw, adaptTrack } from './shiprocket.js';

const OFD = /out\s*for\s*delivery|\bofd\b/i;

export async function ofdToday(env, { date = '' } = {}) {
  const ist = new Date(Date.now() + 19800e3).toISOString().slice(0, 10);
  const day = date || ist;
  const rows = (await env.DB.prepare(`SELECT order_name, awb, provider, courier, stage FROM shipments
    WHERE awb IS NOT NULL AND awb<>'' AND picked_at IS NOT NULL AND COALESCE(status,'')<>'cancelled' AND created_at > ?
      AND (stage IN ('ofd','ndr','in_transit') OR (stage='delivered' AND delivered_at > ?))`)
    .bind(Math.floor(Date.now() / 1000) - 25 * 86400, Math.floor(Date.now() / 1000) - 2 * 86400).all()).results;
  const out = { date: day, checked: rows.length, ofd: 0, delivered: 0, failed: 0, still_out: 0, errors: 0, failed_orders: [], out_orders: [] };
  let i = 0;
  const work = async () => {
    while (i < rows.length) {
      const r = rows[i++];
      try {
        const t = adaptTrack(await trackRaw(env, r.awb, r));
        const today = (t.history || []).filter((h) => String(h.event_time).slice(0, 10) === day);
        if (!today.some((h) => h.status_code === 'OFD' || OFD.test(h.message))) continue;
        out.ofd++;
        const last = today.slice().sort((a, b) => (a.event_time > b.event_time ? -1 : 1))[0];
        if (t.status === 'delivered' && String(t.delivered_date).slice(0, 10) === day) out.delivered++;
        else if (last && !(last.status_code === 'OFD' || OFD.test(last.message))) { out.failed++; out.failed_orders.push(r.order_name); }
        else { out.still_out++; out.out_orders.push(r.order_name); }
      } catch { out.errors++; }
    }
  };
  await Promise.all(Array.from({ length: 8 }, work));
  return { ok: true, ...out };
}
