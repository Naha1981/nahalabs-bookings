import { json, hhmm, startTs, sendMail, buildIcs } from "../../_lib.js";

const siteUrl = (env) => (env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "");

async function loadBooking(env, id) {
  return await env.DB.prepare(`SELECT b.*, u.slug, u.display_name, u.name, u.timezone, u.meeting_title, u.email AS host_email,
      COALESCE(h.meeting_location,'') AS meeting_location
      FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
      WHERE b.id = ?1`).bind(id).first();
}

function whenIn(ts, tz) {
  const d = new Date(ts);
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: tz }).format(d);
  const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(d);
  return `${day} at ${time} (${String(tz).replace(/_/g, " ")})`;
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
      reminders: JSON.parse(b.reminders || "[]"), manage_path: `/b/${b.id}`,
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
  const hostName = b.display_name || b.name || "your host";
  const title = b.meeting_title || "Meeting";
  const action = String(body.action || "cancel");

  if (action === "cancel") {
    if (b.status !== "cancelled") {
      await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?1").bind(b.id).run();
      const when = whenIn(b.start_ts || startTs(b.date, b.start_min, tz), tz);
      if (b.host_email) await sendMail(env, {
        to: b.host_email,
        subject: `Cancelled: ${b.guest_name || "A guest"} — ${title} on ${b.date}`,
        text: `${b.guest_name || "The guest"} <${b.guest_email || ""}> cancelled ${title} on ${when}.\nThat time is free again on your booking page.\n`,
      });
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
    const clash = await env.DB.prepare(`SELECT 1 FROM bookings WHERE user_id = ?1 AND date = ?2 AND status = 'confirmed'
        AND id <> ?3 AND ?4 < start_min + duration AND start_min < ?5`)
      .bind(b.user_id, date, b.id, startMin, startMin + dur).first();
    if (clash) return json({ error: "That time is no longer available." }, 409);
    const start = startTs(date, startMin, tz);
    await env.DB.prepare("UPDATE bookings SET date = ?2, start_min = ?3, start_ts = ?4 WHERE id = ?1")
      .bind(b.id, date, startMin, start).run();
    // Re-arm: the old reminder marks belong to the old time.
    await env.DB.prepare("DELETE FROM reminders_sent WHERE booking_id = ?1").bind(b.id).run();

    const when = whenIn(start, tz);
    const ics = buildIcs({
      uid: `${b.id}@bookings.nahalabs.co.za`, start, end: start + dur * 60000,
      summary: `${title} with ${hostName}`, description: b.notes || "",
      location: b.meeting_location || "", organizer: b.host_email || env.FROM_EMAIL, attendee: b.guest_email || "", tz,
      alarmMinutes: Math.min(...(JSON.parse(b.reminders || "[60]").length ? JSON.parse(b.reminders || "[60]") : [60])),
    });
    const link = `${siteUrl(env)}/b/${b.id}`;
    await Promise.all([
      b.guest_email ? sendMail(env, {
        to: b.guest_email,
        subject: `Moved: ${title} with ${hostName} — ${when}`,
        text: `Hi ${b.guest_name || "there"},\n\nYour booking with ${hostName} has moved to ${when}, your host's time.\n${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}\nA fresh calendar invite is attached.\n\nManage or cancel: ${link}\n`,
        icsName: "invite.ics", ics,
      }) : { ok: true },
      b.host_email ? sendMail(env, {
        to: b.host_email,
        subject: `Moved: ${b.guest_name || "A guest"} — ${title} on ${date}`,
        text: `${b.guest_name || "The guest"} moved ${title} to ${when}.\n${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}`,
        icsName: "invite.ics", ics,
      }) : { ok: true },
    ]);
    return json({ ok: true, date, time: hhmm(startMin), start_ts: start, when });
  }

  return json({ error: "Unsupported action" }, 400);
}
