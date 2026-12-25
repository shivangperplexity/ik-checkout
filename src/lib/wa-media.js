// src/lib/wa-media.js — photos and voice notes customers send to our own WhatsApp number.
//
// Until 25 Dec 2026 they were dropped without a trace (only text and buttons were read), so the assistant kept asking
// for a photo the customer had already sent. Now: the chat shows a link to the file, a photo is described by a model
// that can see, a voice note is written down, and the assistant answers with that in hand.

import { hmacSha256hex, safeEqual } from './util.js';

const GRAPH = 'https://graph.facebook.com/v21.0';
const VISION = 'qwen/qwen3.8-27b', WHISPER = 'whisper-large-v3-turbo';
const MAX = 8 * 1024 * 1024;
const secret = (env) => env.WA_LINK_SECRET || env.ADMIN_TOKEN || env.CRON_SECRET || '';
const sign = async (env, id) => (secret(env) ? (await hmacSha256hex(secret(env), 'media:' + id)).slice(0, 24) : '');

/** The file in one webhook message: { kind, id, caption } or null. Stickers and reactions say nothing: ignored. */
export function mediaOf(m) {
  const kind = { image: 'photo', audio: 'voice note', voice: 'voice note', video: 'video', document: 'document' }[m?.type];
  const x = m?.[m?.type];
  if (kind && x?.id && /^\d{5,30}$/.test(String(x.id))) return { kind, id: String(x.id), caption: String(x.caption || x.filename || '').slice(0, 300) };
  if (m?.type === 'location' && m.location) return { kind: 'location', id: '', caption: [m.location.name, m.location.address, Number.isFinite(Number(m.location.latitude)) ? `https://maps.google.com/?q=${Number(m.location.latitude)},${Number(m.location.longitude)}` : ''].filter(Boolean).join(', ').slice(0, 300) };
  return null;
}

/** What the chat log keeps: "[photo] https://app…/api/wa/media?… \nShows: …\ncaption" */
export function mediaPreview(md, link, seen = '') {
  return `[${md.kind}]${link ? ' ' + link : ''}${seen ? `\n${md.kind === 'voice note' ? 'Says' : 'Shows'}: ${seen}` : ''}${md.caption ? '\n' + md.caption : ''}`;
}
/** The same line as the assistant reads it: no link. */
export function mediaForModel(preview) {
  return String(preview || '').replace(/^\[(photo|voice note|video|document|location)\](?: https:\/\/\S+\/api\/wa\/media\S*)?(?:\n(Shows|Says): ([^\n]*))?/i, (_, k, h, d) => (h === 'Says' ? `(voice note) ${d}` : d ? `(the customer sent a ${k}. It shows: ${d})` : k === 'location' ? '(the customer sent a location)' : `(the customer sent a ${k}; you cannot see what is in it)`)).trim();
}
export const mediaWaiting = (preview) => /^\[(photo|voice note)\] https/.test(String(preview || '')) && !/\n(Shows|Says): /.test(String(preview || ''));

export async function mediaLink(env, id) {
  const s = await sign(env, id), base = String(env.WORKER_URL || '').replace(/\/$/, '');
  return s && base ? `${base}/api/wa/media?i=${id}&s=${s}` : '';
}

/** Download from Meta: { buf, mime } or throws. */
export async function fetchMedia(env, id) {
  const auth = { Authorization: `Bearer ${env.WA_TOKEN}` };
  const j = await (await fetch(`${GRAPH}/${id}`, { headers: auth, signal: AbortSignal.timeout(8000) })).json();
  if (!j.url) throw new Error(j.error?.message || 'file not available');
  if (Number(j.file_size) > MAX) throw new Error('file too large');
  const r = await fetch(j.url, { headers: { ...auth, 'User-Agent': 'ink-kulture/1.0' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('download ' + r.status);
  return { buf: Buffer.from(await r.arrayBuffer()), mime: String(j.mime_type || 'application/octet-stream').split(';')[0] };
}

/** GET /api/wa/media?i=<media id>&s=<signature>: shows the file to whoever has the signed link (the team, in Chats). */
export async function serveMedia(env, url) {
  const id = String(url.searchParams.get('i') || ''), s = String(url.searchParams.get('s') || '');
  const want = /^\d{5,30}$/.test(id) ? await sign(env, id) : '';
  if (!want || !safeEqual(want, s)) return new Response('forbidden', { status: 403 });
  try {
    const { buf, mime } = await fetchMedia(env, id);
    const ok = /^(image\/(jpeg|png|webp)|audio\/[\w.+-]+|video\/(mp4|3gpp)|application\/pdf)$/.test(mime);
    return new Response(buf, { headers: { 'Content-Type': ok ? mime : 'application/octet-stream', 'Content-Disposition': ok ? 'inline' : 'attachment', 'X-Content-Type-Options': 'nosniff', ...(ok ? {} : { 'Content-Security-Policy': "default-src 'none'; sandbox" }), 'Cache-Control': 'private, max-age=86400', 'X-Robots-Tag': 'noindex' } });
  } catch (e) { return new Response('This file is not available any more (WhatsApp keeps files for about 30 days).', { status: 404 }); }
}

const LOOK = `A customer of an Indian semi-permanent tattoo shop sent this photo on WhatsApp. In at most 45 words, say only what is visible and useful for customer support:
- a tattoo on skin: which design, and is it dark, pale / greenish, patchy, or partly missing
- a pack or tattoo sheet: which design(s), how many, any damage
- a picture of a design they may want: describe the subject and style
- a screenshot: what page it is and the important text (order number, amount, status, error)
Do not describe or identify any person. No advice.`;

/** What a photo shows / what a voice note says, in one line. '' when it cannot be read. Never throws. */
export async function readMedia(env, md) {
  try {
    if (!['photo', 'voice note'].includes(md.kind)) return '';
    const { aiCfg, PROVIDERS } = await import('./wa-ai.js');
    const c = aiCfg(env); if (!c.key || c.provider !== 'groq') return '';
    const { buf, mime } = await fetchMedia(env, md.id);
    const auth = { Authorization: 'Bearer ' + c.key }, base = PROVIDERS.groq.url;
    if (md.kind === 'voice note') {
      const f = new FormData();
      f.append('model', WHISPER); f.append('response_format', 'json');
      f.append('file', new Blob([buf], { type: mime }), 'voice.' + ({ 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'm4a', 'audio/amr': 'amr' }[mime] || 'ogg'));
      const r = await fetch(base.replace('/chat/completions', '/audio/transcriptions'), { method: 'POST', headers: auth, body: f, signal: AbortSignal.timeout(20000) });
      const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('voice ' + r.status + ' ' + (j.error?.message || ''));
      return String(j.text || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    }
    if (!/^image\/(jpeg|png|webp)$/.test(mime) || buf.length > 3.5 * 1024 * 1024) return '';
    const r = await fetch(base, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ model: VISION, max_tokens: 400, temperature: 0.2, reasoning_effort: 'none', messages: [{ role: 'user', content: [{ type: 'text', text: LOOK }, { type: 'image_url', image_url: { url: `data:${mime};base64,${buf.toString('base64')}` } }] }] }) });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('photo ' + r.status + ' ' + (j.error?.message || ''));
    return String(j.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/\s+/g, ' ').trim().slice(0, 500);
  } catch (e) { console.error('wa media', e.message); return ''; }
}
