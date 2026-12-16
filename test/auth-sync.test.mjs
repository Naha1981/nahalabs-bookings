import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv, mockNetwork, clerkKeys, seedHost, post } from "./support.mjs";
import { onRequestPost as sync } from "../functions/api/clerk/sync.js";

const net = mockNetwork();
const keys = await clerkKeys();
net.jwk = keys.jwk;

const clerkProfile = (id, email, name = "Verified Host") => ({
  id,
  first_name: name.split(" ")[0],
  last_name: name.split(" ").slice(1).join(" "),
  primary_email_address_id: "email_primary",
  email_addresses: [{
    id: "email_primary",
    email_address: email,
    verification: { status: "verified" },
  }],
});

async function syncRequest(env, token, body, status = 200) {
  const result = await sync({
    request: post("/api/clerk/sync", body, { authorization: `Bearer ${token}` }),
    env,
  });
  assert.equal(result.status, status);
  return result.json();
}

test("Clerk sync uses the verified Clerk email, not a browser-supplied email", async () => {
  const env = makeEnv();
  net.clerkUser = clerkProfile("clerk_user_1", "verified@example.com", "Thabiso Naha");
  const token = await keys.token("clerk_user_1");
  const result = await syncRequest(env, token, {
    email: "attacker@example.com",
    name: "Attacker",
    timezone: "Africa/Johannesburg",
  });
  assert.equal(result.ok, true);
  const user = await env.DB.prepare("SELECT email, name, timezone FROM users WHERE clerk_user_id = ?1").bind("clerk_user_1").first();
  assert.equal(user.email, "verified@example.com");
  assert.equal(user.name, "Thabiso Naha");
  assert.equal(user.timezone, "Africa/Johannesburg");
});

test("sign-in from another time zone does not overwrite a host's saved time zone", async () => {
  const env = makeEnv();
  await seedHost(env, { id: "u1", clerk: "old_clerk_id", email: "owner@example.com", tz: "Africa/Johannesburg" });
  net.clerkUser = clerkProfile("old_clerk_id", "owner@example.com", "Existing Host");
  const token = await keys.token("old_clerk_id");
  const result = await syncRequest(env, token, { email: "spoof@example.com", timezone: "America/New_York" });
  assert.equal(result.ok, true);
  const user = await env.DB.prepare("SELECT email, timezone, clerk_user_id FROM users WHERE id = 'u1'").first();
  assert.equal(user.email, "owner@example.com");
  assert.equal(user.timezone, "Africa/Johannesburg");
  assert.equal(user.clerk_user_id, "old_clerk_id");
});

test("Clerk sync refuses an account without a verified email", async () => {
  const env = makeEnv();
  net.clerkUser = {
    id: "clerk_user_3",
    email_addresses: [{ id: "email_primary", email_address: "unverified@example.com", verification: { status: "unverified" } }],
    primary_email_address_id: "email_primary",
  };
  const token = await keys.token("clerk_user_3");
  await syncRequest(env, token, { email: "unverified@example.com" }, 403);
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
  assert.equal(Number(count.n), 0);
});
