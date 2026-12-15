/* Pay-online offer settings (lib/wa-convert.js). Kept apart so settings.js can import the defaults without a cycle. */
/* minutes: how long the offer stays open. It goes out the moment the customer confirms their delivery address on
   WhatsApp (lib/wa-address.js); delay_min / hours only drive the old env (legacy) mode. */
/* Nov 2026: `on` sends the offer `delay_min` (3) minutes after every plain COD order and keeps it open until the parcel
   is due to ship (auto-booking: the editing window, inside booking hours). `match`: the saving equals what paying
   online at checkout would have saved (the COD fee back + max(10%, ₹50) off the tattoos) instead of `pct`. */
/* Dec 2026 (owner): the offer goes 60 min after a plain COD order, as a Razorpay Payment Link that expires `window_min`
   (120) after it is sent; packing / booking waits while the link is live. `match: 'tier'`: the saving = the COD fee back
   + the checkout's prepaid tier (`tiers`: [from ₹, %], 10% below ₹500, 15% from ₹500, on the products) + `bonus_rs`. */
export const CONVERT_DEFAULTS = { mode: 'off', pct: 20, minutes: 30, delay_min: 60, hours: 12, match: 'tier', window_min: 120, bonus_rs: 20,
  tiers: [[0, 10], [500, 15]], gateway: 'rzp_link', template: 'cod_prepaid_offer_v3', after_confirm: true };
/** The checkout's prepaid tier % for this products amount (paise). */
export function tierPct(tiers, productsPaise) {
  const list = (Array.isArray(tiers) && tiers.length ? tiers : CONVERT_DEFAULTS.tiers).map(([f, p]) => [Number(f) || 0, Number(p) || 0]).sort((a, b) => a[0] - b[0]);
  let pct = list[0][1];
  for (const [from, p] of list) if (productsPaise >= from * 100) pct = p;
  return pct;
}
export function convertCfg(env) {
  const s = { ...CONVERT_DEFAULTS, ...(env.SETTINGS?.convert || {}) };
  /* the old env switch (unconfirmed COD only, after COD_CONVERT_HOURS) still works while the dashboard setting is off */
  const legacy = s.mode !== 'on' && Number(env.COD_CONVERT_HOURS || 0) > 0;
  return {
    mode: s.mode === 'on' ? 'on' : legacy ? 'legacy' : 'off',
    pct: Math.min(50, Math.max(1, Math.round(Number(s.mode === 'on' ? s.pct : env.COD_CONVERT_DISCOUNT || s.pct) || 20))),
    delay_min: legacy ? Number(env.COD_CONVERT_HOURS) * 60 : Math.max(1, Math.min(24 * 60, Number(s.delay_min) || 3)),
    hours: Math.max(1, Math.min(72, Number(s.hours) || 12)),
    minutes: legacy ? Math.max(1, Math.min(72, Number(s.hours) || 12)) * 60 : Math.max(5, Math.min(72 * 60, Math.round(Number(s.minutes) || CONVERT_DEFAULTS.minutes))),
    template: String(s.template || CONVERT_DEFAULTS.template),
    match: s.match === 'tier' ? 'tier' : s.match !== false,
    window_min: Number(s.window_min) > 0 ? Math.max(15, Math.min(24 * 60, Math.round(Number(s.window_min)))) : 0,
    bonus_rs: Math.max(0, Math.min(500, Number(s.bonus_rs) || 0)),
    tiers: Array.isArray(s.tiers) && s.tiers.length ? s.tiers : CONVERT_DEFAULTS.tiers,
    gateway: s.gateway === 'rzp_link' ? 'rzp_link' : 'payu',
    /* 15 Dec 2026 (owner): the offer goes only to customers who tap Confirm on the order check, right after the tap */
    after_confirm: s.after_confirm !== false,
  };
}
