import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './lib/config.js';
import { logger } from './lib/logger.js';
import { db } from './lib/db.js';
import { scrapeProvider, availabilityForDate, detectPlatform } from './lib/scraper.js';
import { bookItem } from './lib/booking.js';
import { browserAvailable } from './lib/browser.js';
import { encrypt, decrypt } from './lib/crypto.js';
import { mountAuth, requireAuth } from './lib/auth.js';
import { securityHeaders, requestLogger, rateLimiter } from './lib/middleware.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = config.dataDir;
const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', 1);

app.use(securityHeaders);
app.use(requestLogger);
app.use(express.json({ limit: '256kb' }));

// Liveness/readiness probes (open, before auth).
app.get('/healthz', (req, res) => res.json({ status: 'ok' }));
app.get('/readyz', (req, res) => {
  try {
    db.listProviders();
    res.json({ status: 'ready' });
  } catch (err) {
    res.status(503).json({ status: 'unready', error: err.message });
  }
});

// Stricter limiter on the login endpoint to slow password guessing.
app.use('/api/login', rateLimiter({ windowMs: config.rateLimitWindowMs, max: config.loginRateLimitMax, name: 'login' }));
// General API limiter.
app.use('/api', rateLimiter({ windowMs: config.rateLimitWindowMs, max: config.rateLimitMax, name: 'api' }));

// Auth endpoints (login/logout/status) are mounted open; the gate is applied
// to everything after this point.
mountAuth(app);
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.use(requireAuth);

app.use(express.static(path.join(__dirname, 'public')));
// Booking-flow screenshots captured by the headless browser driver.
app.use('/shots', express.static(path.join(DATA_DIR, 'shots')));

const asyncHandler = (fn) => (req, res, next) => fn(req, res, next).catch(next);

// Whether the headless-browser booking driver is usable in this environment.
app.get('/api/system/browser', asyncHandler(async (req, res) => {
  res.json({ available: await browserAvailable() });
}));

function normalizeUrl(input) {
  let url = String(input || '').trim();
  if (!url) throw httpError(400, 'A provider URL is required.');
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw httpError(400, `"${input}" is not a valid URL.`);
  }
  if (!/^https?:$/.test(parsed.protocol)) throw httpError(400, 'Only http(s) URLs are supported.');
  return parsed.href;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Clamp a free-text field to a sane length to bound datastore growth.
const str = (v, max = 500) => String(v ?? '').slice(0, max);
const MAX_LIST = 200;
const MAX_ITEMS_PER_DAY = 50;

// ---- User profile (contact details used when booking) ----
app.get('/api/user', (req, res) => res.json(db.getUser()));
app.put('/api/user', (req, res) => {
  const { name = '', email = '', phone = '' } = req.body || {};
  res.json(db.setUser({ name: str(name, 120), email: str(email, 200), phone: str(phone, 40) }));
});

// ---- Providers ----
app.get('/api/providers', (req, res) => res.json(db.listProviders()));

app.post(
  '/api/providers',
  asyncHandler(async (req, res) => {
    const url = normalizeUrl(req.body?.url);
    const existing = db.listProviders().find((p) => p.url === url);
    if (existing) throw httpError(409, `${existing.name} is already saved.`);
    const scraped = await scrapeProvider(url);
    const provider = {
      id: db.id(),
      ...scraped,
      services: scraped.services.map((s) => ({ id: db.id(), ...s })),
      staff: scraped.staff.map((s) => ({ id: db.id(), ...s })),
      preferences: { preferredStaffId: null, favoriteServiceIds: [], notes: '' }
    };
    db.addProvider(provider);
    res.status(201).json(provider);
  })
);

app.get('/api/providers/:id', (req, res) => {
  const p = db.getProvider(req.params.id);
  if (!p) return res.status(404).json({ error: 'Provider not found.' });
  res.json(p);
});

