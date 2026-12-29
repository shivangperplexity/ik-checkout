/**
 * GET /api/agent/run?ts=<unix>&act=<admin action>&p=<base64url JSON args>&s=<hex HMAC-SHA256(AGENT_KEY, ts.a.p)>
 *
 * Lets the owner's Claude run the same admin actions as the dashboard (Meta Ads, shipping, NDR, reports) without
 * a browser session. Off unless AGENT_KEY (32+ chars) is set in Vercel. A request is valid for 5 minutes and only
 * once (the signature is claimed in msg_once), so a URL that ends up in a log cannot be replayed.
 * Remove AGENT_KEY in Vercel to switch it off.
 */
import { json, hmacSha256hex, safeEqual } from './util.js';

const unb64 = (s) => decodeURIComponent(escape(atob(String(s).replace(/-/g, '+').replace(/_/g, '/'))));

// Read-only reporting token. This separate key cannot run any admin mutation.
const REPORT_ACTIONS = new Set(['ads_probe', 'ads_overview', 'ads_tree', 'ads_creative_detail', 'meta_status']);

export async function handleAgent(req, env) {
  const key = String(env.AGENT_KEY || '');
  const reportKeys = [env.CHATGPT_AGENT_KEY, env.CHATGPT_ADS_REPORT_KEY].map(k => String(k || '')).filter(k => k.length >= 32);
  if (key.length < 32 && reportKeys.length === 0) return json({ ok: false, error: 'not found' }, 404);
  const q = new URL(req.url).searchParams;
  const ts = Number(q.get('ts')), a = String(q.get('act') || ''), p = String(q.get('p') || ''), s = String(q.get('s') || '');
  if (!ts || Math.abs(Date.now() / 1000 - ts) > 300) return json({ ok: false, error: 'expired' }, 401);
  if (!/^[a-z0-9_]{2,40}$/.test(a) || !/^[0-9a-f]{64}$/.test(s)) return json({ ok: false, error: 'bad request' }, 400);
  const signed = `${ts}.${a}.${p}`;
  let reportAllowed = false;
  if (REPORT_ACTIONS.has(a)) {
    for (const reportKey of reportKeys) {
      if (safeEqual(await hmacSha256hex(reportKey, signed), s)) { reportAllowed = true; break; }
    }
  }
  const adminAllowed = !reportAllowed && key.length >= 32 &&
    safeEqual(await hmacSha256hex(key, signed), s);
  if (!reportAllowed && !adminAllowed) return json({ ok: false, error: 'unauthorized' }, 401);
  const { claim } = await import('./once.js');
  if (!(await claim(env, 'agent:' + s, 900))) return json({ ok: false, error: 'already used' }, 409);
  let args = {};
  try { args = p ? JSON.parse(unb64(p)) : {}; } catch { return json({ ok: false, error: 'bad args' }, 400); }
  /* WhatsApp accounts: act=own_account_set {id, transport?: 'meta'|'interakt', waba?}. id = our own account to bill ("" = none);
     transport 'meta' = nothing goes through Interakt; waba = the account whose templates are used. Interakt's keys stay saved. */
  if (a === 'own_account_set') {
    if (!adminAllowed) return json({ ok: false, error: 'unauthorized' }, 401);
    const id = String(args.id || ''), num = /^\d{8,20}$/;
    if ((id && !num.test(id)) || (args.waba && !num.test(String(args.waba))) || (args.transport && !['meta', 'interakt'].includes(args.transport))) return json({ ok: false, error: 'bad values' }, 400);
    const put = { own_account: id, ...(args.transport ? { transport: args.transport } : {}), ...(args.waba ? { waba_id: String(args.waba) } : {}) };
    await env.DB.prepare("UPDATE settings SET v = (v::jsonb || ?::jsonb)::text WHERE k='wa'").bind(JSON.stringify(put)).run();
    const { refreshOwnReady } = await import('./interakt.js');
    try { return json({ ok: true, set: put, ...(await refreshOwnReady(env)) }); } catch (e) { return json({ ok: false, set: put, error: String(e.message || e).slice(0, 200) }, 200); }
  }
  /* a rejected template of ours can only be sent again under its name after it is deleted; approved ones are never touched */
  if (a === 'own_tpl_delete_rejected') {
    if (!adminAllowed) return json({ ok: false, error: 'unauthorized' }, 401);
    try { const { deleteRejected } = await import('./wa-migrate.js'); return json({ ok: true, ...(await deleteRejected(env, { waba: String(args.waba).replace(/\D/g, ''), names: (args.names || []).map(String) })) }); } catch (e) { return json({ ok: false, error: String(e.message || e).slice(0, 200) }, 200); }
  }
  if (a === 'own_tpl_copy') {
    if (!adminAllowed) return json({ ok: false, error: 'unauthorized' }, 401);
    try { const { copyNamed } = await import('./wa-migrate.js'); return json({ ok: true, ...(await copyNamed(env, { from: String(args.from).replace(/\D/g, ''), to: String(args.to).replace(/\D/g, ''), names: (args.names || []).map(String) })) }); } catch (e) { return json({ ok: false, error: String(e.message || e).slice(0, 200) }, 200); }
  }
  /* the final reminder now, for COD orders nobody confirmed yet and that had none: act=oc_remind_now {min_age (minutes, 30+), dry} */
  if (a === 'oc_remind_now') {
    if (!adminAllowed) return json({ ok: false, error: 'unauthorized' }, 401);
    const { withSettings } = await import('./settings.js'); const { ocReminders } = await import('./oc-reminder.js');
    try { return json({ ok: true, ...(await ocReminders(await withSettings(env), { after: Math.max(30, Number(args.min_age) || 60) * 60, dry: !!args.dry })) }); } catch (e) { return json({ ok: false, error: String(e.message || e).slice(0, 200) }, 200); }
  }
  /* the out-for-delivery message once more today, for parcels still out: act=ofd_again {dry} (lib/ofd-again.js) */
  if (a === 'ofd_again') {
    if (!adminAllowed) return json({ ok: false, error: 'unauthorized' }, 401);
    try { return json({ ok: true, ...(await (await import('./ofd-again.js')).ofdAgain(env, { dry: !!args.dry })) }); } catch (e) { return json({ ok: false, error: String(e.message || e).slice(0, 200) }, 200); }
  }
  if (a === 'hooks_status' || a === 'hooks_move') {
    if (!adminAllowed) return json({ ok: false, error: 'unauthorized' }, 401);
    const h = await import('./hook-move.js');
    try { return json({ ok: true, ...(a === 'hooks_move' ? await h.hooksMove(env) : await h.hooksStatus(env)) }); } catch (e) { return json({ ok: false, error: String(e.message || e).slice(0, 200) }, 200); }
  }
  const { runAction } = await import('./admin.js');
  try { return json({ ok: true, ...(await runAction(env, a, args)) }); } catch (e) { return json({ ok: false, error: String(e.message || e) }, 200); }
}
