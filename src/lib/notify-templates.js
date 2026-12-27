/**
 * Order-update templates with a delivery estimate (named variables, so adding one never shifts the others).
 *   cod_order_confirm_v3  COD placed, not yet confirmed: items, total, expected delivery + Yes / Cancel buttons
 *   cod_order_placed_v1   COD placed and already confirmed by OTP: items, total, expected delivery
 *   ship_booked_apply_v1  parcel booked: courier, pickup day, expected delivery, tracking link, how-to-apply steps
 *                         + "Watch how to apply" button (youtu.be/<id>)
 */
const STEPS = '1. Wipe the spot with the skin wipe and let it dry fully.\n2. Remove the clear film and place the tattoo face down.\n3. Dip the tissue magic coin in water and press it firmly over the paper for 30 seconds.\n4. Peel the paper off slowly from one corner.';
const named = (pairs) => ({ body_text_named_params: pairs.map(([param_name, example]) => ({ param_name, example })) });
const FOOT = { type: 'FOOTER', text: 'Ink Kulture · inkkulture.in' };

export const COD_CONFIRM_V3 = {
  name: 'cod_order_confirm_v3', language: 'en', category: 'UTILITY', parameter_format: 'NAMED',
  components: [
    { type: 'BODY', text: 'Hi {{name}}, thanks for ordering from Ink Kulture.\n\nOrder {{order}}\nDesign: {{items}}\nTotal: ₹{{total}} (Cash on Delivery)\nExpected delivery: {{edd}}\n\nPlease confirm your order so we can pack and ship it. Just tap a button below.\n\nUnconfirmed COD orders are cancelled automatically.',
      example: named([['name', 'Riya'], ['order', '#1663'], ['items', 'Snake x 1'], ['total', '399'], ['edd', 'Thu, 5 Nov']]) },
    FOOT,
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes, confirm' }, { type: 'QUICK_REPLY', text: 'No, cancel' }] },
  ],
};
export const COD_PLACED_V1 = {
  name: 'cod_order_placed_v1', language: 'en', category: 'UTILITY', parameter_format: 'NAMED',
  components: [
    { type: 'BODY', text: 'Hi {{name}}, your Ink Kulture order {{order}} is confirmed ✅\n\nDesign: {{items}}\nTotal: ₹{{total}} (Cash on Delivery)\nExpected delivery: {{edd}}\n\nWe will send you the tracking link as soon as it ships. Reply here if you need any help.',
      example: named([['name', 'Riya'], ['order', '#1663'], ['items', 'Snake x 1'], ['total', '399'], ['edd', 'Thu, 5 Nov']]) },
    FOOT,
  ],
};
export const SHIP_BOOKED_V1 = {
  name: 'ship_booked_apply_v1', language: 'en', category: 'UTILITY', parameter_format: 'NAMED',
  components: [
    { type: 'BODY', text: 'Hi {{name}}, your Ink Kulture order {{order}} is packed and booked with {{courier}} 📦\n\nPickup: {{pickup}}\nExpected delivery: {{edd}}\nTrack your parcel: {{track}}\n\nWhen it arrives, here is how to apply:\n' + STEPS + '\n\nTap below for the 1-minute how-to video.',
      example: named([['name', 'Riya'], ['order', '#1663'], ['courier', 'Delhivery'], ['pickup', 'Mon, 2 Nov'], ['edd', 'Fri, 6 Nov – Mon, 9 Nov'], ['track', 'https://www.shipprime.live/track-order?awb=42873516657070']]) },
    FOOT,
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Watch how to apply', url: 'https://youtu.be/{{1}}', example: ['https://youtu.be/0GMHG7WmaL8'] }] },
  ],
};
/* OTP already proved the phone, so no "confirm order" again: just the address and phone to check. */
export const COD_PLACED_V2 = {
  name: 'cod_order_placed_v2', language: 'en', category: 'UTILITY', parameter_format: 'NAMED',
  components: [
    { type: 'BODY', text: 'Hi {{name}}, your Ink Kulture order {{order}} is placed ✅\n\nDesign: {{items}}\nTotal: ₹{{total}} (Cash on Delivery)\nExpected delivery: {{edd}}\n\nDelivering to: {{address}}\nPhone: {{phone}}\n\nPlease check the address and phone number. If anything is wrong, tap Edit address.',
      example: named([['name', 'Riya'], ['order', '#1663'], ['items', 'Snake x 1'], ['total', '399'], ['edd', 'by Thu, 5 Nov'], ['address', 'Flat 5, Sai Residency, Sector 18, Ulwe, Navi Mumbai 410206'], ['phone', '98XXXXXX10']]) },
    FOOT,
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Address is correct' }, { type: 'QUICK_REPLY', text: 'Edit address' }] },
  ],
};
export const ADDRESS_FIX_V1 = {
  name: 'address_fix_v2', language: 'en', category: 'UTILITY', parameter_format: 'NAMED',
  components: [
    { type: 'BODY', text: 'Hi {{name}}, your Ink Kulture order {{order}} is packed and ready to ship, but the delivery address on it is a link or map code instead of a written address, so the courier cannot deliver it.\n\nPlease tap Edit address and type your full address (house no, street, area, landmark). We will send it out as soon as it is updated.',
      example: named([['name', 'Riya'], ['order', '#1663']]) },
    FOOT,
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Edit address' }] },
  ],
};
/* Dec 2026: address incomplete, the customer types the full address back in the chat (no form, no button) */
export const ADDRESS_ASK_V1 = {
  name: 'address_incomplete_v1', language: 'en', category: 'UTILITY', parameter_format: 'NAMED',
  components: [
    { type: 'BODY', text: 'Hi {{name}}, the delivery address on your Ink Kulture order {{order}} is incomplete, so the courier may not be able to deliver it.\n\nPlease reply to this message with your full address: house / flat no, building, street, area, landmark, city and PIN code.',
      example: named([['name', 'Riya'], ['order', '#1663']]) },
    FOOT,
  ],
};
/* v2: numbered variables, so Interakt sends it as-is (no _p copy to wait for); short utility wording approves fast */
export const ADDRESS_ASK_V2 = {
  name: 'address_incomplete_v2', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: 'Hi {{1}}, the delivery address for your order {{2}} is incomplete.\n\nPlease reply here with your full address including house / flat number, street, area, landmark, city and PIN code so we can ship your order.',
      example: { body_text: [['Riya', '#1663']] } },
  ],
};
/* Nov 2026: every order message carries a "Track or cancel order" button to the inkkulture.in track page
   (lib/self-cancel.js trackLink: the button's {{1}} is the signed order key) */
