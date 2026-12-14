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
  const header = JSON.parse(new TextDecoder().decode(b64url(h)));
  const claims = JSON.parse(new TextDecoder().decode(b64url(p)));
  if (claims.exp && claims.exp * 1000 < Date.now()) return null;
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
export function tzOffsetMinutes(tz, dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "shortOffset" }).formatToParts(d);
  const raw = (parts.find((p) => p.type === "timeZoneName") || {}).value || "GMT+0";
  const m = raw.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!m) return 0;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3] || 0));
}
export function startTs(dateStr, startMin, tz) {
  const [y, mo, da] = dateStr.split("-").map(Number);
  const utcMs = Date.UTC(y, mo - 1, da, 0, 0, 0) + startMin * 60000 - tzOffsetMinutes(tz, dateStr) * 60000;
  return Math.floor(utcMs); // milliseconds, matching the live schema
}
export const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

// ---- mail ----
export async function sendMail(env, { to, subject, text, icsName, ics }) {
  if (!env.RESEND_API_KEY || !to) return { ok: false, error: "mail not configured" };
  const body = { from: env.FROM_EMAIL, to: [to], subject, text };
  if (ics) body.attachments = [{ filename: icsName, content: btoa(unescape(encodeURIComponent(ics))) }];
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { ok: r.ok, error: r.ok ? null : (await r.text()).slice(0, 300) };
}

export function buildIcs({ uid, start, end, summary, description, location, organizer, attendee, tz, alarmMinutes }) {
  const fmt = (ts) => new Date(ts).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NahaLabs Bookings//EN", "CALSCALE:GREGORIAN", "METHOD:REQUEST",
    "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${fmt(Date.now())}`,
    `DTSTART:${fmt(start)}`, `DTEND:${fmt(end)}`, `SUMMARY:${summary}`,
    `DESCRIPTION:${(description || "").replace(/\n/g, "\\n")}`,
    location ? `LOCATION:${location}` : "", `ORGANIZER:mailto:${organizer}`,
    attendee ? `ATTENDEE;RSVP=TRUE:mailto:${attendee}` : "",
    "STATUS:CONFIRMED",
    alarmMinutes ? "BEGIN:VALARM" : "",
    alarmMinutes ? "ACTION:DISPLAY" : "",
    alarmMinutes ? `DESCRIPTION:${summary}` : "",
    alarmMinutes ? `TRIGGER:-PT${alarmMinutes}M` : "",
    alarmMinutes ? "END:VALARM" : "",
    "END:VEVENT", "END:VCALENDAR",
  ].filter(Boolean).join("\r\n");
}

export async function feedToken(id, env) {
  // No fallback. A key that falls back to a word written in public code is not a key.
  if (!env.REMINDER_KEY) throw new Error("REMINDER_KEY is not configured");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.REMINDER_KEY),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(id)));
  return [...new Uint8Array(sig)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}
