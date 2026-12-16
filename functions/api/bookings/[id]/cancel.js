import { json, verifyClerk, currentUser, sendMail, whenIn, buildIcs } from "../../../_lib.js";
import { deleteEvent, writerToken } from "../../../_google.js";

// POST /api/bookings/<id>/cancel - the host cancels a booking from the dashboard.
export async function onRequestPost({ params, request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);

  const site = String(env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "");
  const b = await env.DB.prepare(`SELECT b.*, u.display_name, u.name, u.meeting_title, u.timezone, u.email AS host_email,
      COALESCE(h.meeting_location,'') AS meeting_location
      FROM bookings b JOIN users u ON u.id = b.user_id LEFT JOIN host_settings h ON h.user_id = u.id
      WHERE b.id = ?1 AND b.user_id = ?2`).bind(params.id, user.id).first();
  if (!b) return json({ error: "Not found" }, 404);

  const cancelled = await env.DB.prepare(`UPDATE bookings SET status = 'cancelled',
      ics_sequence = COALESCE(ics_sequence,0) + 1
    WHERE id = ?1 AND user_id = ?2 AND status <> 'cancelled' AND COALESCE(ics_sequence,0) = ?3
    RETURNING ics_sequence`).bind(b.id, user.id, Number(b.ics_sequence || 0)).first();
  let guestMail = { ok: true, notSent: true };
  if (cancelled) {
    if (b.guest_email) {
      const tz = b.timezone || "Africa/Johannesburg";
      const start = Number(b.start_ts || Date.now());
      const when = whenIn(start, tz);
      const hostName = b.display_name || b.name || "the host";
      const ics = buildIcs({
        uid: `${b.id}@bookings.nahalabs.co.za`, start, end: start + (b.duration || 30) * 60000,
        summary: `${b.meeting_title || "Meeting"} with ${hostName}`, description: b.notes || "",
        location: b.meeting_location || "", organizer: b.host_email || env.FROM_EMAIL, attendee: b.guest_email,
        sequence: Number(cancelled.ics_sequence), method: "CANCEL", cancelled: true,
      });
      guestMail = await sendMail(env, {
        to: b.guest_email, replyTo: b.host_email || undefined,
        subject: `Cancelled: ${b.meeting_title || "Meeting"} with ${hostName}`,
        text: `Hi ${b.guest_name || "there"},\n\nYour booking for ${when} has been cancelled by ${hostName}.\n`
          + `The invitation has been withdrawn from your calendar.\n\nYou can pick a new time here: ${site}/u/${user.slug}\n`,
        icsName: "cancel.ics", ics,
      });
    }
    const token = await writerToken(env, b.user_id);
    if (token && b.google_event_id) await deleteEvent(env, token, b.google_event_id);
  }

  if (!cancelled) {
    const current = await env.DB.prepare("SELECT status FROM bookings WHERE id = ?1 AND user_id = ?2")
      .bind(b.id, user.id).first();
    if (!current) return json({ error: "Not found" }, 404);
    if (current.status !== "cancelled") return json({ error: "This booking changed. Refresh and try again." }, 409);
  }

  const mailState = !cancelled ? "not_sent" : guestMail.notSent ? "not_applicable"
    : guestMail.ok ? "accepted" : guestMail.queued ? "queued" : "failed";
  return json({ ok: true, status: "cancelled", mail: { guest: mailState } });
}
