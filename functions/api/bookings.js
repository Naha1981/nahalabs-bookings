import { json, verifyClerk, currentUser, hhmm } from "../_lib.js";

// Return only future confirmed bookings, soonest first, from the timestamp that
// is authoritative across daylight-saving changes and host time zones.
export async function onRequestGet({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);

  const rows = await env.DB.prepare(`SELECT id, date, start_min, duration, start_ts, guest_name, guest_email,
      notes, status, created_at, reminders, guest_tz, google_event_id
    FROM bookings WHERE user_id = ?1 AND status = 'confirmed' AND start_ts >= ?2
    ORDER BY start_ts ASC LIMIT 200`).bind(user.id, Date.now()).all();
  return json({ bookings: (rows.results || []).map((booking) => ({
    ...booking, time: hhmm(booking.start_min), manage_path: `/b/${booking.id}`,
    calendar_path: `/api/b/${booking.id}/calendar.ics`,
  })) });
}
