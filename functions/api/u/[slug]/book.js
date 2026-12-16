import { json, hhmm, startTs, dateOk, buildIcs, whenIn, tzOk, rateLimit, clientIp, keyedHash, verifyTurnstile } from "../../../_lib.js";
import { busyIntervals, insertEvent, googleConfigured } from "../../../_google.js";
import { queueAndSendMail } from "../../../_mail.js";

const IP_LIMIT = 12;
const IP_WINDOW_MS = 10 * 60 * 1000;
const HOST_LIMIT = 40;
const HOST_WINDOW_MS = 10 * 60 * 1000;
const RECIPIENT_LIMIT = 4;
const RECIPIENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STEP = 15;
const limited = (retryAfter) => new Response(JSON.stringify({ error: "Too many booking attempts. Please wait a few minutes and try again." }),
  { status: 429, headers: { "content-type": "application/json", "retry-after": String(retryAfter || 60) } });
const siteUrl = (env) => {
  let base = String(env.SITE_URL || "https://bookings.nahalabs.co.za");
  while (base.endsWith("/")) base = base.slice(0, -1);
  return base;
};

async function settings(env, userId) {
  try {
    return await env.DB.prepare(`SELECT slot_min, min_notice_min, max_days_ahead FROM host_settings WHERE user_id = ?1`)
      .bind(userId).first() || {};
  } catch (e) {
    try { return await env.DB.prepare("SELECT slot_min FROM host_settings WHERE user_id = ?1").bind(userId).first() || {}; }
    catch (e2) { return {}; }
  }
}

async function googleAvailability(env, userId, start, end) {
  if (!googleConfigured(env)) return { connected: false, busy: [] };
  const account = await env.DB.prepare(`SELECT refresh_token, calendar_check FROM google_accounts
    WHERE user_id = ?1 AND refresh_token IS NOT NULL`).bind(userId).first();
  if (!account) return { connected: false, busy: [] };
  if (!account.calendar_check) return { connected: true, busy: null };
  return { connected: true, busy: await busyIntervals(env, account.refresh_token, start, end, { cacheMs: 0 }) };
}

