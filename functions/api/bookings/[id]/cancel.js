import { json, verifyClerk, currentUser, sendMail } from "../../../_lib.js";

// POST /api/bookings/<id>/cancel - the host cancels a booking from the dashboard.
export async function onRequestPost({ params, request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);

  const b = await env.DB.prepare(`SELECT b.*, u.display_name, u.name, u.meeting_title, u.timezone
      FROM bookings b JOIN users u ON u.id = b.user_id
      WHERE b.id = ?1 AND b.user_id = ?2`).bind(params.id, user.id).first();
  if (!b) return json({ error: "Not found" }, 404);

  if (b.status !== "cancelled") {
    await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?1").bind(b.id).run();
    const tz = b.timezone || "Africa/Johannesburg";
    const start = b.start_ts || Date.now();
    const when = `${new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: tz }).format(new Date(start))} at ${new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(new Date(start))} (${String(tz).replace(/_/g, " ")})`;
    if (b.guest_email) await sendMail(env, {
      to: b.guest_email,
      subject: `Cancelled: ${b.meeting_title || "Meeting"} with ${b.display_name || b.name || "your host"}`,
      text: `Hi ${b.guest_name || "there"},\n\nYour booking for ${when} has been cancelled by ${b.display_name || b.name || "the host"}.\nYou can pick a new time here: ${(env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "")}/u/${user.slug}\n`,
    });
  }

  return json({ ok: true, status: "cancelled" });
}
