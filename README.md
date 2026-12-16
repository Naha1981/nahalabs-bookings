# NahaLabs Bookings

A small, early-release **one-to-one booking page**. A host sets weekly availability, a meeting title and one or more meeting lengths; a guest picks an available time in their own time zone and can later manage that booking from its private link.

This is not a Calendly or Cal.com replacement. Team and group bookings, payments, date-specific availability exceptions, buffers, embeds, webhooks, Outlook sync and video-provider integrations are not included. Provider behavior and a production rollout have not been verified as part of this work.

## Current release status

- The code has local automated tests; run `npm run check && npm test` before release.
- `migrations/2026-12-15-client-release.sql` and `migrations/2026-12-16-release-hardening.sql` are **not applied automatically**. Check migration history and apply any missing migrations in order before deploying code that uses their columns.
- `./deploy.sh` has not been run from this worktree. No production deployment or live provider test is implied.
- Clerk, Resend, Turnstile, Google Calendar, the reminder scheduler and calendar-client behavior need environment-specific verification.
- Privacy and terms are not published yet. Do not submit sensitive information until those notices have been reviewed and published.

## Stack

| Area | Implementation |
| --- | --- |
| Front end | Plain HTML, CSS and JavaScript in `site/`; no build step. |
| API | Cloudflare Pages Functions in `functions/`. |
| Database | Cloudflare D1 / SQLite; fresh schema in `schema.sql`. |
| Authentication | Clerk email-code sign-in; the API verifies Clerk sessions and account identity. |
| Email | Resend; messages are written to a durable outbox, attempted immediately, then retried with backoff. Provider acceptance is not proof of inbox delivery. |
| Abuse checks | Cloudflare Turnstile plus IP, host and recipient rate limits. Production booking creation fails closed if required Turnstile configuration or verification is unavailable. |
| Calendar | `.ics` attachments, a private host calendar feed, and optional Google Calendar code behind `GOOGLE_CONNECT_ON=1`. The Google integration is disabled by default and is not live-tested here. |

## Important behavior

- Booking and reschedule writes validate availability again on the server. Conflicts are compared by epoch-millisecond intervals, not by display date or start minute alone.
- Host time zones are stored with weekly wall-clock availability. Bookings store an authoritative `start_ts`; the guest's valid IANA time zone is preserved separately for guest-facing messages.
- Hosts can set minimum notice and a maximum booking horizon. The API enforces both when showing and writing slots; the dashboard controls them.
- Booking updates increment `ics_sequence`, so a new calendar invitation supersedes the previous revision and a cancellation can withdraw it.
- Reminder delivery is tracked per recipient. Both scheduled endpoints accept POST and support a bearer secret or `x-reminder-key`; GET temporarily retains the old `?key=` form for compatibility. A Durable Object Worker calls `/api/cron/reminders` and `/api/cron/outbox` every five minutes. Keep `REMINDER_KEY` only while migrating an existing scheduler or private calendar-feed subscription; query values may be logged, and feeds signed by the legacy key stop working when it is removed.
- Cancellation and booking screens distinguish provider-accepted, queued-for-retry and failed email attempts; none claim that the message reached an inbox.
- Public manage links are bearer links based on an unguessable booking ID. Treat them like private links and do not publish them.

## Routes

