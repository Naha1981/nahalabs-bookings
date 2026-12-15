import { json, verifyClerk, currentUser, feedToken } from "../_lib.js";

export async function onRequestGet({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);
  let hs = null;
  try {
    hs = await env.DB.prepare("SELECT meeting_location, slot_min FROM host_settings WHERE user_id = ?1").bind(user.id).first();
  } catch (e) {
    hs = await env.DB.prepare("SELECT meeting_location FROM host_settings WHERE user_id = ?1").bind(user.id).first();
  }
  const availability = (await env.DB.prepare(
    "SELECT weekday, start_min, end_min FROM availability WHERE user_id = ?1 ORDER BY weekday, start_min").bind(user.id).all()).results || [];
  let durations = [15, 30];
  try {
    const parsed = JSON.parse(user.durations || "[15,30]");
    if (Array.isArray(parsed) && parsed.length) durations = parsed.map(Number).filter((n) => Number.isInteger(n) && n >= 5 && n <= 720);
  } catch {}
  if (!durations.length) durations = [15, 30];
  const token = await feedToken(user.id, env);
  const ga = await env.DB.prepare("SELECT email, refresh_token, calendar_write, calendar_check FROM google_accounts WHERE user_id = ?1").bind(user.id).first();
  return json({
    user: {
      email: user.email || "", name: user.name || "", display_name: user.display_name || user.name || "",
      slug: user.slug, timezone: user.timezone || "Africa/Johannesburg",
      meeting_title: user.meeting_title || "Meeting",
      meeting_location: (hs && hs.meeting_location) || "",
      slot_min: (hs && Number(hs.slot_min)) || 15,
      durations,
      site_url: env.SITE_URL || "https://bookings.nahalabs.co.za",
      feed_path: `/u/${user.slug}/calendar.ics?t=${token}`,
      calendar: { configured: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CONNECT_ON === "1"), connected: Boolean(ga && ga.refresh_token), email: (ga && ga.email) || "", write: (ga && ga.calendar_write) || "", check: (ga && ga.calendar_check) || "" },
    },
    availability,
  });
}
