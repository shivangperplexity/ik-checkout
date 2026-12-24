/**
 * Abandoned-checkout watcher (10 Dec 2026, owner): no button to press. Every 10 min (9 am - 9:30 pm IST) it pulls
 * GoKwik's abandoned carts and queues, into the spaced nudge queue (lib/nudge-queue.js, one send every few minutes,
 * so Interakt / Meta never see a burst):
 *  1. new: carts (30+ min old, not ordered since) whose phone never got an abandoned-cart message;
 *  2. retry: phones whose only attempts failed with Meta's 131049 "healthy ecosystem" cap, once, 24 h later;
 *  3. high intent: phones nudged exactly once (20 h - 5 days ago) who came back after it (a new GoKwik cart,
 *     a store visit after the message, or 3+ page views): one more nudge, in a different template.
 * Never more than 2 delivered abandoned-cart messages per phone.
 */
const now = () => Math.floor(Date.now() / 1000);
const istHour = () => { const d = new Date(Date.now() + 19800000); return d.getUTCHours() + d.getUTCMinutes() / 60; };
const TRIG = "('abandoned_cart','abandoned_blast')";

/** Abandoned-cart history of one phone: delivered count, last delivered ts + template, last failure code. */
export async function history(env, phone) {
  const rows = (await env.DB.prepare(`SELECT ts, template, status, COALESCE(error,'') error FROM messages WHERE phone=? AND trigger IN ${TRIG} AND direction='out' ORDER BY ts`).bind(phone).all()).results || [];
  const ok = rows.filter((r) => !['failed', 'skipped'].includes(String(r.status || '')));
  const fail = rows.filter((r) => String(r.status) === 'failed');
  const last = ok[ok.length - 1];
  return { sent: ok.length, last_at: last ? Number(last.ts) : 0, last_template: last?.template || '', failed: fail.length,
    last_fail_at: fail.length ? Number(fail[fail.length - 1].ts) : 0, eco: fail.some((r) => /131049/.test(r.error)) };
}

/** Came back after the nudge? */
async function cameBack(env, phone, after) {
  const s = await env.DB.prepare('SELECT MAX(last_seen) AS seen, MAX(COALESCE(views,0)) AS v FROM sessions WHERE phone=?').bind(phone).first().catch(() => null);
  if (Number(s?.seen) > after + 600) return 'visited again';
  if (Number(s?.v) >= 3) return '3+ page views';
  const g = await env.DB.prepare("SELECT 1 FROM gk_dash WHERE data::jsonb->>'phone'=? AND created_at>? LIMIT 1").bind(phone, new Date((after + 600) * 1000).toISOString()).first().catch(() => null);
  return g ? 'new cart after nudge' : '';
}

/** Which kind of nudge is due for this phone right now ('' = none). Also used by the queue just before sending. */
export async function dueKind(env, phone, t = now()) {
  const ordered = await env.DB.prepare('SELECT 1 FROM orders WHERE phone=? AND created_at>? LIMIT 1').bind(phone, t - 9 * 86400).first().catch(() => null);
  if (ordered) return { kind: '', why: 'ordered' };
  const h = await history(env, phone);
  if (h.sent === 0) {
    if (h.failed === 0) return { kind: 'gk_abandoned' };
    if (h.eco && h.failed < 2 && t - h.last_fail_at >= 24 * 3600) return { kind: 'gk_retry' };
    return { kind: '', why: 'failed before' };
  }
  if (h.sent === 1 && t - h.last_at >= 20 * 3600 && t - h.last_at <= 5 * 86400) {
    const why = await cameBack(env, phone, h.last_at);
    if (why) return { kind: 'gk_renudge', why, avoid: h.last_template };
  }
  return { kind: '', why: h.sent >= 2 ? 'nudged twice' : 'nudged' };
}

/** Our checkout's open leads of the last 3 days, in the shape listAbandoned gives. */
export async function ownAbandoned(env, t = now()) {
  const r = (await env.DB.prepare("SELECT phone, cart_json, updated_at FROM leads WHERE status='open' AND COALESCE(step,'')<>'gokwik' AND updated_at>? AND updated_at<? ORDER BY updated_at DESC LIMIT 200")
    .bind(t - 3 * 86400, t - 30 * 60).all().catch(() => ({ results: [] }))).results || [];
  return r.filter((x) => { try { return JSON.parse(x.cart_json || '[]').length > 0; } catch { return false; } })
    .map((x) => ({ phone: x.phone, created_at: new Date(Number(x.updated_at) * 1000).toISOString(), ordered: false }));
}

export async function watchAbandoned(env, { force = false } = {}) {
  if (!env.DB) return { skipped: 'no db' };
  const hr = istHour();
  if (!force && (hr < 9 || hr >= 21.5)) return { skipped: 'quiet hours' };
  const { claim } = await import('./once.js');
  if (!force && !(await claim(env, 'abwatch:' + Math.floor(now() / 600), 900))) return { skipped: 'ran' };
  const G = await import('./gokwik-dash.js');
  const sync = await G.syncAbandoned(env, { days: 1, max: 40 }).catch((e) => ({ error: String(e.message || e).slice(0, 120) }));
  const rows = await G.listAbandoned(env, { days: 3 }).catch(() => []);
  /* Build 095: our own checkout's unfinished orders (a full mobile number was typed) next to GoKwik's carts, under the
     same rules: 30 min to finish, spaced sends, quiet hours, one message and never more than two per number. */
  rows.push(...await ownAbandoned(env, now()));
  const Q = await import('./nudge-queue.js');
  const t = now(), seen = new Set(), add = { gk_abandoned: [], gk_retry: [], gk_renudge: [] };
  for (const r of rows) {
    const p = String(r.phone || '').replace(/\D/g, '').slice(-10);
    if (p.length !== 10 || r.ordered || seen.has(p)) continue;
    seen.add(p);
    if (t - Math.floor(Date.parse(r.created_at || 0) / 1000) < 30 * 60) continue;   /* give them 30 min to finish */
    const d = await dueKind(env, p, t);
    if (d.kind) add[d.kind].push(p);
  }
  /* high intent first, then fresh carts, then the retries */
  const out = { sync };
  for (const k of ['gk_renudge', 'gk_abandoned', 'gk_retry']) if (add[k].length) out[k] = await Q.enqueue(env, add[k], k);
  return out;
}
