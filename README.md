# 🌿 Wellness Day

Plan and book a full day of self-care across all your favorite providers — healthcare, grooming, massage, spa, and more — from one place.

## What it does

1. **Add a provider** — paste the website of your salon, massage therapist, dentist, clinic, etc. The app scrapes the site and remembers:
   - **Booking paths** — booking/appointment links, including embedded widgets from 20+ hosted platforms (Calendly, Mindbody, Vagaro, Square Appointments, Booksy, Fresha, Acuity, Zocdoc, Jane, and more)
   - **Services & costs** — the priced service menu (massage types, cuts, cleanings…)
   - **Individual staff** — therapists, stylists, doctors found on the site
2. **Set your preferences** per provider — preferred staff member, favorite services (starred services float to the top when planning), and notes (e.g. "light pressure, no lavender oil").
3. **Plan a wellness day** — pick a date, check off services across any of your saved providers, optionally set a preferred time and staff member for each, and see the running total cost.
4. **Store booking-site logins (optional)** — on the *My Info* tab, save the account you use with a provider, a booking platform (Booksy, Mindbody, a patient portal…), or a specific site domain. When booking, the app signs in with the matching credential first and carries the session forward.
5. **Book it** — the app executes each item through the booking path it discovered on the provider's site, in order of capability:
   - **Plain HTML booking/request form** — submitted directly with your saved contact details (signing in first if you stored a login) → **Booked ✓**
   - **Interactive booking platform (Calendly, Mindbody, Vagaro, Square, Acuity…)** — driven in a **headless Chromium browser**: it signs in with your stored credential, opens the date-prefilled flow, selects your date and an available time slot, fills your name/email/phone, and submits. It **stops before any payment step** (it never enters card details) and captures a screenshot of where it got to. Result is **Booked ✓** when a confirmation is detected, otherwise **one click left** with the screenshot and link.
   - **Fallback** — if the headless browser isn't available or can't finish, it hands you a **date-prefilled deep link**.
   - Every item reports an honest status: `confirmed`, `action_required`, or `failed`, with a screenshot and the link to complete or retry.

### Headless-browser booking