const TRACK_BTN = { type: 'URL', text: 'Track or cancel order', url: 'https://www.inkkulture.in/pages/track?k={{1}}', example: ['https://www.inkkulture.in/pages/track?k=18983563919595.a1b2c3d4e5f6'] };
const withTrack = (t, name) => ({ ...t, name, components: t.components.map((c) => (c.type === 'BUTTONS' ? { ...c, buttons: [...c.buttons, TRACK_BTN] } : c)).concat(t.components.some((c) => c.type === 'BUTTONS') ? [] : [{ type: 'BUTTONS', buttons: [TRACK_BTN] }]) });
export const COD_CONFIRM_V4 = withTrack(COD_CONFIRM_V3, 'cod_order_confirm_v4');
export const COD_PLACED_V3 = withTrack(COD_PLACED_V2, 'cod_order_placed_v3');
export const ORDER_PAID_V2 = {
  name: 'order_paid_v2', language: 'en', category: 'UTILITY', parameter_format: 'NAMED',
  components: [
    { type: 'BODY', text: 'Hi {{name}}, payment received ✅ Your Ink Kulture order {{order}} is confirmed.\n\nDesign: {{items}}\nPaid: ₹{{total}}\nExpected delivery: {{edd}}\n\nWe will send the tracking link as soon as it ships. You can track or cancel the order (before it ships) from the button below.',
      example: named([['name', 'Riya'], ['order', '#1663'], ['items', 'Snake x 1'], ['total', '349'], ['edd', 'by Thu, 5 Nov']]) },
    FOOT,
    { type: 'BUTTONS', buttons: [TRACK_BTN] },
  ],
};
/* Team alerts (lib/pack-alert.js): parcels booked but not packed before the courier comes, and what got packed. */
export const PACK_PENDING_V1 = {
  name: 'ik_pack_pending_v2', language: 'en', category: 'UTILITY', parameter_format: 'NAMED',
  components: [
    { type: 'BODY', text: 'Packing update: {{when}}\n\n{{count}} booked orders are not packed yet: {{orders}}\n\nCourier pickup today: {{pickup}}. Please pack them, stick the labels and keep them ready for pickup.',
      example: named([['when', 'Pickup starts at 12:30'], ['count', '4'], ['orders', '#1951, #1952, #1955, #1960'], ['pickup', '12:30 pm – 6 pm']]) },
    FOOT,
  ],
};
export const PACK_DONE_V1 = {
  name: 'ik_pack_done_v2', language: 'en', category: 'UTILITY', parameter_format: 'NAMED',
  components: [
    { type: 'BODY', text: 'Packed ✅ {{orders}}\n\nPacked today: {{today}}\nStill to pack: {{left}}\n\nThank you, team.',
      example: named([['orders', '#1951, #1952'], ['today', '6'], ['left', '2 (#1955, #1960)']]) },
    FOOT,
  ],
};
/* Abandoned checkout, Nov 2026 (owner's copy idea): the ex joke, worded by the shopper's likely gender (lib/gender.js),
   neutral when the name does not tell. Positional like the other checkout_reminder_* templates: {{1}} name,
   {{2}} items, {{3}} cart link; photo header of the design in the cart. */
