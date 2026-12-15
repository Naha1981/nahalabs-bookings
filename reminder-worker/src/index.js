export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runSweeps(env));
  },
  async fetch(_request, env) {
    return new Response(JSON.stringify({
      service: "NahaLabs Bookings cron worker",
      status: "healthy",
      schedule: "*/5 * * * *",
    }), { headers: { "content-type": "application/json" } });
  },
};

async function runSweeps(env) {
  if (!env.PAGES_API_BASE || !env.CRON_SECRET) throw new Error("PAGES_API_BASE and CRON_SECRET are required");
  const headers = { authorization: `Bearer ${env.CRON_SECRET}` };
  const results = {};
  for (const [name, path] of [
    ["reminders", "/api/cron/reminders"],
    ["mail_outbox", "/api/cron/outbox"],
  ]) {
    const response = await fetch(env.PAGES_API_BASE.replace(/\/+$/, "") + path, {
      method: "POST",
      headers,
    });
    const body = await response.text();
    results[name] = { status: response.status, body: body.slice(0, 2000) };
    if (!response.ok) throw new Error(`${name} sweep failed: HTTP ${response.status}: ${body.slice(0, 500)}`);
  }
  return results;
}
