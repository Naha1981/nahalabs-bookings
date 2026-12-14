import { json, hhmm, startTs } from "../../../_lib.js";
import { busyIntervals } from "../../../_google.js";
const STEP = 15;
export async function onRequestGet({ params, request, env }) {
  const url = new URL(request.url);
  const date = url.searchParams.get("date") || "";
  const dur = Number(url.searchParams.get("duration") || 30) || 30;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "date required" }, 400);
  const u = await env.DB.prepare("SELECT id, timezone FROM users WHERE slug = ?1").bind(params.slug).first();
  if (!u) return json({ slots: [], today: date, timezone: "Africa/Johannesburg" });
  const tz = u.timezone || "Africa/Johannesburg";
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const avail = (await env.DB.prepare("SELECT start_min, end_min FROM availability WHERE user_id = ?1 AND weekday = ?2")
    .bind(u.id, weekday).all()).results || [];
  const taken = (await env.DB.prepare("SELECT start_min, duration FROM bookings WHERE user_id = ?1 AND date = ?2 AND status = 'confirmed'")
    .bind(u.id, date).all()).results || [];
  const nowMs = Date.now();
  const out = [];
  for (const a of avail) {
    for (let m = a.start_min; m + dur <= a.end_min; m += STEP) {
      const ts = startTs(date, m, tz);
      if (ts < nowMs) continue;
      if (taken.some((b) => m < b.start_min + b.duration && b.start_min < m + dur)) continue;
      out.push({ time: hhmm(m), start_min: m, ts });
    }
  }
  // Optional: drop slots that clash with the host's own Google Calendar.
  // If Google is not connected, not configured or not answering, the slots stay
  // exactly as they are.
  let busy = null;
  try {
    const ga = await env.DB.prepare("SELECT refresh_token FROM google_accounts WHERE user_id = ?1 AND calendar_check IS NOT NULL").bind(u.id).first();
    if (ga && ga.refresh_token) {
      const dayStart = startTs(date, 0, tz), dayEnd = startTs(date, 24 * 60, tz);
      busy = await busyIntervals(env, ga.refresh_token, dayStart, dayEnd);
    }
  } catch (e) { busy = null; }
  const free = busy && busy.length
    ? out.filter((s) => !busy.some((b) => s.ts < b.end && b.start < s.ts + dur * 60000))
    : out;
  return json({ slots: free, today: date, timezone: tz });
}