const EX_TAIL = '\n\nOrder yahan complete karo: {{3}}\n\n🎁 Buy 1 Get 1 FREE + online payment pe extra discount.\n\nCash on Delivery bhi available.';
const exTpl = (name, middle) => ({
  name, language: 'en', category: 'MARKETING',
  components: [
    { type: 'HEADER', format: 'IMAGE' },
    { type: 'BODY', text: 'Hi {{1}}, {{2}} cart mein chhod ke chale gaye? 💔\n\n' + middle + EX_TAIL, example: { body_text: [['Rahul', 'Snake Tattoo x 1', 'https://www.inkkulture.in/cart']] } },
    { type: 'FOOTER', text: 'Reply STOP to opt out' },
  ],
});
export const ABANDON_EX_M = exTpl('checkout_reminder_ex_m_offer', 'Jaise woh chhod ke chali gayi, waise aap humein mat chhodo.\nPromise: hamara tattoo uss se zyada time tak tikega. 😉');
export const ABANDON_EX_F = exTpl('checkout_reminder_ex_f_offer', 'Jaise woh chhod ke chala gaya, waise aap humein mat chhodo.\nPromise: hamara tattoo uss se zyada time tak tikega. 😉');
export const ABANDON_EX_N = exTpl('checkout_reminder_ex_offer', 'Jo chhod ke gaye, unhe jaane do. Aap humein mat chhodo.\nHamara tattoo 2 hafte tak saath nibhata hai, kuch logon se toh zyada hi. 😉');

/* 15 Dec 2026 (owner's wording): order + address check before packing, and the day-before-delivery note.
   Positional variables, quick replies only (no links). Buttons: lib/wa-oc.js. */
