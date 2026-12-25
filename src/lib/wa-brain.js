// src/lib/wa-brain.js — what the WhatsApp assistant knows and how it decides (pure functions, no network).
//
// Built 25 Dec 2026 from 22 days of real chats (210 customers, 628 replies). What went wrong there, and where it is
// handled now: Hinglish questions answered in English (langOf), "A team member will reply" sent to "ok" and "thanks"
// (isAck), the same text again and again (sameText), "your address has been updated" when nothing was changed
// (stripFalseClaims), "expected 24-12" for a parcel that is out for delivery today (eddText + nowLine), and a tattoo
// that is only a few hours old treated as a failed one (KNOWLEDGE).

const IST = 19800;
const D = 86400;
const isoIst = (t) => new Date((Number(t) + IST) * 1000).toISOString().slice(0, 10);
const nice = (iso) => new Date(iso + 'T06:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

/* ---------------- time ---------------- */

/** Team hours: 10 am to 7 pm IST, Monday to Saturday. */
export function teamOpen(t) { const d = new Date((t + IST) * 1000), h = d.getUTCHours(); return d.getUTCDay() !== 0 && h >= 10 && h < 19; }

export function nowLine(t) {
  const s = new Date(t * 1000).toLocaleString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
  return `${s} (IST). Tomorrow is ${nice(isoIst(t + D))}. Team hours are 10 am to 7 pm, Monday to Saturday: ${teamOpen(t) ? 'open now' : 'closed now'}.`;
}

/** "expected tomorrow, Sat, 26 Dec" from the courier's date ('2026-12-26' or '2026-12-26 18:00:00'), said relative to today. */
export function eddText(edd, t) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(edd || '')); if (!m) return edd ? `expected ${edd}` : '';
  const iso = m[1], today = isoIst(t);
  if (iso < today) return `the courier's expected date (${nice(iso)}) has passed, it is running late and should arrive any day now`;
  if (iso === today) return `expected today, ${nice(iso)}`;
  if (iso === isoIst(t + D)) return `expected tomorrow, ${nice(iso)}`;
  return `expected ${nice(iso)}`;
}

/* ---------------- language ---------------- */

const HI = new Set(('kya kyu kyun kyo kyon hai hain nahi nhi nahin nai kab kaha kahan kahaan kaise kese kaisa kitna kitne kitni mera meri mere mujhe muje mujko aap aapka apka aapki apki apko aapko karo kardo krdo karna karni krna karu karun '
  + 'hoga hogi hua hui gaya gya gayi raha rha rahi rhi rahe aayega ayega ayegi aayegi aega aaya aya aayi aaye chahiye chaiye chahie chiye bhai bhaiya bhej bhejo bhejdo bata batao batado bataiye abhi abi tak wala wali wale sakta sakte sakti dena dedo '
  + 'din paisa paise lag laga acha accha achha thik theek haan matlab kuch koi aur yeh woh isko usko kyuki lekin hu hoon hun tha thi dobara wapas milega milegi mila mili jaldi galat kharab lena hota hoti hote apna apne namaste shukriya dhanyavad karwana banwana hoja hogya hogaya krke karke kal parso pehle baad ghar').split(' '));
const HI_WEAK = new Set('ka ki ke ko se me mein main he h ye wo toh bhi ji ha par pe na sir bro ek do lo'.split(' '));

/** 'hindi' (Devanagari) | 'hinglish' | 'english' | 'own' (another script). `before` = what this customer wrote earlier. */
export function langOf(text, before = '') {
  const one = (s) => {
    s = String(s || '').replace(/https?:\S+/g, ' ');
    if (/[\u0900-\u097F]/.test(s)) return 'hindi';
    if (/[\u0600-\u06FF\u0980-\u0DFF]/.test(s)) return 'own';
    const w = s.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
    const hi = w.filter((x) => HI.has(x)).length, weak = w.filter((x) => HI_WEAK.has(x)).length;
    if (hi >= 1 && (hi + weak * 0.5) / w.length >= 0.15) return 'hinglish';
    if (weak >= 2 && weak / w.length >= 0.4) return 'hinglish';
    return w.length >= 4 ? 'english' : '';
  };
  return one(text) || one(before) || 'english';
}
const LANG_RULE = {
  english: 'English',
  hinglish: 'Hinglish: Hindi written in English letters, the way Indians chat on WhatsApp, for example "Aapka order aaj deliver ho jayega". Do NOT answer in English sentences and do NOT use Devanagari',
  hindi: 'Hindi in Devanagari script',
  own: 'the same language and script the customer used',
};

