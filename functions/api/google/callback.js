import { readState, redirectUri, googleConfigured } from "../../_google.js";

function siteBase(env) {
  let base = String(env.SITE_URL || "https://bookings.nahalabs.co.za");
  while (base.endsWith("/")) base = base.slice(0, -1);
  return base;
}

export async function onRequestGet({ request, env }) {
  const site = siteBase(env);
  const url = new URL(request.url);
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  let userId = null;
  try { userId = await readState(env, state); } catch (e) {}
  if (!userId || !code || !googleConfigured(env)) return Response.redirect(`${site}/app?google=error`, 302);
  try {
    const exchange = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri(env), grant_type: "authorization_code" }),
      signal: AbortSignal.timeout(10000),
    });
    if (!exchange.ok) return Response.redirect(`${site}/app?google=error`, 302);
    const tokens = await exchange.json();
    if (!tokens.refresh_token || !tokens.access_token) return Response.redirect(`${site}/app?google=error`, 302);
    const profileResponse = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.timeout(8000),
    });
    const email = profileResponse.ok ? String((await profileResponse.json()).email || "") : "";
    const user = await env.DB.prepare("SELECT id FROM users WHERE id = ?1").bind(userId).first();
    if (!user) return Response.redirect(`${site}/app?google=error`, 302);
    await env.DB.prepare(`INSERT INTO google_accounts (user_id, email, refresh_token, connected_at, calendar_write, calendar_check)
        VALUES (?1,?2,?3,?4,'primary','primary')
        ON CONFLICT(user_id) DO UPDATE SET email=excluded.email, refresh_token=excluded.refresh_token,
          connected_at=excluded.connected_at, calendar_write='primary', calendar_check='primary'`)
      .bind(userId, email, tokens.refresh_token, Date.now()).run();
    return Response.redirect(`${site}/app?google=connected`, 302);
  } catch (e) {
    return Response.redirect(`${site}/app?google=error`, 302);
  }
}
