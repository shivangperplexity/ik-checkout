import test from 'node:test';
import assert from 'node:assert/strict';
import * as PDFLib from 'pdf-lib';
import { altPhoneFrom, ALT_PHONE_KEY } from './shopify.js';
import { addAltPhone, designSpLabel, textLines } from './sp-label.js';

const attr = (v) => [{ key: 'Checkout', value: 'x' }, { key: ALT_PHONE_KEY, value: v }];
async function pdf(rows) {
  const d = await PDFLib.PDFDocument.create(), p = d.addPage([288, 432]), f = await d.embedFont(PDFLib.StandardFonts.Helvetica);
  for (const [t, x, y, s = 7] of rows) p.drawText(t, { x, y, size: s, font: f });
  return d.save();
}
const at = async (b, re) => (await textLines(b)).filter((l) => re.test(l.str)).sort((p, q) => q.h - p.h)[0];   /* the biggest: ShipPrime's own small line stays in the file under the white box */

test('the second number is read from the order, never the main one or a wrong one', () => {
  assert.equal(altPhoneFrom(attr('+91 91234 56780'), '+919876543210'), '9123456780');
  for (const x of [null, [], attr(''), attr('12345'), attr('9876543210')]) assert.equal(altPhoneFrom(x, '+919876543210'), '');
});

const SP = (addr) => [['Shipped To', 23, 402, 9], ['Rahul Sharma', 23, 386], ...addr.map((t, i) => [t, 23, 373 - i * 11]), ['400001', 23, 351], ['Mobile: 9876543210', 23, 339], ['CASH ON DELIVERY', 23, 309, 10], ['Shipped By', 23, 153, 8], ['Ink Kulture', 23, 139], ['shop no 1', 23, 118, 6]];
test('ShipPrime label: small, right under the mobile number and above the divider', async () => {
  const out = await designSpLabel(await pdf(SP(['12 MG Road', 'MUMBAI, Maharashtra'])), { alt: '9123456780' });
  const m = await at(out, /^Mobile:/), a = await at(out, /^Alt mobile: 9123456780$/);
  assert.ok(m && a); assert.ok(a.h < m.h); assert.ok(Math.abs(a.x - m.x) < 1 && m.y - a.y > 7 && m.y - a.y < 11);
  assert.ok(a.y > 309 - 54 + 18.6);
  assert.equal(await at(await designSpLabel(await pdf(SP(['12 MG Road', 'MUMBAI, Maharashtra'])), {}), /^Alt/), undefined);
});
test('ShipPrime label: a long address puts it beside the mobile number instead', async () => {
  const long = 'Flat 1204 Tower B Shri Swami Samarth Cooperative Housing Society Plot 14 Sector 19 Near Hanuman Mandir Old Panvel Road Kamothe Village';
  const out = await designSpLabel(await pdf(SP([long + ' ' + long, 'MUMBAI, Maharashtra'])), { alt: '9123456780' });
  const m = await at(out, /^Mobile:/), a = await at(out, /^Alt mobile/);
  assert.ok(a.y > 309 - 54 + 18.6, 'above the divider'); assert.ok(m.y - a.y > 7 || a.x > m.x + m.w);
});
test('Shiprocket label: under the Ship To address; no number leaves the label as it is', async () => {
  const b = await pdf([['Ship To', 8, 409, 8], ['Karan', 9, 398, 8], ['Police Line', 9, 387, 8], ['263601', 9, 365 + 11, 8], ['Dimensions: 17', 8, 292]]);
  const a = await at(await addAltPhone(b, '9123456780'), /^Alt mobile: 9123456780$/);
  assert.ok(a && a.y < 376 && a.y > 320);
  assert.equal(await addAltPhone(b, ''), b);
});
