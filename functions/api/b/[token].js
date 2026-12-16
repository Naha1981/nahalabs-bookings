import { json, hhmm, startTs, dateOk, buildIcs, whenIn, tzOk } from "../../_lib.js";
import { busyIntervals, updateEvent, deleteEvent, writerToken, googleConfigured } from "../../_google.js";
import { queueAndSendMail } from "../../_mail.js";

const deliveryState = (address, result) => !address ? "not_applicable" : result && result.ok ? "accepted" : result && result.queued ? "queued" : "failed";

const siteUrl = (env) => {
  let base = String(env.SITE_URL || "https://bookings.nahalabs.co.za");
  while (base.endsWith("/")) base = base.slice(0, -1);
  return base;
};

async function loadBooking(env, id) {
  try {
    return await env.DB.prepare(`SELECT b.*, u.slug, u.display_name, u.name, u.timezone, u.meeting_title, u.email AS host_email,
        COALESCE(h.meeting_location,'') AS meeting_location, h.slot_min, h.min_notice_min, h.max_days_ahead
        FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
        WHERE b.id = ?1`).bind(id).first();
  } catch (error) {
    return await env.DB.prepare(`SELECT b.*, u.slug, u.display_name, u.name, u.timezone, u.meeting_title, u.email AS host_email,
        COALESCE(h.meeting_location,'') AS meeting_location
        FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
        WHERE b.id = ?1`).bind(id).first();
  }
}

async function settings(env, userId) {
  try {
    return await env.DB.prepare(`SELECT slot_min, min_notice_min, max_days_ahead FROM host_settings WHERE user_id = ?1`)
      .bind(userId).first() || {};
  } catch (e) {
    try { return await env.DB.prepare("SELECT slot_min FROM host_settings WHERE user_id = ?1").bind(userId).first() || {}; }
    catch (e2) { return {}; }
  }
}

function remindersOf(raw) {
  try {
    const a = JSON.parse(raw || "[]");
    return Array.isArray(a) ? [...new Set(a.map(Number).filter((n) => Number.isFinite(n) && n > 0))] : [];
  } catch (e) { return []; }
}

async function googleAvailability(env, userId, start, end) {
  if (!googleConfigured(env)) return { connected: false, busy: [] };
  const account = await env.DB.prepare(`SELECT refresh_token, calendar_check FROM google_accounts
    WHERE user_id = ?1 AND refresh_token IS NOT NULL`).bind(userId).first();
  if (!account) return { connected: false, busy: [] };
  if (!account.calendar_check) return { connected: true, busy: null };
  return { connected: true, busy: await busyIntervals(env, account.refresh_token, start, end, { cacheMs: 0 }) };
}

async function clearReminderState(env, bookingId, reason) {
  await env.DB.prepare(`UPDATE mail_outbox SET status = 'failed', last_error = ?1,
      claimed_at = NULL, next_attempt_at = NULL
    WHERE id IN (SELECT outbox_id FROM reminder_deliveries WHERE booking_id = ?2)
      AND status IN ('pending', 'sending')`).bind(reason, bookingId).run();
  await env.DB.prepare("DELETE FROM reminder_deliveries WHERE booking_id = ?1").bind(bookingId).run();
  await env.DB.prepare("DELETE FROM reminders_sent WHERE booking_id = ?1").bind(bookingId).run();
}

export async function onRequestGet({ params, env }) {
  const b = await loadBooking(env, params.token);
  if (!b) return json({ error: "Not found" }, 404);
  const tz = tzOk(b.timezone) ? b.timezone : "Africa/Johannesburg";
  return json({
    booking: {
      id: b.id, date: b.date, time: hhmm(b.start_min), start_min: b.start_min, duration: b.duration,
      start_ts: b.start_ts || startTs(b.date, b.start_min, tz), guest_name: b.guest_name || "",
      guest_email: b.guest_email || "", status: b.status || "confirmed",
      reminders: remindersOf(b.reminders), ics_sequence: Number(b.ics_sequence || 0),
      manage_path: `/b/${b.id}`, calendar_path: `/api/b/${b.id}/calendar.ics`,
    },
    host: {
      display_name: b.display_name || b.name || "your host", slug: b.slug, timezone: tz,
      meeting_title: b.meeting_title || "Meeting", meeting_location: b.meeting_location || "",
      slot_min: b.slot_min == null || !Number.isInteger(Number(b.slot_min)) ? 15 : Math.max(5, Math.min(240, Number(b.slot_min))),
      min_notice_min: b.min_notice_min == null || !Number.isInteger(Number(b.min_notice_min)) ? 60 : Math.max(0, Math.min(30 * 24 * 60, Number(b.min_notice_min))),
      max_days_ahead: b.max_days_ahead == null || !Number.isInteger(Number(b.max_days_ahead)) ? 90 : Math.max(1, Math.min(730, Number(b.max_days_ahead))),
    },
  });
}

