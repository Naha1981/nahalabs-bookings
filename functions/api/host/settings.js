import { json, verifyClerk, currentUser } from "../../_lib.js";

const DEFAULTS = { durations: [30], slot_min: 15, min_notice_min: 60, max_days_ahead: 90 };
const parseDurations = (raw) => {
  try {
    const value = JSON.parse(raw || "[30]");
    if (!Array.isArray(value)) return [30];
    const parsed = [...new Set(value.map(Number).filter((n) => Number.isInteger(n) && n >= 5 && n <= 720))].slice(0, 8);
    return parsed.length ? parsed : [30];
  } catch (e) { return [30]; }
};

export async function onRequestGet({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);
  const hs = await env.DB.prepare(`SELECT meeting_location, slot_min, min_notice_min, max_days_ahead
    FROM host_settings WHERE user_id = ?1`).bind(user.id).first() || {};
  return json({
    meeting_title: user.meeting_title || "Meeting", timezone: user.timezone || "Africa/Johannesburg",
    durations: parseDurations(user.durations), meeting_location: hs.meeting_location || "",
    slot_min: Number(hs.slot_min) || DEFAULTS.slot_min,
    min_notice_min: Number.isFinite(Number(hs.min_notice_min)) ? Number(hs.min_notice_min) : DEFAULTS.min_notice_min,
    max_days_ahead: Number.isFinite(Number(hs.max_days_ahead)) ? Number(hs.max_days_ahead) : DEFAULTS.max_days_ahead,
  });
}

export async function onRequestPost({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Bad request" }, 400);
  const current = await env.DB.prepare(`SELECT meeting_location, slot_min, min_notice_min, max_days_ahead
    FROM host_settings WHERE user_id = ?1`).bind(user.id).first() || {};

  const meetingTitle = body.meeting_title === undefined ? user.meeting_title || "Meeting"
    : String(body.meeting_title || "Meeting").trim().slice(0, 100) || "Meeting";
  const location = body.meeting_location === undefined ? current.meeting_location || ""
    : String(body.meeting_location || "").trim().slice(0, 2000);
  let durations = parseDurations(user.durations);
  if (body.durations !== undefined) {
    if (!Array.isArray(body.durations) || body.durations.length > 8) return json({ error: "Choose between 1 and 8 meeting lengths." }, 400);
    durations = [...new Set(body.durations.map(Number))];
    if (!durations.length || durations.some((n) => !Number.isInteger(n) || n < 5 || n > 720))
      return json({ error: "Meeting lengths must be whole minutes between 5 and 720." }, 400);
  }

  const slotMin = body.slot_min === undefined ? Number(current.slot_min) || DEFAULTS.slot_min : Number(body.slot_min);
  const savedNotice = Number(current.min_notice_min);
  const minNotice = body.min_notice_min === undefined
    ? (Number.isFinite(savedNotice) ? savedNotice : DEFAULTS.min_notice_min) : Number(body.min_notice_min);
  const maxDays = body.max_days_ahead === undefined ? Number(current.max_days_ahead) || DEFAULTS.max_days_ahead : Number(body.max_days_ahead);
  if (!Number.isInteger(slotMin) || slotMin < 5 || slotMin > 240)
    return json({ error: "Slots must start every 5 to 240 minutes." }, 400);
  if (!Number.isInteger(minNotice) || minNotice < 0 || minNotice > 30 * 24 * 60)
    return json({ error: "Minimum notice must be between 0 minutes and 30 days." }, 400);
  if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > 730)
    return json({ error: "The booking horizon must be between 1 and 730 days." }, 400);

  await env.DB.prepare("UPDATE users SET meeting_title = ?1, durations = ?2 WHERE id = ?3")
    .bind(meetingTitle, JSON.stringify(durations), user.id).run();
  await env.DB.prepare(`INSERT INTO host_settings
      (user_id, meeting_location, updated_at, slot_min, min_notice_min, max_days_ahead)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(user_id) DO UPDATE SET meeting_location=excluded.meeting_location,
      updated_at=excluded.updated_at, slot_min=excluded.slot_min,
      min_notice_min=excluded.min_notice_min, max_days_ahead=excluded.max_days_ahead`)
    .bind(user.id, location, new Date().toISOString(), slotMin, minNotice, maxDays).run();
  return json({ ok: true, meeting_title: meetingTitle, durations, meeting_location: location,
    slot_min: slotMin, min_notice_min: minNotice, max_days_ahead: maxDays });
}