// Edit provider details (name, category, services, staff, bookingPaths).
app.put('/api/providers/:id', (req, res) => {
  const allowed = {};
  for (const key of ['name', 'category', 'services', 'staff', 'bookingPaths']) {
    if (key in (req.body || {})) allowed[key] = req.body[key];
  }
  if ('name' in allowed) allowed.name = str(allowed.name, 200);
  if ('category' in allowed) allowed.category = str(allowed.category, 60);
  for (const listKey of ['services', 'staff', 'bookingPaths']) {
    if (Array.isArray(allowed[listKey])) {
      if (allowed[listKey].length > MAX_LIST) {
        return res.status(400).json({ error: `Too many ${listKey} (max ${MAX_LIST}).` });
      }
    }
  }
  for (const listKey of ['services', 'staff']) {
    if (Array.isArray(allowed[listKey])) {
      allowed[listKey] = allowed[listKey].map((item) => ({ id: item.id || db.id(), ...item }));
    }
  }
  const p = db.updateProvider(req.params.id, allowed);
  if (!p) return res.status(404).json({ error: 'Provider not found.' });
  res.json(p);
});

app.put('/api/providers/:id/preferences', (req, res) => {
  const p = db.getProvider(req.params.id);
  if (!p) return res.status(404).json({ error: 'Provider not found.' });
  const { preferredStaffId = null, favoriteServiceIds = [], notes = '' } = req.body || {};
  db.updateProvider(p.id, { preferences: { preferredStaffId, favoriteServiceIds, notes } });
  res.json(db.getProvider(p.id));
});

app.post(
  '/api/providers/:id/rescrape',
  asyncHandler(async (req, res) => {
    const p = db.getProvider(req.params.id);
    if (!p) throw httpError(404, 'Provider not found.');
    const scraped = await scrapeProvider(p.url);
    // Merge: refresh booking paths and notes; add new services/staff without
    // clobbering user edits to existing ones.
    const knownServices = new Set(p.services.map((s) => s.name.toLowerCase()));
    const newServices = scraped.services
      .filter((s) => !knownServices.has(s.name.toLowerCase()))
      .map((s) => ({ id: db.id(), ...s }));
    const knownStaff = new Set(p.staff.map((s) => s.name.toLowerCase()));
    const newStaff = scraped.staff
      .filter((s) => !knownStaff.has(s.name.toLowerCase()))
      .map((s) => ({ id: db.id(), ...s }));
    db.updateProvider(p.id, {
      bookingPaths: scraped.bookingPaths,
      scrapedAt: scraped.scrapedAt,
      scrapeNotes: scraped.scrapeNotes,
      services: [...p.services, ...newServices],
      staff: [...p.staff, ...newStaff]
    });
    res.json(db.getProvider(p.id));
  })
);

app.delete('/api/providers/:id', (req, res) => {
  if (!db.deleteProvider(req.params.id)) {
    return res.status(404).json({ error: 'Provider not found.' });
  }
  res.status(204).end();
});

// Booking options for a provider on a date.
app.get('/api/providers/:id/availability', (req, res) => {
  const p = db.getProvider(req.params.id);
  if (!p) return res.status(404).json({ error: 'Provider not found.' });
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Pass ?date=YYYY-MM-DD' });
  }
  res.json(availabilityForDate(p, date));
});

// ---- Credentials (booking-site logins, encrypted at rest) ----
// Passwords are never returned by the API — list/read responses are masked.
function maskCredential(c) {
  const { secret, ...rest } = c;
  return { ...rest, hasPassword: Boolean(secret) };
}

app.get('/api/credentials', (req, res) => {
  res.json(db.listCredentials().map(maskCredential));
});