| Route | Method | Purpose |
| --- | --- | --- |
| `/api/public-config` | GET | Public Turnstile site key and enforcement setting; never returns its secret. |
| `/api/clerk/sync` | POST | Verifies the signed-in Clerk subject and verified primary email, then links or creates a host row. |
| `/api/me` | GET | Signed-in host profile, availability, calendar settings and feed link. |
| `/api/profile` | POST | Saves host identity/display details, time zone, slug, location and slot interval. |
| `/api/host/settings` | GET/POST | Reads or saves meeting title, offered lengths, minimum notice and booking horizon. |
| `/api/availability` | GET/POST | Reads or replaces recurring weekly availability blocks. |
| `/api/bookings` | GET | Lists upcoming confirmed bookings for the signed-in host. |
| `/api/bookings/[id]/cancel` | POST | Host cancellation and guest notification attempt. |
| `/api/u/[slug]` | GET | Public host details and booking-window configuration. |
| `/api/u/[slug]/slots` | GET | Public available slots for a civil date in the selected guest time zone. |
| `/api/u/[slug]/book` | POST | Creates a booking after validation, rate limiting and Turnstile verification. |
| `/api/b/[id]` | GET/POST | Views, reschedules or cancels a booking through its private bearer link. |
| `/api/b/[id]/calendar.ics` | GET | Downloads an individual confirmed booking as an `.ics` file. |
| `/u/[slug]/calendar.ics` | GET | Private host feed, signed with `APP_SIGNING_KEY`. |
| `/api/cron/reminders` | GET/POST | Protected reminder sweep (`x-reminder-key` or bearer token; legacy GET `?key=` during transition). |
| `/api/cron/outbox` | GET/POST | Protected retry of due durable mail-outbox jobs. |
| `/api/google/start` | GET | Starts optional Google OAuth when enabled. |
| `/api/google/callback` | GET | Validates OAuth state and stores the authorized account. |
| `/api/google/disconnect` | POST | Removes the host's Google connection. |

## Database changes

`schema.sql` describes a **new** database. Do not apply it wholesale to an existing production database.

For an existing database, inspect its migration history first. Apply any missing migrations in this order: `migrations/2026-12-14-slot-interval.sql`, `migrations/2026-12-15-client-release.sql`, then `migrations/2026-12-16-release-hardening.sql`. The 15 Dec migration adds booking revision numbers and recipient-level reminder-delivery tracking; the 16 Dec migration adds booking-window settings, per-recipient reminder state and mail retry columns/indexes. Back up D1, confirm the target columns are absent, and check for duplicate non-null `clerk_user_id` values before applying the hardening migration (its unique index will reject duplicates). These `ALTER TABLE` statements are one-time operations and are not idempotent.

Duplicate-ID preflight:

```sql
SELECT clerk_user_id, COUNT(*) AS n
FROM users
WHERE clerk_user_id IS NOT NULL
GROUP BY clerk_user_id
HAVING COUNT(*) > 1;
```

Wrangler does not load `.env.local` for these manual migration commands; use an authenticated Wrangler session or export the required Cloudflare credentials first. Example only (confirm the database name, account and migration order first; replace the name if needed):

```bash
export D1_DATABASE_NAME=nahalabs-bookings
npx wrangler d1 execute "$D1_DATABASE_NAME" --remote \
  --file migrations/2026-12-14-slot-interval.sql
npx wrangler d1 execute "$D1_DATABASE_NAME" --remote \
  --file migrations/2026-12-15-client-release.sql
npx wrangler d1 execute "$D1_DATABASE_NAME" --remote \
  --file migrations/2026-12-16-release-hardening.sql
```

If any migration in this sequence is already recorded/applied, do not run it again; continue only with the next missing migration. Never run a schema migration against production as part of an unreviewed deploy.

## Configuration and secrets

Copy `.env.example` to `.env.local` (which is git-ignored), fill it from the correct Cloudflare, Clerk, Resend and Turnstile environments, and keep it private. Generate separate random values for `APP_SIGNING_KEY` and `REMINDER_CRON_KEY` (at least 32 characters each). Do not put secret values in `wrangler.toml`, source files, command-line arguments or chat.

The deploy helper requires:

