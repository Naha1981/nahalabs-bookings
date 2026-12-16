// Optional Google Calendar integration. An active availability check fails closed
// when Google cannot provide a trustworthy busy/free response.
export const googleConfigured = (env) =>
  Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CONNECT_ON === "1");

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (value) => {
  const base64 = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  return atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
};

async function hmac(env, text) {
  const secret = env.GOOGLE_OAUTH_STATE_KEY || env.APP_SIGNING_KEY;
  if (!secret) throw new Error("GOOGLE_OAUTH_STATE_KEY or APP_SIGNING_KEY is not configured");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

export async function makeState(env, userId) {
  const payload = b64u(new TextEncoder().encode(JSON.stringify({ u: userId, t: Date.now() })));
  return `${payload}.${await hmac(env, payload)}`;
}

export async function readState(env, state) {
  const parts = String(state || "").split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payload, sig] = parts;
  try {
    const expected = await hmac(env, payload);
    if (sig.length !== expected.length) return null;
    let diff = 0;
    for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
    if (diff !== 0) return null;
    const obj = JSON.parse(fromB64u(payload));
    const timestamp = Number(obj.t);
    const now = Date.now();
    if (!obj.u || !Number.isFinite(timestamp) || now - timestamp > 15 * 60 * 1000 || timestamp > now + 60 * 1000) return null;
    return obj.u;
  } catch (error) { return null; }
}

export const redirectUri = (env) =>
  `${String(env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "")}/api/google/callback`;

export async function accessToken(env, refreshToken) {
  if (!googleConfigured(env) || !refreshToken) return null;
  try {
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        refresh_token: refreshToken, grant_type: "refresh_token" }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const result = await response.json();
    return typeof result.access_token === "string" ? result.access_token : null;
  } catch (error) { return null; }
}

const busyCache = new Map();
export async function busyIntervals(env, refreshToken, timeMin, timeMax, { cacheMs = 30000 } = {}) {
  if (!refreshToken || !Number.isFinite(Number(timeMin)) || !Number.isFinite(Number(timeMax)) || timeMax <= timeMin) return null;
  const key = `${refreshToken}:${timeMin}:${timeMax}`;
  const cached = busyCache.get(key);
  if (cacheMs > 0 && cached && cached.expires > Date.now()) return cached.value;
  const token = await accessToken(env, refreshToken);
  if (!token) return null;
  try {
    const response = await fetch("https://www.googleapis.com/calendar/v3/freeBusy", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ timeMin: new Date(timeMin).toISOString(), timeMax: new Date(timeMax).toISOString(), items: [{ id: "primary" }] }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const document = await response.json();
    const calendar = document.calendars && document.calendars.primary;
    if (!calendar || (calendar.errors && calendar.errors.length) || !Array.isArray(calendar.busy)) return null;
    const result = [];
    for (const interval of calendar.busy) {
      const start = Date.parse(interval.start), end = Date.parse(interval.end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
      result.push({ start, end });
    }
    if (cacheMs > 0) {
      if (busyCache.size > 500) busyCache.clear();
      busyCache.set(key, { value: result, expires: Date.now() + cacheMs });
    }
    return result;
  } catch (error) { return null; }
}

function eventPayload({ summary, description, start, end, timeZone, location }) {
  return {
    summary,
    description: description || "",
    location: location || undefined,
    start: { dateTime: new Date(start).toISOString(), timeZone },
    end: { dateTime: new Date(end).toISOString(), timeZone },
  };
}

export async function insertEvent(env, refreshToken, event) {
  const token = await accessToken(env, refreshToken);
  if (!token) return null;
  try {
    const response = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary/events", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(eventPayload(event)),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const result = await response.json();
    return typeof result.id === "string" && result.id ? result.id : null;
  } catch (error) { return null; }
}

export async function updateEvent(env, refreshToken, eventId, event) {
  const token = await accessToken(env, refreshToken);
  if (!token || !eventId) return false;
  try {
    const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, {
      method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(eventPayload(event)),
      signal: AbortSignal.timeout(8000),
    });
    return response.ok;
  } catch (error) { return false; }
}

export async function deleteEvent(env, refreshToken, eventId) {
  const token = await accessToken(env, refreshToken);
  if (!token || !eventId) return false;
  try {
    const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, {
      method: "DELETE", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000),
    });
    return response.ok || response.status === 404 || response.status === 410;
  } catch (error) { return false; }
}

export async function writerToken(env, userId) {
  try {
    const row = await env.DB.prepare("SELECT refresh_token FROM google_accounts WHERE user_id = ?1 AND calendar_write IS NOT NULL")
      .bind(userId).first();
    return row && row.refresh_token || null;
  } catch (error) { return null; }
}
