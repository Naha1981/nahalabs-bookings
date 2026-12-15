// Google Calendar helpers. Everything here is optional: if Google is not
// configured, unreachable or refuses, the caller carries on without it.

// Google connect is switched on separately from the credentials so a build can
// ship without putting a button in front of hosts until the flow is proven.
export const googleConfigured = (env) =>
  Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CONNECT_ON === "1");

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function hmac(env, text) {
  const secret = env.GOOGLE_OAUTH_STATE_KEY || env.REMINDER_KEY;
  if (!secret) throw new Error("GOOGLE_OAUTH_STATE_KEY is not configured");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

export async function makeState(env, userId) {
  const payload = b64u(new TextEncoder().encode(JSON.stringify({ u: userId, t: Date.now() })));
  return `${payload}.${await hmac(env, payload)}`;
}

export async function readState(env, state) {
  const [payload, sig] = String(state || "").split(".");
  if (!payload || !sig) return null;
  if (sig !== (await hmac(env, payload))) return null;
  try {
    const raw = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const obj = JSON.parse(raw);
    if (!obj.u || Date.now() - Number(obj.t) > 15 * 60 * 1000) return null;
    return obj.u;
  } catch (e) { return null; }
}

export const redirectUri = (env) => `${(env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "")}/api/google/callback`;

export async function accessToken(env, refreshToken) {
  if (!googleConfigured(env) || !refreshToken) return null;
  try {
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        refresh_token: refreshToken, grant_type: "refresh_token" }),
    });
    const j = await r.json();
    return j.access_token || null;
  } catch (e) { return null; }
}

// Busy intervals on the host's primary calendar between two instants.
export async function busyIntervals(env, refreshToken, timeMin, timeMax) {
  const token = await accessToken(env, refreshToken);
  if (!token) return null;
  try {
    const r = await fetch("https://www.googleapis.com/calendar/v3/freeBusy", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ timeMin: new Date(timeMin).toISOString(), timeMax: new Date(timeMax).toISOString(), items: [{ id: "primary" }] }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const cal = (j.calendars && j.calendars.primary) || {};
    return (cal.busy || []).map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
  } catch (e) { return null; }
}

export async function insertEvent(env, refreshToken, { summary, description, start, end, timeZone, location, attendeeEmail, attendeeName }) {
  const token = await accessToken(env, refreshToken);
  if (!token) return null;
  try {
    const r = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=all", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        summary, description: description || "",
        location: location || undefined,
        attendees: attendeeEmail ? [{ email: attendeeEmail, displayName: attendeeName || undefined }] : [],
        guestsCanInviteOthers: false,
        start: { dateTime: new Date(start).toISOString(), timeZone },
        end: { dateTime: new Date(end).toISOString(), timeZone },
      }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return j.id || null;
  } catch (e) { return null; }
}

// Update the event a booking created, when the guest moves it. Returns true when
// Google accepted the change. A booking that was never mirrored (or a host who
// has since disconnected) simply gets false and nothing else changes.
export async function updateEvent(env, refreshToken, eventId, { summary, description, start, end, timeZone, location, attendeeEmail, attendeeName }) {
  const token = await accessToken(env, refreshToken);
  if (!token || !eventId) return false;
  try {
    const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=all`, {
      method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        summary, description: description || "",
        location: location || undefined,
        attendees: attendeeEmail ? [{ email: attendeeEmail, displayName: attendeeName || undefined }] : [],
        guestsCanInviteOthers: false,
        start: { dateTime: new Date(start).toISOString(), timeZone },
        end: { dateTime: new Date(end).toISOString(), timeZone },
      }),
    });
    if (r.ok) return true;
    if (r.status === 404 || r.status === 410) return false; // the host deleted it; nothing to update
    return false;
  } catch (e) {
    return false;
  }
}

// Remove the event a booking created, when the booking is cancelled. A 404 or
// 410 means it is already gone, which is the outcome we wanted.
export async function deleteEvent(env, refreshToken, eventId) {
  const token = await accessToken(env, refreshToken);
  if (!token || !eventId) return false;
  try {
    const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=all`, {
      method: "DELETE", headers: { authorization: `Bearer ${token}` },
    });
    return r.ok || r.status === 404 || r.status === 410;
  } catch (e) {
    return false;
  }
}

// The refresh token of the host's calendar, if they connected one for writing.
export async function writerToken(env, userId) {
  try {
    const ga = await env.DB.prepare("SELECT refresh_token FROM google_accounts WHERE user_id = ?1 AND calendar_write IS NOT NULL")
      .bind(userId).first();
    return (ga && ga.refresh_token) || null;
  } catch (e) {
    return null;
  }
}
