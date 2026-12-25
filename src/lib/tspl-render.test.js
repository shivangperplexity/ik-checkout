import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { pdfToTspl } from './tspl-render.js';

/* a small black / white PNG without any picture library */
function png(n) {
  const crc = (b) => { let c, x = 0xffffffff; for (const v of b) { c = (x ^ v) & 255; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; x = c ^ (x >>> 8); } return (x ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const len = Buffer.alloc(4), body = Buffer.concat([Buffer.from(t), d]), c = Buffer.alloc(4); len.writeUInt32BE(d.length); c.writeUInt32BE(crc(body)); return Buffer.concat([len, body, c]); };
  const h = Buffer.alloc(13); h.writeUInt32BE(n, 0); h.writeUInt32BE(n, 4); h[8] = 8; h[9] = 2;
  const rows = []; for (let y = 0; y < n; y++) { const r = Buffer.alloc(1 + n * 3, 255); r[0] = 0; for (let x = 0; x < n; x++) if (((x >> 3) + (y >> 3)) % 2) r.fill(0, 1 + x * 3, 4 + x * 3); rows.push(r); }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', h), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
async function label() {
  const d = await PDFDocument.create(), f = await d.embedFont(StandardFonts.HelveticaBold), p = d.addPage([288, 432]);
  p.drawText('Delhivery 109141', { x: 18, y: 398, size: 14, font: f });
  p.drawRectangle({ x: 144, y: 200, width: 72, height: 72, color: rgb(0, 0, 0) });
  p.drawImage(await d.embedPng(png(160)), { x: 20, y: 20, width: 100, height: 100 });
  return d.save();
}

test('a courier label with a picture (QR / logo): the kind that crashed the server on 25 Dec 2026', async () => {
  const r = await pdfToTspl(await label(), { density: 14 });
  assert.equal(r.pages, 1); assert.equal(r.W, 813); assert.equal(r.H, 1219);
  const s = Buffer.from(r.bytes); assert.match(s.subarray(0, 200).toString('latin1'), /^SIZE 101\.6 mm,152\.4 mm\r\nGAP 2\.5 mm,0 mm\r\nSPEED 3\r\nDENSITY 14\r\n/);
  const at = s.indexOf('BITMAP 0,0,102,1219,0,') + 22, dot = (xPt, yPt) => { const x = Math.round(xPt * 813 / 288), y = Math.round((432 - yPt) * 1219 / 432); return !(s[at + y * 102 + (x >> 3)] & (0x80 >> (x & 7))); };
  assert.ok(dot(180, 236), 'the black square is black'); assert.ok(!dot(250, 236), 'beside it is white'); assert.ok(!dot(280, 5));
  assert.equal(s.subarray(at + 102 * 1219).toString('latin1'), '\r\nPRINT 1,1\r\n');
});
test('whatever happens while drawing, the server only gets an error', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lbl-')), f = (n, code) => { const p = path.join(dir, n + '.mjs'); writeFileSync(p, code); return p; };
  await assert.rejects(pdfToTspl(Buffer.from('x'), {}, { child: f('segv', "process.kill(process.pid, 'SIGSEGV'); setTimeout(() => {}, 5000);") }), /SIGSEGV/);
  await assert.rejects(pdfToTspl(Buffer.from('x'), {}, { child: f('slow', 'setTimeout(() => {}, 60000);'), timeout: 300 }), /too long/);
  await assert.rejects(pdfToTspl(Buffer.from('not a pdf'), {}), /./);
  assert.equal((await pdfToTspl(await label(), {})).pages, 1, 'the next label still works');
});
