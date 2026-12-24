/**
 * The storefront's own corner, called from inkkulture.in (theme snippet ik-site, Build 051+):
 *   GET  /api/site/config            WhatsApp number, Instagram, how-to-apply video and steps
 *   GET  /api/site/edd?pin=          delivery date for a PIN, or (no pin) for the visitor's IP location
 *   POST /api/site/otp {phone}       WhatsApp code, only for numbers that have ordered
 *   POST /api/site/verify {phone,code} -> { token } (90 days)
 *   GET  /api/site/orders            (Bearer) orders with live tracking, tickets
 *   POST /api/site/ticket            (Bearer) { order, topic, message }: lands in the dashboard Chats tab, the
 *                                    customer gets a WhatsApp receipt; replies from Chats reach them on WhatsApp
 *   POST /api/site/chat {messages}   the floating assistant (same knowledge as the WhatsApp assistant)
 */
import { json, cleanPhone } from './util.js';
import { makeToken, readToken } from './creators.js';
import { cancellable, codOnly, CANCEL_REASONS, FAQS } from './self-cancel.js';

const now = () => Math.floor(Date.now() / 1000);
export const IG_URL = 'https://www.instagram.com/inkkulture.in/';
const day = (t) => new Date(Number(t) * 1000).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

/* ---------------- tracking for customers ---------------- */

/** Pure: what the customer sees for one order. */
export function customerStatus(o) {
  const stage = o.stage || '';
  if (o.status === 'cancelled') return { key: 'cancelled', text: 'Cancelled', step: -1 };
  if (stage === 'delivered') return { key: 'delivered', text: 'Delivered' + (o.delivered_at ? ' on ' + day(o.delivered_at) : ''), step: 5 };
  if (stage === 'rto' || o.rto) return { key: 'returned', text: 'Returned to us', step: -1 };
  if (stage === 'lost') return { key: 'issue', text: 'Delayed with the courier, our team is on it', step: 3 };
  if (stage === 'ofd') return { key: 'ofd', text: 'Out for delivery today', step: 4 };
  if (stage === 'ndr') return { key: 'ndr', text: 'Delivery attempt missed, the courier will try again', step: 4 };
  if (stage === 'transit') return { key: 'transit', text: 'On the way', step: 3 };
  if (o.awb) return { key: 'packed', text: 'Packed, handing over to the courier', step: 2 };
  if (o.method === 'cod' && !o.confirmed_at) return { key: 'confirm', text: 'Placed, please confirm on WhatsApp', step: 0 };
  return { key: 'confirmed', text: 'Confirmed, packing (ships in 1-2 working days)', step: 1 };
}
export const STEPS = ['Placed', 'Confirmed', 'Packed', 'On the way', 'Out for delivery', 'Delivered'];

async function liveTrack(env, o) {
  try {
    const { trackRaw } = await import('./shiprocket.js');
    const { summarize } = await import('./sr-scan.js');
    const s = summarize(await Promise.race([trackRaw(env, o.awb, o), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 6000))]));
    return { stage: s.stage, edd: s.edd, scans: s.scans.slice(0, 20).map((x) => ({ at: x.at, text: x.text, place: x.location })) };
  } catch { return null; }
}

/* Orders taken outside the checkout (Settings key manual_orders): shown only to that customer on the track page,
   never in Shopify or the dashboard's order lists. [{phone, name, items:[{title,qty}], total, created_at, awb, courier, provider, stage}] */
