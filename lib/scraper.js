// Best-effort scraper for provider websites: discovers booking paths,
// services with prices, and individual staff/practitioners. Results are
// editable in the UI, so extraction favors recall over precision.
import * as cheerio from 'cheerio';

const FETCH_TIMEOUT_MS = 15000;
const USER_AGENT =
  'Mozilla/5.0 (compatible; WellnessDayBot/1.0; personal booking assistant)';

// Hosted booking platforms we recognize. `platform` is used later by the
// booking engine to build date-prefilled deep links.
export const KNOWN_PLATFORMS = [
  { platform: 'calendly', pattern: /calendly\.com/i },
  { platform: 'acuity', pattern: /(acuityscheduling\.com|squarespacescheduling\.com|app\.squarespacescheduling)/i },
  { platform: 'square', pattern: /(squareup\.com\/appointments|square\.site|book\.squareup)/i },
  { platform: 'mindbody', pattern: /(mindbodyonline\.com|clients\.mindbody|widgets\.mindbody)/i },
  { platform: 'vagaro', pattern: /vagaro\.com/i },
  { platform: 'booksy', pattern: /booksy\.com/i },
  { platform: 'fresha', pattern: /fresha\.com/i },
  { platform: 'styleseat', pattern: /styleseat\.com/i },
  { platform: 'zocdoc', pattern: /zocdoc\.com/i },
  { platform: 'janeapp', pattern: /janeapp\.com/i },
  { platform: 'simplepractice', pattern: /simplepractice\.com/i },
  { platform: 'setmore', pattern: /setmore\.com/i },
  { platform: 'schedulicity', pattern: /schedulicity\.com/i },
  { platform: 'glossgenius', pattern: /glossgenius\.com/i },
  { platform: 'massagebook', pattern: /massagebook\.com/i },
  { platform: 'mangomint', pattern: /mangomint\.com/i },
  { platform: 'boulevard', pattern: /(joinblvd\.com|blvd\.co)/i },
  { platform: 'tebra', pattern: /(tebra\.com|patientpop\.com)/i },
  { platform: 'solv', pattern: /solvhealth\.com/i }
];

const BOOKING_LINK_RE = /\b(book|booking|appointment|schedule|scheduling|reserve|reservation|availability)\b/i;

const CATEGORY_KEYWORDS = [
  { category: 'massage', re: /\b(massage|bodywork|reflexology)\b/i },
  { category: 'hair & grooming', re: /\b(salon|barber|hair|grooming|blowout)\b/i },
  { category: 'nails', re: /\b(nail|manicure|pedicure)\b/i },
  { category: 'skincare & spa', re: /\b(spa|facial|esthetic|aesthetic|skincare|wax)\b/i },
  { category: 'healthcare', re: /\b(clinic|medical|doctor|dental|dentist|chiropract|physical therapy|physio|acupunctur|dermatolog|optometr|wellness center)\b/i },
  { category: 'fitness & mind-body', re: /\b(yoga|pilates|fitness|meditation|sauna|cryo|float)\b/i }
];

const STAFF_TITLE_RE =
  /\b(LMT|RMT|DDS|DMD|MD|DO|DC|PT|DPT|LAc|RN|NP|PA-C|Esthetician|Aesthetician|Stylist|Barber|Therapist|Massage Therapist|Colorist|Nail Tech(?:nician)?|Acupuncturist|Trainer|Instructor)\b/i;

export function detectPlatform(url) {
  for (const { platform, pattern } of KNOWN_PLATFORMS) {
    if (pattern.test(url)) return platform;
  }
  return null;
}

export async function fetchPage(url) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' }
  });
  if (!res.ok) throw new Error(`Fetch failed: HTTP ${res.status} for ${url}`);
  const type = res.headers.get('content-type') || '';
  if (!type.includes('html') && !type.includes('text')) {
    throw new Error(`Not an HTML page (${type})`);
  }
  return { html: await res.text(), finalUrl: res.url || url };
}

function absolutize(href, baseUrl) {
  try {
    return new URL(href, baseUrl).href;
  } catch {
    return null;
  }
}

function cleanText(s) {
  return (s || '').replace(/\s+/g, ' ').trim();
}

function extractName($, url) {
  const candidates = [
    $('meta[property="og:site_name"]').attr('content'),
    $('meta[property="og:title"]').attr('content'),
    $('title').first().text(),
    $('h1').first().text()
  ];
  for (const c of candidates) {
    const t = cleanText(c);
    if (t) return t.split(/\s*[|\-–—•·]\s+/)[0].trim() || t;
  }
  return new URL(url).hostname.replace(/^www\./, '');
}

