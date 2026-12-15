/**
 * Automatic NDR handling (failed delivery attempts), run on the cron after the WhatsApp shipment updates.
 *
 * Every open NDR in Shiprocket that belongs to a parcel booked here is sorted into a category from the courier's
 * reason, and the rule for that category decides what happens:
 *
 *   first = 'ask'        the customer gets the ship_failed WhatsApp (lib/wa-ship.js) with a link where they pick
 *                        "deliver again" (any day), fix the address / give another number, or return it. If they
 *                        have not answered after `wait` hours, `then` is applied: reattempt | return | manual.
 *   first = 'reattempt'  ask the courier to try again straight away (still tells the customer when `notify` is on).
 *   first = 'return'     start the return (RTO) straight away.
 *   first = 'manual'     leave it to the team (NDR card on the Shipments tab).
 *
 * Guards: after `max_attempts` failed attempts the parcel is not re-attempted again (after_max: return | manual);
 * prepaid and partial-COD orders are never returned automatically (protect_paid); every automatic action is logged
 * (ndr_auto) and written to the shipment like a team choice, so the NDR card shows it as handled.
 */
import { ndrList, ndrAction } from './shiprocket.js';
import { OTP_REFUSAL } from './sr-scan.js';
import { logMsg, sendText } from './whatsapp.js';

const now = () => Math.floor(Date.now() / 1000);
/* what the courier reads with every re-attempt */
export const REATTEMPT_NOTE = (att) => `Customer has NOT refused this order. Please re-attempt delivery${att ? ` (attempt ${Number(att) + 1} of 3)` : ''} and call the customer before coming. Do not mark refused without the customer's OTP.`;

