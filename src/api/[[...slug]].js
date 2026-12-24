import { waitUntil } from '@vercel/functions';
import { handle } from '../lib/app.js';
import { makeDb } from '../lib/db.js';
import { handleG4w, handleAct, autoCancelStale } from '../lib/wa-g4w.js';
import { handlePay, handlePaid, handleRzpReturn, offerPrepaidConversion } from '../lib/wa-convert.js';

// Vercel only routes single-segment /api/<x> to this file, so vercel.json rewrites two-segment paths
// (/api/payu/return, /api/wa/webhook, /api/wa/g4w, /api/wa/act, /api/wa/addr, /api/wa/pay, /api/wa/paid, /api/admin/leads,
// /api/pincode/<pin>) to /api/x?a=<seg1>&b=<seg2>. Rebuild the original path here so lib/app.js can route on it.
export default {
  async fetch(request) {
    let req = request;
    const u = new URL(request.url);
    const a = u.searchParams.get('a');
    const b = u.searchParams.get('b');
    if (a && b && u.pathname === '/api/x') {
      u.searchParams.delete('a');
      u.searchParams.delete('b');
      u.pathname = `/api/${a}/${b}`;
      const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
      req = new Request(u.toString(), { method: request.method, headers: request.headers, body: hasBody ? await request.arrayBuffer() : undefined });
    }
    /* the review link in the WhatsApp button: /review/<token> (Vercel hands the function the original path) */
    {
      const m = /^\/review\/([A-Za-z0-9]{6,16})\/?$/.exec(new URL(req.url).pathname);
      if (m) { const u2 = new URL(req.url); u2.pathname = '/api/review/page'; u2.search = '?t=' + m[1]; req = new Request(u2.toString(), { method: 'GET', headers: req.headers }); }
    }
    /* a creator's link: /c/<CODE> counts the open and goes to the store (lib/creators.js click) */
    {
      const m = /^\/c\/([A-Za-z0-9]{1,16})\/?$/.exec(new URL(req.url).pathname);
      if (m) { const u2 = new URL(req.url); u2.pathname = '/api/creator/go'; u2.search = '?code=' + m[1]; req = new Request(u2.toString(), { method: 'GET', headers: req.headers }); }
    }
    const env = { ...process.env, DB: makeDb(process.env) };
    const ctx = { waitUntil };
    const path = new URL(req.url).pathname;
    /* CodWing, the multi-seller Shopify app (app.codwing.com): its own tables and auth, nothing shared with IK's admin */
    if (path.startsWith('/api/cw/')) {
      try { const { handleCw } = await import('../lib/cw/app.js'); return await handleCw(req, env); }
      catch (e) { console.error('cw route', path, e); return new Response('{"ok":false}', { status: 500, headers: { 'Content-Type': 'application/json' } }); }
    }
    try {
      /* WhatsApp via Go4WhatsUp: inbound replies, one-tap confirm, COD -> prepaid. */
      if (path === '/api/wa/g4w') return await handleG4w(req, env, ctx);
      if (path === '/api/wa/act') return await handleAct(req, env);
      if (path === '/api/wa/ndr') { const { handleNdr } = await import('../lib/wa-ndr.js'); return await handleNdr(req, env); }
      if (path === '/api/wa/addr') { const { handleAddr } = await import('../lib/wa-address.js'); return await handleAddr(req, env); }
      if (path === '/api/wa/pay') return await handlePay(req, env);
      if (path === '/api/wa/paid' && req.method === 'POST') return await handlePaid(req, env, ctx);
      if (path === '/api/wa/rzp-return') return await handleRzpReturn(req, env, ctx);
      /* reviews: the page the WhatsApp button opens, submit, photos, the public list for the website (lib/review-page.js) */
      if (path.startsWith('/api/review/')) { const { handleReview } = await import('../lib/review-page.js'); return await handleReview(req, env); }
      /* label printing agent on the packing Mac (lib/print-agent.js) */
      if (path.startsWith('/api/print/')) { const { handlePrint } = await import('../lib/print-agent.js'); const { withSettings } = await import('../lib/settings.js'); return await handlePrint(req, await withSettings(env)); }
    } catch (e) {
      console.error('wa route', path, e);
      return new Response('Something went wrong. Please try again.', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    /* Piggyback the WhatsApp sweeps on the existing cron run; app.js checks the same secret again and owns the
       rest of the job. The discount offer goes out before anything is cancelled. Both are off by default. */
    if (path === '/api/cron' && env.CRON_SECRET && req.headers.get('Authorization') === `Bearer ${env.CRON_SECRET}`) {
      /* moving to Render: hand the keys over once, encrypted (lib/env-move.js) */
      await (async () => { const { packKeys } = await import('../lib/env-move.js'); const r = await packKeys(env); if (r.packed) console.log('keys packed for the new host:', r.packed); })().catch((e) => console.error('packKeys', e.message));
      await offerPrepaidConversion(env).catch((e) => console.error('offerPrepaidConversion', e));
      await autoCancelStale(env).catch((e) => console.error('autoCancelStale', e));
      /* one hour after an unconfirmed COD order: "confirm or it is cancelled in 48 h" (lib/cod-warning.js) */
      await (async () => { const { withSettings } = await import('../lib/settings.js'); const { codWarnings } = await import('../lib/cod-warning.js'); const r = await codWarnings(await withSettings(env)); if (r.sent || r.failed) console.log('cod warnings', JSON.stringify(r)); })().catch((e) => console.error('codWarnings', e.message));
      /* 4 hours after the order check with no tap: one reminder (lib/oc-reminder.js) */
      await (async () => { const { withSettings } = await import('../lib/settings.js'); const { ocReminders } = await import('../lib/oc-reminder.js'); const r = await ocReminders(await withSettings(env)); if (r.sent || r.failed) console.log('oc reminders', JSON.stringify(r)); })().catch((e) => console.error('ocReminders', e.message));
      /* 4 hours after the final reminder with still no tap: cancel and tell the customer (lib/oc-reminder.js) */
      await (async () => { const { withSettings } = await import('../lib/settings.js'); const { ocAutoCancel } = await import('../lib/oc-reminder.js'); const r = await ocAutoCancel(await withSettings(env)); if (r.cancelled || r.failed) console.log('oc auto-cancel', JSON.stringify(r)); })().catch((e) => console.error('ocAutoCancel', e.message));
      /* abandoned-checkout watcher (lib/abandon-watch.js): queues new / retry / high-intent nudges every 10 min */
      await (async () => { const { withSettings } = await import('../lib/settings.js'); const { watchAbandoned } = await import('../lib/abandon-watch.js'); const r = await watchAbandoned(await withSettings(env)); if (!r.skipped) console.log('abandon watch', JSON.stringify(r)); })().catch((e) => console.error('watchAbandoned', e.message));
      /* Shiprocket's RTO score for new orders (lib/sr-risk.js), shown on To ship */
      await (async () => { const { withSettings } = await import('../lib/settings.js'); const { syncSrRisk } = await import('../lib/sr-risk.js'); const r = await syncSrRisk(await withSettings(env)); if (r.saved) console.log('sr risk', JSON.stringify(r)); })().catch((e) => console.error('syncSrRisk', e.message));
      /* WhatsApp shipment updates from Shiprocket tracking. */
      await (async () => { const { withSettings } = await import('../lib/settings.js'); const { shipUpdates } = await import('../lib/wa-ship.js'); return shipUpdates(await withSettings(env)); })().catch((e) => console.error('shipUpdates', e));
      /* "Address confirmed" tag on confirmed COD orders in Shopify (lib/order-tags.js) */
      await (async () => { const { tagConfirmedSweep } = await import('../lib/order-tags.js'); const r = await tagConfirmedSweep(env); if (r.tagged || r.failed) console.log('address tags', JSON.stringify(r)); })().catch((e) => console.error('address tags', e));
      /* reviews: find delivered orders (Shopify + tracking), ask 3 days after delivery (lib/reviews.js) */
      await (async () => { const { withSettings } = await import('../lib/settings.js'); const { reviewsTick } = await import('../lib/reviews.js'); const r = await reviewsTick(await withSettings(env)); if (r.track?.delivered || r.send?.sent || r.send?.failed || r.send?.held || r.scan?.error || r.track?.error || r.send?.error) console.log('reviews', JSON.stringify(r)); })().catch((e) => console.error('reviews', e));
      /* reviews into product metafields, so the theme prints them in the HTML (lib/review-seo.js, once a day) */
      await (async () => { const { reviewSeoSync } = await import('../lib/review-seo.js'); const r = await reviewSeoSync(env); if (!r.skipped) console.log('review seo', JSON.stringify(r)); })().catch((e) => console.error('review seo', e.message));
      /* real revenue: keep every Shopify order's outcome current (lib/revenue.js) */
      await (async () => { const { withSettings } = await import('../lib/settings.js'); const { revenueScan } = await import('../lib/revenue.js'); await revenueScan(await withSettings(env)); })().catch((e) => console.error('revenueScan', e.message));
      /* wishlist reminders due today, from 10 am IST (lib/wishlist.js) */
      await (async () => { const { withSettings } = await import('../lib/settings.js'); const { wishTick } = await import('../lib/wishlist.js'); const r = await wishTick(await withSettings(env)); if (r.sent || r.failed || r.skipped) console.log('wishlist reminders', JSON.stringify(r)); })().catch((e) => console.error('wishTick', e));
      /* automatic NDR rules: re-attempt / return / wait for the customer (lib/ndr-rules.js) */
      await (async () => { const { withSettings } = await import('../lib/settings.js'); const { autoNdr } = await import('../lib/ndr-rules.js'); const r = await autoNdr(await withSettings(env)); const pl = r.pilot || {}; if (r.actions?.length || r.failed || r.error || r.unlisted?.pushed || r.unlisted?.failed || pl.nudged || pl.told || pl.failed || pl.error || pl.pending || pl.templates) console.log('autoNdr', JSON.stringify(r)); })().catch((e) => console.error('autoNdr', e));
    }
    return handle(req, env, ctx);
  },
};