function guessCategory(text) {
  for (const { category, re } of CATEGORY_KEYWORDS) {
    if (re.test(text)) return category;
  }
  return 'other';
}

function extractBookingPaths($, baseUrl) {
  const seen = new Map();
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    const label = cleanText($(el).text()) || cleanText($(el).attr('aria-label'));
    const abs = absolutize(href, baseUrl);
    if (!abs || !/^https?:/i.test(abs)) return;
    const platform = detectPlatform(abs);
    const looksLikeBooking = platform || BOOKING_LINK_RE.test(href) || BOOKING_LINK_RE.test(label);
    if (!looksLikeBooking) return;
    // Skip obvious non-booking pages that contain the keywords.
    if (/\b(facebook|instagram|twitter|blog|news|careers?)\b/i.test(abs)) return;
    if (!seen.has(abs)) {
      seen.set(abs, { url: abs, label: label || 'Booking link', platform });
    }
  });
  // Embedded booking widgets (iframes) are often the real booking path.
  $('iframe[src]').each((_, el) => {
    const abs = absolutize($(el).attr('src'), baseUrl);
    if (!abs) return;
    const platform = detectPlatform(abs);
    if (platform && !seen.has(abs)) {
      seen.set(abs, { url: abs, label: `Embedded ${platform} widget`, platform });
    }
  });
  const paths = [...seen.values()];
  // Known platforms first — they're the most actionable booking paths.
  paths.sort((a, b) => (b.platform ? 1 : 0) - (a.platform ? 1 : 0));
  return paths.slice(0, 12);
}

const PRICE_RE = /(?:\$|USD\s?)\s?(\d{1,4}(?:\.\d{2})?)/;
const DURATION_RE = /(\d{1,3})\s*(?:min(?:ute)?s?|mins)\b|(\d{1,2}(?:\.\d)?)\s*(?:hour|hr)s?\b/i;

function extractServices($) {
  const services = new Map();

  const consider = (label, context) => {
    label = cleanText(label);
    if (!label || label.length < 3 || label.length > 90) return;
    const blob = `${label} ${context}`;
    const priceMatch = blob.match(PRICE_RE);
    if (!priceMatch) return;
    // Reject labels that are just prices/numbers or generic words.
    const name = cleanText(label.replace(PRICE_RE, '').replace(/[•|–—-]\s*$/, ''));
    if (!name || name.length < 3 || /^\d+[\d\s.]*$/.test(name)) return;
    if (/\b(shipping|cart|subtotal|total|tax|gift card|donation)\b/i.test(name)) return;
    const durMatch = blob.match(DURATION_RE);
    let duration = null;
    if (durMatch) duration = durMatch[1] ? Number(durMatch[1]) : Math.round(Number(durMatch[2]) * 60);
    const key = name.toLowerCase();
    if (!services.has(key)) {
      services.set(key, { name, price: Number(priceMatch[1]), duration });
    }
  };

  // Pattern 1: structural menus — list items / table rows / cards mentioning a price.
  $('li, tr, dt, .service, [class*="service"], [class*="menu-item"], [class*="pricing"], [class*="price-item"]').each((_, el) => {
    const text = cleanText($(el).clone().children('ul,ol,table').remove().end().text());
    if (text.length > 200 || !PRICE_RE.test(text)) return;
    consider(text, '');
  });

  // Pattern 2: heading followed by nearby price text.
  $('h2, h3, h4, h5, strong, b').each((_, el) => {
    const label = cleanText($(el).text());
    if (!label || PRICE_RE.test(label)) return;
    const ctx = cleanText($(el).parent().text()).slice(0, 220);
    if (PRICE_RE.test(ctx)) consider(`${label} ${ctx.match(PRICE_RE)[0]}`, ctx);
  });

  return [...services.values()].slice(0, 40);
}

function extractStaff($) {
  const staff = new Map();
  const NAME_RE = /^(?:Dr\.?\s+)?[A-Z][a-zA-Z'’.-]+(?:\s+[A-Z][a-zA-Z'’.-]+){1,2}(?:,?\s+(?:LMT|RMT|DDS|DMD|MD|DO|DC|PT|DPT|LAc|RN|NP|PA-C))?$/;

  $('[class*="team"], [class*="staff"], [class*="therapist"], [class*="stylist"], [class*="provider"], [class*="doctor"], [class*="member"]').each((_, el) => {
    $(el)
      .find('h2, h3, h4, h5, strong, [class*="name"]')
      .each((_, nameEl) => {
        const name = cleanText($(nameEl).text());
        if (!NAME_RE.test(name) || name.split(' ').length > 4) return;
        const ctx = cleanText($(nameEl).parent().text()).slice(0, 200);
        const titleMatch = ctx.match(STAFF_TITLE_RE);
        const key = name.toLowerCase();
        if (!staff.has(key)) {
          staff.set(key, { name, role: titleMatch ? titleMatch[0] : '' });
        }
      });
  });

  return [...staff.values()].slice(0, 25);
}

