// Production security behavior: authentication gate, SSRF protection on the
// scraper, rate limiting, health probes, and safe-address classification.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// Configure BEFORE importing the app so config picks these up.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wellness-sec-'));
process.env.APP_PASSWORD = 'correct-horse';
process.env.SESSION_SECRET = '0'.repeat(64);
process.env.LOGIN_RATE_LIMIT_MAX = '5';
// SSRF guard stays ON (default) for this suite.
delete process.env.ALLOW_PRIVATE_HOSTS;

const { default: app } = await import('../server.js');
const { isPrivateAddress } = await import('../lib/safeFetch.js');

let server;
let base;
let authCookie;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  // One shared session cookie so individual tests don't each spend a login
  // attempt against the rate limiter.
  const res = await post('/api/login', { password: 'correct-horse' });
  authCookie = (res.headers.getSetCookie() || []).find((c) => c.startsWith('wd_session=')).split(';')[0];
});

after(() => {
  server.close();
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});

const get = (p, headers = {}) => fetch(`${base}${p}`, { headers });
const post = (p, body, headers = {}) =>
  fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });

test('private/loopback/link-local addresses are classified unsafe', () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.0.1', '169.254.169.254', '::1', 'fc00::1', 'fe80::1']) {
    assert.equal(isPrivateAddress(ip), true, `${ip} should be private`);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34']) {
    assert.equal(isPrivateAddress(ip), false, `${ip} should be public`);
  }
});

test('health probes are open without auth', async () => {
  assert.equal((await get('/healthz')).status, 200);
  assert.equal((await get('/readyz')).status, 200);
});

test('API requires authentication', async () => {
  const res = await get('/api/providers');
  assert.equal(res.status, 401);
});

test('unauthenticated page requests redirect to login', async () => {
  const res = await get('/', {});
  // fetch follows redirects; the final URL should be the login page.
  assert.match(res.url, /\/login$/);
});

test('login flow issues a session cookie that unlocks the API', async () => {
  assert.equal((await post('/api/login', { password: 'wrong' })).status, 401);

  const ok = await post('/api/login', { password: 'correct-horse' });
  assert.equal(ok.status, 200);
  const cookie = (ok.headers.getSetCookie() || []).find((c) => c.startsWith('wd_session='));
  assert.ok(cookie, 'session cookie set');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  const token = cookie.split(';')[0];

  const authed = await get('/api/providers', { cookie: token });
  assert.equal(authed.status, 200);
});

test('SSRF: scraping a private/metadata address is blocked', async () => {
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:9999/', 'http://10.0.0.1/']) {
    const res = await post('/api/providers', { url }, { cookie: authCookie });
    assert.equal(res.status, 500, `expected block for ${url}`);
    const body = await res.json();
    assert.match(body.error, /private|blocked|resolve/i);
  }
});

test('login endpoint is rate limited', async () => {
  let saw429 = false;
  for (let i = 0; i < 10; i++) {
    const res = await post('/api/login', { password: 'nope' });
    if (res.status === 429) {
      saw429 = true;
      assert.ok(res.headers.get('retry-after'), 'Retry-After header present');
      break;
    }
  }
  assert.ok(saw429, 'login rate limit triggered');
});

test('unknown API routes return JSON 404', async () => {
  const res = await get('/api/does-not-exist', { cookie: authCookie });
  assert.equal(res.status, 404);
});
