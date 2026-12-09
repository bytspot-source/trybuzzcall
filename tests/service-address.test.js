'use strict';
// Service address step: trades that go to the customer (plumbing, HVAC, ...) ask "What's the address for the visit?" right
// after the need; SKIP or anything after one re-ask moves on; the address is stored on the lead and booking and shown to the
// owner (buzzes, admin lead/booking views) with a Google Maps directions link; it is masked in logs; STOP is respected;
// shop-location trades skip it and a shop can switch it per line (ASK_SERVICE_ADDRESS). No real SMS: log-only mode.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buzzcall-address-'));
require('dotenv').config = () => ({ parsed: {} });
for (const key of Object.keys(process.env)) {
  if (/^(TWILIO_|STRIPE_|OPENAI_|RESEND_|DATABASE_|BUSINESS_|BILLING_|AUTO_|OUTBOUND_|INSTANT_MISSED_BUZZ|VOICE_|OUTCOMES_|BOOKING_|DEPOSIT_|SLOT_|HOLD_|LEAD_|ASK_)/.test(key)
    || ['RENDER', 'SPILL_DIR', 'REQUIRE_POSTGRES', 'VERTICAL', 'SERVICES', 'BOOKING_LINK', 'FORWARD_TO_PHONE', 'DEMO_MODE', 'LOG_FULL_PHONES', 'SMS_LOG_BODIES',
      'HELP_MESSAGE', 'INACTIVE_MESSAGE', 'INACTIVE_MODE', 'CLIENT_IP_HEADER', 'ADMIN_PASSWORD', 'ADMIN_USERNAME'].includes(key)) delete process.env[key];
}
const SHOP = 'Peach State Plumbing', OWNER = '+14045550100', PASSWORD = 'service-address-test-password-long';
Object.assign(process.env, {
  DATA_DIR: dir, NODE_ENV: 'test', TZ: 'UTC', BUSINESS_TZ: 'UTC', BUSINESS_NAME: SHOP, ADMIN_PASSWORD: PASSWORD,
  OWNER_PHONE: OWNER, TWILIO_PHONE_NUMBER: '+14705550100', PUBLIC_BASE_URL: 'https://shop.example',
  BILLING_ENFORCE: '0', TEXTBACK_COOLDOWN_MINUTES: '0', KEYWORD_REPLIES: 'app', INSTANT_MISSED_BUZZ: '0',
});
const config = require('../src/config');
const store = require('../src/store');
const agent = require('../src/agent');
const booking = require('../src/booking');
const sec = require('../src/security');
const { mapsDirectionsUrl } = require('../src/ui');
const { app, onPaid } = require('../src/server');

let server, BASE;
test.before(async () => { await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); BASE = `http://127.0.0.1:${server.address().port}`; });
test.after(() => { app.locals.resetInstantBuzz(); server.close(); config.clear(); fs.rmSync(dir, { recursive: true, force: true }); });

