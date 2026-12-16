// GET/POST /api/cron/reminders - protected scheduled reminder sweep.
import { json, whenIn } from "../../_lib.js";
import { queueAndSendMail, deliverMailOutboxItem } from "../../_mail.js";

// A scheduled invocation may drift; keep reminders eligible for thirty minutes.
const GRACE_MS = 30 * 60 * 1000;
const CLAIM_STALE_MS = 10 * 60 * 1000;
const ALLOWED_OFFSETS = new Set([15, 30, 60, 1440]);

function sameSecret(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function authorized(request, env) {
  const header = request.headers.get("x-reminder-key") || "";
  const authorization = request.headers.get("authorization") || "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const legacyQuery = request.method === "GET" ? new URL(request.url).searchParams.get("key") || "" : "";
  // A supplied header is authoritative: a bad header must not fall back to a
  // valid query secret that may be copied into access logs.
  const supplied = header || bearer || legacyQuery;
  const accepted = [env.REMINDER_CRON_KEY, env.REMINDER_KEY].filter(Boolean);
  return Boolean(supplied && accepted.some((key) => sameSecret(supplied, key)));
}

const validZone = (zone) => {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: zone }); return true; }
  catch { return false; }
};

async function queueReminder(env, booking, offset, recipient, message) {
  const statusColumn = recipient === "guest" ? "guest_status" : "host_status";
  const claimedColumn = recipient === "guest" ? "guest_claimed_at" : "host_claimed_at";
  const sentColumn = recipient === "guest" ? "guest_sent_at" : "host_sent_at";
  const idempotencyKey = `reminder:${booking.id}:${Number(booking.ics_sequence || 0)}:${offset}:${recipient}`;

  let row = await env.DB.prepare(`SELECT ${statusColumn} AS status FROM reminders_sent
      WHERE booking_id = ?1 AND offset_min = ?2`).bind(booking.id, offset).first();
  if (row && (row.status === "sent" || row.status === "failed")) return row.status;

  const now = Date.now();
  await env.DB.prepare(`INSERT OR IGNORE INTO reminders_sent
      (booking_id, offset_min, sent_at, guest_status, host_status)
    VALUES (?1, ?2, ?3, 'pending', 'pending')`).bind(booking.id, offset, now).run();
  // Keep this legacy completion row in sync with the recipient-level outbox.
  await env.DB.prepare(`INSERT OR IGNORE INTO reminder_deliveries
      (booking_id, offset_min, recipient, status, created_at)
    VALUES (?1, ?2, ?3, 'pending', ?4)`).bind(booking.id, offset, recipient, now).run();

  const claim = await env.DB.prepare(`UPDATE reminders_sent SET ${statusColumn} = 'sending', ${claimedColumn} = ?1
      WHERE booking_id = ?2 AND offset_min = ?3 AND (${statusColumn} = 'pending'
        OR (${statusColumn} = 'sending' AND COALESCE(${claimedColumn}, 0) < ?4))`)
    .bind(now, booking.id, offset, now - CLAIM_STALE_MS).run();
  if (!claim.meta || Number(claim.meta.changes) !== 1) {
    row = await env.DB.prepare(`SELECT ${statusColumn} AS status FROM reminders_sent
        WHERE booking_id = ?1 AND offset_min = ?2`).bind(booking.id, offset).first();
    return row && row.status || "pending";
  }

  let result;
  try {
    const delivery = await env.DB.prepare(`SELECT status, outbox_id FROM reminder_deliveries
        WHERE booking_id = ?1 AND offset_min = ?2 AND recipient = ?3`)
      .bind(booking.id, offset, recipient).first();
    if (delivery && delivery.status === "sent") result = { ok: true, delivered: true };
    else if (delivery && delivery.status === "failed") result = { ok: false, failed: true };
    else if (delivery && delivery.outbox_id) result = await deliverMailOutboxItem(env, delivery.outbox_id);
    else result = await queueAndSendMail(env, { ...message, idempotencyKey }, {
      booking_id: booking.id, offset_min: offset, recipient,
    });
  } catch (error) {
    result = { ok: false, queued: false, failed: false, error: String(error && error.message || error) };
  }
  const accepted = Boolean(result.ok || result.delivered);
  const nextStatus = accepted ? "sent" : result.failed ? "failed" : "pending";
  const sentAt = accepted ? Date.now() : null;
  await env.DB.prepare(`UPDATE reminders_sent SET ${statusColumn} = ?1, ${claimedColumn} = NULL, ${sentColumn} = ?2
      WHERE booking_id = ?3 AND offset_min = ?4`).bind(nextStatus, sentAt, booking.id, offset).run();
  if (result.delivered) {
    await env.DB.prepare(`UPDATE reminder_deliveries SET status = 'sent', sent_at = ?1
        WHERE booking_id = ?2 AND offset_min = ?3 AND recipient = ?4`)
      .bind(sentAt, booking.id, offset, recipient).run();
  } else if (result.failed) {
    await env.DB.prepare(`UPDATE reminder_deliveries SET status = 'failed', sent_at = NULL
        WHERE booking_id = ?1 AND offset_min = ?2 AND recipient = ?3`)
      .bind(booking.id, offset, recipient).run();
  }
  return nextStatus;
}

