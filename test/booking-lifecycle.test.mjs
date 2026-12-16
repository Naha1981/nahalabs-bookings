// The whole booking lifecycle, driven through the real handlers: slots, a
// booking, the refusals, a reschedule, a cancellation, and what the host's
// calendar sees.
import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv, mockNetwork, clerkKeys, seedHost, futureDate, pastDate, post } from "./support.mjs";
import { onRequestGet as slotsGet } from "../functions/api/u/[slug]/slots.js";
import { onRequestPost as bookPost } from "../functions/api/u/[slug]/book.js";
import { onRequestGet as manageGet, onRequestPost as managePost } from "../functions/api/b/[token].js";
import { onRequestPost as hostCancel } from "../functions/api/bookings/[id]/cancel.js";
import { onRequestPost as profilePost } from "../functions/api/profile.js";
import { onRequestPost as availabilityPost, onRequestGet as availabilityGet } from "../functions/api/availability.js";
import { onRequestPost as settingsPost, onRequestGet as settingsGet } from "../functions/api/host/settings.js";
import { onRequestGet as publicHostGet } from "../functions/api/u/[slug].js";
import { onRequestGet as bookingsGet } from "../functions/api/bookings.js";
import { startTs } from "../functions/_lib.js";

const net = mockNetwork();
const keys = await clerkKeys();
net.jwk = keys.jwk;

const IP_A = { "cf-connecting-ip": "41.0.0.10" };
const IP_B = { "cf-connecting-ip": "41.0.0.11" };
const auth = async () => ({ authorization: `Bearer ${await keys.token("user_host")}` });

async function slots(env, { date, duration = 30, slug = "thabo", timezone = "" }) {
  const tz = timezone ? `&timezone=${encodeURIComponent(timezone)}` : "";
  const res = await slotsGet({
    params: { slug },
    request: new Request(`https://bookings.test/api/u/${slug}/slots?date=${date}&duration=${duration}${tz}`),
    env,
  });
  return { status: res.status, body: await res.json() };
}

async function book(env, payload, headers = IP_A) {
  const slug = payload.slug || "thabo";
  const res = await bookPost({ params: { slug }, request: post(`/api/u/${slug}/book`, payload, headers), env });
  return { status: res.status, body: await res.json() };
}

async function manage(env, id, payload) {
  const res = await managePost({ params: { token: id }, request: post(`/api/b/${id}`, payload), env });
  return { status: res.status, body: await res.json() };
}

const guestPayload = (date, over = {}) => ({
  date, duration: 30, start_min: 9 * 60,
  guest_name: "Lerato Dube", guest_email: "lerato@test.co.za",
  reminders: [15, 60], guest_tz: "Africa/Johannesburg", notes: "First chat", ...over,
});

async function connectGoogle(env, userId = "u1") {
  await env.DB.prepare(`INSERT INTO google_accounts (user_id, email, refresh_token, connected_at, calendar_write, calendar_check)
      VALUES (?1,'host@test.co.za','refresh-token',1,'primary','primary')`).bind(userId).run();
}

test("slots follow the host's hours, both blocks, and the slot interval", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const { body } = await slots(env, { date: futureDate() });
  assert.equal(body.step, 30);
  assert.deepEqual(body.slots.map((s) => s.time),
    ["09:00", "09:30", "10:00", "10:30", "11:00", "11:30", "13:00", "13:30", "14:00", "14:30", "15:00", "15:30", "16:00", "16:30"]);
});

test("the slot interval is separate from the meeting length", async () => {
  const env = makeEnv();
  await seedHost(env, { durations: [45], slotMin: 15 });
  const { body } = await slots(env, { date: futureDate(), duration: 45 });
  const times = body.slots.map((s) => s.time);
  assert.ok(times.includes("09:00"));
  assert.ok(times.includes("09:15"), "a 45-minute meeting can start every 15 minutes");
  assert.ok(times.includes("11:15"));
  assert.ok(!times.includes("11:30"), "11:30 + 45 minutes runs past the end of the morning block");
});

test("slots are filtered by the selected guest civil day, not the host date", async () => {
  const env = makeEnv();
  await seedHost(env, { tz: "Africa/Johannesburg", slotMin: 30 });
  const date = futureDate(60);
  const { status, body } = await slots(env, { date, timezone: "America/Los_Angeles" });
  assert.equal(status, 200);
  assert.equal(body.guest_timezone, "America/Los_Angeles");
  const guestDates = body.slots.map((slot) => new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(slot.ts)));
  assert.ok(guestDates.every((guestDate) => guestDate === date), "every returned instant falls on the requested date for the guest");
  const nextHostDate = new Date(`${date}T12:00:00Z`);
  nextHostDate.setUTCDate(nextHostDate.getUTCDate() + 1);
  assert.ok(body.slots.some((slot) => slot.date === nextHostDate.toISOString().slice(0, 10)),
    "a late host slot can belong to the selected guest date on the following host date");
});

