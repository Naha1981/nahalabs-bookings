import test from "node:test";
import assert from "node:assert/strict";
import { makeEnv, mockNetwork, clerkKeys } from "./support.mjs";
import { onRequestPost as syncPost } from "../functions/api/clerk/sync.js";

const network = mockNetwork();
const keys = await clerkKeys();
network.jwk = keys.jwk;

async function sync(env, subject, body = {}) {
  const response = await syncPost({
    request: new Request("https://bookings.test/api/clerk/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${await keys.token(subject)}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  });
  return { status: response.status, body: await response.json() };
}

test("account sync uses Clerk's verified identity instead of client-supplied name or email", async () => {
  const env = makeEnv();
  const result = await sync(env, "user_new123", {
    email: "victim@test.co.za", name: "Impersonated User", timezone: "America/Los_Angeles",
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const row = await env.DB.prepare("SELECT email, name, display_name, slug, timezone FROM users WHERE clerk_user_id = ?1")
    .bind("user_new123").first();
  assert.equal(row.email, "user_new123@test.co.za");
  assert.equal(row.name, "Test Host");
  assert.equal(row.display_name, "Test Host");
  assert.equal(row.slug, "test-host");
  assert.equal(row.timezone, "America/Los_Angeles");
  const hours = await env.DB.prepare("SELECT COUNT(*) AS n FROM availability WHERE user_id = ?1").bind("user_new123").first();
  assert.equal(Number(hours.n), 5);
});

test("account sync links a verified email to the existing host row without changing its slug", async () => {
  const env = makeEnv();
  await env.DB.prepare(`INSERT INTO users
    (id, email, name, display_name, slug, timezone, meeting_title, durations)
    VALUES ('legacy-id','Legacy@Test.co.za','Legacy Host','Legacy Host','keep-this-link','Africa/Johannesburg','Meeting','[30]')`).run();
  network.clerkUsers.user_legacy = {
    id: "user_legacy",
    primary_email_address_id: "email_legacy",
    email_addresses: [{
      id: "email_legacy", email_address: "legacy@test.co.za",
      verification: { status: "verified" },
    }],
    first_name: "New Clerk Name", last_name: "",
  };

  const result = await sync(env, "user_legacy");
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.slug, "keep-this-link");
  const row = await env.DB.prepare("SELECT id, email, clerk_user_id, slug FROM users WHERE clerk_user_id = ?1")
    .bind("user_legacy").first();
  assert.equal(row.id, "legacy-id");
  assert.equal(row.email, "legacy@test.co.za");
  assert.equal(row.slug, "keep-this-link");
});

test("account sync refuses an unverified primary email", async () => {
  const env = makeEnv();
  network.clerkUsers.user_unverified = {
    id: "user_unverified",
    primary_email_address_id: "email_unverified",
    email_addresses: [{
      id: "email_unverified", email_address: "unverified@test.co.za",
      verification: { status: "unverified" },
    }],
    first_name: "Unverified", last_name: "User",
  };
  const result = await sync(env, "user_unverified");
  assert.equal(result.status, 403);
  const row = await env.DB.prepare("SELECT id FROM users WHERE clerk_user_id = ?1").bind("user_unverified").first();
  assert.equal(row, null);
});

test("new account slug collision suffixes stay unique at the maximum base length", async () => {
  const env = makeEnv();
  const base = "a".repeat(40);
  for (const [id, email, slug, clerk] of [
    ["old-1", "old1@test.co.za", base, "user_old1"],
    ["old-2", "old2@test.co.za", `${base}-abc123`, "user_old2"],
    ["old-3", "old3@test.co.za", `${base}-abc123-`, "user_old3"],
  ]) {
    await env.DB.prepare(`INSERT INTO users (id, email, name, display_name, slug, clerk_user_id)
      VALUES (?1,?2,'Existing','Existing',?3,?4)`).bind(id, email, slug, clerk).run();
  }
  network.clerkUsers.user_abc123 = {
    id: "user_abc123",
    primary_email_address_id: "email_abc123",
    email_addresses: [{ id: "email_abc123", email_address: "new@test.co.za", verification: { status: "verified" } }],
    first_name: base, last_name: "",
  };
  const result = await sync(env, "user_abc123");
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.slug, `${base.slice(0, 39)}-abc123-2`);
});
