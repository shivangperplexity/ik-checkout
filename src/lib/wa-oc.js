// src/lib/wa-oc.js — buttons of the order check and the delivery-day messages (15 Dec 2026, owner's wording).
//
// Order check (template ik_order_confirm_v1, trigger order_confirm), right after a COD order:
//   (Meta allows no emoji on buttons, so the three buttons go without the owner's ✅ 📍 ❌.)
//   Confirm My Order -> OC_OK:<id>      order confirmed + address confirmed
//   Edit Address -> ADDR_EDIT:<id>  the address page (lib/wa-address.js), only while not packed
//   Cancel Order -> OC_CANCEL:<id>  asks once more: Yes, cancel (OC_CANCEL_YES) / No, keep it (OC_KEEP)
// ik_order_confirm_v2 (trigger order_confirm_pay, plain COD while the pay-online offer is on) adds
//   Pay Online & Save 20% -> OC_PAY:<id>  the inkkulture.in pay page in the chat (lib/wa-convert.js payTap)
// Delivery day (delivery_tomorrow the day before the expected delivery, and every failed-delivery message):
//   I'll receive it tomorrow  -> DT_OK:<id>       failed delivery: re-attempt; before delivery: a thank-you
//   Reschedule for other date -> DT_RESCHED:<id>  a list of dates -> DT_DATE:<id>:<YYYY-MM-DD>
// No links to this app's own address: everything happens in the chat.

import { logMsg, sendText } from './whatsapp.js';

const now = () => Math.floor(Date.now() / 1000);
const IST = 19800;
const day = (t) => new Date((t + IST) * 1000).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d + 'T06:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const isSunday = (d) => new Date(d + 'T06:00:00Z').getUTCDay() === 0;
const nice = (d) => new Date(d + 'T06:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
const due = (o) => (o.method === 'cod' && !o.converted_at ? Math.max(0, Math.round((Number(o.total_paise) - (Number(o.advance_paise) || 0)) / 100)) : 0);

/** The dates offered for "Reschedule for other date": from the day after tomorrow, Sundays skipped, five of them. */
export function dateChoices(t = now(), n = 5) {
  const out = [];
  let d = addDays(day(t), 2);
  while (out.length < n) { if (!isSunday(d)) out.push(d); d = addDays(d, 1); }
  return out;
}

/** OC_* / DT_* taps from a webhook payload (template quick replies, in-chat buttons and list rows). */
export function parseOcReplies(payload) {
  const out = [];
  for (const e of payload?.entry || []) for (const c of e.changes || []) for (const m of c.value?.messages || []) {
    const id = String(m.button?.payload || m.interactive?.button_reply?.id || m.interactive?.list_reply?.id || '');
    let hit = /^(OC_OK|OC_PAY|OC_CANCEL|OC_KEEP|OC_CANCEL_YES|DT_OK|DT_RESCHED):(\d{1,25})$/.exec(id);
    const phoneId = String(c.value?.metadata?.phone_number_id || '');
    if (hit) { out.push({ action: hit[1], orderId: hit[2], from: String(m.from || ''), phoneId }); continue; }
    hit = /^DT_DATE:(\d{1,25}):(\d{4}-\d{2}-\d{2})$/.exec(id);
    if (hit) out.push({ action: 'DT_DATE', orderId: hit[1], date: hit[2], from: String(m.from || ''), phoneId });
  }
  return out;
}
export const OC_PAYLOAD = /^(OC_OK|OC_PAY|OC_CANCEL|OC_KEEP|OC_CANCEL_YES|DT_OK|DT_RESCHED|DT_DATE):/;

/* in-chat buttons / list (the customer just tapped, so the 24 h window is open); plain text if that fails */
async function interactive(env, phone, interactive, fallback) {
  const r = await interactive0(env, phone, interactive, fallback);
  const shown = [interactive.body?.text, ...(interactive.action?.buttons || []).map((x) => '[' + x.reply.title + ']'), ...(interactive.action?.sections || []).flatMap((sx) => sx.rows.map((x) => '[' + x.title + ']'))].filter(Boolean).join(' ');
  await outLog(env, phone, r, shown);
  return r;
}
async function outLog(env, phone, r, text) {
  await logMsg(env, { direction: 'out', phone: String(phone).slice(-10), trigger: 'reply', template: 'oc-reply', status: r?.ok ? 'accepted' : 'failed', wamid: r?.id || '', error: r?.ok ? '' : String(r?.error || r?.skipped || ''), preview: text }).catch(() => {});
}
async function say(env, phone91, text) { const r = await sendText(env, phone91, text); await outLog(env, phone91, r, text); return r; }
async function interactive0(env, phone, interactive, fallback) {
  if (env.WA_PHONE_ID && env.WA_TOKEN) {
    try {
      const res = await fetch(`https://graph.facebook.com/v21.0/${env.REPLY_ROUTE?.phoneId || env.WA_PHONE_ID}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.WA_TOKEN}` },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '91' + phone, type: 'interactive', interactive }),
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.messages?.[0]?.id) return { ok: true, id: j.messages[0].id };
    } catch { /* plain text below */ }
  }
  return sendText(env, '91' + phone, fallback);
}
/* 18 Dec 2026 (owner): a follow-up question as an approved template first (works outside the 24 h window), the
   in-chat buttons only while it waits for approval */