test("a booking lands, both sides are told, and the invite carries the chosen alarm", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const date = futureDate();
  const r = await book(env, guestPayload(date));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.mail.guest, true);
  assert.equal(r.body.mail.host, true);

  const guest = net.mailsTo("lerato@test.co.za").at(-1);
  assert.match(guest.subject, /^Confirmed: Intro call with Thabo Mokoena/);
  const ics = Buffer.from(guest.attachments[0].content, "base64").toString("utf8");
  assert.match(ics, /BEGIN:VALARM/);
  assert.match(ics, /TRIGGER:-PT15M/, "the closest chosen reminder becomes the calendar alarm");
  assert.match(ics, /ATTENDEE;RSVP=TRUE:mailto:lerato@test\.co\.za/);

  const row = await env.DB.prepare("SELECT reminders, guest_tz, status FROM bookings WHERE id = ?1").bind(r.body.id).first();
  assert.deepEqual(JSON.parse(row.reminders), [15, 60]);
  assert.equal(row.guest_tz, "Africa/Johannesburg");
  assert.equal(row.status, "confirmed");
});

test("the same slot cannot be taken twice, even in the same instant", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const date = futureDate();
  const [a, b] = await Promise.all([
    book(env, guestPayload(date, { guest_email: "one@test.co.za" }), IP_A),
    book(env, guestPayload(date, { guest_email: "two@test.co.za" }), IP_B),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE date = ?1").bind(date).first();
  assert.equal(Number(count.n), 1);
});

test("different meeting lengths cannot overlap by timestamp", async () => {
  const env = makeEnv();
  await seedHost(env, { durations: [30, 60], slotMin: 15 });
  const date = futureDate(45);
  const first = await book(env, guestPayload(date, { duration: 60, guest_email: "long@test.co.za" }), IP_A);
  assert.equal(first.status, 200);
  const overlap = await book(env, guestPayload(date, {
    duration: 30, start_min: 9 * 60 + 45, guest_email: "overlap@test.co.za",
  }), IP_B);
  assert.equal(overlap.status, 409);
});

test("a time outside the host's hours is refused", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const date = futureDate();
  const lunch = await book(env, guestPayload(date, { start_min: 12 * 60 + 30 }), IP_A);
  assert.equal(lunch.status, 400);
  assert.match(lunch.body.error, /outside the host's hours/);
  const early = await book(env, guestPayload(date, { start_min: 8 * 60 }), IP_B);
  assert.equal(early.status, 400);
});

test("a day with no hours at all cannot be booked", async () => {
  const env = makeEnv();
  await seedHost(env, { days: [], slotMin: 30 });
  const r = await book(env, guestPayload(futureDate()));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /outside the host's hours/);
});

test("a time in the past is refused", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const r = await book(env, guestPayload(pastDate()));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /already passed/);
});

test("a meeting length the host does not offer is refused", async () => {
  const env = makeEnv();
  await seedHost(env, { durations: [30], slotMin: 15 });
  const r = await book(env, guestPayload(futureDate(), { duration: 45 }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /length is not offered/);
});

test("a start that is not on the host's slot grid is refused", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const r = await book(env, guestPayload(futureDate(), { start_min: 9 * 60 + 15 }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /outside the host's hours/);
});

test("a bad guest email is refused", async () => {
  const env = makeEnv();
  await seedHost(env);
  const r = await book(env, guestPayload(futureDate(), { guest_email: "not-an-email" }));
  assert.equal(r.status, 400);
});

test("minimum notice and maximum booking horizon are enforced by the write endpoint", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 15 });
  await env.DB.prepare("UPDATE host_settings SET min_notice_min = ?1, max_days_ahead = ?2 WHERE user_id = 'u1'")
    .bind(30 * 24 * 60, 40).run();

  const tooSoon = await book(env, guestPayload(futureDate(10), { guest_email: "notice@test.co.za" }));
  assert.equal(tooSoon.status, 400);
  assert.match(tooSoon.body.error, /at least 43200 minutes/);
  const tooFar = await book(env, guestPayload(futureDate(50), { guest_email: "horizon@test.co.za" }));
  assert.equal(tooFar.status, 400);
  assert.match(tooFar.body.error, /only be made 40 days ahead/);
});

