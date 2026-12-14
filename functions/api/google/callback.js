import { readState, redirectUri, googleConfigured } from "../../_google.js";

// GET /api/google/callback - exchange the code, store the refresh token.
export async function onRequestGet({ request, env }) {
  const site = (env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "");
  const url = new URL(request.url);
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const userId = await readState(env, state);
  if (!userId || !code || !googleConfigured(env)) return Response.redirect(`${site}/app?google=error`, 302);
  try {
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri(env), grant_type: "authorization_code" }),
    });
    const j = await r.json();
    if (!j.refresh_token) return Response.redirect(`${site}/app?google=error`, 302);
    let email = "";
    try {
      const u = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { authorization: `Bearer ${j.access_token}` } });
      if (u.ok) email = (await u.json()).email || "";
    } catch (e) {}
    await env.DB.prepare(`INSERT INTO google_accounts (user_id, email, refresh_token, connected_at, calendar_write, calendar_check)
        VALUES (?1,?2,?3,?4,'primary','primary')
        ON CONFLICT(user_id) DO UPDATE SET email=?2, refresh_token=?3, connected_at=?4, calendar_write='primary', calendar_check='primary'`)
      .bind(userId, email, j.refresh_token, Date.now()).run();
    return Response.redirect(`${site}/app?google=connected`, 302);
  } catch (e) {
    return Response.redirect(`${site}/app?google=error`, 302);
  }
}
