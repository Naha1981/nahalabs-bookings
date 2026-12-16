import test from "node:test";
import assert from "node:assert/strict";
import { onRequestGet } from "../functions/api/public-config.js";

test("public config exposes only the Turnstile site key and enforcement flag", async () => {
  const response = await onRequestGet({ env: {
    TEST_MODE: "0", TURNSTILE_REQUIRED: "1",
    TURNSTILE_SITE_KEY: "public-site-key",
    TURNSTILE_SECRET_KEY: "must-not-leak",
  } });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.turnstile_required, true);
  assert.equal(body.turnstile_site_key, "public-site-key");
  assert.equal(JSON.stringify(body).includes("must-not-leak"), false);
});

test("test mode disables the visitor widget, but not the production default", async () => {
  const testResponse = await onRequestGet({ env: { TEST_MODE: "1", TURNSTILE_SITE_KEY: "test-key" } });
  assert.equal((await testResponse.json()).turnstile_required, false);
  const productionResponse = await onRequestGet({ env: { TURNSTILE_SITE_KEY: "" } });
  assert.equal((await productionResponse.json()).turnstile_required, true);
});
