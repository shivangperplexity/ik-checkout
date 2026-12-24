/**
 * COD -> prepaid: the "pay online, get X% off" offer before the parcel ships.
 *
 *   Offer      sent the moment a COD customer confirms their delivery address on WhatsApp (offerAfterAddress, from
 *              lib/wa-address.js): a free in-chat message with a "Pay ₹… now" button (they have just written, so the
 *              24 h window is open), else the cod_prepaid_offer_v2 template. The offer is open for `minutes` (30 by
 *              default) and closes earlier the moment the parcel is booked with Shiprocket. The old env mode
 *              (COD_CONVERT_HOURS) still runs on the cron (offerPrepaidConversion).
 *   Pay page   https://www.inkkulture.in/pages/pay?k=<orderId>-<sig> (a Shopify page whose script calls /api/convert),
 *              falling back to /api/wa/pay here. UPI apps by intent (one tap on a phone) or PayU's hosted page.
 *   Money in   PayU's surl (/api/wa/paid) or the page's status poll (verify_payment) -> completeConversion(), once.
 *   Shopify    the paid amount is matched exactly: the discount goes onto a line through an order edit, then the
 *              order is marked paid, tagged prepaid + cod-converted-prepaid, and a note records the PayU txn.
 *              Anything Shopify refuses still marks it paid and tags prepaid-needs-attention.
 *   Shiprocket not booked yet: it books as Prepaid (codDue = 0). Booked but not picked up (a race): the booking is
 *              cancelled so it re-books as Prepaid with a new label. Already picked up: tagged for attention and the
 *              reconciliation audit flags the COD amount until it is converted in Shiprocket.
 */
import { gql, addTags, removeTags } from './shopify.js';
import { buildPayuForm, verifyResponse, upiIntent, verifyPayment } from './payu.js';
import { withSettings } from './settings.js';
import { logMsg, fireTrigger, sendText } from './whatsapp.js';
import { verifyPay, signPay, payLink, linkShapeOk } from './wa-token.js';
import { page, esc } from './wa-g4w.js';

