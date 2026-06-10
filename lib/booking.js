// Booking engine: executes a wellness-day itinerary item against the
// provider's previously-scraped booking path.
//
// Strategy, in order of preference:
//   1. If the user stored credentials for this provider/site, sign in first
//      (plain HTML login form) and carry the session cookies forward.
//   2. If the booking page exposes a plain HTML form (no JS required), submit
//      it directly with the user's saved contact details → status "confirmed".
//   3. Otherwise build a date-prefilled deep link for the recognized platform
//      and return it → status "action_required" (one click left for the user;
//      hosted booking systems require an interactive session and often a
//      payment card, which we never fabricate).
//   4. If the booking path is unreachable → status "failed" with the reason.
import * as cheerio from 'cheerio';
import { deepLinkForDate } from './scraper.js';
import { bookViaBrowser } from './browser.js';
import { assertPublicUrl } from './safeFetch.js';

const USER_AGENT = 'Mozilla/5.0 (compatible; WellnessDayBot/1.0; personal booking assistant)';
const TIMEOUT_MS = 15000;

const FIELD_MAP = [
  { re: /\b(name|full[_-]?name|your[_-]?name)\b/i, key: 'name' },
  { re: /\b(first[_-]?name)\b/i, key: 'firstName' },
  { re: /\b(last[_-]?name|surname)\b/i, key: 'lastName' },
  { re: /\b(e?mail)\b/i, key: 'email' },
  { re: /\b(phone|tel|mobile)\b/i, key: 'phone' },
  { re: /\b(date|appt[_-]?date|appointment[_-]?date)\b/i, key: 'date' },
  { re: /\b(time|appt[_-]?time|appointment[_-]?time)\b/i, key: 'time' },
  { re: /\b(service|treatment)\b/i, key: 'service' },
  { re: /\b(message|notes?|comments?|details)\b/i, key: 'notes' }
];

function valuesFor(user, item) {
  const [firstName, ...rest] = (user.name || '').split(' ');
  return {
    name: user.name || '',
    firstName: firstName || '',
    lastName: rest.join(' '),
    email: user.email || '',
    phone: user.phone || '',
    date: item.date,
    time: item.time || '',
    service: item.serviceName || '',
    notes: `Requesting ${item.serviceName || 'an appointment'} on ${item.date}${item.time ? ` at ${item.time}` : ''}${item.staffName ? ` with ${item.staffName}` : ''}. Booked via Wellness Day planner.`
  };
}

// ---------- cookie-jar fetch (manual redirects so Set-Cookie is captured) ----------

function jarHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function absorbCookies(jar, res) {
  for (const line of res.headers.getSetCookie?.() || []) {
    const [pair] = line.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

async function fetchWithJar(url, jar, opts = {}) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    await assertPublicUrl(current);
    const res = await fetch(current, {
      ...opts,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml',
        ...(jar.size ? { cookie: jarHeader(jar) } : {}),
        ...opts.headers
      }
    });
    absorbCookies(jar, res);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      current = new URL(loc, current).href;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && opts.method === 'POST')) {
        opts = { ...opts, method: 'GET', body: undefined };
      }
      continue;
    }
    return res;
  }
  throw new Error('Too many redirects');
}

async function fetchHtml(url, jar) {
  const res = await fetchWithJar(url, jar);
  if (res.status >= 400) throw new Error(`Fetch failed: HTTP ${res.status} for ${url}`);
  return { html: await res.text(), finalUrl: res.url || url };
}

// ---------- login with stored credentials ----------

function findLoginForm($, pageUrl) {
  let found = null;
  $('form').each((_, el) => {
    if (found) return;
    const $form = $(el);
    const $pass = $form.find('input[type="password"]').first();
    if (!$pass.length || !$pass.attr('name')) return;
    // Registration/reset forms also have password fields — skip multi-password
    // forms and anything that smells like signup.
    if ($form.find('input[type="password"]').length > 1) return;
    const blob = `${$form.attr('action') || ''} ${$form.attr('id') || ''} ${$form.attr('class') || ''}`;
    if (/\b(register|signup|sign-up|reset|forgot)\b/i.test(blob)) return;
    let userField = null;
    $form.find('input').each((_, inp) => {
      const $inp = $(inp);
      const type = ($inp.attr('type') || 'text').toLowerCase();
      const name = $inp.attr('name');
      if (!name || userField) return;
      if (type === 'email') userField = name;
      else if (type === 'text' && /\b(user|email|login|account)\b/i.test(`${name} ${$inp.attr('id') || ''} ${$inp.attr('placeholder') || ''}`)) {
        userField = name;
      }
    });
    if (!userField) return;
    const hidden = {};
    $form.find('input[type="hidden"]').each((_, inp) => {
      const name = $(inp).attr('name');
      if (name) hidden[name] = $(inp).attr('value') || '';
    });
    let action;
    try {
      action = new URL($form.attr('action') || '', pageUrl).href;
    } catch {
      return;
    }
    found = {
      action,
      method: ($form.attr('method') || 'POST').toUpperCase(),
      userField,
      passField: $pass.attr('name'),
      hidden
    };
  });
  return found;
}

