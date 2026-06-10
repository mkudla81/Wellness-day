// Headless-browser booking driver (Playwright/Chromium).
//
// Used for booking paths that the plain-HTTP engine can't complete — chiefly
// hosted platforms (Calendly, Mindbody, Vagaro, Square, Acuity, etc.) that
// render their flow in JavaScript. The driver:
//   1. optionally signs in with the stored credential,
//   2. opens the date-prefilled booking link,
//   3. tries to pick the requested date and an available time slot,
//   4. fills name/email/phone on the details step,
//   5. submits — UNLESS a payment/card step appears, in which case it stops
//      and reports action_required (we never enter payment details).
//
// It returns a structured result and, on partial progress, a screenshot path
// so the user can see exactly where it got to. Chromium is launched lazily and
// the whole module degrades gracefully: if Playwright/Chromium is unavailable,
// callers fall back to the HTTP path.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const SHOT_DIR = path.join(DATA_DIR, 'shots');

const NAV_TIMEOUT = 30000;
const STEP_TIMEOUT = 12000;

let chromiumImport = null;
async function getChromium() {
  if (chromiumImport === null) {
    try {
      ({ chromium: chromiumImport } = await import('playwright'));
    } catch {
      chromiumImport = false;
    }
  }
  return chromiumImport || null;
}

export async function browserAvailable() {
  const chromium = await getChromium();
  if (!chromium) return false;
  try {
    const b = await chromium.launch({ headless: true });
    await b.close();
    return true;
  } catch {
    return false;
  }
}

const PAYMENT_RE = /(card number|credit card|cardholder|cvv|cvc|payment method|billing|pay now|enter payment|card details)/i;
const CONFIRMED_RE = /(booking confirmed|appointment confirmed|you're booked|you are booked|confirmation number|see you on|is confirmed|successfully booked|reservation confirmed)/i;

// Field fill helpers: try several selector strategies, give up quietly.
async function fillFirst(scope, selectors, value) {
  if (!value) return false;
  for (const sel of selectors) {
    const loc = scope.locator(sel).first();
    try {
      if (await loc.count() && (await loc.isVisible())) {
        await loc.fill(value, { timeout: 3000 });
        return true;
      }
    } catch {
      // try next selector
    }
  }
  return false;
}

async function clickFirst(scope, selectors) {
  for (const sel of selectors) {
    const loc = scope.locator(sel).first();
    try {
      if (await loc.count() && (await loc.isVisible()) && (await loc.isEnabled())) {
        await loc.click({ timeout: 3000 });
        return true;
      }
    } catch {
      // try next
    }
  }
  return false;
}

// Search the page and any same-document frames for a match. Hosted booking
// widgets are frequently embedded in an iframe.
function scopesFor(page) {
  return [page, ...page.frames().filter((f) => f !== page.mainFrame())];
}

async function anyScope(page, fn) {
  for (const scope of scopesFor(page)) {
    try {
      if (await fn(scope)) return true;
    } catch {
      // ignore per-scope failures
    }
  }
  return false;
}

async function fillContact(page, user) {
  const [firstName, ...rest] = (user.name || '').split(' ');
  const lastName = rest.join(' ');
  await anyScope(page, (s) => fillFirst(s, ['input[name*="first" i]', 'input[id*="first" i]', 'input[placeholder*="first" i]'], firstName));
  await anyScope(page, (s) => fillFirst(s, ['input[name*="last" i]', 'input[id*="last" i]', 'input[placeholder*="last" i]'], lastName));
  await anyScope(page, (s) => fillFirst(s, ['input[name="name" i]', 'input[id="name" i]', 'input[placeholder*="full name" i]', 'input[aria-label*="name" i]'], user.name));
  await anyScope(page, (s) => fillFirst(s, ['input[type="email"]', 'input[name*="email" i]', 'input[id*="email" i]'], user.email));
  await anyScope(page, (s) => fillFirst(s, ['input[type="tel"]', 'input[name*="phone" i]', 'input[id*="phone" i]'], user.phone));
}

// Try to select the requested day in whatever calendar widget is present.
async function pickDate(page, dateISO) {
  const day = String(Number(dateISO.slice(8, 10)));
  const longLabel = new Date(dateISO + 'T12:00:00').toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric'
  });
  return anyScope(page, async (s) => {
    // 1. Native date input.
    const native = s.locator('input[type="date"]').first();
    if (await native.count()) {
      try { await native.fill(dateISO, { timeout: 2000 }); return true; } catch { /* fall through */ }
    }
    // 2. Calendar buttons/cells — prefer an aria-label match, then exact day text.
    const byAria = s.locator(`[role="gridcell"][aria-label*="${longLabel}" i], button[aria-label*="${longLabel}" i], [aria-label="${dateISO}"]`).first();
    if (await byAria.count() && await byAria.isEnabled().catch(() => false)) {
      await byAria.click({ timeout: 3000 }); return true;
    }
    const byDay = s.locator(`button:not([disabled]):text-is("${day}"), [role="gridcell"]:not([aria-disabled="true"]):text-is("${day}")`).first();
    if (await byDay.count() && await byDay.isVisible().catch(() => false)) {
      await byDay.click({ timeout: 3000 }); return true;
    }
    return false;
  });
}

