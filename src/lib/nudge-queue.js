/**
 * Spaced abandoned-cart nudges (Dec 2026, owner): "Fetch + nudge all new" no longer sends everything at once.
 * The phones are queued and sent one by one, 10 min apart with up to 25 s of randomness either way.
 * /api/cron-q runs every minute and sends at most one: it waits (up to ~50 s) for the exact due time.
 * No sends between 10 pm and 9 am IST: the queue waits, and the 10 min gap still holds after the pause.
 */
const now = () => Math.floor(Date.now() / 1000);
/* 10 Dec 2026 (owner, WhatsApp-only day): 5 min apart (was 10), still far from a burst */
export const GAP = 300, JITTER = 25;
const jit = (j = JITTER) => Math.round((Math.random() * 2 - 1) * j);
/* Two lanes in one table: 'promo' (lib/promo-blast.js) runs on its own ~5 min clock so the offer blast never holds
   up abandoned-cart nudges, and vice versa. Promo gap is 5 min +/- 1 min. */
const PROMO_JITTER = 60;
const laneSql = (lane) => (lane === 'promo' ? "kind='promo'" : "COALESCE(kind,'')<>'promo'");
const laneOf = (kind) => (kind === 'promo' ? 'promo' : 'nudge');
const jl = (lane) => jit(lane === 'promo' ? PROMO_JITTER : JITTER);
const quiet = (t = Date.now()) => { const h = new Date(t + 19800000).getUTCHours(); return h < 9 || h >= 22; };

async function ensure(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS nudge_q (id SERIAL PRIMARY KEY, phone TEXT, kind TEXT, due_at BIGINT, status TEXT DEFAULT 'pending', sent_at BIGINT, note TEXT, created_at BIGINT)").run().catch(() => {});
}

/** Queue phones behind whatever is already waiting. Returns { queued, already, first_at, last_at }. */
export async function enqueue(env, phones, kind = 'gk_abandoned') {
  await ensure(env);
  const lane = laneOf(kind);
  const last = await env.DB.prepare(`SELECT MAX(due_at) AS d FROM nudge_q WHERE status='pending' AND ${laneSql(lane)}`).first().catch(() => null);
  let due = Number(last?.d) ? Math.max(Number(last.d) + GAP + jl(lane), now()) : now();
  const out = { queued: 0, already: 0, first_at: null, last_at: null };
  for (const p of phones) {
    const have = await env.DB.prepare(`SELECT 1 FROM nudge_q WHERE phone=? AND status='pending' AND ${laneSql(lane)} LIMIT 1`).bind(p).first().catch(() => null);
    if (have) { out.already++; continue; }
    await env.DB.prepare('INSERT INTO nudge_q (phone, kind, due_at, status, created_at) VALUES (?,?,?,?,?)').bind(p, kind, due, 'pending', now()).run();
    out.queued++; out.first_at ??= due; out.last_at = due;
    due += GAP + jl(lane);
  }
  return out;
}

export async function queueState(env, lane = 'nudge') {
  await ensure(env);
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n, MIN(due_at) AS next, MAX(due_at) AS last FROM nudge_q WHERE status='pending' AND ${laneSql(lane)}`).first().catch(() => null);
  return { pending: Number(r?.n) || 0, next_at: Number(r?.next) || null, last_at: Number(r?.last) || null };
}

export async function clearQueue(env, lane = '') {
  await ensure(env);
  await env.DB.prepare(`UPDATE nudge_q SET status='stopped', note='stopped by admin' WHERE status='pending'${lane ? ' AND ' + laneSql(lane) : ''}`).run();
  return { ok: true };
}

/** Still worth a nudge: no order since, and no abandoned-cart message sent meanwhile. */
async function stillDue(env, phone, kind = 'gk_abandoned') {
  /* the watcher's retry / high-intent re-nudge (lib/abandon-watch.js): re-checked with the same rule just before sending */
  if (kind === 'promo') { const { promoDue } = await import('./promo-blast.js'); return promoDue(env, phone); }
  if (kind === 'gk_retry' || kind === 'gk_renudge') {
    const { dueKind } = await import('./abandon-watch.js');
    const d = await dueKind(env, phone);
    return d.kind === kind ? '' : (d.why || 'not due');
  }
  const ordered = await env.DB.prepare('SELECT 1 FROM orders WHERE phone=? AND created_at>? LIMIT 1').bind(phone, now() - 9 * 86400).first().catch(() => null);
  if (ordered) return 'ordered';
  const was = await env.DB.prepare("SELECT 1 FROM messages WHERE phone=? AND trigger IN ('abandoned_cart','abandoned_blast') AND direction='out' AND COALESCE(status,'') NOT IN ('failed','skipped') LIMIT 1").bind(phone).first().catch(() => null);
  return was ? 'already nudged' : '';
}

/** One send at most. send(env, phone) does the actual nudge. */
export async function processQueue(env, send, lane = 'nudge') {
  await ensure(env);
  const L = laneSql(lane);
  for (let guard = 0; guard < 20; guard++) {
    const it = await env.DB.prepare(`SELECT id, phone, kind, due_at FROM nudge_q WHERE status='pending' AND ${L} ORDER BY due_at, id LIMIT 1`).first().catch(() => null);
    if (!it) return { idle: true };
    const wait = Number(it.due_at) - now();
    if (wait > 50) return { next_in: wait };
    if (quiet()) return { quiet: true };
    const { claim } = await import('./once.js');
    if (!(await claim(env, `nq:${it.id}`, 120))) return { busy: true };
    const why = await stillDue(env, it.phone, it.kind || 'gk_abandoned');
    if (why) { await env.DB.prepare("UPDATE nudge_q SET status='skipped', note=? WHERE id=?").bind(why, it.id).run(); continue; }   /* skips cost no gap */
    if (wait > 0) await new Promise((ok) => setTimeout(ok, wait * 1000));
    let status = 'sent', note = '';
    try { await send(env, it.phone, it.kind || 'gk_abandoned'); } catch (e) {
      /* nothing approved to send yet: keep the whole lane waiting instead of burning items */
      if (e?.wait) { await env.DB.prepare(`UPDATE nudge_q SET due_at=due_at+? WHERE status='pending' AND ${L}`).bind(Number(e.wait)).run(); return { waiting: String(e.message || e) }; }
      status = 'failed'; note = String(e.message || e).slice(0, 200);
    }
    await env.DB.prepare('UPDATE nudge_q SET status=?, note=?, sent_at=? WHERE id=?').bind(status, note, now(), it.id).run();
    /* the gap holds even after a quiet-hours pause or a slow run: push the next one to >= 10 min from now */
    const nx = await env.DB.prepare(`SELECT id, due_at FROM nudge_q WHERE status='pending' AND ${L} ORDER BY due_at, id LIMIT 1`).first().catch(() => null);
    const min = now() + GAP + jl(lane);
    if (nx && Number(nx.due_at) < min) {
      const shift = min - Number(nx.due_at);
      await env.DB.prepare(`UPDATE nudge_q SET due_at=due_at+? WHERE status='pending' AND ${L}`).bind(shift).run();
    }
    return { sent: it.phone, status, note };
  }
  return { idle: true };
}