export const CATEGORIES = {
  not_available: { label: 'Customer not available / door locked', re: /not\s*avail|unavail|door\s*lock|premises?\s*(closed|lock)|office\s*closed|shop\s*closed|house\s*lock|out\s*of\s*station|not\s*at\s*home|nobody|no\s*one|consignee\s*absent/i },
  phone: { label: 'Phone not reachable / no answer', re: /phone|mobile|contact|reach|switch(ed)?\s*off|not\s*respond|no\s*respon|not\s*answer|did\s*not\s*pick|didn'?t\s*pick|call\s*not|wrong\s*(no|number)|invalid\s*(no|number)|busy/i },
  address: { label: 'Address incomplete / wrong', re: /address|landmark|locat|shifted|incomplete|wrong\s*(add|area)|not\s*found|untrace|insufficient/i },
  cash: { label: 'Cash not ready', re: /cash|cod\s*amount|amount\s*not\s*ready|money|payment\s*not\s*ready|no\s*change|exact\s*change/i },
  future: { label: 'Asked for a later date', re: /future|reschedul|later|next\s*(day|week)|another\s*day|postpone|deliver\s*on|requested\s*(for\s*)?delivery\s*on|tomorrow/i },
  refused: { label: 'Refused / cancelled by customer', re: /refus|reject|code\s*verified|otp|cancel|not\s*interested|don'?t\s*want|do\s*not\s*want|denied|open\s*(box|delivery)|wants?\s*to\s*open/i },
  courier: { label: 'Courier side (area, entry, holiday)', re: /oda\b|out\s*of\s*delivery\s*area|restricted|entry\s*not|no\s*entry|security|holiday|disaster|weather|strike|curfew|vehicle|misroute|shortage|late\s*arrival|capacity/i },
  other: { label: 'Other reason', re: /.^/ },
};
/* checked in this order: "cancelled order - customer refused" is refused, not cash; "customer not available at the
   address" is not_available, not address */
const ORDER = ['refused', 'future', 'cash', 'courier', 'not_available', 'address', 'phone'];

export function classifyNdr(reason) {
  const r = String(reason || '');
  for (const k of ORDER) if (CATEGORIES[k].re.test(r)) return k;
  return 'other';
}

/* Every parcel gets at least this many delivery attempts. Before that it is only sent back when the customer says
   so on WhatsApp (or picks "return" on the link): the rules below never return it on their own. */
export const MIN_ATTEMPTS = 3;

export const NDR_DEFAULTS = {
  /* 3 = Oct 2026: no WhatsApp to the customer on a failed delivery, re-attempt every NDR at once (refusals included,
     unless confirmed with the customer's OTP), never returned by us. Older saved rules are upgraded in ndrCfg. */
  v: 3,
  message: false,        // WhatsApp the customer on a failed delivery (ship_failed / "still want it?" / autopilot)
  mode: 'on',            // on | off (off = nothing automatic; the WhatsApp link still works)
  max_attempts: 3,       // failed attempts after which no more re-attempts are asked for
  after_max: 'return',   // manual | return
  protect_paid: true,    // never return prepaid / partial-COD parcels automatically
  rules: {
    not_available: { first: 'reattempt', wait: 0, then: 'reattempt' },
    phone: { first: 'reattempt', wait: 0, then: 'reattempt' },
    address: { first: 'reattempt', wait: 0, then: 'reattempt' },
    cash: { first: 'reattempt', wait: 0, then: 'reattempt' },
    future: { first: 'reattempt', wait: 0, then: 'reattempt' },
    /* couriers (Xpressbees above all) mark "refused" without reaching anyone: re-attempted like the rest */
    refused: { first: 'reattempt', wait: 0, then: 'reattempt' },
    courier: { first: 'reattempt', wait: 0, then: 'reattempt' },
    other: { first: 'reattempt', wait: 0, then: 'reattempt' },
  },
  /* WhatsApp autopilot (lib/ndr-pilot.js): reads replies, nudges, books re-attempts, one save before a cancel */
  pilot: { on: false, nudge_h: 3, save: true, quiet: true },
};
const FIRST = ['ask', 'reattempt', 'return', 'manual'];
const THEN = ['reattempt', 'return', 'manual'];

export function ndrCfg(env) {
  const s0 = env.SETTINGS?.ndr || {};
  /* rules saved before v3 asked the customer first: they move to the v3 defaults (only on / off is kept) */
  const s = Number(s0.v || 0) < 3 ? { mode: s0.mode, protect_paid: s0.protect_paid, v: 3 } : s0;
  const rules = {};
  for (const k of Object.keys(CATEGORIES)) {
    const d = NDR_DEFAULTS.rules[k], r = { ...d, ...(s.rules?.[k] || {}) };
    rules[k] = { first: FIRST.includes(r.first) ? r.first : d.first, wait: Math.max(0, Math.min(72, Number(r.wait) || 0)), then: THEN.includes(r.then) ? r.then : d.then };
  }
  const p = { ...NDR_DEFAULTS.pilot, ...(s.pilot || {}) };
  return {
    v: 3,
    message: s.message === true,
    mode: s.mode === 'off' ? 'off' : 'on',
    max_attempts: Math.max(1, Math.min(5, Number(s.max_attempts) || NDR_DEFAULTS.max_attempts)),
    after_max: s.after_max === 'manual' ? 'manual' : 'return',
    protect_paid: s.protect_paid !== false,
    rules,
    pilot: { on: p.on !== false, nudge_h: Math.max(1, Math.min(24, Number(p.nudge_h) || 3)), save: p.save !== false, quiet: p.quiet !== false },
  };
}

/** Should the customer get the "delivery failed" WhatsApp for this reason? (everything except a category set to manual / return straight away) */
export function shouldNotify(env, reason) {
  const c = ndrCfg(env);
  if (c.mode === 'off') return null;          /* not decided here: the old behaviour applies */
  if (!c.message) return false;
  const r = c.rules[classifyNdr(reason)];
  return r.first === 'ask' || r.first === 'reattempt';
}

/** The next working day (IST) after `from`, skipping Sundays: YYYY-MM-DD */
export function nextWorkingDay(from = Date.now(), plus = 1) {
  const d = new Date(from + 19800000);
  let n = 0;
  while (n < plus) { d.setUTCDate(d.getUTCDate() + 1); if (d.getUTCDay() !== 0) n++; }
  return d.toISOString().slice(0, 10);
}

/**
 * What to do with one open NDR now. Pure: everything it needs is passed in.
 *   nd    { awb, reason, attempts, date }           from Shiprocket's NDR list
 *   st    { first_seen, action, action_at }         this NDR's row in ndr_auto (undefined the first time)
 *   ship  { ndr_choice, ndr_choice_at }             the shipment row (a customer / team choice)
 *   paid  true for prepaid / partial COD / converted orders
 * Returns { act: 'reattempt'|'return'|'none'|'wait'|'manual', why, category, due? }
 */
/** When the courier raised this NDR (Shiprocket gives IST without a zone); `t` when unknown or implausible. */
export function raisedAt(nd, t = now()) {
  const d = String(nd?.date || '');
  const raised = Math.floor(Date.parse(d.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(d) ? '' : '+05:30')) / 1000);
  return Number.isFinite(raised) && raised > t - 7 * 86400 && raised <= t ? raised : t;
}

/*
 * A Shiprocket NDR action that failed. Some refusals are final ("courier didn't attempt delivery", "Cannot Raise in 3rd
 * Attempt", not in Action Required): asking again every 5 minutes only fills the log (70 a day for #1464, Oct 2026).
 * Final, or the 3rd failure: hand it to the team (action 'manual'). Otherwise try again after an hour.
 */
export const FINAL_NDR_ERROR = /cannot be processed|did(?:n'?t| not) attempt|cannot raise|not in action required|not eligible|already (?:been )?(?:requested|raised|initiated)/i;
export const NDR_RETRY_GAP = 3600, NDR_MAX_TRIES = 3;
export function ndrFailure(msg, triesBefore = 0) {
  const tries = (Number(triesBefore) || 0) + 1;
  const final = FINAL_NDR_ERROR.test(String(msg || ''));
  return { tries, stop: final || tries >= NDR_MAX_TRIES, final, log: tries === 1 };
}
/** Still inside the wait after a failed try? */
export const ndrBackoff = (st, t = now()) => !!(st?.err_at && !st.action && Number(st.err_at) > t - NDR_RETRY_GAP);

export function planNdr(cfg, nd, st, ship, paid, t = now()) {
  const category = classifyNdr(nd.reason);
  const rule = cfg.rules[category];
  const firstSeen = Number(st?.first_seen) || raisedAt(nd, t);
  if (cfg.mode === 'off') return { act: 'none', why: 'automation off', category };
  if (st?.action === 'manual') return { act: 'manual', why: st.note || 'left to you', category };
  if (st?.action) return { act: 'none', why: 'already handled automatically', category };
  /* a choice made after this NDR appeared (customer link / reply, or the team) wins */
  if (ship?.ndr_choice && Number(ship.ndr_choice_at) >= firstSeen - 3600) return { act: 'none', why: `${ship.ndr_by || 'someone'} chose ${ship.ndr_choice}`, category };
  const att = Number(nd.attempts) || 1;
  /* we never start a return: before MIN_ATTEMPTS tries the courier is asked to go again; after that Shiprocket takes
     no more re-attempts ("Cannot Raise in 3rd Attempt") and the courier returns it on its own */
  const noReturn = (a) => (a === 'return' ? (att < MIN_ATTEMPTS ? 'reattempt' : 'none') : a);
  if (OTP_REFUSAL.test(String(nd.reason || ''))) return { act: 'none', why: 'customer refused with the OTP: the courier returns it', category };
  if (att >= MIN_ATTEMPTS) return { act: 'none', why: `${att} attempts done: Shiprocket allows no more re-attempts`, category };
  if (rule.first === 'reattempt') return { act: 'reattempt', why: CATEGORIES[category].label, category };
  if (rule.first === 'return') return { act: noReturn('return'), why: CATEGORIES[category].label, category };
  if (rule.first === 'manual') return { act: 'manual', why: CATEGORIES[category].label, category };
  /* refused at the door again after MIN_ATTEMPTS tries and still no "yes" from the customer: stop and bring it back */
  const then = category === 'refused' && rule.then === 'reattempt' && att >= MIN_ATTEMPTS ? 'return' : rule.then;
  const due = firstSeen + rule.wait * 3600;
  if (t < due) return { act: 'wait', why: 'waiting for the customer', category, due, then: noReturn(then) };
  return { act: noReturn(then), why: then === rule.then ? `no answer from the customer in ${rule.wait} h` : `refused again (attempt ${nd.attempts}) and no answer in ${rule.wait} h`, category };
}

/** Run the rules over Shiprocket's open NDRs. Returns a summary for the cron log. */
export async function autoNdr(env, { dry = false } = {}) {
  if (!env.DB) return { skipped: 'no db' };
  const cfg = ndrCfg(env);
  if (cfg.mode === 'off') return { skipped: 'off' };
  let list;
  try { list = await ndrList(env); } catch (e) { return { error: String(e.message || e) }; }
  if (!list.length) return dry ? { open: 0 } : { open: 0, unlisted: await pushUnlisted(env, cfg, new Set()), pilot: await sweep(env, cfg) };
  const awbs = list.map((x) => x.awb);
  const ships = Object.fromEntries((await env.DB.prepare(`SELECT s.awb, s.order_id, s.order_name, s.ndr_choice, s.ndr_choice_at, s.ndr_by, s.stage, s.ndr_date,
      s.ndr_asked_at, o.method, o.phone, o.first_name, o.advance_paise, o.converted_at, o.status AS order_status
      FROM shipments s JOIN orders o ON o.order_id = s.order_id WHERE s.awb IN (${awbs.map(() => '?').join(',')})`).bind(...awbs).all()).results.map((r) => [String(r.awb), r]));
  const out = { open: list.length, mine: 0, reattempt: 0, return: 0, manual: 0, waiting: 0, failed: 0, actions: [] };
  const { inNight, nightAt } = await import('./ndr-night.js');
  const night = inNight(env);
  const t = now();
  for (const nd of list) {
    const s = ships[nd.awb];
    if (!s || s.order_status === 'cancelled') continue;
    out.mine++;
    const k = nd.attempts ? 'a' + nd.attempts : 'd' + String(nd.date || '').slice(0, 10);
    let st = await env.DB.prepare('SELECT * FROM ndr_auto WHERE awb=? AND k=?').bind(nd.awb, k).first();
    if (!st) {
      /* the wait runs from when the courier raised it (Shiprocket's time, IST), not from when this cron first saw it */
      st = { first_seen: raisedAt(nd, t) };
      if (!dry) await env.DB.prepare('INSERT INTO ndr_auto (awb, k, order_id, order_name, attempt, category, reason, first_seen) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
        .bind(nd.awb, k, String(s.order_id), s.order_name, nd.attempts || null, classifyNdr(nd.reason), String(nd.reason || '').slice(0, 300), st.first_seen).run();
      if (!dry && nd.reason) await env.DB.prepare("UPDATE shipments SET ndr_reason=? WHERE awb=? AND COALESCE(ndr_reason,'')=''").bind(String(nd.reason).slice(0, 300), nd.awb).run().catch(() => {});
    }
    const paid = s.method !== 'cod' || Number(s.advance_paise) > 0 || !!s.converted_at;
    /* refused at the door and the rule says ask: make sure the "still want it?" question went out for this attempt
       (the tracking poll usually sends it first; this covers NDRs it did not see) */
    if (!dry && classifyNdr(nd.reason) === 'refused' && cfg.rules.refused.first === 'ask' && !st.action && Number(s.ndr_asked_at || 0) < Number(st.first_seen) - 3600 && !(Number(s.ndr_choice_at) >= Number(st.first_seen) - 3600)) {
      try { const { askRefused } = await import('./ndr-ask.js'); const a = await askRefused(env, { order_id: s.order_id, order_name: s.order_name, phone: s.phone, first_name: s.first_name }); if (a.ok) out.asked = (out.asked || 0) + 1; } catch (e) { console.error('ndr ask', e.message); }
    }
    /* a re-attempt we (or the customer / team) asked for that Shiprocket never applied: the parcel is still in its NDR
       list 3 h later. Until Oct 2026 every re-attempt sent without a date was rejected this way while it looked done. */
    const askedAt = st.action === 'reattempt' ? Number(st.action_at) : !st.action && s.ndr_choice === 'reattempt' && Number(s.ndr_choice_at) >= Number(st.first_seen) - 3600 ? Number(s.ndr_choice_at) : 0;
    if (askedAt && (dry || night) && askedAt < t - 3 * 3600 && Number(st.tries || 0) < NDR_MAX_TRIES && !ndrBackoff({ ...st, action: null }, t) && !FINAL_NDR_ERROR.test(st.error || '') && (Number(nd.attempts) || 1) < MIN_ATTEMPTS) {
      if (dry) { out.actions.push({ order: s.order_name, act: 'reattempt', why: 'earlier re-attempt was not applied by Shiprocket' }); continue; }
      const want = s.ndr_date && String(s.ndr_date) > new Date(Date.now() + 19800000).toISOString().slice(0, 10) ? String(s.ndr_date) : '';
      try {
        const r = await ndrAction(env, { awb: nd.awb, action: 're-attempt', deferred_date: want, comments: REATTEMPT_NOTE(nd.attempts) });
        await env.DB.prepare('UPDATE ndr_auto SET action=?, action_at=?, note=?, error=NULL, tries=COALESCE(tries,0)+1 WHERE awb=? AND k=?').bind('reattempt', t, 're-sent: earlier request was not applied', nd.awb, k).run();
        await env.DB.prepare('UPDATE shipments SET ndr_date=?, updated_at=? WHERE awb=?').bind(r.deferred_date || null, t, nd.awb).run();
        out.reattempt++; out.resent = (out.resent || 0) + 1; out.actions.push({ order: s.order_name, act: 'reattempt', why: 're-sent (earlier one not applied)', date: r.deferred_date });
      } catch (e) {
        out.failed++;
        const msg = String(e.message || e).slice(0, 300), f = ndrFailure(msg, st.tries);
        await env.DB.prepare('UPDATE ndr_auto SET error=?, err_at=?, tries=? WHERE awb=? AND k=?').bind(msg, t, f.final ? NDR_MAX_TRIES : f.tries, nd.awb, k).run().catch(() => {});
        if (f.log) await logMsg(env, { direction: 'out', phone: s.phone, trigger: 'ndr-auto', template: 'reattempt', status: 'failed', orderName: s.order_name, error: msg });
      }
      continue;
    }
    const p = planNdr(cfg, nd, st, s, paid, t);
    if (p.act === 'wait') { out.waiting++; continue; }
    if ((p.act === 'reattempt' || p.act === 'return') && ndrBackoff(st, t)) { out.waiting++; continue; }
    /* 15 Dec 2026 (owner): no instant automatic action; rule actions wait for the nightly window (lib/ndr-night.js) */
    if ((p.act === 'reattempt' || p.act === 'return') && !dry && !night) { out.waiting++; out.night = 'waiting for ' + nightAt(env); continue; }
    if (p.act === 'none') continue;
    if (p.act === 'manual') {
      if (!st.action && !dry) await env.DB.prepare("UPDATE ndr_auto SET action='manual', action_at=?, note=? WHERE awb=? AND k=?").bind(t, p.why, nd.awb, k).run();
      if (!st.action) out.manual++;
      continue;
    }
    out.actions.push({ order: s.order_name, act: p.act, why: p.why });
    if (dry) continue;
    /* a day the customer picked on WhatsApp (Reschedule for other date, lib/wa-oc.js) is kept */
    const picked = s.ndr_date && String(s.ndr_date).slice(0, 10) > new Date(Date.now() + 19800000).toISOString().slice(0, 10) ? String(s.ndr_date).slice(0, 10) : '';
    const date = p.act === 'reattempt' ? (picked || (p.category === 'future' ? nextWorkingDay(Date.now(), 1) : '')) : '';
    try {
      const r = await ndrAction(env, { awb: nd.awb, action: p.act === 'return' ? 'return' : 're-attempt', deferred_date: date,
        comments: p.act === 'return' ? `Auto: ${p.why}` : REATTEMPT_NOTE(nd.attempts) });
      await env.DB.prepare('UPDATE ndr_auto SET action=?, action_at=?, note=?, error=NULL WHERE awb=? AND k=?').bind(p.act, t, p.why, nd.awb, k).run();
      await env.DB.prepare('UPDATE shipments SET ndr_choice=?, ndr_choice_at=?, ndr_date=?, ndr_by=?, ndr_attempt=?, updated_at=? WHERE awb=?')
        .bind(p.act, t, r.deferred_date || date || null, 'auto', nd.attempts || null, t, nd.awb).run();
      out[p.act]++;
      /* a re-attempt is announced by the autopilot sweep below (WhatsApp template, daytime only); a return only in-chat */
      if (p.act === 'return') await tellCustomer(env, s, p.act, date).catch(() => {});
    } catch (e) {
      out.failed++;
      const msg = String(e.message || e).slice(0, 300), f = ndrFailure(msg, st.tries);
      if (f.stop) await env.DB.prepare("UPDATE ndr_auto SET error=?, err_at=?, tries=?, action='manual', action_at=?, note=? WHERE awb=? AND k=?")
        .bind(msg, t, f.tries, t, `Shiprocket refused the ${p.act}: ${msg}`.slice(0, 300), nd.awb, k).run().catch(() => {});
      else await env.DB.prepare('UPDATE ndr_auto SET error=?, err_at=?, tries=? WHERE awb=? AND k=?').bind(msg, t, f.tries, nd.awb, k).run().catch(() => {});
      if (f.stop) out.manual++;
      if (f.log) await logMsg(env, { direction: 'out', phone: s.phone, trigger: 'ndr-auto', template: p.act, status: 'failed', orderName: s.order_name, error: msg });
    }
  }
  if (!dry) { out.unlisted = await pushUnlisted(env, cfg, new Set(awbs)); out.pilot = await sweep(env, cfg); }
  return out;
}

/*
 * Failed deliveries that never reach Shiprocket's NDR list. Xpressbees marks "Customer Refused To Accept" (often on
 * the first try) and starts the return itself 3-10 hours later, so the NDR rules above never see it. As soon as the
 * tracking shows such a failure, ask for a re-attempt straight away, until MIN_ATTEMPTS tries, unless the customer
 * has asked for a return. A refusal confirmed with the customer's OTP (Delhivery "Code verified cancellation") is a
 * real refusal and is left alone. One request per failed attempt; a rejection is kept as the error on the NDR log.
 */
async function pushUnlisted(env, cfg, listed) {
  try {
    const t = now();
    /* one-off: the first run of this step (25 Oct 2026) also hit parcels whose re-attempt had just gone through */
    if (!pushUnlisted.cleaned) {
      pushUnlisted.cleaned = true;
      await env.DB.prepare("DELETE FROM ndr_auto WHERE k LIKE 'u%' AND first_seen < 1792886400 AND COALESCE(error,'') LIKE '%not in Action Required%'").run().catch(() => {});
      await env.DB.prepare("DELETE FROM messages WHERE trigger='ndr-auto' AND ts < 1792886400 AND COALESCE(error,'') LIKE 'Not in Shiprocket NDR list:%'").run().catch(() => {});
    }
    const rows = (await env.DB.prepare(`SELECT s.awb, s.order_id, s.order_name, s.sr_status, s.attempts, s.ndr_choice, s.ndr_choice_at, s.ndr_by, o.phone, o.status AS order_status
        FROM shipments s JOIN orders o ON o.order_id = s.order_id
        WHERE s.stage='ndr' AND s.awb IS NOT NULL AND s.awb<>'' AND COALESCE(s.status,'')<>'cancelled' AND COALESCE(s.provider,'')<>'shipprime' AND COALESCE(s.rto,false)=false AND s.tracked_at>?
        ORDER BY s.tracked_at DESC LIMIT 20`).bind(t - 3 * 3600).all()).results;
    const res = { pushed: 0, failed: 0, skipped: 0 };
    for (const s of rows) {
      if (listed.has(String(s.awb)) || s.order_status === 'cancelled') continue;
      const att = Number(s.attempts) || 1;
      /* only the courier's word "refused" (handled NDRs also leave Shiprocket's list, so they are skipped here) */
      if (!/refus/i.test(s.sr_status || '') || OTP_REFUSAL.test(s.sr_status || '') || att >= MIN_ATTEMPTS || s.ndr_choice === 'return' && s.ndr_by !== 'auto') { res.skipped++; continue; }
      if (s.ndr_choice === 'reattempt' && Number(s.ndr_choice_at) > t - 36 * 3600) { res.skipped++; continue; }
      const k = 'u' + att;
      if (await env.DB.prepare('SELECT 1 AS x FROM ndr_auto WHERE awb=? AND k=?').bind(s.awb, k).first()) continue;
      const reason = String(s.sr_status || '').split(' · ').pop().replace(/^pending\s*-\s*/i, '').slice(0, 200);
      await env.DB.prepare('INSERT INTO ndr_auto (awb, k, order_id, order_name, attempt, category, reason, first_seen) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
        .bind(s.awb, k, String(s.order_id), s.order_name, att, classifyNdr(reason), reason, t).run();
      try {
        const r = await ndrAction(env, { awb: s.awb, action: 're-attempt', comments: REATTEMPT_NOTE(att) });
        await env.DB.prepare('UPDATE ndr_auto SET action=?, action_at=?, note=? WHERE awb=? AND k=?').bind('reattempt', t, 'not in Shiprocket NDR list: re-attempt asked at once', s.awb, k).run();
        await env.DB.prepare('UPDATE shipments SET ndr_choice=?, ndr_choice_at=?, ndr_date=?, ndr_by=?, ndr_attempt=?, updated_at=? WHERE awb=?').bind('reattempt', t, r.deferred_date || null, 'auto', att, t, s.awb).run();
        res.pushed++;
      } catch (e) {
        res.failed++;
        await env.DB.prepare('UPDATE ndr_auto SET error=? WHERE awb=? AND k=?').bind(String(e.message || e).slice(0, 300), s.awb, k).run().catch(() => {});
      }
    }
    return res;
  } catch (e) { console.error('pushUnlisted', e); return { error: String(e.message || e) }; }
}

/* WhatsApp autopilot: nudges for customers who have not answered, "delivery booked again" / final-attempt messages */
async function sweep(env, cfg) {
  if (!cfg.pilot?.on) return { skipped: 'pilot off' };
  try { const { pilotSweep } = await import('./ndr-pilot.js'); return await pilotSweep(env, cfg); } catch (e) { console.error('pilotSweep', e); return { error: String(e.message || e) }; }
}

/* A short WhatsApp note after an automatic action, only inside the 24 h window (free text needs the customer to have written). */
async function tellCustomer(env, s, act, date) {
  const last = await env.DB.prepare("SELECT ts FROM messages WHERE phone=? AND direction='in' ORDER BY ts DESC LIMIT 1").bind(String(s.phone)).first();
  if (!last || Number(last.ts) < now() - 23 * 3600) return;
  const when = date ? `on ${new Date(date + 'T06:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}` : 'on the next working day';
  const text = act === 'return' ? `Order ${s.order_name} could not be delivered and is being returned to us. Reply here if you still want it.`
    : `Hi ${s.first_name || ''}, we've asked the courier to deliver order ${s.order_name} again ${when}. Please keep your phone reachable.`;
  const r = await sendText(env, '91' + s.phone, text);
  await logMsg(env, { direction: 'out', phone: s.phone, trigger: 'ndr-auto', template: act, status: r.ok ? 'accepted' : 'failed', wamid: r.id || '', orderName: s.order_name, error: r.ok ? '' : r.error, preview: text });
}
