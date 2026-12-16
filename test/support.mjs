// Test support: an in-memory D1 stand-in over node:sqlite, a recorded network,
// and a Clerk key pair so the host endpoints can be exercised for real.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const norm = (args) => args.map((value) => value === undefined ? null : typeof value === "boolean" ? (value ? 1 : 0) : value);

export function makeD1(schemaPath = join(ROOT, "schema.sql")) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(schemaPath, "utf8"));
  let batchQueue = Promise.resolve();
  return {
    _db: db,
    exec(sql) { db.exec(sql); },
    prepare(sql) {
      let params = [];
      const api = {
        bind(...args) { params = args; return api; },
        async first(column) {
          const row = db.prepare(sql).get(...norm(params));
          if (row === undefined) return null;
          return column ? row[column] : row;
        },
        async all() { return { results: db.prepare(sql).all(...norm(params)) }; },
        async run() {
          const info = db.prepare(sql).run(...norm(params));
          return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) }, results: [] };
        },
      };
      return api;
    },
    async batch(statements) {
      const run = async () => {
        db.exec("BEGIN");
        try {
          const out = [];
          for (const statement of statements) out.push(await statement.run());
          db.exec("COMMIT");
          return out;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      };
      const current = batchQueue.then(run, run);
      batchQueue = current.catch(() => {});
      return current;
    },
  };
}

export function makeEnv(overrides = {}) {
  return {
    DB: makeD1(),
    SITE_URL: "https://bookings.test",
    FROM_EMAIL: "NahaLabs Bookings <bookings@test.co.za>",
    HOST_FROM_EMAIL: "NahaLabs Bookings <host@test.co.za>",
    RESEND_API_KEY: "re_test_key",
    APP_SIGNING_KEY: "test-app-signing-key-0123456789abcdef",
    REMINDER_CRON_KEY: "test-cron-key-0123456789abcdef",
    CLERK_ISSUER: "https://clerk.test",
    CLERK_SECRET_KEY: "sk_test_clerk_secret",
    TEST_MODE: "1",
    TURNSTILE_REQUIRED: "1",
    TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
    TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
    GOOGLE_CLIENT_ID: "google-client-id",
    GOOGLE_CLIENT_SECRET: "google-client-secret",
    GOOGLE_CONNECT_ON: "1",
    ...overrides,
  };
}

export const jsonResponse = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

export function mockNetwork() {
  const state = {
    mails: [], google: [], turnstile: [], failMail: 0, jwk: null, unexpected: [], clerkUser: null,
    turnstileResult: { success: true, action: "booking", hostname: "bookings.test" },
    mailKeys: new Map(), clerkUsers: {}, busyIntervals: [], freeBusyFailure: false,
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || "GET").toUpperCase();
    if (u === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      const params = new URLSearchParams(init.body);
      state.turnstile.push(Object.fromEntries(params.entries()));
      return jsonResponse(state.turnstileResult);
    }
    if (u === "https://api.resend.com/emails") {
      const payload = JSON.parse(init.body);
      const headers = init.headers || {};
      const key = headers["Idempotency-Key"] || headers["idempotency-key"] || "";
      if (key && state.mailKeys.has(key)) return jsonResponse(state.mailKeys.get(key));
      if (state.failMail > 0) {
        state.failMail -= 1;
        return new Response("upstream unavailable", { status: 503 });
      }
      state.mails.push(payload);
      const result = { id: `mail_${state.mails.length}` };
      if (key) state.mailKeys.set(key, result);
      return jsonResponse(result);
    }
    if (u.startsWith("https://api.clerk.com/v1/users/")) {
      const id = decodeURIComponent(u.slice("https://api.clerk.com/v1/users/".length));
      const user = state.clerkUsers[id] || (state.clerkUser && state.clerkUser.id === id ? state.clerkUser : null) || {
        id,
        primary_email_address_id: `email_${id}`,
        email_addresses: [{ id: `email_${id}`, email_address: id === "user_host" ? "host@test.co.za" : `${id}@test.co.za`, verification: { status: "verified" } }],
        first_name: id === "user_host" ? "Thabo" : "Test",
        last_name: id === "user_host" ? "Mokoena" : "Host",
      };
      return jsonResponse(user);
    }
    if (u === "https://oauth2.googleapis.com/token") return jsonResponse({ access_token: "google-access-token" });
    if (u.startsWith("https://www.googleapis.com/calendar/v3/")) {
      const body = init.body ? JSON.parse(init.body) : null;
      state.google.push({ url: u, method, body });
      if (u.endsWith("/freeBusy")) {
        if (state.freeBusyFailure) return jsonResponse({ error: "busy lookup failed" }, 503);
        return jsonResponse({ calendars: { primary: { busy: state.busyIntervals } } });
      }
      return method === "DELETE" ? new Response(null, { status: 204 }) : jsonResponse({ id: "evt_1" });
    }
    if (u.endsWith("/.well-known/jwks.json")) return jsonResponse({ keys: [state.jwk] });
    state.unexpected.push(`${method} ${u}`);
    throw new Error(`unexpected network call: ${method} ${u}`);
  };
  state.mailsTo = (address) => state.mails.filter((message) => (message.to || []).includes(address));
  return state;
}

