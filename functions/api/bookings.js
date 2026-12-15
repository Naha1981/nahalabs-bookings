import { json, verifyClerk, currentUser, hhmm } from "../_lib.js";

export async function onRequestGet({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);

  const res = (await env.DB.prepare(
    `SELECT id, date, start_min, duration, start_ts, guest_name, guest_email, notes, status, created_at, reminders
       FROM bookings WHERE user_id = ?1 ORDER BY start_ts DESC LIMIT 200`).bind(user.id).all()).results || [];

  return json({
    bookings: res.map(b => ({
      id: b.id, date: b.date, start_min: b.start_min, start_ts: b.start_ts, time: hhmm(b.start_min), duration: b.duration,
      guest_name: b.guest_name || "", guest_email: b.guest_email || "", notes: b.notes || "",
      status: b.status || "confirmed", created_at: b.created_at || "",
    })),
  });
}
