/**
 * 29 Dec 2026 (owner): "send everyone the out-for-delivery message once more, the same one as this morning".
 * Clears today's "told" mark for parcels that are out for delivery now, so the next tracking check (lib/wa-ship.js)
 * sends the same message again. That check looks at the courier first: a parcel delivered or failed meanwhile gets
 * nothing. At most one extra message per order a day, only 8 am - 8 pm, only when a person asks (agent act=ofd_again).
 */
const now = () => Math.floor(Date.now() / 1000);
const ist = (t) => new Date((t + 19800) * 1000).toISOString();

export async function ofdAgain(env, { dry = false, t = now(), claim } = {}) {
  const day = ist(t).slice(0, 10), hr = Number(ist(t).slice(11, 13));
  if (hr < 8 || hr >= 20) return { skipped: 'only 8 am to 8 pm' };
  const take = claim || (await import('./once.js')).claim;
  const rows = (await env.DB.prepare(`SELECT s.order_id, s.order_name, k.sent FROM shipments s JOIN ship_track k ON k.order_id = s.order_id
      WHERE s.stage='ofd' AND COALESCE(s.status,'')<>'cancelled' AND COALESCE(s.rto, false)=false AND COALESCE(k.done, false)=false ORDER BY s.order_id LIMIT 100`).bind().all()).results || [];
  const again = [], not = [];
  for (const r of rows) {
    let s = {}; try { s = JSON.parse(r.sent || '{}') || {}; } catch { s = {}; }
    if (!(s.ofd || []).includes(day)) { not.push(r.order_name); continue; }   /* not told yet today: the usual message is on its way */
    if (dry) { again.push(r.order_name); continue; }
    if (!(await take(env, `ofd2:${day}:${r.order_id}`, 20 * 3600))) { not.push(r.order_name); continue; }
    s.ofd = s.ofd.filter((d) => d !== day);
    await env.DB.prepare('UPDATE ship_track SET sent=?, checked_at=0 WHERE order_id=?').bind(JSON.stringify(s), String(r.order_id)).run();
    again.push(r.order_name);
  }
  return { dry, again, not };
}
