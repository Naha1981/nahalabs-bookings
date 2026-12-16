import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv, seedHost } from "./support.mjs";
import { onRequestGet as calendarFeedGet } from "../functions/u/[slug]/calendar.ics.js";
import { feedToken, legacyFeedToken } from "../functions/_lib.js";

async function feed(env, token) {
  return await calendarFeedGet({
    params: { slug: "thabo" },
    request: new Request(`https://bookings.test/u/thabo/calendar.ics?t=${encodeURIComponent(token)}`),
    env,
  });
}

test("calendar feed accepts current and legacy links during signing-key migration", async () => {
  const env = makeEnv({ REMINDER_KEY: "legacy-feed-key-0123456789abcdef" });
  await seedHost(env);
  const currentToken = await feedToken("u1", env);
  const legacyToken = await legacyFeedToken("u1", env);

  const current = await feed(env, currentToken);
  assert.equal(current.status, 200);
  assert.equal(current.headers.get("cache-control"), "private, no-store");
  assert.equal((await feed(env, legacyToken)).status, 200);
  assert.equal((await feed(env, "not-a-valid-token")).status, 404);
});
