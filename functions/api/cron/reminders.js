// GET/POST /api/cron/reminders - called on a schedule by an external cron.
import { json, sendMail, flushMailOutbox } from "../../_lib.js";

// GitHub Actions schedules can drift; retain a reminder for half an hour rather
// than permanently dropping it after a short delay.
const GRACE_MS = 30 * 60 * 1000;
const CLAIM_STALE_MS = 10 * 60 * 1000;

const tzOk = (tz) => {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); return true; } catch (e) { return false; }
};

function whenIn(ts, tz) {
  const d = new Date(ts);
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: tz }).format(d);
  const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(d);
  return `${day} at ${time} (${String(tz).replace(/_/g, " ")})`;
}

function sameSecret(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function onRequestGet(context) { return sweep(context); }
export async function onRequestPost(context) { return sweep(context); }

async function sweep({ request, env }) {
  const headerKey = request.headers.get("x-reminder-key") || "";
  const legacyQueryKey = new URL(request.url).searchParams.get("key") || "";
  // Prefer the header. Keep the legacy query parameter temporarily so an
  // already-configured external scheduler does not silently stop running.
  const supplied = headerKey || legacyQueryKey;
  const acceptedKeys = [env.REMINDER_CRON_KEY, env.REMINDER_KEY].filter(Boolean);
  if (!supplied || !acceptedKeys.some((expected) => sameSecret(supplied, expected)))
    return json({ error: "Not found" }, 404);

  const outbox = await flushMailOutbox(env, 50);
  const now = Date.now();
  const due = (await env.DB.prepare(`SELECT b.*, u.email AS host_email, u.display_name, u.name, u.meeting_title,
      u.timezone AS host_tz, COALESCE(h.meeting_location,'') AS meeting_location
      FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
      WHERE b.status = 'confirmed' AND b.start_ts > ?1 ORDER BY b.start_ts`).bind(now).all()).results || [];
  let sent = 0, skipped = 0, failed = 0;

  for (const b of due) {
    let offsets = [];
    try {
      const parsed = JSON.parse(b.reminders || "[]");
      offsets = Array.isArray(parsed) ? [...new Set(parsed.map(Number).filter((n) => Number.isFinite(n) && n > 0))] : [];
    } catch (e) { offsets = []; }
    const hostTz = tzOk(b.host_tz) ? b.host_tz : "Africa/Johannesburg";
    const guestTz = b.guest_tz && tzOk(b.guest_tz) ? b.guest_tz : hostTz;

    for (const off of offsets) {
      const at = b.start_ts - off * 60000;
      if (at > now) continue;
      if (at <= now - GRACE_MS) { skipped++; continue; }

      await env.DB.prepare(`INSERT OR IGNORE INTO reminders_sent
        (booking_id, offset_min, sent_at, guest_status, host_status)
        VALUES (?1, ?2, ?3, 'pending', 'pending')`).bind(b.id, off, now).run();
      let state = await env.DB.prepare(`SELECT guest_status, host_status FROM reminders_sent
        WHERE booking_id = ?1 AND offset_min = ?2`).bind(b.id, off).first();
      if (!state) { failed++; continue; }
      const wasComplete = state.guest_status === "sent" && state.host_status === "sent";

      const whenGuest = whenIn(b.start_ts, guestTz);
      const whenHost = whenIn(b.start_ts, hostTz);
      const hostName = b.display_name || b.name || "the host";
      let siteBase = String(env.SITE_URL || "https://bookings.nahalabs.co.za");
      while (siteBase.endsWith("/")) siteBase = siteBase.slice(0, -1);
      const sends = [
        {
          key: "guest", status: "guest_status", claimed: "guest_claimed_at", sentAt: "guest_sent_at",
          idempotencyKey: `reminder:${b.id}:${Number(b.ics_sequence || 0)}:${off}:guest`,
          to: b.guest_email,
          mail: {
            to: b.guest_email, replyTo: b.host_email || undefined,
            subject: `Reminder: ${b.meeting_title || "Meeting"} — ${whenGuest}`,
            text: `Reminder: your meeting is on ${whenGuest}.\n${guestTz === hostTz ? "" : `That is ${whenHost} for ${hostName}.\n`}${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}\nNeed to change it? Reschedule or cancel: ${siteBase}/b/${b.id}\n`,
          },
        },
        {
          key: "host", status: "host_status", claimed: "host_claimed_at", sentAt: "host_sent_at",
          idempotencyKey: `reminder:${b.id}:${Number(b.ics_sequence || 0)}:${off}:host`,
          to: b.host_email,
          mail: {
            to: b.host_email, from: env.HOST_FROM_EMAIL || env.FROM_EMAIL, replyTo: b.guest_email || undefined,
            subject: `Reminder: ${b.guest_name} — ${whenHost}`,
            text: `Reminder: ${b.guest_name} <${b.guest_email}> is booked for ${whenHost}.\n${b.meeting_location ? "Join link: " + b.meeting_location + "\n" : ""}`,
          },
        },
      ];

      for (const recipient of sends) {
        state = await env.DB.prepare(`SELECT guest_status, host_status FROM reminders_sent
          WHERE booking_id = ?1 AND offset_min = ?2`).bind(b.id, off).first();
        if (state[recipient.status] === "sent") continue;
        const claim = await env.DB.prepare(`UPDATE reminders_sent SET ${recipient.status} = 'sending', ${recipient.claimed} = ?1
          WHERE booking_id = ?2 AND offset_min = ?3 AND (${recipient.status} = 'pending'
            OR (${recipient.status} = 'sending' AND COALESCE(${recipient.claimed},0) < ?4))`)
          .bind(now, b.id, off, now - CLAIM_STALE_MS).run();
        if (!claim.meta || Number(claim.meta.changes) !== 1) continue;

        const result = recipient.to ? await sendMail(env, { ...recipient.mail, idempotencyKey: recipient.idempotencyKey }) : { ok: true, queued: false };
        // An outbox row is not the same as provider acceptance. Keep failed
        // deliveries retryable here; the stable idempotency key makes the
        // immediate retry and outbox sweep safe to overlap.
        const accepted = Boolean(result.ok);
        await env.DB.prepare(`UPDATE reminders_sent SET ${recipient.status} = ?1,
            ${recipient.claimed} = NULL, ${recipient.sentAt} = ?2
          WHERE booking_id = ?3 AND offset_min = ?4`)
          .bind(accepted ? "sent" : "pending", accepted ? now : null, b.id, off).run();
        if (!accepted && !result.deferred) failed++;
      }

      state = await env.DB.prepare(`SELECT guest_status, host_status FROM reminders_sent
        WHERE booking_id = ?1 AND offset_min = ?2`).bind(b.id, off).first();
      if (!wasComplete && state && state.guest_status === "sent" && state.host_status === "sent") sent++;
    }
  }
  return json({ ok: true, checked: due.length, sent, skipped, failed, mail_outbox: outbox });
}