async function manualOrders(env, phone) {
  const r = await env.DB.prepare("SELECT v FROM settings WHERE k='manual_orders'").first().catch(() => null);
  let list = []; try { list = JSON.parse(r?.v || '[]'); } catch { list = []; }
  const { trackUrlOf } = await import('./shipprime.js');
  return list.filter((m) => String(m.phone).slice(-10) === String(phone).slice(-10)).map((m) => {
    const st = customerStatus({ status: m.status || 'paid', stage: m.stage || '', awb: m.awb || '', method: 'prepaid', delivered_at: m.delivered_at });
    return { name: m.name, date: Number(m.created_at), total: Number(m.total), pay: 'Paid online', status: st.text, key: st.key, step: st.step,
      edd: ['delivered', 'returned', 'cancelled'].includes(st.key) ? '' : String(m.edd || ''), awb: m.awb || '',
      track_url: m.awb ? trackUrlOf({ awb: m.awb, courier: m.courier || '', provider: m.provider || 'shipprime' }) : '', scans: [],
      items: (m.items || []).map((x) => ({ title: x.title, qty: x.qty || 1, image: '' })), can_cancel: false, cancel_by: 'code' };
  });
}
export async function customerOrders(env, phone) {
  const manual = await manualOrders(env, phone).catch(() => []);
  return manual.concat(await customerOrders0(env, phone));
}
async function customerOrders0(env, phone) {
  const rows = (await env.DB.prepare(`SELECT o.order_id, o.order_name, o.status, o.method, o.total_paise, o.confirmed_at, o.created_at, o.contents_json, o.pincode, o.city, o.advance_paise, o.converted_at,
      s.awb, s.courier, s.stage, s.edd, s.delivered_at, s.rto, s.provider, s.picked_at
    FROM orders o LEFT JOIN shipments s ON s.order_id = o.order_id AND COALESCE(s.status,'')<>'cancelled'
    WHERE o.phone=? AND o.order_id IS NOT NULL AND o.status NOT IN ('pending_payment','failed','completing') ORDER BY o.created_at DESC LIMIT 10`).bind(phone).all()).results;
  const { trackUrlOf } = await import('./shipprime.js');
  const { orderDetail } = await import('./shopify.orig.js');
  const top = rows.slice(0, 4);
  /* Build 097: "Pay online and save" for a plain COD order that is not booked or packed yet; the amount is the pay page's own quote */
  const payFor = async (o) => {
    if (!codOnly(o) || o.awb || o.status === 'cancelled') return null;
    const C = await import('./wa-convert.js');
    const st = await C.offerState(env, o.order_id);
    if (st.state !== 'open' || st.row.packed_at || st.row.shipped_at) return null;
    const q = await C.quoteConversion(env, st.row);
    if (q.missing || q.cancelled || !(q.discount > 0)) return null;
    return { url: await C.storePayLink(env, o.order_id), save: Math.round(q.discount / 100), amount: Math.round(q.payable / 100) };
  };
  const pays = Promise.all(top.map((o) => Promise.race([payFor(o), new Promise((ok) => setTimeout(() => ok(null), 4500))]).catch(() => null)));
  const [details, lives] = await Promise.all([
    Promise.all(top.map((o) => Promise.race([orderDetail(env, o.order_id), new Promise((ok) => setTimeout(() => ok(null), 5000))]).catch(() => null))),
    Promise.all(top.map((o) => (o.awb && !['delivered', 'rto'].includes(o.stage) && o.status !== 'cancelled' ? liveTrack(env, o) : null))),
  ]);
  const paid = await pays;
  return rows.map((o, i) => {
    const live = lives[i] || null;
    const st = customerStatus({ ...o, stage: live?.stage || o.stage });
    let items = [];
    const d = details[i];
    if (d) items = (d.lineItems?.nodes || []).map((l) => ({ title: l.title, qty: l.quantity, image: l.image?.url || '' }));
    else { try { items = JSON.parse(o.contents_json || '[]').map((c) => ({ title: c.title || c.sku || 'Tattoo', qty: c.quantity || 1, image: '' })); } catch { items = []; } }
    let edd = String(live?.edd || o.edd || '');
    if (/^\d{4}-\d{2}-\d{2}/.test(edd)) edd = new Date(edd.slice(0, 10) + 'T12:00:00+05:30').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
    return {
      name: o.order_name, date: Number(o.created_at), total: Math.round(Number(o.total_paise) / 100), pay: o.method === 'cod' ? 'Cash on delivery' : 'Paid online',
      status: st.text, key: st.key, step: st.step, edd: edd && !['delivered', 'returned', 'cancelled'].includes(st.key) ? edd : '',
      awb: o.awb || '', courier: String(o.courier || '').replace(/\s+(Surface|Air|Premium|DS.*)$/i, ''), dest: [o.city, o.pincode].filter(Boolean).join(' '), track_url: o.awb ? trackUrlOf(o) : '', scans: live?.scans || [], items,
      can_cancel: codOnly(o) && cancellable({ ...o, stage: live?.stage || o.stage }),
      cancel_by: 'code', pay_online: paid[i] || null,
    };
  });
}

