# NahaLabs Bookings

The scheduling app behind https://bookings.nahalabs.co.za.

A host signs up with an email address and a six-digit code, gets a public
booking link, sets their working hours, and guests book straight from that
link. Both sides get a calendar invite by email, the guest gets reminders, and
every booking appears in the host's private calendar feed.

The `.ics` feed is the default calendar integration and always works. An
**optional** Google Calendar connect exists behind `GOOGLE_CONNECT_ON=1`: when it
is on, a host may connect their own calendar so busy times there stay out of
their booking page and new bookings are written into it. It never gates
anything. Leave the flag off and no button appears anywhere.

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
| `/api/cron/reminders` | GET | Sends due reminders. Call with `?key=<REMINDER_KEY>` from a cron trigger. |

## Environment variables

Set on the Pages project. Names only; values live in the dashboard and in
`.env.local`, never in this repository.

| Name | What it is |
| --- | --- |
| `SITE_URL` | Public base URL, used in emails and links. `https://bookings.nahalabs.co.za`. |
| `FROM_EMAIL` | Guest-facing sender, `NahaLabs Bookings <ai-solutions@nahalabs.co.za>`. |
| `HOST_FROM_EMAIL` | Host-facing sender, `NahaLabs Bookings <bookings@nahalabs.co.za>`. |
| `RESEND_API_KEY` | Resend key with Sending access on `nahalabs.co.za`. |
| `REMINDER_KEY` | Secret used to sign calendar feed tokens (HMAC). Changing it invalidates every host's feed link. |
| `TEST_MODE` | `0` in production. |

Plus the binding `DB` to the D1 database, declared in `wrangler.toml`.

**Deploy trap, read this.** `wrangler pages deploy` rewrites the project's
environment from `wrangler.toml [vars]`. Any variable that is not in that file
is removed from the project on the next deploy, and the app then silently stops
sending email. Use `./deploy.sh`, which deploys and then re-applies everything
from `.env.local`.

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

## Why there is no Google button

The old app offered "Connect Google Calendar" through a Google OAuth client
that only had sensitive scopes and was never verified by Google. Every user hit
a Google "Access blocked" screen and the app could not be used by anyone new.
The rebuild removed the Google flow entirely and replaced it with the private
`.ics` feed, which needs no Google review and no per-user consent screen.

If a Google integration is ever wanted again, it needs a Google Cloud project
with a verified OAuth consent screen, a published privacy policy on the same
domain as the home page, and Google's sensitive-scope review. That is a
multi-day process, not a code change.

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

## Tests

```bash
npm test
```

`test/` runs the real handlers against an in-memory SQLite engine with the
network stubbed: the booking lifecycle (slots, booking, the refusals, the race
for one slot, reschedule, cancel, rate limiting), the reminder sweep, the
calendar file, and wall-clock conversion across daylight-saving changes.
`.github/workflows/test.yml` runs the same suite on every push and pull request.