export const ORDER_CONFIRM_V1 = {
  name: 'ik_order_confirm_v1', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: 'Hey {{1}}! 🖤\n\nYour new tattoo is just a few days away!\n\n📦 Order ID: {{2}}\n💵 Pay on delivery: ₹{{3}}\n📍 Address: {{4}}\n\nBefore we pack your tattoo, please confirm that your address is correct and you’ll receive the parcel.\n\nWith love,\nTeam Ink Kulture',
      example: { body_text: [['Riya', '#3120', '399', 'Flat 5, Sai Residency, Sector 18, Ulwe, Navi Mumbai 410206']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirm My Order' }, { type: 'QUICK_REPLY', text: 'Edit Address' }, { type: 'QUICK_REPLY', text: 'Cancel Order' }] },
  ],
};
/* 19 Dec 2026 (owner): urgent, order-status wording (the v1 copy read like marketing, so few tapped Confirm) */
export const ORDER_CONFIRM_V4 = {
  name: 'ik_order_confirm_v4', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: '*Order {{2}} not confirmed yet*\n\nHi {{1}}, tap *Confirm My Order* so we can ship your ₹{{3}} COD order today. Unconfirmed orders are not dispatched.\n\nAddress: {{4}}\n\nTeam Ink Kulture',
      example: { body_text: [['Riya', '#3120', '399', 'Flat 5, Sai Residency, Sector 18, Ulwe, Navi Mumbai 410206']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirm My Order' }, { type: 'QUICK_REPLY', text: 'Cancel Order' }, { ...TRACK_BTN, text: 'Track Your Order' }] },
  ],
};
/* 19 Dec 2026 (owner): 4 h after the order check, a final reminder that names the auto-cancel; 4 h after that the
   order is cancelled (lib/oc-reminder.js ocAutoCancel) and the customer is told, with a link to order again. */
export const ORDER_CONFIRM_FINAL_V1 = {
  name: 'ik_order_confirm_final_v1', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: '*Final reminder: order {{2}}*\n\nHi {{1}}, your ₹{{3}} COD order is still not confirmed. Please tap *Confirm My Order*, otherwise the order will be cancelled automatically in 4 hours.\n\nTeam Ink Kulture',
      example: { body_text: [['Riya', '#3120', '399']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirm My Order' }, { type: 'QUICK_REPLY', text: 'Cancel Order' }, { ...TRACK_BTN, text: 'Track Your Order' }] },
  ],
};
/* 27 Dec 2026 (owner): 8 hours instead of 4 between the final reminder and the auto-cancel */
export const ORDER_CONFIRM_FINAL_V2 = {
  ...ORDER_CONFIRM_FINAL_V1, name: 'ik_order_confirm_final_v2',
  components: ORDER_CONFIRM_FINAL_V1.components.map((c) => (c.type === 'BODY' ? { ...c, text: c.text.replace('in 4 hours', 'in 8 hours') } : c)),
};
export const ORDER_AUTOCANCEL_V1 = {
  name: 'ik_order_autocancel_v1', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: '*Order {{2}} cancelled*\n\nHi {{1}}, your ₹{{3}} COD order was cancelled because it was not confirmed. You can order again anytime. Please make sure to tap *Confirm My Order* on our WhatsApp message next time so we can ship it.\n\nTeam Ink Kulture',
      example: { body_text: [['Riya', '#3120', '399']] } },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Order Again', url: 'https://www.inkkulture.in/' }] },
  ],
};
/* 18 Dec 2026 (owner): the two follow-up questions after a tap, as templates (free text and in-chat buttons are refused
   outside the 24 h window): are you sure you want to cancel, and which day should the courier come. */
export const CANCEL_CHECK_V1 = {
  name: 'ik_cancel_check_v1', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: 'Hi {{1}}, you asked to cancel your Ink Kulture order {{2}}. Please confirm below so we can cancel it, or keep it and we will ship it as planned.',
      example: { body_text: [['Riya', '#3201']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes, cancel it' }, { type: 'QUICK_REPLY', text: 'No, keep my order' }] },
  ],
};
export const PICK_DATE_V1 = {
  name: 'ik_pick_date_v1', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: 'Hi {{1}}, which day should the courier deliver your Ink Kulture order {{2}}? Tap a day below and we will inform the courier.',
      example: { body_text: [['Riya', '#3201']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Tomorrow' }, { type: 'QUICK_REPLY', text: 'Day after tomorrow' }, { type: 'QUICK_REPLY', text: 'In 3 days' }] },
  ],
};
/* 18 Dec 2026 (owner): every reply to a button tap (confirmed, cancelled, re-attempt booked, new delivery date,
   address saved) as a template, since free text is refused outside the 24 h window (lib/whatsapp.js sendText). */
export const ORDER_UPDATE_V1 = {
  name: 'ik_order_update_v1', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: 'Hi {{1}}, here is an update on your Ink Kulture order {{2}}:\n\n{{3}}\n\nReply to this message if you need any help.',
      example: { body_text: [['Riya', '#3201', 'We have asked the courier to deliver your order again tomorrow. Please keep Rs 549 ready.']] } },
  ],
};
/* 18 Dec 2026 (owner): the order check with Confirm / Cancel / Track Your Order (the signed track page, where the
   customer can see the order, change the address and ask the assistant "where is my order"). */
export const ORDER_CONFIRM_V3 = {
  name: 'ik_order_confirm_v3', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: ORDER_CONFIRM_V1.components[0].text, example: ORDER_CONFIRM_V1.components[0].example },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirm My Order' }, { type: 'QUICK_REPLY', text: 'Cancel Order' }, { ...TRACK_BTN, text: 'Track Your Order' }] },
  ],
};
/* 15 Dec 2026 (owner): the order check with the pay-online offer in the same message, short so WhatsApp shows it
   whole. Quick replies only, in the owner's order; "Pay Online & Save 20%" answers in the chat with the
   inkkulture.in pay page (lib/wa-oc.js OC_PAY). 20% = settings.convert.pct (match on). Sent only to plain COD orders
   while the offer is on; the older ik_order_confirm_v1 + separate offer until Meta approves this one. */