test("host booking settings round-trip and are exposed on the public booking page", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 20 });
  const settingsHeaders = await auth();
  const before = await settingsGet({ request: new Request("https://bookings.test/api/host/settings", { headers: settingsHeaders }), env });
  assert.equal(before.status, 200);
  assert.equal((await before.json()).min_notice_min, 60);

  const saved = await settingsPost({
    request: post("/api/host/settings", {
      meeting_title: "Planning chat", durations: [15, 45, 90], min_notice_min: 120, max_days_ahead: 180,
    }, await auth()),
    env,
  });
  assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));
  const settings = await settingsGet({ request: new Request("https://bookings.test/api/host/settings", { headers: settingsHeaders }), env });
  const settingsBody = await settings.json();
  assert.deepEqual(settingsBody.durations, [15, 45, 90]);
  assert.equal(settingsBody.meeting_title, "Planning chat");
  assert.equal(settingsBody.slot_min, 20, "saving booking defaults preserves the slot interval");
  assert.equal(settingsBody.min_notice_min, 120);
  assert.equal(settingsBody.max_days_ahead, 180);

  const publicResponse = await publicHostGet({ params: { slug: "thabo" }, env });
  const publicBody = await publicResponse.json();
  assert.equal(publicBody.host.max_days_ahead, 180);
  assert.equal(publicBody.host.min_notice_min, 120);
  assert.deepEqual(publicBody.host.durations, [15, 45, 90]);
});

test("the guest management view exposes the saved rescheduling policy", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const created = await book(env, guestPayload(futureDate(10), { guest_email: "reschedule-policy@test.co.za" }));
  assert.equal(created.status, 200);
  await env.DB.prepare(`UPDATE host_settings SET min_notice_min = 75, max_days_ahead = 45 WHERE user_id = 'u1'`).run();

  const response = await manageGet({ params: { token: created.body.id }, env });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.host.slot_min, 30);
  assert.equal(body.host.min_notice_min, 75);
  assert.equal(body.host.max_days_ahead, 45);
});

test("the host dashboard list contains upcoming confirmed bookings, soonest first", async () => {
  const env = makeEnv();
  await seedHost(env);
  const date = futureDate(25);
  const earlier = startTs(date, 9 * 60, "Africa/Johannesburg");
  const later = startTs(date, 10 * 60, "Africa/Johannesburg");
  for (const [id, start, startMin, status] of [
    ["later", later, 10 * 60, "confirmed"], ["past", Date.now() - 3600000, 8 * 60, "confirmed"],
    ["cancelled", later + 3600000, 11 * 60, "cancelled"], ["earlier", earlier, 9 * 60, "confirmed"],
  ]) {
    await env.DB.prepare(`INSERT INTO bookings
      (id, user_id, date, start_min, duration, start_ts, guest_name, guest_email, status, created_at, reminders)
      VALUES (?1,'u1',?2,?3,30,?4,?5,'guest@test.co.za',?6,?7,'[]')`)
      .bind(id, date, startMin, start, id, status, new Date().toISOString()).run();
  }
  const response = await bookingsGet({
    request: new Request("https://bookings.test/api/bookings", { headers: await auth() }), env,
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.bookings.map(booking => booking.id), ["earlier", "later"]);
});

test("the guest moves the booking: reminders re-arm and the host's calendar event moves", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  await connectGoogle(env);
  const date = futureDate();
  const created = await book(env, guestPayload(date));
  assert.equal(created.status, 200);
  await env.DB.prepare("UPDATE bookings SET google_event_id = 'evt_1' WHERE id = ?1").bind(created.body.id).run();
  await env.DB.prepare("INSERT INTO reminders_sent (booking_id, offset_min, sent_at) VALUES (?1, 60, 1)").bind(created.body.id).run();

  const moved = await manage(env, created.body.id, { action: "reschedule", date, start_min: 10 * 60 });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));

  const sent = await env.DB.prepare("SELECT COUNT(*) AS n FROM reminders_sent WHERE booking_id = ?1").bind(created.body.id).first();
  assert.equal(Number(sent.n), 0, "the old reminder marks are cleared so the new time reminds again");

  const patch = net.google.filter((g) => g.method === "PATCH" && g.url.includes("/events/evt_1")).at(-1);
  assert.ok(patch, "the event on the host's calendar is updated");
  assert.equal(patch.body.start.dateTime, new Date(moved.body.start_ts).toISOString());
  assert.equal(patch.body.start.timeZone, "Africa/Johannesburg");
});

