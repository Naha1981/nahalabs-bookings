// The reminder sweep: who it writes to, in which zone, and that a send which
// fails is not quietly recorded as done.
import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv, mockNetwork, seedHost, futureDate, post } from "./support.mjs";
import { onRequestGet as sweep } from "../functions/api/cron/reminders.js";
import { onRequestGet as outboxSweep } from "../functions/api/cron/outbox.js";
import { onRequestPost as bookPost } from "../functions/api/u/[slug]/book.js";
import { onRequestPost as managePost } from "../functions/api/b/[token].js";

const net = mockNetwork();

const KEY = "test-cron-key-0123456789abcdef";

async function runSweep(env, key = KEY) {
  const res = await sweep({ request: new Request(`https://bookings.test/api/cron/reminders?key=${encodeURIComponent(key)}`), env });
  return { status: res.status, body: await res.json() };
}

// A booking whose 15-minute reminder fell due five minutes ago.
async function seedDueBooking(env, { guestTz = "America/New_York", reminders = [15] } = {}) {
  const start = Date.now() + 10 * 60 * 1000;
  await env.DB.prepare(`INSERT INTO bookings (id, user_id, date, start_min, duration, start_ts, guest_name, guest_email,
      notes, status, created_at, reminders, guest_tz) VALUES ('b1','u1','2026-12-20',540,30,?1,'Lerato Dube','lerato@test.co.za','','confirmed',?2,?3,?4)`)
    .bind(start, new Date().toISOString(), JSON.stringify(reminders), guestTz).run();
  return start;
}

test("the sweep refuses a request without the key", async () => {
  const env = makeEnv();
  assert.equal((await runSweep(env, "wrong")).status, 404);
  assert.equal((await runSweep(env, "")).status, 404);
});

test("a due reminder goes to the guest in the guest's zone and to the host in theirs", async () => {
  const env = makeEnv();
  await seedHost(env);
  await seedDueBooking(env);

  const r = await runSweep(env);
  assert.equal(r.status, 200);
  assert.equal(r.body.sent, 1);

  const guest = net.mailsTo("lerato@test.co.za").at(-1);
  assert.match(guest.subject, /Reminder/);
  assert.match(guest.subject, /America\/New York/, "the guest is given their own clock");
  const host = net.mailsTo("host@test.co.za").at(-1);
  assert.match(host.subject, /Africa\/Johannesburg/, "the host is given the host's clock");

  const marked = await env.DB.prepare("SELECT COUNT(*) AS n FROM reminders_sent WHERE booking_id = 'b1'").first();
  assert.equal(Number(marked.n), 1);
});

test("a reminder is never sent twice", async () => {
  const env = makeEnv();
  await seedHost(env);
  await seedDueBooking(env);
  await runSweep(env);
  const before = net.mails.length;
  const again = await runSweep(env);
  assert.equal(again.body.sent, 0);
  assert.equal(net.mails.length, before, "no second email for the same offset");
});

test("a failed send is retried on the next sweep instead of being marked sent", async () => {
  const env = makeEnv();
  await seedHost(env);
  await seedDueBooking(env);

  net.failMail = 1; // the first attempt fails upstream
  const first = await runSweep(env);
  assert.equal(first.body.queued, 1);
  assert.equal(first.body.failed, 0);
  assert.equal(first.body.sent, 0);
  const marked = await env.DB.prepare("SELECT COUNT(*) AS n FROM reminders_sent WHERE booking_id = 'b1'").first();
  assert.equal(Number(marked.n), 0, "nothing is recorded as fully sent while one recipient is pending");

  const outbox = await outboxSweep({
    request: new Request(`https://bookings.test/api/cron/outbox?key=${encodeURIComponent(KEY)}`),
    env,
  });
  assert.equal(outbox.status, 200);
  assert.equal((await outbox.json()).sent, 1, "the queued guest email retries through the outbox");

  const after = await env.DB.prepare("SELECT COUNT(*) AS n FROM reminders_sent WHERE booking_id = 'b1'").first();
  assert.equal(Number(after.n), 1, "the reminder is complete once both recipients have received it");
});

test("a booking that is cancelled gets no reminder", async () => {
  const env = makeEnv();
  await seedHost(env);
  await seedDueBooking(env);
  await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = 'b1'").run();
  const before = net.mails.length;
  const r = await runSweep(env);
  assert.equal(r.body.sent, 0);
  assert.equal(net.mails.length, before);
});

test("moving a booking re-arms its reminder at the new time", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 15 });
  const date = futureDate();
  const created = await bookPost({
    params: { slug: "thabo" },
    request: post("/api/u/thabo/book", {
      date, duration: 30, start_min: 9 * 60, guest_name: "Lerato Dube", guest_email: "lerato@test.co.za",
      reminders: [15], guest_tz: "Africa/Johannesburg",
    }, { "cf-connecting-ip": "41.1.1.1" }),
    env,
  });
  const booking = await created.json();
  assert.equal(booking.ok, true, JSON.stringify(booking));

  // Pretend the reminder for the old time already went out.
  await env.DB.prepare("INSERT INTO reminders_sent (booking_id, offset_min, sent_at) VALUES (?1, 15, 1)").bind(booking.id).run();

  const moved = await managePost({
    params: { token: booking.id },
    request: post(`/api/b/${booking.id}`, { action: "reschedule", date, start_min: 11 * 60 }),
    env,
  });
  assert.equal(moved.status, 200);

  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM reminders_sent WHERE booking_id = ?1").bind(booking.id).first();
  assert.equal(Number(left.n), 0, "the old mark is cleared, so the new time reminds again");
});
