import test from 'node:test';
import assert from 'node:assert/strict';
import { langOf, isAck, asksSomething, yesNo, sameText, stripFalseClaims, eddText, nowLine, COMPLAINT, systemPrompt, say } from './wa-brain.js';
import { matchDesigns, similarDesigns, rowOf, wantsDesign, priceLine } from './wa-designs.js';
import { mediaOf, mediaPreview, mediaForModel, mediaWaiting, mediaLink, serveMedia } from './wa-media.js';
import { RESCHED } from './ndr-pilot.js';

/* the sentences below are real customer messages from Dec 2026 */
test('language: Hinglish is seen as Hinglish, short words fall back to how they wrote before', () => {
  for (const s of ['Mera order kab tak aayega', 'bhai tattoo dark nahi hua', 'Kitne din lagenge', 'Price kya hai', 'Kab ayega', 'ye kaise lagana hai', 'order cancel kar do bhai']) assert.equal(langOf(s), 'hinglish', s);
  for (const s of ['Where is my order?', 'When will it be delivered', 'I want to change the address please', 'Do you have an eagle for the neck', 'Can I do gym with it']) assert.equal(langOf(s), 'english', s);
  assert.equal(langOf('मेरा ऑर्डर कब आएगा'), 'hindi'); assert.equal(langOf('എന്റെ ഓർഡർ'), 'own');
  assert.equal(langOf('#3604', 'bhai order kab aayega'), 'hinglish'); assert.equal(langOf('Hii'), 'english');
});
test('small talk needs no answer, a question does', () => {
  for (const s of ['Ok', 'Kk', 'ok bro', 'Thanks', 'Thank you so much 🙏', '👍', '.', 'Ok sir thanks', 'ठीक है']) assert.ok(isAck(s), s);
  for (const s of ['When??', 'Hi', 'ok when will it come', 'Call me', 'not dark', '?', 'Thanks but where is it', '[photo] https://x/api/wa/media?i=1']) assert.ok(!isAck(s), s);
  assert.ok(asksSomething('Would you like to cancel?')); assert.ok(asksSomething('Photo yahin bhej dijiye')); assert.ok(!asksSomething('Your order arrives tomorrow. Track: https://x.in/a?k=1'));
});
test('yes / no to "shall I cancel it?"', () => {
  for (const s of ['Yes', 'Haa', 'ok', 'Yes, cancel it', 'cancel kar do', 'nahi chahiye mujhe', "I don't want it", 'Cancel']) assert.equal(yesNo(s), 'yes', s);
  for (const s of ['No', 'nahi', 'No, keep it', "don't cancel", 'cancel mat karo', 'rehne do', 'Keep my order']) assert.equal(yesNo(s), 'no', s);
  assert.equal(yesNo('when will it come'), '');
});
test('false claims go, true sentences stay', () => {
  const c = (s, o) => stripFalseClaims(s, o).text;
  assert.equal(c("I've updated the delivery address. It arrives tomorrow."), 'It arrives tomorrow.');
  assert.equal(c('Your address has been updated.'), ''); assert.equal(c("We've escalated this."), '');
  assert.equal(c('Our team will call you soon.'), ''); assert.equal(c("The courier's number will be shared with you shortly."), '');
  assert.equal(c('Your order has been cancelled.'), ''); assert.equal(c('Order is cancelled.', { cancelledOk: true }), 'Order is cancelled.');
  for (const s of ['You can change the address here.', 'It is out for delivery and comes today.', 'Delhivery page pe login karke delivery boy ka number dekh sakte hain.', 'Aapka order kal tak aa jayega.', 'The delivery person will call before coming.', "It can't be cancelled now.", 'Our team will reply in this chat.']) assert.equal(c(s), s);
});
test('dates are said relative to today (IST)', () => {
  const t = Date.UTC(2026, 11, 25, 5, 0) / 1000;
  assert.equal(eddText('2026-12-25', t), 'expected today, Fri, 25 Dec'); assert.equal(eddText('2026-12-26 18:00:00', t), 'expected tomorrow, Sat, 26 Dec');
  assert.match(eddText('2026-12-24', t), /has passed/); assert.equal(eddText('2026-12-29', t), 'expected Tue, 29 Dec'); assert.equal(eddText('', t), '');
  assert.match(nowLine(t), /Friday.*25 December.*open now/); assert.match(nowLine(Date.UTC(2026, 11, 27, 6) / 1000), /closed now/);
});
test('a product complaint is never "send my parcel back"', () => {
  for (const s of ["Tatto didn't came in the package", 'I want replace', 'not working', 'Only one tattoo came', 'wrong design aaya', 'tattoo not visible', 'one is missing']) assert.ok(COMPLAINT.test(s), s);
  for (const s of ['cancel it', 'nahi chahiye', 'deliver tomorrow', 'call me']) assert.ok(!COMPLAINT.test(s), s);
  assert.ok(RESCHED.test('I want to change delivery date')); assert.ok(RESCHED.test('dusre din bhejo')); assert.ok(!RESCHED.test('deliver today'));
  assert.ok(sameText('A team member will reply here shortly.', 'A team member will reply here soon.'));
});
test('prompt: short enough for the free limit, ends with the language', () => {
  const p = systemPrompt({ lang: 'hinglish', t: 1798176000, orders: '- Order #1' });
  assert.ok(p.length < 12500, String(p.length)); assert.match(p, /Hinglish: Hindi written in English letters.*\.$/); assert.match(p, /NORMAL/);
  assert.match(say('ask', 'hinglish', { o: '#12', i: '' }), /#12 cancel kar dun\?/);
});
test('designs: by name, by body part, in Hindi words; not for order questions', () => {
  const P = (title, tags, price = '444.00') => rowOf({ title, handle: title.toLowerCase().replace(/ /g, '-'), tags, variants: [{ price, available: true }] });
  const rows = [P('Tribal Eagle Tattoo', ['neck', '6x10cm']), P('Om Mandala Tattoo', ['spiritual', 'ganesha']), P('Blue Moon Tattoo', ['neck']), P('Couple Lion Tattoo', ['animal'], '777.00')];
  assert.equal(matchDesigns('Eagle for neck', rows)[0].title, 'Tribal Eagle Tattoo'); assert.equal(rows[0].size, '6 x 10 cm');
  assert.equal(matchDesigns('Ganpati', rows)[0].title, 'Om Mandala Tattoo'); assert.equal(matchDesigns('sher wala dikhao', rows)[0].title, 'Couple Lion Tattoo');
  assert.deepEqual(matchDesigns('where is my eagle order', rows), []); assert.deepEqual(matchDesigns('Price kya hai', rows), []); assert.ok(!wantsDesign('call me'));
  assert.deepEqual(matchDesigns('Buddha', rows), []); assert.equal(similarDesigns('Buddha', rows)[0].title, 'Om Mandala Tattoo'); assert.deepEqual(similarDesigns('Price kya hai', rows), []);
  assert.match(priceLine(rows), /most cost Rs 444, all between Rs 444 and Rs 777/);
});
test('photos and voice notes: read from the webhook, link signed, model text has no link', async () => {
  assert.deepEqual(mediaOf({ type: 'image', image: { id: '123456', caption: 'see' } }), { kind: 'photo', id: '123456', caption: 'see' });
  assert.equal(mediaOf({ type: 'sticker', sticker: { id: '123456' } }), null); assert.equal(mediaOf({ type: 'image', image: { id: '../x' } }), null);
  const env = { WA_LINK_SECRET: 's', WORKER_URL: 'https://app.test' }, link = await mediaLink(env, '123456');
  const p0 = mediaPreview({ kind: 'photo', caption: 'see' }, link), p1 = mediaPreview({ kind: 'photo', caption: 'see' }, link, 'pale tattoo on an arm');
  assert.ok(mediaWaiting(p0)); assert.ok(!mediaWaiting(p1));
  assert.equal(mediaForModel(p1), '(the customer sent a photo. It shows: pale tattoo on an arm)\nsee'); assert.doesNotMatch(mediaForModel(p0), /https/);
  assert.equal(mediaForModel(mediaPreview({ kind: 'voice note' }, link, 'order kab aayega')), '(voice note) order kab aayega'); assert.equal(mediaForModel('hello'), 'hello');
  assert.equal((await serveMedia(env, new URL('https://app.test/api/wa/media?i=123456&s=bad'))).status, 403);
});
