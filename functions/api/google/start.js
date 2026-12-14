import { json, verifyClerk, currentUser } from "../../_lib.js";
import { googleConfigured, makeState, redirectUri } from "../../_google.js";

// GET /api/google/start - called with the Clerk session in the Authorization
// header, so it answers with the Google URL and the page navigates there.
// Optional: never blocks anything. If Google is not configured the page says so
// quietly and the host carries on.
export async function onRequestGet({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);
  if (!googleConfigured(env)) return json({ error: "unavailable" }, 200);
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
  return json({ url });
}
