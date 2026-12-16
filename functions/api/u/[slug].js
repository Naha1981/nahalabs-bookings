import { json } from "../../_lib.js";
export async function onRequestGet({ params, env }) {
  const u = await env.DB.prepare(`SELECT u.slug, u.display_name, u.name, u.timezone, u.meeting_title, u.durations,
      h.meeting_location AS meeting_location
      FROM users u LEFT JOIN host_settings h ON h.user_id = u.id WHERE u.slug = ?1`).bind(params.slug).first();
  if (!u) return json({ error: "Not found" }, 404);
  let durations = [15, 30];
  try {
    const parsed = JSON.parse(u.durations || "[15,30]");
    if (Array.isArray(parsed) && parsed.length) durations = parsed.map(Number).filter((n) => Number.isInteger(n) && n >= 5 && n <= 720);
  } catch {}
  if (!durations.length) durations = [15, 30];
  return json({ host: {
    display_name: u.display_name || u.name || "Host", slug: u.slug,
    timezone: u.timezone || "Africa/Johannesburg", meeting_title: u.meeting_title || "Meeting",
    meeting_location: u.meeting_location || "", durations,
  }});
}
