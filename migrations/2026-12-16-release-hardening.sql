-- One-time release-hardening migration. Apply after the 14 Dec slot-interval
-- migration AND migrations/2026-12-15-client-release.sql. That earlier migration
-- adds bookings.ics_sequence and creates reminder_deliveries.
ALTER TABLE host_settings ADD COLUMN min_notice_min INTEGER NOT NULL DEFAULT 60;
ALTER TABLE host_settings ADD COLUMN max_days_ahead INTEGER NOT NULL DEFAULT 90;

-- Existing reminder rows were fully delivered by the old implementation, so
-- preserve them as sent. New rows are inserted explicitly as pending by code.
ALTER TABLE reminders_sent ADD COLUMN guest_status TEXT NOT NULL DEFAULT 'sent';
ALTER TABLE reminders_sent ADD COLUMN host_status TEXT NOT NULL DEFAULT 'sent';
ALTER TABLE reminders_sent ADD COLUMN guest_sent_at INTEGER;
ALTER TABLE reminders_sent ADD COLUMN host_sent_at INTEGER;
ALTER TABLE reminders_sent ADD COLUMN guest_claimed_at INTEGER;
ALTER TABLE reminders_sent ADD COLUMN host_claimed_at INTEGER;
ALTER TABLE mail_outbox ADD COLUMN claimed_at INTEGER;
ALTER TABLE mail_outbox ADD COLUMN next_attempt_at INTEGER;
-- Preserve the age of jobs claimed by the previous outbox implementation.
UPDATE mail_outbox SET claimed_at = ts WHERE status = 'sending' AND claimed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_mail_outbox_due ON mail_outbox(status, next_attempt_at, ts);
CREATE INDEX IF NOT EXISTS idx_mail_outbox_claimed ON mail_outbox(status, claimed_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_clerk_user_id ON users(clerk_user_id) WHERE clerk_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bookings_user_start ON bookings(user_id, start_ts, status);
CREATE INDEX IF NOT EXISTS idx_bookings_user_date ON bookings(user_id, date, status, start_min);
CREATE INDEX IF NOT EXISTS idx_bookings_status_start ON bookings(status, start_ts);
CREATE INDEX IF NOT EXISTS idx_ratelimit_key_ts ON ratelimit(key, ts);