/* fixed sentences the code itself sends */
const T = {
  team: ['Sorry about that. I have passed this to our team and they will reply to you here (10 am to 7 pm, Monday to Saturday).', 'Sorry aapko pareshani hui. Maine ye team ko bhej diya hai, wo aapko yahin reply karenge (Mon-Sat, 10 am se 7 pm).', 'असुविधा के लिए माफ़ी। मैंने यह हमारी टीम को भेज दिया है, वे आपको यहीं जवाब देंगे (सोम-शनि, सुबह 10 से शाम 7)।'],
  again: ['I have reminded our team about this again. If you have a photo or any other detail that helps, please send it here.', 'Maine team ko phir se yaad dila diya hai. Agar koi photo ya aur detail hai to yahin bhej dijiye, usse jaldi solve hoga.', 'मैंने टीम को फिर से याद दिला दिया है। अगर कोई फोटो या जानकारी हो तो यहीं भेज दीजिए।'],
  welcome: ["You're welcome! Message here anytime.", 'Welcome! Kuch bhi chahiye ho to yahin message kar dijiye.', 'आपका स्वागत है! कुछ भी चाहिए हो तो यहीं लिखिए।'],
  kept: ['Great, order {o} stays as it is.', 'Theek hai, order {o} waisa hi rahega, cancel nahi kiya.', 'ठीक है, ऑर्डर {o} वैसा ही रहेगा।'],
  ask: ['Should I cancel order {o}{i}? Reply YES to cancel it or NO to keep it.', 'Order {o}{i} cancel kar dun? Cancel karne ke liye YES likhiye, rakhna ho to NO.', 'क्या ऑर्डर {o}{i} कैंसल कर दूँ? कैंसल के लिए YES, रखने के लिए NO लिखिए।'],
  cancelled: ['Done, order {o} is cancelled ✅ Nothing to pay.', 'Ho gaya, order {o} cancel ho gaya hai ✅ Kuch pay nahi karna hai.', 'हो गया, ऑर्डर {o} कैंसल हो गया है ✅ कुछ नहीं देना है।'],
  cancelling: ['Order {o} is being cancelled ✅ It will show as cancelled in a few minutes.', 'Order {o} cancel ho raha hai ✅ Kuch minute mein cancelled dikhega.', 'ऑर्डर {o} कैंसल हो रहा है ✅ कुछ मिनट में दिखेगा।'],
  cancelfail: ["I couldn't cancel order {o} on my own, so I have passed it to our team. They will reply here.", 'Order {o} mujhse cancel nahi ho paya, maine team ko bhej diya hai. Wo yahin reply karenge.', 'ऑर्डर {o} मुझसे कैंसल नहीं हो पाया, मैंने टीम को भेज दिया है। वे यहीं जवाब देंगे।'],
  picked: ["Order {o} is already with the courier, so it can't be cancelled now. If you don't want it, you can refuse the parcel when it comes.", 'Order {o} courier le ja chuka hai, isliye ab cancel nahi ho sakta. Nahi chahiye to delivery ke time parcel lene se mana kar dijiye.', 'ऑर्डर {o} कूरियर ले जा चुका है, इसलिए अब कैंसल नहीं हो सकता। नहीं चाहिए तो डिलीवरी के समय मना कर दीजिए।'],
  paid: ["Order {o} was paid online, so it can't be cancelled. You can still change the delivery address until the courier picks it up.", 'Order {o} online paid hai, isliye cancel nahi ho sakta. Courier pickup se pehle delivery address zaroor badal sakte hain.', 'ऑर्डर {o} ऑनलाइन पेड है, इसलिए कैंसल नहीं हो सकता। कूरियर पिकअप से पहले पता बदला जा सकता है।'],
  gone: ['Order {o} is already cancelled. Nothing to pay.', 'Order {o} pehle se cancel hai. Kuch pay nahi karna hai.', 'ऑर्डर {o} पहले से कैंसल है। कुछ नहीं देना है।'],
  addr: ['Change the delivery address of {o} here (takes 30 seconds): {l}', '{o} ka delivery address yahan badal sakte hain (30 second lagte hain): {l}', '{o} का पता यहाँ बदलें (30 सेकंड): {l}'],
  addrlate: ["Order {o} is already with the courier, so the address can't be changed online. Please send the full new address with PIN code here and our team will ask the courier.", 'Order {o} courier ke paas hai, isliye address online nahi badal sakta. Poora naya address PIN code ke saath yahin bhej dijiye, team courier se baat karegi.', 'ऑर्डर {o} कूरियर के पास है, इसलिए पता ऑनलाइन नहीं बदल सकता। पूरा नया पता PIN कोड के साथ यहीं भेजिए, टीम कूरियर से बात करेगी।'],
  track: ['Track {o}: {l}', '{o} track kijiye: {l}', '{o} ट्रैक करें: {l}'],
  courier: ["Courier's own page for {o}: {l}", '{o} ka courier page: {l}', '{o} का कूरियर पेज: {l}'],
  video: ['How to apply (video): {l}', 'Lagane ka video: {l}', 'लगाने का वीडियो: {l}'],
  pay: ['Pay for {o} online: {l}', '{o} online pay kijiye: {l}', '{o} ऑनलाइन पे करें: {l}'],
  photo: ['Thanks for the photo. Could you tell me in one line what you need help with?', 'Photo mil gayi. Ek line mein bata dijiye kis cheez mein help chahiye?', 'फोटो मिल गई। एक लाइन में बता दीजिए किस चीज़ में मदद चाहिए?'],
};
export function say(key, lang, v = {}) {
  const a = T[key], s = lang === 'hindi' ? a[2] : lang === 'hinglish' ? a[1] : a[0];
  return s.replace(/\{(\w)\}/g, (_, k) => v[k] ?? '');
}

