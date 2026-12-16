// Durable email outbox. Booking records are never rolled back just because
// the mail provider is temporarily unavailable. A scheduled worker drains jobs.
import { sendMail } from "./_lib.js";

const MAX_ATTEMPTS = 8;
const CLAIM_STALE_MS = 10 * 60 * 1000;
const RETRY_BASE_MS = 60 * 1000;
const RETRY_MAX_MS = 60 * 60 * 1000;
const retryAt = (attempt) => Date.now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** Math.max(0, attempt - 1)));

function mailId(message) {
  const supplied = typeof message.idempotencyKey === "string" ? message.idempotencyKey : "";
  return supplied && supplied.length <= 240 ? supplied : crypto.randomUUID();
}

function resultFor(row, id) {
  const status = row && row.status;
  const deferred = status === "pending" && Number(row.next_attempt_at || 0) > Date.now();
  return {
    ok: status === "sent",
    delivered: status === "sent",
    queued: status === "pending" || status === "sending",
    failed: status === "failed" || !status,
    deferred,
    id,
    error: row && row.last_error || undefined,
  };
}

export async function queueAndSendMail(env, message, reminderDelivery = null) {
  if (!message || !message.to) return { ok: false, delivered: false, queued: false, failed: true, error: "mail recipient missing" };
  const id = mailId(message);
  const payload = JSON.stringify({
    to: message.to,
    subject: message.subject,
    text: message.text,
    from: message.from || env.FROM_EMAIL,
    replyTo: message.replyTo || null,
    icsName: message.icsName || null,
    ics: message.ics || null,
    reminder_delivery: reminderDelivery,
  });
  const now = Date.now();
  const statements = [
    env.DB.prepare(`INSERT OR IGNORE INTO mail_outbox
      (id, ts, to_email, subject, payload, attempts, last_error, status, sent_at, claimed_at, next_attempt_at)
      VALUES (?1, ?2, ?3, ?4, ?5, 0, NULL, 'pending', NULL, NULL, ?2)`)
      .bind(id, now, message.to, message.subject, payload),
  ];
  if (reminderDelivery) statements.push(
    env.DB.prepare(`UPDATE reminder_deliveries SET outbox_id = COALESCE(outbox_id, ?1)
      WHERE booking_id = ?2 AND offset_min = ?3 AND recipient = ?4`)
      .bind(id, reminderDelivery.booking_id, reminderDelivery.offset_min, reminderDelivery.recipient)
  );

  try {
    await env.DB.batch(statements);
  } catch (error) {
    // Keep booking/cancellation actions available if D1 is unavailable. Make a
    // single idempotent attempt; without the row, automatic retries are impossible.
    const result = await sendMail(env, { ...message, idempotencyKey: id });
    return { ...result, delivered: Boolean(result.ok), queued: false, failed: !result.ok, id };
  }
  return await deliverMailOutboxItem(env, id);
}

