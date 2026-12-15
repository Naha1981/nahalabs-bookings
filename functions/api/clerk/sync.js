// POST /api/clerk/sync
// Identity data comes from Clerk's authenticated Backend API, never from a
// browser-supplied email address. Existing hosts are linked by verified email
// without changing their saved time zone or booking data.
import { json, verifyClerk, slugify, tzOk } from "../../_lib.js";

async function verifiedClerkProfile(env, userId, claims) {
  if (env.CLERK_SECRET_KEY) {
    const response = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`, {
      headers: { authorization: `Bearer ${env.CLERK_SECRET_KEY}` },
    });
    if (!response.ok) throw new Error(`Clerk user lookup failed (${response.status})`);
    const user = await response.json();
    const emails = Array.isArray(user.email_addresses) ? user.email_addresses : [];
    const primary = emails.find((e) => e.id === user.primary_email_address_id);
    const verified = (primary && primary.verification && primary.verification.status === "verified" ? primary : null)
      || emails.find((e) => e.verification && e.verification.status === "verified");
    if (!verified || !verified.email_address) throw new Error("A verified email address is required.");
    const name = [user.first_name, user.last_name].filter(Boolean).join(" ").trim()
      || String(user.username || "").trim();
    return { email: String(verified.email_address).trim().toLowerCase(), name };
  }

  // A custom Clerk session JWT may carry a verified email claim. Never fall
  // back to request-body values because those are controlled by the browser.
  const verifiedClaim = claims.email_verified === true || claims.email_verified === "true";
  if (verifiedClaim && claims.email) return {
    email: String(claims.email).trim().toLowerCase(),
    name: String(claims.name || "").trim(),
  };
  throw new Error("CLERK_SECRET_KEY is not configured and the session has no verified email claim.");
}

export async function onRequestPost({ request, env }) {
  const claims = await verifyClerk(request, env);
  if (!claims) return json({ error: "Not signed in" }, 401);

  let profile;
  try {
    profile = await verifiedClerkProfile(env, claims.sub, claims);
  } catch (e) {
    const message = String((e && e.message) || e);
    return json({ error: message }, message.includes("verified email") ? 403 : 503);
  }
  const { email, name } = profile;
  if (!email || email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    return json({ error: "Clerk did not return a valid verified email address." }, 403);

  const body = await request.json().catch(() => ({}));
  const requestedZone = String(body.timezone || "");
  const timezone = tzOk(requestedZone) ? requestedZone : "Africa/Johannesburg";
  const db = env.DB;

  // Preserve the durable account row if this user predates the current Clerk ID.
  let existing = await db.prepare("SELECT * FROM users WHERE clerk_user_id = ?1 OR id = ?1").bind(claims.sub).first();
  if (!existing) {
    existing = await db.prepare("SELECT * FROM users WHERE lower(email) = ?1").bind(email).first();
    if (existing) {
      await db.prepare("UPDATE users SET clerk_user_id = ?1 WHERE id = ?2").bind(claims.sub, existing.id).run();
    }
  }

  if (existing) {
    const conflict = await db.prepare("SELECT id FROM users WHERE lower(email) = ?1 AND id <> ?2").bind(email, existing.id).first();
    if (conflict) return json({ error: "This verified email is linked to another booking account. Contact support." }, 409);
    await db.prepare("UPDATE users SET email = ?1, name = COALESCE(NULLIF(?2,''), name), clerk_user_id = ?3 WHERE id = ?4")
      .bind(email, name, claims.sub, existing.id).run();
    // Do not change timezone on login. A travelling host's laptop must not
    // silently move the working hours and appointments in their booking page.
    return json({ ok: true, slug: existing.slug, linked: true });
  }

  const base = slugify(name || email.split("@")[0] || "host");
  let slug = base, n = 1;
  while (await db.prepare("SELECT 1 FROM users WHERE slug = ?1").bind(slug).first()) slug = `${base}-${++n}`;
  await db.prepare(`INSERT INTO users (id, email, name, display_name, slug, timezone, meeting_title, durations, created_at, clerk_user_id)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'Meeting', '[15,30]', ?7, ?1)`)
    .bind(claims.sub, email, name, name || "Your name", slug, timezone, new Date().toISOString()).run();
  await db.batch([1, 2, 3, 4, 5].map((d) =>
    db.prepare("INSERT INTO availability (user_id, weekday, start_min, end_min) VALUES (?1, ?2, 540, 1020)").bind(claims.sub, d)));
  return json({ ok: true, slug, created: true });
}