/* ---------------- tickets ---------------- */

export const TOPICS = ['Where is my order', 'Wrong or missing design', 'Tattoo did not come out well', 'Change address or phone', 'Cancel my order', 'Payment or refund', 'Something else'];

export async function createTicket(env, phone, b) {
  const topic = TOPICS.includes(b.topic) ? b.topic : 'Something else';
  const message = String(b.message || '').trim().slice(0, 1500);
  if (message.length < 5) throw new Error('Please write a little about the problem');
  const order = String(b.order || '').replace(/[^#\w-]/g, '').slice(0, 20);
  const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM tickets WHERE phone=? AND status='open' AND created_at>?").bind(phone, now() - 86400).first();
  if (Number(open?.n) >= 3) throw new Error('You already have open requests. We will reply on WhatsApp soon.');
  const t = now();
  const r = await env.DB.prepare("INSERT INTO tickets (phone, order_name, topic, message, status, created_at) VALUES (?,?,?,?,'open',?) RETURNING id").bind(phone, order, topic, message, t).first();
  const ref = 'T' + r.id;
  const { logMsg, fireTrigger } = await import('./whatsapp.js');
  /* into the Chats tab as the customer's message (trigger 'ticket': not a WhatsApp message, so it doesn't open the 24 h window) */
  await logMsg(env, { direction: 'in', phone, trigger: 'ticket', template: '', status: 'received', orderName: order, preview: `🎫 Support request ${ref}${order ? ' · order ' + order : ''} · ${topic}\n${message}` });
  /* "Where is my order" and "Cancel my order" are answered at once from the order itself (Nov 2026); the rest, or
     anything these cannot settle, goes to the team. The assistant is not paused by a ticket. */
  let auto = null;
  try { auto = await autoTicket(env, phone, topic, order); } catch (e) { console.error('auto ticket', ref, e.message); auto = null; }
  const { openHandoff } = await import('./inbox.js');
  if (!auto || auto.handoff) await openHandoff(env, phone, `Ticket ${ref}: ${topic}`, { pause: false });
  const name = (await env.DB.prepare('SELECT first_name FROM orders WHERE phone=? AND first_name IS NOT NULL ORDER BY created_at DESC LIMIT 1').bind(phone).first())?.first_name || 'there';
  const reply = auto?.reply || `We have received your request about "${topic}" and will reply here soon.`;
  const told = await fireTrigger(env, 'support_reply', { to: phone, vars: { name: String(name).split(/\s+/)[0], ticket: ref, reply }, orderName: auto?.order || order }).catch((e) => ({ ok: false, error: e.message }));
  if (auto?.reply) {
    await logMsg(env, { direction: 'out', phone, trigger: 'auto', template: 'support_reply', status: told?.ok ? 'sent' : 'failed', orderName: auto.order || order, preview: reply }).catch(() => {});
    await env.DB.prepare(`UPDATE tickets SET replied_at=?${auto.handoff ? '' : ", status='closed', closed_at=?"} WHERE id=?`).bind(...(auto.handoff ? [now(), r.id] : [now(), now(), r.id])).run().catch(() => {});
  }
  return { ok: true, ticket: ref, whatsapp: !!told?.ok, answered: !!auto?.reply, cancelled: !!auto?.cancelled };
}

/**
 * A ticket the system can settle itself. Returns { reply, order, handoff, cancelled } or null (send to the team).
 *   Where is my order: the order's status, expected date and its track link.
 *   Cancel my order: a Cash on Delivery order the courier has not picked up is cancelled at once (the customer is
 *   logged in on this number and asked in writing); paid-online or already picked up: why not, and what they can do.
 */
export async function autoTicket(env, phone, topic, orderName = '') {
  if (topic !== 'Where is my order' && topic !== 'Cancel my order') return null;
  const rows = (await env.DB.prepare(`SELECT o.order_id, o.order_name, o.status, o.method, o.confirmed_at, o.advance_paise, o.converted_at, o.created_at,
      s.awb, s.stage, s.edd, s.delivered_at, s.rto, s.picked_at, s.provider, s.courier
    FROM orders o LEFT JOIN shipments s ON s.order_id = o.order_id AND COALESCE(s.status,'')<>'cancelled'
    WHERE o.phone=? AND o.order_id IS NOT NULL AND o.status NOT IN ('pending_payment','failed','completing') ORDER BY o.created_at DESC LIMIT 10`).bind(phone).all()).results;
  if (!rows.length) return null;
  const named = orderName ? rows.find((o) => o.order_name === '#' + String(orderName).replace(/^#/, '')) : null;
  if (orderName && !named) return null;   /* an order number that is not theirs, or unknown: the team checks */
  const { trackLink } = await import('./self-cancel.js');
  const live = rows.filter((o) => o.status !== 'cancelled');

  if (topic === 'Where is my order') {
    const o = named || live[0] || rows[0];
    const st = customerStatus(o);
    let when = '', late = false;
    if (o.edd && !['delivered', 'returned', 'cancelled'].includes(st.key)) {
      const e = /^\d{4}-\d{2}-\d{2}/.test(String(o.edd)) ? new Date(String(o.edd).slice(0, 10) + 'T12:00:00+05:30').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) : String(o.edd);
      when = ` Expected delivery: ${e}.`;
    } else if (['packed', 'transit', 'confirmed', 'ndr'].includes(st.key)) {
      const { usualWindow } = await import('./wa-ai.js');
      const w = usualWindow(o);
      if (w) when = ` It ${w}.`;
      if (/delayed with the courier/.test(w)) { late = true; when += ' Our team is checking it with the courier and will update you here.'; }
    }
    const courier = o.awb && o.courier ? ` with ${o.courier}` : '';
    return { order: o.order_name, reply: `Your order ${o.order_name}: ${st.text}${courier}.${when} Live tracking: ${await trackLink(env, o.order_id)}`, handoff: st.key === 'issue' || late };
  }

  /* Cancel my order */
  const can = live.filter((o) => cancellable(o));
  const o = named || (can.length === 1 ? can[0] : null) || (!can.length ? live[0] : null);
  if (!o) return { order: '', reply: `You have more than one order that can still be cancelled (${can.map((x) => x.order_name).join(', ')}). Please tell us which one, or cancel it yourself on ${await trackLink(env, can[0].order_id)}`, handoff: true };
  if (o.status === 'cancelled') return { order: o.order_name, reply: `Order ${o.order_name} is already cancelled. Nothing to pay.`, handoff: false };
  if (!cancellable(o)) {
    if (o.stage === 'delivered' || o.delivered_at) return { order: o.order_name, reply: `Order ${o.order_name} was already delivered, so it can't be cancelled. Our team will reply here about what you need.`, handoff: true };
    return { order: o.order_name, reply: `Order ${o.order_name} has already been picked up by the courier, so it can't be cancelled now.${codOnly(o) ? ' If you don\'t want it, you can refuse it at the door: there is nothing to pay.' : ' Our team will reply here.'}`, handoff: !codOnly(o) };
  }
  if (!codOnly(o)) return { order: o.order_name, reply: `Order ${o.order_name} was paid online, so it can't be cancelled. You can still change the delivery address until it ships: ${await trackLink(env, o.order_id)}`, handoff: false };
  const { action } = await import('./admin.js');
  const res = (await action('cancel_orders')(env, { ids: [o.order_id] })).results?.[0] || {};
  if (!res.ok && !/Already cancelled/i.test(res.note || '')) return { order: o.order_name, reply: `We couldn't cancel order ${o.order_name} automatically. Our team will cancel it and confirm here shortly.`, handoff: true };
  try { const { addTags } = await import('./shopify.js'); await addTags(env, `gid://shopify/Order/${o.order_id}`, ['cancelled-by-customer', 'cancel: support ticket']); } catch { /* tag is best effort */ }
  const { logMsg } = await import('./whatsapp.js');
  await logMsg(env, { direction: 'in', phone, trigger: 'self_cancel', template: 'ticket', status: res.queued ? 'queued' : 'cancelled', orderName: o.order_name, preview: `Customer cancelled ${o.order_name} with a support request (cancelled automatically before pickup)` }).catch(() => {});
  return { order: o.order_name, reply: `Order ${o.order_name} is cancelled${res.queued ? ' (it will show as cancelled in a few minutes)' : ''}. Nothing to pay. You can order again anytime at inkkulture.in`, handoff: false, cancelled: true };
}

export async function ticketsOf(env, phone) {
  const rows = (await env.DB.prepare('SELECT id, order_name, topic, message, status, created_at, replied_at FROM tickets WHERE phone=? ORDER BY id DESC LIMIT 10').bind(phone).all()).results;
  return rows.map((r) => ({ ref: 'T' + r.id, order: r.order_name || '', topic: r.topic, message: r.message, status: r.status === 'open' ? (r.replied_at ? 'Replied on WhatsApp' : 'Open') : 'Closed', date: Number(r.created_at) }));
}

/* ---------------- floating assistant ---------------- */

const WEB_NOTE = 'This chat is the help box on the inkkulture.in website, not WhatsApp. The visitor is anonymous, so you cannot see their orders: for order status tell them to tap "Track order" (inkkulture.in/pages/track) and log in with their WhatsApp number. Never tell them to reply YES, CANCEL, RE-ATTEMPT or RETURN here. Keep answers short. If they need a person, say they can message us on WhatsApp and end with [HANDOFF].';

/** Keep the website chat for later (questions people ask = FAQ, product and content ideas). */
async function logChat(env, b, role, text, handoff = false, city = '') {
  const session = String(b.session || '').replace(/[^\w-]/g, '').slice(0, 40) || 'anon';
  await env.DB.prepare('INSERT INTO site_chats (session, role, text, handoff, page, city, created_at) VALUES (?,?,?,?,?,?,?)')
    .bind(session, role, String(text || '').slice(0, 2000), !!handoff, String(b.page || '').slice(0, 200), String(city || '').slice(0, 60), now()).run().catch((e) => console.error('site chat log', e.message));
}

export async function siteChat(env, b, city = '') {
  const { aiOn, aiAnswer } = await import('./wa-ai.js');
  const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-10).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 800) })).filter((m) => m.content);
  const last = msgs.filter((m) => m.role === 'user').pop();
  if (!last) return { ok: false, error: 'Type a question' };
  await logChat(env, b, 'user', last.content, false, city);
  let out;
  /* opened from a WhatsApp track link (?k=): "where is my order" gets that order's live status */
  if ((b.k || b.phone) && /\b(where|kaha|kahan|kab|when|status|track|deliver|pahunch|aayega|ayega|dispatch|ship)/i.test(last.content)) {
    try {
      const { readTrackKey } = await import('./self-cancel.js');
      const id = b.k ? await readTrackKey(env, b.k) : '';
      const o = id ? await env.DB.prepare('SELECT phone, order_name FROM orders WHERE order_id=?').bind(id).first() : null;
      const ph = o ? o.phone : b.phone, on = o ? o.order_name : String(b.order || '');
      const a = ph ? await autoTicket(env, ph, 'Where is my order', on) : null;
      if (a && a.reply) out = { ok: true, text: a.reply, handoff: false };
    } catch (e) { console.error('chat order status', e.message); }
  }
  if (out) { await logChat(env, b, 'assistant', out.text, out.handoff, city); return out; }
  if (!aiOn(env)) out = { ok: true, text: 'Our assistant is resting right now. Message us on WhatsApp and the team will reply.', handoff: true };
  else {
    const thread = msgs.slice(0, msgs.lastIndexOf(last));
    try { const a = await aiAnswer(env, { phone: '', text: last.content, thread, note: WEB_NOTE }); out = { ok: true, text: a.text, handoff: !!a.handoff }; }
    catch (e) { out = { ok: true, text: 'Sorry, I could not answer that right now. Message us on WhatsApp and the team will help.', handoff: true }; }
  }
  await logChat(env, b, 'assistant', out.text, out.handoff, city);
  return out;
}

