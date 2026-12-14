import { json, verifyClerk, currentUser } from "../../_lib.js";

// POST /api/google/disconnect - forget this host's Google connection.
export async function onRequestPost({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);
  await env.DB.prepare("DELETE FROM google_accounts WHERE user_id = ?1").bind(user.id).run();
  return json({ ok: true });
}
