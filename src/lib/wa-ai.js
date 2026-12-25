// src/lib/wa-ai.js — the WhatsApp assistant: answers a customer's plain-text message on the store number.
//
// Every inbound message already lands in processInbound (lib/wa-g4w.js). Button taps and known words (yes / cancel /
// re-attempt / return / address replies) are handled by their own flows; anything else used to be dropped. Now it
// goes to a language model (Groq's free tier by default; any provider in PROVIDERS) with:
//   * the store knowledge written in Settings (what the tattoos are, how to apply, how long they last, delivery,
//     COD, Buy 1 Get 1, returns...),
//   * that customer's own orders from this database (status, confirmed?, shipped?, courier, AWB, where the parcel is,
//     expected date) so "where is my order" gets a real answer,
//   * the last few messages exchanged with that number, for continuity.
// The reply goes back as a free-text WhatsApp message (allowed: the customer wrote first, which opens the 24h window).
//
// 25 Dec 2026, after reading 22 days of real chats: the prompt, language choice, small talk, false-claim filter and
// fixed sentences live in lib/wa-brain.js; photos and voice notes in lib/wa-media.js; real designs in lib/wa-designs.js.
//
// Guard rails: it only talks about Ink Kulture and the customer's own orders, never promises refunds, discounts or
// dates it was not given, and ends with [HANDOFF] when a person should take over (complaints, refunds, anything it
// cannot see). A handoff is logged so the WhatsApp tab shows it, and the customer is told the team will reply.
// At most AI_DAILY_CAP replies per phone per day. Off until an API key is saved and the switch is on.

import { trackUrlOf } from './shipprime.js';
import { sendText, logMsg } from './whatsapp.js';
import { STAGES, LABEL as STAGE_LABEL } from './ship-status.js';
import { cancellable } from './self-cancel.js';
import { KNOWLEDGE, systemPrompt, langOf, say, isAck, isThanks, asksSomething, yesNo, sameText, stripFalseClaims, eddText } from './wa-brain.js';
import { mediaForModel, mediaWaiting } from './wa-media.js';
import { catalogue, matchDesigns, similarDesigns, priceLine, wantsDesign, SHOP_ALL } from './wa-designs.js';

const now = () => Math.floor(Date.now() / 1000);
const AI_DAILY_CAP = 25;

/* Where the model runs. Groq, Cerebras, OpenRouter and Gemini have free tiers and speak the OpenAI chat format;
   Anthropic is the paid option. The model name is editable in the dashboard because free model lists change. */
export const PROVIDERS = {
  groq: { label: 'Groq (free tier, recommended)', url: 'https://api.groq.com/openai/v1/chat/completions', model: 'llama-3.3-70b-versatile', keyUrl: 'https://console.groq.com/keys', free: true },
  cerebras: { label: 'Cerebras (free tier)', url: 'https://api.cerebras.ai/v1/chat/completions', model: 'llama-3.3-70b', keyUrl: 'https://cloud.cerebras.ai', free: true },
  openrouter: { label: 'OpenRouter (free models)', url: 'https://openrouter.ai/api/v1/chat/completions', model: 'meta-llama/llama-3.3-70b-instruct:free', keyUrl: 'https://openrouter.ai/keys', free: true },
  gemini: { label: 'Google Gemini (free tier; prompts may be used for training)', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', model: 'gemini-2.5-flash', keyUrl: 'https://aistudio.google.com/apikey', free: true },
  anthropic: { label: 'Anthropic Claude (paid)', url: 'https://api.anthropic.com/v1/messages', model: 'claude-haiku-5-5', keyUrl: 'https://console.anthropic.com', free: false },
};

export const DEFAULT_KNOWLEDGE = KNOWLEDGE;

const day = (t) => t ? new Date(Number(t) * 1000).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) : '';
const ACTIVE = ['pickup_pending', 'pickup_failed', 'transit', 'ofd', 'ndr'];

/** Latest courier scans for one AWB, newest first: "16 Oct 14:20 · In Transit - Reached hub · Bhiwandi". Never throws. */
async function liveScans(env, awb, n = 3) {
  try {
    const { trackRaw } = await import('./shiprocket.js');
    const { summarize } = await import('./sr-scan.js');
    const sum = summarize(await Promise.race([trackRaw(env, awb), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 6000))]));
    return { scans: sum.scans.slice(0, n).map((x) => `${x.at.slice(5, 16).replace(/^(\d\d)-(\d\d)/, (m, mo, d) => `${d}/${mo}`)} · ${x.text}${x.location ? ' · ' + x.location : ''}`), edd: sum.edd, current: sum.current };
  } catch { return null; }
}

/**
 * Pure: the usual delivery window when the courier gave no date: 3 to 6 days after pickup (policy), pickup = the
 * courier's pickup time, else the next working day (no Sunday pickups). '' for delivered / returned / cancelled.
 */
export function usualWindow(r, t = Math.floor(Date.now() / 1000)) {
  if (r.status === 'cancelled' || ['delivered', 'rto', 'lost'].includes(r.stage)) return '';
  const D = 86400;
  let pick = Number(r.picked_at) || 0;
  if (!pick) {
    pick = t + D;
    if (new Date((pick + 19800) * 1000).getUTCDay() === 0) pick += D;
  }
  const from = pick + 3 * D, to = pick + 6 * D;
  if (to < t - 2 * D) return 'it is delayed with the courier, past the usual 3 to 6 days';
  if (to < t) return 'it is later than usual, it should arrive any day now';
  return `usually delivers ${day(Math.max(from, t))} to ${day(to)}${r.picked_at ? '' : ' (3 to 6 days after the courier picks it up)'}`;
}