/* ---------------- small talk, repeats, yes / no ---------------- */

const ACK = new Set('ok okay okk okkk okey okie oky k kk kkk hmm hm hmmm acha accha achha achaa theek thik thike hai h sir bro bhai bhaiya ji mam maam madam dear alright noted got it fine cool nice good great done sure will wait waiting thanks thank you u thankyou thnx thanx thx tnx tq ty tysm so much very welcome shukriya dhanyavad dhanyawad bye byee goodbye night gn tata'.split(' '));
const THANKS = /\b(thanks|thank|thankyou|thnx|thanx|thx|tnx|tq|ty|tysm|shukriya|dhanyava?d|dhanyawad)\b|धन्यवाद|शुक्रिया|🙏/i;
/** Only an acknowledgement ("ok", "thanks bro", "👍", "."): nothing is being asked. */
export function isAck(text) {
  const s = String(text || '').toLowerCase();
  if (/[?]/.test(s) || /\[(photo|voice|video|document|location)/i.test(s)) return false;
  if (/^[\s\p{P}\p{S}\p{M}\u200d\ufe0f]*$/u.test(s)) return true;
  if (/^\s*(ठीक है|धन्यवाद|शुक्रिया|ओके|अच्छा)[\s\p{P}\p{S}]*$/u.test(s)) return true;
  const w = s.replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  return w.length > 0 && w.length <= 7 && !/[\u0900-\u0DFF]/.test(s) && !/\d/.test(s) && w.every((x) => ACK.has(x));
}
export const isThanks = (text) => THANKS.test(String(text || ''));

/** Did our last message ask the customer something (then "ok" / "yes" / "no" is an answer, not small talk)? */
export const asksSomething = (text) => /\?|\breply (yes|no|cancel|with)\b|\b(please|could you|kindly)\b.{0,40}\b(share|send|tell|confirm|reply)\b|\b(bata|bhej|likh)(iye|o|do|a dijiye| dijiye)\b|likhiye/i.test(String(text || '').replace(/https?:\S+/g, ''));

/** The answer to "Should I cancel order #1234? YES / NO": 'yes' | 'no' | '' (something else). */
export function yesNo(text) {
  const s = ' ' + String(text || '').toLowerCase().replace(/[^a-z\u0900-\u097F\s']/g, ' ').replace(/\s+/g, ' ') + ' ';
  if (s.split(' ').length > 16) return '';
  if (/ (don'?t|do not|mat|not|no need to) (cancel|cancle)| (cancel|cancle) (mat|nahi|nhi|na) /.test(s)) return 'no';
  if (/ (cancel|cancle|cancelled) | (nahi|nhi|nahin|nai) (chahiye|chaiye|chahie|lena|leni) | (don'?t|do not) (want|need) /.test(s)) return 'yes';
  if (/^ (no|nahi|nhi|nahin|na|nope|keep|rakho|rehne) |keep (it|my order)|rakhna hai|rehne do| नहीं | मत /.test(s)) return 'no';
  if (/^ (yes|yess|yeah|yep|ya|haan|han|haa|ha|ji|ok|okay|sure|confirm|please do) | kar ?do | krdo | kardo | हाँ | हां | जी /.test(s)) return 'yes';
  return '';
}

const words = (s) => new Set(String(s || '').toLowerCase().replace(/https?:\S+/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((x) => x.length > 2));
/** Two replies that say the same thing in nearly the same words. */
export function sameText(a, b) {
  const x = words(a), y = words(b); if (!x.size || !y.size) return false;
  let n = 0; for (const w of x) if (y.has(w)) n++;
  return n / (x.size + y.size - n) >= 0.6;
}

/* ---------------- a problem with the product (never a "cancel my parcel") ---------------- */

export const COMPLAINT = /\b(not working|does ?n'?o?t work|did ?n'?o?t work|not (getting )?(dark|visible|transfer\w*|stick\w*|stuck|apply\w*)|replace\w*|exchange|missing|wrong (item|design|tattoo|product|order|one)|damaged?|defective|duplicate|torn|only (one|1)\b|kharab|kaam nahi|galat (design|tattoo|item|order)|ek hi (aaya|aya|mila|tattoo))\b|\b(not|didn'?t|did not|didnt|nahi|nhi)\b.{0,30}\bin(side)? (the |my )?(pack\w*|parcel|box|envelope)\b/i;

/* ---------------- claims the assistant may not make ---------------- */

const FALSE_CLAIMS = [
  /\b(i|we)(['’]ve| have|['’]ll| will| am| are)?\s*(just |now |already |also )?(updat|chang|correct|edit|modif)\w*\b.{0,30}\b(address|phone|number|order|date|slot)\b/i,
  /\b(address|phone number|mobile number|delivery date|slot)\b.{0,30}\b(has been|have been|is now|is|was) (now |successfully )?(updated|changed|corrected|rescheduled|noted)\b/i,
  /\baddress\b.{0,20}\b(update|change|badal)\s*(kar|ho|kr)?\s*(diya|gaya|gya|di|chuka)\b/i,
  /\b(escalat|expedit|prioriti)\w*/i,
  /\b(i|we)(['’]ve| have)\s*(already |just )?(inform|notif|contact|ask|request|spok|told)\w*\b.{0,25}\b(courier|delivery (partner|boy|agent|team))\b/i,
  /\b(will|shall|'ll) (call|phone|ring) you\b|\bcall (karegi|karenge|kar degi|karega)\b/i,
  /\b(share|send|bhej|provide)\w*\b.{0,30}\b(contact|phone|mobile)? ?(number|no\.?)\b.{0,30}\b(courier|delivery|driver|rider)\b|\b(courier|delivery (boy|partner|agent)|driver|rider)\w*(['’]s)? (contact|phone|number)\b.{0,30}\b(will be|shortly|soon|share|bhej)\b/i,
  /\b(refund|replacement|exchange)\b.{0,25}\b(has been|is being|is|was) (processed|initiated|approved|sent|shipped|arranged|done)\b/i,
];
const CANCELLED_CLAIM = /\border\b.{0,25}\b(has been|is now|is|was) (now |successfully )?cancel+ed\b|\bcancel (kar|ho) (diya|gaya|gya)\b|\b(i|we)(['’]ve| have) cancel+ed\b/i;

/** Drop the sentences that claim something nobody did. { text, removed } */
export function stripFalseClaims(text, { cancelledOk = false } = {}) {
  const parts = String(text || '').split(/(?<=[.!?।])\s+|\n+/).filter((s) => s.trim());
  const removed = [];
  const keep = parts.filter((s) => {
    const bad = FALSE_CLAIMS.some((re) => re.test(s)) && !/\b(can|could|cannot|can['’]?t|please|if you|aap|you can)\b/i.test(s) || (!cancelledOk && CANCELLED_CLAIM.test(s) && !/\?$/.test(s.trim()));
    if (bad) removed.push(s.trim());
    return !bad;
  });
  return { text: removed.length ? keep.join(' ').trim() : String(text || '').trim(), removed };
}

/* ---------------- what it knows ---------------- */

export const KNOWLEDGE = `ABOUT: Ink Kulture (SMG GO Private Limited, Navi Mumbai) sells ready-made semi-permanent tattoos in India on inkkulture.in. Black ink only. Not a studio: no needles, no artists, no permanent tattoos.
NO custom work: never a customer's own design, name, date, photo or logo, no change of size, colour or wording. Say it kindly and offer similar ready designs.
LASTS: 1 to 2 weeks depending on skin, fewer days on oily or sensitive skin or where it rubs (hands, fingers). Strong for about 5 to 7 days, then fades by itself. It cannot be removed early; it is never permanent. Waterproof once developed: shower, gym and swimming are fine, do not scrub. Skin-safe; patch-test if skin is sensitive; not on broken or irritated skin, face or lips. One use per tattoo.
COLOUR DEVELOPS SLOWLY (most common worry): right after applying it is almost invisible, pale or greenish. That is NORMAL. It darkens over about 24 hours and is darkest at 36 to 48 hours. In the first 24 hours: no soap, no scrubbing, no cream or oil, no sweating or hot shower, and do NOT press, wet or apply it again.
APPLY: clean the skin with the wipe in the pack, let it dry (no cream, no shaving in the last 24 hours). Peel off the clear film, put it face down. Wet the "magic coin" tissue, press it all over the paper for 30 to 60 seconds till fully soaked, do not slide. Lift one corner: if the design is still on the paper, press wet for 15 seconds more. Peel slowly, let it air dry for 1 hour untouched.
PACK: all tattoos of one order come together in ONE envelope, each in a small clear bag, with a wipe and the magic coin. A second or free tattoo is often stuck behind the first one.
OFFER: Buy 1 Get 1 Free on every design (add two, the lower-priced one is free, no code).
PAYMENT: (1) pay online (UPI / card): 10% off + free delivery. (2) Partial COD: Rs 99 online now, the rest in cash at delivery, free delivery. (3) Full cash on delivery: Rs 51 shipping fee extra, needs a WhatsApp code; not offered in Uttarakhand, Andhra Pradesh, Jharkhand, Bihar, Karnataka, Odisha, Rajasthan and Telangana. No other codes or discounts exist.
DELIVERY: picked up from Navi Mumbai the next working day (no Sunday pickup). Then Mumbai / Thane about 1 day, rest of Maharashtra about 2 days, other states 3 to 6 days, remote PIN codes up to 10. No same-day delivery and no exact hour.
CANCEL: cash on delivery orders until the courier picks them up. Orders paid online cannot be cancelled. The address can be changed for any order until pickup.
RETURNS: hygiene product, so no return or refund for change of mind. Damaged, wrong or missing item: they must tell us within 7 days of delivery with a photo, then our team decides and arranges it.
CREDIT: a delivered COD order gives Rs 50 credit for the next order (60 days). Refer a friend: they get Rs 100 off, you get Rs 100 credit.
CREATORS who want a collab: apply at https://app.inkkulture.in/creator. BULK or reseller: ask how many pieces and which city, then [HANDOFF].`;

const RULES = `You are the WhatsApp assistant of Ink Kulture. You chat with customers like a sharp, friendly shop person who has their order open in front of them.

HOW TO WRITE
- First work out what the customer really wants, using the chat so far, the automatic message they may be replying to, and their orders. Answer THAT, in the first sentence, with the real fact (date, status, price, step).
- 1 to 3 short sentences, plain chat text. No headings, no lists, no markdown, no emoji unless they use them. No greeting in the middle of a chat, no "How can I help you today?" unless they only said hi.
- Never repeat what you already said; if they ask again, say it differently or add something new. Never offer things they did not ask for (cancelling, changing the address, offers).
- Say dates as in "aaj", "tomorrow", "Sat 26 Dec", never as 2026-12-26.
- Unclear message: ask ONE short question that names the likely options. With several open orders, name them with their designs instead of asking blindly.
- Correct, everyday Hinglish or English; short sentences, no dashes.

WHAT TO DO
- Where is my order / when will it come / call me about it: use the newest open order. Say where it is and when it comes, then [TRACK #n]. OUT FOR DELIVERY means it comes TODAY. Never ask for the order number when an order is listed below. No order listed: ask for the order number or the phone number used to order.
- Delivery boy's number / call the courier: we do not have the number. For a Delhivery parcel that is out for delivery they can open [COURIER #n], log in there with their mobile number and see it. Otherwise the delivery person calls them before coming.
- Wants another delivery day: [DATE #n], or [DATE #n YYYY-MM-DD] when they named the day. Only if the order line allows it.
- New address or phone number: [ADDRESS #n]. You cannot change it yourself, so never say you did.
- Cancel: [CANCEL #n] with no other text; the system asks them to confirm. Only when they clearly want to cancel.
- Wants to pay a COD order online: [PAY #n] if the order line allows it.
- How to apply / video: one short line (for example "Ye 1 minute ka video dekh lijiye") and [VIDEO]. Explain a step only when they ask about that step.
- "Not working", "not visible", "light", "didn't come out": first find out how long ago they applied it. Under 24 hours, or if they do not say: tell them it is normal, it darkens in about 24 hours, and not to wash or re-apply. Still not dark after 48 hours, or it stayed on the paper: ask for a photo; when you have it, [HANDOFF].
- Missing or free tattoo not received: ask them to look in the same envelope behind the first one; if they already did, ask for a photo of what came. Wrong or damaged item: ask for a photo. Once the photo is there, [HANDOFF].
- Order shows delivered but they did not get it: say sorry, ask them to check with family, neighbours or the guard, and [HANDOFF].
- "Price?" in general: answer at once with the usual price from PRICES and Buy 1 Get 1, then ask which kind of design they like.
- Looking for a design, price or size: use MATCHING DESIGNS and add their tokens like [D1] [D2]; the system prints name, price and link. Nothing listed: say we do not have exactly that and add [SHOP].
- Order that is COMING BACK TO US: say plainly that it was returned and will not be delivered, then what its order line says.
- Money taken but no order (ask for the payment screenshot too), refund, legal threat, very angry, or they ask for a person: one caring sentence and [HANDOFF].
- Spam, sales pitches to us, chain messages, pure abuse: answer only [SILENT].

NEVER
- Never invent a date, price, discount, policy, phone number or link. If you do not know, say so and [HANDOFF].
- Never say you or the team updated, changed, escalated, informed the courier, refunded or will call: you cannot do these. The only things you can do are the tokens.
- Never promise a refund or a replacement: the team decides.
- [HANDOFF] is only for the cases above. If it is there, tell them the team will reply in this chat. Order status, dates, how to apply, prices, cancelling and address change are your own job.
- Tokens go at the very end, exactly as written, only with order numbers listed below.`;

/** The whole system prompt. Everything that changes per message sits at the end. */
export function systemPrompt({ knowledge = '', orders = '', note = '', lang = 'english', autos = '', designs = '', prices = '', open = false, t = 0 } = {}) {
  return `${RULES}

STORE FACTS
${KNOWLEDGE}${prices ? '\nPRICES: ' + prices : ''}${knowledge && knowledge.trim() ? '\nMORE FROM THE OWNER (wins over the facts above):\n' + knowledge.trim() : ''}

NOW: ${nowLine(t)}

THIS CUSTOMER'S ORDERS (live, newest first):
${orders || 'None found for this phone number.'}${autos ? `\n\nAUTOMATIC MESSAGES THEY GOT FROM US LATELY (newest last; they may be replying to one):\n${autos}` : ''}${designs ? `\n\nMATCHING DESIGNS in our shop:\n${designs}` : ''}${open ? '\n\nA team member already has this chat on their list. Do not announce that again unless they ask; answer what you can.' : ''}${note ? '\n\nNOTE: ' + note : ''}

Write your reply in ${LANG_RULE[lang] || LANG_RULE.english}.`;
}
