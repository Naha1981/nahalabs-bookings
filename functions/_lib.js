export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const slugify = (s) =>
  String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "host";

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const clerkJwksCache = new Map();

async function clerkJwks(issuer) {
  const cached = clerkJwksCache.get(issuer);
  if (cached && cached.expires > Date.now()) return cached.keys;
  const response = await fetch(`${issuer}/.well-known/jwks.json`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("Clerk JWKS request failed");
  const document = await response.json();
  const keys = Array.isArray(document.keys) ? document.keys : [];
  if (!keys.length) throw new Error("Clerk JWKS is empty");
  clerkJwksCache.set(issuer, { keys, expires: Date.now() + 5 * 60 * 1000 });
  return keys;
}

// Verify a Clerk session JWT against the configured instance's JWKS. Returns
// claims or null; only RS256 and an exact key-id match are accepted.
export async function verifyClerk(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token || token.length > 12000) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  let header, claims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(h)));
    claims = JSON.parse(new TextDecoder().decode(b64url(p)));
  } catch (e) { return null; }
  const now = Math.floor(Date.now() / 1000);
  if (header.alg !== "RS256" || !header.kid || typeof claims.sub !== "string" || !claims.sub
      || typeof claims.iss !== "string" || !Number.isFinite(Number(claims.exp))
      || Number(claims.exp) < now - 30
      || (claims.nbf != null && (!Number.isFinite(Number(claims.nbf)) || Number(claims.nbf) > now + 30))
      || (claims.iat != null && (!Number.isFinite(Number(claims.iat)) || Number(claims.iat) > now + 30))) return null;
  const issuer = String(env.CLERK_ISSUER || "https://clerk.nahalabs.co.za").replace(/\/+$/, "");
  if (claims.iss !== issuer) return null;
  try {
    let jwks = await clerkJwks(issuer);
    let jwk = jwks.find((key) => key.kid === header.kid && key.kty === "RSA"
      && key.use !== "enc" && (!key.alg || key.alg === "RS256"));
    if (!jwk) {
      clerkJwksCache.delete(issuer);
      jwks = await clerkJwks(issuer);
      jwk = jwks.find((key) => key.kid === header.kid && key.kty === "RSA"
        && key.use !== "enc" && (!key.alg || key.alg === "RS256"));
    }
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
    return ok ? claims : null;
  } catch (e) { return null; }
}

