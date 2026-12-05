/** Today's delivery run, from each parcel's own tracking scans (IST): how many went out for delivery today,
 *  how many of those were delivered, how many failed (NDR) and how many are still out. */
import { trackRaw, adaptTrack } from './shiprocket.js';

const OFD = /out\s*for\s*delivery|\bofd\b/i;

/** Fake-attempt escalation for Shiprocket NDRs: a re-attempt request carrying a formal complaint note (Shiprocket's
 *  API has no separate "escalate" call; the note reaches the courier with the re-attempt). b = { orders: ['#2749'], note } */
export async function escalateFake(env, { orders = [], note = '' } = {}) {
  const { ndrAction } = await import('./shiprocket.js');
  const out = [];
  for (const o of orders) {
    const name = '#' + String(o).replace(/^#/, '');
    const r = await env.DB.prepare("SELECT s.awb, s.courier, s.provider, o.phone FROM shipments s JOIN orders o ON o.order_id=s.order_id WHERE o.order_name=? AND s.awb IS NOT NULL ORDER BY s.created_at DESC LIMIT 1").bind(name).first();
    if (!r) { out.push({ order: name, ok: false, error: 'no shipment' }); continue; }
    const comments = (note || 'FAKE ATTEMPT COMPLAINT: customer was available and wants delivery, but no call was received and the parcel was marked "Consignee Unavailable". Please call the customer before arriving and deliver. Escalate to hub manager.').slice(0, 250);
    try { const j = await ndrAction(env, { awb: r.awb, action: 're-attempt', comments, phone: r.phone || undefined }); out.push({ order: name, awb: r.awb, courier: r.courier, ok: true, date: j.deferred_date }); }
    catch (e) { out.push({ order: name, awb: r.awb, courier: r.courier, ok: false, error: String(e.message || e).slice(0, 160) }); }
  }
  return { ok: true, results: out };
}

/** Inbound WhatsApp messages from the customers of these orders in the last `days` days. b = { orders: ['#2816'], days } */
export async function inboundFor(env, { orders = [], days = 3 } = {}) {
  const names = orders.map((n) => '#' + String(n).replace(/^#/, ''));
  if (!names.length) return { ok: true, msgs: [] };
  const ph = (await env.DB.prepare(`SELECT order_name, phone FROM orders WHERE order_name IN (${names.map(() => '?').join(',')})`).bind(...names).all()).results;
  const byPhone = new Map(ph.map((r) => [String(r.phone), r.order_name]));
  if (!byPhone.size) return { ok: true, msgs: [] };
  const keys = [...byPhone.keys()];
  const rows = (await env.DB.prepare(`SELECT ts, phone, preview, trigger FROM messages WHERE direction='in' AND ts>? AND (${keys.map(() => "phone LIKE ?").join(' OR ')}) ORDER BY ts`)
    .bind(Math.floor(Date.now() / 1000) - days * 86400, ...keys.map((k) => '%' + k)).all()).results;
  return { ok: true, msgs: rows.map((r) => ({ order: byPhone.get(String(r.phone).slice(-10)) || '', at: new Date((Number(r.ts) + 19800) * 1000).toISOString().slice(5, 16).replace('T', ' '), text: String(r.preview || '').slice(0, 200) })) };
}

export async function ofdToday(env, { date = '' } = {}) {
  const ist = new Date(Date.now() + 19800e3).toISOString().slice(0, 10);
  const day = date || ist;
  const rows = (await env.DB.prepare(`SELECT order_name, awb, provider, courier, stage FROM shipments
    WHERE awb IS NOT NULL AND awb<>'' AND picked_at IS NOT NULL AND COALESCE(status,'')<>'cancelled' AND created_at > ?
      AND (stage IN ('ofd','ndr','transit','in_transit') OR (stage='delivered' AND delivered_at > ?))`)
    .bind(Math.floor(Date.now() / 1000) - 25 * 86400, Math.floor(Date.now() / 1000) - 2 * 86400).all()).results;
  const out = { date: day, checked: rows.length, ofd: 0, delivered: 0, failed: 0, still_out: 0, errors: 0, failed_orders: [], out_orders: [], ofd_orders: [] };
  let i = 0;
  const work = async () => {
    while (i < rows.length) {
      const r = rows[i++];
      try {
        const t = adaptTrack(await trackRaw(env, r.awb, r));
        const today = (t.history || []).filter((h) => String(h.event_time).slice(0, 10) === day);
        if (!today.some((h) => h.status_code === 'OFD' || OFD.test(h.message))) continue;
        out.ofd++; out.ofd_orders.push(r.order_name);
        const last = today.slice().sort((a, b) => (a.event_time > b.event_time ? -1 : 1))[0];
        if (t.status === 'delivered' && String(t.delivered_date).slice(0, 10) === day) out.delivered++;
        else if (last && !(last.status_code === 'OFD' || OFD.test(last.message))) { out.failed++; out.failed_orders.push(`${r.order_name} | ${r.courier || r.provider} | ${String(last.event_time).slice(11, 16)} | ${last.message}`); }
        else { out.still_out++; out.out_orders.push(r.order_name); }
      } catch { out.errors++; }
    }
  };
  await Promise.all(Array.from({ length: 8 }, work));
  /* did each of today's out-for-delivery parcels get the "Out for delivery" WhatsApp (trigger ship_ofd) today? */
  const names = [...out.ofd_orders];
  if (names.length) {
    const t0 = Math.floor(Date.parse(day + 'T00:00:00+05:30') / 1000);
    const msgs = (await env.DB.prepare(`SELECT order_name, status, error FROM messages WHERE direction='out' AND trigger='ship_ofd' AND ts>=? AND order_name IN (${names.map(() => '?').join(',')})`)
      .bind(t0, ...names).all()).results;
    const sent = new Map(); for (const m of msgs) if (!sent.has(m.order_name) || !/fail|error/i.test(m.status)) sent.set(m.order_name, m);
    out.msg_sent = names.filter((n) => sent.has(n) && !/fail|error/i.test(sent.get(n).status));
    out.msg_failed = names.filter((n) => sent.has(n) && /fail|error/i.test(sent.get(n).status)).map((n) => `${n}: ${sent.get(n).error || sent.get(n).status}`);
    out.msg_missing = names.filter((n) => !sent.has(n));
  }
  return { ok: true, ...out };
}
