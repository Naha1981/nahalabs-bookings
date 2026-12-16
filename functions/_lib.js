export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const slugify = (s) =>
  String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "host";

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// Verify a Clerk session JWT against the instance's JWKS. Returns claims or null.
export async function verifyClerk(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  let header, claims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(h)));
    claims = JSON.parse(new TextDecoder().decode(b64url(p)));
  } catch (e) {
    return null;
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (header.alg !== "RS256" || !Number.isFinite(claims.exp) || claims.exp <= nowSeconds) return null;
  if (claims.nbf && claims.nbf > nowSeconds) return null;
  if (!claims.iss || !claims.sub) return null;
  // The issuer must be our own Clerk instance. Without this check a token could
  // name any issuer it likes and supply its own signing keys.
  const issuer = env.CLERK_ISSUER || "https://clerk.nahalabs.co.za";
  if (claims.iss !== issuer) return null;
  try {
    const jwks = await fetch(`${claims.iss}/.well-known/jwks.json`).then((r) => r.json());
    const jwk = (jwks.keys || []).find((k) => k.kid === header.kid) || (jwks.keys || [])[0];
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
    return ok ? claims : null;
  } catch (e) {
    return null;
  }
}

export async function currentUser(db, claims) {
  if (!claims) return null;
  return await db.prepare("SELECT * FROM users WHERE clerk_user_id = ?1 OR id = ?1").bind(claims.sub).first();
}

// ---- time helpers (host-local wall clock <-> epoch) ----

const offsetFmts = new Map();
const wallFmts = new Map();

function offsetFormatter(tz) {
  let f = offsetFmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" });
    offsetFmts.set(tz, f);
  }
  return f;
}

function wallFormatter(tz) {
  let f = wallFmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
    wallFmts.set(tz, f);
  }
  return f;
}

// The offset of a zone at one instant, in minutes east of UTC. Read from Intl,
// never assumed: a zone's offset depends on the instant, not just the date.
export function offsetAt(tz, utcMs) {
  const parts = offsetFormatter(tz).formatToParts(new Date(utcMs));
  const raw = (parts.find((p) => p.type === "timeZoneName") || {}).value || "GMT";
  const m = raw.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!m) return 0; // "GMT" on its own is UTC
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3] || 0));
}

// Kept for callers that only have a date; the offset is read at 12:00 UTC.
export function tzOffsetMinutes(tz, dateStr) {
  return offsetAt(tz, Date.parse(`${dateStr}T12:00:00Z`));
}

// The wall-clock reading of an instant, expressed as if it were UTC, so it can
// be compared with the wall clock that was asked for.
function wallAsUtc(ts, tz) {
  const parts = wallFormatter(tz).formatToParts(new Date(ts));
  const g = (t) => Number((parts.find((p) => p.type === t) || {}).value);
  const hour = g("hour") === 24 ? 0 : g("hour");
  return Date.UTC(g("year"), g("month") - 1, g("day"), hour, g("minute"));
}

// A wall-clock time in a zone -> epoch milliseconds.
//
// The offset is read at several instants around the requested one, because a
// zone's offset is not a property of the date: on the day the clocks move, the
// offset before the change and after it differ, and one read is not enough. The
// candidates that really do read back as the requested wall clock are kept, and
// the earliest is used - so on an autumn day, when 01:30 happens twice, the
// booking lands on the first one, as every calendar does. A wall clock that does
// not exist (the hour a spring-forward skips) lands just after the gap.
export function startTs(dateStr, startMin, tz) {
  const [y, mo, da] = dateStr.split("-").map(Number);
  const wall = Date.UTC(y, mo - 1, da, 0, 0, 0) + startMin * 60000;
  const candidates = new Set();
  for (const probe of [wall - 86400000, wall, wall + 86400000]) {
    candidates.add(wall - offsetAt(tz, probe) * 60000);
  }
  const valid = [...candidates].filter((ts) => wallAsUtc(ts, tz) === wall).sort((a, b) => a - b);
  if (valid.length) return Math.floor(valid[0]);
  return Math.floor(wall - offsetAt(tz, wall - 86400000) * 60000);
}

export const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

