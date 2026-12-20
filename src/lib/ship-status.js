// src/lib/ship-status.js — where every Shiprocket parcel is, and the controls for it.
//
// Shiprocket's status *text* ("PICKUP SCHEDULED", "PICKUP EXCEPTION", "OUT FOR DELIVERY" ...) is mapped to a stage.
// The numeric status ids differ between Shiprocket's own docs, so they are not relied on.
//
//   pickup_pending  AWB made, waiting for the courier (scheduled / queued / rescheduled / out for pickup)
//   pickup_failed   the courier came or should have come and did not collect (pickup exception / error / cancelled)
//   transit         picked up and moving        ofd   out for delivery        ndr   delivery attempt failed
//   delivered       delivered                   rto   coming back / returned  lost  lost / damaged / destroyed
//   cancelled       shipment cancelled
//
// Refreshed on the 5-minute cron (own schedule, independent of the WhatsApp updates), and on demand from the
// Shipments tab. Nothing about the customer's address is stored.

import { sr, srTrack, trackRaw } from './shiprocket.js';
import { stageOf, summarize, attemptsOf } from './sr-scan.js';
import { cancelFulfilmentsFor } from './shopify.js';
import { mailStage } from './ship-mail.js';

const now = () => Math.floor(Date.now() / 1000);
/** '2026-10-14 15:30:00' (IST) -> epoch seconds, or 0 */
const istTs = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(v || '')); return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000) - 19800 : 0; };
export const STAGES = ['pickup_pending', 'pickup_failed', 'transit', 'ofd', 'ndr', 'delivered', 'rto', 'lost', 'cancelled'];
export const FINAL = ['delivered', 'rto_done', 'cancelled', 'lost'];

export { stageOf };
export const LABEL = { pickup_pending: 'Pickup pending', pickup_failed: 'Pickup failed', transit: 'In transit', ofd: 'Out for delivery', ndr: 'NDR', delivered: 'Delivered', rto: 'RTO', lost: 'Lost / damaged', cancelled: 'Cancelled' };

/** Where a booking is, read like Shiprocket's tracking page (lib/sr-scan.js); before the first scan, from the Shiprocket order. */
async function srStatus(env, rec, raw = null, { strict = false } = {}) {
  let sum = null, trackError = null;
  try { sum = summarize(raw || await trackRaw(env, rec.awb, rec)); } catch (e) { trackError = e; /* no scans yet or tracking down */ }
  if (sum && (sum.current || sum.scans.length)) {
    const text = [sum.current, sum.newest && sum.newest.toLowerCase() !== sum.current.toLowerCase() ? sum.newest : ''].filter(Boolean).join(' · ');
    const at = attemptsOf(sum.scans);
    return { stage: sum.stage, picked: sum.picked, text, edd: sum.edd, pickedTs: istTs(sum.pickedAt), lastTs: istTs(sum.newestAt), attempts: at.attempts, attemptNotes: at.reasons.join(' | ') };
  }
  if (rec.sr_order_id && rec.provider !== 'shipprime') {
    try {
      const o = await sr(env, 'GET', `orders/show/${encodeURIComponent(rec.sr_order_id)}`);
      const d = o?.data || {}, sh = Array.isArray(d.shipments) ? d.shipments[0] || {} : d.shipments || {};
      const text = String(sh.status || d.status || '');
      if (text) { const st = stageOf(text); return { stage: st, picked: !['pickup_pending', 'pickup_failed', 'cancelled'].includes(st), text, edd: sum?.edd || '' }; }
    } catch { /* keep unknown */ }
  }
  if (strict && trackError) throw trackError;
  return null;
}

const istDay = (ts) => new Date((ts + 19800) * 1000).toISOString().slice(0, 10);
/**
 * A ShipPrime parcel that tracking still calls "out for delivery" but that did not get delivered. ShipPrime leaves a
 * failed Delhivery attempt at OUT_FOR_DELIVERY, so: (a) its Manage NDR list reported a failed attempt at or after the
 * latest tracking event (lib/sp-ndr.js syncNdrStages), or (b) the out-for-delivery scan is from an earlier IST day
 * (couriers deliver or fail the same day). A re-attempt brings a newer OFD event, which shows as OFD again. Pure.
 */
export function staleOfd(rec, s, t = Math.floor(Date.now() / 1000)) {
  if (s.stage !== 'ofd' || rec.provider !== 'shipprime') return false;
  const last = Number(s.lastTs) || 0, ndrAt = Number(rec.sp_ndr_at) || 0;
  if (ndrAt && ndrAt >= last - 60) return true;
  return !!last && istDay(last) < istDay(t);
}

