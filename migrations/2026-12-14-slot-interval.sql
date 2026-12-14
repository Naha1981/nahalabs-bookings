-- How often a start time is offered, separate from how long the meeting runs.
-- Null means 15 minutes, which is what the app used before this column existed.
-- Safe to run once against the live D1 database:
--   npx wrangler d1 execute nahalabs-bookings --remote --file migrations/2026-12-14-slot-interval.sql
ALTER TABLE host_settings ADD COLUMN slot_min INTEGER;
