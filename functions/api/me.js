import { json, verifyClerk, currentUser, feedToken } from "../_lib.js";

function safeDurations(raw) {
  try {
    const parsed = JSON.parse(raw || "[30]");
    const values = Array.isArray(parsed) ? [...new Set(parsed.map(Number).filter((n) => Number.isInteger(n) && n >= 5 && n <= 720))] : [];
    return values.length ? values : [30];
  } catch (e) { return [30]; }
}

export async function onRequestGet({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);

  let hs = {};
  try {
    hs = await env.DB.prepare(`SELECT meeting_location, slot_min, min_notice_min, max_days_ahead
      FROM host_settings WHERE user_id = ?1`).bind(user.id).first() || {};
  } catch (e) {
    hs = await env.DB.prepare("SELECT meeting_location, slot_min FROM host_settings WHERE user_id = ?1")
      .bind(user.id).first() || {};
  }
  const availability = (await env.DB.prepare(`SELECT weekday, start_min, end_min FROM availability
    WHERE user_id = ?1 ORDER BY weekday, start_min`).bind(user.id).all()).results || [];
  const token = await feedToken(user.id, env);
  const google = await env.DB.prepare(`SELECT email, refresh_token, calendar_write, calendar_check
    FROM google_accounts WHERE user_id = ?1`).bind(user.id).first();
  return json({
    user: {
      email: user.email || "", name: user.name || "", display_name: user.display_name || user.name || "",
      slug: user.slug, timezone: user.timezone || "Africa/Johannesburg",
      meeting_title: user.meeting_title || "Meeting", meeting_location: hs.meeting_location || "",
      slot_min: Number(hs.slot_min) || 15, durations: safeDurations(user.durations),
      site_url: env.SITE_URL || "https://bookings.nahalabs.co.za",
      feed_path: `/u/${user.slug}/calendar.ics?t=${token}`,
      calendar: { configured: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CONNECT_ON === "1"),
        connected: Boolean(google && google.refresh_token), email: (google && google.email) || "",
        write: (google && google.calendar_write) || "", check: (google && google.calendar_check) || "" },
    },
    booking_settings: {
      min_notice_min: Number.isFinite(Number(hs.min_notice_min)) ? Number(hs.min_notice_min) : 60,
      max_days_ahead: Number.isFinite(Number(hs.max_days_ahead)) ? Number(hs.max_days_ahead) : 90,
    },
    availability,
  });
}
