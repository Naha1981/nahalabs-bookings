import { json, hhmm, startTs, sendMail, buildIcs, whenIn, tzOk } from "../../_lib.js";
import { updateEvent, deleteEvent, writerToken } from "../../_google.js";

const siteUrl = (env) => (env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "");

async function loadBooking(env, id) {
  return await env.DB.prepare(`SELECT b.*, u.slug, u.display_name, u.name, u.timezone, u.meeting_title, u.email AS host_email,
      COALESCE(h.meeting_location,'') AS meeting_location
      FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
      WHERE b.id = ?1`).bind(id).first();
}

function remindersOf(raw) {
  try {
    const a = JSON.parse(raw || "[]");
    return Array.isArray(a) ? a.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
  } catch (e) {
    return [];
  }
}

export async function onRequestGet({ params, env }) {
  const b = await loadBooking(env, params.token);
  if (!b) return json({ error: "Not found" }, 404);
  const tz = b.timezone || "Africa/Johannesburg";
  return json({
    booking: {
      id: b.id, date: b.date, time: hhmm(b.start_min), start_min: b.start_min, duration: b.duration,
      start_ts: b.start_ts || startTs(b.date, b.start_min, tz), guest_name: b.guest_name || "",
      guest_email: b.guest_email || "", status: b.status || "confirmed",
      reminders: remindersOf(b.reminders), manage_path: `/b/${b.id}`,
    },
    host: {
      display_name: b.display_name || b.name || "your host", slug: b.slug, timezone: tz,
      meeting_title: b.meeting_title || "Meeting", meeting_location: b.meeting_location || "",
    },
  });
}

