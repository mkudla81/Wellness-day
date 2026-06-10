// End-to-end test: spins up a fixture "spa website" with a service menu,
// staff listing, and a booking form, then drives the full flow —
// scrape → preferences → plan a wellness day → book.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wellness-test-'));
// Fixtures run on 127.0.0.1, so allow private hosts for the SSRF guard.
process.env.ALLOW_PRIVATE_HOSTS = '1';

const FIXTURE_HTML = `<!doctype html>
<html><head><title>Serenity Day Spa | Massage & Facials</title></head>
<body>
  <h1>Serenity Day Spa</h1>
  <a href="/book">Book an appointment</a>
  <a href="https://calendly.com/serenity-spa/intro">Schedule online</a>
  <h2>Our Services</h2>
  <ul>
    <li>Swedish Massage — 60 min — $95</li>
    <li>Deep Tissue Massage — 90 min — $140</li>
    <li>Signature Facial — 50 min — $110</li>
  </ul>
  <div class="team">
    <h3 class="name">Maria Lopez</h3><p>Lead Massage Therapist, LMT</p>
    <h3 class="name">James Chen</h3><p>Esthetician</p>
  </div>
</body></html>`;

const BOOKING_PAGE = `<!doctype html>
<html><head><title>Book - Serenity Day Spa</title></head>
<body>
  <form action="/book/submit" method="POST" id="booking-form">
    <input name="name" placeholder="Your name" />
    <input name="email" type="email" placeholder="Email" />
    <input name="phone" placeholder="Phone" />
    <input name="date" type="date" />
    <textarea name="message"></textarea>
    <button type="submit">Request appointment</button>
  </form>
</body></html>`;

const LOGIN_PAGE = `<!doctype html>
<html><head><title>Sign in - Serenity Day Spa</title></head>
<body>
  <form action="/login" method="POST" id="login-form">
    <input name="email" type="email" placeholder="Email" />
    <input name="password" type="password" placeholder="Password" />
    <button type="submit">Sign in</button>
  </form>
</body></html>`;

const HOME_WITH_LOGIN = FIXTURE_HTML.replace(
  '<a href="/book">Book an appointment</a>',
  '<a href="/login">Sign in</a> <a href="/book">Book an appointment</a>'
);

let fixtureServer;
let fixtureUrl;
let appServer;
let appBase;
let lastBookingSubmission = null;
let lastBookingAuthed = false;

before(async () => {
  fixtureServer = http.createServer((req, res) => {
    const cookie = req.headers.cookie || '';
    if (req.url === '/login' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const form = Object.fromEntries(new URLSearchParams(body));
        if (form.email === 'member@example.com' && form.password === 's3cret') {
          res.writeHead(302, { 'set-cookie': 'session=valid; Path=/', location: '/' });
          res.end();
        } else {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html><body>Invalid email or password. Try again.</body></html>');
        }
      });
      return;
    }
    if (req.url === '/login') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(LOGIN_PAGE);
      return;
    }
    if (req.url === '/book/submit' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        lastBookingSubmission = Object.fromEntries(new URLSearchParams(body));
        lastBookingAuthed = cookie.includes('session=valid');
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body><h1>Thank you! Your request was received.</h1></body></html>');
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url.startsWith('/book')) res.end(BOOKING_PAGE);
    else res.end(HOME_WITH_LOGIN);
  });
  await new Promise((r) => fixtureServer.listen(0, '127.0.0.1', r));
  fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/`;

  const { default: app } = await import('../server.js');
  appServer = app.listen(0, '127.0.0.1');
  await new Promise((r) => appServer.once('listening', r));
  appBase = `http://127.0.0.1:${appServer.address().port}`;
});

after(() => {
  fixtureServer.close();
  appServer.close();
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});

const json = (method, body) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body)
});