- Cloudflare: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_D1_DATABASE_ID`; `D1_DATABASE_NAME` defaults to `nahalabs-bookings`, and `PROJECT` / `BRANCH` are optional (defaults: `nahalabs-bookings` / `main`).
- Site and mail: `SITE_URL`, `FROM_EMAIL`, `HOST_FROM_EMAIL`, `RESEND_API_KEY`.
- Clerk: `CLERK_ISSUER`, `CLERK_SECRET_KEY`. The browser publishable key is public and remains in `site/index.html` for the configured Clerk frontend.
- Protection: `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`; production uses `TURNSTILE_REQUIRED=1` and `TEST_MODE=0`.
- Booking security: `APP_SIGNING_KEY`, `REMINDER_CRON_KEY`; optional legacy `REMINDER_KEY` only during migration of the scheduler and any existing calendar-feed URLs signed with the old key.
- Optional Google Calendar: keep `GOOGLE_CONNECT_ON=0` until OAuth callback URLs, consent/scopes, account persistence, read/write behavior and user-facing disclosures have been separately checked. If set to `1`, provide `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. `GOOGLE_OAUTH_STATE_KEY` can optionally separate OAuth-state signing from the app key.

`npm run deploy` invokes `deploy.sh`/`scripts/deploy.py`. The helper builds a temporary Wrangler config, passes secret values to Wrangler on stdin, configures production and preview secrets, then deploys the `site/` Pages bundle. It does **not** apply migrations, configure a scheduler, test a provider, or verify the production site. Use this reviewed helper rather than a raw Pages deploy so required public variables and secrets are not accidentally omitted. Run it only after confirming project, branch, account and database IDs.

The Durable Object scheduler is a separate Worker in `reminder-worker/`. Its `PAGES_API_BASE` must be the intended Pages origin. Set Worker secret `CRON_SECRET` to the same value as Pages `REMINDER_CRON_KEY`, then deploy it separately (after the database migrations and Pages endpoints are ready):

```bash
npx wrangler secret put CRON_SECRET --config reminder-worker/wrangler.toml
npx wrangler deploy --config reminder-worker/wrangler.toml
```

The Worker arms a Durable Object alarm and runs both protected endpoints every five minutes; its control routes (including `/last` and `/run`) also require `Authorization: Bearer $CRON_SECRET`. Verify `/last` and the endpoint responses after setup. Do not run these commands until deployment is explicitly approved. The Pages deploy helper does not install or configure this Worker.

## Local verification

```bash
npm run check
npm test
python3 -m py_compile scripts/deploy.py
bash -n deploy.sh
```

The tests use an in-memory SQLite database and stubbed network calls. They cover booking creation and collision checks, guest-time-zone slot filtering, booking limits, reschedule/cancel revisions, reminder idempotency and retries, Turnstile fail-closed configuration, calendar availability failures, calendar files, and daylight-saving conversions. Passing these tests does not verify Cloudflare D1, Clerk, Resend, Turnstile, Google, a calendar app or the configured scheduler.

## Release checklist

1. Review this branch's diff and run the full test/syntax checks.
2. Verify and back up the existing D1 database; apply only the missing migrations in order.
3. Check every environment-specific value and required sender/site verification in Cloudflare, Clerk, Resend and Turnstile.
4. Keep Google disabled unless its separate OAuth and calendar tests are complete.
5. Deploy the Durable Object Worker with `CRON_SECRET` matching Pages `REMINDER_CRON_KEY`, then verify both scheduled endpoints and the five-minute cadence. Migrate any old external scheduler to the Worker and migrate existing calendar-feed subscriptions to their current dashboard links. Remove `REMINDER_KEY` only after both have moved; then delete that legacy secret from Pages production and preview. Verify first-run behavior without sending stale reminders.
6. Deploy only after an explicit release decision. Test with controlled accounts and mailboxes, confirm a guest-time-zone booking end-to-end, verify guest and host messages, calendar files/feed, reschedule, cancellation and reminder retries, and inspect logs.
7. Publish reviewed privacy and terms notices before inviting public use.

`NOTES.md` is a historical handover from earlier rebuild work; it is not the current operational guide. This README and the code/configuration in the current branch take precedence.
