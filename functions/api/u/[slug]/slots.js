import { json, hhmm, startTs, dateOk, tzOk, rateLimit, clientIp, keyedHash } from "../../../_lib.js";
import { busyIntervals, googleConfigured } from "../../../_google.js";

const DEFAULT_STEP = 15;
const WINDOW_MS = 10 * 60 * 1000;
const dayFmt = new Map();

// Every start the host's hours allow for a meeting of `dur` minutes, stepping by
// the host's own interval. `ranges` are host-local time windows.
export function slotStarts(ranges, dur, step) {
  dur = Number(dur); step = Number(step);
  if (!Number.isInteger(dur) || dur < 1 || !Number.isInteger(step) || step < 1 || !Array.isArray(ranges)) return [];
  const out = [];
  const seen = new Set();
  for (const range of ranges) {
    const start = Math.max(0, Number(range.start_min));
    const end = Math.min(1440, Number(range.end_min));
    for (let minute = start; minute + dur <= end; minute += step) {
      if (seen.has(minute)) continue;
      seen.add(minute);
      out.push(minute);
    }
  }
  return out.sort((a, b) => a - b);
}

function dayIn(ts, tz) {
  let formatter = dayFmt.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFmt.set(tz, formatter);
  }
  const parts = formatter.formatToParts(new Date(ts));
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function addDate(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dayStart(date, tz) {
  let ts = startTs(date, 0, tz);
  if (Number.isFinite(ts)) return ts;
  // A few zones move clocks at midnight; the first valid minute is the start
  // of that civil day. Entirely skipped dates remain unavailable.
  for (let minute = 1; minute <= 360; minute++) {
    ts = startTs(date, minute, tz);
    if (Number.isFinite(ts)) return ts;
  }
  return NaN;
}

function nextDayStart(date, tz) {
  for (let offset = 1; offset <= 4; offset++) {
    const next = addDate(date, offset);
    const ts = dayStart(next, tz);
    if (Number.isFinite(ts)) return ts;
  }
  return NaN;
}

function hostDatesForRange(start, end, hostTz) {
  const first = dayIn(start, hostTz);
  const last = dayIn(end - 1, hostTz);
  const dates = [];
  for (let d = first, i = 0; d <= last && i < 4; d = addDate(d, 1), i++) dates.push(d);
  return dates;
}

const limited = (retryAfter, unavailable = false) => new Response(JSON.stringify({
  error: unavailable ? "Availability is temporarily unavailable. Please try again shortly." : "Too many availability checks. Please wait a moment and try again.",
}), { status: unavailable ? 503 : 429, headers: { "content-type": "application/json", "retry-after": String(retryAfter || 60) } });

async function hostSettings(env, userId) {
  try {
    return await env.DB.prepare(`SELECT slot_min, min_notice_min, max_days_ahead FROM host_settings WHERE user_id = ?1`)
      .bind(userId).first() || {};
  } catch (e) {
    try { return await env.DB.prepare("SELECT slot_min FROM host_settings WHERE user_id = ?1").bind(userId).first() || {}; }
    catch (e2) { return {}; }
  }
}

async function calendarAvailability(env, userId, start, end) {
  if (!googleConfigured(env)) return { connected: false, busy: [] };
  const account = await env.DB.prepare(`SELECT refresh_token, calendar_check FROM google_accounts
    WHERE user_id = ?1 AND refresh_token IS NOT NULL`).bind(userId).first();
  if (!account) return { connected: false, busy: [] };
  if (!account.calendar_check) return { connected: true, busy: null };
  return { connected: true, busy: await busyIntervals(env, account.refresh_token, start, end) };
}

export async function onRequestGet({ params, request, env }) {
  const ipKey = await keyedHash(env, clientIp(request));
  const byIp = await rateLimit(env, `slots:ip:${ipKey}`, 90, WINDOW_MS);
  if (!byIp.ok) return limited(byIp.retryAfter, byIp.unavailable);
  const byHost = await rateLimit(env, `slots:host:${params.slug}`, 1200, WINDOW_MS);
  if (!byHost.ok) return limited(byHost.retryAfter, byHost.unavailable);

  const url = new URL(request.url);
  const date = url.searchParams.get("date") || "";
  const dur = Number(url.searchParams.get("duration") || 30) || 30;
  if (!dateOk(date)) return json({ error: "Pick a valid date." }, 400);

  const u = await env.DB.prepare("SELECT id, timezone, durations FROM users WHERE slug = ?1").bind(params.slug).first();
  if (!u) return json({ slots: [], today: date, timezone: "Africa/Johannesburg" });
  const hostTz = tzOk(u.timezone) ? u.timezone : "Africa/Johannesburg";
  const requestedTz = url.searchParams.get("timezone");
  const guestTz = requestedTz ? requestedTz : hostTz;
  if (!tzOk(guestTz)) return json({ error: "Pick a valid time zone." }, 400);

  let offered = [30];
  try {
    const parsed = JSON.parse(u.durations || "[30]");
    offered = (Array.isArray(parsed) ? parsed : [30]).map(Number);
  } catch (e) {}
  if (!offered.includes(dur)) return json({ slots: [], today: date, timezone: hostTz, guest_timezone: guestTz, error: "That meeting length is not offered." });

  const guestStart = dayStart(date, guestTz);
  const guestEnd = nextDayStart(date, guestTz);
  if (!Number.isFinite(guestStart) || !Number.isFinite(guestEnd) || guestEnd <= guestStart)
    return json({ error: "That date is not available in the selected time zone." }, 400);

  const hs = await hostSettings(env, u.id);
  const stepValue = Number(hs.slot_min);
  const step = Number.isFinite(stepValue) && stepValue >= 5 && stepValue <= 240 ? stepValue : DEFAULT_STEP;
  const minNotice = Number.isFinite(Number(hs.min_notice_min)) ? Math.max(0, Number(hs.min_notice_min)) : 60;
  const maxDays = Number.isFinite(Number(hs.max_days_ahead)) ? Math.min(730, Math.max(1, Number(hs.max_days_ahead))) : 90;
  const now = Date.now();
  const earliest = now + minNotice * 60000;
  const latest = now + maxDays * 86400000;
  const hostDates = hostDatesForRange(guestStart, guestEnd, hostTz);
  if (!hostDates.length) return json({ slots: [], today: date, timezone: hostTz, guest_timezone: guestTz, step, duration: dur });

  const allHours = (await env.DB.prepare(`SELECT weekday, start_min, end_min FROM availability
      WHERE user_id = ?1 ORDER BY weekday, start_min`).bind(u.id).all()).results || [];
  const candidates = [];
  for (const hostDate of hostDates) {
    const weekday = new Date(`${hostDate}T12:00:00Z`).getUTCDay();
    const hours = allHours.filter((range) => Number(range.weekday) === weekday);
    for (const minute of slotStarts(hours, dur, step)) {
      const ts = startTs(hostDate, minute, hostTz);
      if (!Number.isFinite(ts) || ts < guestStart || ts >= guestEnd || ts < earliest || ts > latest) continue;
      candidates.push({ time: hhmm(minute), start_min: minute, ts, date: hostDate });
    }
  }
  candidates.sort((a, b) => a.ts - b.ts);

  let taken = [];
  if (candidates.length) {
    const minStart = candidates[0].ts;
    const maxEnd = Math.max(...candidates.map((slot) => slot.ts + dur * 60000));
    taken = (await env.DB.prepare(`SELECT start_ts, duration FROM bookings
      WHERE user_id = ?1 AND status = 'confirmed' AND start_ts < ?2
        AND start_ts + duration * 60000 > ?3`)
      .bind(u.id, maxEnd, minStart).all()).results || [];
  }
  let free = candidates.filter((slot) => !taken.some((booking) =>
    slot.ts < booking.start_ts + booking.duration * 60000 && booking.start_ts < slot.ts + dur * 60000));

  // Availability discovery is cached briefly; booking/reschedule handlers
  // always query Google again and refuse the write if that query fails.
  if (free.length) {
    const from = free[0].ts;
    const to = Math.max(...free.map((slot) => slot.ts + dur * 60000));
    const calendar = await calendarAvailability(env, u.id, from, to);
    if (calendar.connected && !calendar.busy) return limited(30, true);
    if (calendar.busy && calendar.busy.length) free = free.filter((slot) =>
      !calendar.busy.some((block) => slot.ts < block.end && block.start < slot.ts + dur * 60000));
  }

  return json({ slots: free, today: date, timezone: hostTz, guest_timezone: guestTz, step, duration: dur,
    min_notice_min: minNotice, max_days_ahead: maxDays });
}
