# Historical handover: bookings.nahalabs.co.za (12 Dec 2026, 07:18 SAST)

> Archived notes from the earlier rebuild. These route, secret, scheduler and deployment details may be stale. Use the current `README.md`, code and migrations for this branch; do not treat this file as the release checklist.

## What exists today
- Live app: https://bookings.nahalabs.co.za (Cloudflare Pages project `nahalabs-bookings`,
  account REPLACE_WITH_YOUR_ACCOUNT_ID, owner).
- Deployment: DIRECT UPLOAD, no git. Project `source: null`; latest deployment 96dc5967 (10 Dec 2026
  15:29 UTC) `deployment_trigger.type = ad_hoc`, branch "main", empty commit hash. There is no
  repository anywhere for this app (checked all 100 GitHub repos on Naha1981).
- Static assets recovered from the live site into ./site : page-*.html (1.8 KB shell), app.css
  (23 KB), app-20261210c.js (52 KB, the whole SPA: landing, login, signup, dashboard, public
  booking page, manage-booking page). Clerk browser SDK loads from
  https://clerk.nahalabs.co.za/npm/@clerk/clerk-js@6.50.1/dist/clerk.browser.js
- Server side: Cloudflare Pages Functions at /api/*. NOT downloadable - must be rewritten.

## Server endpoints the front end calls
GET  /api/me                      account record: user{email,name,display_name,slug,timezone,
                                  meeting_title,meeting_location,durations,site_url,feed_path,
                                  calendar{configured,connected,email,write,check}} + availability[]
POST /api/clerk/sync              body {email,name,timezone}; creates/updates the user row.
                                  Without the row, /api/me answers 401 "Not signed in".
POST /api/profile                 save details (display name, meeting title, location, tz, slug)
GET/POST /api/availability        hours per weekday
GET  /api/bookings                host's bookings
GET  /api/u/{slug}                public host page data
GET  /api/u/{slug}/slots?date=&duration=
POST /api/u/{slug}/book           guest booking {date,duration,start_min,guest_name,guest_email,
                                  notes,reminders[],guest_tz,company_website(honeypot)}
GET  /api/b/{token}               manage booking (reschedule/cancel)
GET  /u/{slug}/calendar.ics?t=    private ICS feed (token from feed_path)
GET  /api/google/start            connect calendar (requires Clerk session)
GET  /api/google/disconnect
GET  /api/google/callback
Reminder sweep: separate (repo Naha1981/nahalabs-bookings-reminders calls the app).

## Data
- Cloudflare D1, database `nahalabs-bookings`, id REPLACE_WITH_YOUR_D1_DATABASE_ID,
  11 tables, 128 KB, running_in_region WNAM, free plan, created 8 Dec 2026.
  A `nahalabs-bookings-preview` database also exists (empty).
- D1 schema read via dashboard SQL console is the one remaining unknown (the REST query endpoint
  is blocked by Cloudflare's WAF from the browser). Read it from dash.cloudflare.com >
  Workers & Pages > D1 > nahalabs-bookings > Console.

## Auth
- Clerk production instance, frontend API https://clerk.nahalabs.co.za, publishable key
  pk_test_cHJvcGVyLWxpb25maXNoLTM4MzAuY2xlcmsuYWNjb3VudHMuZGV2JA (test-mode instance, live domain).
- Sign-in is EMAIL + SIX-DIGIT CODE only. Google/Microsoft are deliberately off (his decision, 10 Dec).
- Clerk sender: notifications@nahalabs.co.za. Codes demonstrably deliver (07:12:44 SAST, same second).
- Known users: 3 real accounts + test accounts created during testing.

## Email (Resend)
- Sender: ai-solutions@nahalabs.co.za for guest confirmations, bookings@nahalabs.co.za for host
  notices. Verified working: guest confirmation delivered to Gmail 2 seconds after booking
  (07:14:38 -> 07:14:40 SAST).
- DNS on nahalabs.co.za: SPF includes _spf.mx.cloudflare.net and _spf.google.com, DMARC p=none,
  resend._domainkey present. All fine.

## Pages environment variables (names only; secrets are secret_text)
FROM_EMAIL, HOST_FROM_EMAIL, PROTECTED_EMAILS, REMINDER_KEY, RESEND_API_KEY (secret),
SITE_URL=https://bookings.nahalabs.co.za, TEST_EMAIL, TEST_MODE=0,
GOOGLE_CLIENT_ID (secret), GOOGLE_CLIENT_SECRET (secret). Plus Clerk keys.

## Google (to be removed in the rebuild)
- OAuth client REPLACE_WITH_YOUR_D1_DATABASE_ID-2rp0o7ebo2ulu4qj011268mqjc8ep25c.apps.googleusercontent.com,
  project nahalabs-booking, published to production 11 Dec, scopes calendar.events + calendar.readonly
  (sensitive, unverified, 100-user cap). The dashboard card "Connect your calendar" with button
  "Connect Google Calendar" is the ONLY Google control a user can reach; it must not exist in the rebuild.
- The app's own account record reports calendar.write="primary" and calendar.check="primary".

## Bugs found on the live app (12 Dec)
1. HARD: a brand-new sign-up completes (code accepted, Clerk session active) but /app bounces to
   /login, which then says "You're already signed in" - a dead loop. Cause: the user row is not
   created during sign-up, so /api/me returns 401 and dash() gives up after 4 sync retries.
   Verified twice. Manual POST /api/clerk/sync fixes it for that user.
2. New user records created without a body get name "Your name", slug "your-name", email "" -
   so host booking notices have nowhere to go.
3. Cosmetic: after sign-up the dashboard greets "Hello, Your".

## Rebuild plan agreed with main
- New private repo under his GitHub (Naha1981), readable structure, README with deploy steps and
  environment variable NAMES (never secrets).
- Reuse ./site front end; rewrite the /api functions; keep the same D1 database and the same
  Pages project, deployed as a new production deployment so the domain and data stay.
- Fix bug 1 at the source: create the account inside sign-up, never bounce a signed-in user.
- No Google button anywhere.
- Finish line before it replaces the live site: fresh address -> code -> own dashboard with live
  booking link -> guest books -> guest confirmation AND host notice both arrive -> screenshots with
  timestamps.

## Test data created 12 Dec (cleanup later)
- Clerk/booking accounts: Stranger Test (a test sign-up address, /u/stranger-test),
  Test Stranger (a test sign-up address, /u/your-name).
- Bookings: Mon 14 Dec 09:00 and 09:30 (Stranger Test host), Mon 14 Dec 10:00 (Your name host).

---

## Rebuild, 12 Dec 2026

### What the old app was, and what was wrong

Recovered from the live deployment (direct upload, no git anywhere, no source
repository). The front end was plain HTML/JS and the API lived in Pages
Functions against D1.

The one real bug: sign-up completed but `/app` bounced straight back to
`/login`. `/api/me` returned 401 for a brand-new account because **no `users`
row was ever created during sign-up**. Clerk authenticated the person, the app
had no row to attach them to, and the dashboard treated them as signed out.
That is the "you're already signed in" loop.

The second, worse problem: every new user was shown a "Connect Google
Calendar" card, and that OAuth client was unverified with sensitive scopes, so
Google answered "Access blocked" and the app was unusable for anyone new.
Lawrence hit exactly that on 11 Dec.

### What the rebuild does differently

- `POST /api/clerk/sync` runs after sign-in and creates the `users` row from the
  Clerk session (id, email, slug, name), so the dashboard always has a row. It
  matches on `clerk_user_id` first, then on email, so existing accounts keep
  their data and their slug.
- The Google flow is gone: no button, no OAuth routes, no Google scopes. The
  calendar integration is a private `.ics` feed signed with `REMINDER_KEY`.
- `meeting_location` lives in `host_settings`, not `users`.
- `bookings.start_ts` is epoch **milliseconds**.
- The private feed token is `HMAC-SHA256(user id, REMINDER_KEY)` truncated to 32
  hex characters, passed as `?t=`. The old `REMINDER_KEY` was kept on the live
  project so every host's existing feed link kept working across the swap.

### Migration notes

- Cloudflare Pages direct upload, project `nahalabs-bookings`, database
  `nahalabs-bookings` (D1, `REPLACE_WITH_YOUR_D1_DATABASE_ID`).
- `wrangler pages deploy` rewrites the project's environment from
  `wrangler.toml [vars]` and **removes any variable that is not in that file**.
  The Resend key went missing this way once and the app silently stopped
  sending mail. Always deploy with `deploy.sh`, which re-applies `.env.local`.
- A variable that already exists as a project *secret* cannot also be declared
  in `[vars]`; wrangler fails with "Binding name already in use". Keep secrets
  out of `wrangler.toml` on the live project.
- Staging was a second project, `nahalabs-bookings-next`, on
  `next.nahalabs.co.za`. It was deleted after the swap and its DNS record
  removed. Deploying to staging with the same D1 database is what made the
  stranger pass meaningful: the data was always the real data.

### The swap, 12 Dec 2026 05:45 UTC

New deployment `07166fe0` became the production deployment of
`nahalabs-bookings`; `bookings.nahalabs.co.za` served the rebuilt app from then
on. The previous production deployment `96dc5967` (10 Dec 15:29) is still in the
project and is the one-step restore point.

### Tenant isolation, checked 12 Dec 2026

Every private endpoint derives the account from the verified Clerk session and
never from a parameter in the request. There is no route that takes a user id,
a slug, or an email and returns another account's rows.

- `verifyClerk` checks the RS256 signature against the Clerk instance's JWKS,
  checks expiry, and **pins the issuer** to `CLERK_ISSUER`
  (`https://clerk.nahalabs.co.za`). The pin was added on 12 Dec: before it, the
  code fetched the JWKS from whatever issuer the token named, so a token signed
  with the attacker's own key could have claimed any account.
- `currentUser` looks up `clerk_user_id = claims.sub`. Slugs cannot be taken
  over: `POST /api/profile` returns 409 if the slug belongs to someone else.
- The public host page exposes name, link, time zone, meeting title, video
  link, and lengths. No email address, no bookings, no guest data.
- Free slots are computed server-side; the endpoint returns times only.
- The calendar feed needs `?t=` = HMAC-SHA256(user id, REMINDER_KEY) truncated
  to 32 hex characters. Per host, unguessable, 404 for any other host or a
  wrong token, and it lists only that host's bookings.
- `/api/b/<booking id>` is the guest's own link: a random UUID returned only to
  the guest who booked and to the host. It shows date, time, host name and the
  guest's own name, and lets the guest cancel. It is a bearer link by design;
  booking ids are never listed publicly.
- `GET /api/cron/reminders` returns 404 unless `?key=` equals `REMINDER_KEY`.

---

## Second pass, 14 Dec 2026 (branch `fix/booking-gaps-14dec`)

Additions on top of the reminder and validation fixes:

- **A guest who cancels hears about it.** The cancellation email used to go only
  to the host. The guest now gets a confirmation in their own zone with a
  `METHOD:CANCEL` calendar file, which withdraws the invitation they accepted.
  The host's own cancellation does the same.
- **Google Calendar follows the booking.** With a connected calendar, a
  reschedule patches the event and a cancellation deletes it, on both the guest
  and the host path. A Google failure never changes the booking.
- **Daylight saving is handled at the instant, not the date.** `startTs` reads the
  zone's offset at several instants around the requested time and keeps the ones
  that really read back as that wall clock, earliest first (so an hour that
  happens twice books the first one). The old code read the offset once at noon,
  which was an hour wrong on the days the clocks move.
- **The host's time zone is validated** before it is saved; an unreadable zone
  was previously stored and then treated as UTC.
- **Several blocks a day** in the dashboard, with overlap refused server-side.
- **Slot interval separate from meeting length** (`host_settings.slot_min`),
  enforced server-side: a start off the host's grid is refused.
- **A reschedule obeys the same rules as a booking**: ahead of now, inside the
  host's hours, and written only if the new slot is still free. It used to check
  only for a clash, so a guest could move a meeting to 3am on a Sunday.
- **Rate limiting** on the public booking endpoint (12 per address, 40 per host,
  per ten minutes) using the existing `ratelimit` table.
- **Tests on every push** (`.github/workflows/test.yml`): the booking lifecycle,
  the reminder sweep, the calendar file and the DST conversion, run against real
  SQLite with the network stubbed.