/* ---------------- config ---------------- */

export async function siteConfig(env) {
  const A = await import('./apply-guide.js');
  const { waNumber } = await import('./creators.js');
  const video = A.applyVideo(env);
  const steps = A.APPLY_TEXT.split('\n').filter((l) => /^\d\./.test(l)).map((l) => l.replace(/^\d\.\s*/, ''));
  return { ok: true, wa: waNumber(env), instagram: IG_URL, apply: { video, ytid: A.ytId(video), steps, note: 'Semi-permanent: lasts 1-2 weeks depending on your skin type, may last fewer days on sensitive skin.' }, topics: TOPICS, steps: STEPS, cancel_reasons: CANCEL_REASONS, faqs: FAQS };
}

/** A representative PIN for a city name (India Post directory), cached in edd_cache for 30 days. '' when unknown. */
export async function cityPin(env, city) {
  const c = String(city || '').trim();
  if (!c) return '';
  const key = 'city:' + c.toLowerCase();
  const row = await env.DB.prepare('SELECT body, at FROM edd_cache WHERE k=?').bind(key).first().catch(() => null);
  if (row && Number(row.at) > now() - 30 * 86400) return String(row.body || '');
  let pin = '';
  try {
    const r = await (await Promise.race([fetch(`https://api.postalpincode.in/postoffice/${encodeURIComponent(c)}`), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 4000))])).json();
    const list = r?.[0]?.PostOffice || [];
    const head = list.find((p) => /head office/i.test(p.BranchType || '') && new RegExp(c, 'i').test(p.District || p.Name)) || list.find((p) => new RegExp(c, 'i').test(p.District || '')) || list[0];
    pin = /^\d{6}$/.test(String(head?.Pincode || '')) ? String(head.Pincode) : '';
  } catch { pin = ''; }
  await env.DB.prepare('INSERT INTO edd_cache (k, body, at) VALUES (?,?,?) ON CONFLICT (k) DO UPDATE SET body=EXCLUDED.body, at=EXCLUDED.at').bind(key, pin, now()).run().catch(() => {});
  return pin;
}

