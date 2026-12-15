// Durable email outbox. Booking records are never rolled back just because
// the mail provider is temporarily unavailable. The cron worker retries jobs.
import { sendMail } from "./_lib.js";

export async function queueAndSendMail(env, message, reminderDelivery = null) {
  const id = crypto.randomUUID();
  const payload = JSON.stringify({
    to: message.to,
    subject: message.subject,
    text: message.text,
    from: message.from || env.FROM_EMAIL,
    icsName: message.icsName || null,
    ics: message.ics || null,
    reminder_delivery: reminderDelivery,
  });
  const statements = [
    env.DB.prepare(`INSERT INTO mail_outbox (id, ts, to_email, subject, payload, attempts, status)
      VALUES (?1, ?2, ?3, ?4, ?5, 0, 'pending')`)
      .bind(id, Date.now(), message.to, message.subject, payload),
  ];
  if (reminderDelivery) statements.push(
    env.DB.prepare(`UPDATE reminder_deliveries SET outbox_id = ?1 WHERE booking_id = ?2 AND offset_min = ?3 AND recipient = ?4`)
      .bind(id, reminderDelivery.booking_id, reminderDelivery.offset_min, reminderDelivery.recipient)
  );
  await env.DB.batch(statements);
  return deliverMailOutboxItem(env, id);
}

export async function deliverMailOutboxItem(env, id) {
  const row = await env.DB.prepare("SELECT * FROM mail_outbox WHERE id = ?1").bind(id).first();
  if (!row) return { ok: false, error: "mail job not found", id };
  if (row.status === "sent") return { ok: true, delivered: true, id };
  const now = Date.now();
  const claim = await env.DB.prepare(`UPDATE mail_outbox
      SET status = 'sending', attempts = attempts + 1, ts = ?2, last_error = 'sending'
      WHERE id = ?1 AND attempts < 5
        AND (status = 'pending' OR (status = 'sending' AND ts < ?3))`)
    .bind(id, now, now - 10 * 60 * 1000).run();
  if (!claim.meta || Number(claim.meta.changes) !== 1) {
    const fresh = await env.DB.prepare("SELECT status FROM mail_outbox WHERE id = ?1").bind(id).first();
    const status = fresh && fresh.status;
    return {
      ok: status === "sent",
      delivered: status === "sent",
      queued: status === "pending" || status === "sending",
      failed: status === "failed" || !status,
      id,
    };
  }

  let message;
  try { message = JSON.parse(row.payload || "{}"); }
  catch { message = null; }
  const attempt = Number(row.attempts || 0) + 1;
  const result = message
    ? await sendMail(env, message)
    : { ok: false, error: "invalid queued email payload" };
  const status = result.ok ? "sent" : (attempt >= 5 ? "failed" : "pending");
  await env.DB.prepare("UPDATE mail_outbox SET status = ?1, last_error = ?2, sent_at = ?3 WHERE id = ?4")
    .bind(status, result.error || null, result.ok ? now : null, id).run();
  if (message && message.reminder_delivery) {
    const meta = message.reminder_delivery;
    await env.DB.prepare(`UPDATE reminder_deliveries SET status = ?1, sent_at = ?2
        WHERE booking_id = ?3 AND offset_min = ?4 AND recipient = ?5 AND outbox_id = ?6`)
      .bind(result.ok ? "sent" : (status === "failed" ? "failed" : "pending"),
        result.ok ? now : null, meta.booking_id, meta.offset_min, meta.recipient, id).run();
    if (result.ok) {
      const delivered = await env.DB.prepare(`SELECT COUNT(*) AS n FROM reminder_deliveries
          WHERE booking_id = ?1 AND offset_min = ?2 AND status = 'sent'`)
        .bind(meta.booking_id, meta.offset_min).first();
      if (Number(delivered && delivered.n) >= 2) {
        await env.DB.prepare("INSERT OR IGNORE INTO reminders_sent (booking_id, offset_min, sent_at) VALUES (?1, ?2, ?3)")
          .bind(meta.booking_id, meta.offset_min, now).run();
      }
    }
  }
  await env.DB.prepare("INSERT INTO mail_events (id, ts, to_email, subject, attempts, status, error) VALUES (?1,?2,?3,?4,?5,?6,?7)")
    .bind(crypto.randomUUID(), now, row.to_email, row.subject, attempt, status, result.error || null).run();
  return { ok: result.ok, delivered: result.ok, queued: !result.ok && status === "pending", id, error: result.error || null };
}

export async function drainMailOutbox(env, limit = 50) {
  const now = Date.now();
  const ids = (await env.DB.prepare(`SELECT id FROM mail_outbox
      WHERE attempts < 5 AND (status = 'pending' OR (status = 'sending' AND ts < ?1))
      ORDER BY ts LIMIT ?2`).bind(now - 10 * 60 * 1000, Math.max(1, Math.min(100, limit))).all()).results || [];
  let sent = 0, queued = 0, failed = 0;
  for (const row of ids) {
    const r = await deliverMailOutboxItem(env, row.id);
    if (r.delivered) sent++;
    else if (r.queued) queued++;
    else failed++;
  }
  return { checked: ids.length, sent, queued, failed };
}
