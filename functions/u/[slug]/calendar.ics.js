import { feedToken, buildIcs } from "../../_lib.js";
export async function onRequestGet({ params, request, env }) {
  const t = new URL(request.url).searchParams.get("t") || "";
  const u = await env.DB.prepare("SELECT id, slug, display_name, name, email, timezone, meeting_title FROM users WHERE slug = ?1")
    .bind(params.slug).first();
  if (!u || t !== (await feedToken(u.id, env))) return new Response("Not found", { status: 404 });
  const rows = (await env.DB.prepare(`SELECT * FROM bookings WHERE user_id = ?1 AND status = 'confirmed'
      AND date >= date('now','-1 day') ORDER BY date, start_min`).bind(u.id).all()).results || [];
  const events = rows.map((b) => buildIcs({
    uid: `${b.id}@bookings.nahalabs.co.za`, start: b.start_ts, end: b.start_ts + b.duration * 60000,
    summary: `${u.meeting_title || "Meeting"} with ${b.guest_name}`, description: b.notes || "",
    location: b.google_meet_link || "", organizer: u.email, attendee: b.guest_email, tz: u.timezone,
    alarmMinutes: Math.min(...(JSON.parse(b.reminders || "[60]").length ? JSON.parse(b.reminders || "[60]") : [60])),
  }).replace("METHOD:REQUEST\r\n", "").replace(/^(BEGIN:VCALENDAR|VERSION:2.0|PRODID:[^\r]*|CALSCALE:GREGORIAN)\r\n/gm, "").replace(/END:VCALENDAR\s*$/g, ""));
  const body = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NahaLabs Bookings//EN", "CALSCALE:GREGORIAN",
    ...events.map((e) => e.trim()), "END:VCALENDAR"].join("\r\n");
  return new Response(body, { headers: { "content-type": "text/calendar; charset=utf-8" } });
}
