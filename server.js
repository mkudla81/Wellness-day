import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './lib/db.js';
import { scrapeProvider, availabilityForDate } from './lib/scraper.js';
import { bookItem } from './lib/booking.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const asyncHandler = (fn) => (req, res, next) => fn(req, res, next).catch(next);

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

// ---- User profile (contact details used when booking) ----
app.get('/api/user', (req, res) => res.json(db.getUser()));
app.put('/api/user', (req, res) => {
  const { name = '', email = '', phone = '' } = req.body || {};
  res.json(db.setUser({ name, email, phone }));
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
      message: null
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
app.post(
  '/api/wellness-days/:id/book',
  asyncHandler(async (req, res) => {
    const day = db.getWellnessDay(req.params.id);
    if (!day) throw httpError(404, 'Wellness day not found.');
    const user = db.getUser();
    for (const item of day.items) {
      if (item.status === 'confirmed') continue;
      const provider = db.getProvider(item.providerId);
      if (!provider) {
        Object.assign(item, { status: 'failed', message: 'Provider was deleted.' });
        continue;
      }
      const result = await bookItem(provider, item, user);
      Object.assign(item, result);
    }
    const statuses = day.items.map((i) => i.status);
    day.status = statuses.every((s) => s === 'confirmed')
      ? 'booked'
      : statuses.some((s) => s === 'confirmed' || s === 'action_required')
        ? 'partially_booked'
        : 'failed';
    db.updateWellnessDay(day.id, day);
    res.json(day);
  })
);

app.delete('/api/wellness-days/:id', (req, res) => {
  if (!db.deleteWellnessDay(req.params.id)) {
    return res.status(404).json({ error: 'Wellness day not found.' });
  }
  res.status(204).end();
});

// ---- Errors ----
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || 'Internal error' });
});

export default app;

// Listen only when run directly (tests import the app and listen themselves).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Wellness Day running at http://localhost:${PORT}`);
  });
}
