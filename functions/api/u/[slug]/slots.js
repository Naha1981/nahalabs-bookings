import {
  json, hhmm, startTs, validDateString, withinBookingWindow,
} from "../../../_lib.js";
import { busyIntervals, googleConfigured } from "../../../_google.js";

const DEFAULT_STEP = 15;

// Every start the host's hours allow for a meeting of dur minutes, stepping by
// the host's configured slot interval.
export function slotStarts(ranges, dur, step) {
  const out = [];
  const seen = new Set();
  for (const a of ranges) {
    const start = Math.max(0, Number(a.start_min));
    const end = Math.min(1440, Number(a.end_min));
    for (let m = start; m + dur <= end; m += step) {
      if (seen.has(m)) continue;
      seen.add(m);
      out.push(m);
    }
  }
  return out.sort((x, y) => x - y);
}

export async function onRequestGet({ params, request, env }) {
  const url = new URL(request.url);
  const date = url.searchParams.get("date") || "";
  const dur = Number(url.searchParams.get("duration") || 30);
  if (!validDateString(date)) return json({ error: "A valid date is required." }, 400);
  if (!Number.isInteger(dur) || dur < 5 || dur > 720) return json({ error: "Invalid meeting length." }, 400);

  const u = await env.DB.prepare("SELECT id, timezone, durations FROM users WHERE slug = ?1").bind(params.slug).first();
  if (!u) return json({ slots: [], today: date, timezone: "Africa/Johannesburg" });
  const tz = u.timezone || "Africa/Johannesburg";

  let offered = [30];
  try {
    const value = JSON.parse(u.durations || "[30]");
    offered = (Array.isArray(value) ? value : [30]).map(Number);
  } catch {}
  if (!offered.includes(dur)) return json({ slots: [], today: date, timezone: tz, error: "That meeting length is not offered." });

  let step = DEFAULT_STEP;
  try {
    const hs = await env.DB.prepare("SELECT slot_min FROM host_settings WHERE user_id = ?1").bind(u.id).first();
    const n = Number(hs && hs.slot_min);
    if (Number.isFinite(n) && Number.isInteger(n) && n >= 5 && n <= 240) step = n;
  } catch {}

  const weekday = new Date(`${date}T12:00:00.000Z`).getUTCDay();
  const avail = (await env.DB.prepare("SELECT start_min, end_min FROM availability WHERE user_id = ?1 AND weekday = ?2 ORDER BY start_min")
    .bind(u.id, weekday).all()).results || [];
  const taken = (await env.DB.prepare("SELECT start_min, duration FROM bookings WHERE user_id = ?1 AND date = ?2 AND status = 'confirmed'")
    .bind(u.id, date).all()).results || [];

  const now = Date.now();
  const out = [];
  for (const m of slotStarts(avail, dur, step)) {
    const ts = startTs(date, m, tz);
    if (!withinBookingWindow(ts, now)) continue;
    if (taken.some((b) => m < b.start_min + b.duration && b.start_min < m + dur)) continue;
    out.push({ time: hhmm(m), start_min: m, ts });
  }

  // If calendar conflict checking is enabled and the connected provider cannot
  // be checked, fail closed rather than advertise possibly occupied slots.
  if (googleConfigured(env)) {
    const ga = await env.DB.prepare("SELECT refresh_token FROM google_accounts WHERE user_id = ?1 AND calendar_check IS NOT NULL")
      .bind(u.id).first();
    if (ga && ga.refresh_token) {
      const dayStart = startTs(date, 0, tz), dayEnd = startTs(date, 1440, tz);
      const busy = await busyIntervals(env, ga.refresh_token, dayStart, dayEnd);
      if (busy === null) return json({ error: "We could not verify the host's calendar availability. Please try again shortly." }, 503);
      return json({
        slots: out.filter((s) => !busy.some((b) => s.ts < b.end && b.start < s.ts + dur * 60000)),
        today: date, timezone: tz, step, duration: dur,
      });
    }
  }
  return json({ slots: out, today: date, timezone: tz, step, duration: dur });
}