app.post('/api/credentials', (req, res) => {
  const { providerId = null, platform = null, site = null, username, password, notes = '' } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'username and password are required.' });
  }
  if (!providerId && !platform && !site) {
    return res.status(400).json({ error: 'Attach the credential to a provider, a booking platform, or a site domain.' });
  }
  if (providerId && !db.getProvider(providerId)) {
    return res.status(400).json({ error: 'Unknown provider.' });
  }
  let siteDomain = null;
  if (site) {
    try {
      siteDomain = new URL(/^https?:/i.test(site) ? site : `https://${site}`).hostname.replace(/^www\./, '');
    } catch {
      return res.status(400).json({ error: `"${site}" is not a valid site domain.` });
    }
  }
  const duplicate = db.listCredentials().find(
    (c) =>
      (providerId && c.providerId === providerId) ||
      (platform && c.platform === platform) ||
      (siteDomain && c.site === siteDomain)
  );
  if (duplicate) {
    return res.status(409).json({ error: 'A credential for that provider/platform/site already exists — edit or delete it first.' });
  }
  const cred = {
    id: db.id(),
    providerId,
    platform: platform ? String(platform).toLowerCase() : null,
    site: siteDomain,
    username: str(username, 200),
    secret: encrypt(password),
    notes: str(notes, 500),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  db.addCredential(cred);
  res.status(201).json(maskCredential(cred));
});

app.put('/api/credentials/:id', (req, res) => {
  const cred = db.getCredential(req.params.id);
  if (!cred) return res.status(404).json({ error: 'Credential not found.' });
  const patch = { updatedAt: new Date().toISOString() };
  if (req.body?.username) patch.username = String(req.body.username);
  if (req.body?.password) patch.secret = encrypt(req.body.password);
  if ('notes' in (req.body || {})) patch.notes = String(req.body.notes ?? '');
  db.updateCredential(cred.id, patch);
  res.json(maskCredential(db.getCredential(cred.id)));
});

app.delete('/api/credentials/:id', (req, res) => {
  if (!db.deleteCredential(req.params.id)) {
    return res.status(404).json({ error: 'Credential not found.' });
  }
  res.status(204).end();
});

// Resolve the stored credential for a provider: provider-specific first, then
// the booking platform, then a domain match against the site/booking paths.
function credentialForProvider(provider) {
  const creds = db.listCredentials();
  let match = creds.find((c) => c.providerId === provider.id);
  if (!match) {
    const platforms = new Set(
      (provider.bookingPaths || []).map((p) => p.platform || detectPlatform(p.url)).filter(Boolean)
    );
    match = creds.find((c) => c.platform && platforms.has(c.platform));
  }
  if (!match) {
    const hosts = new Set();
    try {
      hosts.add(new URL(provider.url).hostname.replace(/^www\./, ''));
    } catch {
      // provider.url is validated on create; ignore
    }
    for (const p of provider.bookingPaths || []) {
      try {
        hosts.add(new URL(p.url).hostname.replace(/^www\./, ''));
      } catch {
        // skip malformed stored paths
      }
    }
    match = creds.find((c) => c.site && hosts.has(c.site));
  }
  if (!match) return null;
  return { username: match.username, password: decrypt(match.secret) };
}

// ---- Wellness days ----
app.get('/api/wellness-days', (req, res) => res.json(db.listWellnessDays()));

app.post('/api/wellness-days', (req, res) => {
  const { date, items } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Select at least one service.' });
  }
  if (items.length > MAX_ITEMS_PER_DAY) {
    return res.status(400).json({ error: `Too many items (max ${MAX_ITEMS_PER_DAY}).` });
  }
  let totalCost = 0;
  const resolved = [];
  for (const item of items) {
    const provider = db.getProvider(item.providerId);
    if (!provider) return res.status(400).json({ error: `Unknown provider ${item.providerId}` });
    const service = provider.services.find((s) => s.id === item.serviceId);
    if (!service) return res.status(400).json({ error: `Unknown service for ${provider.name}` });
    const staff = provider.staff.find((s) => s.id === (item.staffId || provider.preferences.preferredStaffId));
    totalCost += service.price || 0;
    resolved.push({
      providerId: provider.id,
      providerName: provider.name,
      serviceId: service.id,
      serviceName: service.name,
      price: service.price ?? null,
      duration: service.duration ?? null,
      staffId: staff?.id || null,
      staffName: staff?.name || null,
      time: item.time || null,
      date,
      status: 'planned',
      bookingUrl: null,
      message: null,
      screenshot: null
    });
  }
  resolved.sort((a, b) => (a.time || '99').localeCompare(b.time || '99'));
  const day = {
    id: db.id(),
    date,
    items: resolved,
    totalCost,
    status: 'planned',
    createdAt: new Date().toISOString()
  };
  db.addWellnessDay(day);
  res.status(201).json(day);
});