export function tzOk(tz) {
  try {
    if (!tz) return false;
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch (e) {
    return false;
  }
}

 
// Shared booking-window rules: advertised slots and write endpoints must agree.
export const MIN_BOOKING_NOTICE_MINUTES = 15;
export const MAX_BOOKING_ADVANCE_DAYS = 180;

export function validDateString(value) {
  const s = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00.000Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export function withinBookingWindow(ts, now = Date.now()) {
  return Number.isFinite(ts)
    && ts >= now + MIN_BOOKING_NOTICE_MINUTES * 60000
    && ts <= now + MAX_BOOKING_ADVANCE_DAYS * 86400000;
}

export function isSlotOnGrid(windows, startMin, duration, step) {
  if (!Number.isInteger(startMin) || !Number.isInteger(duration) || !Number.isInteger(step) || step < 1) return false;
  return (windows || []).some((w) =>
    startMin >= Number(w.start_min)
    && startMin + duration <= Number(w.end_min)
    && (startMin - Number(w.start_min)) % step === 0
  );
}

// "Tuesday 15 December 2026 at 09:00 (Africa/Johannesburg)" - day AND clock in
// the reader's own zone.
export function whenIn(ts, tz) {
  const zone = tzOk(tz) ? tz : "Africa/Johannesburg";
  const d = new Date(ts);
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: zone }).format(d);
  const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: zone }).format(d);
  return `${day} at ${time} (${String(zone).replace(/_/g, " ")})`;
}

// ---- mail ----
export async function sendMail(env, { to, subject, text, from, icsName, ics }) {
  if (!env.RESEND_API_KEY || !to) return { ok: false, error: "mail not configured" };
  const body = { from: from || env.FROM_EMAIL, to: [to], subject, text };
  if (ics) {
    const method = ics.includes("METHOD:CANCEL") ? "CANCEL" : "REQUEST";
    body.attachments = [{
      filename: icsName || "invite.ics",
      content: btoa(unescape(encodeURIComponent(ics))),
      content_type: `text/calendar; charset=UTF-8; method=${method}`,
    }];
  }
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = await r.json().catch(() => ({}));
    return { ok: r.ok, id: payload.id || null, error: r.ok ? null : JSON.stringify(payload).slice(0, 300) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

const icsFmt = (ts) => new Date(ts).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
// Strip control characters and escape iCalendar text so user input cannot
// inject an additional property or corrupt the event body.
const icsText = (s) => String(s == null ? "" : s)
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
  .replace(/\\/g, "\\\\")
  .replace(/\r\n|\r|\n/g, "\\n")
  .replace(/,/g, "\\,")
  .replace(/;/g, "\\;");

export function buildIcs({ uid, start, end, summary, description, location, organizer, attendee, alarmMinutes, sequence = 0, method = "REQUEST", cancelled = false }) {
  const alarms = [...new Set((Array.isArray(alarmMinutes) ? alarmMinutes : [alarmMinutes])
    .map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NahaLabs Bookings//EN", "CALSCALE:GREGORIAN", "METHOD:" + method,
    "BEGIN:VEVENT", "UID:" + uid, "DTSTAMP:" + icsFmt(Date.now()), "SEQUENCE:" + (Number(sequence) || 0),
    "DTSTART:" + icsFmt(start), "DTEND:" + icsFmt(end), "SUMMARY:" + icsText(summary),
    "DESCRIPTION:" + icsText(description),
    location ? "LOCATION:" + icsText(location) : "",
    organizer ? "ORGANIZER:mailto:" + organizer : "",
    attendee ? "ATTENDEE;RSVP=TRUE:mailto:" + attendee : "",
    "STATUS:" + (cancelled ? "CANCELLED" : "CONFIRMED"),
  ].filter(Boolean);
  for (const alarm of alarms) lines.push(
    "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:" + icsText(summary || "Reminder"),
    "TRIGGER:-PT" + Math.round(alarm) + "M", "END:VALARM"
  );
  lines.push("END:VEVENT", "END:VCALENDAR");
  return lines.join("\r\n");
}

export async function feedToken(id, env) {
  // No fallback. A key that falls back to a word written in public code is not a key.
  const secret = env.CALENDAR_FEED_KEY || env.REMINDER_KEY;
  if (!secret) throw new Error("CALENDAR_FEED_KEY is not configured");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(id)));
  return [...new Uint8Array(sig)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- public-endpoint rate limiting (table `ratelimit`) ----
export function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "unknown";
}

// Counts this request against `key`. Returns { ok:false } once the caller has
// used `limit` requests inside `windowMs`.
export async function rateLimit(env, key, limit, windowMs) {
  const now = Date.now();
  const since = now - windowMs;
  try {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM ratelimit WHERE key = ?1 AND ts > ?2").bind(key, since).first();
    const used = (row && Number(row.n)) || 0;
    if (used >= limit) return { ok: false, used, retryAfter: Math.ceil(windowMs / 1000) };
    await env.DB.prepare("INSERT INTO ratelimit (key, ts) VALUES (?1, ?2)").bind(key, now).run();
    // Cheap housekeeping, on roughly one request in fifty.
    if (Math.random() < 0.02) {
      await env.DB.prepare("DELETE FROM ratelimit WHERE ts < ?1").bind(now - 24 * 60 * 60 * 1000).run();
    }
    return { ok: true, used: used + 1, retryAfter: 0 };
  } catch (e) {
    // Never block a booking because the limiter itself failed.
    return { ok: true, used: 0, retryAfter: 0, error: String((e && e.message) || e) };
  }
}