const form = (p, fields) => fetch(BASE + p, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
const adminHtml = async (p) => (await fetch(BASE + p, { headers: { authorization: `Basic ${Buffer.from(`admin:${PASSWORD}`).toString('base64')}` } })).text();
const smsLog = () => { try { return fs.readFileSync(path.join(dir, 'sms.log'), 'utf8'); } catch { return ''; } };
const quiet = (t) => { const o = console.error, l = console.log; console.error = () => {}; console.log = () => {}; t.after(() => { console.error = o; console.log = l; }); };
let n = 0; const num = () => `+1404555${String(7000 + (n++)).slice(-4)}`;
let msg = 0; const msgSid = () => `SM${String(++msg).padStart(32, '0')}`;
const ADDRESS_Q = 'What\'s the address for the visit? (street and zip, or reply "skip")';
const ADDRESS = '1234 Peach Blossom Ln, Atlanta GA 30309';

function shop(trade = 'plumbing', over = {}) {
  config.clear();
  config.apply({ BUSINESS_NAME: SHOP, BUSINESS_TYPE: trade, BUSINESS_TZ: 'UTC', OWNER_PHONE: OWNER, BUSINESS_DAYS: '0,1,2,3,4,5,6', BUSINESS_HOURS: '00:00-23:59',
    BOOKING_ENABLED: '0', DEPOSIT_ENABLED: '0', ...over });
}
async function say(from, Body) {
  const before = store.db.alerts.length;
  await form('/twilio/sms', { From: from, Body, MessageSid: msgSid() });
  const lead = store.db.leads.find((l) => l.phone === from);
  return { lead, reply: lead && lead.messages.filter((m) => m.dir === 'out').at(-1)?.body, alerts: store.db.alerts.slice(0, store.db.alerts.length - before).map((a) => a.body) };
}
const ownerAlerts = () => store.db.alerts.map((a) => a.body);
const lastAlert = () => store.db.alerts[0].body;

test('trade catalog: address step ON for trades that go to the customer, OFF for shop-location trades', () => {
  const T = require('../src/trades');
  for (const k of ['plumbing', 'hvac', 'electrical', 'handyman', 'cleaning', 'landscaping', 'mobile_detailing']) assert.equal(T.get(k).address, true, k);
  for (const k of ['braiders', 'nails', 'barber', 'catering_bakery', 'tutoring', 'photography', 'pet_grooming', 'other']) assert.ok(!T.get(k).address, k);
  shop('plumbing'); assert.equal(booking.cfg().askAddress, true);
  shop('hvac'); assert.equal(booking.cfg().askAddress, true);
  shop('catering_bakery'); assert.equal(booking.cfg().askAddress, false);
  shop('nails'); assert.equal(booking.cfg().askAddress, false);
  shop('plumbing', { ASK_SERVICE_ADDRESS: '0' }); assert.equal(booking.cfg().askAddress, false, 'a shop can turn it off');
  shop('catering_bakery', { ASK_SERVICE_ADDRESS: '1' }); assert.equal(booking.cfg().askAddress, true, 'a shop can turn it on');
  shop('plumbing', { ASK_SERVICE_ADDRESS: '' }); assert.equal(booking.cfg().askAddress, true, 'blank = trade default');
});

test('plumbing, callback path: need -> address question -> callback window; the owner buzz has the address and a directions link', async (t) => {
  quiet(t); shop('plumbing');
  const p = num();
  await form('/twilio/voice', { From: p, CallSid: `CA${'1'.repeat(32)}` });
  const lead = store.createLead(p);
  lead.messages.push({ dir: 'out', body: agent.firstMessage(lead) });
  assert.equal((await say(p, 'Dana')).reply, `Thanks Dana! ${booking.trade().need}`);
  const q = await say(p, 'water heater is leaking');
  assert.equal(q.reply, ADDRESS_Q);
  assert.equal(q.lead.step, 'address');
  const w = await say(p, ADDRESS);
  assert.equal(w.lead.address, ADDRESS);
  assert.equal(w.lead.step, 'window');
  assert.match(w.reply, /^Got it\. When's a good time for a callback today/);
  const done = await say(p, 'after 3pm');
  assert.equal(done.lead.status, 'done');
  const buzz = lastAlert();
  const link = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(ADDRESS)}`;
  assert.equal(mapsDirectionsUrl(ADDRESS), link);
  assert.match(buzz, /^BUZZ Peach State Plumbing: Dana \(\+1404555\d{4}\) needs: water heater is leaking\. Callback: after 3pm\. Tap to call: \(404\) 555-\d{4}\nAddress: 1234 Peach Blossom Ln, Atlanta GA 30309\nDirections: https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=1234%20Peach%20Blossom%20Ln%2C%20Atlanta%20GA%2030309$/);
  assert.ok(buzz.endsWith(link));
});

test('SKIP, and any reply after one re-ask, moves on; the caller is never stuck; the owner is told when no address was given', async (t) => {
  quiet(t); shop('plumbing');
  // SKIP
  const a = num(); store.createLead(a);
  await say(a, 'Sam'); await say(a, 'clogged drain');
  const skipped = await say(a, 'SKIP');
  assert.equal(skipped.lead.addressSkipped, true); assert.equal(skipped.lead.address, undefined);
  assert.equal(skipped.lead.step, 'window');
  await say(a, 'tomorrow morning');
  assert.match(lastAlert(), /Tap to call: .*\nAddress: not given - ask when you call\.$/);
  assert.doesNotMatch(lastAlert(), /google\.com\/maps/);
  // not an address -> one re-ask -> junk with no substance is dropped, flow continues
  const b = num(); store.createLead(b);
  await say(b, 'Pat'); await say(b, 'no hot water');
  const again = await say(b, 'ok');
  assert.match(again.reply, /^Sorry, I need a street and zip so we can find you, like "123 Main St, 30305"\. Or reply "skip"\.$/);
  assert.equal(again.lead.step, 'address');
  const moved = await say(b, 'thanks');
  assert.equal(moved.lead.step, 'window'); assert.equal(moved.lead.addressSkipped, true); assert.equal(moved.lead.address, undefined);
  // not an address -> one re-ask -> free text with substance is kept as sent (flagged unchecked)
  const c = num(); store.createLead(c);
  await say(c, 'Kim'); await say(c, 'toilet running');
  assert.match((await say(c, 'the blue house by the park')).reply, /^Sorry, I need a street and zip/);
  const kept = await say(c, 'the blue house by the park on Elm');
  assert.equal(kept.lead.address, 'the blue house by the park on Elm'); assert.equal(kept.lead.addressUnchecked, true); assert.equal(kept.lead.step, 'window');
  // light validation: a zip alone, or a house number + street, passes the first time
  for (const ok of ['30309', '55 Oak Ave', '7 N. Pine Rd Decatur']) {
    const d = num(); store.createLead(d);
    await say(d, 'Lee'); await say(d, 'leak under sink');
    const r = await say(d, ok);
    assert.equal(r.lead.address, ok, ok); assert.equal(r.lead.step, 'window', ok); assert.ok(!r.lead.addressAttempts, ok);
  }
  // "callback" at the address step goes straight to the callback window
  const e = num(); store.createLead(e);
  await say(e, 'Jo'); await say(e, 'burst pipe');
  const cb = await say(e, 'callback');
  assert.equal(cb.lead.step, 'window'); assert.match(cb.reply, /good time/);
});

test('booking + deposit: the address is asked before slots, copied to the booking, and shown in the held, booked and paid buzzes', async (t) => {
  quiet(t); shop('plumbing', { BOOKING_ENABLED: '1', DEPOSIT_ENABLED: '1', DEPOSIT_AMOUNT: '30' });
  const p = num(); store.createLead(p);
  await say(p, 'Maria');
  assert.equal((await say(p, 'water heater leak')).reply, ADDRESS_Q, 'asked before any time is offered');
  const slots = await say(p, ADDRESS);
  assert.match(slots.reply, /^Got it\. Next available times:\n1\) /);
  assert.equal(slots.lead.step, 'slot');
  const held = await say(p, '1');
  const b = store.db.bookings.find((x) => x.phone === p);
  assert.ok(b); assert.equal(b.status, 'held'); assert.equal(b.address, ADDRESS);
  assert.ok(held.alerts.some((a) => a.includes('time held') || a.includes('slot held')), 'held buzz sent');
  const heldBuzz = held.alerts.find((a) => /held/.test(a));
  assert.ok(heldBuzz.includes(`\nAddress: ${ADDRESS}\nDirections: ${mapsDirectionsUrl(ADDRESS)}`), heldBuzz);
  await onPaid(b.id);
  const paid = lastAlert();
  assert.match(paid, /BOOKED \+ PAID \$30/);
  assert.ok(paid.endsWith(`\nAddress: ${ADDRESS}\nDirections: ${mapsDirectionsUrl(ADDRESS)}`), paid);
  // deposit text to the customer is unchanged: still the hold + pay link, no address echo needed
  const customerTexts = store.db.leads.find((l) => l.phone === p).messages.filter((m) => m.dir === 'out').map((m) => m.body);
  assert.ok(customerTexts.some((m) => /deposit/.test(m)), 'deposit flow intact');
  // no-deposit booking: the BOOKED buzz carries it too
  shop('plumbing', { BOOKING_ENABLED: '1', DEPOSIT_ENABLED: '0' });
  const q = num(); store.createLead(q);
  await say(q, 'Ray'); await say(q, 'no heat'); await say(q, '88 Elm St, Decatur 30030');
  const booked = await say(q, '1');
  const buzz = booked.alerts.find((a) => /BOOKED/.test(a));
  assert.ok(buzz.includes('\nAddress: 88 Elm St, Decatur 30030\nDirections: https://www.google.com/maps/dir/?api=1&destination=88%20Elm%20St%2C%20Decatur%2030030'), buzz);
  assert.equal(store.db.bookings.find((x) => x.phone === q).address, '88 Elm St, Decatur 30030');
});

test('shop-location trades and shops that turn it off never ask; their buzzes are unchanged', async (t) => {
  quiet(t);
  shop('catering_bakery');
  const a = num(); store.createLead(a);
  await say(a, 'Bea');
  const need = await say(a, 'birthday cake for 20 people on Saturday');
  assert.doesNotMatch(need.reply, /address/i);
  assert.equal(need.lead.step, 'window');
  await say(a, 'tomorrow');
  assert.doesNotMatch(lastAlert(), /Address:|google\.com\/maps/);
  shop('plumbing', { ASK_SERVICE_ADDRESS: '0' });
  const b = num(); store.createLead(b);
  await say(b, 'Cy');
  assert.doesNotMatch((await say(b, 'leaky faucet')).reply, /address for the visit/);
  shop('nails');
  const c = num(); store.createLead(c);
  await say(c, 'Di');
  assert.doesNotMatch((await say(c, '1 gel')).reply, /address for the visit/);
});

test('a resumed conversation re-asks the address question, not the name', () => {
  shop('plumbing');
  const lead = store.createLead(num());
  lead.name = 'Dana'; lead.need = 'leak'; lead.step = 'address';
  assert.equal(agent.firstMessage(lead), `${SHOP}: Let's pick up where we left off. ${ADDRESS_Q}`);
});

test('STOP at the address step opts out: nothing is saved and nothing is asked again', async (t) => {
  quiet(t); shop('plumbing');
  const p = num(); store.createLead(p);
  await say(p, 'Stu'); await say(p, 'leak');
  assert.equal(store.findOpenLead(p).step, 'address');
  const before = ownerAlerts().length;
  await form('/twilio/sms', { From: p, Body: 'STOP', MessageSid: msgSid() });
  assert.equal(store.isOptedOut(p), true);
  const lead = store.db.leads.find((l) => l.phone === p);
  assert.equal(lead.address, undefined); assert.equal(lead.status, 'opted_out');
  const sentAfter = lead.messages.length;
  await form('/twilio/sms', { From: p, Body: ADDRESS, MessageSid: msgSid() });
  assert.equal(lead.address, undefined, 'an opted-out number is not answered or saved');
  assert.equal(lead.messages.length, sentAfter);
  assert.ok(ownerAlerts().length >= before);
});

test('addresses are masked in logs (sms.log and masking helpers), like phone numbers; the owner still gets the full text', async (t) => {
  quiet(t); shop('plumbing');
  const p = num(); store.createLead(p);
  await say(p, 'Lou'); await say(p, 'burst pipe'); await say(p, ADDRESS); await say(p, 'now');
  assert.ok(lastAlert().includes(ADDRESS), 'the alert shown to the owner has the real address');
  const log = smsLog();
  assert.doesNotMatch(log, /Peach Blossom/);
  assert.doesNotMatch(log, /destination=1234|destination=[A-Za-z0-9%]*Peach/);
  assert.match(log, /Address: \[address masked, 30309\]/);
  assert.match(log, /destination=\[address-masked\]/);
  assert.equal(sec.maskAddress(ADDRESS), '[address masked, 30309]');
  assert.equal(sec.maskAddress('55 Oak Ave'), '[address masked]');
  assert.equal(sec.maskAddressText('Hi\nAddress: 55 Oak Ave, 30303\nDirections: https://www.google.com/maps/dir/?api=1&destination=55%20Oak'),
    'Hi\nAddress: [address masked, 30303]\nDirections: https://www.google.com/maps/dir/?api=1&destination=[address-masked]');
});

test('admin: lead and booking views show the address with a Get directions link; markup is stripped on input and escaped on output', async (t) => {
  quiet(t); shop('plumbing', { BOOKING_ENABLED: '1', DEPOSIT_ENABLED: '0' });
  const p = num(); store.createLead(p);
  await say(p, 'Wes'); await say(p, 'no hot water'); await say(p, '9 Birch Rd <b>x</b>, Marietta 30060');
  await say(p, '1');
  const lead = store.db.leads.find((l) => l.phone === p), b = store.db.bookings.find((x) => x.phone === p);
  assert.ok(!/[<>]/.test(lead.address), 'angle brackets never reach storage');
  assert.equal(b.address, lead.address);
  const esc = (x) => x.replace(/&/g, '&amp;');
  const link = esc(mapsDirectionsUrl(lead.address));
  let html = await adminHtml('/admin/legacy');
  assert.ok(html.split(`href="${link}"`).length - 1 >= 2, 'lead row and booking row both link to directions');
  assert.ok(html.includes(`Address: ${lead.address}`));
  assert.match(html, /Get directions/);
  // defence in depth: a hostile stored address (older or imported data) is escaped, never raw markup
  b.address = '"><img src=x onerror=alert(1)>'; lead.address = b.address; store.save();
  html = await adminHtml('/admin/legacy');
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  // a booking and lead without an address render exactly as before (no empty "Address:" line)
  delete b.address; delete lead.address; store.save();
  html = await adminHtml('/admin/legacy');
  assert.doesNotMatch(html, /cell-detail">Address: [^<]*Birch/);
});

test('vendor settings accept only blank, 0 or 1 for ASK_SERVICE_ADDRESS', () => {
  const { validateSettings } = require('../src/vendorRoutes');
  shop('plumbing');
  const base = { BUSINESS_NAME: 'Acme Plumbing' };
  for (const v of ['', '0', '1']) assert.equal(validateSettings({ ...base, ASK_SERVICE_ADDRESS: v }).ASK_SERVICE_ADDRESS, v);
  assert.throws(() => validateSettings({ ...base, ASK_SERVICE_ADDRESS: 'maybe' }), /service address/);
});
