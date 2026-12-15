# NahaLabs Bookings

The scheduling app behind https://bookings.nahalabs.co.za.

A host signs in with an email code, configures their working hours and shares a
public booking link. A guest chooses an available time and enters their own
contact details. NahaLabs Bookings saves the appointment, sends confirmation
messages through a retryable email outbox, and provides calendar invitations.

Without a connected calendar, the guest receives an `.ics` invitation by
email and the host can subscribe to a private `.ics` feed. Calendar feed
refreshes are controlled by the recipient's calendar provider and are not
instant two-way sync. When the optional Google Calendar integration is enabled
and authorised, the host event is created in Google Calendar with the guest as
an attendee, and Google sends invitation/update notifications. Keep
`GOOGLE_CONNECT_ON=0` until the OAuth consent screen and scopes are approved.

## How it is built

| Piece | What it is |
| --- | --- |
| Front end | Plain HTML/CSS/JS in `site/`. No build step. |
| Server | Cloudflare Pages Functions in `functions/` (one file per route). |
| Database | Cloudflare D1 (SQLite), database `nahalabs-bookings`, schema in `schema.sql`. |
| Sign-in | Clerk, email address plus six-digit code. No passwords. |
| Email | Resend, from `ai-solutions@nahalabs.co.za` and `notifications@nahalabs.co.za`. |
| Hosting | Cloudflare Pages project `nahalabs-bookings`, deployed by direct upload. |

There is no git connection between GitHub and Cloudflare. Deploys are pushed
with `wrangler` from a checkout of this repository (see `deploy.sh`).

The D1 database id is not in this repository. Set `database_id` in
`wrangler.toml` from your Cloudflare dashboard before deploying. No keys or
secrets live here either: `wrangler.toml` carries placeholder values only, and
the real ones are set on the Pages project.

## Routes

Pages (in `site/`): `index.html`, `login.html`, `app.html` (the host dashboard),
`u.html` (the public booking page for a host), `_redirects` maps the clean URLs
`/login`, `/app`, `/u/<slug>`.

API (in `functions/`):

| Route | Method | Purpose |
| --- | --- | --- |
| `/api/clerk/sync` | POST | Called after sign-in. Creates the `users` row on first sign-in, links the Clerk user id. This is the fix for the old sign-up loop. |
| `/api/me` | GET | Current host: profile, hours, booking link, calendar feed link. |
| `/api/profile` | POST | Save display name, meeting title, location/video link, time zone, link name, meeting length. |
| `/api/availability` | GET/POST | Read and replace the weekly hours (up to one range per weekday). |
| `/api/bookings` | GET | The host's bookings, newest first. |
| `/api/u/[slug]` | GET | Public host page: name, title, length, hours, video link. |
| `/api/u/[slug]/slots` | GET | Free slots for one date, in the host's time zone. |
| `/api/u/[slug]/book` | POST | Create a booking, send the guest invite and the host notice. |
| `/u/[slug]/calendar.ics` | GET | Private calendar feed, signed with `?t=<hmac>`. |
| `/api/b/[token]` | GET/POST | Guest page to view or cancel one booking. |
| `/api/cron/reminders` | GET/POST | Queues due reminders. POST accepts a bearer secret; GET query-key remains for migration compatibility. |
| `/api/cron/outbox` | GET/POST | Retries queued email delivery. POST accepts the same cron bearer secret. |

## Environment variables

Set on the Pages project. Names only; values live in the dashboard and in
`.env.local`, never in this repository.

| Name | What it is |
| --- | --- |
| `SITE_URL` | Public base URL, used in emails and links. `https://bookings.nahalabs.co.za`. |
| `FROM_EMAIL` | Guest-facing sender, `NahaLabs Bookings <ai-solutions@nahalabs.co.za>`. |
| `HOST_FROM_EMAIL` | Host-facing sender, `NahaLabs Bookings <bookings@nahalabs.co.za>`. |
| `RESEND_API_KEY` | Resend key with Sending access on `nahalabs.co.za`. |
| `REMINDER_KEY` | Legacy signing secret retained for existing calendar feed links and OAuth state during migration. |
| `CALENDAR_FEED_KEY` | Optional separate HMAC key for private calendar feeds. Setting it changes existing feed URLs. |
| `REMINDER_CRON_KEY` | Secret accepted by reminder/outbox cron endpoints. Set the same value as the Worker `CRON_SECRET`. |
| `CLERK_SECRET_KEY` | Required by account sync to retrieve the verified primary email from Clerk's Backend API. |
| `GOOGLE_CONNECT_ON` | Keep `0` until Google OAuth consent/scopes are approved; set `1` only after verification. |
| `TEST_MODE` | `0` in production. |

Plus the binding `DB` to the D1 database, declared in `wrangler.toml`.

**Deploy safely.** Use `./deploy.sh`, not a direct Pages deploy. It applies
ordinary configuration as plain-text variables and writes API keys/signing keys
with `wrangler pages secret put`. Keep `.env.local` out of Git; the tracked
`.env.example` contains placeholders only. Do not place credentials in
`wrangler.toml`.

## Deploying

```bash
export CLOUDFLARE_API_TOKEN=...      # Pages Edit + D1 Edit on the NahaLabs account
export CLOUDFLARE_ACCOUNT_ID=655bd72036df93c103f655230cf9ade7
cp .env.example .env.local           # fill in the secrets
./deploy.sh                          # deploys and re-applies env vars
```

Deploying to a staging project instead of live: `PROJECT=nahalabs-bookings-next ./deploy.sh`.

