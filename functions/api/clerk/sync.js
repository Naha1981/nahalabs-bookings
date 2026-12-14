// POST /api/clerk/sync { email, name, timezone }
// Creates the account during sign-up so a verified person always lands on their dashboard.
import { json, verifyClerk, slugify } from "../../_lib.js";

export async function onRequestPost({ request, env }) {
  const claims = await verifyClerk(request, env);
  if (!claims) return json({ error: "Not signed in" }, 401);
  const body = await request.json().catch(() => ({}));
  const email = String(body.email || "").trim().toLowerCase();
  const name = String(body.name || "").trim();
  const timezone = String(body.timezone || "Africa/Johannesburg");
  const db = env.DB;

  const existing = await db.prepare("SELECT slug FROM users WHERE clerk_user_id = ?1 OR id = ?1").bind(claims.sub).first();
  if (existing) {
    await db.prepare(`UPDATE users SET email = COALESCE(NULLIF(?2,''), email), name = COALESCE(NULLIF(?3,''), name),
        timezone = COALESCE(NULLIF(?4,''), timezone) WHERE clerk_user_id = ?1 OR id = ?1`)
      .bind(claims.sub, email, name, timezone).run();
    return json({ ok: true, slug: existing.slug });
  }

  const base = slugify(name || email.split("@")[0] || "host");
  let slug = base, n = 1;
  while (await db.prepare("SELECT 1 FROM users WHERE slug = ?1").bind(slug).first()) slug = `${base}-${++n}`;

  await db.prepare(`INSERT INTO users (id, email, name, display_name, slug, timezone, meeting_title, durations, created_at, clerk_user_id)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'Meeting', '[15,30]', ?7, ?1)`)
    .bind(claims.sub, email, name, name || "Your name", slug, timezone, new Date().toISOString()).run();
  await db.batch([1, 2, 3, 4, 5].map((d) =>
    db.prepare("INSERT INTO availability (user_id, weekday, start_min, end_min) VALUES (?1, ?2, 540, 1020)").bind(claims.sub, d)));
  return json({ ok: true, slug });
}
