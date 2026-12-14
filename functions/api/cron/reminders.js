// GET /api/cron/reminders?key=... - called on a schedule by an external cron.
import { json, hhmm, sendMail } from "../../_lib.js";

export async function onRequestGet({ request, env }) {
  const key = new URL(request.url).searchParams.get("key") || "";
  if (!env.REMINDER_KEY || key !== env.REMINDER_KEY) return json({ error: "Not found" }, 404);
  const now = Date.now();
  const due = (await env.DB.prepare(`SELECT b.*, u.email AS host_email, u.display_name, u.name, u.meeting_title,
      COALESCE(h.meeting_location,'') AS meeting_location
      FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
      WHERE b.status = 'confirmed' AND b.start_ts > ?1 ORDER BY b.start_ts`).bind(now).all()).results || [];
  let sent = 0;
  for (const b of due) {
    const offsets = JSON.parse(b.reminders || "[]");
    for (const off of offsets) {
      const at = b.start_ts - off * 60000;
      if (at > now) continue;
      const already = await env.DB.prepare("SELECT 1 FROM reminders_sent WHERE booking_id = ?1 AND offset_min = ?2").bind(b.id, off).first();
      if (already) continue;
      const when = `${b.date} at ${hhmm(b.start_min)} (${b.guest_tz || "host time"})`;
      await sendMail(env, { to: b.guest_email, subject: `Reminder: ${b.meeting_title || "Meeting"} — ${when}`,
        text: `Reminder: your meeting is on ${when}.\n${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}\nNeed to change it? Reschedule or cancel: ${(env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "")}/b/${b.id}\n` });
      await sendMail(env, { to: b.host_email, subject: `Reminder: ${b.guest_name} — ${when}`,
        text: `Reminder: ${b.guest_name} <${b.guest_email}> is booked for ${when}.\n${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}` });
      await env.DB.prepare("INSERT OR IGNORE INTO reminders_sent (booking_id, offset_min, sent_at) VALUES (?1, ?2, ?3)")
        .bind(b.id, off, now).run();
      sent++;
    }
  }
  return json({ ok: true, checked: due.length, sent });
}
