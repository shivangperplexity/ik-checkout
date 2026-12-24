// Moves this app's keys from the old host (Vercel) to the new one (Render) without anyone copying them by hand.
//   old host: packKeys() writes them once, ENCRYPTED, into table env_move of its own database (from the cron run)
//   new host: takeKeys() reads that row, decrypts it, keeps it encrypted in its own database (host.env_vault, a schema of
//             its own because the final database copy empties `public`), and then blanks the row on the old side
// The encryption key comes from the database password, which only the two servers have: the row alone is useless.
// Nothing is printed or sent anywhere; logs show names and counts only.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/** Different on each host by design: never moved. */
export const HOST_ONLY = ['DATABASE_URL', 'POSTGRES_URL', 'OLD_DATABASE_URL', 'WORKER_URL', 'VERCEL_ENV', 'COPY_DB', 'CRON_ON', 'HOLD', 'DB_POOL'];
/* CRON_SECRET must move too: it signs creator logins and cancel links and locks the saved ShipPrime login. */
export const KEYS = ['CRON_SECRET', 'ADMIN_SECRET', 'ADMIN_TOKEN', 'AGENT_KEY', 'PRINT_AGENT_KEY', 'CHATGPT_AGENT_KEY', 'CHATGPT_ADS_REPORT_KEY',
  'META_CAPI_TOKEN', 'META_PIXEL_ID', 'META_ADS_TOKEN', 'META_AD_ACCOUNT', 'META_ADS_VERSION', 'META_TEST_EVENT_CODE',
  'SHOP_DOMAIN', 'STORE_URL', 'STORE_ORIGINS', 'SHOPIFY_ADMIN_TOKEN', 'SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET',
  'WA_TOKEN', 'WA_PHONE_ID', 'WA_WABA_ID', 'WA_APP_SECRET', 'WA_VERIFY_TOKEN', 'WA_LINK_SECRET', 'WA_LANG', 'WA_TEMPLATE', 'WA_HEADER_IMAGE', 'WA_ADMIN_PHONE', 'REPLY_ROUTE',
  'PAYU_KEY', 'PAYU_SALT', 'PAYU_ENV', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'UPI_PAYEE_NAME', 'COD_CONVERT_HOURS', 'COD_CONVERT_DISCOUNT', 'COD_AUTOCANCEL_HOURS', 'COD_AUTOCANCEL_SINCE',
  'G4W_API_KEY', 'G4W_SECURE_KEY', 'G4W_WEBHOOK_SECRET', 'G4W_ORG_ID', 'GK_WEBHOOK_KEY', 'GK_MID', 'GK_DASH_COOKIES', 'CW_SHOPIFY_API_KEY', 'CW_SHOPIFY_API_SECRET', 'CW_MASTER_KEY',
  'SHIPROCKET_EMAIL', 'SHIPROCKET_PASSWORD', 'SHIPROCKET_ORIGIN_PIN', 'SHIPPRIME_TOKEN', 'SHIPPRIME_SHOP_ID', 'SHIPPRIME_DASH_TOKEN', 'SHADOWFAX_TOKEN',
  'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'GEMINI_API_KEY', 'CEREBRAS_API_KEY', 'AI_WAIT_MS'];

const passOf = (url) => { const p = decodeURIComponent(new URL(url).password || ''); if (p.length < 8) throw new Error('no database password in the address'); return p; };
export function seal(obj, url) {
  const salt = randomBytes(16), iv = randomBytes(12), c = createCipheriv('aes-256-gcm', scryptSync(passOf(url), salt, 32), iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([salt, iv, c.getAuthTag(), body]).toString('base64');
}
export function open(text, url) {
  const b = Buffer.from(String(text), 'base64'), d = createDecipheriv('aes-256-gcm', scryptSync(passOf(url), b.subarray(0, 16), 32), b.subarray(16, 28));
  d.setAuthTag(b.subarray(28, 44));
  return JSON.parse(Buffer.concat([d.update(b.subarray(44)), d.final()]).toString('utf8'));
}

/** Old host: once. Called from the cron run only. */
export async function packKeys(env) {
  const url = env.DATABASE_URL || env.POSTGRES_URL;
  /* the old host is the one on the Neon database; the new one has OLD_DATABASE_URL and its own Postgres */
  if (!url || !/\.neon\.tech/.test(url) || env.OLD_DATABASE_URL || (env.VERCEL_ENV && env.VERCEL_ENV !== 'production')) return { skipped: 'not the old host' };
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS env_move (id INT PRIMARY KEY, v TEXT, at BIGINT)').run();
  if (await env.DB.prepare('SELECT id FROM env_move WHERE id=1').first()) return { skipped: 'done' };
  const obj = Object.fromEntries(KEYS.filter((k) => env[k]).map((k) => [k, String(env[k])]));
  await env.DB.prepare('INSERT INTO env_move (id, v, at) VALUES (1, ?, ?) ON CONFLICT (id) DO NOTHING').bind(seal(obj, url), Math.floor(Date.now() / 1000)).run();
  return { packed: Object.keys(obj).length };
}

/**
 * New host, before the app starts: fills process.env. `query(url, sql, params)` -> rows.
 * The new host's own database copy is tried first, so it keeps working after the old database is gone.
 */
export async function takeKeys(env, query) {
  const own = env.DATABASE_URL, old = env.OLD_DATABASE_URL;
  const apply = (o) => { const names = KEYS.filter((k) => o[k]); for (const k of names) env[k] = o[k]; return names.length; };
  const kept = await query(own, 'SELECT v FROM host.env_vault WHERE id=1').catch(() => []);
  if (kept[0]?.v) return { from: 'own database', keys: apply(open(kept[0].v, own)) };
  if (!old) return { from: 'none', keys: 0 };
  const row = (await query(old, 'SELECT v FROM env_move WHERE id=1').catch(() => []))[0];
  if (!row?.v) return { from: 'none', keys: 0, note: 'the old host has not packed them yet' };
  const obj = open(row.v, old);
  await query(own, 'CREATE SCHEMA IF NOT EXISTS host');
  await query(own, 'CREATE TABLE IF NOT EXISTS host.env_vault (id INT PRIMARY KEY, v TEXT, at BIGINT)');
  await query(own, 'INSERT INTO host.env_vault AS t (id, v, at) VALUES (1, $1, $2) ON CONFLICT (id) DO UPDATE SET v=EXCLUDED.v, at=EXCLUDED.at', [seal(obj, own), Math.floor(Date.now() / 1000)]);
  /* safe here now, so the old side need not hold it. The empty row stays: it tells packKeys not to write again. */
  await query(old, "UPDATE env_move SET v='' WHERE id=1").catch((e) => console.error('keys: old row not blanked', e.message));
  return { from: 'old host', keys: apply(obj) };
}
