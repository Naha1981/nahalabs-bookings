import { json, whenIn } from "../../_lib.js";
import { queueAndSendMail } from "../../_mail.js";

const GRACE_MS = 60 * 60 * 1000;

const tzOk = (tz) => {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); return true; } catch { return false; }
};

function authorized(request, url, env) {
  const key = env.REMINDER_CRON_KEY || env.REMINDER_KEY || "";
  if (!key) return false;
  const bearer = request.headers.get("authorization") || "";
  const headerKey = request.headers.get("x-reminder-key") || "";
  if (request.method === "GET" && url.searchParams.get("key") === key) return true;
  return bearer === `Bearer ${key}` || headerKey === key;
}

async function queueReminder(env, booking, offset, recipient, message) {
  let row = await env.DB.prepare(`SELECT status, outbox_id FROM reminder_deliveries
      WHERE booking_id = ?1 AND offset_min = ?2 AND recipient = ?3`)
    .bind(booking.id, offset, recipient).first();
  if (row && (row.status === "sent" || row.status === "failed" || row.outbox_id)) return row.status;

  await env.DB.prepare(`INSERT OR IGNORE INTO reminder_deliveries
      (booking_id, offset_min, recipient, status, created_at)
      VALUES (?1, ?2, ?3, 'pending', ?4)`)
    .bind(booking.id, offset, recipient, Date.now()).run();
  const delivery = { booking_id: booking.id, offset_min: offset, recipient };
  try {
    const result = await queueAndSendMail(env, message, delivery);
    return result.delivered ? "sent" : result.failed ? "failed" : "pending";
  } catch {
    await env.DB.prepare(`UPDATE reminder_deliveries SET status = 'pending'
        WHERE booking_id = ?1 AND offset_min = ?2 AND recipient = ?3 AND outbox_id IS NULL`)
      .bind(booking.id, offset, recipient).run();
    return "pending";
  }
}

async function handle({ request, env }) {
  const url = new URL(request.url);
  if (!authorized(request, url, env)) return json({ error: "Not found" }, 404);
  const now = Date.now();
  const due = (await env.DB.prepare(`SELECT b.*, u.email AS host_email, u.display_name, u.name, u.meeting_title,
      u.timezone AS host_tz, COALESCE(h.meeting_location,'') AS meeting_location
      FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
      WHERE b.status = 'confirmed' AND b.start_ts > ?1 ORDER BY b.start_ts`).bind(now).all()).results || [];
  let sent = 0, queued = 0, skipped = 0, failed = 0;
  for (const b of due) {
    let offsets = [];
    try {
      const parsed = JSON.parse(b.reminders || "[]");
      offsets = Array.isArray(parsed) ? [...new Set(parsed.map(Number).filter((n) => [15, 30, 60, 1440].includes(n)))] : [];
    } catch {}
    const hostTz = b.host_tz || "Africa/Johannesburg";
    const guestTz = b.guest_tz && tzOk(b.guest_tz) ? b.guest_tz : hostTz;
    for (const offset of offsets) {
      const reminderAt = b.start_ts - offset * 60000;
      if (reminderAt > now) continue;
      if (reminderAt <= now - GRACE_MS) { skipped++; continue; }
      const legacy = await env.DB.prepare("SELECT 1 FROM reminders_sent WHERE booking_id = ?1 AND offset_min = ?2")
        .bind(b.id, offset).first();
      if (legacy) continue;

      const whenGuest = whenIn(b.start_ts, guestTz);
      const whenHost = whenIn(b.start_ts, hostTz);
      const site = (env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "");
      const guestStatus = await queueReminder(env, b, offset, "guest", {
        to: b.guest_email,
        subject: `Reminder: ${b.meeting_title || "Meeting"} — ${whenGuest}`,
        text: `Reminder: your meeting is on ${whenGuest}.\n`
          + (guestTz === hostTz ? "" : `That is ${whenHost} for ${b.display_name || b.name || "the host"}.\n`)
          + `${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}\nNeed to change it? Reschedule or cancel: ${site}/b/${b.id}\n`,
      });
      const hostStatus = await queueReminder(env, b, offset, "host", {
        to: b.host_email,
        from: env.HOST_FROM_EMAIL || env.FROM_EMAIL,
        subject: `Reminder: ${b.guest_name} — ${whenHost}`,
        text: `Reminder: ${b.guest_name} <${b.guest_email}> is booked for ${whenHost}.\n`
          + `${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}`,
      });
      if (guestStatus === "sent" && hostStatus === "sent") {
        await env.DB.prepare("INSERT OR IGNORE INTO reminders_sent (booking_id, offset_min, sent_at) VALUES (?1, ?2, ?3)")
          .bind(b.id, offset, now).run();
        sent++;
      } else if (guestStatus === "pending" || hostStatus === "pending") queued++;
      else failed++;
    }
  }
  return json({ ok: true, checked: due.length, sent, queued, skipped, failed });
}

export async function onRequestGet(context) { return handle(context); }
export async function onRequestPost(context) { return handle(context); }