/* ---------------- router ---------------- */

export async function handleSite(req, env) {
  const url = new URL(req.url), path = url.pathname;
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'x';
  const limit = async (k, max) => {
    const r = await env.DB.prepare('INSERT INTO rl (ip, hr, n) VALUES (?,?,1) ON CONFLICT (ip, hr) DO UPDATE SET n=rl.n+1 RETURNING n').bind(k, Math.floor(Date.now() / 3600000)).first().catch(() => null);
    return !r || Number(r.n) <= max;
  };
  const b = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  try {
    if (path === '/api/site/config') return json(await siteConfig(env), 200, { 'Cache-Control': 'public, max-age=600' });
    if (path === '/api/site/edd') {
      const { deliveryEstimate, ipPlace } = await import('./edd.js');
      let pin = String(url.searchParams.get('pin') || ''), city = '', byIp = false;
      if (!/^\d{6}$/.test(pin)) { const p = ipPlace(req); pin = p.pin; city = p.city; byIp = true; }
      /* mobile networks often give a city but no PIN: use that city's main post office PIN (cached a month) */
      if (!pin && city) pin = await cityPin(env, city);
      if (!pin) return json({ ok: true, by_ip: true, city, edd: '', generic: '3-6 days' });
      if (!(await limit('edd:' + ip, 120))) return json({ ok: false, error: 'Too many checks, try again later' }, 429);
      const e = await deliveryEstimate(env, { pin });
      /* no District-from-PIN guess (often wrong): the PIN itself is shown */
      return json({ ok: !!e.ok, by_ip: byIp, pin, city, edd: e.edd || '', date: e.date || '', serviceable: e.serviceable !== false, generic: e.edd ? '' : '3-6 days' });
    }
    if (path === '/api/site/otp' && req.method === 'POST') {
      const phone = cleanPhone(b.phone);
      if (!phone) return json({ ok: false, error: 'Enter your 10-digit WhatsApp number' });
      if (!(await limit('sotp:' + ip, 15))) return json({ ok: false, error: 'Too many tries, please try again later' }, 429);
      const has = await env.DB.prepare("SELECT 1 AS x FROM orders WHERE phone=? AND order_id IS NOT NULL LIMIT 1").bind(phone).first();
      if (!has) return json({ ok: false, error: 'No order found on this number. Use the number you ordered with.' });
      const { sendOtp } = await import('./cod-otp.js');
      const r = await sendOtp(env, phone);
      return json(r.ok ? { ok: true } : { ok: false, error: r.fallback ? 'Could not send the WhatsApp code right now. Please try again in a few minutes.' : r.error, wait: r.wait });
    }
    if (path === '/api/site/verify' && req.method === 'POST') {
      const phone = cleanPhone(b.phone);
      if (!(await limit('sver:' + ip, 40))) return json({ ok: false, error: 'Too many tries, please try again later' }, 429);
      const { checkOtp } = await import('./cod-otp.js');
      const v = await checkOtp(env, phone, String(b.code || ''));
      if (!v.ok) return json({ ok: false, error: v.error });
      return json({ ok: true, token: await makeToken(env, phone, 90 * 86400, 'site') });
    }
    /* admin view: "<key>.<10-digit number>" typed in the track page's number box (key set in the dashboard) */
    if (path === '/api/site/admin' && req.method === 'POST') {
      if (!(await limit('sadm:' + ip, 8))) return json({ ok: false, error: 'Too many tries, please try again later' }, 429);
      const phone = cleanPhone(b.phone);
      const row = await env.DB.prepare("SELECT v FROM settings WHERE k='site_admin_key'").first().catch(() => null);
      const { hmacSha256hex, safeEqual } = await import('./util.js');
      const want = row ? String(row.v) : '';
      const got = await hmacSha256hex(env.ADMIN_SECRET || env.CRON_SECRET || 'ik', 'sitekey:' + String(b.key || ''));
      if (!want || !phone || !safeEqual(want, got)) return json({ ok: false, error: 'Enter your 10-digit WhatsApp number' });
      console.log('site admin view', JSON.stringify({ phone: phone.slice(0, 2) + 'xxxxxx' + phone.slice(-2), ip: ip.slice(0, 7) }));
      return json({ ok: true, admin: true, token: await makeToken(env, phone, 2 * 3600, 'site') });
    }
    if (path === '/api/site/chat' && req.method === 'POST') {
      if (!(await limit('chat:' + ip, 40))) return json({ ok: true, text: 'You have asked a lot of questions in a short time. Message us on WhatsApp and the team will help.', handoff: true });
      const { ipPlace } = await import('./edd.js');
      /* logged in on the track page (Bearer): the assistant knows whose orders these are; never taken from the body */
      const tokPhone = await readToken(env, String(req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), 'site').catch(() => '');
      return json(await siteChat(env, { ...b, phone: tokPhone || '' }, ipPlace(req).city));
    }
    /* the link in every WhatsApp order message: logs in to that order's number without a code */
    if (path === '/api/site/link' && req.method === 'POST') {
      if (!(await limit('slink:' + ip, 40))) return json({ ok: false, error: 'Too many tries, please try again later' }, 429);
      const { readTrackKey } = await import('./self-cancel.js');
      const id = await readTrackKey(env, b.k);
      const row = id ? await env.DB.prepare('SELECT phone, order_name FROM orders WHERE order_id=?').bind(id).first() : null;
      if (!row?.phone) return json({ ok: false, error: 'This link has expired. Log in with your WhatsApp number.' });
      return json({ ok: true, order: row.order_name, token: await makeToken(env, row.phone, 30 * 86400, 'site') });
    }
    /* below: logged in */
    const phone = await readToken(env, String(req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), 'site');
    if (!phone) return json({ ok: false, auth: true, error: 'Please log in again' }, 401);
    if (path === '/api/site/orders') {
      const [orders, tickets] = await Promise.all([customerOrders(env, phone), ticketsOf(env, phone)]);
      return json({ ok: true, phone: phone.slice(0, 2) + 'xxxxxx' + phone.slice(-2), orders, tickets });
    }
    if (path === '/api/site/cancel/code' && req.method === 'POST') {
      if (!(await limit('scc:' + phone, 6))) return json({ ok: false, fallback: true, error: 'Too many codes asked. Raise a cancellation request instead.' }, 429);
      const { cancelCode } = await import('./self-cancel.js');
      return json(await cancelCode(env, phone, b.order));
    }
    if (path === '/api/site/cancel/state') { const { otpDelivery } = await import('./cod-otp.js'); return json(await otpDelivery(env, phone)); }
    if (path === '/api/site/cancel' && req.method === 'POST') {
      if (!(await limit('scx:' + phone, 12))) return json({ ok: false, error: 'Too many tries, please try again later' }, 429);
      const { cancelWithCode } = await import('./self-cancel.js');
      return json(await cancelWithCode(env, phone, b.order, b.code, b.reason));
    }
    if (path === '/api/site/cancel/request' && req.method === 'POST') {
      if (!(await limit('scr:' + phone, 4))) return json({ ok: false, error: 'Too many requests, please try again later' }, 429);
      const { cancelRequest } = await import('./self-cancel.js');
      return json(await cancelRequest(env, phone, b.order, b.reason));
    }
    if (path === '/api/site/ticket' && req.method === 'POST') {
      if (!(await limit('tk:' + phone, 6))) return json({ ok: false, error: 'Too many requests, please try again later' }, 429);
      return json(await createTicket(env, phone, b));
    }
    return json({ ok: false, error: 'not found' }, 404);
  } catch (e) {
    return json({ ok: false, error: String(e.message || e).slice(0, 200) }, 400);
  }
}

/* WhatsApp template for ticket receipts and replies (submitted once by lib/cod-warning.js ensureTemplates) */
export const SUPPORT_TEMPLATE = 'ik_support_reply_v1';
export function supportTemplates() {
  return [{ name: SUPPORT_TEMPLATE, language: 'en', category: 'UTILITY', components: [
    { type: 'BODY', text: 'Hi {{1}}, this is Ink Kulture support about your request {{2}}:\n\n{{3}}\n\nYou can reply to this message if you need anything else.',
      example: { body_text: [['Riya', 'T12', 'Your parcel is with the courier and will reach you by Friday.']] } },
  ] }];
}
