import { feedToken, legacyFeedToken, buildIcs } from "../../_lib.js";

function sameToken(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function reminderOffsets(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? [...new Set(parsed.map(Number).filter((n) => Number.isFinite(n) && n > 0))] : [];
  } catch (e) { return []; }
}

export async function onRequestGet({ params, request, env }) {
  const token = new URL(request.url).searchParams.get("t") || "";
  const user = await env.DB.prepare(`SELECT u.id, u.slug, u.display_name, u.name, u.email, u.timezone, u.meeting_title
      FROM users u WHERE u.slug = ?1`).bind(params.slug).first();
  if (!user) return new Response("Not found", { status: 404 });
  try {
    const expected = [await feedToken(user.id, env), await legacyFeedToken(user.id, env)].filter(Boolean);
    if (!expected.some((candidate) => sameToken(token, candidate))) return new Response("Not found", { status: 404 });
  } catch (e) { return new Response("Calendar feed is not configured", { status: 503 }); }

  const rows = (await env.DB.prepare(`SELECT b.*, COALESCE(h.meeting_location, b.google_meet_link, '') AS feed_location
      FROM bookings b LEFT JOIN host_settings h ON h.user_id = b.user_id
      WHERE b.user_id = ?1 AND b.status = 'confirmed' AND b.start_ts >= ?2
      ORDER BY b.start_ts ASC`).bind(user.id, Date.now()).all()).results || [];
  const hostName = user.display_name || user.name || "your host";
  const events = rows.map((booking) => buildIcs({
    uid: `${booking.id}@bookings.nahalabs.co.za`, start: Number(booking.start_ts),
    end: Number(booking.start_ts) + Number(booking.duration || 30) * 60000,
    summary: `${user.meeting_title || "Meeting"} with ${booking.guest_name || "a guest"}`,
    description: booking.notes || "", location: booking.feed_location || "",
    organizer: user.email || env.FROM_EMAIL, attendee: booking.guest_email || "",
    alarmMinutes: reminderOffsets(booking.reminders), sequence: Number(booking.ics_sequence || 0),
  }).replace("METHOD:REQUEST\r\n", "")
    .replace(/^(BEGIN:VCALENDAR|VERSION:2.0|PRODID:[^\r]*|CALSCALE:GREGORIAN)\r\n/gm, "")
    .replace(/END:VCALENDAR\s*$/g, ""));
  const body = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NahaLabs Bookings//EN", "CALSCALE:GREGORIAN",
    ...events.map((event) => event.trim()), "END:VCALENDAR"].join("\r\n");
  return new Response(body, { headers: {
    "content-type": "text/calendar; charset=utf-8", "cache-control": "private, no-store",
  } });
}
