/**
 * Build 095 (24 Dec 2026): a returning shopper types the mobile number, enters the WhatsApp code and gets the last
 * delivery address back, to check and order. The address is given out only after the right code, never on the number
 * alone. The code also counts for a Cash on Delivery order placed in the next 30 minutes (cod-otp.js recentlyVerified).
 */
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** One address line -> the checkout's three boxes: house / flat, street and area, landmark. Pure. */
export function splitAddress(a1, a2 = '') {
  const parts = [a1, a2].map(clean).filter(Boolean).join(', ').split(/\s*,\s*/).map(clean).filter(Boolean);
  let lm = '';
  const k = parts.findIndex((p, i) => i > 0 && /^(near|opp\.?|opposite|behind|beside|next to|in front of)\b/i.test(p));
  if (k > 0) lm = parts.splice(k).join(', ');
  const house = [];
  while (parts.length > 1 && (!house.length || (!/\d/.test(house.join(' ')) && house.length < 2))) house.push(parts.shift());
  /* "B-302, Sai Residency, Sector 19, Kamothe": the building goes with the flat number when an area is left after it */
  if (house.length === 1 && house[0].length <= 8 && parts.length > 1) house.push(parts.shift());
  if (!house.length) { const m = /^((?:c\/o\s+)?\S*\d\S*)\s+(.{8,})$/i.exec(parts[0] || ''); if (m) { house.push(m[1]); parts[0] = m[2]; } }
  return { house: house.join(', '), area: parts.join(', '), landmark: lm };
}

/** Has this number ordered before (an order that was not cancelled)? */
export async function knownBuyer(env, phone) {
  if (!env.DB || !/^[6-9]\d{9}$/.test(String(phone || ''))) return null;
  return env.DB.prepare("SELECT order_id, first_name, last_name, city, pincode, email FROM orders WHERE phone=? AND COALESCE(order_id,'')<>'' AND COALESCE(status,'') NOT IN ('cancelled','failed','pending_payment','completing') ORDER BY created_at DESC LIMIT 1")
    .bind(String(phone)).first().catch(() => null);
}

/** After the code was checked. Read live from Shopify; nothing is stored. */
export async function lastBuyer(env, phone, load = null) {
  const row = await knownBuyer(env, phone);
  if (!row) return null;
  const get = load || (async (id) => (await import('./shopify.js')).orderForShipping(env, id));
  const o = await get(String(row.order_id)).catch(() => null), a = o?.address || {};
  const name = clean(a.name || [a.firstName, a.lastName].filter(Boolean).join(' ') || [row.first_name, row.last_name].filter(Boolean).join(' '));
  if (!a.address1) return { name, pincode: String(row.pincode || ''), city: row.city || '', house: '', area: '', landmark: '', email: row.email || '' };
  return { name, pincode: String(a.zip || row.pincode || ''), city: a.city || row.city || '', ...splitAddress(a.address1, a.address2), email: o.email || row.email || '', alt_phone: a.altPhone || '' };
}