test("a move outside the host's hours, or into the past, is refused", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const date = futureDate();
  const created = await book(env, guestPayload(date, { guest_email: "mover@test.co.za" }));
  assert.equal(created.status, 200);

  const night = await manage(env, created.body.id, { action: "reschedule", date, start_min: 3 * 60 });
  assert.equal(night.status, 400);
  assert.match(night.body.error, /outside the host's hours/);

  const back = await manage(env, created.body.id, { action: "reschedule", date: pastDate(), start_min: 9 * 60 });
  assert.equal(back.status, 400);
  assert.match(back.body.error, /already passed/);

  const unchanged = await env.DB.prepare("SELECT date, start_min FROM bookings WHERE id = ?1").bind(created.body.id).first();
  assert.equal(unchanged.date, date);
  assert.equal(Number(unchanged.start_min), 9 * 60, "a refused move changes nothing");
});

test("moving onto a taken slot is refused", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const date = futureDate();
  const first = await book(env, guestPayload(date, { start_min: 9 * 60, guest_email: "a@test.co.za" }), IP_A);
  const second = await book(env, guestPayload(date, { start_min: 10 * 60, guest_email: "b@test.co.za" }), IP_B);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const clash = await manage(env, second.body.id, { action: "reschedule", date, start_min: 9 * 60 });
  assert.equal(clash.status, 409);
});

test("calendar revisions increase on each successful reschedule and cancellation", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const date = futureDate(55);
  const created = await book(env, guestPayload(date, { guest_email: "revision@test.co.za" }));
  assert.equal(created.status, 200);
  const initial = await env.DB.prepare("SELECT ics_sequence FROM bookings WHERE id = ?1").bind(created.body.id).first();
  assert.equal(Number(initial.ics_sequence), 0);

  const moved = await manage(env, created.body.id, { action: "reschedule", date, start_min: 10 * 60 });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.ics_sequence, 1);
  const cancelled = await manage(env, created.body.id, { action: "cancel" });
  assert.equal(cancelled.status, 200);
  const after = await env.DB.prepare("SELECT ics_sequence, status FROM bookings WHERE id = ?1").bind(created.body.id).first();
  assert.equal(Number(after.ics_sequence), 2);
  assert.equal(after.status, "cancelled");
  const repeated = await manage(env, created.body.id, { action: "cancel" });
  assert.equal(repeated.status, 200);
  const unchanged = await env.DB.prepare("SELECT ics_sequence FROM bookings WHERE id = ?1").bind(created.body.id).first();
  assert.equal(Number(unchanged.ics_sequence), 2);
});

test("the guest cancels: they get the confirmation, the host is told, the event is removed", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  await connectGoogle(env);
  const date = futureDate();
  const created = await book(env, guestPayload(date, { guest_email: "canceller@test.co.za" }));
  await env.DB.prepare("UPDATE bookings SET google_event_id = 'evt_9' WHERE id = ?1").bind(created.body.id).run();

  const cancelled = await manage(env, created.body.id, { action: "cancel" });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, "cancelled");

  const toGuest = net.mailsTo("canceller@test.co.za").at(-1);
  assert.match(toGuest.subject, /^Cancelled: Intro call/);
  const ics = Buffer.from(toGuest.attachments[0].content, "base64").toString("utf8");
  assert.match(ics, /METHOD:CANCEL/);
  assert.match(ics, /STATUS:CANCELLED/);

  assert.ok(net.mailsTo("host@test.co.za").some((m) => /Cancelled: Lerato Dube/.test(m.subject)), "the host is told");
  assert.ok(net.google.some((g) => g.method === "DELETE" && g.url.includes("/events/evt_9")), "the host's calendar event is deleted");
});

