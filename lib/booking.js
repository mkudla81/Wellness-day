// Booking engine: executes a wellness-day itinerary item against the
// provider's previously-scraped booking path.
//
// Strategy, in order of preference:
//   1. If the booking page exposes a plain HTML form (no JS required), submit
//      it directly with the user's saved contact details → status "confirmed".
//   2. Otherwise build a date-prefilled deep link for the recognized platform
//      and return it → status "action_required" (one click left for the user;
//      hosted booking systems require an interactive session and often a
//      payment card, which we never fabricate).
//   3. If the booking path is unreachable → status "failed" with the reason.
import * as cheerio from 'cheerio';
import { deepLinkForDate, fetchPage } from './scraper.js';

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

// Find a submittable booking/contact form on a static HTML page.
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

async function submitForm(form, user, item) {
  const vals = valuesFor(user, item);
  const body = new URLSearchParams();
  for (const [name, mapping] of Object.entries(form.fields)) {
    if (typeof mapping === 'string') body.set(name, vals[mapping] ?? '');
    else body.set(name, mapping.literal);
  }
  const opts = {
    method: form.method,
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; WellnessDayBot/1.0)' }
  };
  let url = form.action;
  if (form.method === 'GET') {
    url += (url.includes('?') ? '&' : '?') + body.toString();
  } else {
    opts.headers['content-type'] = 'application/x-www-form-urlencoded';
    opts.body = body.toString();
  }
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`Form submission returned HTTP ${res.status}`);
  const text = (await res.text()).slice(0, 4000);
  const success = /\b(thank|confirm|received|success|we.ll be in touch|got your)\b/i.test(text);
  return { success, status: res.status };
}

// Book a single itinerary item. Returns { status, bookingUrl, message }.
// status: "confirmed" | "action_required" | "failed"
export async function bookItem(provider, item, user) {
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
      const { html, finalUrl } = await fetchPage(candidate.url);
      const form = findBookingForm(cheerio.load(html), finalUrl);
      if (!form) continue;
      const result = await submitForm(form, user, item);
      if (result.success) {
        return {
          status: 'confirmed',
          bookingUrl: candidate.url,
          message: `Booking request submitted to ${provider.name} via their site’s booking form for ${item.date}${item.time ? ` at ${item.time}` : ''}. The provider will confirm by ${user.email ? 'email' : 'phone'}.`
        };
      }
      return {
        status: 'action_required',
        bookingUrl: deepLink,
        message: `Submitted the booking form but couldn’t verify acceptance (HTTP ${result.status}). Confirm directly via the booking link.`
      };
    } catch {
      // Try the next candidate path, then fall through to the deep link.
    }
  }

  // Attempt 2: hand off a date-prefilled deep link on the booking platform.
  try {
    await fetchPage(best.url);
  } catch (err) {
    return {
      status: 'failed',
      bookingUrl: deepLink,
      message: `Booking path unreachable (${err.message}). Try again later or update the provider’s booking link.`
    };
  }
  const platformNote = best.platform ? ` on ${best.platform}` : '';
  return {
    status: 'action_required',
    bookingUrl: deepLink,
    message: `${provider.name} books through an interactive system${platformNote} that requires a live session (and usually payment) to finalize. The link is pre-filled for ${item.date} — finish with one click.`
  };
}