export const ORDER_CONFIRM_V2 = {
  name: 'ik_order_confirm_v2', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: 'Hi {{1}}, your Ink Kulture order {{2}} (₹{{3}}, COD) is placed! 🎉\n\n📍 {{4}}\n\nPlease confirm your order so we can ship it. Pay online within 2 hours and save 20%.',
      example: { body_text: [['Riya', '#3120', '399', 'Flat 5, Sai Residency, Sector 18, Ulwe, Navi Mumbai 410206']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirm COD Order' }, { type: 'QUICK_REPLY', text: 'Edit Address' }, { type: 'QUICK_REPLY', text: 'Pay Online & Save 20%' }, { type: 'QUICK_REPLY', text: 'Cancel Order' }] },
  ],
};
/* 15 Dec 2026 (owner): one reminder 4 hours after the order check if the customer has not tapped Confirm
   (lib/oc-reminder.js). Same three buttons, so taps work exactly like the first message. Owner okayed it on
   17 Dec ("hamesha hona chahiye"), so it is in ALL. */
export const ORDER_CONFIRM_REMINDER_V1 = {
  name: 'ik_order_confirm_reminder_v1', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: 'Hey {{1}}! 🖤\n\nYour Ink Kulture order {{2}} (₹{{3}}, pay on delivery) is still waiting for your confirmation.\n\nTap Confirm My Order so we can pack and ship it. If the address needs a change, tap Edit Address.\n\nTeam Ink Kulture',
      example: { body_text: [['Riya', '#3120', '399']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirm My Order' }, { type: 'QUICK_REPLY', text: 'Edit Address' }, { type: 'QUICK_REPLY', text: 'Cancel Order' }] },
  ],
};
export const DT_BUTTONS = { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: "I'll receive it tomorrow" }, { type: 'QUICK_REPLY', text: 'Reschedule for other date' }] };
export const DELIVERY_TOMORROW_V1 = {
  name: 'ik_delivery_tomorrow_v1', language: 'en', category: 'UTILITY',
  components: [
    { type: 'HEADER', format: 'IMAGE' },
    { type: 'BODY', text: 'Hey {{1}}! 👀\n\nRemember that tattoo you ordered? It’s almost yours!\n\nYour Ink Kulture parcel is expected to arrive tomorrow.\n\n💵 Amount payable: ₹{{2}}\n\nPlease keep the payment ready and answer the delivery partner’s call, even if it’s an unknown number.\n\nIf you’re away, someone at home can collect it for you. 🖤',
      example: { body_text: [['Riya', '399']] } },
    DT_BUTTONS,
  ],
};
/* the failed-delivery message without a link: two quick replies instead (no return button) */
export const SHIP_FAILED_V2 = {
  name: 'ship_delivery_failed_v2', language: 'en', category: 'UTILITY',
  components: [
    { type: 'BODY', text: 'Hi {{1}}, the courier could not deliver your Ink Kulture order {{2}} this time.\n\nTap below if you will receive it tomorrow, or pick another date that suits you. Please keep your phone reachable, the delivery partner calls before coming.',
      example: { body_text: [['Riya', '#3120']] } },
    DT_BUTTONS,
  ],
};

/* Wishlist reminder (lib/wishlist.js): the date the shopper picked on the wishlist page, 10 am IST. */
export const WISHLIST_REMINDER_V1 = {
  name: 'ik_wishlist_reminder_v1', language: 'en', category: 'UTILITY', parameter_format: 'NAMED',
  components: [
    { type: 'HEADER', format: 'IMAGE' },
    { type: 'BODY', text: 'Hi! Here is the reminder you set on Ink Kulture today 💜\n\nYour wishlist ({{count}}): {{designs}}\n\nBuy 1 Get 1 Free is on, so the lower-priced design of every two is free. Tap below to open your wishlist and add them to your cart.',
      example: named([['count', '3 designs'], ['designs', 'Spider with Butterfly Wings, Lion, Clock & Roses, God\'s Plan']]) },
    FOOT,
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Open my wishlist', url: 'https://www.inkkulture.in/pages/wishlist?w={{1}}', example: ['https://www.inkkulture.in/pages/wishlist?w=ab12cd34ef'] }] },
  ],
};

export const ALL = [ABANDON_EX_M, ABANDON_EX_F, ABANDON_EX_N, PACK_PENDING_V1, PACK_DONE_V1, COD_CONFIRM_V3, COD_PLACED_V1, SHIP_BOOKED_V1, COD_PLACED_V2, ADDRESS_FIX_V1, COD_CONFIRM_V4, COD_PLACED_V3, ORDER_PAID_V2, ADDRESS_ASK_V1, ADDRESS_ASK_V2, ORDER_CONFIRM_V1, DELIVERY_TOMORROW_V1, SHIP_FAILED_V2, ORDER_CONFIRM_V2, ORDER_CONFIRM_REMINDER_V1, ORDER_CONFIRM_V3, ORDER_UPDATE_V1, CANCEL_CHECK_V1, PICK_DATE_V1, ORDER_CONFIRM_V4, ORDER_CONFIRM_FINAL_V1, ORDER_CONFIRM_FINAL_V2, ORDER_AUTOCANCEL_V1, WISHLIST_REMINDER_V1];
