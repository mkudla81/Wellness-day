// Exercises the headless-browser booking driver against local fixture pages
// that mimic a JavaScript-rendered booking flow. Skips automatically if
// Chromium can't launch in this environment.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wellness-browser-'));

const { bookViaBrowser, browserAvailable } = await import('../lib/browser.js');
const CHROMIUM_OK = await browserAvailable();

// A single-page "SPA" booking flow: a native date input, a time-slot button,
// contact fields, and a Confirm button that only confirms once date + time +
// email are present (mirroring how a real widget validates before booking).
const BOOKING_FLOW = `<!doctype html>
<html><head><title>Book</title></head><body>
  <h1>Book your appointment</h1>
  <input type="date" id="date" />
  <button class="time-slot" id="slot" onclick="window.__time=true;this.textContent='10:00 AM ✓'">10:00 AM</button>
  <input type="text" name="first_name" placeholder="First name" />
  <input type="text" name="last_name" placeholder="Last name" />
  <input type="email" name="email" placeholder="Email" />
  <input type="tel" name="phone" placeholder="Phone" />
  <button id="confirm" onclick="tryConfirm()">Confirm</button>
  <div id="result"></div>
  <script>
    function tryConfirm() {
      var d = document.getElementById('date').value;
      var e = document.querySelector('input[type=email]').value;
      if (d && window.__time && e) {
        document.getElementById('result').textContent = 'Your appointment is confirmed! See you on ' + d + '.';
      }
    }
  </script>
</body></html>`;

// A flow that reaches a payment step — the driver must stop, not invent a card.
const PAYMENT_FLOW = `<!doctype html>
<html><head><title>Book</title></head><body>
  <input type="date" id="date" />
  <button class="time-slot" id="slot" onclick="window.__time=true">10:00 AM</button>
  <input type="email" name="email" placeholder="Email" />
  <button id="continue" onclick="document.getElementById('pay').style.display='block'">Continue</button>
  <div id="pay" style="display:none">
    <h2>Payment</h2>
    <label>Card number</label>
    <input name="card" placeholder="Card number" />
    <button>Pay now</button>
  </div>
</body></html>`;

let server;
let base;

before(async () => {
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.url.startsWith('/pay') ? PAYMENT_FLOW : BOOKING_FLOW);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});

const user = { name: 'Pat Doe', email: 'pat@example.com', phone: '555-0100' };
const item = { date: '2026-09-15', time: '10:00', serviceName: 'Swedish Massage' };

test('browser driver confirms a JS-rendered booking flow', { skip: !CHROMIUM_OK && 'Chromium unavailable' }, async () => {
  const result = await bookViaBrowser({ bookingUrl: `${base}/book`, item, user, credential: null, loginUrl: null });
  assert.equal(result.status, 'confirmed', result.message);
  assert.match(result.message, /headless browser/i);
  // A screenshot of the confirmation should have been written and be servable.
  assert.ok(result.screenshot, 'screenshot path returned');
  const file = path.join(process.env.DATA_DIR, result.screenshot.replace(/^\/shots\//, 'shots/'));
  assert.ok(fs.existsSync(file), 'screenshot file written to disk');
});

test('browser driver stops at a payment step without entering card details', { skip: !CHROMIUM_OK && 'Chromium unavailable' }, async () => {
  const result = await bookViaBrowser({ bookingUrl: `${base}/pay`, item, user, credential: null, loginUrl: null });
  assert.equal(result.status, 'action_required', result.message);
  assert.match(result.message, /payment/i);
  assert.ok(result.screenshot, 'screenshot of the payment step returned');
});
