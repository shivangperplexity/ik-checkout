// src/lib/owner-alert.js — a WhatsApp text to the owner whenever a parcel turns Delivered, Out for delivery or NDR
// (RTO only counts, no message of its own), with today's tally. Plain text, so it is free inside the 24 h window the
// owner opens by sending one message to the business number each day. A failed send never blocks tracking.

const OWNER_DEFAULT = '9987453483';
const SEND = { delivered: '✅ Delivered', ofd: '🚚 Out for delivery', ndr: '⚠️ NDR' };

export async function ownerShipAlert(env, rec, stage, text = '') {
  try {
    if (!['delivered', 'ofd', 'ndr', 'rto'].includes(stage) || !env.DB) return;
    const cfg = env.SETTINGS?.owner_alert || {};
    if (cfg.on === false) return;
    const day = new Date(Date.now() + 19800000).toISOString().slice(0, 10);   // IST date
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS ship_events (day TEXT, order_id TEXT, stage TEXT, ts BIGINT, PRIMARY KEY (day, order_id, stage))').run();
    const ins = await env.DB.prepare('INSERT INTO ship_events (day, order_id, stage, ts) VALUES (?,?,?,?) ON CONFLICT DO NOTHING RETURNING order_id')
      .bind(day, String(rec.order_id), stage, Math.floor(Date.now() / 1000)).first();
    if (!ins || stage === 'rto') return;
    const c = (await env.DB.prepare('SELECT stage, COUNT(*) AS n FROM ship_events WHERE day=? GROUP BY stage').bind(day).all()).results || [];
    const n = (s) => Number((c.find((r) => r.stage === s) || {}).n) || 0;
    const msg = `${SEND[stage]} · ${rec.order_name || rec.order_id}${rec.courier ? ' · ' + rec.courier : ''}${stage === 'ndr' && text ? '\n' + String(text).slice(0, 120) : ''}\n\nToday: Delivered ${n('delivered')} · NDR ${n('ndr')} · RTO ${n('rto')}`;
    const { sendText } = await import('./whatsapp.js');
    const to = '91' + String(cfg.phone || OWNER_DEFAULT).replace(/\D/g, '').slice(-10);
    const r = await sendText(env, to, msg);
    if (r && r.ok === false && !r.skipped) console.error('owner alert not sent', r.error || '');
  } catch (e) { console.error('owner alert', e.message); }
}
