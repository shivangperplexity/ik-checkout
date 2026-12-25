// src/lib/wa-designs.js — finds real designs for "Eagle for neck", "Ganpati", "price kya hai": the shop's own public
// product list, kept for 3 hours, matched by words in the name and the tags.

const SHOP = 'https://www.inkkulture.in';
export const SHOP_ALL = SHOP + '/collections/all-tattoos';
const TTL = 3 * 3600e3;
let cache = { at: 0, rows: [] };

const SAME = {
  lion: 'sher singh simba', tiger: 'baagh bagh', ganesh: 'ganpati ganesha ganapati bappa', shiv: 'shiva mahadev bholenath bhole mahakal shankar', trishul: 'trident', butterfly: 'titli', snake: 'saanp naag serpent',
  flower: 'phool floral flowers', rose: 'gulab roses', moon: 'chand crescent', sun: 'suraj surya', star: 'sitara stars', heart: 'dil', wings: 'wing pankh', mom: 'maa mummy mother aai', dad: 'papa father baba', eagle: 'baaz cheel falcon hawk',
  scorpion: 'bichhu bicchu', fish: 'machli koi', horse: 'ghoda', wolf: 'bhediya', krishna: 'kanha kanhaiya', hanuman: 'bajrangbali', neck: 'gala gale', back: 'peeth', wrist: 'kalai', sleeve: 'full-hand', couple: 'couples', spider: 'makdi', cat: 'billi', bird: 'chidiya', peacock: 'mor feather', skull: 'khopdi', angel: 'angels', dragon: 'dragons',
};
const CANON = {}; for (const [k, v] of Object.entries(SAME)) { CANON[k] = k; for (const x of v.split(' ')) CANON[x] = k; }
const STOP = new Set('tattoo tattoos design designs price rate cost for and the with want need show please available hai kya kitna kitne chahiye chaiye mujhe have you your any small large big size semi permanent temporary dikhao wala wali send photo image new more one two this that order hand buy get free from love sir bro line art full'.split(' '));
const PLACE = new Set(['neck', 'back', 'wrist', 'chest', 'arm', 'sleeve', 'finger', 'shoulder']);
const norm = (w) => CANON[w] || CANON[w.replace(/s$/, '')] || w.replace(/s$/, '');
const toks = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\u0900-\u097F\s-]/g, ' ').split(/[\s-]+/).filter((w) => w.length > 1);

/** Shop's product list (title, link, price, size, search words). Never throws; an old list is better than none. */
export async function catalogue(ms = Date.now()) {
  if (cache.rows.length && ms - cache.at < TTL) return cache.rows;
  try {
    const rows = [];
    for (let page = 1; page <= 4; page++) {
      const r = await fetch(`${SHOP}/products.json?limit=250&page=${page}`, { headers: { 'User-Agent': 'InkKulture-Assistant' }, signal: AbortSignal.timeout(6000) });
      const ps = r.ok ? (await r.json()).products || [] : [];
      rows.push(...ps.map(rowOf).filter((x) => x.price >= 100));
      if (ps.length < 250) break;
    }
    if (rows.length) cache = { at: ms, rows };
  } catch (e) { console.error('catalogue', e.message); }
  return cache.rows;
}
export function rowOf(p) {
  const v = (p.variants || []).find((x) => x.available !== false) || (p.variants || [])[0] || {};
  const tags = Array.isArray(p.tags) ? p.tags : String(p.tags || '').split(',');
  const size = tags.map((t) => t.trim()).find((t) => /^\d+(\.\d+)?x\d+(\.\d+)?cm$/i.test(t)) || '';
  return { title: String(p.title || '').replace(/\s+/g, ' ').trim(), url: `${SHOP}/products/${p.handle}`, price: Math.round(Number(v.price) || 0), size: size.replace('x', ' x ').replace('cm', ' cm'), available: (p.variants || []).some((x) => x.available !== false),
    inTitle: new Set(toks(p.title).map(norm)), inTags: new Set(tags.flatMap(toks).map(norm)), best: tags.includes('bestseller') };
}