function orderLine(r, live) {
  let items = ''; try { items = JSON.parse(r.contents_json || '[]').map((c) => `${c.title || c.sku || 'item'} x${c.quantity || 1}`).join(', ').slice(0, 160); } catch { items = ''; }
  let state;
  if (r.status === 'cancelled') state = 'cancelled';
  else if (r.awb && r.stage === 'rto') state = `COMING BACK TO US with ${r.courier || 'the courier'}: the delivery did not work out, so this parcel is being returned and will NOT reach the customer (never say it is on the way to them). ${r.method === 'cod' && !(Number(r.advance_paise) > 0) && !r.converted_at ? 'Nothing to pay; if they still want the tattoos they can order again on inkkulture.in' : 'It was paid online: say sorry and end with [HANDOFF] so the team sorts it out'}`;
  else if (r.awb && r.stage === 'lost') state = 'LOST by the courier: say sorry and end with [HANDOFF]';
  else if (r.awb && r.stage && STAGES.includes(r.stage)) {
    const edd = (live && live.edd) || r.edd;
    state = `shipped with ${r.courier || 'our courier'}, AWB ${r.awb}: ${STAGE_LABEL[r.stage] || r.stage}`
      + (r.stage === 'delivered' && r.delivered_at ? ` on ${day(r.delivered_at)}` : '')
      + (r.stage === 'ofd' ? ', it is OUT FOR DELIVERY and comes TODAY (the delivery person calls first)' : '')
      + (edd && ['transit', 'pickup_pending', 'booked'].includes(r.stage) ? `, ${eddText(edd, now())}` : '')
      + (!edd && ['transit', 'pickup_pending', 'pickup_failed', 'booked'].includes(r.stage) && usualWindow(r) ? `, ${usualWindow(r)}` : '')
      + (/delayed with the courier/.test(usualWindow(r)) && !edd ? ' (say sorry, give no date, and end with [HANDOFF] so the team checks it with the courier)' : '')
      + (r.stage === 'ndr' ? (r.ndr_choice ? ` (customer chose ${r.ndr_choice}${r.ndr_date ? ' on ' + r.ndr_date : ''})` : ' (a delivery attempt failed; it can be delivered again: ask which day suits them, then [DATE])') : '')
      + (r.stage === 'pickup_pending' || r.stage === 'pickup_failed' ? ' (packed and waiting for the courier to collect it)' : '')
      + (live && live.scans.length ? `. Latest courier scans: ${live.scans.join(' | ')}` : '');
  } else if (r.shipped_at) state = `shipped${r.tracking ? ' (' + r.tracking + ')' : ''}`;
  else if (r.method === 'cod' && !r.confirmed_at) state = 'placed, COD not yet confirmed by the customer (they can reply YES to confirm); not shipped yet';
  else state = `confirmed, being packed, not shipped yet (dispatch within 1 to 2 working days; ${usualWindow(r)})`;
  const pre = r.status !== 'cancelled' && cancellable({ status: r.status, stage: r.awb ? r.stage : '', picked_at: r.picked_at, delivered_at: r.delivered_at });
  const cod = r.method === 'cod' && !(Number(r.advance_paise) > 0) && !r.converted_at;
  const due = r.method === 'cod' && !r.converted_at ? Math.max(0, Math.round((Number(r.total_paise || 0) - Number(r.advance_paise || 0)) / 100)) : 0;
  const n = r.order_name, open = r.status !== 'cancelled' && !['delivered', 'rto', 'lost'].includes(r.awb ? r.stage : '');
  /* exactly the tokens that work for this order right now */
  const may = [`[TRACK ${n}]`];
  if (r.awb && open && /delhivery/i.test(r.courier || '')) may.push(`[COURIER ${n}]`);
  if (pre && cod) may.push(`[CANCEL ${n}]`);
  if (pre) may.push(`[ADDRESS ${n}]`);
  if (r.awb && open && ['transit', 'ofd', 'ndr'].includes(r.stage)) may.push(`[DATE ${n}]`);
  if (r.pay_ok) may.push(`[PAY ${n}] (${r.pay_ok}% off if they pay online now)`);
  const can = open ? ` Tokens allowed: ${may.join(' ')}.${pre ? (cod ? '' : ' Paid online: cannot be cancelled.') : ' Already with the courier: cannot be cancelled and the address cannot be changed online.'}` : ` Tokens allowed: [TRACK ${n}].`;
  return `- Order ${r.order_name} placed ${day(r.created_at)}, ${r.method === 'cod' ? 'Cash on Delivery' : 'prepaid'}, Rs ${Math.round(Number(r.total_paise || 0) / 100)}${open ? (due ? `, Rs ${due} to pay in cash at the door` : ', nothing to pay at the door') : ''}${items ? ', items: ' + items : ''}. Status: ${state}.${can}`;
}

const ORDER_SQL = `SELECT o.order_id, o.order_name, o.phone, o.status, o.method, o.total_paise, o.confirmed_at, o.shipped_at, o.tracking, o.created_at, o.contents_json, o.converted_at, o.advance_paise,
    s.awb, s.courier, s.stage, s.edd, s.delivered_at, s.status AS ship_status, s.ndr_choice, s.ndr_date, s.picked_at, s.provider
    FROM orders o LEFT JOIN shipments s ON s.order_id = o.order_id AND COALESCE(s.status,'')<>'cancelled'`;

/** Orders Shopify has for this phone when this database has none (placed outside the IK checkout). */
async function shopifyOrders(env, phone) {
  try {
    const { gql } = await import('./shopify.orig.js');
    const d = await gql(env, `query($q:String){ customers(first:1, query:$q){ nodes{ orders(first:3, reverse:true){ nodes{ name createdAt cancelledAt displayFulfillmentStatus displayFinancialStatus
      totalPriceSet{shopMoney{amount}} fulfillments(first:2){ status trackingInfo{ number company url } } } } } } }`, { q: `phone:+91${phone}` });
    const os = d.customers?.nodes?.[0]?.orders?.nodes || [];
    return os.map((o) => { const f = (o.fulfillments || []).find((x) => x.status === 'SUCCESS'); const t = f?.trackingInfo?.[0];
      return `- Order ${o.name} placed ${day(Date.parse(o.createdAt) / 1000)}, Rs ${Math.round(Number(o.totalPriceSet?.shopMoney?.amount || 0))}, ${String(o.displayFinancialStatus || '').toLowerCase().replace(/_/g, ' ')}. Status: ${o.cancelledAt ? 'cancelled' : f ? `shipped${t ? ` with ${t.company || 'courier'}, tracking ${t.number}${t.url ? ' ' + t.url : ''}` : ''}` : 'not shipped yet'}.`; }).join('\n');
  } catch { return ''; }
}

/**
 * Everything the assistant may say about this customer's orders, newest first: this database (180 days), live courier
 * scans for parcels on the way, an order number they quote (only when it is theirs), else Shopify by phone.
 */
