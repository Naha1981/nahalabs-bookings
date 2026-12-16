import { buildIcs } from "../../../_lib.js";

export async function onRequestGet({ params, env }) {
  const b = await env.DB.prepare(`SELECT b.*, u.display_name, u.name, u.email AS host_email, u.meeting_title,
      COALESCE(h.meeting_location,'') AS meeting_location
      FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
      WHERE b.id = ?1`).bind(params.token).first();
  if (!b || b.status === "cancelled") return new Response("Not found", { status: 404 });
  let reminders = [];
  try {
    const parsed = JSON.parse(b.reminders || "[]");
    reminders = Array.isArray(parsed) ? parsed.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
  } catch (e) {}
  const hostName = b.display_name || b.name || "your host";
  const start = Number(b.start_ts);
  const ics = buildIcs({
    uid: `${b.id}@bookings.nahalabs.co.za`, start, end: start + Number(b.duration || 30) * 60000,
    summary: `${b.meeting_title || "Meeting"} with ${hostName}`, description: b.notes || "",
    location: b.meeting_location || "", organizer: b.host_email || env.FROM_EMAIL,
    attendee: b.guest_email || "", alarmMinutes: reminders, sequence: Number(b.ics_sequence || 0),
  });
  return new Response(ics, { headers: {
    "content-type": "text/calendar; charset=utf-8",
    "content-disposition": 'attachment; filename="nahalabs-booking.ics"',
    "cache-control": "private, no-store",
  } });
}
