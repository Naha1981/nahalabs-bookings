import { json } from "../../_lib.js";
import { drainMailOutbox } from "../../_mail.js";

function sameSecret(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function authorized(request, env) {
  const header = request.headers.get("x-reminder-key") || "";
  const authorization = request.headers.get("authorization") || "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const query = request.method === "GET" ? new URL(request.url).searchParams.get("key") || "" : "";
  const supplied = header || bearer || query;
  const accepted = [env.REMINDER_CRON_KEY, env.REMINDER_KEY].filter(Boolean);
  return Boolean(supplied && accepted.some((key) => sameSecret(supplied, key)));
}

async function handle({ request, env }) {
  if (!authorized(request, env)) return json({ error: "Not found" }, 404);
  return json({ ok: true, ...await drainMailOutbox(env, 50) });
}

export async function onRequestGet(context) { return handle(context); }
export async function onRequestPost(context) { return handle(context); }
