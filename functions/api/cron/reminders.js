// GET /api/cron/reminders?key=... - called on a schedule by an external cron.
import { json, sendMail } from "../../_lib.js";

// A reminder is only useful close to its moment. Anything older than this is
// skipped rather than fired late, so switching the scheduler on never dumps a
// backlog of stale reminders on guests.
const GRACE_MS = 10 * 60 * 1000;

const tzOk = (tz) => {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); return true; } catch (e) { return false; }
};

function whenIn(ts, tz) {
  const d = new Date(ts);
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: tz }).format(d);
  const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(d);
  return `${day} at ${time} (${String(tz).replace(/_/g, " ")})`;
}

export async function onRequestGet({ request, env }) {
  const key = new URL(request.url).searchParams.get("key") || "";
  if (!env.REMINDER_KEY || key !== env.REMINDER_KEY) return json({ error: "Not found" }, 404);
  const now = Date.now();
  const due = (await env.DB.prepare(`SELECT b.*, u.email AS host_email, u.display_name, u.name, u.meeting_title,
      u.timezone AS host_tz, COALESCE(h.meeting_location,'') AS meeting_location
      FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
      WHERE b.status = 'confirmed' AND b.start_ts > ?1 ORDER BY b.start_ts`).bind(now).all()).results || [];
  let sent = 0, skipped = 0, failed = 0;
  for (const b of due) {
    const offsets = JSON.parse(b.reminders || "[]");
    const hostTz = b.host_tz || "Africa/Johannesburg";
    const guestTz = b.guest_tz && tzOk(b.guest_tz) ? b.guest_tz : hostTz;
    for (const off of offsets) {
      const at = b.start_ts - off * 60000;
      if (at > now) continue;                 // not due yet
      if (at <= now - GRACE_MS) { skipped++; continue; }  // past its moment: skip, never fire late
      const already = await env.DB.prepare("SELECT 1 FROM reminders_sent WHERE booking_id = ?1 AND offset_min = ?2").bind(b.id, off).first();
      if (already) continue;
      const whenGuest = whenIn(b.start_ts, guestTz);
      const whenHost = whenIn(b.start_ts, hostTz);
      const forGuest = whenGuest + (guestTz === hostTz ? "" : `\nThat is ${whenHost} for ${b.display_name || b.name || "the host"}.`);
      const guestSend = await sendMail(env, { to: b.guest_email,
        subject: `Reminder: ${b.meeting_title || "Meeting"} — ${whenGuest}`,
        text: `Reminder: your meeting is on ${whenGuest}.\n${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}\nNeed to change it? Reschedule or cancel: ${(env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "")}/b/${b.id}\n` });
      const hostSend = await sendMail(env, { to: b.host_email,
        subject: `Reminder: ${b.guest_name} — ${whenHost}`,
        text: `Reminder: ${b.guest_name} <${b.guest_email}> is booked for ${whenHost}.\n${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}` });
      if (!guestSend.ok || !hostSend.ok) {
        // Do not record it as sent: the next sweep inside the grace window retries.
        failed++;
        continue;
      }
      await env.DB.prepare("INSERT OR IGNORE INTO reminders_sent (booking_id, offset_min, sent_at) VALUES (?1, ?2, ?3)")
        .bind(b.id, off, now).run();
      sent++;
    }
  }
  return json({ ok: true, checked: due.length, sent, skipped, failed });
}