/** Refresh one shipment row; returns the new stage. Also keeps things consistent if it was cancelled inside Shiprocket. */
export async function refreshShipment(env, rec, raw = null, options = {}) {
  const s = await srStatus(env, rec, raw, options);
  const t = now();
  if (!s) {
    // A successful HTTP request with an empty tracking payload is not a successful manual sync.
    if (options.strict) throw new Error('Carrier returned no usable tracking status for AWB ' + rec.awb);
    await env.DB.prepare('UPDATE shipments SET tracked_at=? WHERE order_id=?').bind(t, String(rec.order_id)).run();
    return rec.stage || 'pickup_pending';
  }
  // Couriers occasionally return an older scan: never move a final parcel back to an in-flight count.
  if (['delivered', 'rto', 'lost', 'cancelled'].includes(rec.stage) && !['delivered', 'rto', 'lost', 'cancelled'].includes(s.stage)) {
    await env.DB.prepare('UPDATE shipments SET tracked_at=? WHERE order_id=?').bind(t, String(rec.order_id)).run();
    return rec.stage;
  }
  const stage = staleOfd(rec, s, t) ? 'ndr' : s.stage, picked = s.picked;
  if (stage !== s.stage) s.text = `Not delivered${rec.sp_ndr_reason ? ' - ' + rec.sp_ndr_reason : ''} (courier still shows Out for delivery)`;
  await env.DB.prepare(`UPDATE shipments SET stage=?, sr_status=?, tracked_at=?, edd=COALESCE(NULLIF(?::text,''), edd),
      picked_at=CASE WHEN ?::boolean AND picked_at IS NULL THEN ?::bigint ELSE picked_at END,
      delivered_at=CASE WHEN ?::text='delivered' AND delivered_at IS NULL THEN ?::bigint ELSE delivered_at END,
      rto=CASE WHEN ?::text='rto' THEN TRUE ELSE rto END,
      attempts=NULLIF(GREATEST(COALESCE(attempts,0), COALESCE(?::int,0)),0), attempt_notes=COALESCE(NULLIF(?::text,''), attempt_notes) WHERE order_id=?`)
    .bind(stage, s.text.slice(0, 160), t, s.edd, picked, Math.min(t, s.pickedTs || t), stage, Math.min(t, s.lastTs || t), stage, s.attempts ?? null, String(s.attemptNotes || '').slice(0, 400), String(rec.order_id)).run();
  /* tracking email: Shopify's own notification when the stage moves (once per stage) */
  if (stage !== rec.stage) await mailStage(env, rec, stage);
  if (stage !== rec.stage) { const { ownerShipAlert } = await import('./owner-alert.js'); await ownerShipAlert(env, rec, stage, s.text); }
  /* cancelled in the Shiprocket panel: show it as cancelled here too and free the order to be shipped again */
  if (stage === 'cancelled' && rec.status !== 'cancelled') {
    await env.DB.prepare("UPDATE shipments SET status='cancelled', cancel_state=COALESCE(cancel_state,'cancelled'), cancel_note=COALESCE(cancel_note,?), updated_at=? WHERE order_id=?").bind(rec.provider === 'shipprime' ? 'Cancelled in ShipPrime' : 'Cancelled in Shiprocket', t, String(rec.order_id)).run();
    await env.DB.prepare('UPDATE orders SET shipped_at=NULL, tracking=NULL WHERE order_id=?').bind(String(rec.order_id)).run();
    await cancelFulfilmentsFor(env, String(rec.order_id), rec.awb).catch(() => {});
  }
  return stage;
}

/** Cron: refresh live parcels not checked for a while; pickup-stage ones more often. */
/**
 * 20 Dec 2026 (owner): "Sync all" on its own, every minute (cron-q). Only live parcels (pickup pending / failed, in
 * transit, out for delivery, NDR); delivered, RTO, lost and cancelled are final and skipped (the 5-minute cron still
 * follows RTOs home). The ones checked longest ago go first, a batch per minute, so every live parcel is re-read every
 * few minutes without flooding the courier APIs.
 */
export async function syncLive(env, { max = 40 } = {}) {
  const t = now();
  const rows = (await env.DB.prepare(`SELECT * FROM shipments WHERE awb IS NOT NULL AND awb<>'' AND COALESCE(status,'')<>'cancelled'
      AND COALESCE(stage,'pickup_pending') IN ('pickup_pending','pickup_failed','transit','ofd','ndr') AND NOT COALESCE(rto,false)
      AND created_at > ? AND COALESCE(tracked_at,0) < ?
      ORDER BY COALESCE(tracked_at,0) LIMIT ${Math.max(1, Math.min(60, max))}`).bind(t - 45 * 86400, t - 120).all()).results || [];
  let n = 0, cursor = 0;
  const started = Date.now();
  await Promise.all(Array.from({ length: Math.min(6, rows.length) }, async () => {
    while (cursor < rows.length && Date.now() - started < 40000) {
      const r = rows[cursor++];
      try { await refreshShipment(env, r); n++; } catch (e) { console.error('sync', r.order_id, e.message); }
    }
  }));
  return { synced: n, due: rows.length };
}