export async function clerkKeys() {
  const keyPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const b64 = (buffer) => Buffer.from(buffer).toString("base64url");
  const encode = (value) => b64(new TextEncoder().encode(JSON.stringify(value)));
  return {
    jwk: { ...jwk, kid: "test-key", alg: "RS256", use: "sig" },
    async token(sub, { iss = "https://clerk.test", ttl = 3600 } = {}) {
      const header = encode({ alg: "RS256", typ: "JWT", kid: "test-key" });
      const claims = encode({ iss, sub, exp: Math.floor(Date.now() / 1000) + ttl });
      const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey,
        new TextEncoder().encode(`${header}.${claims}`));
      return `${header}.${claims}.${b64(signature)}`;
    },
  };
}

export const authHeader = async (keys, sub) => ({ authorization: `Bearer ${await keys.token(sub)}` });

export async function seedHost(env, {
  id = "u1", clerk = "user_host", slug = "thabo", tz = "Africa/Johannesburg",
  durations = [30], slotMin = null, email = "host@test.co.za", name = "Thabo Mokoena",
  hours = [[9 * 60, 12 * 60], [13 * 60, 17 * 60]], days = [0, 1, 2, 3, 4, 5, 6],
} = {}) {
  await env.DB.prepare(`INSERT INTO users (id, email, name, display_name, slug, timezone, meeting_title, durations, created_at, clerk_user_id)
      VALUES (?1,?2,?3,?4,?5,?6,'Intro call',?7,?8,?9)`)
    .bind(id, email, name, name, slug, tz, JSON.stringify(durations), new Date().toISOString(), clerk).run();
  for (const weekday of days) {
    for (const [start, end] of hours) {
      await env.DB.prepare("INSERT INTO availability (user_id, weekday, start_min, end_min) VALUES (?1,?2,?3,?4)")
        .bind(id, weekday, start, end).run();
    }
  }
  if (slotMin) {
    await env.DB.prepare("INSERT INTO host_settings (user_id, meeting_location, slot_min) VALUES (?1,'',?2)")
      .bind(id, slotMin).run();
  }
  return { id, slug, clerk, tz, email };
}

export const futureDate = (daysAhead = 30) => new Date(Date.now() + daysAhead * 86400000).toISOString().slice(0, 10);
export const pastDate = (daysAgo = 2) => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 10);
export const weekdayOf = (dateStr) => new Date(`${dateStr}T12:00:00Z`).getUTCDay();

export function post(path, body, headers = {}) {
  return new Request(`https://bookings.test${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
}
