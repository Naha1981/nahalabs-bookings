import { json, verifyClerk, currentUser, whenIn, buildIcs } from "../../../_lib.js";
import { queueAndSendMail } from "../../../_mail.js";
import { deleteEvent, writerToken } from "../../../_google.js";

// POST /api/bookings/<id>/cancel - the host cancels a booking from the dashboard.
export async function onRequestPost({ params, request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);

  const b = await env.DB.prepare(`SELECT b.*, u.display_name, u.name, u.meeting_title, u.timezone, u.email AS host_email
      FROM bookings b JOIN users u ON u.id = b.user_id
      WHERE b.id = ?1 AND b.user_id = ?2`).bind(params.id, user.id).first();
  if (!b) return json({ error: "Not found" }, 404);

  if (b.status !== "cancelled") {
    const nextSequence = Number(b.ics_sequence || 0) + 1;
    await env.DB.prepare("UPDATE bookings SET status = 'cancelled', ics_sequence = ?1 WHERE id = ?2").bind(nextSequence, b.id).run();
    await env.DB.prepare("UPDATE mail_outbox SET status = 'failed', last_error = 'booking cancelled' WHERE id IN (SELECT outbox_id FROM reminder_deliveries WHERE booking_id = ?1) AND status IN ('pending','sending')").bind(b.id).run();
    await env.DB.prepare("DELETE FROM reminder_deliveries WHERE booking_id = ?1").bind(b.id).run();
    await env.DB.prepare("DELETE FROM reminders_sent WHERE booking_id = ?1").bind(b.id).run();
    const tz = b.timezone || "Africa/Johannesburg";
    const start = b.start_ts || Date.now();
    const when = whenIn(start, tz);
    const hostName = b.display_name || b.name || "the host";
    const ics = buildIcs({
      uid: `${b.id}@bookings.nahalabs.co.za`, start, end: start + (b.duration || 30) * 60000,
      summary: `${b.meeting_title || "Meeting"} with ${hostName}`, description: b.notes || "",
      location: "", organizer: b.host_email || env.FROM_EMAIL, attendee: b.guest_email || "",
      sequence: nextSequence, method: "CANCEL", cancelled: true,
    });
    if (b.guest_email) await queueAndSendMail(env, {
      to: b.guest_email,
      subject: `Cancelled: ${b.meeting_title || "Meeting"} with ${hostName}`,
      text: `Hi ${b.guest_name || "there"},\n\nYour booking for ${when} has been cancelled by ${hostName}.\n`
        + `The invitation has been withdrawn from your calendar.\n\nYou can pick a new time here: ${(env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "")}/u/${user.slug}\n`,
      icsName: "cancel.ics", ics,
    });

    // The booking's event must not stay on the host's own calendar.
    const token = await writerToken(env, b.user_id);
    if (token && b.google_event_id) await deleteEvent(env, token, b.google_event_id);
  }

  return json({ ok: true, status: "cancelled" });
}
