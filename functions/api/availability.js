import { json, verifyClerk, currentUser } from "../_lib.js";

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
  for (const r of list) {
    const wd = Number(r.weekday), s = Number(r.start_min), e = Number(r.end_min);
    if (!Number.isInteger(wd) || wd < 0 || wd > 6) return json({ error: "Bad weekday." }, 400);
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e > 1440) return json({ error: "Bad time." }, 400);
    if (e <= s) return json({ error: "End time must be after start time." }, 400);
    clean.push([user.id, wd, s, e]);
  }

  const stmts = [env.DB.prepare("DELETE FROM availability WHERE user_id = ?1").bind(user.id)];
  for (const c of clean) stmts.push(env.DB.prepare("INSERT INTO availability (user_id, weekday, start_min, end_min) VALUES (?1,?2,?3,?4)").bind(...c));
  await env.DB.batch(stmts);

  return json({ ok: true, ranges: await rows(env, user.id) });
}
