/**
 * One-time coupons (2 Jan 2027, owner): a % off the online-payment price, each code good for ONE paid order.
 *
 *   The coupon replaces the usual online-payment discount (10%), it is never added on top of it, and it does nothing on
 *   Cash on delivery or Partial COD. Typed in the cart; it rides on every quote / order as attribution.ref.
 *
 *   active -> held (somebody went to pay: only the same number or browser session can use it for HOLD) -> used (paid).
 *   An unpaid hold simply runs out. coupon_uses remembers which checkout carried which code, so a late payment still
 *   marks the code used. The codes live only in the database (this repo is public): lib/db.js makes the first batch there.
 */
export const HOLD = 2 * 3600;
const now = () => Math.floor(Date.now() / 1000);
const norm = (c) => String(c || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 16);
const isCode = (c) => /^INK\d{2}[A-Z0-9]{6}$/.test(c);
const phoneOf = (p) => { const d = String(p || '').replace(/\D/g, '').slice(-10); return /^[6-9]\d{9}$/.test(d) ? d : ''; };
const sidOf = (s) => String(s || '').slice(0, 40);
const USED = 'This coupon has already been used', BUSY = 'This coupon is being used in another order right now', BAD = 'This code is not valid';

/** Pure: may this shopper use the coupon row now? '' = yes, else why not. */
export function whyNot(row, { phone = '', sid = '' } = {}, t = now()) {
  if (!row) return BAD;
  if (row.status === 'used') return USED;
  if (row.status === 'active') return '';
  if (row.status !== 'held') return BAD;
  const mine = (phone && phone === row.phone) || (sid && sid === row.sid);
  return mine || Number(row.held_at) < t - HOLD ? '' : BUSY;
}

/** What a typed code is worth, in friendOffer's shape; null when it is not one of these coupons. */
export async function couponOffer(env, code, who = {}) {
  const c = norm(code);
  if (!isCode(c)) return null;
  const row = await env.DB.prepare('SELECT * FROM coupons WHERE code=?').bind(c).first();
  const why = whyNot(row, { phone: phoneOf(who.phone), sid: sidOf(who.sid) });
  return why ? { ok: false, amount: 0, code: c, name: '', kind: 'coupon', why } : { ok: true, amount: 0, pct: Number(row.pct), code: c, name: '', kind: 'coupon' };
}

/** Pure: the online-payment price with the coupon instead of the usual online discount (never worse than that discount). */
export function couponPrice(p, pct) {
  const usual = p.prepaid || 0, off = Math.min(p.afterBogo, Math.max(usual, Math.round((p.afterBogo * pct) / 10000) * 100));
  return { ...p, prepaid: 0, ref: off, total: p.total + usual - off };
}

/** Order: takes the coupon for this checkout in one step, so two people can never both get it. null = not a coupon. */
export async function takeCoupon(env, { code, idem, phone, sid }) {
  const c = norm(code), t = now(), ph = phoneOf(phone), s = sidOf(sid);
  if (!isCode(c)) return null;
  const row = await env.DB.prepare(`UPDATE coupons SET status='held', idem=?, phone=?, sid=?, held_at=? WHERE code=? AND (status='active'
      OR (status='held' AND (phone=? OR (sid<>'' AND sid=?) OR held_at<?))) RETURNING code, pct`).bind(idem, ph, s, t, c, ph, s, t - HOLD).first();
  if (!row) return { ok: false, why: whyNot(await env.DB.prepare('SELECT * FROM coupons WHERE code=?').bind(c).first(), { phone: ph, sid: s }, t) || BUSY };
  await env.DB.prepare('INSERT INTO coupon_uses (idem, code, phone, created_at) VALUES (?,?,?,?) ON CONFLICT (idem) DO UPDATE SET code=EXCLUDED.code, phone=EXCLUDED.phone').bind(idem, c, ph, t).run();
  return { ok: true, code: row.code, pct: Number(row.pct) };
}

/** Online payment done: the code is finished for good. */
export async function couponPaid(env, { idem, order_name }) {
  const u = await env.DB.prepare('SELECT code FROM coupon_uses WHERE idem=?').bind(idem).first();
  if (!u) return false;
  const r = await env.DB.prepare("UPDATE coupons SET status='used', used_at=?, order_name=?, idem=? WHERE code=? AND status<>'used' RETURNING code").bind(now(), order_name || '', idem, u.code).first();
  if (!r) console.warn('coupon paid twice', u.code, order_name);
  return !!r;
}