test('full flow: scrape, prefer, plan, book', async () => {
  // 1. Save user contact info.
  let res = await fetch(`${appBase}/api/user`, json('PUT', {
    name: 'Pat Doe',
    email: 'pat@example.com',
    phone: '555-0100'
  }));
  assert.equal(res.status, 200);

  // 2. Scrape the fixture provider.
  res = await fetch(`${appBase}/api/providers`, json('POST', { url: fixtureUrl }));
  assert.equal(res.status, 201);
  const provider = await res.json();
  assert.match(provider.name, /Serenity Day Spa/);
  assert.equal(provider.category, 'massage');
  assert.ok(provider.services.length >= 3, `found services: ${provider.services.map((s) => s.name).join(', ')}`);
  const swedish = provider.services.find((s) => /swedish/i.test(s.name));
  assert.ok(swedish, 'Swedish Massage detected');
  assert.equal(swedish.price, 95);
  assert.equal(swedish.duration, 60);
  assert.ok(provider.bookingPaths.some((b) => b.platform === 'calendly'), 'calendly path detected');
  assert.ok(provider.bookingPaths.some((b) => b.url.includes('/book')), 'on-site booking path detected');
  assert.ok(provider.staff.some((s) => s.name === 'Maria Lopez'), 'staff detected');

  // 3. Set preferences.
  const maria = provider.staff.find((s) => s.name === 'Maria Lopez');
  res = await fetch(`${appBase}/api/providers/${provider.id}/preferences`, json('PUT', {
    preferredStaffId: maria.id,
    favoriteServiceIds: [swedish.id],
    notes: 'Light pressure please'
  }));
  assert.equal(res.status, 200);

  // 4. Availability / booking options for a date.
  res = await fetch(`${appBase}/api/providers/${provider.id}/availability?date=2026-07-01`);
  const avail = await res.json();
  assert.ok(avail.slots.length > 0);
  assert.ok(avail.bookingUrl);

  // 5. Plan a wellness day.
  const facial = provider.services.find((s) => /facial/i.test(s.name));
  res = await fetch(`${appBase}/api/wellness-days`, json('POST', {
    date: '2026-07-01',
    items: [
      { providerId: provider.id, serviceId: swedish.id, time: '10:00' },
      { providerId: provider.id, serviceId: facial.id, time: '14:00' }
    ]
  }));
  assert.equal(res.status, 201);
  const day = await res.json();
  assert.equal(day.totalCost, 95 + 110);
  assert.equal(day.items[0].staffName, 'Maria Lopez', 'preferred staff applied');
  assert.equal(day.items[0].time, '10:00');

  // 6. Book it — fixture exposes a plain form, so this should fully confirm.
  res = await fetch(`${appBase}/api/wellness-days/${day.id}/book`, { method: 'POST' });
  const booked = await res.json();
  assert.equal(booked.status, 'booked', JSON.stringify(booked.items, null, 2));
  for (const item of booked.items) assert.equal(item.status, 'confirmed');
  assert.ok(lastBookingSubmission, 'fixture received a booking form submission');
  assert.equal(lastBookingSubmission.email, 'pat@example.com');
  assert.equal(lastBookingSubmission.date, '2026-07-01');
});

test('stored credentials: encrypted, masked, and used to sign in before booking', async () => {
  // Re-scrape so the provider exists in this run's datastore.
  let res = await fetch(`${appBase}/api/providers`, json('POST', { url: fixtureUrl }));
  const provider = res.status === 201
    ? await res.json()
    : (await (await fetch(`${appBase}/api/providers`)).json())[0];

  // Save a provider-scoped login.
  res = await fetch(`${appBase}/api/credentials`, json('POST', {
    providerId: provider.id,
    username: 'member@example.com',
    password: 's3cret',
    notes: 'spa member account'
  }));
  assert.equal(res.status, 201);
  const cred = await res.json();
  assert.equal(cred.hasPassword, true);
  assert.ok(!('password' in cred) && !('secret' in cred), 'password never returned by API');

  // The password is encrypted at rest — it must not appear in db.json.
  const dbRaw = fs.readFileSync(path.join(process.env.DATA_DIR, 'db.json'), 'utf8');
  assert.ok(!dbRaw.includes('s3cret'), 'plaintext password absent from datastore');
  assert.ok(dbRaw.includes('"iv"') && dbRaw.includes('"tag"'), 'credential stored as AES-GCM box');

  // Listing masks the secret.
  const list = await (await fetch(`${appBase}/api/credentials`)).json();
  assert.ok(list.every((c) => !('secret' in c) && c.hasPassword !== undefined));

  // Plan and book — booking should sign in first and carry the session cookie.
  const swedish = provider.services.find((s) => /swedish/i.test(s.name));
  res = await fetch(`${appBase}/api/wellness-days`, json('POST', {
    date: '2026-08-01',
    items: [{ providerId: provider.id, serviceId: swedish.id, time: '11:00' }]
  }));
  const day = await res.json();
  lastBookingAuthed = false;
  res = await fetch(`${appBase}/api/wellness-days/${day.id}/book`, { method: 'POST' });
  const booked = await res.json();
  assert.equal(booked.status, 'booked', JSON.stringify(booked.items, null, 2));
  assert.ok(lastBookingAuthed, 'booking request carried the authenticated session cookie');

  // Rejecting bad credentials: update to a wrong password and confirm no session.
  res = await fetch(`${appBase}/api/credentials/${cred.id}`, json('PUT', { password: 'wrong' }));
  assert.equal(res.status, 200);
  res = await fetch(`${appBase}/api/wellness-days`, json('POST', {
    date: '2026-08-02',
    items: [{ providerId: provider.id, serviceId: swedish.id, time: '11:00' }]
  }));
  const day2 = await res.json();
  lastBookingAuthed = false;
  await fetch(`${appBase}/api/wellness-days/${day2.id}/book`, { method: 'POST' });
  assert.equal(lastBookingAuthed, false, 'rejected login does not produce a session');

  // Cleanup credential.
  res = await fetch(`${appBase}/api/credentials/${cred.id}`, { method: 'DELETE' });
  assert.equal(res.status, 204);
});
