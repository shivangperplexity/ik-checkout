// Moves Meta's webhook addresses (WhatsApp, Instagram) from the old host to WORKER_URL with the app's own keys.
// Owner's agent only (act=hooks_status / hooks_move). No key, token or query string is ever returned.
import { igCfg } from './ig-dm.js';
const GRAPH = 'https://graph.facebook.com/v21.0';
export const OLD = 'ik-checkout.vercel.app';
const bare = (u) => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return u ? '(unreadable)' : ''; } };
/** The same address on the new host, or null when it is not on the old one. */
export function moved(u, base) {
  try { const x = new URL(u); if (x.hostname !== OLD) return null; const b = new URL(base); x.hostname = b.hostname; x.protocol = b.protocol; x.port = b.port; return x.toString(); } catch { return null; }
}
async function g(url, opts) { const r = await fetch(url, opts); const j = await r.json().catch(() => ({})); if (!r.ok || j.error) throw new Error(j.error?.message || 'Meta HTTP ' + r.status); return j; }
const names = (s) => (s.fields || []).map((f) => f.name || f);
const auth = (a) => ({ Authorization: `Bearer ${a.id}|${a.secret}` });

async function apps(env) {
  const out = [], ig = await igCfg(env);
  if (env.WA_TOKEN && env.WA_APP_SECRET) {
    const d = (await g(`${GRAPH}/debug_token?input_token=${encodeURIComponent(env.WA_TOKEN)}`, { headers: { Authorization: `Bearer ${env.WA_TOKEN}` } })).data || {};
    if (d.app_id) out.push({ name: 'whatsapp app', id: String(d.app_id), secret: env.WA_APP_SECRET });
  }
  if (ig.app_id && ig.app_secret && !out.some((a) => a.id === String(ig.app_id))) out.push({ name: 'instagram app', id: String(ig.app_id), secret: ig.app_secret });
  return { out, tokens: { whatsapp_business_account: env.WA_VERIFY_TOKEN, instagram: ig.verify_token } };
}
export async function hooksStatus(env) {
  const { out } = await apps(env), hooks = [];
  for (const a of out) {
    try {
      const j = await g(`${GRAPH}/${a.id}/subscriptions`, { headers: auth(a) });
      for (const s of j.data || []) hooks.push({ app: a.name, object: s.object, url: bare(s.callback_url), active: !!s.active, fields: names(s) });
    } catch (e) { hooks.push({ app: a.name, error: String(e.message).slice(0, 160) }); }
  }
  return { base: bare(env.WORKER_URL), hooks };
}
export async function hooksMove(env) {
  const base = String(env.WORKER_URL || '');
  if (!/^https:\/\//.test(base) || base.includes(OLD)) throw new Error('WORKER_URL is not the new address');
  const { out, tokens } = await apps(env), done = [];
  for (const a of out) {
    let list = [];
    try { list = (await g(`${GRAPH}/${a.id}/subscriptions`, { headers: auth(a) })).data || []; } catch (e) { done.push({ app: a.name, error: String(e.message).slice(0, 160) }); continue; }
    for (const s of list) {
      const to = moved(s.callback_url, base), token = tokens[s.object];
      if (!to) { done.push({ object: s.object, skipped: 'not on the old address' }); continue; }
      if (!token) { done.push({ object: s.object, skipped: 'no verify token here for this one' }); continue; }
      try {
        /* same fields as before; Meta calls the new address first and keeps the old one if it does not answer right */
        await g(`${GRAPH}/${a.id}/subscriptions`, { method: 'POST', headers: { ...auth(a), 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ object: s.object, callback_url: to, verify_token: token, include_values: 'true', fields: names(s).join(',') }) });
        done.push({ object: s.object, moved: bare(to) });
      } catch (e) { done.push({ object: s.object, error: String(e.message).slice(0, 200) }); }
    }
  }
  return { done };
}