app.get('/api/wellness-days/:id', (req, res) => {
  const d = db.getWellnessDay(req.params.id);
  if (!d) return res.status(404).json({ error: 'Wellness day not found.' });
  res.json(d);
});

// Execute bookings for every planned item using the saved booking paths.
// A per-day lock prevents a double-submit from booking the same items twice.
const bookingInFlight = new Set();
app.post(
  '/api/wellness-days/:id/book',
  asyncHandler(async (req, res) => {
    const day = db.getWellnessDay(req.params.id);
    if (!day) throw httpError(404, 'Wellness day not found.');
    if (bookingInFlight.has(day.id)) {
      throw httpError(409, 'This wellness day is already being booked — please wait.');
    }
    bookingInFlight.add(day.id);
    try {
      await runBookings(day);
    } finally {
      bookingInFlight.delete(day.id);
    }
    res.json(day);
  })
);

async function runBookings(day) {
    const user = db.getUser();
    for (const item of day.items) {
      if (item.status === 'confirmed') continue;
      const provider = db.getProvider(item.providerId);
      if (!provider) {
        Object.assign(item, { status: 'failed', message: 'Provider was deleted.' });
        continue;
      }
      const result = await bookItem(provider, item, user, credentialForProvider(provider));
      Object.assign(item, result);
    }
    const statuses = day.items.map((i) => i.status);
    day.status = statuses.every((s) => s === 'confirmed')
      ? 'booked'
      : statuses.some((s) => s === 'confirmed' || s === 'action_required')
        ? 'partially_booked'
        : 'failed';
    db.updateWellnessDay(day.id, day);
}

app.delete('/api/wellness-days/:id', (req, res) => {
  if (!db.deleteWellnessDay(req.params.id)) {
    return res.status(404).json({ error: 'Wellness day not found.' });
  }
  res.status(204).end();
});

// ---- Unknown API routes ----
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

// ---- Errors ----
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) {
    logger.error('unhandled', { id: req.id, path: req.path, error: err.message, stack: err.stack });
  }
  // Don't leak internal error details to clients on 5xx in production.
  const message = status >= 500 && config.isProduction ? 'Internal server error.' : err.message || 'Internal error';
  if (res.headersSent) return;
  res.status(status).json({ error: message });
});

export default app;

// Listen only when run directly (tests import the app and listen themselves).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let warnings = [];
  try {
    const { assertValid } = await import('./lib/config.js');
    warnings = assertValid();
  } catch (err) {
    logger.error('config.invalid', { error: err.message });
    for (const w of err.warnings || []) logger.warn('config.warning', { warning: w });
    process.exit(1);
  }
  for (const w of warnings) logger.warn('config.warning', { warning: w });

  const server = app.listen(config.port, config.host, () => {
    logger.info('server.listening', { port: config.port, host: config.host, env: config.nodeEnv });
  });

  // Graceful shutdown: stop accepting connections, then exit.
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server.shutdown', { signal });
    server.close(() => process.exit(0));
    // Force-exit if connections linger.
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => logger.error('unhandledRejection', { reason: String(reason) }));
  process.on('uncaughtException', (err) => {
    logger.error('uncaughtException', { error: err.message, stack: err.stack });
    shutdown('uncaughtException');
  });
}
