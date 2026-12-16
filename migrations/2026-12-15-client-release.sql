-- Apply once before deploying the release-readiness code.
-- Sequence numbers let calendar clients distinguish repeated reschedules.
ALTER TABLE bookings ADD COLUMN ics_sequence INTEGER NOT NULL DEFAULT 0;

-- Each recipient gets independent reminder delivery tracking.
CREATE TABLE IF NOT EXISTS reminder_deliveries (
  booking_id TEXT NOT NULL,
  offset_min INTEGER NOT NULL,
  recipient TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  outbox_id TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  PRIMARY KEY (booking_id, offset_min, recipient)
);

CREATE INDEX IF NOT EXISTS bookings_user_start_idx ON bookings(user_id, start_ts, status);
CREATE INDEX IF NOT EXISTS bookings_user_date_idx ON bookings(user_id, date, status);
CREATE INDEX IF NOT EXISTS mail_outbox_status_idx ON mail_outbox(status, ts);
CREATE INDEX IF NOT EXISTS reminder_deliveries_status_idx ON reminder_deliveries(status, created_at);