// Scrape a provider's site. Follows the most promising booking link one hop
// deep (booking pages usually hold the real service menu and staff list).
export async function scrapeProvider(url) {
  const { html, finalUrl } = await fetchPage(url);
  const $ = cheerio.load(html);
  const pageText = cleanText($('body').text()).slice(0, 5000);

  const result = {
    url: finalUrl,
    name: extractName($, finalUrl),
    category: guessCategory(`${$('title').text()} ${$('meta[name="description"]').attr('content') || ''} ${pageText.slice(0, 1500)}`),
    bookingPaths: extractBookingPaths($, finalUrl),
    services: extractServices($),
    staff: extractStaff($),
    scrapedAt: new Date().toISOString(),
    scrapeNotes: []
  };

  // One-hop follow into the top booking path for richer data.
  const followTarget =
    result.bookingPaths.find((p) => p.platform) ||
    result.bookingPaths.find((p) => new URL(p.url).origin === new URL(finalUrl).origin);
  if (followTarget && followTarget.url !== finalUrl) {
    try {
      const sub = await fetchPage(followTarget.url);
      const $$ = cheerio.load(sub.html);
      const moreServices = extractServices($$);
      const moreStaff = extractStaff($$);
      const known = new Set(result.services.map((s) => s.name.toLowerCase()));
      for (const s of moreServices) {
        if (!known.has(s.name.toLowerCase())) result.services.push(s);
      }
      const knownStaff = new Set(result.staff.map((s) => s.name.toLowerCase()));
      for (const s of moreStaff) {
        if (!knownStaff.has(s.name.toLowerCase())) result.staff.push(s);
      }
      for (const p of extractBookingPaths($$, sub.finalUrl)) {
        if (!result.bookingPaths.some((b) => b.url === p.url)) result.bookingPaths.push(p);
      }
      result.scrapeNotes.push(`Followed booking path ${followTarget.url} for additional detail.`);
    } catch (err) {
      result.scrapeNotes.push(`Could not follow booking path ${followTarget.url}: ${err.message}`);
    }
  }

  if (result.bookingPaths.length === 0) {
    result.scrapeNotes.push('No booking link detected — add one manually on the provider card.');
  }
  if (result.services.length === 0) {
    result.scrapeNotes.push('No priced services detected — the menu may be rendered with JavaScript. Add services manually.');
  }
  return result;
}

// Best-effort availability lookup for a provider on a given date. Hosted
// booking systems render slots client-side, so this returns standard
// appointment-hour slots plus a date-prefilled deep link to verify on.
export function availabilityForDate(provider, dateISO) {
  const best = (provider.bookingPaths || []).find((p) => p.platform) || (provider.bookingPaths || [])[0];
  const slots = [];
  for (let h = 9; h <= 17; h++) {
    slots.push(`${String(h).padStart(2, '0')}:00`);
    if (h !== 17) slots.push(`${String(h).padStart(2, '0')}:30`);
  }
  return {
    date: dateISO,
    slots,
    source: best ? 'estimated' : 'none',
    bookingUrl: best ? deepLinkForDate(best, dateISO) : null,
    note: best
      ? 'Times shown are standard appointment hours; exact openings are confirmed during booking via the provider’s booking path.'
      : 'No booking path saved for this provider yet.'
  };
}

// Build a date-prefilled URL for platforms that support deep links.
export function deepLinkForDate(bookingPath, dateISO) {
  const { url, platform } = bookingPath;
  try {
    const u = new URL(url);
    switch (platform) {
      case 'calendly':
        u.searchParams.set('month', dateISO.slice(0, 7));
        u.searchParams.set('date', dateISO);
        return u.href;
      case 'acuity':
        u.searchParams.set('date', dateISO);
        return u.href;
      case 'mindbody':
        u.searchParams.set('sDate', dateISO);
        return u.href;
      case 'square':
        u.searchParams.set('date', dateISO);
        return u.href;
      default:
        return url;
    }
  } catch {
    return url;
  }
}
