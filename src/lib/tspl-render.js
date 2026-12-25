/**
 * Label PDF -> ready printer commands (TSPL), made on the server so the packing Mac only has to pass bytes to the
 * printer over Bluetooth.
 *
 * Each page is drawn at the printer's own resolution (8 dots per mm = 203 dpi), turned into pure black and white with
 * one threshold (no dithering: sharp text, barcodes that scan) and sent as one TSPL BITMAP with the label size, gap,
 * darkness, speed and direction from Settings.
 * The same packing as public/btprint.js (Bluetooth from the browser): bit 0 = print a dot.
 *
 * 25 Dec 2026: the drawing library used until then (@napi-rs/canvas, machine code) crashed on Render while drawing
 * labels #3625 and #3626 and took the whole server (checkout, WhatsApp) down with it, six times. Two versions of it were
 * installed (ours 1.0, PDF.js brings its own 0.1) and a label with a picture passed drawings from one to the other. Now:
 *   - PDFium as WebAssembly draws the page: it runs in a sandbox and cannot corrupt the server's memory;
 *   - it runs in a process of its own (lib/tspl-child.js), one label at a time, with a time limit: whatever goes wrong
 *     there, the server only sees "this label could not be drawn" and the Mac gets the label as a PDF instead.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const concat = (list) => { const out = new Uint8Array(list.reduce((n, x) => n + x.length, 0)); let o = 0; for (const x of list) { out.set(x, o); o += x.length; } return out; };
const DEFAULTS = { w: 101.6, h: 152.4, gap: 2.5, density: 12, speed: 3, direction: 1, threshold: 160, invert: false };

function tsplFromDark(dark, W, H, t) {
  const wb = Math.ceil(W / 8), bits = new Uint8Array(wb * H).fill(0xff);
  let black = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (dark(x, y) !== !!t.invert) { bits[y * wb + (x >> 3)] &= ~(0x80 >> (x & 7)); black++; }
  const head = `SIZE ${t.w} mm,${t.h} mm\r\nGAP ${t.gap} mm,0 mm\r\nSPEED ${t.speed}\r\nDENSITY ${t.density}\r\nDIRECTION ${t.direction ? 1 : 0},0\r\n`
    + `REFERENCE 0,0\r\nOFFSET 0 mm\r\nSET TEAR ON\r\nCLS\r\nBITMAP 0,0,${wb},${H},0,`;
  return { bytes: concat([ascii(head), bits, ascii('\r\nPRINT 1,1\r\n')]), black };
}

/** RGBA pixels -> TSPL label. Returns { bytes, black } (black = dots printed). */
export function tsplFromPixels(rgba, W, H, t) {
  const thr = Number(t.threshold) || 160;
  return tsplFromDark((x, y) => {
    const i = (y * W + x) * 4, a = rgba[i + 3], p = (k) => (rgba[i + k] * a + 255 * (255 - a)) / 255;
    return (p(0) * 299 + p(1) * 587 + p(2) * 114) / 1000 < thr;
  }, W, H, t);
}

let LIB = null;
/** PDF bytes -> one TSPL job for all pages (blank pages skipped), drawn right here. Called by the child process. */
export async function drawTspl(pdf, tune) {
  const t = { ...DEFAULTS, ...(tune || {}) };
  if (!LIB) { const { PDFiumLibrary } = await import('@hyzyla/pdfium'); LIB = await PDFiumLibrary.init(); }
  const doc = await LIB.loadDocument(new Uint8Array(pdf));
  const W = Math.round(t.w * 8), H = Math.round(t.h * 8), thr = Number(t.threshold) || 160, jobs = [], boxes = [];
  let pages = 0, black = 0;
  try {
    for (const page of doc.pages()) {
      const { originalWidth: pw, originalHeight: ph } = page.getOriginalSize();
      const turn = (pw > ph) !== (W > H), vw = turn ? ph : pw, vh = turn ? pw : ph;
      const k = Math.min(W / vw, H / vh), iw = Math.max(1, Math.round(pw * k)), ih = Math.max(1, Math.round(ph * k));
      const { data } = await page.render({ width: iw, height: ih, colorSpace: 'Gray', render: 'bitmap', renderFormFields: false });
      const ow = turn ? ih : iw, oh = turn ? iw : ih;
      /* Nov 2026: the whole label can be moved down (Settings tune.shift, mm): thermal printers lose the first mm or two */
      const ox = Math.round((W - ow) / 2), oy = Math.round((H - oh) / 2) + Math.round((t.shift ?? 0) * 8);
      /* turned pages: a quarter turn clockwise, like PDF.js did */
      const dark = (x, y) => { const u = x - ox, v = y - oy; if (u < 0 || v < 0 || u >= ow || v >= oh) return false; return (turn ? data[(ih - 1 - u) * iw + v] : data[v * iw + u]) < thr; };
      const job = tsplFromDark(dark, W, H, t);
      if (t.bbox) {
        let y0 = -1, y1 = -1;
        for (let y = 0; y < H && y0 < 0; y++) for (let x = 0; x < W; x += 2) if (dark(x, y)) { y0 = y; break; }
        for (let y = H - 1; y >= 0 && y1 < 0; y--) for (let x = 0; x < W; x += 2) if (dark(x, y)) { y1 = y; break; }
        boxes.push({ top_mm: +(y0 / 8).toFixed(1), bottom_mm: +(y1 / 8).toFixed(1), page_h_mm: +(oh / 8).toFixed(1), y_off_mm: +(oy / 8).toFixed(1) });
      }
      if (job.black < 50) continue;
      jobs.push(job.bytes); pages++; black += job.black;
    }
  } finally { doc.destroy(); }
  if (!jobs.length) throw new Error('the label PDF has nothing to print');
  return { bytes: concat(jobs), pages, black, W, H, boxes };
}

/* ---------------- a process of its own ---------------- */

const CHILD = fileURLToPath(new URL('./tspl-child.js', import.meta.url));
let line = Promise.resolve();

/** Same result as drawTspl, made in a separate process, one at a time. Rejects (never crashes) when it cannot be drawn. */
export function pdfToTspl(pdf, tune, { timeout = 25000, child = CHILD } = {}) {
  const run = () => new Promise((ok, no) => {
    /* no keys or passwords go along: it only needs the PDF */
    const p = spawn(process.execPath, ['--max-old-space-size=160', child], { stdio: ['pipe', 'pipe', 'pipe'], env: { NODE_ENV: 'label' } });
    const out = []; let err = '', over = false;
    const end = (fn, v) => { if (over) return; over = true; clearTimeout(timer); fn(v); };
    const timer = setTimeout(() => { p.kill('SIGKILL'); end(no, new Error('drawing the label took too long')); }, timeout);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
    p.stdin.on('error', () => { /* it ended early: 'close' tells why */ });
    p.on('error', (e) => end(no, e));
    p.on('close', (code, sig) => {
      const b = Buffer.concat(out);
      if (code !== 0 || b.length < 4) return end(no, new Error(err.trim().split('\n').pop().slice(0, 200) || `label drawing stopped (${sig || code})`));
      const n = b.readUInt32LE(0), meta = JSON.parse(b.subarray(4, 4 + n).toString());
      end(ok, { ...meta, bytes: new Uint8Array(b.subarray(4 + n)) });
    });
    const head = Buffer.from(JSON.stringify(tune || {})), len = Buffer.alloc(4); len.writeUInt32LE(head.length);
    p.stdin.end(Buffer.concat([len, head, Buffer.from(pdf)]));
  });
  const r = line.then(run, run);
  line = r.catch(() => {});
  return r;
}
