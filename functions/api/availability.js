import { json, verifyClerk, currentUser } from "../_lib.js";

const MAX_PER_DAY = 6;

async function rows(env, userId) {
  return (await env.DB.prepare(
    "SELECT weekday, start_min, end_min FROM availability WHERE user_id = ?1 ORDER BY weekday, start_min").bind(userId).all()).results || [];
}

export async function onRequestGet({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);
  return json({ ranges: await rows(env, user.id) });
}

export async function onRequestPost({ request, env }) {
  const claims = await verifyClerk(request, env);
  const user = await currentUser(env.DB, claims);
  if (!user) return json({ error: "Not signed in" }, 401);

  let b = {};
  try { b = await request.json(); } catch { return json({ error: "Bad request" }, 400); }
  const list = Array.isArray(b.ranges) ? b.ranges : [];
  const clean = [];
  const perDay = {};

  for (const r of list) {
    const wd = Number(r.weekday), s = Number(r.start_min), e = Number(r.end_min);
    if (!Number.isInteger(wd) || wd < 0 || wd > 6) return json({ error: "Bad weekday." }, 400);
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e > 1440) return json({ error: "Bad time." }, 400);
    if (e <= s) return json({ error: "End time must be after start time." }, 400);
    // A day can hold several blocks (a morning and an evening, say), but they
    // must not overlap: an overlapping pair would offer the same time twice.
    perDay[wd] = perDay[wd] || [];
    if (perDay[wd].length >= MAX_PER_DAY) return json({ error: `A day can have at most ${MAX_PER_DAY} time blocks.` }, 400);
    if (perDay[wd].some((x) => s < x[1] && x[0] < e)) return json({ error: "Two of those blocks on the same day overlap." }, 400);
    perDay[wd].push([s, e]);
    clean.push([user.id, wd, s, e]);
  }

  clean.sort((a, c) => (a[1] - c[1]) || (a[2] - c[2]));
  const stmts = [env.DB.prepare("DELETE FROM availability WHERE user_id = ?1").bind(user.id)];
  for (const c of clean) stmts.push(env.DB.prepare("INSERT INTO availability (user_id, weekday, start_min, end_min) VALUES (?1,?2,?3,?4)").bind(...c));
  await env.DB.batch(stmts);

  return json({ ok: true, ranges: await rows(env, user.id) });
}
