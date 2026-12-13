# NahaLabs Bookings

The scheduling app behind https://bookings.nahalabs.co.za — a Cloudflare Pages
project (direct upload, no build step) with Pages Functions against D1.

## What is in this repository right now

`nahalabs-bookings-source-20261213.zip` is the complete source exactly as it was
deployed on 13 December 2026 (deployment `c78cdddf`):

```
site/            index.html, app.css, app-20261213c.js, robots.txt
functions/       Pages Functions: _lib.js and api/* (auth, profile, availability,
                 bookings, host page, slots, booking, guest manage, cron reminders,
                 calendar feed)
schema.sql       D1 schema
wrangler.toml    bindings; secrets are blanked (set RESEND_API_KEY, REMINDER_KEY)
NOTES.md         how the app works, what was fixed when, security notes
deploy.sh        the deploy command
```

Restore the tree with `unzip nahalabs-bookings-source-20261213.zip`.

The unpacked files could not be committed on the night the repo was created:
GitHub required sudo re-authentication before it would issue a push token, and
its emailed verification codes were not being delivered. The archive is the
same content and is safe to unpack over the repo once a token is available.
