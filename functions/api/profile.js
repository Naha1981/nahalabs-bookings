import { json, verifyClerk, currentUser, tzOk } from "../_lib.js";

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
  const title = String(b.meeting_title || "").trim().slice(0, 100) || "Meeting";
  const location = String(b.meeting_location || "").trim().slice(0, 300);
  let slug = cleanSlug(b.slug || user.slug);
  if (!slug) return json({ error: "Pick a link name using letters and numbers." }, 400);
  if (slug !== user.slug) {
    const taken = await env.DB.prepare("SELECT id FROM users WHERE slug = ?1 AND id <> ?2").bind(slug, user.id).first();
    if (taken) return json({ error: "That link name is already taken." }, 409);
  }

  // The time zone decides what every stored booking means, so a value the
  // runtime cannot read is refused instead of being saved and used as UTC.
  const tz = String(b.timezone || "").trim() || user.timezone || "Africa/Johannesburg";
  if (!tzOk(tz)) return json({ error: "Pick a time zone from the list." }, 400);

  const dur = Number(b.duration_min);
  let durations = user.durations || "[15,30]";
  if (b.duration_min !== undefined && b.duration_min !== null && b.duration_min !== "") {
    if (!Number.isFinite(dur) || dur < 5 || dur > 720) return json({ error: "Meeting length must be between 5 and 720 minutes." }, 400);
    durations = JSON.stringify([Math.round(dur)]);
  }

  // How often a slot may start, independent of how long the meeting runs: a
  // 45-minute meeting can start every 15 minutes, every 45, or every hour.
  const rawStep = b.slot_min === undefined || b.slot_min === null || b.slot_min === "" ? null : Number(b.slot_min);
  if (rawStep !== null && (!Number.isFinite(rawStep) || rawStep < 5 || rawStep > 240)) {
    return json({ error: "Slots must start every 5 to 240 minutes." }, 400);
  }

  await env.DB.prepare("UPDATE users SET display_name = ?1, meeting_title = ?2, timezone = ?3, slug = ?4, durations = ?5 WHERE id = ?6")
    .bind(display, title, tz, slug, durations, user.id).run();

  await saveHostSettings(env, user.id, location, rawStep === null ? undefined : Math.round(rawStep));

  return json({ ok: true, slug, timezone: tz, durations: JSON.parse(durations), slot_min: rawStep === null ? undefined : Math.round(rawStep) });
}

// host_settings carries meeting_location and (after the 14 Dec migration)
// slot_min. Until that column exists the save still works, without the step.
async function saveHostSettings(env, userId, location, slotMin) {
  const exists = await env.DB.prepare("SELECT user_id FROM host_settings WHERE user_id = ?1").bind(userId).first();
  if (slotMin === undefined) {
    if (exists) await env.DB.prepare("UPDATE host_settings SET meeting_location = ?1 WHERE user_id = ?2").bind(location, userId).run();
    else await env.DB.prepare("INSERT INTO host_settings (user_id, meeting_location) VALUES (?1, ?2)").bind(userId, location).run();
    return;
  }
  try {
    if (exists) await env.DB.prepare("UPDATE host_settings SET meeting_location = ?1, slot_min = ?2 WHERE user_id = ?3").bind(location, slotMin, userId).run();
    else await env.DB.prepare("INSERT INTO host_settings (user_id, meeting_location, slot_min) VALUES (?1, ?2, ?3)").bind(userId, location, slotMin).run();
  } catch (e) {
    if (exists) await env.DB.prepare("UPDATE host_settings SET meeting_location = ?1 WHERE user_id = ?2").bind(location, userId).run();
    else await env.DB.prepare("INSERT INTO host_settings (user_id, meeting_location) VALUES (?1, ?2)").bind(userId, location).run();
  }
}
