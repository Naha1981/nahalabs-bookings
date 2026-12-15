import {
  json, hhmm, startTs, buildIcs, whenIn, tzOk, rateLimit, clientIp,
  validDateString, withinBookingWindow, isSlotOnGrid,
} from "../../../_lib.js";
import { queueAndSendMail } from "../../../_mail.js";
import { insertEvent, busyIntervals, googleConfigured } from "../../../_google.js";

const IP_LIMIT = 12;
const IP_WINDOW_MS = 10 * 60 * 1000;
const HOST_LIMIT = 40;
const HOST_WINDOW_MS = 10 * 60 * 1000;
const RECIPIENT_LIMIT = 4;
const RECIPIENT_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_STEP = 15;
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_NAME = 120;
const MAX_EMAIL = 254;
const MAX_NOTES = 2000;

const limited = (retryAfter) => new Response(JSON.stringify({
  error: "Too many booking attempts. Please wait a few minutes and try again.",
}), { status: 429, headers: { "content-type": "application/json", "retry-after": String(retryAfter || 60) } });

export async function onRequestPost({ params, request, env }) {
  const size = Number(request.headers.get("content-length") || 0);
  if (size > MAX_REQUEST_BYTES) return json({ error: "Booking details are too large." }, 413);
  const byIp = await rateLimit(env, `book:ip:${clientIp(request)}`, IP_LIMIT, IP_WINDOW_MS);
  if (!byIp.ok) return limited(byIp.retryAfter);
  const byHost = await rateLimit(env, `book:host:${params.slug}`, HOST_LIMIT, HOST_WINDOW_MS);
  if (!byHost.ok) return limited(byHost.retryAfter);

  let rawBody = "";
  try { rawBody = await request.text(); } catch { return json({ error: "Invalid booking request." }, 400); }
  if (new TextEncoder().encode(rawBody).length > MAX_REQUEST_BYTES)
    return json({ error: "Booking details are too large." }, 413);
  let b;
  try { b = JSON.parse(rawBody); } catch { return json({ error: "Invalid booking request." }, 400); }
  if (!b || typeof b !== "object" || Array.isArray(b)) return json({ error: "Invalid booking request." }, 400);
  if (b.company_website) return json({ error: "That time is no longer available." }, 400);

  const date = String(b.date || "");
  const startMin = Number(b.start_min);
  const dur = Number(b.duration == null ? 30 : b.duration);
  const name = String(b.guest_name || "").replace(/[\u0000-\u001F\u007F]/g, " ").trim();
  const email = String(b.guest_email || "").trim().toLowerCase();
  const notes = String(b.notes || "").replace(/[\u0000\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").slice(0, MAX_NOTES);
  const reminders = Array.isArray(b.reminders)
    ? [...new Set(b.reminders.map(Number).filter((n) => [15, 30, 60, 1440].includes(n)))].slice(0, 4)
    : [];

  if (!validDateString(date)) return json({ error: "Please choose a real calendar date." }, 400);
  if (!Number.isInteger(startMin) || startMin < 0 || startMin >= 1440) return json({ error: "Pick a valid start time." }, 400);
  if (!Number.isInteger(dur) || dur < 5 || dur > 720) return json({ error: "Invalid meeting length." }, 400);
  if (!name || name.length > MAX_NAME || !email || email.length > MAX_EMAIL
      || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ error: "Enter a valid name (up to 120 characters) and email address." }, 400);
  }
  const noteBytes = new TextEncoder().encode(notes).length;
  if (noteBytes > MAX_NOTES) return json({ error: "Notes must be 2,000 characters or fewer." }, 400);
  const byRecipient = await rateLimit(env, `book:recipient:${email}`, RECIPIENT_LIMIT, RECIPIENT_WINDOW_MS);
  if (!byRecipient.ok) return limited(byRecipient.retryAfter);

  const u = await env.DB.prepare(`SELECT u.id, u.slug, u.display_name, u.name, u.email, u.timezone, u.meeting_title, u.durations,
      h.meeting_location AS meeting_location
      FROM users u LEFT JOIN host_settings h ON h.user_id = u.id WHERE u.slug = ?1`).bind(params.slug).first();
  if (!u) return json({ error: "That booking page could not be found." }, 404);

  const tz = u.timezone || "Africa/Johannesburg";
  const start = startTs(date, startMin, tz);
  if (!Number.isFinite(start)) return json({ error: "Pick a valid time." }, 400);
  if (start <= Date.now()) return json({ error: "That time has already passed." }, 400);
  if (!withinBookingWindow(start))
    return json({ error: "Choose a time at least 15 minutes from now and within the next 180 days." }, 400);

  let offered = [];
  try { offered = JSON.parse(u.durations || "[30]"); } catch { offered = [30]; }
  if (!Array.isArray(offered) || !offered.length) offered = [30];
  if (!offered.includes(dur)) return json({ error: "That meeting length is not offered." }, 400);

  const weekday = new Date(`${date}T12:00:00.000Z`).getUTCDay();
  const windows = (await env.DB.prepare("SELECT start_min, end_min FROM availability WHERE user_id = ?1 AND weekday = ?2")
    .bind(u.id, weekday).all()).results || [];
  let step = DEFAULT_STEP;
  try {
    const hs = await env.DB.prepare("SELECT slot_min FROM host_settings WHERE user_id = ?1").bind(u.id).first();
    const n = Number(hs && hs.slot_min);
    if (Number.isInteger(n) && n >= 5 && n <= 240) step = n;
  } catch {}
  if (!isSlotOnGrid(windows, startMin, dur, step)) return json({ error: "That time is outside the host's hours or slot interval." }, 400);

  let googleAccount = null;
  if (googleConfigured(env)) {
    googleAccount = await env.DB.prepare("SELECT refresh_token FROM google_accounts WHERE user_id = ?1 AND calendar_check IS NOT NULL")
      .bind(u.id).first();
    if (googleAccount && googleAccount.refresh_token) {
      const busy = await busyIntervals(env, googleAccount.refresh_token, start, start + dur * 60000);
      if (busy === null) return json({ error: "We could not verify the host's calendar availability. Please try again shortly." }, 503);
      if (busy.some((x) => start < x.end && x.start < start + dur * 60000))
        return json({ error: "The host's calendar is busy at that time. Please choose another slot." }, 409);
    }
  }

  // Atomic database re-check: two guests racing for the same slot cannot both win.
  const id = crypto.randomUUID();
  const inserted = await env.DB.prepare(`INSERT INTO bookings (id, user_id, date, start_min, duration, start_ts, guest_name, guest_email,
      notes, status, created_at, reminders, guest_tz)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,'confirmed',?10,?11,?12
      WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE user_id = ?2 AND date = ?3 AND status = 'confirmed'
        AND ?4 < start_min + duration AND start_min < ?13)`)
    .bind(id, u.id, date, startMin, dur, start, name, email, notes, new Date().toISOString(),
      JSON.stringify(reminders), String(b.guest_tz || ""), startMin + dur).run();
  if (!inserted.meta || Number(inserted.meta.changes) !== 1)
    return json({ error: "That time is no longer available. Please choose another slot." }, 409);

  const hostName = u.display_name || u.name || "your host";
  const guestTzRaw = String(b.guest_tz || "");
  const guestTz = tzOk(guestTzRaw) ? guestTzRaw : tz;
  const when = `${date} at ${hhmm(startMin)} (${tz})`;
  const whenGuest = whenIn(start, guestTz);

  // Calendar-provider invite, when enabled. Failure falls back to the .ics
  // invitation in the email and never deletes a successfully-created booking.
  let googleEventId = null;
  if (googleConfigured(env) && googleAccount && googleAccount.refresh_token) {
    try {
      googleEventId = await insertEvent(env, googleAccount.refresh_token, {
        summary: `${u.meeting_title || "Meeting"} with ${name}`,
        description: `${name} <${email}>${notes ? "\n" + notes : ""}\n\nBooked through NahaLabs Bookings.`,
        location: u.meeting_location || "",
        start, end: start + dur * 60000, timeZone: tz,
        attendeeEmail: email, attendeeName: name,
      });
      if (googleEventId) await env.DB.prepare("UPDATE bookings SET google_event_id = ?1 WHERE id = ?2").bind(googleEventId, id).run();
    } catch {}
  }

  const ics = buildIcs({
    uid: `${id}@bookings.nahalabs.co.za`, start, end: start + dur * 60000,
    summary: `${u.meeting_title || "Meeting"} with ${hostName}`,
    description: notes, location: u.meeting_location || "",
    organizer: u.email || env.FROM_EMAIL, attendee: email,
    alarmMinutes: reminders, sequence: 0,
  });
  const site = (env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "");
  const guestMessage = {
    to: email,
    subject: `Confirmed: ${u.meeting_title || "Meeting"} with ${hostName} — ${whenGuest}`,
    text: `Hi ${name},\n\nYour booking with ${hostName} is confirmed for ${whenGuest}, your time.\n`
      + (guestTz === tz ? "" : `That is ${when} for ${hostName}.\n`)
      + `${u.meeting_location ? "Join link: " + u.meeting_location + "\n" : ""}\n`
      + `A calendar invitation is ${googleEventId ? "being sent by Google Calendar." : "attached."}\n\n`
      + `Need to change it? Reschedule or cancel: ${site}/b/${id}\n\nSee you then.`,
    icsName: "invite.ics",
    ics: googleEventId ? null : ics,
  };
  const hostMessage = {
    to: u.email,
    from: env.HOST_FROM_EMAIL || env.FROM_EMAIL,
    subject: `New booking: ${name} — ${when}`,
    text: `New booking.\n\n${name} <${email}> booked ${u.meeting_title || "a meeting"} for ${when}`
      + `${guestTz === tz ? "" : ` (${whenGuest} for the guest)`}\n`
      + `${notes ? "Notes: " + notes + "\n" : ""}`
      + `${u.meeting_location ? "Join link: " + u.meeting_location + "\n" : ""}`,
  };

  let guestMail = { ok: false, queued: false, error: "Could not queue guest email." };
  let hostMail = { ok: false, queued: false, error: "Could not queue host email." };
  try { guestMail = await queueAndSendMail(env, guestMessage); } catch (e) { guestMail.error = String(e.message || e); }
  try { hostMail = await queueAndSendMail(env, hostMessage); } catch (e) { hostMail.error = String(e.message || e); }

  return json({
    ok: true, id, date, time: hhmm(startMin), start_ts: start, when: whenGuest, when_host: when, tz: guestTz,
    google_event: Boolean(googleEventId),
    invitation_source: googleEventId ? "google_calendar" : "ics_email",
    location: u.meeting_location || "",
    reminders,
    mail: {
      guest: Boolean(guestMail.delivered || guestMail.ok),
      host: Boolean(hostMail.delivered || hostMail.ok),
      guest_queued: Boolean(guestMail.queued),
      host_queued: Boolean(hostMail.queued),
      guest_error: guestMail.error || null,
      host_error: hostMail.error || null,
    },
  });
}
