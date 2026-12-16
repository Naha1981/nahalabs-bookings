import { feedToken, buildIcs } from "../../_lib.js";
export async function onRequestGet({ params, request, env }) {
  const t = new URL(request.url).searchParams.get("t") || "";
  const u = await env.DB.prepare("SELECT u.id, u.slug, u.display_name, u.name, u.email, u.timezone, u.meeting_title,
      COALESCE(h.meeting_location,'') AS meeting_location
      FROM users u LEFT JOIN host_settings h ON h.user_id = u.id WHERE u.slug = ?1")
    .bind(params.slug).first();
  if (!u || t !== (await feedToken(u.id, env))) return new Response("Not found", { status: 404 });
  const rows = (await env.DB.prepare(`SELECT * FROM bookings WHERE user_id = ?1 AND status = 'confirmed'
      AND date >= date('now','-1 day') ORDER BY date, start_min`).bind(u.id).all()).results || [];
  const events = rows.map((b) => buildIcs({
    uid: `${b.id}@bookings.nahalabs.co.za`, start: b.start_ts, end: b.start_ts + b.duration * 60000,
    summary: `${u.meeting_title || "Meeting"} with ${b.guest_name}`, description: b.notes || "",
    location: b.google_meet_link || u.meeting_location || "", organizer: u.email, attendee: b.guest_email,
    alarmMinutes: (() => { try { const a = JSON.parse(b.reminders || "[60]"); return Array.isArray(a) && a.length ? a : [60]; } catch { return [60]; } })(),
    sequence: Number(b.ics_sequence || 0),
  }).replace("METHOD:REQUEST\r\n", "").replace(/^(BEGIN:VCALENDAR|VERSION:2.0|PRODID:[^\r]*|CALSCALE:GREGORIAN)\r\n/gm, "").replace(/END:VCALENDAR\s*$/g, ""));
  const body = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NahaLabs Bookings//EN", "CALSCALE:GREGORIAN",
    ...events.map((e) => e.trim()), "END:VCALENDAR"].join("\r\n");
  return new Response(body, { headers: {
    "content-type": "text/calendar; charset=utf-8",
    "cache-control": "private, no-store, max-age=0",
    "x-content-type-options": "nosniff",
  } });
}