export async function onRequestPost({ params, request, env }) {
  const body = await request.json().catch(() => ({}));
  const b = await loadBooking(env, params.token);
  if (!b) return json({ error: "Not found" }, 404);
  const tz = tzOk(b.timezone) ? b.timezone : "Africa/Johannesburg";
  const guestTz = tzOk(b.guest_tz) ? b.guest_tz : tz;
  const hostName = b.display_name || b.name || "your host";
  const title = b.meeting_title || "Meeting";
  const action = String(body.action || "cancel");
  const link = `${siteUrl(env)}/b/${b.id}`;
  const reminders = remindersOf(b.reminders);

  if (action === "cancel") {
    const cancelled = await env.DB.prepare(`UPDATE bookings SET status = 'cancelled',
        ics_sequence = COALESCE(ics_sequence,0) + 1
      WHERE id = ?1 AND status <> 'cancelled' AND COALESCE(ics_sequence,0) = ?2
      RETURNING ics_sequence`).bind(b.id, Number(b.ics_sequence || 0)).first();
    if (cancelled) {
      await clearReminderState(env, b.id, "booking cancelled");
      const start = Number(b.start_ts || startTs(b.date, b.start_min, tz));
      const whenGuest = whenIn(start, guestTz);
      const whenHost = whenIn(start, tz);
      const ics = buildIcs({
        uid: `${b.id}@bookings.nahalabs.co.za`, start, end: start + (b.duration || 30) * 60000,
        summary: `${title} with ${hostName}`, description: b.notes || "",
        location: b.meeting_location || "", organizer: b.host_email || env.FROM_EMAIL, attendee: b.guest_email || "",
        sequence: Number(cancelled.ics_sequence), method: "CANCEL", cancelled: true,
      });
      const mailResults = await Promise.all([
        b.guest_email ? queueAndSendMail(env, {
          to: b.guest_email, replyTo: b.host_email || undefined,
          idempotencyKey: `booking:${b.id}:v${Number(cancelled.ics_sequence)}:cancel-guest`,
          subject: `Cancelled: ${title} with ${hostName} - ${whenGuest}`,
          text: `Hi ${b.guest_name || "there"},\n\nYour booking with ${hostName} for ${whenGuest} has been cancelled.\n`
            + `The invitation has been withdrawn from your calendar.\n\nWant another time? Book here: ${siteUrl(env)}/u/${b.slug}\n`,
          icsName: "cancel.ics", ics,
        }) : { ok: true },
        b.host_email ? queueAndSendMail(env, {
          to: b.host_email, from: env.HOST_FROM_EMAIL || env.FROM_EMAIL, replyTo: b.guest_email || undefined,
          idempotencyKey: `booking:${b.id}:v${Number(cancelled.ics_sequence)}:cancel-host`,
          subject: `Cancelled: ${b.guest_name || "A guest"} - ${title} on ${b.date}`,
          text: `${b.guest_name || "The guest"} <${b.guest_email || ""}> cancelled ${title} on ${whenHost}.\nThat time is free again on your booking page.\n`,
        }) : { ok: true },
      ]);
      const token = await writerToken(env, b.user_id);
      if (token && b.google_event_id) await deleteEvent(env, token, b.google_event_id);
      return json({ ok: true, status: "cancelled", mail: {
        guest: deliveryState(b.guest_email, mailResults[0]), host: deliveryState(b.host_email, mailResults[1]),
      } });
    }
    const current = await env.DB.prepare("SELECT status FROM bookings WHERE id = ?1").bind(b.id).first();
    if (current && current.status === "cancelled")
      return json({ ok: true, status: "cancelled", mail: { guest: "not_sent", host: "not_sent" } });
    return json({ error: "This booking changed. Refresh and try again." }, 409);
  }

  if (action === "reschedule") {
    if (b.status !== "confirmed") return json({ error: "This booking has been cancelled." }, 409);
    const date = String(body.date || "");
    const startMin = Number(body.start_min);
    if (!dateOk(date) || !Number.isInteger(startMin) || startMin < 0 || startMin >= 1440)
      return json({ error: "Pick a valid time first." }, 400);
    const dur = Number(b.duration || 30);
    const start = startTs(date, startMin, tz);
    if (!Number.isFinite(start)) return json({ error: "That local time does not exist. Pick another time." }, 400);
    if (date === b.date && startMin === Number(b.start_min))
      return json({ ok: true, unchanged: true, date, start_min: startMin, time: hhmm(startMin), start_ts: start, when: whenIn(start, guestTz), ics_sequence: Number(b.ics_sequence || 0) });
    const now = Date.now();
    const hs = await settings(env, b.user_id);
    const stepValue = Number(hs.slot_min);
    const step = Number.isFinite(stepValue) && stepValue >= 5 && stepValue <= 240 ? stepValue : 15;
    const minNotice = Number.isFinite(Number(hs.min_notice_min)) ? Math.max(0, Math.min(30 * 24 * 60, Number(hs.min_notice_min))) : 60;
    const maxDays = Number.isFinite(Number(hs.max_days_ahead)) ? Math.min(730, Math.max(1, Number(hs.max_days_ahead))) : 90;
    if (start <= now) return json({ error: "That time has already passed." }, 400);
    if (start < now + minNotice * 60000) return json({ error: `Bookings need at least ${minNotice} minutes' notice.` }, 400);
    if (start > now + maxDays * 86400000) return json({ error: `Bookings can only be made ${maxDays} days ahead.` }, 400);

    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const windows = (await env.DB.prepare("SELECT start_min, end_min FROM availability WHERE user_id = ?1 AND weekday = ?2")
      .bind(b.user_id, weekday).all()).results || [];
    if (!windows.some((w) => startMin >= w.start_min && startMin + dur <= w.end_min && (startMin - w.start_min) % step === 0))
      return json({ error: "That time is outside the host's hours or slot grid." }, 400);

    const end = start + dur * 60000;
    const calendar = await googleAvailability(env, b.user_id, start, end);
    if (calendar.connected && !calendar.busy)
      return json({ error: "The host's connected calendar could not be checked. Please try again shortly." }, 503);
    if (calendar.busy && calendar.busy.some((block) => start < block.end && block.start < end))
      return json({ error: "That time is no longer available." }, 409);

    const moved = await env.DB.prepare(`UPDATE bookings SET date = ?2, start_min = ?3, start_ts = ?4,
        ics_sequence = COALESCE(ics_sequence,0) + 1
      WHERE id = ?1 AND status = 'confirmed' AND COALESCE(ics_sequence,0) = ?7
        AND NOT EXISTS (SELECT 1 FROM bookings WHERE user_id = ?5 AND status = 'confirmed'
          AND id <> ?1 AND start_ts < ?6 AND ?4 < start_ts + duration * 60000)
      RETURNING ics_sequence`).bind(b.id, date, startMin, start, b.user_id, end, Number(b.ics_sequence || 0)).first();
    if (!moved) return json({ error: "That time is no longer available. Refresh and try another." }, 409);
    await clearReminderState(env, b.id, "booking rescheduled");

    const whenGuest = whenIn(start, guestTz);
    const whenHost = whenIn(start, tz);
    const ics = buildIcs({
      uid: `${b.id}@bookings.nahalabs.co.za`, start, end,
      summary: `${title} with ${hostName}`, description: b.notes || "",
      location: b.meeting_location || "", organizer: b.host_email || env.FROM_EMAIL, attendee: b.guest_email || "",
      alarmMinutes: reminders, sequence: Number(moved.ics_sequence),
    });
    const mailResults = await Promise.all([
      b.guest_email ? queueAndSendMail(env, {
        to: b.guest_email, replyTo: b.host_email || undefined,
        idempotencyKey: `booking:${b.id}:v${Number(moved.ics_sequence)}:reschedule-guest`,
        subject: `Moved: ${title} with ${hostName} - ${whenGuest}`,
        text: `Hi ${b.guest_name || "there"},\n\nYour booking with ${hostName} has moved to ${whenGuest}, your time.\n`
          + (guestTz === tz ? "" : `That is ${whenHost} for ${hostName}.\n`)
          + `${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}\nA fresh calendar invite is attached and replaces the old one.\n\nManage or cancel: ${link}\n`,
        icsName: "invite.ics", ics,
      }) : { ok: true },
      b.host_email ? queueAndSendMail(env, {
        to: b.host_email, from: env.HOST_FROM_EMAIL || env.FROM_EMAIL, replyTo: b.guest_email || undefined,
        idempotencyKey: `booking:${b.id}:v${Number(moved.ics_sequence)}:reschedule-host`,
        subject: `Moved: ${b.guest_name || "A guest"} - ${title} on ${date}`,
        text: `${b.guest_name || "The guest"} moved ${title} to ${whenHost}.\n${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}`,
        icsName: "invite.ics", ics,
      }) : { ok: true },
    ]);

    let googleEvent = false;
    const token = await writerToken(env, b.user_id);
    if (token && b.google_event_id) {
      googleEvent = await updateEvent(env, token, b.google_event_id, {
        summary: `${title} with ${b.guest_name || "a guest"}`,
        description: `${b.guest_name || "The guest"} <${b.guest_email || ""}>${b.notes ? "\n" + b.notes : ""}\n\nBooked through NahaLabs Bookings.`,
        location: b.meeting_location || "", start, end, timeZone: tz,
      });
    }
    return json({ ok: true, date, start_min: startMin, time: hhmm(startMin), start_ts: start, when: whenGuest, when_host: whenHost,
      ics_sequence: Number(moved.ics_sequence), google_event: googleEvent,
      mail: { guest: deliveryState(b.guest_email, mailResults[0]), host: deliveryState(b.host_email, mailResults[1]) } });
  }

  return json({ error: "Unsupported action" }, 400);
}
