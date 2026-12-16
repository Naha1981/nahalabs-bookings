export async function onRequestGet({ env }) {
  return new Response(JSON.stringify({
    turnstile_required: env.TEST_MODE !== "1" && env.TURNSTILE_REQUIRED !== "0",
    turnstile_site_key: env.TURNSTILE_SITE_KEY || "",
  }), { headers: { "content-type": "application/json", "cache-control": "public, max-age=300" } });
}