export async function deliverMailOutboxItem(env, id) {
  const row = await env.DB.prepare("SELECT * FROM mail_outbox WHERE id = ?1").bind(id).first();
  if (!row) return { ok: false, delivered: false, queued: false, failed: true, error: "mail job not found", id };
  if (row.status === "sent" || row.status === "failed") return resultFor(row, id);

  const now = Date.now();
  const staleBefore = now - CLAIM_STALE_MS;
  const claim = await env.DB.prepare(`UPDATE mail_outbox
      SET status = 'sending', claimed_at = ?2, attempts = attempts + 1,
          next_attempt_at = NULL, last_error = NULL
      WHERE id = ?1 AND attempts < ?4 AND (
        (status = 'pending' AND COALESCE(next_attempt_at, 0) <= ?2)
        OR (status = 'sending' AND COALESCE(claimed_at, 0) < ?3)
      )`)
    .bind(id, now, staleBefore, MAX_ATTEMPTS).run();
  if (!claim.meta || Number(claim.meta.changes) !== 1) {
    const current = await env.DB.prepare("SELECT status, last_error, next_attempt_at FROM mail_outbox WHERE id = ?1").bind(id).first();
    return resultFor(current, id);
  }

  const attempt = Number(row.attempts || 0) + 1;
  let message;
  try { message = JSON.parse(row.payload || "{}"); }
  catch { message = null; }
  const result = message
    ? await sendMail(env, { ...message, idempotencyKey: id })
    : { ok: false, error: "invalid queued email payload" };
  const status = result.ok ? "sent" : attempt >= MAX_ATTEMPTS ? "failed" : "pending";
  const nextAttemptAt = status === "pending" ? retryAt(attempt) : null;
  await env.DB.prepare(`UPDATE mail_outbox SET attempts = ?1, last_error = ?2, status = ?3,
      sent_at = ?4, claimed_at = NULL, next_attempt_at = ?5 WHERE id = ?6`)
    .bind(attempt, result.error || null, status, result.ok ? Date.now() : null, nextAttemptAt, id).run();

  if (message && message.reminder_delivery) {
    const meta = message.reminder_delivery;
    const deliveryStatus = result.ok ? "sent" : status === "failed" ? "failed" : "pending";
    const sentAt = result.ok ? Date.now() : null;
    await env.DB.prepare(`UPDATE reminder_deliveries SET status = ?1, sent_at = ?2
        WHERE booking_id = ?3 AND offset_min = ?4 AND recipient = ?5 AND outbox_id = ?6`)
      .bind(deliveryStatus, sentAt, meta.booking_id, meta.offset_min, meta.recipient, id).run();
    const statusColumn = meta.recipient === "guest" ? "guest_status" : "host_status";
    const sentColumn = meta.recipient === "guest" ? "guest_sent_at" : "host_sent_at";
    const claimedColumn = meta.recipient === "guest" ? "guest_claimed_at" : "host_claimed_at";
    await env.DB.prepare(`UPDATE reminders_sent SET ${statusColumn} = ?1, ${claimedColumn} = NULL, ${sentColumn} = ?2
        WHERE booking_id = ?3 AND offset_min = ?4`)
      .bind(deliveryStatus, sentAt, meta.booking_id, meta.offset_min).run();
    if (result.ok) {
      const delivered = await env.DB.prepare(`SELECT COUNT(*) AS n FROM reminder_deliveries
          WHERE booking_id = ?1 AND offset_min = ?2 AND status = 'sent'`)
        .bind(meta.booking_id, meta.offset_min).first();
      if (Number(delivered && delivered.n) >= 2) {
        const sentNow = Date.now();
        await env.DB.prepare(`INSERT OR IGNORE INTO reminders_sent
            (booking_id, offset_min, sent_at, guest_status, host_status, guest_sent_at, host_sent_at)
          VALUES (?1, ?2, ?3, 'sent', 'sent', ?3, ?3)`)
          .bind(meta.booking_id, meta.offset_min, sentNow).run();
      }
    }
  }

  await env.DB.prepare(`INSERT INTO mail_events (id, ts, to_email, subject, attempts, status, error)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`)
    .bind(crypto.randomUUID(), Date.now(), row.to_email, row.subject, attempt, status, result.error || null).run();
  return {
    ok: Boolean(result.ok), delivered: Boolean(result.ok),
    queued: !result.ok && status === "pending", failed: !result.ok && status === "failed",
    id, error: result.error || null,
  };
}

export async function drainMailOutbox(env, limit = 50) {
  const now = Date.now();
  const staleBefore = now - CLAIM_STALE_MS;
  const maxRows = Math.max(1, Math.min(100, Number(limit) || 50));
  try {
    // A process may have stopped during its final provider attempt. Mark that
    // terminal rather than leaving a permanently claimed row behind.
    await env.DB.prepare(`UPDATE mail_outbox SET status = 'failed', last_error = 'retry limit reached after interrupted delivery',
        claimed_at = NULL, next_attempt_at = NULL
      WHERE status = 'sending' AND attempts >= ?1 AND COALESCE(claimed_at, 0) < ?2`)
      .bind(MAX_ATTEMPTS, staleBefore).run();
    const rows = (await env.DB.prepare(`SELECT id FROM mail_outbox
        WHERE attempts < ?1 AND (
          (status = 'pending' AND COALESCE(next_attempt_at, 0) <= ?2)
          OR (status = 'sending' AND COALESCE(claimed_at, 0) < ?3)
        ) ORDER BY ts LIMIT ?4`)
      .bind(MAX_ATTEMPTS, now, staleBefore, maxRows).all()).results || [];
    let sent = 0, queued = 0, failed = 0;
    for (const row of rows) {
      const result = await deliverMailOutboxItem(env, row.id);
      if (result.delivered) sent++;
      else if (result.queued) queued++;
      else failed++;
    }
    return { checked: rows.length, sent, queued, failed };
  } catch (error) {
    return { checked: 0, sent: 0, queued: 0, failed: 0, unavailable: true };
  }
}
