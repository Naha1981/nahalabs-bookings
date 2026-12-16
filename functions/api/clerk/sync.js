// POST /api/clerk/sync { timezone }
// A session JWT establishes the Clerk subject; account email/name are fetched
// server-side and only a verified primary email can be linked to a legacy row.
import { json, verifyClerk, slugify, tzOk } from "../../_lib.js";

async function clerkUser(env, subject) {
  if (!env.CLERK_SECRET_KEY) return { error: "Clerk server key is not configured", status: 503 };
  try {
    const response = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(subject)}`, {
      headers: { authorization: `Bearer ${env.CLERK_SECRET_KEY}`, accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 404) return { error: "Clerk account was not found", status: 401 };
    if (!response.ok) return { error: "Could not verify account details with Clerk", status: 503 };
    const record = await response.json();
    if (record.id !== subject) return { error: "Clerk account identity did not match", status: 401 };
    const primary = (record.email_addresses || []).find((entry) => entry.id === record.primary_email_address_id);
    if (!primary || !primary.email_address || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(primary.email_address)
        || !primary.verification || primary.verification.status !== "verified") {
      return { error: "Verify your primary email address with Clerk before continuing", status: 403 };
    }
    const name = [record.first_name, record.last_name].filter(Boolean).join(" ").trim()
      || String(record.username || "").trim();
    return { email: primary.email_address.trim().toLowerCase(), name: name.slice(0, 120) };
  } catch (e) {
    return { error: "Could not verify account details with Clerk", status: 503 };
  }
}

async function byClerkId(db, subject) {
  return await db.prepare("SELECT id, slug, email, clerk_user_id FROM users WHERE clerk_user_id = ?1 LIMIT 1").bind(subject).first();
}

async function finishExisting(db, row, { subject, email, name }) {
  const conflict = await db.prepare("SELECT id FROM users WHERE lower(email) = ?1 AND id <> ?2 LIMIT 1")
    .bind(email, row.id).first();
  if (conflict) return { error: "This verified email is already linked to another account. Contact support." };
  await db.prepare(`UPDATE users SET email = ?1,
      name = CASE WHEN COALESCE(name,'') = '' THEN ?2 ELSE name END,
      display_name = CASE WHEN COALESCE(display_name,'') = '' THEN ?2 ELSE display_name END
    WHERE id = ?3 AND clerk_user_id = ?4`)
    .bind(email, name || "Your name", row.id, subject).run();
  const current = await byClerkId(db, subject);
  return current ? { ok: true, slug: current.slug } : { error: "Could not finish linking this account. Try again." };
}

export async function onRequestPost({ request, env }) {
  const claims = await verifyClerk(request, env);
  if (!claims || !/^[A-Za-z0-9_-]{1,255}$/.test(claims.sub || "")) return json({ error: "Not signed in" }, 401);
  if (!env.CLERK_SECRET_KEY) return json({ error: "Account verification is not configured" }, 503);

  const raw = await request.text().catch(() => "");
  if (raw.length > 4096) return json({ error: "Bad request" }, 400);
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch (e) { return json({ error: "Bad request" }, 400); }
  const requestedTimezone = String(body.timezone || "").trim();
  const timezone = requestedTimezone.length <= 100 && tzOk(requestedTimezone)
    ? requestedTimezone : "Africa/Johannesburg";

  const identity = await clerkUser(env, claims.sub);
  if (identity.error) return json({ error: identity.error }, identity.status);
  const { email, name } = identity;
  const db = env.DB;

  let existing = await byClerkId(db, claims.sub);
  if (existing) {
    const result = await finishExisting(db, existing, { subject: claims.sub, email, name });
    return result.ok ? json(result) : json({ error: result.error }, 409);
  }

  const legacy = await db.prepare("SELECT id, slug, email, clerk_user_id FROM users WHERE lower(email) = ?1 LIMIT 1")
    .bind(email).first();
  if (legacy) {
    if (legacy.clerk_user_id && legacy.clerk_user_id !== claims.sub) {
      return json({ error: "This email is already connected to another sign-in account. Contact support." }, 409);
    }
    if (!legacy.clerk_user_id) {
      const linked = await db.prepare(`UPDATE users SET clerk_user_id = ?1,
          email = ?2,
          name = CASE WHEN COALESCE(name,'') = '' THEN ?3 ELSE name END,
          display_name = CASE WHEN COALESCE(display_name,'') = '' THEN ?3 ELSE display_name END
        WHERE id = ?4 AND clerk_user_id IS NULL AND lower(email) = ?2`)
        .bind(claims.sub, email, name || "Your name", legacy.id).run();
      existing = await byClerkId(db, claims.sub);
      if (!existing && (!linked.meta || Number(linked.meta.changes) !== 1))
        return json({ error: "This account changed while it was being linked. Try again." }, 409);
      existing = existing || await byClerkId(db, claims.sub);
    }
    if (!existing) return json({ error: "Could not finish linking this account. Try again." }, 409);
    const result = await finishExisting(db, existing, { subject: claims.sub, email, name });
    return result.ok ? json(result) : json({ error: result.error }, 409);
  }

  const base = slugify(name || email.split("@")[0] || "host");
  const shortId = claims.sub.slice(-6).toLowerCase().replace(/[^a-z0-9]/g, "") || "host";
  const createdAt = new Date().toISOString();
  for (let attempt = 0; attempt < 10; attempt++) {
    const suffix = attempt === 0 ? "" : `-${shortId}${attempt > 1 ? `-${attempt}` : ""}`;
    const slug = `${base.slice(0, 48 - suffix.length)}${suffix}`;
    const statements = [db.prepare(`INSERT INTO users
      (id, email, name, display_name, slug, timezone, meeting_title, durations, created_at, clerk_user_id)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'Meeting', '[15,30]', ?7, ?1)`)
      .bind(claims.sub, email, name || "Your name", name || "Your name", slug, timezone, createdAt)];
    for (const weekday of [1, 2, 3, 4, 5]) {
      statements.push(db.prepare(`INSERT INTO availability (user_id, weekday, start_min, end_min)
        VALUES (?1, ?2, 540, 1020)`).bind(claims.sub, weekday));
    }
    try {
      await db.batch(statements);
      return json({ ok: true, slug });
    } catch (e) {
      existing = await byClerkId(db, claims.sub);
      if (existing) {
        const result = await finishExisting(db, existing, { subject: claims.sub, email, name });
        return result.ok ? json(result) : json({ error: result.error }, 409);
      }
      const emailOwner = await db.prepare("SELECT id FROM users WHERE lower(email) = ?1 LIMIT 1").bind(email).first();
      if (emailOwner) return json({ error: "This verified email is already linked to another account. Contact support." }, 409);
      const slugOwner = await db.prepare("SELECT id FROM users WHERE slug = ?1 LIMIT 1").bind(slug).first();
      if (!slugOwner) return json({ error: "Could not create the account. Try again." }, 503);
    }
  }
  return json({ error: "Could not reserve a booking-page link. Contact support." }, 503);
}