export async function customerOrders(env, phone, text = '') {
  const rows = (await env.DB.prepare(`${ORDER_SQL} WHERE o.phone=? AND o.created_at>? AND o.status NOT IN ('pending_payment','failed','completing') ORDER BY o.created_at DESC LIMIT 5`).bind(String(phone), now() - 180 * 86400).all()).results;
  const lines = [];
  let lookups = 0;
  for (const r of rows) {
    const live = r.awb && ACTIVE.includes(r.stage) && lookups < 2 ? (lookups++, await liveScans(env, r.awb)) : null;
    /* a COD order not booked yet can still be paid online with the prepaid discount */
    if (r.method === 'cod' && !r.converted_at && !(Number(r.advance_paise) > 0) && !r.awb && !r.shipped_at && r.status === 'placed') {
      try { const { discountPct } = await import('./wa-convert.js'); r.pay_ok = discountPct(env); } catch { /* no offer */ }
    }
    lines.push(orderLine(r, live));
  }
  /* an order number in the message that is not in the list above */
  const asked = [...String(text).matchAll(/#?\b(\d{4,5})\b/g)].map((m) => '#' + m[1]).filter((n) => !rows.some((r) => r.order_name === n)).slice(0, 2);
  for (const name of asked) {
    const o = await env.DB.prepare(`${ORDER_SQL} WHERE o.order_name=?`).bind(name).first().catch(() => null);
    if (!o) continue;
    if (String(o.phone) === String(phone)) lines.push(orderLine(o, o.awb && ACTIVE.includes(o.stage) ? await liveScans(env, o.awb) : null));
    else lines.push(`- Order ${name} exists but is registered to a different phone number. For privacy do not share anything about it: ask the customer to message from the number used on that order, and end with [HANDOFF].`);
  }
  if (!lines.length) { const sh = await shopifyOrders(env, phone); if (sh) lines.push(sh); }
  return lines.join('\n');
}

const routeOf = (wamid) => { const m = /^in:(g4w|meta)(?::(.+))?$/.exec(String(wamid || '')); return m ? { via: m[1], phoneId: m[2] || '' } : null; };
const PLAIN_IN = "direction='in' AND trigger='reply' AND COALESCE(template,'')=''";

/**
 * The conversation with one phone: history (oldest first, up to and including our last answer), the messages that came
 * in after it and still need an answer, and what the store sent on its own lately (order updates, reminders), because
 * a customer often replies to one of those.
 */
const DEAD = /^(failed|capped|queued|expired|skipped|merged)$/;
async function conversation(env, phone) {
  const rows = (await env.DB.prepare(`SELECT id, direction, trigger, template, status, preview, ts, wamid FROM messages WHERE phone=? AND ts>? AND (preview<>'' OR template='quiet') ORDER BY id DESC LIMIT 24`).bind(String(phone), now() - 4 * 86400).all()).results.reverse();
  const isAnswer = (r) => r.direction === 'out' && /^(ai|agent)$/.test(r.trigger) && !DEAD.test(r.status || '');
  let cut = -1; rows.forEach((r, i) => { if (isAnswer(r)) cut = i; });
  const pending = rows.slice(cut + 1).filter((r) => r.direction === 'in' && r.trigger === 'reply' && !r.template);
  const history = rows.slice(0, cut + 1).filter((r) => r.preview && ((r.direction === 'in' && r.trigger === 'reply') || isAnswer(r))).slice(-10)
    .map((r) => ({ role: r.direction === 'in' ? 'user' : 'assistant', content: (r.direction === 'in' ? mediaForModel(r.preview) : String(r.preview)).slice(0, 500) }));
  const when = (t) => new Date(Number(t) * 1000).toLocaleString('en-IN', { weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
  const autos = rows.filter((r) => r.direction === 'out' && !/^(ai|agent)$/.test(r.trigger) && !DEAD.test(r.status || '')).slice(-3)
    .map((r) => `- ${when(r.ts)}: ${String(r.preview).replace(/\s+/g, ' ').slice(0, 220)}`).join('\n');
  const answers = rows.filter((r) => isAnswer(r) && r.preview);
  const lastIn = [...rows].reverse().find((r) => r.direction === 'in');
  return { history, pending, autos, last: answers[answers.length - 1] || null, handoffs: answers.filter((r) => r.trigger === 'ai' && r.template === 'handoff' && Number(r.ts) > now() - 12 * 3600).length, route: routeOf(lastIn?.wamid) };
}

export const aiCfg = (env) => {
  const a = env.SETTINGS?.ai || {};
  const provider = PROVIDERS[a.provider] ? a.provider : 'groq';
  const envKey = { groq: env.GROQ_API_KEY, cerebras: env.CEREBRAS_API_KEY, openrouter: env.OPENROUTER_API_KEY, gemini: env.GEMINI_API_KEY, anthropic: env.ANTHROPIC_API_KEY }[provider];
  return { ...a, provider, key: a.key || envKey || '', model: a.model && a.provider === provider ? a.model : PROVIDERS[provider].model };
};
export const aiOn = (env) => { const c = aiCfg(env); return !!(c.enabled && c.key); };

/** Ask Claude. Returns { text, handoff }. Throws on API trouble. */
/** Models this key can use, from the provider's own list (chat models only). */
export async function listModels(env) {
  const c = aiCfg(env), P = PROVIDERS[c.provider];
  if (!c.key) throw new Error('No API key saved yet');
  const url = P.url.replace(/\/(chat\/completions|messages)$/, '/models');
  const r = await fetch(url, { headers: c.provider === 'anthropic' ? { 'x-api-key': c.key, 'anthropic-version': '2023-06-01' } : { Authorization: 'Bearer ' + c.key } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${P.label.split(' (')[0]} ${r.status}: ` + (j.error?.message || j.message || 'could not list models'));
  const rows = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
  return rows.filter((m) => m && m.active !== false).map((m) => String(m.id || m.name || '').replace(/^models\//, ''))
    .filter((id) => id && !/whisper|tts|orpheus|guard|safeguard|embed|vision-only|transcri|speech|audio|image|moderation|rerank/i.test(id))
    .filter((id) => c.provider !== 'openrouter' || /:free$/.test(id));
}

/** Best model from a list for this job: a capable general chat model, larger first. */
export function pickModel(ids, provider = 'groq') {
  const rank = [/llama-3\.3-70b/i, /gpt-oss-120b/i, /llama-4.*maverick/i, /qwen.*(3[0-9]b|32b|27b|72b)/i, /llama-4.*scout/i, /gemini-[0-9.]+-flash(?!-lite)/i, /haiku/i, /mistral-(small|medium)/i, /gpt-oss-20b/i, /70b/i, /llama/i];
  for (const re of rank) { const hit = ids.find((id) => re.test(id)); if (hit) return hit; }
  return ids[0] || PROVIDERS[provider]?.model || '';
}

const MODEL_GONE = /model.*(does not exist|not found|not exist|decommission|deprecat|no access|do not have access|unsupported|invalid model)|model_not_found|unknown model/i;

export async function callModel(c, P, system, merged, o = {}) {
  let r, j, out;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), o.timeout || 20000);
  try {
    if (c.provider === 'anthropic') {
      r = await fetch(P.url, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', 'x-api-key': c.key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: c.model, max_tokens: o.max_tokens || 350, temperature: 0.3, system, messages: merged }) });
      j = await r.json().catch(() => ({}));
      out = (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    } else {
      r = await fetch(P.url, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.key, ...(c.provider === 'openrouter' ? { 'HTTP-Referer': 'https://www.inkkulture.in', 'X-Title': 'Ink Kulture WhatsApp' } : {}) },
        /* reasoning models (gpt-oss, qwen3...) spend tokens thinking before they answer: think briefly, leave room for the reply */
        body: JSON.stringify({ model: c.model, max_tokens: o.max_tokens || 1500, temperature: 0.3, ...(/gpt-oss/i.test(c.model) ? { reasoning_effort: o.effort || 'low' } : c.provider === 'groq' && /qwen3/i.test(c.model) ? { reasoning_effort: 'none' } : {}), messages: [{ role: 'system', content: system }, ...merged] }) });
      j = await r.json().catch(() => ({}));
      out = j.choices?.[0]?.message?.content || '';
      if (j.usage) j.usage = { input_tokens: j.usage.prompt_tokens, output_tokens: j.usage.completion_tokens };
    }
  } finally { clearTimeout(timer); }
  return { r, j, out };
}

/** A reply that hands the chat to a person says so (English / Hindi / Hinglish). */
export const SAYS_TEAM = /\b(team|teammate|someone|a person|colleague|support|executive|get back|reply (here )?(soon|shortly)|will (reply|contact|call|check|confirm)|reply kareg|batayeg|baat kareg|check kareg|sampark)/i;

/** Nothing in it but "sorry, the team will reply". */
const onlyTeam = (text) => String(text || '').split(/(?<=[.!?।])\s+|\n+/).filter((s) => !SAYS_TEAM.test(s) && !/\b(sorry|maaf|samajh|understand)\b|माफ|टीम/i.test(s)).join(' ').length < 30;

/* Groq's free plan counts requests per model (100 a day since 14 Dec 2026): when one is used up, the next one answers */
const BACKUP = { groq: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'] };
const TOKEN = /\[(TRACK|COURIER|ADDRESS|CANCEL_REQUEST|CANCEL|DATE|PAY)\s+#?(\d{3,6})(?:\s+(\d{4}-\d{2}-\d{2}))?\]/g;

export async function aiAnswer(env, { phone, text, thread = [], note = '', dry = false, autos = '', open = false, asked = '' }) {
  const c = aiCfg(env);
  const orders = phone ? await customerOrders(env, phone, text).catch(() => '') : '';
  const msgs = [...thread.filter((m) => m.content), { role: 'user', content: String(text).slice(0, 1500) }];
  const before = thread.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  const lang = langOf(String(text).replace(/\(the customer sent[^)]*\)/g, ' '), before);
  /* designs and prices from the shop itself, only when the message is about choosing one */
  let designs = [], prices = '', near = false;
  if (wantsDesign(text)) { const rows = await catalogue(); prices = priceLine(rows); designs = matchDesigns(text, rows); if (!designs.length && String(text).length < 25) designs = matchDesigns(before.slice(-200), rows);
    if (!designs.length) { designs = similarDesigns(text, rows); near = designs.length > 0; } }
  /* the API wants alternating roles: merge neighbours of the same role */
  const merged = [];
  for (const m of msgs) { const last = merged[merged.length - 1]; if (last && last.role === m.role) last.content += '\n' + m.content; else merged.push({ ...m }); }
  if (merged[0].role !== 'user') merged.shift();
  const P = PROVIDERS[c.provider], opt = { effort: 'medium', max_tokens: 1200 };
  const system = systemPrompt({ knowledge: c.knowledge || '', orders, note, lang, autos, open, prices, t: now(), designs: (near ? 'We do NOT have exactly what they asked for. Say so, then offer these, the closest ones we have:\n' : '') + designs.map((d, i) => `[D${i + 1}] ${d.title}, Rs ${d.price}${d.size ? ', ' + d.size : ''}`).join('\n') });
  let { r, j, out } = await callModel(c, P, system, merged, opt);
  let used = c.model;
  if (r.status === 429 || r.status === 413 || r.status >= 500) {
    for (const m of (BACKUP[c.provider] || []).filter((x) => x !== c.model)) {
      const b = await callModel({ ...c, model: m }, P, system, merged, opt).catch(() => null);
      if (b && b.r.ok && b.out) { ({ r, j, out } = b); used = m; break; }
    }
  }
  /* the model was retired or this key cannot use it: pick one from the key's own model list, remember it, try again */
  let switched = '';
  if (!r.ok && (r.status === 404 || r.status === 400 || r.status === 403) && MODEL_GONE.test(j.error?.message || j.message || '')) {
    try {
      const ids = await listModels(env);
      const next = pickModel(ids.filter((id) => id !== c.model), c.provider);
      if (next) {
        switched = next;
        ({ r, j, out } = await callModel({ ...c, model: next }, P, system, merged, opt));
        if (r.ok && env.DB) { const { putSetting, getSettings } = await import('./settings.js'); const s = await getSettings(env, true); await putSetting(env, 'ai', { ...s.ai, model: next }); }
      }
    } catch (e) { console.error('ai model switch', e.message); }
  }
  if (!r.ok) { const e = new Error(`${P.label.split(' (')[0]} ${r.status}${r.status === 429 ? ' (free limit reached for now)' : ''}: ` + (j.error?.message || j.message || JSON.stringify(j).slice(0, 200))); e.status = r.status; throw e; }
  const res = { usage: j.usage || null, model: switched || used, switched, lang };
  out = String(out || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[\s\S]*<\/think>/, '').replace(/\u202f|\u00a0/g, ' ').replace(/\u2011/g, '-').replace(/\*\*/g, '').replace(/\s*—\s*|\s+–\s+/g, ', ').trim();
  if (/\[SILENT\]/.test(out)) return { ...res, text: dry ? '(no reply: spam or nothing to answer)' : '', silent: true, handoff: false };
  let handoff = /\[HANDOFF\]/.test(out);
  const acts = [...out.matchAll(TOKEN)].map((m) => ({ kind: m[1], name: '#' + m[2], date: m[3] || '' }));
  const extra = [];
  const picked = [...new Set([...out.matchAll(/\[D([1-4])\]/g)].map((m) => designs[Number(m[1]) - 1]).filter(Boolean))];
  for (const d of picked) extra.push(`${d.title}, ₹${d.price}\n${d.url}`);
  if (/\[SHOP\]/.test(out)) extra.push(SHOP_ALL);
  if (/\[VIDEO\]/.test(out)) { const { applyVideo } = await import('./apply-guide.js'); extra.push(say('video', lang, { l: applyVideo(env) })); }
  out = out.replace(TOKEN, ' ').replace(/\s*\[(HANDOFF|SHOP|VIDEO|SILENT|D\d)\]\s*/g, ' ').replace(/\[(TRACK|COURIER|ADDRESS|CANCEL|DATE|PAY)[^\]]*\]/g, ' ').replace(/[ \t]{2,}/g, ' ').replace(/ +([.,!?])/g, '$1').trim();
  /* nothing may be claimed that nobody did */
  const claims = stripFalseClaims(out, { cancelledOk: /Status: cancelled/.test(orders) });
  if (claims.removed.length) { console.log('ai claim removed', JSON.stringify(claims.removed).slice(0, 200)); out = claims.text; if (out.length < 12 && !acts.length && !extra.length) { out = say('team', lang); handoff = true; } }
  /* a complete answer tagged [HANDOFF] by mistake is not one: a real hand-off tells the customer a person will reply */
  /* still asking the customer something (a photo, how long ago): hand over once they have answered, unless it is about money */
  if (handoff && /\?\s*$/.test(out) && !/\b(paise|paisa|payment|paid|refund|money|deduct\w*|kat (gaye|gaya|gye|gya)|upi)\b/i.test(String(text))) handoff = false;
  if (handoff && !SAYS_TEAM.test(out)) { if (out.length > 60 && !/sorry|maaf|माफ|photo|pareshani/i.test(out)) handoff = false; else out = (out ? out + ' ' : '') + say('team', lang).replace(/^[^.।]*[.।]\s*/, ''); }
  let ask = null, done = '';
  if (acts.length && phone && dry) extra.push('(dry run, would do: ' + acts.map((x) => x.kind + ' ' + x.name + (x.date ? ' ' + x.date : '')).join(', ') + ')');
  else if (acts.length && phone) {
    const a = await runActions(env, phone, acts, { lang, asked }).catch((e) => ({ text: '', replace: '', handoff: true, err: e.message }));
    /* the action's own sentence is the truth: it takes the place of whatever the model wrote */
    if (a.replace) { out = a.replace; extra.length = 0; }
    if (a.text) extra.push(a.text);
    if (a.handoff) handoff = true;
    ask = a.ask || null; done = a.done || '';
  }
  out = [out, ...extra].filter(Boolean).join('\n\n');
  if (!out && !done) { out = say('team', lang); handoff = true; }
  return { ...res, text: out, handoff, ask, done };
}

/**
 * Do what the assistant asked for, on the customer's own orders only. { text } is added under the model's words,
 * { replace } takes their place, { ask } = we asked "cancel it?", { done } = the answer already went out on its own.
 * A cancel needs a yes first: `asked` is the order we asked about in the last day (or sure: true).
 */
export async function runActions(env, phone, acts, { lang = 'english', asked = '' } = {}) {
  const add = [], rep = [], seen = new Set();
  let handoff = false, ask = null, done = '';
  for (const a of acts.slice(0, 4)) {
    const k = a.kind + a.name; if (seen.has(k)) continue; seen.add(k);
    const o = await env.DB.prepare(`SELECT o.order_id, o.order_name, o.phone, o.status, o.method, o.advance_paise, o.converted_at, o.contents_json, s.stage, s.picked_at, s.delivered_at, s.rto, s.awb, s.courier, s.provider
        FROM orders o LEFT JOIN shipments s ON s.order_id=o.order_id AND COALESCE(s.status,'')<>'cancelled' WHERE o.order_name=?`).bind(a.name).first();
    if (!o || String(o.phone) !== String(phone)) continue;
    const SC = await import('./self-cancel.js');
    const pre = o.status !== 'cancelled' && SC.cancellable({ ...o, stage: o.awb ? o.stage : '' }), v = { o: o.order_name };
    if (a.kind === 'TRACK') add.push(say('track', lang, { ...v, l: await SC.trackLink(env, o.order_id) }));
    else if (a.kind === 'COURIER') add.push(o.awb ? say('courier', lang, { ...v, l: trackUrlOf(o) }) : say('track', lang, { ...v, l: await SC.trackLink(env, o.order_id) }));
    else if (a.kind === 'PAY') {
      if (o.method === 'cod' && !o.converted_at && !o.awb && o.status === 'placed') { const { storePayLink } = await import('./wa-convert.js'); const l = await storePayLink(env, o.order_id).catch(() => ''); if (l) add.push(say('pay', lang, { ...v, l })); }
    } else if (a.kind === 'ADDRESS') {
      if (pre) { const { addrLink } = await import('./wa-token.js'); add.push(say('addr', lang, { ...v, l: await addrLink(env, o.order_id) })); }
      else if (o.status === 'cancelled') rep.push(say('gone', lang, v));
      else { rep.push(say('addrlate', lang, v)); handoff = true; }
    } else if (a.kind === 'DATE') {
      if (!o.awb || o.status === 'cancelled' || ['delivered', 'rto', 'lost'].includes(o.stage)) continue;
      /* the same day-picker as the "Pick another date" button; it sends its own message */
      const { handleOcReply } = await import('./wa-oc.js');
      const ok = /^\d{4}-\d{2}-\d{2}$/.test(a.date || '');
      await handleOcReply(env, { action: ok ? 'DT_DATE' : 'DT_RESCHED', orderId: String(o.order_id), date: a.date, from: '91' + o.phone, phoneId: env.REPLY_ROUTE?.phoneId || '' });
      done = `[asked which day suits ${o.order_name}]`;
    } else if (a.kind === 'CANCEL' || a.kind === 'CANCEL_REQUEST') {
      if (o.status === 'cancelled') { rep.push(say('gone', lang, v)); continue; }
      if (!SC.codOnly(o)) { rep.push(say('paid', lang, v)); continue; }
      if (!pre) { rep.push(say('picked', lang, v)); continue; }
      if (!a.sure && asked !== o.order_name) {
        let items = ''; try { items = JSON.parse(o.contents_json || '[]').map((c) => c.title).filter(Boolean).slice(0, 2).join(' + ').slice(0, 90); } catch { /* no names */ }
        rep.push(say('ask', lang, { ...v, i: items ? ` (${items})` : '' })); ask = o.order_name; continue;
      }
      const { action } = await import('./admin.js');
      const res = (await action('cancel_orders')(env, { ids: [o.order_id] })).results?.[0] || {};
      if (res.ok) {
        rep.push(say(res.queued ? 'cancelling' : 'cancelled', lang, v));
        try { const { addTags } = await import('./shopify.js'); await addTags(env, `gid://shopify/Order/${o.order_id}`, ['cancelled-by-customer', 'cancel: whatsapp ai']); } catch { /* best effort */ }
      } else { rep.push(say('cancelfail', lang, v)); handoff = true; }
    }
  }
  return { text: add.join('\n'), replace: rep.join('\n'), handoff, ask, done };
}

/* ---------------- rate limits, queue, answering ---------------- */

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const limits = (env) => { const a = env.SETTINGS?.ai || {}; return { rpm: Math.max(1, Number(a.rpm) || 20), rpd: Math.max(1, Number(a.rpd) || 800) }; };
const WINDOW = 23 * 3600;   // free text is only delivered within 24h of the customer's last message; keep an hour spare

/** Model calls left right now: { minute, day } (counts every answer attempt that reached the model). */
export async function budget(env) {
  const q = (since) => env.DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE direction='out' AND trigger='ai' AND status NOT IN ('queued','capped','expired','merged','seen') AND ts>?`).bind(now() - since).first();
  const [m, d] = await Promise.all([q(60), q(86400)]);
  const L = limits(env);
  return { minute: L.rpm - (Number(m?.n) || 0), day: L.rpd - (Number(d?.n) || 0), ...L };
}

/** Put this phone in line for an answer (one entry per phone; the answer covers all its unanswered messages). */
export async function enqueue(env, phone, route, why = '') {
  await env.DB.prepare(`INSERT INTO ai_queue (phone, via, phone_id, queued_at, tries, note) VALUES (?,?,?,?,0,?)
    ON CONFLICT (phone) DO UPDATE SET via=COALESCE(EXCLUDED.via, ai_queue.via), phone_id=COALESCE(EXCLUDED.phone_id, ai_queue.phone_id), note=EXCLUDED.note`)
    .bind(String(phone), route?.via || null, route?.phoneId || null, now(), String(why).slice(0, 200)).run();
}

/**
 * Tell the owner a customer needs a person: at once for a new hand-off, and again when that customer writes once more
 * while nobody has replied, but at most every 3 hours per customer.
 */
async function tellOwner(env, phone, text, answer, { again = false } = {}) {
  const to = String(env.SETTINGS?.wa?.admin_phone || '').replace(/\D/g, '').slice(-10); if (to.length !== 10) return;
  try {
    const { claim } = await import('./once.js');
    if (!(await claim(env, 'handoff-ping:' + phone, 3 * 3600))) return;
    const link = env.WORKER_URL ? `\nReply here: ${String(env.WORKER_URL).replace(/\/$/, '')}/admin#chat=${phone}` : '';
    await sendText(env, '91' + to, `Customer +91 ${phone} ${again ? 'is still waiting for a person and wrote again' : 'needs a reply (assistant handed off)'}.\nThey wrote: "${text.slice(0, 300)}"${answer ? `\nAssistant said: "${answer.slice(0, 300)}"` : ''}${link}`);
  } catch { /* best effort */ }
}

/**
 * "Yes" / "no" / "ok" typed under the assistant's own message. It used to be read as "confirm my COD order" (or, for a
 * bare "no", "cancel it"), so a customer who answered YES to "shall I cancel?" was never cancelled and got the parcel.
 * Returns true when the message is dealt with.
 */
export async function answerToAssistant(env, phone, text, action, inId = 0) {
  if (!aiOn(env)) return false;
  const last = await env.DB.prepare(`SELECT id, trigger, template, preview, order_name, ts FROM messages WHERE phone=? AND direction='out' AND ts>? AND preview<>'' AND COALESCE(status,'') NOT IN ('failed','capped','queued','expired','skipped','merged') ORDER BY id DESC LIMIT 1`).bind(String(phone), now() - 86400).first().catch(() => null);
  if (!last || last.trigger !== 'ai' || /^ndr/.test(last.template || '')) return false;
  try { const { aiPaused } = await import('./inbox.js'); if (await aiPaused(env, phone)) return false; } catch { /* no table */ }
  const plain = async () => { if (inId) await env.DB.prepare("UPDATE messages SET template='' WHERE id=?").bind(inId).run().catch(() => {}); };
  if (last.template === 'ask-cancel' && last.order_name) {
    const yn = action === 'CONFIRM' && !/confirm/i.test(text) ? 'yes' : /\bconfirm\b/i.test(text) && !/cancel/i.test(text) ? 'no' : yesNo(text);
    if (yn) {
      await plain();
      const lang = /[\u0900-\u097F]/.test(last.preview) ? 'hindi' : /\blikhiye\b/.test(last.preview) ? 'hinglish' : 'english';   // the language we asked in
      const a = yn === 'no' ? { replace: say('kept', lang, { o: last.order_name }) } : await runActions(env, phone, [{ kind: 'CANCEL', name: last.order_name, sure: true }], { lang }).catch((e) => { console.error('ai cancel', e.message); return { replace: say('cancelfail', lang, { o: last.order_name }), handoff: true }; });
      const msg = a.replace || say('cancelfail', lang, { o: last.order_name }), handoff = !!a.handoff || !a.replace;
      const r = await sendText(env, '91' + phone, msg);
      await logMsg(env, { direction: 'out', phone, trigger: 'ai', template: handoff ? 'handoff' : 'answer', status: r.ok ? 'accepted' : 'failed', orderName: last.order_name, wamid: r.id || '', error: r.ok ? '' : r.error || '', preview: msg });
      if (handoff) { try { const I = await import('./inbox.js'); await I.openHandoff(env, phone, 'cancel ' + last.order_name, { pause: false }); } catch { /* best effort */ } await tellOwner(env, phone, text, msg); }
      return true;
    }
    return false;
  }
  if (action !== 'CONFIRM' && action !== 'CANCEL') return false;
  if (/cancel|cancle|confirm/i.test(text)) return false;                 // they said which: the order flows handle it
  /* a COD order that still waits for its YES keeps that meaning, for a yes only */
  if (action === 'CONFIRM' && (!asksSomething(last.preview) || /confirm/i.test(last.preview))) {
    const w = await env.DB.prepare("SELECT order_id FROM orders WHERE phone=? AND method='cod' AND status='placed' AND confirmed_at IS NULL AND created_at>? LIMIT 1").bind(String(phone), now() - 7 * 86400).first().catch(() => null);
    if (w) return false;
  }
  await plain();
  await aiReply(env, phone, text, { msgId: inId });
  return true;
}

const withRoute = (env, route) => route ? Object.assign(Object.create(null), env, { REPLY_ROUTE: route }) : env;

/**
 * Answer everything this phone has said since our last answer, in one message. Returns
 * 'replied' | 'handoff' | 'quiet' (nothing to say) | 'nothing' | 'expired' | 'capped' | 'limited' | 'failed'.
 * A reply that Meta refuses as "re-engagement" (131047) is retried once through the other channel.
 */
export async function answerPhone(env0, phone, { route = null } = {}) {
  /* a person is handling this chat in the dashboard (Chats tab): stay quiet */
  try { const { aiPaused } = await import('./inbox.js'); if (await aiPaused(env0, phone)) return 'paused'; } catch { /* table not there yet: answer */ }
  let conv = await conversation(env0, phone);
  if (!conv.pending.length) return 'nothing';
  /* a photo or voice note that is still being read (lib/wa-media.js): give it a moment */
  for (let k = 0; k < 4 && conv.pending.some((m) => mediaWaiting(m.preview) && Number(m.ts) > now() - 30) && (env0.AI_WAIT_MS ?? 1) !== 0; k++) { await sleep(2500); conv = await conversation(env0, phone); if (!conv.pending.length) return 'nothing'; }
  const last = conv.pending[conv.pending.length - 1];
  if (last.ts < now() - WINDOW) { await logMsg(env0, { direction: 'out', phone, trigger: 'ai', status: 'expired', error: 'more than 23 hours since the customer wrote: WhatsApp will not deliver free text', preview: '' }); return 'expired'; }
  const n = Number((await env0.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE phone=? AND trigger='ai' AND direction='out' AND status NOT IN ('queued','expired','merged','seen') AND ts>?").bind(String(phone), now() - 86400).first())?.n) || 0;
  if (n >= AI_DAILY_CAP) { await logMsg(env0, { direction: 'out', phone, trigger: 'ai', status: 'capped', preview: '' }); return 'capped'; }
  const b = await budget(env0);
  if (b.minute <= 0 || b.day <= 0) return 'limited';
  const r0 = route || conv.route;
  const env = withRoute(env0, r0);
  const text = conv.pending.map((m) => mediaForModel(m.preview)).join('\n');
  /* "ok", "thanks", a thumbs up: nothing is being asked, unless our last message asked something */
  if (conv.pending.every((m) => isAck(m.preview)) && !(conv.last && Number(conv.last.ts) > now() - 86400 && asksSomething(conv.last.preview))) {
    const lang0 = langOf('', conv.history.filter((m) => m.role === 'user').map((m) => m.content).join('\n'));
    const thank = say('welcome', lang0);
    if (conv.last && isThanks(text) && !conv.history.some((m) => m.role === 'assistant' && sameText(m.content, thank))) {
      const r = await sendText(env, '91' + phone, thank);
      await logMsg(env, { direction: 'out', phone, trigger: 'ai', template: 'thanks', status: r.ok ? 'accepted' : 'failed', wamid: r.id || '', error: r.ok ? '' : r.error || '', preview: thank });
      return 'replied';
    }
    await logMsg(env0, { direction: 'out', phone, trigger: 'ai', template: 'quiet', status: 'seen', preview: '' });
    return 'quiet';
  }
  const waited = now() - conv.pending[0].ts;
  const note = waited > 30 * 60 ? `The customer wrote ${waited > 7200 ? Math.round(waited / 3600) + ' hours' : Math.round(waited / 60) + ' minutes'} ago and is only being answered now: begin with a short apology for the late reply.` : '';
  let a, open = false;
  try { const I = await import('./inbox.js'); open = await I.handoffOpen(env0, phone); } catch { /* no inbox table */ }
  const asked = conv.last && conv.last.template === 'ask-cancel' && Number(conv.last.ts) > now() - 86400 ? (/#\d{3,6}/.exec(conv.last.preview) || [''])[0] : '';
  try { a = await aiAnswer(env, { phone, text, thread: conv.history, note, autos: conv.autos, open: open && conv.handoffs > 0, asked }); }
  catch (e) {
    if (e.status === 429) return 'limited';
    await logMsg(env, { direction: 'out', phone, trigger: 'ai', status: 'failed', error: String(e.message || e), preview: '' });
    return 'failed';
  }
  /* spam, or the day-picker already answered: only note that this message is dealt with */
  if (a.silent || a.done) {
    await logMsg(env, { direction: 'out', phone, trigger: 'ai', template: a.silent ? 'quiet' : 'answer', status: a.silent ? 'seen' : 'accepted', preview: a.done || '' });
    return a.silent ? 'quiet' : 'replied';
  }
  /* the team has been told already: say so once more in other words, then stay quiet instead of repeating it */
  const said = conv.history.filter((m) => m.role === 'assistant').slice(-4).some((m) => sameText(m.content, a.text));
  if (a.handoff && conv.handoffs >= 1 && (said || onlyTeam(a.text))) {
    const again = say('again', a.lang);
    if (conv.history.some((m) => m.role === 'assistant' && sameText(m.content, again))) {
      await logMsg(env0, { direction: 'out', phone, trigger: 'ai', template: 'quiet', status: 'seen', preview: '' });
      await tellOwner(env0, phone, text, '', { again: true });
      return 'quiet';
    }
    a.text = again;
  }
  let res = await sendText(env, '91' + phone, a.text);
  let used = r0;
  if (res.skipped) { await logMsg(env, { direction: 'out', phone, trigger: 'ai', template: 'quiet', status: 'seen', preview: '' }); return 'quiet'; }   // the very same text went out a minute ago
  if (!res.ok && /131047|re-engagement/i.test(res.error || '')) {
    /* the customer wrote to the other channel: try it once */
    const alt = (r0?.via || (env0.SETTINGS?.wa?.transport === 'g4w' ? 'g4w' : 'meta')) === 'g4w' ? { via: 'meta', phoneId: '' } : (env0.G4W_API_KEY && env0.G4W_SECURE_KEY ? { via: 'g4w', phoneId: '' } : null);
    if (alt) { const r2 = await sendText(withRoute(env0, alt), '91' + phone, a.text); if (r2.ok) { res = r2; used = alt; } }
  }
  await logMsg(env, { direction: 'out', phone, trigger: 'ai', template: a.ask ? 'ask-cancel' : a.handoff ? 'handoff' : 'answer', orderName: a.ask || '', status: !res.ok ? 'failed' : a.handoff ? 'handoff' : 'accepted', wamid: res.id || '', error: res.ok ? '' : `${res.via}${used?.phoneId ? ' ' + used.phoneId : ''}: ${res.error}`, preview: a.text });
  if (!res.ok) return 'failed';
  if (a.handoff) {
    /* the assistant keeps answering (no pause); the chat is flagged for the team */
    try { const I = await import('./inbox.js'); await I.openHandoff(env0, phone, text.slice(0, 200), { pause: false }); } catch (e) { console.error('handoff', e.message); }
    await tellOwner(env0, phone, text, a.text, { again: open });
  }
  return a.handoff ? 'handoff' : 'replied';
}

/**
 * A live inbound plain-text message. Waits a moment so a burst of messages ("hi" / "where is my order" / "#1571") gets
 * one answer: if a newer message from the same phone arrives meanwhile, that one answers for all of them.
 * Over the rate limit, the phone is queued and answered by the next drain (cron / dashboard).
 */
export async function aiReply(env, phone, text, { msgId = 0, waitMs = env.AI_WAIT_MS ?? 3500 } = {}) {
  if (!aiOn(env)) return 'off';
  if (String(text || '').trim().length < 2) return 'off';
  if (waitMs) await sleep(waitMs);
  if (msgId) {
    const newer = await env.DB.prepare(`SELECT id FROM messages WHERE phone=? AND ${PLAIN_IN} AND id>? LIMIT 1`).bind(String(phone), msgId).first().catch(() => null);
    if (newer) return 'merged';
  }
  const r = await answerPhone(env, phone, { route: env.REPLY_ROUTE || null });
  if (r === 'limited') { await enqueue(env, phone, env.REPLY_ROUTE || null, 'rate limit'); return 'queued'; }
  return r;
}

/** Answer queued phones, spaced to stay under the per-minute limit. Returns { done, remaining, results }. */
export async function drainQueue(env, { max = 6, gapMs = 2500 } = {}) {
  if (!aiOn(env)) return { done: 0, remaining: 0, results: [], off: true };
  await env.DB.prepare('DELETE FROM ai_queue WHERE queued_at<?').bind(now() - 2 * 86400).run().catch(() => {});
  const rows = (await env.DB.prepare('SELECT * FROM ai_queue ORDER BY queued_at LIMIT ?').bind(max).all()).results;
  const results = [];
  for (let i = 0; i < rows.length; i++) {
    const q = rows[i];
    if (i) await sleep(gapMs);
    const route = q.via ? { via: q.via, phoneId: q.phone_id || '' } : null;
    const r = await answerPhone(env, q.phone, { route });
    if (r === 'limited') { results.push({ phone: q.phone, result: r }); break; }
    if (r === 'failed' && Number(q.tries || 0) < 2) await env.DB.prepare('UPDATE ai_queue SET tries=tries+1 WHERE phone=?').bind(q.phone).run();
    else await env.DB.prepare('DELETE FROM ai_queue WHERE phone=?').bind(q.phone).run();
    results.push({ phone: q.phone, result: r });
  }
  const remaining = Number((await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_queue').first())?.n) || 0;
  return { done: results.filter((x) => /replied|handoff/.test(x.result)).length, remaining, results };
}

/** Customers whose latest plain-text message (last 7 days) has no answer yet; in_window = can still get free text. */
export async function backlog(env) {
  const plain = (a) => `${a}.direction='in' AND ${a}.trigger='reply' AND COALESCE(${a}.template,'')=''`;
  const answered = `SELECT MAX(o.ts) FROM messages o WHERE o.phone=m.phone AND o.direction='out' AND o.trigger IN ('ai','agent') AND o.status NOT IN ('failed','capped','queued','expired')`;
  const rows = (await env.DB.prepare(`SELECT m.phone, MAX(m.ts) AS last_ts, COUNT(*) AS n,
      (SELECT x.preview FROM messages x WHERE x.phone=m.phone AND ${plain('x')} ORDER BY x.id DESC LIMIT 1) AS last_text
      FROM messages m WHERE ${plain('m')} AND m.ts>? AND m.ts > COALESCE((${answered}), 0)
      GROUP BY m.phone ORDER BY MAX(m.ts) DESC LIMIT 100`).bind(now() - 7 * 86400).all()).results;
  const queued = new Set((await env.DB.prepare('SELECT phone FROM ai_queue').all()).results.map((r) => String(r.phone)));
  const names = {};
  if (rows.length) for (const r of (await env.DB.prepare(`SELECT phone, first_name, last_name FROM orders WHERE phone IN (${rows.map(() => '?').join(',')}) ORDER BY created_at`).bind(...rows.map((r) => String(r.phone))).all()).results) names[r.phone] = `${r.first_name || ''} ${r.last_name || ''}`.trim();
  return rows.map((r) => ({ phone: String(r.phone), name: names[r.phone] || '', last_ts: Number(r.last_ts), count: Number(r.n), last_text: String(r.last_text || '').slice(0, 200), in_window: Number(r.last_ts) > now() - WINDOW, queued: queued.has(String(r.phone)) }));
}
