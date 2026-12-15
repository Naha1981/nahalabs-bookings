// The whole booking lifecycle, driven through the real handlers: slots, a
// booking, the refusals, a reschedule, a cancellation, and what the host's
// calendar sees.
import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv, mockNetwork, clerkKeys, seedHost, futureDate, pastDate, post } from "./support.mjs";
import { onRequestGet as slotsGet } from "../functions/api/u/[slug]/slots.js";
import { onRequestPost as bookPost } from "../functions/api/u/[slug]/book.js";
import { onRequestPost as managePost } from "../functions/api/b/[token].js";
import { onRequestPost as hostCancel } from "../functions/api/bookings/[id]/cancel.js";
import { onRequestPost as profilePost } from "../functions/api/profile.js";
import { onRequestPost as availabilityPost, onRequestGet as availabilityGet } from "../functions/api/availability.js";

const net = mockNetwork();
const keys = await clerkKeys();
net.jwk = keys.jwk;

const IP_A = { "cf-connecting-ip": "41.0.0.10" };
const IP_B = { "cf-connecting-ip": "41.0.0.11" };
const auth = async () => ({ authorization: `Bearer ${await keys.token("user_host")}` });

async function slots(env, { date, duration = 30, slug = "thabo" }) {
  const res = await slotsGet({
    params: { slug },
    request: new Request(`https://bookings.test/api/u/${slug}/slots?date=${date}&duration=${duration}`),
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

test("impossible calendar dates are rejected before a booking is written", async () => {
  const env = makeEnv();
  await seedHost(env);
  const result = await book(env, guestPayload("2027-02-30"));
  assert.equal(result.status, 400);
  assert.match(result.body.error, /real calendar date/);
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings").first();
  assert.equal(Number(count.n), 0);
});

test("Google Calendar event includes the guest as an attendee and sends updates", async () => {
  const env = makeEnv();
  await seedHost(env);
  await connectGoogle(env);
  const result = await book(env, guestPayload(futureDate()));
  assert.equal(result.status, 200);
  const create = net.google.find((g) => g.method === "POST" && g.url.includes("/events"));
  assert.ok(create);
  assert.equal(create.url.includes("sendUpdates=all"), true);
  assert.deepEqual(create.body.attendees, [{ email: "lerato@test.co.za", displayName: "Lerato Dube" }]);
});

test("rescheduling cannot use a time that is not on the host slot grid", async () => {
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  const created = await book(env, guestPayload(futureDate()));
  assert.equal(created.status, 200);
  const moved = await manage(env, created.body.id, { action: "reschedule", date: futureDate(), start_min: 9 * 60 + 15 });
  assert.equal(moved.status, 400);
  assert.match(moved.body.error, /outside the host's hours/);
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
  const env = makeEnv();
  await seedHost(env, { slotMin: 30 });
  await connectGoogle(env);
  const created = await book(env, guestPayload(futureDate(), { guest_email: "hostcancel@test.co.za" }));
  await env.DB.prepare("UPDATE bookings SET google_event_id = 'evt_5' WHERE id = ?1").bind(created.body.id).run();

  const res = await hostCancel({
    params: { id: created.body.id },
    request: new Request(`https://bookings.test/api/bookings/${created.body.id}/cancel`, { method: "POST", headers: await auth() }),
    env,
  });
  assert.equal(res.status, 200);
  const toGuest = net.mailsTo("hostcancel@test.co.za").at(-1);
  assert.match(toGuest.subject, /^Cancelled: Intro call/);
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