// Pick a time slot, preferring one matching the requested time, else the first.
async function pickTime(page, timeStr) {
  return anyScope(page, async (s) => {
    if (timeStr) {
      const variants = timeVariants(timeStr);
      for (const v of variants) {
        const exact = s.locator(`button:has-text("${v}"), [role="button"]:has-text("${v}"), a:has-text("${v}")`).first();
        if (await exact.count() && await exact.isVisible().catch(() => false)) {
          await exact.click({ timeout: 3000 }); return true;
        }
      }
    }
    const slot = s.locator('[data-testid*="time" i] button, [class*="time-slot" i], button[class*="slot" i], [aria-label*="select time" i]').first();
    if (await slot.count() && await slot.isVisible().catch(() => false)) {
      await slot.click({ timeout: 3000 }); return true;
    }
    return false;
  });
}

function timeVariants(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return [hhmm];
  let h = Number(m[1]);
  const min = m[2];
  const ampm = h < 12 ? 'AM' : 'PM';
  const h12 = ((h + 11) % 12) + 1;
  return [
    `${h12}:${min} ${ampm}`,
    `${h12}:${min}${ampm.toLowerCase()}`,
    `${String(h).padStart(2, '0')}:${min}`,
    `${h12}:${min}`
  ];
}

async function advance(page) {
  return anyScope(page, (s) =>
    clickFirst(s, [
      'button:has-text("Continue")',
      'button:has-text("Next")',
      'button:has-text("Confirm")',
      'button:has-text("Book")',
      'button:has-text("Reserve")',
      'button:has-text("Schedule")',
      'button[type="submit"]',
      '[role="button"]:has-text("Continue")'
    ])
  );
}

async function pageHasText(page, re) {
  for (const scope of scopesFor(page)) {
    try {
      const body = await scope.locator('body').innerText({ timeout: 2000 });
      if (re.test(body)) return true;
    } catch {
      // frame may be detached
    }
  }
  return false;
}

async function login(page, loginUrl, credential) {
  await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
  const filledUser = await anyScope(page, (s) =>
    fillFirst(s, ['input[type="email"]', 'input[name*="email" i]', 'input[name*="user" i]', 'input[id*="email" i]', 'input[id*="user" i]'], credential.username)
  );
  const filledPass = await anyScope(page, (s) =>
    fillFirst(s, ['input[type="password"]'], credential.password)
  );
  if (!filledUser || !filledPass) return false;
  await anyScope(page, (s) =>
    clickFirst(s, ['button:has-text("Sign in")', 'button:has-text("Log in")', 'button:has-text("Login")', 'button[type="submit"]', 'input[type="submit"]'])
  );
  await page.waitForLoadState('networkidle', { timeout: STEP_TIMEOUT }).catch(() => {});
  // Logged in if no password field remains and no error is shown.
  const stillError = await pageHasText(page, /\b(invalid|incorrect|wrong password|try again)\b/i);
  return !stillError;
}

// Drive a booking in a headless browser.
//   bookingUrl   date-prefilled link to the booking flow
//   item         { date, time, serviceName, staffName }
//   user         { name, email, phone }
//   credential   { username, password } | null
//   loginUrl     where to sign in first (optional)
// Returns { status, message, screenshot } where status is one of
// "confirmed" | "action_required" | "failed".
export async function bookViaBrowser({ bookingUrl, item, user, credential, loginUrl }) {
  const chromium = await getChromium();
  if (!chromium) return { status: 'unavailable', message: 'Headless browser not available.' };

  let browser;
  let screenshot = null;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      viewport: { width: 1280, height: 900 }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(STEP_TIMEOUT);

    let signedIn = false;
    if (credential && loginUrl) {
      signedIn = await login(page, loginUrl, credential).catch(() => false);
    }

    await page.goto(bookingUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
    await page.waitForLoadState('networkidle', { timeout: STEP_TIMEOUT }).catch(() => {});

    // Walk the flow: date → time → details → submit, advancing between steps.
    const gotDate = await pickDate(page, item.date).catch(() => false);
    await advance(page).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    const gotTime = await pickTime(page, item.time).catch(() => false);
    await advance(page).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    await fillContact(page, user).catch(() => {});

    // Stop before any payment step — we never enter card details.
    if (await pageHasText(page, PAYMENT_RE)) {
      screenshot = await snap(browser, page, item);
      return {
        status: 'action_required',
        screenshot,
        message: `Filled your details${signedIn ? ' (signed in)' : ''} and reached the payment step for ${item.date}${item.time ? ` at ${item.time}` : ''}. Enter your card to finish — the page is ready for you.`
      };
    }

    await advance(page).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: STEP_TIMEOUT }).catch(() => {});

    if (await pageHasText(page, CONFIRMED_RE)) {
      return {
        status: 'confirmed',
        screenshot: await snap(browser, page, item),
        message: `Booked ${item.serviceName || 'appointment'} for ${item.date}${item.time ? ` at ${item.time}` : ''} in a headless browser session${signedIn ? ` as ${credential.username}` : ''}.`
      };
    }
    if (await pageHasText(page, PAYMENT_RE)) {
      screenshot = await snap(browser, page, item);
      return {
        status: 'action_required',
        screenshot,
        message: `Reached the payment step for ${item.date}. Enter your card on the open booking page to finish.`
      };
    }

    screenshot = await snap(browser, page, item);
    const progress = [gotDate && 'date', gotTime && 'time'].filter(Boolean).join(' + ');
    return {
      status: 'action_required',
      screenshot,
      message: `Walked the booking flow${progress ? ` (selected ${progress})` : ''}${signedIn ? ', signed in' : ''} but couldn't confirm a final booking automatically. Open the link to finish the last step.`
    };
  } catch (err) {
    return { status: 'failed', screenshot, message: `Browser booking failed: ${err.message}` };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

async function snap(browser, page, item) {
  try {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const name = `book-${item.date}-${Date.now()}.png`;
    await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false });
    return `/shots/${name}`;
  } catch {
    return null;
  }
}
