// Drives both sweeps: guest reminders, and the mail outbox.
//
// A cron trigger is the obvious way to run this every five minutes, but this
// account is on the Workers free plan, which allows five cron triggers and all
// five are already used by other services. A Durable Object alarm has no such
// limit: it holds one timer, runs both sweeps, and sets the next alarm five
// minutes out, for as long as the Worker exists.
import { DurableObject } from "cloudflare:workers";

const INTERVAL_MS = 5 * 60 * 1000;
const PATHS = [["reminders", "/api/cron/reminders"], ["mail_outbox", "/api/cron/outbox"]];

async function runSweeps(env) {
  if (!env.PAGES_API_BASE || !env.CRON_SECRET) throw new Error("PAGES_API_BASE and CRON_SECRET are required");
  const headers = { authorization: `Bearer ${env.CRON_SECRET}` };
  const results = {};
  for (const [name, path] of PATHS) {
    const response = await fetch(env.PAGES_API_BASE.replace(/\/+$/, "") + path, { method: "POST", headers });
    const body = await response.text();
    results[name] = { status: response.status, body: body.slice(0, 2000) };
    if (!response.ok) throw new Error(`${name} sweep failed: HTTP ${response.status}: ${body.slice(0, 500)}`);
  }
  return results;
}

export class Sweeper extends DurableObject {
  async ensure() {
    const next = await this.ctx.storage.getAlarm();
    if (next === null) await this.ctx.storage.setAlarm(Date.now() + 5000);
    return next;
  }

  async fetch() {
    const next = await this.ensure();
    return Response.json({ ok: true, next_alarm: next, last: (await this.ctx.storage.get("last")) || null });
  }

  async last() {
    await this.ensure();
    return (await this.ctx.storage.get("last")) || null;
  }

  // The next alarm is set before the work, so a slow or failing sweep can never
  // stall the chain.
  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + INTERVAL_MS);
    let result;
    try {
      result = { at: new Date().toISOString(), ok: true, results: await runSweeps(this.env) };
    } catch (e) {
      result = { at: new Date().toISOString(), ok: false, error: String((e && e.message) || e) };
    }
    await this.ctx.storage.put("last", result);
  }
}

function authorized(request, env) {
  const match = (request.headers.get("authorization") || "").match(/^Bearer ([^\s]+)$/i);
  const supplied = match ? match[1] : "";
  const expected = String(env.CRON_SECRET || "");
  if (!supplied || !expected || supplied.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < supplied.length; i++) diff |= supplied.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    if (!authorized(request, env)) return new Response("Not found", { status: 404 });
    const url = new URL(request.url);
    const stub = env.SWEEPER.get(env.SWEEPER.idFromName("sweeps"));
    if (url.pathname === "/run") {
      try {
        return Response.json({ ok: true, results: await runSweeps(env) });
      } catch (e) {
        return Response.json({ ok: false, error: String((e && e.message) || e) }, { status: 500 });
      }
    }
    if (url.pathname === "/last") return Response.json(await stub.last());
    return stub.fetch(request);
  },
};
