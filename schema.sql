-- Fresh-install schema for NahaLabs Bookings.
-- Based on the D1 schema read on 12 Dec 2026, with release-hardening columns
-- and indexes included. Do not apply wholesale to an existing database; use migrations.
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, display_name TEXT, slug TEXT UNIQUE NOT NULL, pass_hash TEXT, salt TEXT, timezone TEXT DEFAULT 'Africa/Johannesburg', meeting_title TEXT DEFAULT 'Meeting', durations TEXT DEFAULT '[30]', created_at TEXT, clerk_user_id TEXT, meeting_room TEXT, is_test INTEGER DEFAULT 0);
CREATE UNIQUE INDEX idx_users_clerk_user_id ON users(clerk_user_id) WHERE clerk_user_id IS NOT NULL;
CREATE TABLE availability (user_id TEXT NOT NULL, weekday INTEGER NOT NULL, start_min INTEGER NOT NULL, end_min INTEGER NOT NULL);
CREATE TABLE bookings (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, date TEXT NOT NULL, start_min INTEGER NOT NULL, duration INTEGER NOT NULL, start_ts INTEGER NOT NULL, guest_name TEXT, guest_email TEXT, notes TEXT, status TEXT, created_at TEXT, reminders TEXT DEFAULT '[60]', guest_tz TEXT, google_event_id TEXT, google_meet_link TEXT, ics_sequence INTEGER NOT NULL DEFAULT 0);
CREATE TABLE host_settings (user_id TEXT PRIMARY KEY, meeting_location TEXT, updated_at TEXT, slot_min INTEGER, min_notice_min INTEGER NOT NULL DEFAULT 60, max_days_ahead INTEGER NOT NULL DEFAULT 90);
CREATE TABLE google_accounts (user_id TEXT PRIMARY KEY, email TEXT, refresh_token TEXT, connected_at INTEGER, calendar_write TEXT, calendar_check TEXT);
CREATE TABLE mail_outbox (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, to_email TEXT, subject TEXT, payload TEXT, attempts INTEGER DEFAULT 0, last_error TEXT, status TEXT DEFAULT 'pending', sent_at INTEGER, claimed_at INTEGER, next_attempt_at INTEGER);
CREATE TABLE mail_events (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, to_email TEXT, subject TEXT, attempts INTEGER, status TEXT, error TEXT);
CREATE TABLE reminders_sent (booking_id TEXT NOT NULL, offset_min INTEGER NOT NULL, sent_at INTEGER NOT NULL, guest_status TEXT NOT NULL DEFAULT 'sent', host_status TEXT NOT NULL DEFAULT 'sent', guest_sent_at INTEGER, host_sent_at INTEGER, guest_claimed_at INTEGER, host_claimed_at INTEGER, PRIMARY KEY (booking_id, offset_min));
CREATE TABLE reminder_deliveries (booking_id TEXT NOT NULL, offset_min INTEGER NOT NULL, recipient TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', outbox_id TEXT, created_at INTEGER NOT NULL, sent_at INTEGER, PRIMARY KEY (booking_id, offset_min, recipient));
CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE password_resets (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE ratelimit (key TEXT NOT NULL, ts INTEGER);

CREATE INDEX IF NOT EXISTS idx_mail_outbox_due ON mail_outbox(status, next_attempt_at, ts);
CREATE INDEX IF NOT EXISTS idx_mail_outbox_claimed ON mail_outbox(status, claimed_at);
CREATE INDEX IF NOT EXISTS idx_bookings_user_start ON bookings(user_id, start_ts, status);
CREATE INDEX IF NOT EXISTS idx_bookings_user_date ON bookings(user_id, date, status, start_min);
CREATE INDEX IF NOT EXISTS idx_bookings_status_start ON bookings(status, start_ts);
CREATE INDEX IF NOT EXISTS idx_ratelimit_key_ts ON ratelimit(key, ts);
CREATE INDEX IF NOT EXISTS idx_reminder_deliveries_status ON reminder_deliveries(status, created_at);