const now = () => Math.floor(Date.now() / 1000);
const rupees = (paise) => (Math.round(Number(paise) || 0) / 100).toFixed(2);
const inr = (paise) => '₹' + (Math.round(Number(paise) || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const paise = (amt) => Math.round(Number(amt || 0) * 100);
/* 31900 -> "319", 31950 -> "319.50" (the template already prints the ₹) */
const whole = (p) => (Math.round(p) % 100 ? (Math.round(p) / 100).toFixed(2) : String(Math.round(p) / 100));

/* ---------------- settings ---------------- */

import { CONVERT_DEFAULTS, convertCfg, tierPct } from './convert-cfg.js';
import { rzp, rzpKeyId, rzpReady, rzpPayLink, rzpLinkStatus, rzpLinkSignatureOk, rzpLinkCancel, rzpSignatureOk, verifyRzpOrder, verifyRzp } from './razorpay.js';
import { codDue } from './partial-cod.js';
export { CONVERT_DEFAULTS, convertCfg };
export const discountPct = (env) => convertCfg(env).pct;

/* ---------------- links ---------------- */

/** k = "<orderId>-<sig>" (fits a WhatsApp dynamic URL button). */
export async function payKey(env, orderId) { const s = await signPay(env, orderId); return s ? `${orderId}-${s}` : ''; }
export async function parseKey(env, k) {
  const m = /^(\d{1,25})-([a-f0-9]{12})$/.exec(String(k || ''));
  if (!m || !linkShapeOk(m[1], m[2]) || !(await verifyPay(env, m[1], m[2]))) return null;
  return m[1];
}
/** The branded pay page on the store; /api/wa/pay here when the store URL is not set. */
export async function storePayLink(env, orderId) {
  const k = await payKey(env, orderId);
  if (!k) return '';
  const store = String(env.STORE_URL || 'https://www.inkkulture.in').replace(/\/$/, '');
  return store ? `${store}/pages/pay?k=${k}` : (await payLink(env, orderId));
}

/* ---------------- quote ---------------- */

async function liveOrder(env, orderId) {
  const d = await gql(env, `query($id:ID!){ order(id:$id){ id name note cancelledAt displayFinancialStatus displayFulfillmentStatus
    currentTotalPriceSet{shopMoney{amount}} totalOutstandingSet{shopMoney{amount}} currentSubtotalPriceSet{shopMoney{amount}}
    shippingLines(first:5){nodes{ title originalPriceSet{shopMoney{amount}} }}
    lineItems(first:50){nodes{ id title quantity currentQuantity variantTitle image{url} originalUnitPriceSet{shopMoney{amount}} discountedUnitPriceAfterAllDiscountsSet{shopMoney{amount}} }} } }`, { id: `gid://shopify/Order/${orderId}` });
  return d.order;
}

/**
 * What the order costs if paid online now: pct off what the products cost after the Buy-1-Get-1 and any other
 * discount (never off shipping), so "20% off" is 20% of what they would have paid in cash for the tattoos.
 */
export async function quoteConversion(env, row, pct = discountPct(env), { match = convertCfg(env).match } = {}) {
  const o = await liveOrder(env, row.order_id);
  if (!o) return { missing: true };
  const total = paise(o.totalOutstandingSet?.shopMoney?.amount ?? o.currentTotalPriceSet?.shopMoney?.amount) || Number(row.total_paise) || 0;
  const products = paise(o.currentSubtotalPriceSet?.shopMoney?.amount) || total;
  /* whole rupees: "₹80 off, pay ₹319" reads better than ₹79.80; Shopify gets the exact same amount */
  let discount = Math.round((Math.min(products, total) * pct) / 10000) * 100;
  if (match === 'tier') {
    /* Dec 2026 (owner): the same saving as paying online at checkout (COD fee back + 10% below ₹500 / 15% from ₹500 on
       the tattoos, GoKwik's tiers) plus ₹20 more, in whole rupees */
    const c = convertCfg(env);
    const codFee = (o.shippingLines?.nodes || []).filter((l) => /cod|shipping fee/i.test(l.title || '')).reduce((t, l) => t + paise(l.originalPriceSet?.shopMoney?.amount), 0);
    const base = Math.min(products, total);
    const tier = tierPct(c.tiers, base);
    discount = Math.min(Math.max(0, total - 100), codFee + Math.round((base * tier) / 10000) * 100 + Math.round(c.bonus_rs * 100));
    pct = Math.round((discount * 100) / Math.max(1, total));
  } else if (match) {
    /* the same saving as paying online at checkout: the COD fee back + max(10%, ₹50) off the tattoos */
    const codFee = (o.shippingLines?.nodes || []).filter((l) => /cod|shipping fee/i.test(l.title || '')).reduce((t, l) => t + paise(l.originalPriceSet?.shopMoney?.amount), 0);
    discount = Math.min(Math.max(0, total - 100), codFee + Math.max(5000, Math.round(Math.min(products, total) / 1000) * 100));
    pct = Math.round((discount * 100) / Math.max(1, total));
  }
  const items = (o.lineItems?.nodes || []).filter((l) => Number(l.currentQuantity ?? l.quantity) > 0).map((l) => ({
    title: l.title, qty: Number(l.currentQuantity ?? l.quantity), size: l.variantTitle && l.variantTitle !== 'Default Title' ? l.variantTitle : '', image: l.image?.url || '',
    free: paise(l.discountedUnitPriceAfterAllDiscountsSet?.shopMoney?.amount) === 0 }));
  return { pct, total, products, discount, payable: Math.max(100, total - discount), items, cancelled: !!o.cancelledAt,
    financial: String(o.displayFinancialStatus || ''), fulfilled: !!o.displayFulfillmentStatus && o.displayFulfillmentStatus !== 'UNFULFILLED', note: o.note || '' };
}

/** A live Shiprocket booking for this order (AWB assigned, not cancelled), or null. */
async function liveBooking(env, orderId) {
  return env.DB.prepare("SELECT awb, stage, courier FROM shipments WHERE order_id=? AND LENGTH(COALESCE(awb,'')) > 0 AND COALESCE(status,'')<>'cancelled'").bind(String(orderId)).first();
}

/**
 * Where this order's offer stands: open | paid | expired | booked | cancelled | not_cod (plus the row).
 * The window runs from the offer until `hours` later; a link opened without an offer (e.g. sent from Chats) is open
 * until the parcel is booked.
 */
export async function offerState(env, orderId) {
  const row = await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(String(orderId)).first();
  if (!row) return { state: 'missing' };
  if (row.converted_at || (row.method !== 'cod' && row.status === 'paid')) return { state: 'paid', row };
  if (row.method !== 'cod' || Number(row.advance_paise) > 0) return { state: 'not_cod', row };
  if (row.status === 'cancelled') return { state: 'cancelled', row };
  if (row.shipped_at || (await liveBooking(env, orderId))) return { state: 'booked', row };
  const exp = Number(row.convert_expires_at) || 0;
  if (exp && now() > exp) return { state: 'expired', row };
  return { state: 'open', row, expires_at: exp || null };
}

/* ---------------- the store pay page API: POST /api/convert {k, op} ---------------- */

export async function handleConvertApi(req, env0, ctx) {
  const b = await req.json().catch(() => ({}));
  const env = await withSettings(env0);
  const orderId = await parseKey(env, b.k);
  if (!orderId) return { ok: false, state: 'invalid', error: 'This link is not valid. Please use the link from your WhatsApp message.' };
  if (isTestId(orderId)) return testConvertApi(env, orderId, b);
  const st = await offerState(env, orderId);
  const row = st.row;
  if (!b.op || b.op === 'info') await env.DB.prepare('UPDATE orders SET convert_viewed_at=? WHERE order_id=? AND convert_viewed_at IS NULL').bind(now(), String(orderId)).run().catch(() => {});
  const base = row ? { order: row.order_name, name: row.first_name || '' } : {};
  if (b.op === 'status') return { ok: true, ...base, ...(await pollStatus(env, ctx, row, String(b.txnid || ''))) };
  /* Build 097: paid in the window opened from the track page (no Payment Link). Checked before anything else: the money is
     in, whatever happened to the order meanwhile */
  if (b.op === 'paid' && row && !row.convert_link_url && row.convert_txnid === rcpt(orderId)) {
    if (row.converted_at) return { ok: true, ...base, state: 'paid' };
    const v = await embedPaid(env, b, rcpt(orderId));
    return { ok: true, ...base, state: v === 'success' ? (await checkEmbed(env, ctx, row)).state : v };
  }
  if (st.state !== 'open') return { ok: true, ...base, state: st.state };
  const pct = row.convert_pct && Number(row.convert_offer_at) ? Number(row.convert_pct) : discountPct(env);
  let q;
  try { q = await quoteConversion(env, row, pct); } catch (e) { console.error('convert quote', e.message); return { ok: false, ...base, state: 'error', error: 'We could not load your order right now. Please try again in a minute.' }; }
  if (q.missing || q.cancelled) return { ok: true, ...base, state: 'cancelled' };
  if (q.fulfilled) return { ok: true, ...base, state: 'booked' };
  if (/^paid|refunded/i.test(q.financial)) return { ok: true, ...base, state: 'paid' };
  const info = { ok: true, ...base, state: 'open', pct: q.pct, total: q.total, discount: q.discount, payable: q.payable, items: q.items, expires_at: st.expires_at };
  /* a Razorpay Payment Link was made with the offer: show its amount and send the customer there */
  if (row.convert_link_url && Number(row.convert_payable_paise) > 0) {
    info.payable = Number(row.convert_payable_paise); info.discount = Math.max(0, q.total - info.payable);
    if (b.op === 'start') {
      await env.DB.prepare('UPDATE orders SET convert_started_at=COALESCE(convert_started_at,?) WHERE order_id=?').bind(now(), orderId).run();
      await logMsg(env, { direction: 'in', phone: row.phone, trigger: 'convert', template: 'rzp_checkout', status: 'started', orderName: row.order_name, preview: `pay ${inr(info.payable)} via Razorpay` });
      const checkout = await embedOrder(env, { receipt: rcpt(orderId), paise: info.payable, desc: `Order ${row.order_name}: ${inr(info.discount)} off for paying online`, phone: row.phone, name: row.first_name, email: row.email, notes: { order_id: String(orderId) } });
      return { ...info, checkout, link: row.convert_link_url, payu: goForm(env, b.k) };
    }
    if (b.op === 'paid') {
      const v = await embedPaid(env, b, rcpt(orderId));
      if (v !== 'success') return { ok: true, ...base, state: v };
      const fresh = await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(String(orderId)).first();
      const p = await verifyRzp(env, rcpt(orderId));
      const r = await completeConversion(env, ctx, fresh, { txnid: `${rcpt(orderId)} ${p.payment_id}`, amountPaise: paise(p.amount) });
      if (fresh.convert_link_id) await rzpLinkCancel(env, fresh.convert_link_id).catch(() => {});
      return { ok: true, ...base, state: r.ok ? 'paid' : 'review' };
    }
    return info;
  }
  if (b.op !== 'start') return info;

  /* Build 097: opened from the track page without an offer message: Razorpay in the page itself, amount fixed on the row */
  if (rzpReady(env) && convertCfg(env).gateway === 'rzp_link') {
    const checkout = await embedOrder(env, { receipt: rcpt(orderId), paise: q.payable, desc: `Order ${row.order_name}: ${inr(q.discount)} off for paying online`, phone: row.phone, name: row.first_name, email: row.email, notes: { order_id: String(orderId) } });
    if (!checkout) return { ok: false, ...base, state: 'error', error: 'We could not open the payment right now. Please try again in a minute.' };
    await env.DB.prepare('UPDATE orders SET convert_txnid=?, convert_pct=?, convert_payable_paise=?, convert_started_at=? WHERE order_id=? AND converted_at IS NULL').bind(rcpt(orderId), q.pct, q.payable, now(), orderId).run();
    await logMsg(env, { direction: 'in', phone: row.phone, trigger: 'convert', template: 'rzp_checkout', status: 'started', orderName: row.order_name, preview: `pay ${inr(q.payable)} via Razorpay (track page)` });
    return { ...info, checkout };
  }

  /* start a payment: the quoted amount is fixed on the row, so the return / poll can check it exactly */
  const txnid = `IKC${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  await env.DB.prepare('UPDATE orders SET convert_txnid=?, convert_pct=?, convert_payable_paise=?, convert_started_at=? WHERE order_id=? AND converted_at IS NULL').bind(txnid, q.pct, q.payable, now(), orderId).run();
  const payu = await buildPayuForm(env, {
    txnid, amount: rupees(q.payable), productinfo: `Ink Kulture ${row.order_name}`.slice(0, 100),
    firstname: String(row.first_name || 'Customer').slice(0, 60), email: row.email || `orders+${row.phone}@inkkulture.in`, phone: row.phone,
    surl: `${env.WORKER_URL}/api/wa/paid`, furl: `${env.WORKER_URL}/api/wa/paid`, udf1: orderId,
  });
  await logMsg(env, { direction: 'in', phone: row.phone, trigger: 'convert', template: b.upi ? 'upi' : 'payu', status: 'started', orderName: row.order_name, preview: `pay ${inr(q.payable)} (${q.pct}% off)` });
  if (b.upi) {
    const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim();
    try { const u = await upiIntent(env, payu.fields, ip, req.headers.get('User-Agent')); return { ...info, txnid, upi: u.uri }; }
    catch (e) { console.error('convert upi intent', e.message); /* fall through to PayU's page */ }
  }
  return { ...info, txnid, payu };
}

/** A payment started on the track page (no Payment Link): Razorpay's own answer for the order's receipt; completes once. */
async function checkEmbed(env, ctx, row) {
  const v = await verifyRzp(env, rcpt(row.order_id)).catch(() => null);
  if (v?.status !== 'success') return { state: 'pending' };
  const r = await completeConversion(env, ctx, row, { txnid: `${rcpt(row.order_id)} ${v.payment_id}`, amountPaise: paise(v.amount) });
  return { state: r.ok ? 'paid' : 'review', paid: paise(v.amount) };
}
/** Cron: those payments again, so the money lands on the order even if the customer closed the page. */
async function sweepEmbeds(env) {
  const { results } = await env.DB.prepare(`SELECT * FROM orders WHERE convert_txnid LIKE 'IKR-%' AND convert_link_id IS NULL AND converted_at IS NULL
    AND convert_started_at>? ORDER BY convert_started_at LIMIT 20`).bind(now() - 6 * 3600).all();
  let paid = 0;
  for (const row of results || []) { const r = await checkEmbed(env, null, row).catch((e) => { console.error('embed sweep', row.order_id, e.message); return {}; }); if (r.state === 'paid') paid++; }
  return paid;
}

/** A Payment Link paid? Asks Razorpay (never trusts the browser); completes the conversion once. */
async function checkLink(env, ctx, row) {
  if (!row?.convert_link_id || row.converted_at) return { state: row?.converted_at ? 'paid' : 'pending' };
  if (row.convert_started_at) {
    const v = await verifyRzp(env, rcpt(row.order_id)).catch(() => null);
    if (v?.status === 'success') {
      const r = await completeConversion(env, ctx, row, { txnid: `${rcpt(row.order_id)} ${v.payment_id}`, amountPaise: paise(v.amount) });
      await rzpLinkCancel(env, row.convert_link_id).catch(() => {});
      return { state: r.ok ? 'paid' : 'review', paid: paise(v.amount) };
    }
  }
  const s = await rzpLinkStatus(env, row.convert_link_id);
  if (s.status !== 'paid' || !(s.amount_paid > 0)) return { state: s.status === 'expired' || s.status === 'cancelled' ? 'expired' : 'pending' };
  const r = await completeConversion(env, ctx, row, { txnid: `${row.convert_txnid || s.reference_id} ${s.payment_id}`.trim(), amountPaise: s.amount_paid });
  return { state: r.ok ? 'paid' : 'review', paid: s.amount_paid };
}

/** Razorpay sends the customer back here after a Payment Link: verify, confirm with Razorpay, then the store page. */
export async function handleRzpReturn(req, env0, ctx) {
  const env = await withSettings(env0);
  const u = new URL(req.url), q = (k) => String(u.searchParams.get(k) || '');
  const store = String(env.STORE_URL || 'https://www.inkkulture.in').replace(/\/$/, '');
  const linkId = q('razorpay_payment_link_id');
  const row = /^plink_[A-Za-z0-9]{6,30}$/.test(linkId) && (await env.DB.prepare('SELECT * FROM orders WHERE convert_link_id=?').bind(linkId).first());
  if (!row) return page('Payment', 'We could not match this payment. If money was taken, we will confirm on WhatsApp.');
  const sigOk = await rzpLinkSignatureOk(env, { linkId, referenceId: q('razorpay_payment_link_reference_id'), status: q('razorpay_payment_link_status'), paymentId: q('razorpay_payment_id'), signature: q('razorpay_signature') });
  let state = 'failed';
  if (sigOk || row.converted_at) { try { state = (await checkLink(env, ctx, row)).state; } catch (e) { console.error('rzp return', e.message); state = 'review'; } }
  const k = await payKey(env, row.order_id);
  return Response.redirect(`${store}/pages/pay?k=${k}&r=${state === 'paid' || state === 'review' ? 'paid' : 'failed'}`, 303);
}

/** Cron: open Payment Link offers, asked every run so a payment lands even if the customer never comes back. */
async function sweepLinks(env) {
  const { results } = await env.DB.prepare(`SELECT * FROM orders WHERE convert_link_id IS NOT NULL AND converted_at IS NULL AND status='placed'
    AND convert_offer_at>? ORDER BY convert_offer_at LIMIT 40`).bind(now() - 6 * 3600).all();
  let paid = 0;
  for (const row of results) {
    try { const r = await checkLink(env, null, row); if (r.state === 'paid') paid++; } catch (e) { console.error('link sweep', row.order_id, e.message); }
  }
  return paid;
}

/** The page polls while the customer is in their UPI app. Trusts only PayU's verify_payment. */
async function pollStatus(env, ctx, row, txnid) {
  if (!row) return { state: 'missing' };
  if (row.converted_at) return { state: 'paid', paid: Number(row.paid_paise) || null };
  if (row.convert_link_id) { try { return await checkLink(env, ctx, row); } catch { return { state: 'pending' }; } }
  if (!/^IKC[A-Z0-9]{6,}$/.test(txnid)) return { state: 'pending' };
  const v = await verifyPayment(env, txnid).catch(() => null);
  if (!v || !['success', 'failure', 'failed', 'bounced', 'usercancelled', 'dropped'].includes(v.status)) return { state: 'pending' };
  if (v.status !== 'success') return { state: 'failed' };
  const r = await completeConversion(env, ctx, row, { txnid, amountPaise: paise(v.amount) });
  return { state: r.ok ? 'paid' : 'review', paid: paise(v.amount) };
}

/* ---------------- the old pay page here (fallback, and links already sent) ---------------- */

export async function handlePay(req, env0) {
  const url = new URL(req.url);
  const orderId = String(url.searchParams.get('o') || '');
  const sig = String(url.searchParams.get('s') || '');
  if (!linkShapeOk(orderId, sig) || !(await verifyPay(env0, orderId, sig))) return page('Link not valid', 'Please use the link from your WhatsApp message.');
  const env = await withSettings(env0);
  /* the branded page on the store does the same, with UPI app buttons */
  const store = String(env.STORE_URL || '').replace(/\/$/, '');
  if (store && url.searchParams.get('here') !== '1') return Response.redirect(`${store}/pages/pay?k=${orderId}-${sig}`, 302);
  const st = await offerState(env, orderId);
  const row = st.row;
  if (!row) return page('Order not found', 'We could not find that order.');
  const name = esc(row.order_name);
  if (st.state === 'paid') return page(`Order ${name}`, 'Already paid. Thank you! We will ship it soon.');
  if (st.state === 'cancelled') return page(`Order ${name}`, 'This order was cancelled.');
  if (st.state === 'booked') return page(`Order ${name}`, 'Your order is already packed and handed to the courier, so it stays Cash on Delivery. Thank you!');
  if (st.state === 'expired') return page(`Order ${name}`, 'This offer has ended. Your Cash on Delivery order is on its way as planned.');
  if (st.state !== 'open') return page(`Order ${name}`, 'This order cannot be paid online.');
  const pct = row.convert_pct && Number(row.convert_offer_at) ? Number(row.convert_pct) : discountPct(env);
  let q;
  try { q = await quoteConversion(env, row, pct); } catch (e) { console.error('quote', e.message); return page(`Order ${name}`, 'We could not load this order right now. Please try again in a minute.'); }
  if (q.missing || q.cancelled) return page(`Order ${name}`, 'This order was cancelled.');
  if (/^paid|partially_refunded|refunded/i.test(q.financial)) return page(`Order ${name}`, 'Already paid. Thank you!');
  const txnid = `IKC${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  await env.DB.prepare('UPDATE orders SET convert_txnid=?, convert_pct=?, convert_payable_paise=?, convert_started_at=? WHERE order_id=? AND converted_at IS NULL').bind(txnid, q.pct, q.payable, now(), orderId).run();
  const payu = await buildPayuForm(env, {
    txnid, amount: rupees(q.payable), productinfo: `Ink Kulture ${row.order_name}`.slice(0, 100),
    firstname: String(row.first_name || 'Customer').slice(0, 60), email: row.email || `orders+${row.phone}@inkkulture.in`, phone: row.phone,
    surl: `${env.WORKER_URL}/api/wa/paid`, furl: `${env.WORKER_URL}/api/wa/paid`, udf1: orderId,
  });
  const fields = Object.entries(payu.fields).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  return page(`Pay for order ${name}`, `${q.pct}% off for paying online. Prepaid orders are packed and shipped first.`,
    `<div class="was">₹${rupees(q.total)}</div><div class="amt">₹${rupees(q.payable)}</div><p>UPI, cards, netbanking · secured by PayU</p>
     <form id="f" method="POST" action="${esc(payu.action)}">${fields}<button class="y" type="submit">Pay ₹${rupees(q.payable)}</button></form>`);
}

/* ---------------- Shopify: discount exactly what was paid, then mark paid ---------------- */

function userErr(d, key) {
  const e = d?.[key]?.userErrors;
  if (e && e.length) throw new Error(`${key}: ${e.map((x) => x.message).join('; ')}`);
}

/**
 * Bring the order's outstanding balance down to exactly what was paid, through an order edit. Tries, in order:
 * the whole discount as a fixed amount on one single-quantity line, the same split per unit on a multi-quantity line,
 * then the percentage on every line. Each try is a fresh edit that is only committed when Shopify's own new
 * outstanding equals the payment (within ₹1); an uncommitted edit expires on its own and changes nothing.
 */
export async function discountOrder(env, orderId, { pct, paidPaise, note }) {
  const tries = [];
  const begin = async () => {
    const b = await gql(env, `mutation($id:ID!){ orderEditBegin(id:$id){ calculatedOrder{ id totalOutstandingSet{shopMoney{amount}} lineItems(first:50){ nodes{ id quantity discountedUnitPriceSet{shopMoney{amount}} } } } userErrors{ field message } } }`, { id: `gid://shopify/Order/${orderId}` });
    userErr(b, 'orderEditBegin');
    return b.orderEditBegin.calculatedOrder;
  };
  const add = async (calcId, li, d) => {
    const r = await gql(env, `mutation($id:ID!,$li:ID!,$d:OrderEditAppliedDiscountInput!){ orderEditAddLineItemDiscount(id:$id, lineItemId:$li, discount:$d){ calculatedOrder{ id totalOutstandingSet{shopMoney{amount}} } userErrors{ field message } } }`, { id: calcId, li, d });
    userErr(r, 'orderEditAddLineItemDiscount');
    return paise(r.orderEditAddLineItemDiscount.calculatedOrder?.totalOutstandingSet?.shopMoney?.amount);
  };
  const commit = async (calcId) => {
    const c = await gql(env, `mutation($id:ID!,$n:String){ orderEditCommit(id:$id, notifyCustomer:false, staffNote:$n){ order{ id } userErrors{ field message } } }`, { id: calcId, n: note });
    userErr(c, 'orderEditCommit');
  };
  let calc = await begin();
  const start = paise(calc.totalOutstandingSet?.shopMoney?.amount);
  const want = start - paidPaise;                       /* the discount Shopify has to show */
  if (Math.abs(want) <= 100) return { edited: false, note: 'already matches' };
  if (want < 0) throw new Error(`paid ₹${rupees(paidPaise)} is more than the ₹${rupees(start)} outstanding`);
  const lines = calc.lineItems.nodes.filter((l) => l.quantity > 0).map((l) => ({ ...l, unit: paise(l.discountedUnitPriceSet?.shopMoney?.amount) }));
  const money = (p) => ({ amount: rupees(p), currencyCode: 'INR' });
  const plans = [];
  const single = lines.filter((l) => l.quantity === 1 && l.unit >= want).sort((a, b) => b.unit - a.unit)[0];
  if (single) plans.push([{ li: single.id, d: { description: `Prepaid ${pct}% off`, fixedValue: money(want) } }]);
  const multi = lines.filter((l) => l.quantity > 1 && want % l.quantity === 0 && l.unit >= want / l.quantity).sort((a, b) => b.unit - a.unit)[0];
  if (multi) plans.push([{ li: multi.id, d: { description: `Prepaid ${pct}% off`, fixedValue: money(want / multi.quantity) } }]);
  if (multi || single) plans.push([{ li: (single || multi).id, d: { description: `Prepaid ${pct}% off`, fixedValue: money(want) } }]);
  plans.push(lines.map((l) => ({ li: l.id, d: { description: `Prepaid ${pct}% off`, percentValue: pct } })));
  for (let i = 0; i < plans.length; i++) {
    if (i) calc = await begin();
    let out = null;
    try { for (const s of plans[i]) out = await add(calc.id, s.li, s.d); } catch (e) { tries.push(String(e.message || e)); continue; }
    if (out !== null && Math.abs(out - paidPaise) <= 100) { await commit(calc.id); return { edited: true, plan: i }; }
    tries.push(`plan ${i + 1}: ₹${rupees(out)} outstanding`);
  }
  throw new Error(`could not make Shopify's total match the ₹${rupees(paidPaise)} paid (${tries.join('; ').slice(0, 200)})`);
}

async function markPaid(env, orderId) {
  const d = await gql(env, `mutation($input:OrderMarkAsPaidInput!){ orderMarkAsPaid(input:$input){ order{ id displayFinancialStatus } userErrors{ field message } } }`, { input: { id: `gid://shopify/Order/${orderId}` } });
  userErr(d, 'orderMarkAsPaid');
  return d.orderMarkAsPaid.order?.displayFinancialStatus || '';
}

async function appendNote(env, orderId, oldNote, line) {
  const note = [oldNote, line].filter(Boolean).join('\n').slice(0, 5000);
  const d = await gql(env, `mutation($input:OrderInput!){ orderUpdate(input:$input){ order{ id } userErrors{ field message } } }`, { input: { id: `gid://shopify/Order/${orderId}`, note } });
  userErr(d, 'orderUpdate');
}

/** After the money lands: discount (if Shopify agrees), mark paid, retag, note. Never throws. */
export async function markPrepaid(env, row, { pct, paidPaise, txnid, line: given, tags = [] }) {
  const orderId = String(row.order_id);
  const gid = `gid://shopify/Order/${orderId}`;
  const line = given || `COD converted to prepaid via WhatsApp: paid ₹${rupees(paidPaise)} online (${pct}% prepaid discount), txn ${txnid}.`;
  let problem = '';
  try { await discountOrder(env, orderId, { pct, paidPaise, note: line }); } catch (e) { problem = String(e.message || e); }
  try { await markPaid(env, orderId); } catch (e) { problem = (problem ? problem + ' | ' : '') + String(e.message || e); }
  await removeTags(env, gid, ['cod-unconfirmed', 'cod']).catch(() => {});
  await addTags(env, gid, ['prepaid', 'cod-converted-prepaid', ...tags, ...(problem ? ['prepaid-needs-attention'] : [])]).catch(() => {});
  try {
    const cur = await liveOrder(env, orderId);
    await appendNote(env, orderId, cur?.note || '', line + (problem ? ` NEEDS ATTENTION: ${problem}` : ''));
  } catch (e) { problem = problem || String(e.message || e); }
  return { problem };
}

/**
 * The money is in (PayU return or poll): claim once, then Shopify, then Shiprocket, then tell the customer.
 * Returns { ok, already? }.
 */
export async function completeConversion(env, ctx, row, { txnid, amountPaise }) {
  const orderId = String(row.order_id);
  const claim = await env.DB.prepare('UPDATE orders SET converted_at=?, paid_paise=? WHERE order_id=? AND converted_at IS NULL RETURNING order_id').bind(now(), amountPaise, orderId).first();
  if (!claim) return { ok: true, already: true };
  await env.DB.prepare("UPDATE orders SET status='paid', confirmed_at=COALESCE(confirmed_at,?) WHERE order_id=?").bind(now(), orderId).run();
  const job = (async () => {
    const pct = Number(row.convert_pct) || discountPct(env);
    const expected = Number(row.convert_payable_paise) || 0;
    const issues = [];
    if (expected && Math.abs(expected - amountPaise) > 100) issues.push(`paid ₹${rupees(amountPaise)} but the offer was ₹${rupees(expected)}`);
    const { problem } = await markPrepaid(env, row, { pct, paidPaise: amountPaise, txnid });
    if (problem) issues.push(problem);
    /* Shiprocket: a parcel booked as COD in the meantime is re-booked as prepaid (new label), or flagged if it left */
    const ship = await reconcileShipment(env, row).catch((e) => ({ state: 'error', note: String(e.message || e) }));
    if (ship.state === 'picked' || ship.state === 'error') issues.push(`Shiprocket: ${ship.note}`);
    if (issues.length) await addTags(env, `gid://shopify/Order/${orderId}`, ['prepaid-needs-attention']).catch(() => {});
    await env.DB.prepare('DELETE FROM wa_pending WHERE order_id=?').bind(orderId).run().catch(() => {});
    await logMsg(env, { direction: 'in', phone: row.phone, trigger: 'convert', template: `${pct}% ₹${rupees(amountPaise)}`, status: issues.length ? 'needs_attention' : 'converted', orderName: row.order_name, error: issues.join(' | ').slice(0, 300), preview: `Paid ${inr(amountPaise)} online (${pct}% off), txn ${txnid}${ship.state === 'rebook' ? '. COD booking cancelled: book it again (prepaid) and print the new label' : ''}` });
    await fireTrigger(env, 'prepaid_paid', { to: row.phone, vars: { name: row.first_name, order: row.order_name, total: rupees(amountPaise) }, orderName: row.order_name });
  })().catch((e) => console.error('convert', e));
  if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
  return { ok: true };
}

/**
 * Dashboard "Mark as prepaid": the customer paid some other way (UPI to you, bank transfer …), so nothing is to be
 * collected on delivery. amountPaise = what they paid now (default: the whole COD balance). Paying less than the
 * balance is taken as a discount: Shopify's total is brought down to match, like the pay-online offer.
 * Same reconciliation as a pay-online conversion: Shopify paid + tagged + noted, a COD booking not picked up yet is
 * cancelled for a prepaid re-book, one already with the courier is flagged. Returns { ok, shopify, shiprocket, notified }.
 */
export async function manualPrepaid(env, orderId, { amountPaise, ref = '', notify = false } = {}) {
  const id = String(orderId);
  const row = await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(id).first();
  if (!row) throw new Error('Order not found');
  if (row.status === 'cancelled') throw new Error('This order is cancelled');
  if (row.method !== 'cod') throw new Error('This order is already prepaid');
  if (row.converted_at) throw new Error('Already marked prepaid');
  const ship = await env.DB.prepare('SELECT stage, status FROM shipments WHERE order_id=?').bind(id).first();
  if (ship && ship.status !== 'cancelled' && ship.stage === 'delivered') throw new Error('Already delivered: the courier collected the cash');
  const due = codDue(row);
  if (due <= 0) throw new Error('Nothing left to collect on this order');
  const amt = amountPaise == null || amountPaise === '' ? due : Math.round(Number(amountPaise));
  if (!Number.isFinite(amt) || amt < 100) throw new Error('Enter the amount the customer paid');
  if (amt > due + 100) throw new Error(`₹${rupees(amt)} is more than the ₹${rupees(due)} still due`);
  const off = Math.max(0, due - amt), pct = off > 100 ? Math.round((off * 100) / due) : 0;
  const cleanRef = String(ref || '').replace(/[^\w .:/#@-]/g, '').trim().slice(0, 60);
  const txn = 'manual' + (cleanRef ? ':' + cleanRef : '');
  const t = now();
  const claim = await env.DB.prepare('UPDATE orders SET converted_at=?, paid_paise=?, convert_txnid=?, convert_pct=? WHERE order_id=? AND converted_at IS NULL RETURNING order_id')
    .bind(t, amt + (Number(row.advance_paise) || 0), txn, pct, id).first();
  if (!claim) throw new Error('Already marked prepaid');
  await env.DB.prepare("UPDATE orders SET status='paid', confirmed_at=COALESCE(confirmed_at,?) WHERE order_id=?").bind(t, id).run();
  const line = `Marked prepaid from the dashboard: customer paid ₹${rupees(amt)}${cleanRef ? ` (ref ${cleanRef})` : ''}${off > 100 ? `, ₹${rupees(off)} less than the COD balance (taken as a discount)` : ''}. Nothing to collect on delivery.`;
  const { problem } = await markPrepaid(env, row, { pct, paidPaise: amt, txnid: txn, line, tags: ['marked-prepaid'] });
  const sr = await reconcileShipment(env, row).catch((e) => ({ state: 'error', note: String(e.message || e) }));
  if (sr.state === 'picked' || sr.state === 'error') await addTags(env, `gid://shopify/Order/${id}`, ['prepaid-needs-attention']).catch(() => {});
  await env.DB.prepare('DELETE FROM wa_pending WHERE order_id=?').bind(id).run().catch(() => {});
  let notified = false;
  if (notify && row.phone) {
    const r = await fireTrigger(env, 'prepaid_paid', { to: row.phone, vars: { name: row.first_name, order: row.order_name, total: rupees(amt) }, orderName: row.order_name }).catch(() => ({}));
    notified = !!r?.ok;
  }
  return { ok: true, paid: amt / 100, discount: off / 100, shopify: problem || 'ok', shiprocket: sr.state, shiprocket_note: sr.note || '', notified };
}

/** After a conversion: make sure no courier will collect cash. */
export async function reconcileShipment(env, row) {
  const rec = await liveBooking(env, row.order_id);
  if (!rec) return { state: 'none' };                 /* books as prepaid later */
  const { stopShipment } = await import('./ship-cancel.js');
  const r = await stopShipment(env, row.order_id, 'Customer paid online: re-book as prepaid');
  if (r.state === 'cancelled') { await addTags(env, `gid://shopify/Order/${row.order_id}`, ['relabel-prepaid']).catch(() => {}); return { state: 'rebook' }; }
  if (r.state === 'picked') return { state: 'picked', note: `already with the courier as COD (AWB ${rec.awb}): convert it to prepaid in Shiprocket (Delhivery / Ecom Express, before out for delivery) or refund` };
  return { state: 'error', note: r.note || 'could not cancel the COD booking' };
}

/* ---------------- PayU return (surl / furl) ---------------- */

export async function handlePaid(req, env0, ctx) {
  const env = await withSettings(env0);
  const form = await req.formData().catch(() => null);
  const r = form && (await verifyResponse(env, form));
  const store = String(env.STORE_URL || 'https://www.inkkulture.in').replace(/\/$/, '');
  const shop = `<a class="btn y" href="${esc(store)}">Back to Ink Kulture</a>`;
  const back = (q, row) => {
    /* back to the branded page when we know the order: it shows the result itself */
    if (row && store && env.STORE_URL) return null;
    return q === 'paid'
      ? page('Payment received', `Thank you${row?.first_name ? ', ' + esc(row.first_name) : ''}! Order ${esc(row?.order_name || '')} is now prepaid. We'll pack it and ship it first.`, shop)
      : page('Payment didn’t go through', 'No money was taken, or it will be refunded automatically by your bank. Your Cash on Delivery order is still active.', shop);
  };
  const toStore = async (row, q) => { const k = await payKey(env, row.order_id); return Response.redirect(`${store}/pages/pay?k=${k}&r=${q}`, 303); };
  if (!r) return back('failed') || page('Payment didn’t go through', 'Your Cash on Delivery order is still active.', shop);

  const orderId = String(r.udf1 || '');
  const row = /^\d{1,25}$/.test(orderId) && (await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(orderId).first());
  if (!row) return page('Payment didn’t go through', 'Your Cash on Delivery order is still active.', shop);
  const reply = async (q) => back(q, row) || toStore(row, q);
  if (row.converted_at) return reply('paid');
  /* Any conversion txnid we issued for this order counts (a customer may open the link twice and pay in
     the first tab). PayU's response hash already covers txnid, amount and udf1 = this order. */
  const ours = r.txnid === row.convert_txnid || /^IKC[A-Z0-9]{6,}$/.test(String(r.txnid || ''));
  if (String(r.status).toLowerCase() !== 'success' || !ours) {
    await logMsg(env, { direction: 'in', phone: row.phone, trigger: 'convert', template: 'payu', status: 'failed', orderName: row.order_name, error: `status=${r.status} txnid=${r.txnid}` });
    return reply('failed');
  }
  await completeConversion(env, ctx, row, { txnid: r.txnid, amountPaise: paise(r.amount) });
  return reply('paid');
}

/* ---------------- the offer ---------------- */

/** When auto-booking will ship this order: the end of its editing window, moved into booking hours (lib/auto-book.js). */
export function shipBy(env, createdAt, cfgBook) {
  const IST = 19800;
  const c = cfgBook || { edit_h: 2, from: 9, to: 19 };
  let t = Number(createdAt) + Math.round(c.edit_h * 3600);
  const d = new Date((t + IST) * 1000), h = d.getUTCHours() + d.getUTCMinutes() / 60;
  const dayStart = t - ((d.getUTCHours() * 3600) + d.getUTCMinutes() * 60 + d.getUTCSeconds());
  if (h < c.from) t = dayStart + c.from * 3600;
  else if (h >= c.to) t = dayStart + 86400 + c.from * 3600;
  return t;
}
/** "4:35 PM today" / "9:00 AM tomorrow" (IST) */
export function untilText(ts, nowTs = now()) {
  const IST = 19800;
  const day = (x) => new Date((x + IST) * 1000).toISOString().slice(0, 10);
  const d = new Date((ts + IST) * 1000);
  const hh = d.getUTCHours(), mm = String(d.getUTCMinutes()).padStart(2, '0');
  const clock = `${((hh + 11) % 12) + 1}:${mm} ${hh < 12 ? 'AM' : 'PM'}`;
  return `${clock} ${day(ts) === day(nowTs) ? 'today' : day(ts) === day(nowTs + 86400) ? 'tomorrow' : 'on ' + d.toUTCString().slice(0, 11)}`;
}

/** "30 minutes", "1 hour", "90 minutes", "2 hours" */
export const validity = (min) => (min % 60 === 0 ? `${min / 60} hour${min === 60 ? '' : 's'}` : `${min} minutes`);

/** Free in-chat message with a "Pay ₹… now" button (only inside the 24 h window, Cloud API). */
async function sendCta(env, row, q, link, minutes, until = '') {
  /* 15 Dec 2026 (owner): a limited-time offer, plainly optional */
  const body = `Limited-time offer for order ${row.order_name} ⏳\n\nPay ${inr(q.payable)} online instead of ${inr(q.total)} cash on delivery and save ${inr(q.discount)}. Valid till ${until || untilText(now() + minutes * 60)}.\n\nPrefer Cash on Delivery? Just ignore this message, your order ships as planned.`;
  const res = await fetch(`https://graph.facebook.com/v21.0/${env.REPLY_ROUTE?.phoneId || env.WA_PHONE_ID}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.WA_TOKEN}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '91' + row.phone, type: 'interactive',
      interactive: { type: 'cta_url', body: { text: body }, footer: { text: 'Secure payment on inkkulture.in' }, action: { name: 'cta_url', parameters: { display_text: `Pay ${inr(q.payable)} Online`.slice(0, 20), url: link } } } }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(j.error?.message || 'HTTP ' + res.status);
  await logMsg(env, { direction: 'out', phone: row.phone, trigger: 'cod_to_prepaid', template: 'in-chat pay button', status: 'sent', wamid: j.messages?.[0]?.id || '', orderName: row.order_name, preview: `${body}\n\n[ Pay ${inr(q.payable)} Online ] button → ${link}` });
  return { ok: true };
}

/** Razorpay Payment Link for exactly this amount, expiring with the offer; the pay page sends the customer to it. */
async function makeRzpLink(env, row, q, exp) {
  if (!rzpReady(env)) throw new Error('Razorpay keys missing: cannot make the pay link');
  const txnid = `IKL${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const l = await rzpPayLink(env, { txnid, paise: q.payable, expireBy: exp, desc: `Ink Kulture order ${row.order_name}: ${inr(q.discount)} off for paying online`,
    name: row.first_name, phone: row.phone, orderId: row.order_id, callbackUrl: `${env.WORKER_URL}/api/wa/rzp-return` });
  await env.DB.prepare('UPDATE orders SET convert_txnid=?, convert_pct=?, convert_payable_paise=?, convert_link_id=?, convert_link_url=? WHERE order_id=?')
    .bind(txnid, q.pct, q.payable, l.id, l.short_url, row.order_id).run();
  return l;
}

/** The order message with the pay button went out (ik_order_confirm_v2): the offer is open from now for
    `window_min` (packing / booking waits), and the separate offer message is not sent. */
export async function openOffer(env, orderId) {
  const c = convertCfg(env), t = now();
  await env.DB.prepare('UPDATE orders SET convert_offer_at=?, convert_expires_at=?, convert_pct=? WHERE order_id=? AND convert_offer_at IS NULL AND converted_at IS NULL')
    .bind(t, t + (c.window_min || c.minutes) * 60, c.pct, String(orderId)).run();
}

/**
 * "Pay Online & Save" tapped on the order message: { state: 'open', q, exp, link } with the inkkulture.in pay page
 * (the Razorpay link made or reused behind it), else the state (paid | expired | booked | cancelled | not_cod | off).
 */
export async function payTap(env0, orderId) {
  const env = env0.SETTINGS ? env0 : await withSettings(env0);
  const c = convertCfg(env), t = now();
  const st = await offerState(env, orderId);
  if (st.state !== 'open') return { state: st.state };
  const row = st.row;
  if (c.mode !== 'on' && !row.convert_offer_at) return { state: 'off' };
  const exp = Number(row.convert_expires_at) > t ? Number(row.convert_expires_at) : t + (c.window_min || c.minutes) * 60;
  if (exp - t < 5 * 60) return { state: 'expired' };
  const pct = Number(row.convert_pct) || c.pct;
  const q = await quoteConversion(env, row, pct);
  if (q.cancelled) return { state: 'cancelled' };
  if (q.fulfilled) return { state: 'booked' };
  if (q.missing || /^paid|partial/i.test(q.financial)) return { state: /^paid/i.test(q.financial) ? 'paid' : 'not_cod' };
  await env.DB.prepare('UPDATE orders SET convert_offer_at=COALESCE(convert_offer_at, ?), convert_expires_at=?, convert_pct=? WHERE order_id=?').bind(t, exp, pct, String(row.order_id)).run();
  if (c.gateway === 'rzp_link' && !(row.convert_link_url && Number(row.convert_payable_paise) === Number(q.payable))) await makeRzpLink(env, row, q, exp);
  return { state: 'open', q, exp, link: await storePayLink(env, row.order_id) };
}

/** One order: quote, open the window, send (in-chat when we can, else the template). */
export async function sendOffer(env, row, c = convertCfg(env), { expiresAt = 0, force = false, templateOnly = false } = {}) {
  const t = now();
  const exp = expiresAt || t + c.minutes * 60;
  const minutes = Math.max(5, Math.round((exp - t) / 60));
  const until = expiresAt ? untilText(exp, t) : '';
  await env.DB.prepare('UPDATE orders SET convert_offer_at=?, convert_expires_at=?, convert_pct=? WHERE order_id=?').bind(t, exp, c.pct, row.order_id).run();
  const q = await quoteConversion(env, row, c.pct);
  /* partly paid in Shopify = GoKwik partial COD even if the advance never reached our row: no offer */
  if (q.missing || q.cancelled || q.fulfilled || /^paid|partial/i.test(q.financial)) {
    await env.DB.prepare('UPDATE orders SET convert_expires_at=? WHERE order_id=?').bind(t, row.order_id).run().catch(() => {});
    return { skipped: true };
  }
  /* 15 Dec 2026 (owner): the customer always gets the inkkulture.in pay page, never the Razorpay link itself;
     the page's Pay button goes to the Razorpay link through /api/convert/go */
  let link = await storePayLink(env, row.order_id);
  if (c.gateway === 'rzp_link') { const l = await makeRzpLink(env, row, q, exp); if (!link) link = l.short_url; }
  const lastIn = await env.DB.prepare("SELECT ts FROM messages WHERE phone=? AND direction='in' ORDER BY id DESC LIMIT 1").bind(String(row.phone)).first();
  const { viaG4w } = await import('./whatsapp.js');
  if (!templateOnly && lastIn && Number(lastIn.ts) > t - 23 * 3600 && !viaG4w(env) && env.WA_PHONE_ID && env.WA_TOKEN) {
    try { return await sendCta(env, { ...row, convert_pct: c.pct }, q, link, minutes, until); } catch (e) { console.error('convert cta', e.message); /* template below */ }
  }
  return fireTrigger(env, 'cod_to_prepaid', {
    force,
    to: row.phone, orderId: row.order_id, orderName: row.order_name,
    vars: { name: row.first_name, order: row.order_name, total: whole(q.total), newtotal: whole(q.payable), save: whole(q.discount), until: until || `the next ${validity(minutes)}`, pct: String(q.pct), mins: String(minutes), hours: String(Math.round((minutes / 60) * 10) / 10), pay: link, paykey: await payKey(env, row.order_id) },
  });
}

const TEST_DDL = 'CREATE TABLE IF NOT EXISTS convert_tests (tid TEXT PRIMARY KEY, order_id TEXT, link_id TEXT, link_url TEXT, pct INT, total BIGINT, payable BIGINT, expires_at BIGINT, created_at BIGINT)';
/** Test ids start with 99 and have 16+ digits; Shopify order ids are 13-14 digits. */
export const isTestId = (id) => /^99\d{14,23}$/.test(String(id || ''));

/** The store pay page for a TEST offer: shows the quoted order and sends to the test Razorpay link. Writes nothing. */
async function testConvertApi(env, tid, b) {
  const tr = await env.DB.prepare('SELECT * FROM convert_tests WHERE tid=?').bind(String(tid)).first().catch(() => null);
  if (!tr) return { ok: true, state: 'invalid' };
  const row = await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(String(tr.order_id)).first();
  const base = { order: `${row?.order_name || ''} (TEST)`, name: row?.first_name || '' };
  if (b.op === 'paid') return { ok: true, ...base, state: await embedPaid(env, b, rcpt(tid)) === 'success' ? 'paid' : 'failed' };
  if (b.op === 'status' || b.op === 'info' || !b.op) {
    const s = await rzpLinkStatus(env, tr.link_id).catch(() => null);
    const e = s?.status === 'paid' ? null : await verifyRzp(env, rcpt(tid)).catch(() => null);
    if (s?.status === 'paid' || e?.status === 'success') return { ok: true, ...base, state: 'paid' };
    if (b.op === 'status') return { ok: true, ...base, state: 'pending' };
  }
  if (now() > Number(tr.expires_at)) return { ok: true, ...base, state: 'expired' };
  let items = [];
  try { items = row ? (await quoteConversion(env, row, Number(tr.pct))).items || [] : []; } catch { /* items are optional */ }
  const info = { ok: true, ...base, state: 'open', pct: Number(tr.pct), total: Number(tr.total), payable: Number(tr.payable), discount: Number(tr.total) - Number(tr.payable), items, expires_at: Number(tr.expires_at) };
  if (b.op !== 'start') return info;
  const checkout = await embedOrder(env, { receipt: rcpt(tid), paise: info.payable, desc: `TEST - order ${row?.order_name || ''}: ${inr(info.discount)} off for paying online`, phone: tr.phone || '', name: '', notes: { test: String(tid) } });
  return { ...info, checkout, link: tr.link_url, payu: goForm(env, b.k) };
}

/* Embedded Razorpay Checkout (Dec 2026, owner: pay on inkkulture.in itself, no Razorpay page). One receipt per offer,
 * so the sweep / status poll can find a payment by receipt even if the customer closed the page. */
const rcpt = (id) => `IKR-${id}`;
async function embedOrder(env, { receipt, paise: amt, desc, phone, name, email = '', notes }) {
  try {
    const o = await rzp(env, 'POST', '/orders', { amount: Math.round(amt), currency: 'INR', receipt, payment_capture: 1, notes: { kind: 'cod_to_prepaid', ...notes } });
    const ph = String(phone || '').replace(/\D/g, '').slice(-10);
    return { key: rzpKeyId(env), order_id: o.id, amount: o.amount, currency: 'INR', name: 'Ink Kulture', description: String(desc).slice(0, 250),
      prefill: { ...(ph.length === 10 ? { contact: '+91' + ph, email: String(email || `orders+${ph}@inkkulture.in`) } : {}), ...(name ? { name: String(name) } : {}) } };
  } catch (e) { console.error('embed order', receipt, e.message); return null; }
}
/** The page's Checkout success: the signature, then Razorpay's own answer for that order, must match our receipt. */
async function embedPaid(env, b, receipt) {
  const oid = String(b.razorpay_order_id || ''), pid = String(b.razorpay_payment_id || '');
  if (!(await rzpSignatureOk(env, oid, pid, String(b.razorpay_signature || '')))) return 'failed';
  const v = await verifyRzpOrder(env, oid).catch(() => null);
  if (!v || v.receipt !== receipt) return 'failed';
  return v.status === 'success' ? 'success' : 'pending';
}

/** The live store page only knows PayU forms: a POST form to /api/convert/go, which 303s to the Razorpay link. */
const goForm = (env, k) => ({ action: `${String(env.WORKER_URL || 'https://ik-checkout.vercel.app').replace(/\/$/, '')}/api/convert/go`, fields: { k: String(k) } });

export async function handleConvertGo(req, env0) {
  const env = await withSettings(env0);
  const f = await req.formData().catch(() => null);
  const k = String(f?.get('k') || '');
  const id = await parseKey(env, k);
  let url = '';
  if (id && isTestId(id)) {
    const tr = await env.DB.prepare('SELECT link_url, expires_at FROM convert_tests WHERE tid=?').bind(String(id)).first().catch(() => null);
    if (tr && now() <= Number(tr.expires_at)) url = tr.link_url;
  } else if (id) {
    const row = await env.DB.prepare('SELECT convert_link_url, converted_at FROM orders WHERE order_id=?').bind(String(id)).first();
    if (row?.convert_link_url && !row.converted_at) url = row.convert_link_url;
  }
  const store = String(env.STORE_URL || 'https://www.inkkulture.in').replace(/\/$/, '');
  return new Response(null, { status: 303, headers: { Location: url && /^https:\/\/(rzp\.io|razorpay\.me|pages\.razorpay\.com)\//.test(url) ? url : `${store}/pages/pay?k=${encodeURIComponent(k)}&r=failed` } });
}

/**
 * Dec 2026 (owner): a TEST of the offer to the owner's own WhatsApp. Quotes a recent plain COD order (read only: the
 * order row and Shopify are not changed), makes a real Razorpay Payment Link for that amount (expires with the offer
 * window) and sends the offer text with the link to `to`. The link is not stored on the order, so paying it never
 * marks the real order paid.
 */
export async function sendTestOffer(env0, { to, order = '', rupees: fixed = 0, quiet = false } = {}) {
  const env = await withSettings(env0);
  const c = convertCfg(env);
  const phone = String(to || '').replace(/\D/g, '').slice(-10);
  if (phone.length !== 10) throw new Error('Enter a 10-digit number for the test');
  if (!rzpReady(env)) throw new Error('Razorpay keys missing: cannot make the pay link');
  const row = order
    ? await env.DB.prepare('SELECT * FROM orders WHERE order_name=?').bind(String(order)).first()
    : await env.DB.prepare("SELECT * FROM orders WHERE method='cod' AND COALESCE(advance_paise,0)=0 AND status<>'cancelled' AND order_id IS NOT NULL ORDER BY created_at DESC LIMIT 1").first();
  if (!row) throw new Error('No COD order to quote');
  const q = await quoteConversion(env, row, c.pct);
  if (q.missing) throw new Error('Order not found in Shopify');
  if (Number(fixed) >= 1) { q.payable = Math.round(Number(fixed) * 100); q.discount = Math.max(0, q.total - q.payable); }
  const t = now(), exp = t + (c.window_min || 120) * 60;
  const tid = `99${Date.now()}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
  const store = String(env.STORE_URL || 'https://www.inkkulture.in').replace(/\/$/, '');
  const payUrl = `${store}/pages/pay?k=${await payKey(env, tid)}`;
  const txnid = `IKT${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const l = await rzpPayLink(env, { txnid, paise: q.payable, expireBy: exp, desc: `TEST - Ink Kulture order ${row.order_name}: ${inr(q.discount)} off for paying online`,
    name: 'Test', phone, orderId: `TEST-${row.order_id}`, callbackUrl: payUrl });
  await env.DB.prepare(TEST_DDL).run();
  await env.DB.prepare('ALTER TABLE convert_tests ADD COLUMN IF NOT EXISTS phone TEXT').run();
  await env.DB.prepare('INSERT INTO convert_tests (tid, order_id, link_id, link_url, pct, total, payable, expires_at, created_at, phone) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(tid, String(row.order_id), l.id, l.short_url, q.pct, q.total, q.payable, exp, t, phone).run();
  if (quiet) return { ok: true, link: payUrl, order: row.order_name, total: q.total, discount: q.discount, payable: q.payable, expires_at: exp };
  const text = `[TEST] Hi ${row.first_name || 'there'}! Pay for order ${row.order_name} online now and save ${inr(q.discount)}: ${inr(q.payable)} instead of ${inr(q.total)} cash on delivery.\n\nThis offer is valid till ${untilText(exp, t)}, before your parcel ships. Prepaid orders are packed and shipped first.\n\nPay ${inr(q.payable)} now: ${payUrl}`;
  const r = await sendText(env, '91' + phone, text);
  await logMsg(env, { direction: 'out', phone, trigger: 'cod_to_prepaid', template: 'test (rzp link)', status: r?.ok ? 'sent' : 'failed', wamid: r?.id || '', orderName: row.order_name, preview: text }).catch(() => {});
  return { ok: true, sent: !!r?.ok, error: r?.error || '', link: payUrl, rzp_link: l.short_url, link_id: l.id, order: row.order_name, total: q.total, discount: q.discount, payable: q.payable, expires_at: exp };
}

/**
 * Right after the customer confirms (or corrects) their delivery address: offer pay-online for `minutes`, once per
 * order. Skips orders that are not plain COD, already paid / offered, cancelled or booked. Never throws.
 */
export async function offerAfterAddress(env, orderId) {
  try {
    const c = convertCfg(env);
    if (c.mode !== 'on') return { skipped: 'off' };
    /* Nov 2026: the offer goes out 3 minutes after the order (offerAfterOrder), not on address confirmation */
    if (!c.after_confirm && c.delay_min > 0) return { skipped: 'sent after the order' };
    const st = await offerState(env, orderId);
    if (st.state !== 'open' || st.row.convert_offer_at || st.row.status !== 'placed') return { skipped: st.state === 'open' ? 'already offered' : st.state };
    /* claim it first: a double tap on "Address is correct" sends one offer */
    const claim = await env.DB.prepare('UPDATE orders SET convert_offer_at=? WHERE order_id=? AND convert_offer_at IS NULL RETURNING order_id').bind(now(), String(orderId)).first();
    if (!claim) return { skipped: 'already offered' };
    return await sendOffer(env, st.row, c);
  } catch (e) {
    console.error('offerAfterAddress', orderId, e.message);
    return { ok: false, error: String(e.message || e) };
  }
}

/**
 * The cron (old env mode only): COD orders placed `delay_min` ago (and less than a day), not partial COD, not paid, not booked, never
 * offered. The legacy env mode keeps its old rule (unconfirmed only). 25 per run.
 */
export async function offerPrepaidConversion(env0) {
  if (!env0.DB) return { offered: 0 };
  const env = await withSettings(env0);
  const c = convertCfg(env);
  if (rzpReady(env)) await sweepEmbeds(env).catch((e) => console.error('sweepEmbeds', e.message));
  if (c.mode === 'off') return { offered: 0, skipped: 'off' };
  const t = now();
  let linkPaid = 0;
  try { if (rzpReady(env)) linkPaid = await sweepLinks(env); } catch (e) { console.error('sweepLinks', e.message); }
  if (c.mode === 'on') return c.after_confirm ? { offered: 0, skipped: 'sent on confirm', link_paid: linkPaid } : { ...(await offerAfterOrder(env, c, t)), link_paid: linkPaid };
  const { results } = await env.DB.prepare(
    `SELECT o.* FROM orders o LEFT JOIN shipments s ON s.order_id=o.order_id AND LENGTH(COALESCE(s.awb,'')) > 0 AND COALESCE(s.status,'')<>'cancelled'
     WHERE s.order_id IS NULL AND o.method='cod' AND o.status='placed' AND o.converted_at IS NULL AND COALESCE(o.advance_paise,0)=0
       AND o.convert_offer_at IS NULL AND o.order_id IS NOT NULL AND o.shipped_at IS NULL AND o.created_at<? AND o.created_at>?
       ${c.mode === 'legacy' ? 'AND o.confirmed_at IS NULL' : ''}
     ORDER BY o.created_at LIMIT 25`,
  ).bind(t - c.delay_min * 60, t - (c.mode === 'legacy' ? 5 : 1) * 86400).all();
  let n = 0;
  for (const row of results) {
    try { const r = await sendOffer(env, row, c); if (r?.ok) n++; }
    catch (e) { console.error('convertOffer', row.order_id, e.message); }
  }
  return { offered: n };
}

/**
 * Nov 2026 (owner): every plain COD order gets the offer `delay_min` (3) minutes after it is placed, open until the
 * parcel is due to ship. 8 am - 10 pm IST only (no offers at night: a night order gets it at 8 am, if it is still
 * before shipping). Partial COD (advance paid), already offered, paid, cancelled or booked orders are skipped.
 */
async function offerAfterOrder(env, c, t) {
  const m = (() => { const d = new Date((t + 19800) * 1000); return d.getUTCHours() * 60 + d.getUTCMinutes(); })();
  if (m < 8 * 60 || m >= 22 * 60) return { offered: 0, skipped: 'night' };
  const { bookCfg } = await import('./auto-book.js');
  const bc = bookCfg(env);
  const { results } = await env.DB.prepare(
    `SELECT o.* FROM orders o LEFT JOIN shipments s ON s.order_id=o.order_id AND LENGTH(COALESCE(s.awb,'')) > 0 AND COALESCE(s.status,'')<>'cancelled'
     WHERE s.order_id IS NULL AND o.method='cod' AND o.status='placed' AND o.converted_at IS NULL AND COALESCE(o.advance_paise,0)=0
       AND o.convert_offer_at IS NULL AND o.order_id IS NOT NULL AND o.shipped_at IS NULL AND o.created_at<? AND o.created_at>?
     ORDER BY o.created_at LIMIT 25`,
  ).bind(t - c.delay_min * 60, t - 86400).all();
  let n = 0;
  for (const row of results) {
    /* Dec 2026: a fixed window from the moment it is sent (packing waits for it), else until the parcel is due to ship */
    const exp = c.window_min ? t + c.window_min * 60 : shipBy(env, row.created_at, bc);
    /* claim first, so two cron runs never send twice */
    const claim = await env.DB.prepare('UPDATE orders SET convert_offer_at=? WHERE order_id=? AND convert_offer_at IS NULL RETURNING order_id').bind(t, String(row.order_id)).first();
    if (!claim) continue;
    if (exp - t < 15 * 60) continue;   /* ships in minutes anyway: no offer (marked so it is not retried) */
    try { const r = await sendOffer(env, row, c, { expiresAt: exp }); if (r?.ok) n++; }
    catch (e) { console.error('convertOffer', row.order_id, e.message); }
  }
  return { offered: n };
}

/**
 * Dec 2026 (owner): one-off push of the pay-online offer to every confirmed COD order that is not packed or shipped,
 * all open till the same time. `ids` = Shopify order ids picked by the dashboard. Claims each order first, so a
 * repeated press never sends twice; stops after ~40 s and returns how many are left (the dashboard calls again).
 */
export async function bulkOffer(env0, ids, { until, dry = false } = {}) {
  const env = await withSettings(env0);
  const c = convertCfg(env), t = now(), exp = Number(until) || 0;
  if (exp < t + 15 * 60) throw new Error('Pick an end time at least 15 minutes from now');
  const rows = [];
  for (const id of ids) {
    const r = await env.DB.prepare("SELECT * FROM orders WHERE order_id=? AND method='cod' AND status='placed' AND converted_at IS NULL AND COALESCE(advance_paise,0)=0 AND packed_at IS NULL AND shipped_at IS NULL AND (convert_offer_at IS NULL OR convert_offer_at < ?)").bind(String(id), t - 6 * 3600).first();
    if (r) rows.push(r);
  }
  if (dry) {
    let total = 0, pay = 0;
    for (const r of rows) { const q = await quoteConversion(env, r, c.pct).catch(() => null); if (q && !q.missing) { total += q.total; pay += q.payable; } }
    return { ok: true, count: rows.length, until: untilText(exp, t), total, payable: pay };
  }
  let sent = 0, skipped = 0, failed = 0; const start = Date.now();
  for (const r of rows) {
    if (Date.now() - start > 40000) break;
    const claim = await env.DB.prepare('UPDATE orders SET convert_offer_at=? WHERE order_id=? AND (convert_offer_at IS NULL OR convert_offer_at < ?) RETURNING order_id').bind(t, String(r.order_id), t - 6 * 3600).first();
    if (!claim) continue;
    try { const x = await sendOffer(env, r, c, { expiresAt: exp, force: true, templateOnly: true }); if (x?.skipped) skipped++; else if (x?.ok === false) failed++; else sent++; }
    catch (e) { failed++; console.error('bulkOffer', r.order_id, e.message); }
  }
  const left = rows.length - sent - skipped - failed;
  return { ok: true, sent, skipped, failed, left };
}

/* ---------------- the WhatsApp template (created from the dashboard, approved by Meta) ---------------- */

export const OFFER_TEMPLATE = {
  name: 'cod_prepaid_offer_v2', language: 'en', category: 'MARKETING', parameter_format: 'NAMED',
  components: [
    { type: 'HEADER', format: 'IMAGE' },
    { type: 'BODY', text: 'Hi {{name}}, your Ink Kulture order {{order}} is getting ready to ship.\n\nPay online now and get {{pct}}% off: pay ₹{{newtotal}} instead of ₹{{total}} cash on delivery.\n\nThis offer is valid for the next {{mins}} minutes only. Prepaid orders are packed and shipped first.',
      example: { body_text_named_params: [{ param_name: 'name', example: 'Riya' }, { param_name: 'order', example: '#1627' }, { param_name: 'pct', example: '20' }, { param_name: 'newtotal', example: '319' }, { param_name: 'total', example: '399' }, { param_name: 'mins', example: '30' }] } },
    { type: 'FOOTER', text: 'Reply STOP to stop offers' },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Pay online', url: 'https://www.inkkulture.in/pages/pay?k={{1}}', example: ['https://www.inkkulture.in/pages/pay?k=18951817658603-0123456789ab'] }] },
  ],
};

/* v3 (Nov 2026): the saving in rupees and the real deadline ("4:35 PM today"), before the parcel ships */
export const OFFER_TEMPLATE_V3 = {
  name: 'cod_prepaid_offer_v3', language: 'en', category: 'MARKETING', parameter_format: 'NAMED',
  components: [
    { type: 'HEADER', format: 'IMAGE' },
    { type: 'BODY', text: 'Hi {{name}}, your Ink Kulture order {{order}} is confirmed and getting ready to ship.\n\nPay online now and save ₹{{save}}: pay just ₹{{newtotal}} instead of ₹{{total}} cash on delivery.\n\nThis offer is valid till {{until}}, before your parcel ships. Prepaid orders are packed and shipped first.',
      example: { body_text_named_params: [{ param_name: 'name', example: 'Riya' }, { param_name: 'order', example: '#1627' }, { param_name: 'save', example: '79' }, { param_name: 'newtotal', example: '349' }, { param_name: 'total', example: '428' }, { param_name: 'until', example: '4:35 PM today' }] } },
    { type: 'FOOTER', text: 'Reply STOP to stop offers' },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Pay online', url: 'https://www.inkkulture.in/pages/pay?k={{1}}', example: ['https://www.inkkulture.in/pages/pay?k=18951817658603-0123456789ab'] }] },
  ],
};

/** Dashboard numbers: offers sent, paid, money in, discount given, last 30 days. */
export async function convertStats(env, days = 30) {
  const since = now() - days * 86400;
  const r = (await env.DB.prepare(`SELECT COUNT(*) AS offered, SUM(CASE WHEN converted_at IS NOT NULL THEN 1 ELSE 0 END) AS paid,
      SUM(CASE WHEN converted_at IS NOT NULL THEN COALESCE(paid_paise,0) ELSE 0 END) AS paid_paise,
      SUM(CASE WHEN converted_at IS NOT NULL THEN GREATEST(COALESCE(total_paise,0) - COALESCE(paid_paise,0), 0) ELSE 0 END) AS discount_paise,
      SUM(CASE WHEN converted_at IS NULL AND convert_started_at IS NOT NULL THEN 1 ELSE 0 END) AS tried
    FROM orders WHERE convert_offer_at>?`).bind(since).first()) || {};
  const n = (x) => Number(x) || 0;
  const open = (await env.DB.prepare(`SELECT order_id, order_name, convert_expires_at FROM orders WHERE convert_offer_at IS NOT NULL AND converted_at IS NULL AND convert_expires_at>? AND status='placed' ORDER BY convert_expires_at`).bind(now()).all()).results;
  return { days, offered: n(r.offered), paid: n(r.paid), rate: n(r.offered) ? Math.round((n(r.paid) * 1000) / n(r.offered)) / 10 : 0, revenue: n(r.paid_paise) / 100, discount: n(r.discount_paise) / 100, tried: n(r.tried), open: open.length };
}