export async function currentUser(db, claims) {
  if (!claims || !claims.sub) return null;
  return await db.prepare("SELECT * FROM users WHERE clerk_user_id = ?1").bind(claims.sub).first();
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

// The offset of a zone at one instant, in minutes east of UTC.
export function offsetAt(tz, utcMs) {
  const parts = offsetFormatter(tz).formatToParts(new Date(utcMs));
  const raw = (parts.find((p) => p.type === "timeZoneName") || {}).value || "GMT";
  const m = raw.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!m) return 0;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3] || 0));
}
export function tzOffsetMinutes(tz, dateStr) {
  return offsetAt(tz, Date.parse(`${dateStr}T12:00:00Z`));
}
function wallAsUtc(ts, tz) {
  const parts = wallFormatter(tz).formatToParts(new Date(ts));
  const g = (t) => Number((parts.find((p) => p.type === t) || {}).value);
  const hour = g("hour") === 24 ? 0 : g("hour");
  return Date.UTC(g("year"), g("month") - 1, g("day"), hour, g("minute"));
}
export function dateOk(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ""))) return false;
  const d = new Date(`${dateStr}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === dateStr;
}

// A wall-clock time in a zone -> epoch milliseconds. On a fall-back day the
// earliest occurrence is used. Nonexistent spring-forward times are rejected.
export function startTs(dateStr, startMin, tz) {
  if (!dateOk(dateStr) || !Number.isInteger(startMin) || startMin < 0 || startMin > 1440 || !tzOk(tz)) return NaN;
  const wall = Date.parse(`${dateStr}T00:00:00Z`) + startMin * 60000;
  const candidates = new Set();
  for (const probe of [wall - 86400000, wall, wall + 86400000]) {
    candidates.add(wall - offsetAt(tz, probe) * 60000);
  }
  const valid = [...candidates].filter((ts) => wallAsUtc(ts, tz) === wall).sort((a, b) => a - b);
  return valid.length ? Math.floor(valid[0]) : NaN;
}
export const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
export function tzOk(tz) {
  try {
    if (!tz) return false;
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch (e) { return false; }
}
export function whenIn(ts, tz) {
  const zone = tzOk(tz) ? tz : "Africa/Johannesburg";
  const d = new Date(ts);
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: zone }).format(d);
  const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: zone }).format(d);
  return `${day} at ${time} (${String(zone).replace(/_/g, " ")})`;
}

// ---- mail and durable recipient-level outbox ----
const MAX_MAIL_ATTEMPTS = 8;
const MAIL_RETRY_BASE_MS = 60 * 1000;
const MAIL_RETRY_MAX_MS = 60 * 60 * 1000;
const mailRetryAt = (attempts) => Date.now() + Math.min(MAIL_RETRY_MAX_MS, MAIL_RETRY_BASE_MS * (2 ** Math.max(0, attempts - 1)));

async function deliverMail(env, payload, idempotencyKey) {
  try {
    const headers = { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" };
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(10000),
    });
    const text = await response.text();
    return { ok: response.ok, error: response.ok ? null : text.slice(0, 300) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

// Queue first, then try immediately. A failed or interrupted provider call can
// be retried safely with the same recipient-level Resend idempotency key.
export async function sendMail(env, { to, subject, text, icsName, ics, from, replyTo, idempotencyKey }) {
  if (!env.RESEND_API_KEY || !to) return { ok: false, queued: false, error: "mail not configured" };
  const body = { from: from || env.FROM_EMAIL, to: [to], subject, text };
  if (replyTo) body.reply_to = replyTo;
  if (ics) body.attachments = [{ filename: icsName, content: btoa(unescape(encodeURIComponent(ics))) }];
  const id = idempotencyKey || crypto.randomUUID();
  let stored = false;
  try {
    await env.DB.prepare(`INSERT OR IGNORE INTO mail_outbox
      (id, ts, to_email, subject, payload, attempts, last_error, status, sent_at, claimed_at, next_attempt_at)
      VALUES (?1, ?2, ?3, ?4, ?5, 0, NULL, 'pending', NULL, NULL, ?2)`)
      .bind(id, Date.now(), to, subject, JSON.stringify(body)).run();
    const row = await env.DB.prepare("SELECT status, attempts, last_error, next_attempt_at FROM mail_outbox WHERE id = ?1").bind(id).first();
    stored = Boolean(row);
    if (row && row.status === "sent") return { ok: true, queued: false, deduplicated: true };
    if (row && row.status === "failed") return { ok: false, queued: false, error: row.last_error || "mail retry limit reached" };
    if (row && (row.status === "sending" || Number(row.next_attempt_at || 0) > Date.now()))
      return { ok: false, queued: true, deferred: true, error: row.last_error || "mail retry is scheduled" };
  } catch (e) {
    stored = false; // attempt once if the queue is unavailable
  }

  const result = await deliverMail(env, body, id);
  if (stored) {
    const attempts = await env.DB.prepare("SELECT attempts FROM mail_outbox WHERE id = ?1").bind(id).first();
    const n = Number(attempts && attempts.attempts || 0) + 1;
    try {
      await env.DB.prepare(`UPDATE mail_outbox SET attempts = ?1, last_error = ?2, status = ?3,
        sent_at = ?4, claimed_at = NULL, next_attempt_at = ?5 WHERE id = ?6`)
        .bind(n, result.error, result.ok ? "sent" : n >= MAX_MAIL_ATTEMPTS ? "failed" : "pending",
          result.ok ? Date.now() : null, result.ok ? null : mailRetryAt(n), id).run();
    } catch (e) {}
  }
  return { ...result, queued: Boolean(stored && !result.ok) };
}

export async function flushMailOutbox(env, limit = 50) {
  if (!env.RESEND_API_KEY) return { sent: 0, failed: 0, checked: 0 };
  const now = Date.now();
  const cutoff = now - 10 * 60 * 1000;
  const maxRows = Math.max(1, Math.min(100, Number(limit) || 50));
  let rows = [];
  try {
    rows = (await env.DB.prepare(`SELECT id, payload, attempts FROM mail_outbox
      WHERE attempts < ?1 AND ((status = 'pending' AND COALESCE(next_attempt_at,0) <= ?2)
        OR (status = 'sending' AND COALESCE(claimed_at,0) < ?3))
      ORDER BY ts LIMIT ?4`).bind(MAX_MAIL_ATTEMPTS, now, cutoff, maxRows).all()).results || [];
  } catch (e) { return { sent: 0, failed: 0, checked: 0, unavailable: true }; }
  let sent = 0, failed = 0;
  for (const row of rows) {
    const claim = await env.DB.prepare(`UPDATE mail_outbox SET status = 'sending', claimed_at = ?2
      WHERE id = ?1 AND attempts < ?4 AND ((status = 'pending' AND COALESCE(next_attempt_at,0) <= ?2)
        OR (status = 'sending' AND COALESCE(claimed_at,0) < ?3))`)
      .bind(row.id, now, cutoff, MAX_MAIL_ATTEMPTS).run();
    if (!claim.meta || Number(claim.meta.changes) !== 1) continue;
    let payload;
    try { payload = JSON.parse(row.payload); }
    catch (e) {
      await env.DB.prepare(`UPDATE mail_outbox SET status = 'failed', last_error = ?1,
        claimed_at = NULL, next_attempt_at = NULL WHERE id = ?2`)
        .bind("Invalid queued payload", row.id).run();
      failed++;
      continue;
    }
    const result = await deliverMail(env, payload, row.id);
    const attempts = Number(row.attempts || 0) + 1;
    await env.DB.prepare(`UPDATE mail_outbox SET attempts = ?1, last_error = ?2, status = ?3,
      sent_at = ?4, claimed_at = NULL, next_attempt_at = ?5 WHERE id = ?6`)
      .bind(attempts, result.error, result.ok ? "sent" : attempts >= MAX_MAIL_ATTEMPTS ? "failed" : "pending",
        result.ok ? Date.now() : null, result.ok ? null : mailRetryAt(attempts), row.id).run();
    if (result.ok) sent++; else failed++;
  }
  return { sent, failed, checked: rows.length };
}

export async function verifyTurnstile(request, token, env) {
  if (env.TEST_MODE === "1") return true;
  const secret = env.TURNSTILE_SECRET_KEY || "";
  const siteKey = env.TURNSTILE_SITE_KEY || "";
  const required = env.TURNSTILE_REQUIRED !== "0";
  if (!secret && !siteKey && !required) return true;
  if (!secret || !siteKey || !token) return false;
  try {
    const body = new URLSearchParams({ secret, response: token });
    const ip = clientIp(request);
    if (ip !== "unknown") body.set("remoteip", ip.split(",")[0].trim());
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body, signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return false;
    const result = await response.json();
    if (!result.success || result.action !== "booking") return false;
    if (env.SITE_URL) {
      const expectedHost = new URL(env.SITE_URL).hostname.toLowerCase();
      if (!result.hostname || String(result.hostname).toLowerCase() !== expectedHost) return false;
    }
    return true;
  } catch (e) { return false; }
}

const icsFmt = (ts) => new Date(ts).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const icsText = (s) => String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/\r\n?|\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
export function buildIcs({ uid, start, end, summary, description, location, organizer, attendee, alarmMinutes, sequence = 0, method = "REQUEST", cancelled = false }) {
  const alarms = [...new Set((Array.isArray(alarmMinutes) ? alarmMinutes : [alarmMinutes])
    .map(Number).filter((n) => Number.isFinite(n) && n > 0).map(Math.round))];
  const alarmLines = alarms.flatMap((alarm) => [
    "BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${icsText(summary || "Reminder")}`,
    `TRIGGER:-PT${alarm}M`, "END:VALARM",
  ]);
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NahaLabs Bookings//EN", "CALSCALE:GREGORIAN", `METHOD:${method}`,
    "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${icsFmt(Date.now())}`, `SEQUENCE:${Number(sequence) || 0}`,
    `DTSTART:${icsFmt(start)}`, `DTEND:${icsFmt(end)}`, `SUMMARY:${icsText(summary)}`,
    `DESCRIPTION:${icsText(description)}`,
    location ? `LOCATION:${icsText(location)}` : "", organizer ? `ORGANIZER:mailto:${icsText(organizer)}` : "",
    attendee ? `ATTENDEE;RSVP=TRUE:mailto:${icsText(attendee)}` : "",
    `STATUS:${cancelled ? "CANCELLED" : "CONFIRMED"}`,
    ...alarmLines, "END:VEVENT", "END:VCALENDAR",
  ].filter(Boolean).join("\r\n");
}

