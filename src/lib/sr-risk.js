/**
 * Shiprocket's own RTO score for every order (Dec 2026). The Shopify channel puts each store order into Shiprocket's
 * "New" list on its own, and Shiprocket scores it there: extra_info.rto_score (0-1), rto_risk (high/low), rto_reason,
 * address_score / address_category. Each cron run reads the newest Shiprocket orders, matches them to ours by the
 * Shopify order number (channel_order_id) and stores the score, shown on "To ship" and the packing screen.
 */
import { sr, srConnected } from './shiprocket.js';

const now = () => Math.floor(Date.now() / 1000);
const pick = (o, k) => o?.extra_info?.[k] ?? o?.[k] ?? '';

export function srRiskOf(o) {
  const score = parseFloat(pick(o, 'rto_score'));
  return {
    risk: String(pick(o, 'rto_risk') || '').toLowerCase().slice(0, 12),
    score: Number.isFinite(score) ? score : null,
    reason: String(pick(o, 'rto_reason') || '').slice(0, 120),
    addr: String(pick(o, 'address_category') || '').slice(0, 20),
    addr_score: parseFloat(pick(o, 'address_score')) || null,
  };
}

/** One run: the newest Shiprocket orders (2 pages), then orders/show for the ones still missing a score (max 25). */
export async function syncSrRisk(env, { pages = 2, maxShow = 25, days = 3 } = {}) {
  if (!env.DB || !srConnected(env)) return { skipped: 'not connected' };
  /* once an hour: also back-fill the last 45 days (10 pages), so the score can be checked against delivered / RTO */
  if (days === 3) {
    const { claim } = await import('./once.js');
    if (await claim(env, 'srrisk:backfill:' + Math.floor(now() / 3600), 3600)) { days = 45; pages = 10; }
  }
  const since = now() - days * 86400;
  const want = (await env.DB.prepare(`SELECT order_id, order_name FROM orders WHERE created_at>? AND sr_risk_at IS NULL
      AND order_name IS NOT NULL AND status NOT IN ('cancelled','pending_payment','failed','completing')`).bind(since).all()).results;
  if (!want.length) return { checked: 0 };
  const byName = new Map(want.map((r) => [String(r.order_name).replace(/^#/, ''), r]));
  const found = [];
  for (let p = 1; p <= pages && byName.size; p++) {
    const j = await sr(env, 'GET', `orders?per_page=100&page=${p}&sort=DESC&sort_by=id`);
    const list = j?.data || [];
    for (const o of list) {
      const r = byName.get(String(o.channel_order_id || '').replace(/^#/, ''));
      if (!r) continue;
      found.push({ row: r, o });
      byName.delete(String(o.channel_order_id).replace(/^#/, ''));
    }
    if (list.length < 100) break;
  }
  let saved = 0, shown = 0;
  for (const { row, o } of found) {
    let s = srRiskOf(o);
    if (!s.risk && s.score === null && shown < maxShow) { shown++; try { s = srRiskOf((await sr(env, 'GET', `orders/show/${o.id}`))?.data || {}); } catch { /* next run */ } }
    if (!s.risk && s.score === null) continue;   /* not scored yet: try again next run */
    await env.DB.prepare('UPDATE orders SET sr_risk=?, sr_score=?, sr_reason=?, sr_addr=?, sr_risk_at=? WHERE order_id=?')
      .bind(s.risk, s.score, s.reason, s.addr, now(), String(row.order_id)).run();
    saved++;
  }
  return { checked: want.length, matched: found.length, saved };
}