- Powered by **Playwright + Chromium**, launched on demand and closed after each booking. The driver walks a generic date → time → details → submit flow and works across same-page and iframe-embedded booking widgets.
- It **never enters payment information**. When a booking flow reaches a card/billing step it halts and reports `action_required` with a screenshot, leaving the final paid step to you.
- Booking-flow screenshots are written to `data/shots/` and shown inline on each wellness-day item.
- Setup: `npx playwright install chromium` (already run in this repo's environment). If Chromium can't launch, the app degrades to the date-prefilled deep-link handoff and says so on the *My Info* tab. Check availability at `GET /api/system/browser`.

### Credential storage & security

- Passwords are encrypted at rest with **AES-256-GCM** before being written to `data/db.json`; the plaintext is never stored there.
- The encryption key comes from the `CRED_KEY` env var (64 hex chars) if set; otherwise one is generated on first use and saved to `data/.secret-key` with owner-only (`0600`) permissions. **Set `CRED_KEY` in any real deployment** and keep it out of source control.
- The API never returns saved passwords — list/read responses only report `hasPassword: true`. Updating a password is write-only.
- A credential can be scoped to a specific provider, a booking platform (applies to every provider using it), or a website domain. At booking time the app resolves the most specific match in that order.

Anything the scraper misses (JS-rendered menus, unlisted staff) can be added manually on the provider card, and `↻ Re-scan` picks up new services without clobbering your edits.

## Run it (local development)

```bash
npm install
npm start          # http://localhost:3000
```

Data is stored in `data/db.json` (created on first write). Set `PORT` or `DATA_DIR` to override defaults. With no `APP_PASSWORD` set the app runs **open** (no login) for convenience and logs a warning — fine for local use, never for production.

## Test

```bash
npm test
```

Covers the full booking flow against local fixtures (scrape → preferences → plan → book), encrypted-credential handling, the headless-browser driver, SSRF protection, the authentication gate, rate limiting, and fail-fast config validation.

## Production deployment

The server is hardened for production and **refuses to start** if required secrets are missing when `NODE_ENV=production`.

### Required environment

| Variable | Required (prod) | Purpose |
| --- | --- | --- |
| `CRED_KEY` | ✅ | 64-hex-char (32-byte) key encrypting stored passwords at rest. Generate with `openssl rand -hex 32`. Keep it stable — losing it makes stored credentials unrecoverable. |
| `APP_PASSWORD` | ✅ | Single shared password that gates the whole app. |
| `SESSION_SECRET` | ✅ (falls back to `CRED_KEY`) | Signs session cookies. `openssl rand -hex 32`. |
| `NODE_ENV` | — | Set to `production`. |
| `TRUST_PROXY` / `COOKIE_SECURE` | — | Enable when behind a TLS-terminating proxy so the session cookie is `Secure` and client IPs are read from `X-Forwarded-For`. |
| `ALLOW_PRIVATE_HOSTS` | — | Leave **off**. Only enable for trusted intranet targets. |

See `.env.example` for the full list (rate limits, timeouts, session TTL, log level).

### Docker

```bash
docker build -t wellness-day .
docker run -p 3000:3000 \
  -e NODE_ENV=production \
  -e CRED_KEY=$(openssl rand -hex 32) \
  -e APP_PASSWORD='choose-a-strong-password' \
  -e SESSION_SECRET=$(openssl rand -hex 32) \
  -e TRUST_PROXY=true -e COOKIE_SECURE=true \
  -v wellness-data:/data \
  wellness-day
```

The image is based on the official Playwright runtime (Chromium + OS deps bundled), runs as a non-root user, persists data to the `/data` volume, and exposes a container `HEALTHCHECK`.

### Operational endpoints

- `GET /healthz` — liveness (always open)
- `GET /readyz` — readiness; verifies the datastore is loadable
- Structured JSON access logs to stdout with a per-request `X-Request-Id`
- `SIGTERM`/`SIGINT` trigger graceful shutdown

### Security posture

- **Authentication** — every page and API route is gated behind a signed-cookie session (`HttpOnly`, `SameSite=Lax`, `Secure` in prod). Login is constant-time and rate-limited.
- **Credential encryption** — booking-site passwords are AES-256-GCM encrypted at rest; never returned by the API (responses report `hasPassword` only).
- **SSRF protection** — user-supplied provider URLs and booking paths are resolved and refused if they map to private, loopback, link-local, or cloud-metadata addresses (checked on every redirect hop).
- **Rate limiting** — per-IP limits on the API and a stricter limit on login.
- **Hardened headers** — strict `Content-Security-Policy`, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`, HSTS in prod.
- **Input bounds** — JSON body size cap, clamped field lengths, and list-size limits to bound datastore growth.
- **Durable writes** — the datastore writes atomically (temp + fsync + rename) and keeps a `.bak` of the prior good copy.

> **Scope note:** this is a single-tenant app — one `APP_PASSWORD` protects one user's data. It is not multi-user; don't expose one instance to multiple independent users. For multi-tenant use you'd add per-user accounts and a real database.

## API overview

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/providers` | Scrape & save a provider from `{ url }` |
| `GET` | `/api/providers` | List saved providers |
| `PUT` | `/api/providers/:id` | Edit name/category/services/staff/booking paths |
| `POST` | `/api/providers/:id/rescrape` | Re-scan the site, merging new findings |
| `PUT` | `/api/providers/:id/preferences` | Preferred staff, favorite services, notes |
| `GET` | `/api/providers/:id/availability?date=` | Booking options for a date |
| `GET/PUT` | `/api/user` | Contact details used when booking |
| `GET` | `/api/credentials` | List saved logins (passwords masked) |
| `POST` | `/api/credentials` | Save a login scoped to `{ providerId \| platform \| site }` |
| `PUT` | `/api/credentials/:id` | Update username/password/notes |
| `DELETE` | `/api/credentials/:id` | Remove a saved login |
| `POST` | `/api/wellness-days` | Create a day from `{ date, items: [...] }` |
| `POST` | `/api/wellness-days/:id/book` | Execute bookings for every item |
| `POST` | `/api/login` · `/api/logout` | Session login/logout |
| `GET` | `/api/auth` | Whether auth is enabled / current session valid |
| `GET` | `/healthz` · `/readyz` | Liveness / readiness probes |

## Honest limitations

- Scraping is best-effort: sites that render their service menu entirely in JavaScript won't yield services automatically (the UI tells you and lets you add them manually).
- Fully unattended booking is only possible where the provider exposes a plain HTML booking/request form. Hosted booking platforms intentionally require an interactive session (date/slot selection, often a card on file), so for those the app gets you to a date-prefilled page one click from done — it never fabricates a confirmation.
