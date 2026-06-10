# 🌿 Wellness Day

Plan and book a full day of self-care across all your favorite providers — healthcare, grooming, massage, spa, and more — from one place.

## What it does

1. **Add a provider** — paste the website of your salon, massage therapist, dentist, clinic, etc. The app scrapes the site and remembers:
   - **Booking paths** — booking/appointment links, including embedded widgets from 20+ hosted platforms (Calendly, Mindbody, Vagaro, Square Appointments, Booksy, Fresha, Acuity, Zocdoc, Jane, and more)
   - **Services & costs** — the priced service menu (massage types, cuts, cleanings…)
   - **Individual staff** — therapists, stylists, doctors found on the site
2. **Set your preferences** per provider — preferred staff member, favorite services (starred services float to the top when planning), and notes (e.g. "light pressure, no lavender oil").
3. **Plan a wellness day** — pick a date, check off services across any of your saved providers, optionally set a preferred time and staff member for each, and see the running total cost.
4. **Book it** — the app executes each item through the booking path it discovered on the provider's site:
   - If the site has a plain booking/request form, it submits it with your saved contact details and the appointment details → **Booked ✓**
   - If the provider uses an interactive booking platform (most hosted systems require a live session and payment), it hands you a **date-prefilled deep link** → one click left to finish
   - Every item reports an honest status: `confirmed`, `action_required`, or `failed`, with the link to complete or retry.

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
| `POST` | `/api/wellness-days` | Create a day from `{ date, items: [...] }` |
| `POST` | `/api/wellness-days/:id/book` | Execute bookings for every item |

## Honest limitations

- Scraping is best-effort: sites that render their service menu entirely in JavaScript won't yield services automatically (the UI tells you and lets you add them manually).
- Fully unattended booking is only possible where the provider exposes a plain HTML booking/request form. Hosted booking platforms intentionally require an interactive session (date/slot selection, often a card on file), so for those the app gets you to a date-prefilled page one click from done — it never fabricates a confirmation.