/** Is this message about choosing a design (and not about an order)? */
export const wantsDesign = (text) => !/\b(order|deliver\w*|parcel|courier|cancel|cancle|refund|track\w*|call|address|replace\w*|missing|received|mila|aaya|aya|apply|applied|lagaya|working)\b|#\d/i.test(String(text || ''));

/** Up to n designs for the words in the message, best first. */
export function matchDesigns(text, rows, n = 4) {
  if (!wantsDesign(text)) return [];
  const want = [...new Set(toks(text).filter((w) => !STOP.has(w)).map(norm).filter((w) => !STOP.has(w) && w.length > 1))].slice(0, 12);
  if (!want.length) return [];
  const subject = want.filter((w) => !PLACE.has(w));
  const about = (r) => subject.some((w) => r.inTitle.has(w) || r.inTags.has(w));
  if (subject.length && !rows.some((r) => r.available && about(r))) return [];   // "Buddha for the neck": no Buddha, so no neck designs passed off as one
  return rows.filter((r) => r.available).map((r) => {
    let s = 0; for (const w of want) s += r.inTitle.has(w) ? 3 : r.inTags.has(w) ? 2 : 0;
    if (subject.length && !about(r)) s = 0;
    return { r, s: s ? s + (r.best ? 0.5 : 0) : 0 };
  }).filter((x) => x.s >= 2).sort((a, b) => b.s - a.s).slice(0, n).map((x) => x.r);
}

/* nothing with that name: the nearest family we do sell (Ganpati -> spiritual, dog -> animals) */
const FAMILY = [
  ['spiritual', /\b(ganpati|ganesh\w*|ganapati|bappa|krishna|kanha|ram|sita|radha|durga|kali|lakshmi|laxmi|saraswati|vishnu|buddha|sai|balaji|khatu|shyam|jagannath|khanda|waheguru|jesus|cross|allah|god|bhagwan|devi|mata)\b/i],
  ['animal', /\b(lion|sher|tiger|wolf|dog|cat|bird|eagle|horse|elephant|hathi|panther|owl|bear|deer|scorpion|bichh?u|shark|fish|animal|janwar)\b/i],
  ['flower', /\b(flower|phool|rose|gulab|lotus|kamal|lily|sunflower|leaf|tree|floral)\b/i],
  ['couple', /\b(couple|girlfriend|boyfriend|husband|wife|anniversary|matching)\b/i],
  ['script', /\b(quote|quotes|word|words|name|naam|text|letter|initial|shayari)\b/i],
];
export function similarDesigns(text, rows, n = 3) {
  if (!wantsDesign(text)) return [];
  const f = FAMILY.find(([, re]) => re.test(String(text || '')));
  if (!f) return [];
  const fam = rows.filter((r) => r.available && r.inTags.has(norm(f[0])));
  const gods = (r) => f[0] === 'spiritual' && ['shiv', 'om', 'trishul', 'hanuman', 'krishna', 'ram', 'durga', 'swastik'].some((w) => r.inTitle.has(w));
  return fam.sort((a, b) => gods(b) - gods(a) || b.best - a.best).slice(0, n);
}

/** "227 designs, most cost Rs 444 (from Rs 444 to Rs 999)" */
export function priceLine(rows) {
  if (!rows.length) return '';
  const c = {}; for (const r of rows) c[r.price] = (c[r.price] || 0) + 1;
  const usual = Object.entries(c).sort((a, b) => b[1] - a[1])[0][0], p = rows.map((r) => r.price);
  return `${rows.length} designs; most cost Rs ${usual}, all between Rs ${Math.min(...p)} and Rs ${Math.max(...p)}; with Buy 1 Get 1 that is for two tattoos. Exact price and size are on each design's page.`;
}
