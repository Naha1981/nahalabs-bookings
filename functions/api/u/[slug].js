import { json, tzOk } from "../../_lib.js";

export async function onRequestGet({ params, env }) {
  let user;
  try {
    user = await env.DB.prepare(`SELECT u.id, u.slug, u.display_name, u.name, u.timezone, u.meeting_title, u.durations,
        h.meeting_location AS meeting_location, h.min_notice_min, h.max_days_ahead
      FROM users u LEFT JOIN host_settings h ON h.user_id = u.id WHERE u.slug = ?1`).bind(params.slug).first();
  } catch (error) {
    user = await env.DB.prepare(`SELECT u.id, u.slug, u.display_name, u.name, u.timezone, u.meeting_title, u.durations,
        h.meeting_location AS meeting_location
      FROM users u LEFT JOIN host_settings h ON h.user_id = u.id WHERE u.slug = ?1`).bind(params.slug).first();
  }
  if (!user) return json({ error: "Not found" }, 404);
  let durations = [30];
  try {
    const parsed = JSON.parse(user.durations || "[30]");
    if (Array.isArray(parsed)) durations = [...new Set(parsed.map(Number)
      .filter((minutes) => Number.isInteger(minutes) && minutes >= 5 && minutes <= 720))];
  } catch (e) {}
  if (!durations.length) durations = [30];
  return json({ host: {
    display_name: user.display_name || user.name || "Host", slug: user.slug,
    timezone: tzOk(user.timezone) ? user.timezone : "Africa/Johannesburg",
    meeting_title: user.meeting_title || "Meeting", meeting_location: user.meeting_location || "", durations,
    min_notice_min: Number.isInteger(Number(user.min_notice_min)) ? Math.max(0, Number(user.min_notice_min)) : 60,
    max_days_ahead: Number.isInteger(Number(user.max_days_ahead)) ? Math.min(730, Math.max(1, Number(user.max_days_ahead))) : 90,
  } });
}