test("the host cancels from the dashboard", async () => {
  const env = makeEnv({ SITE_URL: "https://bookings.test/" });
  await seedHost(env, { slotMin: 30 });
  await connectGoogle(env);
  const created = await book(env, guestPayload(futureDate(), { guest_email: "hostcancel@test.co.za" }));
  await env.DB.prepare("UPDATE bookings SET google_event_id = 'evt_5' WHERE id = ?1").bind(created.body.id).run();
  await env.DB.prepare("INSERT INTO reminders_sent (booking_id, offset_min, sent_at) VALUES (?1, 15, 1)")
    .bind(created.body.id).run();
  const staleReminderId = `reminder:${created.body.id}:0:15:guest`;
  await env.DB.prepare(`INSERT INTO mail_outbox
      (id, ts, to_email, subject, payload, attempts, status, next_attempt_at)
    VALUES (?1, ?2, 'hostcancel@test.co.za', 'Old reminder', ?3, 0, 'pending', ?2)`)
    .bind(staleReminderId, Date.now(), JSON.stringify({ to: "hostcancel@test.co.za", subject: "Old reminder", text: "Old time" })).run();
  await env.DB.prepare(`INSERT INTO reminder_deliveries
      (booking_id, offset_min, recipient, status, outbox_id, created_at)
    VALUES (?1, 15, 'guest', 'pending', ?2, ?3)`)
    .bind(created.body.id, staleReminderId, Date.now()).run();

  const res = await hostCancel({
    params: { id: created.body.id },
    request: new Request(`https://bookings.test/api/bookings/${created.body.id}/cancel`, { method: "POST", headers: await auth() }),
    env,
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).mail.guest, "accepted");
  const toGuest = net.mailsTo("hostcancel@test.co.za").at(-1);
  assert.match(toGuest.subject, /^Cancelled: Intro call/);
  assert.match(toGuest.text, /https:\/\/bookings\.test\/u\/thabo/);
  assert.doesNotMatch(toGuest.text, /bookings\.test\/\/u/);
  const reminders = await env.DB.prepare("SELECT COUNT(*) AS n FROM reminders_sent WHERE booking_id = ?1")
    .bind(created.body.id).first();
  const deliveries = await env.DB.prepare("SELECT COUNT(*) AS n FROM reminder_deliveries WHERE booking_id = ?1")
    .bind(created.body.id).first();
  const stale = await env.DB.prepare("SELECT status FROM mail_outbox WHERE id = ?1").bind(staleReminderId).first();
  assert.equal(Number(reminders.n), 0);
  assert.equal(Number(deliveries.n), 0);
  assert.equal(stale.status, "failed");
  assert.ok(net.google.some((g) => g.method === "DELETE" && g.url.includes("/events/evt_5")));
});

test("the public booking endpoint is rate limited per address", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const date = futureDate();
  const statuses = [];
  for (let i = 0; i < 13; i++) {
    const r = await book(env, guestPayload(date, { start_min: 9 * 60, guest_email: `burst${i}@test.co.za` }), { "cf-connecting-ip": "41.9.9.9" });
    statuses.push(r.status);
  }
  assert.equal(statuses[0], 200);
  assert.equal(statuses.at(-1), 429, `statuses: ${statuses.join(",")}`);
  const other = await book(env, guestPayload(date, { start_min: 10 * 60, guest_email: "elsewhere@test.co.za" }), { "cf-connecting-ip": "41.9.9.10" });
  assert.equal(other.status, 200, "a different address is not punished");
});

test("booking verification fails closed when the production Turnstile keys are missing", async () => {
  const env = makeEnv({ TEST_MODE: "0", TURNSTILE_SITE_KEY: "", TURNSTILE_SECRET_KEY: "" });
  await seedHost(env);
  const result = await book(env, guestPayload(futureDate(45)));
  assert.equal(result.status, 400);
  assert.match(result.body.error, /verification/);
});

test("booking verification requires a successful booking action on the configured host", async () => {
  const validEnv = makeEnv({ TEST_MODE: "0", SITE_URL: "https://bookings.test" });
  await seedHost(validEnv);
  const token = "turnstile-test-token";
  const accepted = await book(validEnv, guestPayload(futureDate(65), { turnstile_token: token }));
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(net.turnstile.at(-1).response, token);
  assert.equal(net.turnstile.at(-1).secret, validEnv.TURNSTILE_SECRET_KEY);

  const rejectedEnv = makeEnv({ TEST_MODE: "0", SITE_URL: "https://bookings.test" });
  await seedHost(rejectedEnv);
  const previous = net.turnstileResult;
  net.turnstileResult = { success: true, action: "signup", hostname: "bookings.test" };
  try {
    const rejected = await book(rejectedEnv, guestPayload(futureDate(65), {
      guest_email: "wrong-action@test.co.za", turnstile_token: token,
    }));
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error, /verification/);
  } finally {
    net.turnstileResult = previous;
  }
});

