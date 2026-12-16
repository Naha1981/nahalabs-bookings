// Test support: an in-memory D1 stand-in over node:sqlite, a recorded network,
// and a Clerk key pair so the host endpoints can be exercised for real.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const norm = (args) => args.map((v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v));

// The same SQL the app sends, run on a real SQLite engine, wrapped in the D1
// surface the Functions use (prepare/bind/first/all/run/batch).
export function makeD1(schemaPath = join(ROOT, "schema.sql")) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(schemaPath, "utf8"));
  return {
    _db: db,
    exec(sql) { db.exec(sql); },
    prepare(sql) {
      let params = [];
      const api = {
        bind(...a) { params = a; return api; },
        async first(col) {
          const row = db.prepare(sql).get(...norm(params));
          if (row === undefined) return null;
          return col ? row[col] : row;
        },
        async all() {
          return { results: db.prepare(sql).all(...norm(params)) };
        },
        async run() {
          const info = db.prepare(sql).run(...norm(params));
          return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) }, results: [] };
        },
      };
      return api;
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

export function makeEnv(overrides = {}) {
  return {
    DB: makeD1(),
    SITE_URL: "https://bookings.test",
    FROM_EMAIL: "NahaLabs Bookings <bookings@test.co.za>",
    RESEND_API_KEY: "re_test_key",
    REMINDER_KEY: "test-reminder-key-0123456789abcdef",
    REMINDER_CRON_KEY: "test-cron-key-0123456789abcdef",
    CLERK_SECRET_KEY: "sk_test_clerk",
    CLERK_ISSUER: "https://clerk.test",
    // Google is optional in the app, but the tests need it switched on to prove
    // that a reschedule or a cancellation reaches the host's calendar.
    GOOGLE_CLIENT_ID: "google-client-id",
    GOOGLE_CLIENT_SECRET: "google-client-secret",
    GOOGLE_CONNECT_ON: "1",
    ...overrides,
  };
}

export const jsonResponse = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

// Replaces fetch for the duration of a test file. Everything the code may call
// is recorded, so a test can assert what was sent to whom.
export function mockNetwork() {
  const state = { mails: [], google: [], failMail: 0, jwk: null, clerkUser: null, unexpected: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || "GET").toUpperCase();
    if (u === "https://api.resend.com/emails") {
      const payload = JSON.parse(init.body);
      if (state.failMail > 0) {
        state.failMail -= 1;
        return new Response("upstream unavailable", { status: 503 });
      }
      state.mails.push(payload);
      return jsonResponse({ id: `mail_${state.mails.length}` });
    }
    if (u.startsWith("https://api.clerk.com/v1/users/")) {
      if (!state.clerkUser) return jsonResponse({ message: "missing test Clerk user" }, 404);
      return jsonResponse(state.clerkUser);
    }
    if (u === "https://oauth2.googleapis.com/token") return jsonResponse({ access_token: "google-access-token" });
    if (u.startsWith("https://www.googleapis.com/calendar/v3/")) {
      state.google.push({ url: u, method, body: init.body ? JSON.parse(init.body) : null });
      return method === "DELETE" ? new Response(null, { status: 204 }) : jsonResponse({ id: "evt_1" });
    }
    if (u.endsWith("/.well-known/jwks.json")) return jsonResponse({ keys: [state.jwk] });
    state.unexpected.push(`${method} ${u}`);
    throw new Error(`unexpected network call: ${method} ${u}`);
  };
  state.mailsTo = (addr) => state.mails.filter((m) => (m.to || []).includes(addr));
  return state;
}

export async function clerkKeys() {
  const kp = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const b64 = (buf) => Buffer.from(buf).toString("base64url");
  const enc = (o) => b64(new TextEncoder().encode(JSON.stringify(o)));
  return {
    jwk: { ...jwk, kid: "test-key", alg: "RS256", use: "sig" },
    async token(sub, { iss = "https://clerk.test", ttl = 3600 } = {}) {
      const h = enc({ alg: "RS256", typ: "JWT", kid: "test-key" });
      const p = enc({ iss, sub, exp: Math.floor(Date.now() / 1000) + ttl });
      const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(`${h}.${p}`));
      return `${h}.${p}.${b64(sig)}`;
    },
  };
}

export const authHeader = async (keys, sub) => ({ authorization: `Bearer ${await keys.token(sub)}` });

// A host with hours every day of the week, so a test can pick any future date.
export async function seedHost(env, {
  id = "u1", clerk = "user_host", slug = "thabo", tz = "Africa/Johannesburg",
  durations = [30], slotMin = null, email = "host@test.co.za", name = "Thabo Mokoena",
  hours = [[9 * 60, 12 * 60], [13 * 60, 17 * 60]], days = [0, 1, 2, 3, 4, 5, 6],
} = {}) {
  await env.DB.prepare(`INSERT INTO users (id, email, name, display_name, slug, timezone, meeting_title, durations, created_at, clerk_user_id)
      VALUES (?1,?2,?3,?4,?5,?6,'Intro call',?7,?8,?9)`)
    .bind(id, email, name, name, slug, tz, JSON.stringify(durations), new Date().toISOString(), clerk).run();
  for (const d of days) {
    for (const [s, e] of hours) {
      await env.DB.prepare("INSERT INTO availability (user_id, weekday, start_min, end_min) VALUES (?1,?2,?3,?4)")
        .bind(id, d, s, e).run();
    }
  }
  if (slotMin) {
    await env.DB.prepare("INSERT INTO host_settings (user_id, meeting_location, slot_min) VALUES (?1,'',?2)")
      .bind(id, slotMin).run();
  }
  return { id, slug, clerk, tz, email };
}

// A date far enough ahead that the slot endpoint never filters it out.
export const futureDate = (daysAhead = 30) => new Date(Date.now() + daysAhead * 86400000).toISOString().slice(0, 10);
export const pastDate = (daysAgo = 2) => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 10);
export const weekdayOf = (dateStr) => new Date(`${dateStr}T12:00:00Z`).getUTCDay();

export function post(path, body, headers = {}) {
  return new Request(`https://bookings.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