async function askTpl(env, o, name, qrKind, qrDates, interactiveMsg, fallback) {
  const { metaSendTemplate } = await import('./whatsapp.js');
  const first = String(o.first_name || '').split(/\s+/)[0] || 'there';
  try {
    const id = await metaSendTemplate(env, { name, phone: o.phone, keys: ['1', '2'], values: [first, o.order_name], orderId: String(o.order_id), qrKind, qrDates });
    await outLog(env, o.phone, { ok: true, id }, `[${name}] ${o.order_name}`);
    return { ok: true, id };
  } catch (e) { console.error('askTpl', name, e.message); }
  return interactive(env, o.phone, interactiveMsg, fallback);
}
const rs = (p) => '₹' + (Math.round(Number(p) || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
/* the pay-online answer: a "Pay ₹… Online" button to the inkkulture.in pay page (never the Razorpay link itself) */
async function payMessage(env, phone, orderName, p, tag = '') {
  const { untilText } = await import('./wa-convert.js');
  /* same words as the offer after Confirm (lib/wa-convert.js sendCta) */
  const text = `${tag}Limited-time offer for order ${orderName} ⏳\n\nPay ${rs(p.q.payable)} online instead of ${rs(p.q.total)} cash on delivery and save ${rs(p.q.discount)}. Valid till ${untilText(p.exp)}.\n\nPrefer Cash on Delivery? Just ignore this message, your order ships as planned.`;
  return interactive(env, phone, { type: 'cta_url', body: { text }, footer: { text: 'Secure payment on inkkulture.in' }, action: { name: 'cta_url', parameters: { display_text: `Pay ${rs(p.q.payable)} Online`.slice(0, 20), url: p.link } } },
    `${text}\n\nPay here: ${p.link}`);
}
const payState = (orderName, state) => ({
  paid: `Order ${orderName} is already paid online ✅ Nothing more to do.`,
  expired: `The pay-online offer for order ${orderName} has ended. Your order ships as Cash on Delivery as planned.`,
  booked: `Order ${orderName} is already packed for shipping, so it stays Cash on Delivery.`,
  cancelled: `Order ${orderName} is cancelled.`,
}[state] || `Online payment isn't available for order ${orderName}. It stays Cash on Delivery as planned.`);
const buttons = (text, list) => ({ type: 'button', body: { text }, action: { buttons: list.map(([id, title]) => ({ type: 'reply', reply: { id, title: title.slice(0, 20) } })) } });

/** The order check, falling back to the older trigger (cod_placed / cod_confirm) until Meta approves it. */
export async function fireOrderConfirm(env, fallbackKey, args) {
  const { fireTrigger, metaTemplate } = await import('./whatsapp.js');
  const { triggerConfig } = await import('./settings.js');
  const cfg = triggerConfig(env, 'order_confirm');
  /* plain COD while the pay-online offer is on: the message with the pay button (ik_order_confirm_v2) once approved;
     sending it opens the offer window (packing waits for it) so no separate offer message goes out */
  const pc = triggerConfig(env, 'order_confirm_pay');
  if (cfg.enabled && pc.enabled && args.orderId) {
    try {
      const { convertCfg } = await import('./convert-cfg.js');
      const row = convertCfg(env).mode === 'on' ? await env.DB.prepare('SELECT method, advance_paise, converted_at FROM orders WHERE order_id=?').bind(String(args.orderId)).first() : null;
      if (row && row.method === 'cod' && !(Number(row.advance_paise) > 0) && !row.converted_at && (await metaTemplate(env, pc.name).catch(() => null))?.status === 'APPROVED') {
        const r = await fireTrigger(env, 'order_confirm_pay', args);
        if (r.ok) { const { openOffer } = await import('./wa-convert.js'); await openOffer(env, args.orderId).catch((e) => console.error('open offer', e.message)); }
        if (r.ok || r.skipped === 'duplicate' || r.deferred || r.skipped === 'nophone') return r;
      }
    } catch (e) { console.error('order confirm pay', e.message); }
  }
  let ready = false;
  if (cfg.enabled) { try { ready = (await metaTemplate(env, cfg.name))?.status === 'APPROVED'; } catch { ready = false; } }
  if (ready) {
    /* 18 Dec: Confirm / Cancel / Track Your Order once Meta approves it; fireTrigger falls back to v1 until then */
    /* 19 Dec: the urgent copy (v4) once approved; fireTrigger falls back to v1 until then */
    const r = await fireTrigger(env, 'order_confirm', { ...args, template: 'ik_order_confirm_v4' });
    if (r.ok || r.skipped === 'duplicate' || r.deferred || r.skipped === 'nophone') return r;
  }
  return fireTrigger(env, fallbackKey, args);
}

async function live(env, orderId) {
  return env.DB.prepare(`SELECT s.order_id, s.order_name, s.awb, s.provider, s.stage, s.ndr_date, o.phone, o.first_name, o.method, o.total_paise, o.advance_paise, o.converted_at, o.status AS order_status
    FROM shipments s JOIN orders o ON o.order_id=s.order_id WHERE s.order_id=? AND LENGTH(s.awb) > 0 AND COALESCE(s.status,'')<>'cancelled' ORDER BY s.created_at DESC LIMIT 1`).bind(String(orderId)).first();
}

/** One tap. Never throws. */
export async function handleOcReply(env0, rep) {
  /* answer from the number the customer wrote to (Meta opens the 24 h window only there) */
  const env = rep.phoneId ? Object.assign(Object.create(null), env0, { REPLY_ROUTE: { via: 'meta', phoneId: rep.phoneId } }) : env0;
  const o = await env.DB.prepare('SELECT * FROM orders WHERE order_id=?').bind(String(rep.orderId)).first().catch(() => null);
  if (!o) return;
  if (String(rep.from).replace(/\D/g, '') !== '91' + o.phone) return testTap(env, o, rep);
  const to = '91' + o.phone, name = o.first_name ? ' ' + o.first_name : '';
  const log = (status, extra = {}) => logMsg(env, { direction: 'in', phone: o.phone, trigger: 'reply', template: rep.action, status, orderName: o.order_name, ...extra }).catch(() => {});
  try {
    if (rep.action === 'OC_OK' || rep.action === 'OC_KEEP') {
      const { applyAction } = await import('./wa-g4w.js');
      const r = o.method === 'cod' ? await applyAction(env, o, 'CONFIRM') : 'not-cod';
      if (r === 'already-cancelled') { await say(env, to, `Order ${o.order_name} is already cancelled. You can order again anytime at inkkulture.in`); return log(r); }
      await env.DB.prepare('DELETE FROM wa_pending WHERE order_id=?').bind(String(o.order_id)).run().catch(() => {});
      if (rep.action === 'OC_OK') {
        await say(env, to, `Thank you${name}! Order ${o.order_name} is confirmed and we'll pack it for this address. We'll message you when it ships.`);
        await log('confirmed');
        const { offerAfterAddress } = await import('./wa-convert.js');
        await offerAfterAddress(env, o.order_id).catch((e) => console.error('offer after confirm', e.message));
      } else {
        await say(env, to, `Great${name}, order ${o.order_name} stays and we'll pack it soon. If the address needs a change, tap Edit Address in the message above.`);
        await log('kept');
      }
      return;
    }
    if (rep.action === 'OC_CANCEL') {
      if (o.status === 'cancelled') { await say(env, to, `Order ${o.order_name} is already cancelled.`); return log('already-cancelled'); }
      await askTpl(env, o, 'ik_cancel_check_v1', 'occx', [], buttons(`Are you sure you want to cancel order ${o.order_name}?`, [[`OC_CANCEL_YES:${o.order_id}`, 'Yes, cancel it'], [`OC_KEEP:${o.order_id}`, 'No, keep my order']]),
        `Are you sure you want to cancel order ${o.order_name}? Reply CANCEL to cancel it, or YES to keep it.`);
      return log('asked-again');
    }
    if (rep.action === 'OC_CANCEL_YES') {
      const { selfCancel } = await import('./cancel-self.js');
      const r = await selfCancel(env, o, 'whatsapp');
      return log(r.state || 'done');
    }
    if (rep.action === 'OC_PAY') {
      const { payTap } = await import('./wa-convert.js');
      const p = await payTap(env, o.order_id);
      if (p.state === 'open') { await payMessage(env, o.phone, o.order_name, p); return log('pay-link-sent'); }
      await say(env, to, payState(o.order_name, p.state));
      return log('pay-' + p.state);
    }
    /* delivery day */
    const s = await live(env, o.order_id);
    const pay = due(o);
    if (rep.action === 'DT_RESCHED') {
      const ds = dateChoices();
      const t0 = day(now());
      await askTpl(env, o, 'ik_pick_date_v1', 'dtpick', [addDays(t0, 1), addDays(t0, 2), addDays(t0, 3)], { type: 'list', body: { text: `Which day suits you for order ${o.order_name}?` }, action: { button: 'Pick a date', sections: [{ title: 'Delivery date', rows: ds.map((d) => ({ id: `DT_DATE:${o.order_id}:${d}`, title: nice(d) })) }] } },
        `Which day suits you for order ${o.order_name}? Reply with a date, for example ${nice(ds[0])}.`);
      return log('dates-sent');
    }
    const date = rep.action === 'DT_DATE' ? rep.date : '';
    if (date && (date < addDays(day(now()), 1) || date > addDays(day(now()), 10))) { await say(env, to, 'That date is no longer available. Please pick another one.'); return log('date-expired'); }
    if (!s) { await say(env, to, `Thanks${name}! Order ${o.order_name} is not with the courier right now. Reply here if you need help.`); return log('no-shipment'); }
    if (s.stage === 'ndr') {
      /* a failed delivery: book the re-attempt (ShipPrime: goes in with tonight's NDR action, lib/sp-ndr.js) */
      try {
        const P = await import('./ndr-pilot.js');
        const ctx = await P.ndrContext(env, { orderId: o.order_id });
        if (ctx && String(ctx.phone) === String(o.phone)) { await P.deliverAgain(env, ctx, { date, via: 'button' }); return log(date ? 'reattempt ' + date : 'reattempt'); }
      } catch (e) { console.error('dt pilot', e.message); }
      const { customerNdr } = await import('./wa-ndr.js');
      const r = await customerNdr(env, { orderId: o.order_id, what: 'reattempt', date, via: 'button', force: true });
      await say(env, to, r.status === 'no-shipment' ? `Order ${o.order_name} is not waiting with the courier any more. Reply here if you need help.`
        : `Done${name}! We've asked the courier to deliver order ${o.order_name} ${date ? 'on ' + nice(date) : 'again'}.${pay ? ` Please keep ₹${pay} ready.` : ''} The delivery partner calls before coming.`);
      return log(r.status);
    }
    if (rep.action === 'DT_OK') {
      await say(env, to, `Thank you${name}! ${pay ? `Please keep ₹${pay} ready and` : 'Please'} answer the delivery partner's call tomorrow, even if it's an unknown number.`);
      return log('will-receive');
    }
    /* a later day before the first attempt: kept for the courier. The courier may still come first; if that attempt
       fails, the re-attempt is booked for this day (Shiprocket: as the deferred date; ShipPrime: re-opened the night before) */
    await env.DB.prepare('UPDATE shipments SET ndr_date=?, updated_at=? WHERE order_id=? AND awb=?').bind(date, now(), String(o.order_id), s.awb).run();
    if (s.provider === 'shipprime') { const S = await import('./sp-ndr.js'); await S.queueChoice(env, s.awb, { date }).catch(() => {}); }
    await say(env, to, `Noted${name}! We've asked for order ${o.order_name} to be delivered on ${nice(date)}. If the courier still calls before that, you can receive it then too, or tell them to come on ${nice(date)}.`);
    return log('date ' + date);
  } catch (e) {
    await log('failed', { error: String(e.message || e).slice(0, 300) });
    await say(env, to, `We could not update order ${o.order_name} automatically. Our team will message you shortly.`).catch(() => {});
  }
}

/* A test send (admin oc_test) goes to the owner on a customer's order: the owner's taps get the replies the customer
   would get, and nothing on the order changes. Only for the number and order of the last test, for 2 hours. */
async function testTap(env, o, rep) {
  const t = await env.DB.prepare("SELECT v FROM settings WHERE k='oc_test_owner'").first().catch(() => null);
  let x; try { x = JSON.parse(String(t?.v || '{}')); } catch { return; }
  const from = String(rep.from).replace(/\D/g, '');
  if (!x.phone || from !== '91' + x.phone || String(x.order) !== String(o.order_id) || now() - Number(x.at) > 7200) return;
  const to = from, tag = '(Test, order not changed) ';
  if (rep.action === 'OC_PAY' || rep.action === 'OC_OK') {
    if (rep.action === 'OC_OK') await say(env, to, `${tag}Thank you${o.first_name ? ' ' + o.first_name : ''}! Order ${o.order_name} is confirmed and we'll pack it for this address. We'll message you when it ships.`);
    /* a real test link (not stored on the order, so paying it changes nothing), sent the way the customer gets it */
    const { sendTestOffer } = await import('./wa-convert.js');
    const r = await sendTestOffer(env, { to: x.phone, order: o.order_name, quiet: true }).catch((e) => ({ error: e.message }));
    if (r.error) return say(env, to, tag + 'Pay link failed: ' + r.error);
    return payMessage(env, x.phone, o.order_name, { q: { payable: r.payable, total: r.total, discount: r.discount }, exp: r.expires_at, link: r.link }, tag);
  }
  if (rep.action === 'OC_CANCEL') return interactive(env, x.phone, buttons(`Are you sure you want to cancel order ${o.order_name}?`, [[`OC_CANCEL_YES:${o.order_id}`, 'Yes, cancel it'], [`OC_KEEP:${o.order_id}`, 'No, keep my order']]), 'Are you sure?');
  if (rep.action === 'DT_RESCHED') { const ds = dateChoices(); return interactive(env, x.phone, { type: 'list', body: { text: `Which day suits you for order ${o.order_name}?` }, action: { button: 'Pick a date', sections: [{ title: 'Delivery date', rows: ds.map((d) => ({ id: `DT_DATE:${o.order_id}:${d}`, title: nice(d) })) }] } }, 'Pick a date'); }
  const pay = due(o), name = o.first_name ? ' ' + o.first_name : '';
  const text = {
    OC_OK: `Thank you${name}! Order ${o.order_name} is confirmed and we'll pack it for this address. We'll message you when it ships.`,
    OC_KEEP: `Great${name}, order ${o.order_name} stays and we'll pack it soon. If the address needs a change, tap Edit Address in the message above.`,
    OC_CANCEL_YES: `✅ Order ${o.order_name} has been cancelled as you asked. You won't be charged anything.`,
    DT_OK: `Thank you${name}! ${pay ? `Please keep ₹${pay} ready and` : 'Please'} answer the delivery partner's call tomorrow, even if it's an unknown number.`,
    DT_DATE: `Noted${name}! We've asked for order ${o.order_name} to be delivered on ${rep.date ? nice(rep.date) : ''}.`,
  }[rep.action];
  if (text) await say(env, to, tag + text);
}

/* ---------- the day before the expected delivery ---------- */

/** 'YYYY-MM-DD' (IST): `n` working days after the pickup day, Sundays skipped. */
export function afterPickup(pickedAt, n) {
  let d = day(Number(pickedAt));
  let left = Math.max(1, Math.round(n));
  while (left > 0) { d = addDays(d, 1); if (!isSunday(d)) left--; }
  return d;
}
/* our own estimate when the courier gives none (same rule as the Shipments tab) */
const roughDays = (pin) => (/^(400\d{3}|40110\d|421\d{3}|410[2]\d{2}|4007\d{2})$/.test(pin) ? 1 : /^4[0-4]\d{4}$/.test(pin) && !/^403/.test(pin) ? 2 : 4);

/** Cash on Delivery parcels in transit whose expected delivery is tomorrow (or ran up to 2 days late): one message each. */
export async function tomorrowSweep(env, { dry = false } = {}) {
  const t = now(), m = new Date((t + IST) * 1000).getUTCHours();
  if (!dry && (m < 10 || m >= 20)) return { skipped: 'outside 10 am - 8 pm' };
  const { triggerConfig } = await import('./settings.js');
  const cfg = triggerConfig(env, 'delivery_tomorrow');
  if (!cfg.enabled) return { skipped: 'off' };
  const { metaTemplate, fireTrigger } = await import('./whatsapp.js');
  if (!dry && (await metaTemplate(env, cfg.name).catch(() => null))?.status !== 'APPROVED') return { skipped: 'template not approved yet' };
  const { claim } = await import('./once.js');
  if (!dry && !(await claim(env, 'dt:run:' + Math.floor(t / 1800), 1800))) return { skipped: 'ran this half hour' };
  const rows = (await env.DB.prepare(`SELECT s.order_id, s.order_name, s.awb, s.provider, s.edd, s.picked_at, o.phone, o.first_name, o.pincode, o.method, o.total_paise, o.advance_paise, o.converted_at
      FROM shipments s JOIN orders o ON o.order_id=s.order_id
      WHERE s.stage='transit' AND s.picked_at > ? AND s.picked_at < ? AND COALESCE(s.status,'')<>'cancelled' AND o.status<>'cancelled' AND o.method='cod' AND o.converted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.order_name=s.order_name AND m.trigger='delivery_tomorrow' AND m.status IN ('sent','delivered','read','accepted'))
      ORDER BY s.picked_at LIMIT 200`).bind(t - 12 * 86400, t - 12 * 3600).all()).results;
  const tomorrow = addDays(day(t), 1), out = { checked: rows.length, sent: [], failed: [], due: 0 };
  const from = String(env.SETTINGS?.shipping?.sp_pickup?.pincode || env.SETTINGS?.shipping?.origin_pin || '410206');
  const cache = new Map();
  const spDays = async (pin) => {
    if (!/^\d{6}$/.test(pin)) return null;
    if (!cache.has(pin)) { try { const { spEdd } = await import('./shipprime.js'); cache.set(pin, (await spEdd(env, from, pin))?.min ?? null); } catch { cache.set(pin, null); } }
    return cache.get(pin);
  };
  for (const r of rows) {
    if (out.sent.length + out.failed.length >= 15) break;
    let edd = /^\d{4}-\d{2}-\d{2}/.test(String(r.edd || '')) ? String(r.edd).slice(0, 10) : '';
    if (!edd) { const pin = String(r.pincode || ''); const n = r.provider === 'shipprime' ? await spDays(pin) : null; edd = afterPickup(r.picked_at, n ?? roughDays(pin)); }
    if (!(edd === tomorrow || (edd < tomorrow && edd >= addDays(tomorrow, -2)))) continue;
    out.due++;
    const amount = due(r);
    if (!amount) continue;
    if (dry) { out.sent.push(`${r.order_name} (expected ${edd})`); continue; }
    const res = await fireTrigger(env, 'delivery_tomorrow', { to: r.phone, vars: { name: r.first_name || 'there', amount: String(amount) }, orderId: String(r.order_id), orderName: r.order_name });
    (res.ok ? out.sent : out.failed).push(`${r.order_name}${res.ok ? '' : ': ' + String(res.error || res.skipped || '').slice(0, 100)}`);
  }
  return out;
}