export async function onRequestGet(context) { return sweep(context); }
export async function onRequestPost(context) { return sweep(context); }

async function sweep({ request, env }) {
  if (!authorized(request, env)) return json({ error: "Not found" }, 404);
  const now = Date.now();
  const due = (await env.DB.prepare(`SELECT b.*, u.email AS host_email, u.display_name, u.name, u.meeting_title,
      u.timezone AS host_tz, COALESCE(h.meeting_location,'') AS meeting_location
      FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
      WHERE b.status = 'confirmed' AND b.start_ts > ?1 ORDER BY b.start_ts`).bind(now).all()).results || [];
  let sent = 0, queued = 0, skipped = 0, failed = 0;

  for (const booking of due) {
    let offsets = [];
    try {
      const values = JSON.parse(booking.reminders || "[]");
      offsets = Array.isArray(values)
        ? [...new Set(values.map(Number).filter((offset) => ALLOWED_OFFSETS.has(offset)))]
        : [];
    } catch {}
    const hostTz = validZone(booking.host_tz) ? booking.host_tz : "Africa/Johannesburg";
    const guestTz = validZone(booking.guest_tz) ? booking.guest_tz : hostTz;
    const hostName = booking.display_name || booking.name || "the host";
    const site = String(env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "");

    for (const offset of offsets) {
      const reminderAt = Number(booking.start_ts) - offset * 60000;
      if (reminderAt > now) continue;
      if (reminderAt <= now - GRACE_MS) { skipped++; continue; }

      const legacy = await env.DB.prepare("SELECT guest_status, host_status FROM reminders_sent WHERE booking_id = ?1 AND offset_min = ?2")
        .bind(booking.id, offset).first();
      const wasComplete = Boolean(legacy && legacy.guest_status === "sent" && legacy.host_status === "sent");
      const whenGuest = whenIn(booking.start_ts, guestTz);
      const whenHost = whenIn(booking.start_ts, hostTz);
      const guestStatus = await queueReminder(env, booking, offset, "guest", {
        to: booking.guest_email,
        replyTo: booking.host_email || undefined,
        subject: `Reminder: ${booking.meeting_title || "Meeting"} — ${whenGuest}`,
        text: `Reminder: your meeting is on ${whenGuest}.\n`
          + (guestTz === hostTz ? "" : `That is ${whenHost} for ${hostName}.\n`)
          + `${booking.meeting_location ? "Join link: " + booking.meeting_location + "\n" : ""}\n`
          + `Need to change it? Reschedule or cancel: ${site}/b/${booking.id}\n`,
      });
      const hostStatus = await queueReminder(env, booking, offset, "host", {
        to: booking.host_email,
        from: env.HOST_FROM_EMAIL || env.FROM_EMAIL,
        replyTo: booking.guest_email || undefined,
        subject: `Reminder: ${booking.guest_name} — ${whenHost}`,
        text: `Reminder: ${booking.guest_name} <${booking.guest_email}> is booked for ${whenHost}.\n`
          + `${booking.meeting_location ? "Join link: " + booking.meeting_location + "\n" : ""}`,
      });

      if (!wasComplete && guestStatus === "sent" && hostStatus === "sent") sent++;
      else if (guestStatus === "pending" || hostStatus === "pending" || guestStatus === "sending" || hostStatus === "sending") queued++;
      else if (guestStatus === "failed" || hostStatus === "failed") failed++;
      // Count a provider failure on this pass while retaining the queued row
      // for its scheduled retry. The recipient status remains pending.
      if ((guestStatus === "pending" || hostStatus === "pending") && !legacy) failed++;
    }
  }
  return json({ ok: true, checked: due.length, sent, queued, skipped, failed });
}