const COMMON_LOGIN_PATHS = ['/login', '/signin', '/sign-in', '/account/login', '/my-account', '/account', '/patient-portal', '/portal'];

// Establish a signed-in session on the booking site using stored credentials.
// Returns { jar, loggedIn, detail }.
export async function establishSession(siteUrl, credential) {
  const jar = new Map();
  if (!credential) return { jar, loggedIn: false, detail: null };

  const origin = new URL(siteUrl).origin;
  const candidates = [];
  try {
    const { html, finalUrl } = await fetchHtml(siteUrl, jar);
    const $ = cheerio.load(html);
    // The page we landed on may itself be the login page.
    candidates.push(finalUrl);
    $('a[href]').each((_, el) => {
      const label = `${$(el).text()} ${$(el).attr('href')}`;
      if (/\b(log ?in|sign ?in|my account|portal)\b/i.test(label)) {
        try {
          candidates.push(new URL($(el).attr('href'), finalUrl).href);
        } catch {
          // ignore malformed hrefs
        }
      }
    });
  } catch {
    // Site root unreachable — still try the conventional paths below.
  }
  for (const p of COMMON_LOGIN_PATHS) candidates.push(origin + p);

  const tried = new Set();
  for (const candidate of candidates) {
    if (tried.has(candidate) || tried.size >= 6) continue;
    tried.add(candidate);
    let form;
    let pageUrl;
    try {
      const { html, finalUrl } = await fetchHtml(candidate, jar);
      pageUrl = finalUrl;
      form = findLoginForm(cheerio.load(html), finalUrl);
    } catch {
      continue;
    }
    if (!form) continue;

    const body = new URLSearchParams(form.hidden);
    body.set(form.userField, credential.username);
    body.set(form.passField, credential.password);
    let res;
    try {
      res = await fetchWithJar(form.action, jar, {
        method: form.method,
        headers: { 'content-type': 'application/x-www-form-urlencoded', referer: pageUrl },
        body: body.toString()
      });
    } catch (err) {
      return { jar, loggedIn: false, detail: `Login attempt failed: ${err.message}` };
    }
    const text = (await res.text()).slice(0, 4000);
    const rejected = res.status >= 400 || /\b(invalid|incorrect|wrong password|doesn.t match|try again|failed)\b/i.test(text);
    if (!rejected && jar.size > 0) {
      return { jar, loggedIn: true, detail: `Signed in as ${credential.username}.` };
    }
    return {
      jar: new Map(),
      loggedIn: false,
      detail: `The site rejected the stored login for ${credential.username} — check the credentials.`
    };
  }
  return { jar, loggedIn: false, detail: 'No sign-in form found to use the stored credentials on.' };
}

// ---------- booking-form detection & submission ----------

function findBookingForm($, pageUrl) {
  let found = null;
  $('form').each((_, el) => {
    if (found) return;
    const $form = $(el);
    const inputs = $form.find('input, textarea, select');
    if (inputs.length < 2) return;
    const formBlob = ($form.attr('action') || '') + ' ' + ($form.attr('id') || '') + ' ' + ($form.attr('class') || '') + ' ' + $form.text();
    // Must look booking/contact related and must not be a search/login/newsletter form.
    if (!/\b(book|appointment|schedul|reserv|contact|request)\b/i.test(formBlob)) return;
    if (/\b(login|password|search|newsletter|subscribe)\b/i.test(formBlob)) return;

    const fields = {};
    let mapped = 0;
    inputs.each((_, inp) => {
      const $inp = $(inp);
      const id = $inp.attr('name');
      if (!id) return;
      const type = ($inp.attr('type') || '').toLowerCase();
      if (['submit', 'button', 'file', 'image', 'reset'].includes(type)) return;
      const blob = `${id} ${$inp.attr('id') || ''} ${$inp.attr('placeholder') || ''} ${$inp.attr('aria-label') || ''}`;
      const map = FIELD_MAP.find((m) => m.re.test(blob));
      if (map) {
        fields[id] = map.key;
        mapped++;
      } else if (type === 'hidden') {
        fields[id] = { literal: $inp.attr('value') || '' };
      }
    });
    // Need at least an email/phone plus one other mapped field to be useful.
    const mappedKeys = Object.values(fields).filter((v) => typeof v === 'string');
    if (mapped >= 2 && mappedKeys.some((k) => k === 'email' || k === 'phone')) {
      let action;
      try {
        action = new URL($form.attr('action') || '', pageUrl).href;
      } catch {
        return;
      }
      found = { action, method: ($form.attr('method') || 'POST').toUpperCase(), fields };
    }
  });
  return found;
}

