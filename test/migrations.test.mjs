// Keep the fresh-install schema and one-time D1 release migrations aligned.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");
const sqlite = spawnSync("python3", ["-c", "import sqlite3; print(sqlite3.sqlite_version)"], { encoding: "utf8" });
const hasSqlite = sqlite.status === 0;

const BASELINE = `
CREATE TABLE bookings (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, date TEXT NOT NULL, start_min INTEGER NOT NULL,
  duration INTEGER NOT NULL, start_ts INTEGER NOT NULL, guest_name TEXT, guest_email TEXT,
  notes TEXT, status TEXT, created_at TEXT, reminders TEXT DEFAULT '[]', guest_tz TEXT
);
CREATE TABLE host_settings (user_id TEXT PRIMARY KEY, meeting_location TEXT, updated_at TEXT);
CREATE TABLE reminders_sent (booking_id TEXT NOT NULL, offset_min INTEGER NOT NULL, sent_at INTEGER NOT NULL,
  PRIMARY KEY (booking_id, offset_min));
CREATE TABLE mail_outbox (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, to_email TEXT, subject TEXT,
  payload TEXT, attempts INTEGER DEFAULT 0, last_error TEXT, status TEXT DEFAULT 'pending', sent_at INTEGER);
CREATE TABLE users (id TEXT PRIMARY KEY, clerk_user_id TEXT);
CREATE TABLE ratelimit (key TEXT NOT NULL, ts INTEGER);
INSERT INTO mail_outbox (id, ts, status) VALUES ('in_flight', 123, 'sending');
`;

test("ordered one-time migrations build the current schema from a pre-release database", { skip: !hasSqlite }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nahalabs-migrations-"));
  const freshDb = path.join(tmp, "fresh.sqlite");
  const legacyDb = path.join(tmp, "legacy.sqlite");
  const run = (db, sql) => {
    const proc = spawnSync("python3", ["-c", [
      "import sqlite3,sys",
      "connection=sqlite3.connect(sys.argv[1])",
      "connection.executescript(sys.stdin.read())",
      "connection.close()",
    ].join(";"), db], { input: sql, encoding: "utf8" });
    assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  };
  const cols = (db, table) => {
    const proc = spawnSync("python3", ["-c", [
      "import sqlite3,sys",
      "connection=sqlite3.connect(sys.argv[1])",
      "print('\\n'.join(row[1] for row in connection.execute('pragma table_info(' + repr(sys.argv[2]) + ')'))) ",
    ].join(";"), db, table], { encoding: "utf8" });
    assert.equal(proc.status, 0, proc.stderr);
    return proc.stdout.trim().split("\n");
  };
  const value = (db, sql) => {
    const proc = spawnSync("python3", ["-c", [
      "import sqlite3,sys",
      "connection=sqlite3.connect(sys.argv[1])",
      "print(connection.execute(sys.argv[2]).fetchone()[0])",
    ].join(";"), db, sql], { encoding: "utf8" });
    assert.equal(proc.status, 0, proc.stderr);
    return Number(proc.stdout.trim());
  };
  try {
    run(freshDb, read("schema.sql"));
    assert.ok(cols(freshDb, "bookings").includes("ics_sequence"));
    assert.ok(cols(freshDb, "reminders_sent").includes("guest_claimed_at"));
    assert.ok(cols(freshDb, "reminder_deliveries").includes("outbox_id"));
    assert.ok(cols(freshDb, "mail_outbox").includes("next_attempt_at"));

    run(legacyDb, BASELINE);
    for (const migration of [
      "migrations/2026-12-14-slot-interval.sql",
      "migrations/2026-12-15-client-release.sql",
      "migrations/2026-12-16-release-hardening.sql",
    ]) run(legacyDb, read(migration));
    assert.ok(cols(legacyDb, "host_settings").includes("slot_min"));
    assert.ok(cols(legacyDb, "host_settings").includes("min_notice_min"));
    assert.ok(cols(legacyDb, "host_settings").includes("max_days_ahead"));
    assert.ok(cols(legacyDb, "bookings").includes("ics_sequence"));
    assert.ok(cols(legacyDb, "reminders_sent").includes("guest_claimed_at"));
    assert.ok(cols(legacyDb, "reminder_deliveries").includes("outbox_id"));
    assert.ok(cols(legacyDb, "mail_outbox").includes("next_attempt_at"));
    assert.equal(value(legacyDb, "SELECT claimed_at FROM mail_outbox WHERE id = 'in_flight'"), 123,
      "an in-flight old outbox job keeps its claim age during upgrade");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
