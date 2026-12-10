/**
 * Promo blast (10 Dec 2026, owner): one WhatsApp offer (what the tattoos are + Buy 1 Get 1 + online-payment discount,
 * "Shop designs" button to the collection page) to every number that never ordered, even if it got abandoned-cart
 * messages before. Sent through the spaced queue (lib/nudge-queue.js, lane 'promo'): one every ~5 min with jitter,
 * 9 am - 10 pm, abandoned-cart nudges go first. Items wait (not lost) until at least one ik_promo_v*_p is approved.
 */
const now = () => Math.floor(Date.now() / 1000);
export const VARIANTS = ['ik_promo_v1_p', 'ik_promo_v2_p', 'ik_promo_v3_p', 'ik_promo_v4_p', 'ik_promo_v5_p'];
const IMG = 'https://cdn.shopify.com/s/files/1/0844/3976/1131/files/ika1.png?v=1787761736';

/** Every phone we know (GoKwik carts, store sessions, checkout leads) that never placed an order, newest activity first. */
export async function audience(env) {
  const D = (c) => `RIGHT(regexp_replace(${c},'\\D','','g'),10)`;
  const rows = (await env.DB.prepare(`WITH p AS (
      SELECT ${D('phone')} phone, fetched_at AS at FROM gk_dash WHERE phone IS NOT NULL
      UNION ALL SELECT ${D('phone')}, last_seen FROM sessions WHERE phone IS NOT NULL
      UNION ALL SELECT ${D('phone')}, updated_at FROM leads WHERE phone IS NOT NULL)
    SELECT phone FROM p WHERE phone ~ '^[6-9][0-9]{9}$'
      AND phone NOT IN (SELECT ${D('phone')} FROM orders WHERE phone IS NOT NULL)
      AND phone NOT IN (SELECT ${D('phone')} FROM wa_optout)
    GROUP BY phone ORDER BY MAX(at) DESC NULLS LAST`).all()).results || [];
  return rows.map((r) => r.phone);
}

/** Queue the whole audience in the promo lane in one statement (phones already waiting are skipped).
    Spacing ~5 min with +/- 1 min jitter; the queue also keeps >= ~5 min after each real send. */
export async function startPromo(env, { limit = 5000 } = {}) {
  const Q = await import('./nudge-queue.js');
  await Q.queueState(env, 'promo');   /* creates the table if needed */
  const phones = (await audience(env)).slice(0, limit);
  if (!phones.length) return { audience: 0, queued: 0 };
  const t = now();
  await env.DB.prepare(`INSERT INTO nudge_q (phone, kind, due_at, status, created_at)
      SELECT x.phone, 'promo', ? + (x.n - 1) * 300 + FLOOR(RANDOM() * 120 - 60)::bigint * (CASE WHEN x.n > 1 THEN 1 ELSE 0 END), 'pending', ?
      FROM unnest(?::text[]) WITH ORDINALITY AS x(phone, n)
      WHERE NOT EXISTS (SELECT 1 FROM nudge_q q WHERE q.phone = x.phone AND q.kind = 'promo' AND q.status = 'pending')`).bind(t, t, phones).run();
  return { audience: phones.length, ...(await Q.queueState(env, 'promo')) };
}

async function approved(env) {
  const { metaTemplate } = await import('./whatsapp.js');
  const ok = [];
  for (const n of VARIANTS) { try { const t = await metaTemplate(env, n); if (t?.status === 'APPROVED') ok.push(n); } catch { /* skip */ } }
  return ok;
}

async function nameFor(env, phone) {
  const q = (sql) => env.DB.prepare(sql).bind(phone).first().catch(() => null);
  const r = (await q("SELECT name FROM leads WHERE RIGHT(phone,10)=? AND COALESCE(name,'')<>'' ORDER BY updated_at DESC LIMIT 1"))
    || (await q("SELECT name FROM sessions WHERE RIGHT(phone,10)=? AND COALESCE(name,'')<>'' ORDER BY last_seen DESC LIMIT 1"))
    || (await q("SELECT data::jsonb->>'name' AS name FROM gk_dash WHERE RIGHT(phone,10)=? ORDER BY fetched_at DESC LIMIT 1"));
  const n = String(r?.name || '').trim().split(/\s+/)[0].replace(/[^\p{L}]/gu, '');
  return n.length >= 2 ? n[0].toUpperCase() + n.slice(1).toLowerCase() : 'there';
}

/** One send. Throws { wait } while no template is approved yet, so the queue keeps the item. */
export async function sendPromo(env, phone) {
  const ok = await approved(env);
  if (!ok.length) throw Object.assign(new Error('promo templates not approved yet'), { wait: 600 });
  const template = ok[Number(phone.slice(-3)) % ok.length];
  const { fireTrigger } = await import('./whatsapp.js');
  const r = await fireTrigger(env, 'promo_blast', { to: phone, vars: { name: await nameFor(env, phone), image: env.WA_HEADER_IMAGE || IMG }, force: true, template });
  if (r.deferred) throw Object.assign(new Error('WhatsApp rate limit pause'), { wait: 900 });
  if (r.skipped) throw new Error('skipped: ' + r.skipped);
  if (!r.ok) throw new Error(String(r.error || 'not sent').slice(0, 180));
  return { ok: true, template: r.template };
}

/** Still worth sending: no order since, and no promo in the last 20 h. */
export async function promoDue(env, phone) {
  const o = await env.DB.prepare("SELECT 1 FROM orders WHERE RIGHT(phone,10)=? LIMIT 1").bind(phone).first().catch(() => null);
  if (o) return 'ordered';
  const m = await env.DB.prepare("SELECT 1 FROM messages WHERE phone=? AND trigger='promo_blast' AND direction='out' AND COALESCE(status,'') NOT IN ('failed','skipped') AND ts>? LIMIT 1").bind(phone, now() - 20 * 3600).first().catch(() => null);
  return m ? 'promo sent recently' : '';
}
