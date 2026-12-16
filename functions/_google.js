// Google Calendar helpers. They are optional until an account explicitly
// connects one. A failed availability check is returned as null so callers can
// fail closed instead of treating an API error as an empty calendar.
export const googleConfigured = (env) =>
  Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CONNECT_ON === "1");

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function hmac(env, text) {
  if (!env.APP_SIGNING_KEY) throw new Error("APP_SIGNING_KEY is not configured");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.APP_SIGNING_KEY),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

export async function makeState(env, userId) {
  const payload = b64u(new TextEncoder().encode(JSON.stringify({ u: userId, t: Date.now() })));
  return `${payload}.${await hmac(env, payload)}`;
}

export async function readState(env, state) {
  const [payload, sig, extra] = String(state || "").split(".");
  if (!payload || !sig || extra) return null;
  try {
    const expected = await hmac(env, payload);
    if (sig.length !== expected.length) return null;
    let diff = 0;
    for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
    if (diff) return null;
    const raw = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const obj = JSON.parse(raw);
    if (!obj.u || !Number.isFinite(Number(obj.t)) || Date.now() - Number(obj.t) > 15 * 60 * 1000
        || Number(obj.t) > Date.now() + 60 * 1000) return null;
    return obj.u;
  } catch (e) { return null; }
}

export const redirectUri = (env) => {
  let site = String(env.SITE_URL || "https://bookings.nahalabs.co.za");
  while (site.endsWith("/")) site = site.slice(0, -1);
  return `${site}/api/google/callback`;
};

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
  } catch (e) { return null; }
}

const busyCache = new Map();
export async function busyIntervals(env, refreshToken, timeMin, timeMax, { cacheMs = 30000 } = {}) {
  if (!refreshToken) return null;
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
  } catch (e) { return null; }
}

export async function insertEvent(env, refreshToken, { summary, description, start, end, timeZone, location }) {
  const token = await accessToken(env, refreshToken);
  if (!token) return null;
  try {
    const response = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary/events", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ summary, description: description || "", location: location || undefined,
        start: { dateTime: new Date(start).toISOString(), timeZone },
        end: { dateTime: new Date(end).toISOString(), timeZone } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const result = await response.json();
    return result.id || null;
  } catch (e) { return null; }
}

export async function updateEvent(env, refreshToken, eventId, { summary, description, start, end, timeZone, location }) {
  const token = await accessToken(env, refreshToken);
  if (!token || !eventId) return false;
  try {
    const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, {
      method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ summary, description: description || "", location: location || undefined,
        start: { dateTime: new Date(start).toISOString(), timeZone },
        end: { dateTime: new Date(end).toISOString(), timeZone } }),
      signal: AbortSignal.timeout(8000),
    });
    return response.ok;
  } catch (e) { return false; }
}

export async function deleteEvent(env, refreshToken, eventId) {
  const token = await accessToken(env, refreshToken);
  if (!token || !eventId) return false;
  try {
    const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, {
      method: "DELETE", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000),
    });
    return response.ok || response.status === 404 || response.status === 410;
  } catch (e) { return false; }
}

export async function writerToken(env, userId) {
  try {
    const row = await env.DB.prepare("SELECT refresh_token FROM google_accounts WHERE user_id = ?1 AND calendar_write IS NOT NULL")
      .bind(userId).first();
    return (row && row.refresh_token) || null;
  } catch (e) { return null; }
}