Database changes: `npx wrangler d1 execute nahalabs-bookings --remote --file schema.sql`.

## Database

`schema.sql` is the real schema, read back from the live database. The tables
that matter:

- `users` — one row per host: email, name, display name, `slug` (the booking link), time zone, meeting title, `durations`, `clerk_user_id`.
- `availability` — one row per weekday range: `weekday` 0-6, `start_min`, `end_min` (minutes from midnight, host's time zone).
- `bookings` — one row per booking. **`start_ts` is epoch milliseconds**, not seconds. `reminders` is a JSON array of minutes-before.
- `host_settings` — meeting location / video link per host.
- `mail_outbox`, `mail_events`, `reminders_sent` — email log and reminder bookkeeping.
- `sessions`, `password_resets`, `ratelimit`, `google_accounts` — from the old app; unused by this one except `ratelimit`.

## Google Calendar

The Google Calendar OAuth routes are optional and remain disabled by default.
The old unverified OAuth client caused an Access blocked screen, so do not set
`GOOGLE_CONNECT_ON=1` until the consent screen, privacy policy, scopes and
redirect URI have been reviewed and approved. With the flag off, the booking
flow still works using email invitations and the private `.ics` host feed.

When enabled, a booking is inserted into the host's primary Google Calendar
with the guest's email as an attendee and `sendUpdates=all`. Reschedules patch
the same event and cancellations delete it with attendee updates. If the
provider cannot be checked while conflict detection is active, public slot
discovery and writes fail closed instead of advertising an unverified slot.

## Notes and history

`NOTES.md` records how the original app behaved, what was recovered from the
live site, and what changed in this rebuild. Read it before changing behaviour.

## Cleanup checklist after a migration

Anything created for a migration (staging project, DNS records, API tokens,
test accounts, extra mail keys) is listed with its exact name and where to
revoke or delete it in the migration report that accompanies this repository.

## Hours, meeting length and slot interval

Three separate settings, because they are three different things:

| Setting | Where | What it does |
| --- | --- | --- |
| Weekly hours | Dashboard, Weekly hours | The blocks a host will meet in. A day can hold up to six blocks (a morning and an evening, say). Blocks on the same day may not overlap. |
| Meeting length | Dashboard, Your details | How long the meeting runs. |
| Slot interval | Dashboard, Your details | How often a start time is offered. A 45-minute meeting can start every 15 minutes, every 45, or every hour. Stored in `host_settings.slot_min`; null means 15. |

`host_settings.slot_min` arrives with `migrations/2026-12-14-slot-interval.sql`.
The code falls back to 15 minutes until that column exists, so deploying before
the migration does not break anything:

```bash
npx wrangler d1 execute nahalabs-bookings --remote --file migrations/2026-12-14-slot-interval.sql
```

## Rate limiting

`POST /api/u/<slug>/book` is public and unauthenticated, so it is limited to 12
bookings from one address in ten minutes and 40 against one host's page. The
counters live in the `ratelimit` table; a limiter failure never blocks a
booking. The response is `429` with `Retry-After`.

## Google Calendar, when a host connects one

The `.ics` feed needs nothing from Google. If a host has connected a calendar
(`GOOGLE_CONNECT_ON=1` and their own consent), a booking is also written into it,
a reschedule moves that event, and a cancellation - by the guest or by the host -
deletes it. A Google failure never changes the booking itself.

## 15 December release hardening

Before deploying this branch:

1. Apply the one-time D1 migration:
   `npx wrangler d1 execute nahalabs-bookings --remote --file migrations/2026-12-15-client-release.sql`.
2. Confirm `CLERK_SECRET_KEY` is present as a Pages secret. Account sync no longer trusts email/name values posted by the browser; it fetches Clerk's verified email address. If the secret is absent, sync returns a configuration error rather than creating an account from untrusted data.
3. Configure `REMINDER_CRON_KEY` as a Pages secret. Deploy the Worker and set its `CRON_SECRET` to the same value:
   `npx wrangler deploy --config reminder-worker/wrangler.toml`
   `npx wrangler secret put CRON_SECRET --config reminder-worker/wrangler.toml`
4. Run a real test booking to verify Resend delivery, a guest Gmail/Outlook calendar invitation, host notification, cancellation, rescheduling and the scheduled reminder path.

The Worker runs every five minutes and calls the production Pages endpoints for
reminders and outbox retries. A green Worker response proves only that the
endpoints returned success; use a test booking and inspect actual recipient
mailboxes before claiming delivery is operational.

Booking validation enforces a 15-minute minimum notice and a 180-day maximum
advance window. The public page initially displays 30 days. These are current
release defaults, not per-host settings.

The migration adds calendar event sequence numbers and per-recipient reminder
delivery records. Do not deploy the new handlers before applying it.

## Tests

```bash
npm test
```

`test/` runs the real handlers against an in-memory SQLite engine with the
network stubbed: the booking lifecycle (slots, booking, the refusals, the race
for one slot, reschedule, cancel, rate limiting), the reminder sweep, the
calendar file, and wall-clock conversion across daylight-saving changes.
`.github/workflows/test.yml` runs the same suite on every push and pull request.
## Tests

```bash
npm test
```

`test/` runs the real handlers against an in-memory SQLite engine with the
network stubbed: the booking lifecycle (slots, booking, the refusals, the race
for one slot, reschedule, cancel, rate limiting), the reminder sweep, the
calendar file, and wall-clock conversion across daylight-saving changes.
`.github/workflows/test.yml` runs the same suite on every push and pull request.