async function submitForm(form, user, item, jar) {
  const vals = valuesFor(user, item);
  const body = new URLSearchParams();
  for (const [name, mapping] of Object.entries(form.fields)) {
    if (typeof mapping === 'string') body.set(name, vals[mapping] ?? '');
    else body.set(name, mapping.literal);
  }
  let url = form.action;
  const opts = { method: form.method, headers: {} };
  if (form.method === 'GET') {
    url += (url.includes('?') ? '&' : '?') + body.toString();
  } else {
    opts.headers['content-type'] = 'application/x-www-form-urlencoded';
    opts.body = body.toString();
  }
  const res = await fetchWithJar(url, jar, opts);
  if (res.status >= 400) throw new Error(`Form submission returned HTTP ${res.status}`);
  const text = (await res.text()).slice(0, 4000);
  const success = /\b(thank|confirm|received|success|we.ll be in touch|got your)\b/i.test(text);
  return { success, status: res.status };
}

// ---------- main entry ----------

// Book a single itinerary item. `credential` is the decrypted credential for
// this provider/site (or null). `opts.useBrowser` (default true) enables the
// headless-browser driver for interactive booking platforms.
// Returns { status, bookingUrl, message, screenshot? }.
// status: "confirmed" | "action_required" | "failed"
export async function bookItem(provider, item, user, credential = null, opts = {}) {
  const useBrowser = opts.useBrowser !== false;
  const paths = provider.bookingPaths || [];
  if (paths.length === 0) {
    return {
      status: 'failed',
      bookingUrl: provider.url,
      message: 'No booking path saved for this provider. Re-scrape or add one manually.'
    };
  }

  const best = paths.find((p) => p.platform) || paths[0];
  const deepLink = deepLinkForDate(best, item.date);

  // Sign in first when the user stored credentials for this provider/site.
  const session = await establishSession(provider.url, credential);
  const loginNote = session.detail ? ` ${session.detail}` : '';

  // Attempt 1: direct form submission on a static booking/contact page.
  // Only try same-origin paths — posting to hosted platforms without a
  // browser session won't produce a real booking.
  const formCandidates = paths.filter((p) => {
    try {
      return new URL(p.url).origin === new URL(provider.url).origin;
    } catch {
      return false;
    }
  });
  for (const candidate of formCandidates.slice(0, 3)) {
    try {
      const { html, finalUrl } = await fetchHtml(candidate.url, session.jar);
      const form = findBookingForm(cheerio.load(html), finalUrl);
      if (!form) continue;
      const result = await submitForm(form, user, item, session.jar);
      if (result.success) {
        return {
          status: 'confirmed',
          bookingUrl: candidate.url,
          message: `Booking request submitted to ${provider.name} via their site’s booking form for ${item.date}${item.time ? ` at ${item.time}` : ''}.${session.loggedIn ? loginNote : ''} The provider will confirm by ${user.email ? 'email' : 'phone'}.`
        };
      }
      return {
        status: 'action_required',
        bookingUrl: deepLink,
        message: `Submitted the booking form but couldn’t verify acceptance (HTTP ${result.status}).${loginNote} Confirm directly via the booking link.`
      };
    } catch {
      // Try the next candidate path, then fall through to the deep link.
    }
  }

  // Attempt 2: drive the interactive booking flow in a headless browser.
  // Best for hosted platforms (Calendly, Mindbody, Square, etc.) that render
  // their booking flow in JavaScript and can't be completed over plain HTTP.
  if (useBrowser) {
    let loginUrl = null;
    if (credential) {
      try {
        loginUrl = new URL(best.url).origin;
      } catch {
        loginUrl = provider.url;
      }
    }
    const browserResult = await bookViaBrowser({
      bookingUrl: deepLink,
      item,
      user,
      credential,
      loginUrl
    });
    if (browserResult.status === 'confirmed' || browserResult.status === 'action_required') {
      return {
        status: browserResult.status,
        bookingUrl: deepLink,
        screenshot: browserResult.screenshot || null,
        message: `${browserResult.message}${best.platform ? ` (${best.platform})` : ''}`
      };
    }
    // status "failed" or "unavailable" → fall through to the deep-link handoff.
  }

  // Attempt 3: hand off a date-prefilled deep link on the booking platform.
  try {
    const res = await fetchWithJar(best.url, session.jar);
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    return {
      status: 'failed',
      bookingUrl: deepLink,
      message: `Booking path unreachable (${err.message}). Try again later or update the provider’s booking link.`
    };
  }
  const platformNote = best.platform ? ` on ${best.platform}` : '';
  const credNote = credential
    ? session.loggedIn
      ? ` Your stored login (${credential.username}) is active for this session.`
      : ` Your stored ${best.platform || 'site'} login (${credential.username}) is on file — sign in with it to finish.${session.detail && !session.loggedIn ? ` Note: ${session.detail}` : ''}`
    : '';
  return {
    status: 'action_required',
    bookingUrl: deepLink,
    message: `${provider.name} books through an interactive system${platformNote} that requires a live session (and usually payment) to finalize. The link is pre-filled for ${item.date} — finish with one click.${credNote}`
  };
}
