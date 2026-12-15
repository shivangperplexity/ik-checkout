// src/lib/ndr-night.js — when automatic NDR actions may run.
//
// 15 Dec 2026 (owner): no instant automatic NDR action. ShipPrime takes one action per NDR, and an action fired as
// soon as the NDR appeared used that slot before the customer's own choice (date / phone / address) could go in.
// Automatic actions now run once a night, from the time NDR actions open (default 23:00 IST, setting
// shipping.ndr_night_at) until 06:00, with the customer's latest choice folded into that one action.

const IST = 19800;
const nowS = () => Math.floor(Date.now() / 1000);

/** Start of the night window, minutes after IST midnight. */
export function nightStart(env) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(env?.SETTINGS?.shipping?.ndr_night_at || '23:00').trim());
  const h = m ? Number(m[1]) : 23, mi = m ? Number(m[2]) : 0;
  return h >= 18 && h <= 23 && mi < 60 ? h * 60 + mi : 23 * 60;
}
export const nightAt = (env) => { const s = nightStart(env); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const istMin = (t) => { const d = new Date((t + IST) * 1000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
/** Inside tonight's window (start .. 06:00 IST)? */
export const inNight = (env, t = nowS()) => { const m = istMin(t); return m >= nightStart(env) || m < 6 * 60; };
/** One key per night: the IST date the night started on. */
export const nightKey = (t = nowS()) => new Date((t + IST - 6 * 3600) * 1000).toISOString().slice(0, 10);
/** IST date of tomorrow as seen from tonight (the day a re-attempt asked tonight is tried). */
export const nextDay = (t = nowS()) => new Date((t + IST - 6 * 3600 + 86400) * 1000).toISOString().slice(0, 10);
