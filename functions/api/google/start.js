import { verifyClerk, currentUser } from "../../_lib.js";
import { googleConfigured, makeState, redirectUri } from "../../_google.js";

// GET /api/google/start - optional. Never blocks anything; if Google is not
// configured we send the host back to the dashboard with a quiet note.
export async function onRequestGet({ request, env }) {
  const site = (env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "");
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return Response.redirect(`${site}/login`, 302);
  if (!googleConfigured(env)) return Response.redirect(`${site}/app?google=unavailable`, 302);
  const state = await makeState(env, user.id);
  const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(env),
    response_type: "code",
    scope: "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly",
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
    login_hint: user.email || "",
  }).toString();
  return Response.redirect(url, 302);
}