test("a connected Google calendar that cannot be checked blocks slot display and booking", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  await connectGoogle(env);
  const date = futureDate(75);
  net.freeBusyFailure = true;
  try {
    const available = await slots(env, { date });
    assert.equal(available.status, 503);
    const result = await book(env, guestPayload(date, { guest_email: "calendar-fail@test.co.za" }));
    assert.equal(result.status, 503);
    assert.match(result.body.error, /calendar could not be checked/);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings").first();
    assert.equal(Number(count.n), 0);
  } finally {
    net.freeBusyFailure = false;
  }
});

test("booking rechecks Google availability after a slot was initially shown", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  await connectGoogle(env);
  const date = futureDate(85);
  const shown = await slots(env, { date });
  const start = startTs(date, 9 * 60, "Africa/Johannesburg");
  assert.ok(shown.body.slots.some((slot) => slot.ts === start));

  net.busyIntervals = [{ start: new Date(start).toISOString(), end: new Date(start + 30 * 60000).toISOString() }];
  try {
    const result = await book(env, guestPayload(date, { guest_email: "calendar-race@test.co.za" }));
    assert.equal(result.status, 409);
    assert.match(result.body.error, /no longer available/);
  } finally {
    net.busyIntervals = [];
  }
});

test("an incomplete Google connection does not silently bypass availability checks", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  await env.DB.prepare(`INSERT INTO google_accounts
    (user_id, email, refresh_token, connected_at, calendar_write, calendar_check)
    VALUES ('u1','host@test.co.za','incomplete-token',1,'primary',NULL)`).run();
  const date = futureDate(88);
  const available = await slots(env, { date });
  assert.equal(available.status, 503);
  const result = await book(env, guestPayload(date, { guest_email: "calendar-incomplete@test.co.za" }));
  assert.equal(result.status, 503);
});

test("a disabled Google connection is ignored even when an old account row exists", async () => {
  const env = makeEnv({ GOOGLE_CONNECT_ON: "0" });
  await seedHost(env, { slotMin: 30 });
  await connectGoogle(env);
  const date = futureDate(89);
  const googleCalls = net.google.length;
  net.freeBusyFailure = true;
  try {
    const available = await slots(env, { date });
    assert.equal(available.status, 200);
    assert.ok(available.body.slots.length > 0);
    const result = await book(env, guestPayload(date, { guest_email: "calendar-disabled@test.co.za" }));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.google_event, false);
    assert.equal(net.google.length, googleCalls, "disabled integration makes no Google API calls");
  } finally {
    net.freeBusyFailure = false;
  }
});

test("the host's time zone is validated before it is saved", async () => {
  const env = makeEnv();
  await seedHost(env);
  const bad = await profilePost({
    request: post("/api/profile", { display_name: "Thabo", meeting_title: "Intro call", timezone: "Mars/Olympus_Mons", slug: "thabo" }, await auth()),
    env,
  });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /time zone/);

  const good = await profilePost({
    request: post("/api/profile", { display_name: "Thabo", meeting_title: "Intro call", timezone: "Europe/London", slug: "thabo", duration_min: 45, slot_min: 20 }, await auth()),
    env,
  });
  assert.equal(good.status, 200);
  const row = await env.DB.prepare("SELECT u.timezone, u.durations, h.slot_min FROM users u JOIN host_settings h ON h.user_id = u.id WHERE u.id = 'u1'").first();
  assert.equal(row.timezone, "Europe/London");
  assert.deepEqual(JSON.parse(row.durations), [45]);
  assert.equal(Number(row.slot_min), 20);
});

test("a day can hold several blocks, but not overlapping ones", async () => {
  const env = makeEnv();
  await seedHost(env, { days: [] });
  const headers = await auth();

  const ok = await availabilityPost({
    request: post("/api/availability", { ranges: [
      { weekday: 1, start_min: 9 * 60, end_min: 12 * 60 },
      { weekday: 1, start_min: 13 * 60, end_min: 17 * 60 },
      { weekday: 1, start_min: 19 * 60, end_min: 21 * 60 },
    ] }, headers),
    env,
  });
  assert.equal(ok.status, 200);
  const saved = await availabilityGet({ request: new Request("https://bookings.test/api/availability", { headers }), env });
  const body = await saved.json();
  assert.equal(body.ranges.filter((r) => r.weekday === 1).length, 3);

  const overlap = await availabilityPost({
    request: post("/api/availability", { ranges: [
      { weekday: 1, start_min: 9 * 60, end_min: 12 * 60 },
      { weekday: 1, start_min: 11 * 60, end_min: 13 * 60 },
    ] }, headers),
    env,
  });
  assert.equal(overlap.status, 400);
  assert.match((await overlap.json()).error, /overlap/);
});