export async function refreshDue(env, { max = 25 } = {}) {
  const t = now();
  const rows = (await env.DB.prepare(`SELECT * FROM shipments WHERE awb IS NOT NULL AND awb<>'' AND COALESCE(status,'')<>'cancelled'
      AND COALESCE(stage,'') NOT IN ('delivered','lost','cancelled') AND created_at > ?
      AND COALESCE(tracked_at,0) < (CASE WHEN COALESCE(stage,'pickup_pending') IN ('pickup_pending','pickup_failed','ofd','ndr')
        OR (stage='transit' AND COALESCE(NULLIF(LEFT(edd,10),''),'9999') <= ?::text) THEN ?::bigint ELSE ?::bigint END)
      ORDER BY COALESCE(tracked_at,0) LIMIT ${Math.max(1, Math.min(60, max))}`).bind(t - 45 * 86400, istDay(t), t - 15 * 60, t - 45 * 60).all()).results;
  /* RTO / NDR rows whose delivery-attempt count was never read (any age): fill them in, a few per run */
  const missing = (await env.DB.prepare(`SELECT * FROM shipments WHERE awb IS NOT NULL AND awb<>'' AND COALESCE(status,'')<>'cancelled'
      AND (stage IN ('rto','ndr') OR COALESCE(rto,false)) AND attempts IS NULL ORDER BY created_at DESC LIMIT 10`).all()).results;
  const seen = new Set(rows.map((r) => r.order_id));
  for (const r of missing) if (!seen.has(r.order_id)) rows.push(r);
  // Bounded async worker pool: process I/O-bound courier tracking concurrently without API flooding.
  let n = 0, cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, async () => {
    while (cursor < rows.length) {
      const r = rows[cursor++];
      try { await refreshShipment(env, r); n++; }
      catch (e) { console.error('refresh', r.order_id, e.message); }
    }
  }));
  return { refreshed: n };
}

/** Ask the courier to come (again) for these shipments. date: optional 'YYYY-MM-DD'. Returns per-order results. */
export async function requestPickup(env, recs, date) {
  const out = [];
  for (const rec of recs) {
    if (rec.provider === 'shadowfax') { out.push({ id: rec.order_id, name: rec.order_name, ok: false, note: 'Shadowfax parcel: Shadowfax schedules the pickup itself' }); continue; }
    if (rec.provider === 'shipprime') { out.push({ id: rec.order_id, name: rec.order_name, ok: false, note: 'ShipPrime parcel: ShipPrime books the pickup itself (ask them if it is late)' }); continue; }
    try {
      const body = { shipment_id: [Number(rec.sr_shipment_id)] };
      if (date) body.pickup_date = [date];
      const p = await sr(env, 'POST', 'courier/generate/pickup', body);
      const when = String(p.response?.pickup_scheduled_date || p.response?.data?.pickup_scheduled_date || p.pickup_scheduled_date || '');
      const note = when ? 'Pickup on ' + when : String(p.response?.data || p.message || 'Pickup requested').slice(0, 120);
      await env.DB.prepare("UPDATE shipments SET pickup=?, stage=CASE WHEN COALESCE(stage,'')='pickup_failed' THEN 'pickup_pending' ELSE stage END, updated_at=? WHERE order_id=?").bind(note, now(), String(rec.order_id)).run();
      out.push({ id: rec.order_id, name: rec.order_name, ok: true, note });
    } catch (e) {
      out.push({ id: rec.order_id, name: rec.order_name, ok: false, note: String(e.message || e).replace(/^Shiprocket [^:]+: /, '').slice(0, 200) });
    }
  }
  return out;
}

/** Manifest PDF link for these shipments (generated once; printed again if it already exists). */
export async function manifestUrl(env, recs) {
  recs = recs.filter((r) => r.provider !== 'shipprime' && r.provider !== 'shadowfax');
  const sids = recs.map((r) => Number(r.sr_shipment_id)).filter(Boolean), oids = recs.map((r) => Number(r.sr_order_id)).filter(Boolean);
  if (!sids.length) throw new Error('No Shiprocket shipments selected');
  try {
    const g = await sr(env, 'POST', 'manifests/generate', { shipment_id: sids });
    if (g.manifest_url) return g.manifest_url;
  } catch (e) { if (!/already|generated/i.test(String(e.message))) throw e; }
  const p = await sr(env, 'POST', 'manifests/print', { order_ids: oids });
  if (!p.manifest_url) throw new Error('Shiprocket did not return a manifest' + (p.message ? ': ' + p.message : ''));
  return p.manifest_url;
}

export { srTrack };
