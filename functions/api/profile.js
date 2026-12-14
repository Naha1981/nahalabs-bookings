import { json, verifyClerk, currentUser } from "../_lib.js";

function cleanSlug(s) {
  return String(s || "").toLowerCase().trim().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}

export async function onRequestPost({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);

  let b = {};
  try { b = await request.json(); } catch { return json({ error: "Bad request" }, 400); }

  const display = String(b.display_name || "").trim().slice(0, 80);
  const title = String(b.meeting_title || "").trim().slice(0, 80) || "Meeting";
  const tz = String(b.timezone || "").trim() || "Africa/Johannesburg";
  const location = String(b.meeting_location || "").trim().slice(0, 300);
  let slug = cleanSlug(b.slug || user.slug);
  if (!slug) return json({ error: "Pick a link name using letters and numbers." }, 400);
  if (slug !== user.slug) {
    const taken = await env.DB.prepare("SELECT id FROM users WHERE slug = ?1 AND id <> ?2").bind(slug, user.id).first();
    if (taken) return json({ error: "That link name is already taken." }, 409);
  }
  const dur = Number(b.duration_min);
  let durations = user.durations || "[15,30]";
  if (Number.isFinite(dur) && dur >= 5 && dur <= 480) durations = JSON.stringify([Math.round(dur)]);

  await env.DB.prepare("UPDATE users SET display_name = ?1, meeting_title = ?2, timezone = ?3, slug = ?4, durations = ?5 WHERE id = ?6")
    .bind(display, title, tz, slug, durations, user.id).run();

  const hs = await env.DB.prepare("SELECT user_id FROM host_settings WHERE user_id = ?1").bind(user.id).first();
  if (hs) await env.DB.prepare("UPDATE host_settings SET meeting_location = ?1 WHERE user_id = ?2").bind(location, user.id).run();
  else await env.DB.prepare("INSERT INTO host_settings (user_id, meeting_location) VALUES (?1, ?2)").bind(user.id, location).run();

  return json({ ok: true, slug });
}
