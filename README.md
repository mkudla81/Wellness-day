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
5. **Book it** — the app executes each item through the booking path it discovered on the provider's site:
   - If you stored a login for the provider/platform/site, it signs in (plain HTML login form) and books with that authenticated session.
   - If the site has a plain booking/request form, it submits it with your saved contact details and the appointment details → **Booked ✓**
   - If the provider uses an interactive booking platform (most hosted systems require a live session and payment), it hands you a **date-prefilled deep link** → one click left to finish
   - Every item reports an honest status: `confirmed`, `action_required`, or `failed`, with the link to complete or retry.

### Credential storage & security

- Passwords are encrypted at rest with **AES-256-GCM** before being written to `data/db.json`; the plaintext is never stored there.
- The encryption key comes from the `CRED_KEY` env var (64 hex chars) if set; otherwise one is generated on first use and saved to `data/.secret-key` with owner-only (`0600`) permissions. **Set `CRED_KEY` in any real deployment** and keep it out of source control.
- The API never returns saved passwords — list/read responses only report `hasPassword: true`. Updating a password is write-only.
- A credential can be scoped to a specific provider, a booking platform (applies to every provider using it), or a website domain. At booking time the app resolves the most specific match in that order.

Anything the scraper misses (JS-rendered menus, unlisted staff) can be added manually on the provider card, and `↻ Re-scan` picks up new services without clobbering your edits.

## Run it

```bash
npm install
npm start          # http://localhost:3000
```

Data is stored in `data/db.json` (created on first write). Set `PORT` or `DATA_DIR` to override defaults.

## Test

```bash
npm test
```

Runs an end-to-end test against a local fixture provider site: scrape → preferences → plan a day → book.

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

## Honest limitations

- Scraping is best-effort: sites that render their service menu entirely in JavaScript won't yield services automatically (the UI tells you and lets you add them manually).
- Fully unattended booking is only possible where the provider exposes a plain HTML booking/request form. Hosted booking platforms intentionally require an interactive session (date/slot selection, often a card on file), so for those the app gets you to a date-prefilled page one click from done — it never fabricates a confirmation.