export async function onRequestPost({ params, request, env }) {
  const body = await request.json().catch(() => ({}));
  const b = await loadBooking(env, params.token);
  if (!b) return json({ error: "Not found" }, 404);
  const tz = b.timezone || "Africa/Johannesburg";
  const guestTz = tzOk(b.guest_tz) ? b.guest_tz : tz;
  const hostName = b.display_name || b.name || "your host";
  const title = b.meeting_title || "Meeting";
  const action = String(body.action || "cancel");
  const link = `${siteUrl(env)}/b/${b.id}`;
  const reminders = remindersOf(b.reminders);

  if (action === "cancel") {
    if (b.status !== "cancelled") {
      await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?1").bind(b.id).run();
      const start = b.start_ts || startTs(b.date, b.start_min, tz);
      const whenGuest = whenIn(start, guestTz);
      const whenHost = whenIn(start, tz);

      // A cancellation the guest can keep: the invitation in their calendar is
      // withdrawn, and the guest gets the confirmation of the cancellation in
      // their own inbox, not only the host.
      const ics = buildIcs({
        uid: `${b.id}@bookings.nahalabs.co.za`, start, end: start + (b.duration || 30) * 60000,
        summary: `${title} with ${hostName}`, description: b.notes || "",
        location: b.meeting_location || "", organizer: b.host_email || env.FROM_EMAIL, attendee: b.guest_email || "",
        sequence: 1, method: "CANCEL", cancelled: true,
      });
      await Promise.all([
        b.guest_email ? sendMail(env, {
          to: b.guest_email,
          subject: `Cancelled: ${title} with ${hostName} - ${whenGuest}`,
          text: `Hi ${b.guest_name || "there"},\n\nYour booking with ${hostName} for ${whenGuest} has been cancelled.\n`
            + `The invitation has been withdrawn from your calendar.\n\nWant another time? Book here: ${siteUrl(env)}/u/${b.slug}\n`,
          icsName: "cancel.ics", ics,
        }) : { ok: true },
        b.host_email ? sendMail(env, {
          to: b.host_email,
          subject: `Cancelled: ${b.guest_name || "A guest"} - ${title} on ${b.date}`,
          text: `${b.guest_name || "The guest"} <${b.guest_email || ""}> cancelled ${title} on ${whenHost}.\nThat time is free again on your booking page.\n`,
        }) : { ok: true },
      ]);

      // Keep the host's own calendar honest.
      const token = await writerToken(env, b.user_id);
      if (token && b.google_event_id) await deleteEvent(env, token, b.google_event_id);
    }
    return json({ ok: true, status: "cancelled" });
  }

  if (action === "reschedule") {
    if (b.status !== "confirmed") return json({ error: "This booking has been cancelled." }, 409);
    const date = String(body.date || "");
    const startMin = Number(body.start_min);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(startMin) || startMin < 0 || startMin >= 1440)
      return json({ error: "Pick a time first." }, 400);
    const dur = b.duration || 30;
    const start = startTs(date, startMin, tz);
    // A move gets the same rules as a new booking: it has to be ahead of us and
    // inside the host's hours for that weekday.
    if (!Number.isFinite(start) || start <= Date.now()) return json({ error: "That time has already passed. Pick a later one." }, 400);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const windows = (await env.DB.prepare("SELECT start_min, end_min FROM availability WHERE user_id = ?1 AND weekday = ?2")
      .bind(b.user_id, weekday).all()).results || [];
    if (!windows.some((w) => startMin >= w.start_min && startMin + dur <= w.end_min))
      return json({ error: "That time is outside the host's hours." }, 400);

    // One statement: the move only happens if nothing else holds the new slot.
    const moved = await env.DB.prepare(`UPDATE bookings SET date = ?2, start_min = ?3, start_ts = ?4
        WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM bookings WHERE user_id = ?5 AND date = ?2 AND status = 'confirmed'
          AND id <> ?1 AND ?3 < start_min + duration AND start_min < ?6)`)
      .bind(b.id, date, startMin, start, b.user_id, startMin + dur).run();
    if (!moved.meta || Number(moved.meta.changes) !== 1) return json({ error: "That time is no longer available." }, 409);
    // Re-arm: the old reminder marks belong to the old time.
    await env.DB.prepare("DELETE FROM reminders_sent WHERE booking_id = ?1").bind(b.id).run();

    const whenGuest = whenIn(start, guestTz);
    const whenHost = whenIn(start, tz);
    const sameZone = guestTz === tz;
    const ics = buildIcs({
      uid: `${b.id}@bookings.nahalabs.co.za`, start, end: start + dur * 60000,
      summary: `${title} with ${hostName}`, description: b.notes || "",
      location: b.meeting_location || "", organizer: b.host_email || env.FROM_EMAIL, attendee: b.guest_email || "",
      alarmMinutes: reminders.length ? Math.min(...reminders) : 0,
      sequence: 1,
    });
    await Promise.all([
      b.guest_email ? sendMail(env, {
        to: b.guest_email,
        subject: `Moved: ${title} with ${hostName} - ${whenGuest}`,
        text: `Hi ${b.guest_name || "there"},\n\nYour booking with ${hostName} has moved to ${whenGuest}, your time.\n`
          + (sameZone ? "" : `That is ${whenHost} for ${hostName}.\n`)
          + `${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}\nA fresh calendar invite is attached and replaces the old one.\n\nManage or cancel: ${link}\n`,
        icsName: "invite.ics", ics,
      }) : { ok: true },
      b.host_email ? sendMail(env, {
        to: b.host_email,
        subject: `Moved: ${b.guest_name || "A guest"} - ${title} on ${date}`,
        text: `${b.guest_name || "The guest"} moved ${title} to ${whenHost}.\n${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}`,
        icsName: "invite.ics", ics,
      }) : { ok: true },
    ]);

    // The host's calendar holds the same booking, so the event moves with it.
    let googleEvent = false;
    const token = await writerToken(env, b.user_id);
    if (token && b.google_event_id) {
      googleEvent = await updateEvent(env, token, b.google_event_id, {
        summary: `${title} with ${b.guest_name || "a guest"}`,
        description: `${b.guest_name || "The guest"} <${b.guest_email || ""}>${b.notes ? "\n" + b.notes : ""}\n\nBooked through NahaLabs Bookings.`,
        location: b.meeting_location || "", start, end: start + dur * 60000, timeZone: tz,
      });
    }

    return json({ ok: true, date, time: hhmm(startMin), start_ts: start, when: whenGuest, when_host: whenHost, google_event: googleEvent });
  }

  return json({ error: "Unsupported action" }, 400);
}