async function feedTokenForKey(id, secret) {
  if (!secret) throw new Error("Calendar feed signing key is not configured");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(id)));
  return [...new Uint8Array(sig)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function feedToken(id, env) {
  if (!env.APP_SIGNING_KEY) throw new Error("APP_SIGNING_KEY is not configured");
  return feedTokenForKey(id, env.APP_SIGNING_KEY);
}

// Keep existing calendar subscriptions working during the reminder-key
// migration. New links always use APP_SIGNING_KEY; retire REMINDER_KEY only
// after hosts have replaced legacy feed URLs.
export async function legacyFeedToken(id, env) {
  return env.REMINDER_KEY ? feedTokenForKey(id, env.REMINDER_KEY) : null;
}

export function clientIp(request) {
  const raw = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "unknown";
  const first = String(raw).split(",")[0].trim();
  return first.length > 0 && first.length <= 64 ? first : "unknown";
}

export async function keyedHash(env, value) {
  const bytes = new TextEncoder().encode(String(value));
  let digest;
  if (env.APP_SIGNING_KEY) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.APP_SIGNING_KEY),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    digest = await crypto.subtle.sign("HMAC", key, bytes);
  } else {
    digest = await crypto.subtle.digest("SHA-256", bytes);
  }
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function rateLimit(env, key, limit, windowMs) {
  const now = Date.now();
  const since = now - windowMs;
  try {
    const result = await env.DB.prepare(`INSERT INTO ratelimit (key, ts)
      SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM ratelimit WHERE key = ?1 AND ts > ?3) < ?4`)
      .bind(key, now, since, limit).run();
    if (Number(result.meta && result.meta.changes) !== 1)
      return { ok: false, used: limit, retryAfter: Math.ceil(windowMs / 1000) };
    if (Math.random() < 0.02) {
      await env.DB.prepare("DELETE FROM ratelimit WHERE ts < ?1").bind(now - 24 * 60 * 60 * 1000).run();
    }
    return { ok: true, used: 0, retryAfter: 0 };
  } catch (e) {
    return { ok: false, used: 0, retryAfter: 30, unavailable: true };
  }
}