export async function onRequestPost({ params, request, env }) {
  const ipKey = await keyedHash(env, clientIp(request));
  const byIp = await rateLimit(env, `book:ip:${ipKey}`, IP_LIMIT, IP_WINDOW_MS);
  if (!byIp.ok) return byIp.unavailable ? json({ error: "Booking is temporarily unavailable. Please try again shortly." }, 503) : limited(byIp.retryAfter);
  const byHost = await rateLimit(env, `book:host:${params.slug}`, HOST_LIMIT, IP_WINDOW_MS);
  if (!byHost.ok) return byHost.unavailable ? json({ error: "Booking is temporarily unavailable. Please try again shortly." }, 503) : limited(byHost.retryAfter);

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 16384) return json({ error: "Booking details are too large." }, 413);
  const rawBody = await request.text().catch(() => "");
  if (rawBody.length > 16384) return json({ error: "Booking details are too large." }, 413);
  const b = (() => { try { return rawBody ? JSON.parse(rawBody) : {}; } catch (e) { return null; } })();
  if (!b || typeof b !== "object" || Array.isArray(b)) return json({ error: "Bad request." }, 400);
  if (b.company_website) return json({ error: "That time is no longer available." }, 400);
  const date = String(b.date || "");
  const startMin = Number(b.start_min);
  const dur = Number(b.duration || 30);
  const rawName = String(b.guest_name || "");
  const name = rawName.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
  const email = String(b.guest_email || "").trim().toLowerCase();
  const rawNotes = String(b.notes || "");
  const notes = rawNotes.trim();
  const reminders = Array.isArray(b.reminders)
    ? [...new Set(b.reminders.map(Number).filter((n) => [15, 30, 60, 1440].includes(n)))].slice(0, 4) : [];
  const guestTzRaw = String(b.guest_tz || "").trim();
  const guestTimezone = guestTzRaw.length <= 100 && tzOk(guestTzRaw) ? guestTzRaw : "";
  if (!dateOk(date) || !Number.isInteger(startMin) || startMin < 0 || startMin >= 1440 || !name || name.length > 100
      || rawName.length > 200 || rawNotes.length > 1000 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) {
    return json({ error: "Use a valid date, a name under 100 characters, an email address, and notes under 1,000 characters." }, 400);
  }
  if (!await verifyTurnstile(request, String(b.turnstile_token || ""), env)) {
    return json({ error: "Please complete the verification and try again." }, 400);
  }
  const byRecipient = await rateLimit(env, `book:email:${await keyedHash(env, email)}`, RECIPIENT_LIMIT, RECIPIENT_WINDOW_MS);
  if (!byRecipient.ok) return byRecipient.unavailable ? json({ error: "Booking is temporarily unavailable. Please try again shortly." }, 503) : limited(byRecipient.retryAfter);

  const u = await env.DB.prepare(`SELECT u.id, u.slug, u.display_name, u.name, u.email, u.timezone, u.meeting_title, u.durations,
      h.meeting_location AS meeting_location
      FROM users u LEFT JOIN host_settings h ON h.user_id = u.id WHERE u.slug = ?1`).bind(params.slug).first();
  if (!u) return json({ error: "That time is no longer available." }, 404);

  const tz = tzOk(u.timezone) ? u.timezone : "Africa/Johannesburg";
  const start = startTs(date, startMin, tz);
  if (!Number.isFinite(start)) return json({ error: "That local time does not exist. Pick another time." }, 400);
  const now = Date.now();
  if (start <= now) return json({ error: "That time has already passed." }, 400);

  let offered = [];
  try { offered = JSON.parse(u.durations || "[30]").map(Number); } catch (e) { offered = [30]; }
  if (!Array.isArray(offered) || !offered.length) offered = [30];
  if (!offered.includes(dur)) return json({ error: "That meeting length is not offered." }, 400);

  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const windows = (await env.DB.prepare("SELECT start_min, end_min FROM availability WHERE user_id = ?1 AND weekday = ?2")
    .bind(u.id, weekday).all()).results || [];
  const hs = await settings(env, u.id);
  const stepValue = Number(hs.slot_min);
  const step = Number.isFinite(stepValue) && stepValue >= 5 && stepValue <= 240 ? stepValue : DEFAULT_STEP;
  const minNotice = Number.isFinite(Number(hs.min_notice_min)) ? Math.max(0, Math.min(30 * 24 * 60, Number(hs.min_notice_min))) : 60;
  const maxDays = Number.isFinite(Number(hs.max_days_ahead)) ? Math.min(730, Math.max(1, Number(hs.max_days_ahead))) : 90;
  if (start < now + minNotice * 60000) return json({ error: `Bookings need at least ${minNotice} minutes' notice.` }, 400);
  if (start > now + maxDays * 86400000) return json({ error: `Bookings can only be made ${maxDays} days ahead.` }, 400);
  const fits = windows.some((w) => startMin >= w.start_min && startMin + dur <= w.end_min && (startMin - w.start_min) % step === 0);
  if (!fits) return json({ error: "That time is outside the host's hours or slot grid." }, 400);

  // Calendar blocks are checked again here; if a connected calendar cannot be
  // checked, refuse rather than silently booking through an unknown conflict.
  const calendar = await googleAvailability(env, u.id, start, start + dur * 60000);
  if (calendar.connected && !calendar.busy)
    return json({ error: "The host's connected calendar could not be checked. Please try again shortly." }, 503);
  if (calendar.busy && calendar.busy.some((block) => start < block.end && block.start < start + dur * 60000))
    return json({ error: "That time is no longer available." }, 409);

  const id = crypto.randomUUID();
  const startEnd = start + dur * 60000;
  const ins = await env.DB.prepare(`INSERT INTO bookings (id, user_id, date, start_min, duration, start_ts, guest_name, guest_email,
      notes, status, created_at, reminders, guest_tz)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,'confirmed',?10,?11,?12
      WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE user_id = ?2 AND status = 'confirmed'
        AND start_ts < ?13 AND ?6 < start_ts + duration * 60000)`)
    .bind(id, u.id, date, startMin, dur, start, name, email, notes, new Date().toISOString(),
      JSON.stringify(reminders), guestTimezone || tz, startEnd).run();
  if (!ins.meta || ins.meta.changes !== 1) return json({ error: "That time is no longer available." }, 409);

  const hostName = u.display_name || u.name || "your host";
  const guestTz = guestTimezone || tz;
  const when = `${date} at ${hhmm(startMin)} (${tz})`;
  const whenGuest = whenIn(start, guestTz);
  const guestLine = guestTz === tz ? "" : `That is ${when} for ${hostName}.\n`;
  const ics = buildIcs({
    uid: `${id}@bookings.nahalabs.co.za`, start, end: startEnd,
    summary: `${u.meeting_title || "Meeting"} with ${hostName}`, description: notes,
    location: u.meeting_location || "", organizer: u.email || env.FROM_EMAIL, attendee: email,
    alarmMinutes: reminders, sequence: 0,
  });
  const icsName = "invite.ics";
  const res = await Promise.all([
    queueAndSendMail(env, { to: email, replyTo: u.email || undefined,
      idempotencyKey: `booking:${id}:0:guest`,
      subject: `Confirmed: ${u.meeting_title || "Meeting"} with ${hostName} — ${whenGuest}`,
      text: `Hi ${name},\n\nYour booking with ${hostName} is confirmed for ${whenGuest}, your time.\n${guestLine}${u.meeting_location ? "Join link: " + u.meeting_location + "\n" : ""}\nA calendar invite is attached. Accept it to add the meeting to your calendar.\n\nNeed to change it? Reschedule or cancel: ${siteUrl(env)}/b/${id}\n\nSee you then.`,
      icsName, ics }),
    queueAndSendMail(env, { to: u.email, from: env.HOST_FROM_EMAIL || env.FROM_EMAIL, replyTo: email,
      idempotencyKey: `booking:${id}:0:host`,
      subject: `New booking: ${name} — ${when}`,
      text: `New booking.\n\n${name} <${email}> booked ${u.meeting_title || "a meeting"} for ${when}${guestTz === tz ? "" : ` (${whenGuest} for the guest)`}.\n${notes ? "Notes: " + notes + "\n" : ""}${u.meeting_location ? "Join link: " + u.meeting_location + "\n" : ""}`,
      icsName, ics }),
  ]);

  let googleEventId = null;
  try {
    const ga = googleConfigured(env)
      ? await env.DB.prepare("SELECT refresh_token FROM google_accounts WHERE user_id = ?1 AND calendar_write IS NOT NULL").bind(u.id).first()
      : null;
    if (ga && ga.refresh_token) {
      googleEventId = await insertEvent(env, ga.refresh_token, {
        summary: `${u.meeting_title || "Meeting"} with ${name}`,
        description: `${name} <${email}>${notes ? "\n" + notes : ""}\n\nBooked through NahaLabs Bookings.`,
        location: u.meeting_location || "", start, end: startEnd, timeZone: tz,
      });
      if (googleEventId) await env.DB.prepare("UPDATE bookings SET google_event_id = ?1 WHERE id = ?2").bind(googleEventId, id).run();
    }
  } catch (e) {}

  return json({ ok: true, id, date, time: hhmm(startMin), start_ts: start, when: whenGuest, when_host: when, tz: guestTz,
    google_event: Boolean(googleEventId), location: u.meeting_location || "", reminders,
    manage_url: `${siteUrl(env)}/b/${id}`,
    calendar_url: `${siteUrl(env)}/api/b/${id}/calendar.ics`,
    mail: { guest: res[0].ok, host: res[1].ok, guest_queued: res[0].queued, host_queued: res[1].queued } });
}
