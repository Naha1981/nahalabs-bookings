import { json } from "../../_lib.js";
import { drainMailOutbox } from "../../_mail.js";

function authorized(request, url, env) {
  const key = env.REMINDER_CRON_KEY || env.REMINDER_KEY || "";
  if (!key) return false;
  const bearer = request.headers.get("authorization") || "";
  const headerKey = request.headers.get("x-reminder-key") || "";
  // Keep the old GET ?key= path temporarily for already-configured cron callers.
  if (request.method === "GET" && url.searchParams.get("key") === key) return true;
  return bearer === `Bearer ${key}` || headerKey === key;
}

async function handle({ request, env }) {
  const url = new URL(request.url);
  if (!authorized(request, url, env)) return json({ error: "Not found" }, 404);
  const result = await drainMailOutbox(env, 50);
  return json({ ok: true, ...result });
}

export async function onRequestGet(context) { return handle(context); }
export async function onRequestPost(context) { return handle(context); }
