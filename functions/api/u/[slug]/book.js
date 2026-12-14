import { json, hhmm, startTs, sendMail, buildIcs, whenIn, tzOk, rateLimit, clientIp } from "../../../_lib.js";
import { insertEvent } from "../../../_google.js";

// Public and unauthenticated, so it is rate limited: a burst of bookings from
// one address, or against one host, is refused before any row is written.
const IP_LIMIT = 12;          // bookings from one address...
const IP_WINDOW_MS = 10 * 60 * 1000;
const HOST_LIMIT = 40;        // ...and against one host's page...
const HOST_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_STEP = 15;

const limited = (retryAfter) => new Response(JSON.stringify({ error: "Too many booking attempts. Please wait a few minutes and try again." }),
  { status: 429, headers: { "content-type": "application/json", "retry-after": String(retryAfter || 60) } });

export async function onRequestPost({ params, request, env }) {
  const byIp = await rateLimit(env, `book:ip:${clientIp(request)}`, IP_LIMIT, IP_WINDOW_MS);
  if (!byIp.ok) return limited(byIp.retryAfter);
  const byHost = await rateLimit(env, `book:host:${params.slug}`, HOST_LIMIT, HOST_WINDOW_MS);
  if (!byHost.ok) return limited(byHost.retryAfter);

  const b = await request.json().catch(() => ({}));
  if (b.company_website) return json({ error: "That time is no longer available." }, 400); // honeypot
  const date = String(b.date || ""), startMin = Number(b.start_min), dur = Number(b.duration || 30);
  const name = String(b.guest_name || "").trim(), email = String(b.guest_email || "").trim().toLowerCase();
  // No default reminder: a guest who chose none gets none.
  const reminders = Array.isArray(b.reminders) ? [...new Set(b.reminders.map(Number).filter((n) => [15, 30, 60, 1440].includes(n)))].slice(0, 4) : [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(startMin) || !name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    return json({ error: "Please fill in your name and email." }, 400);

  const u = await env.DB.prepare(`SELECT u.id, u.slug, u.display_name, u.name, u.email, u.timezone, u.meeting_title, u.durations,
      h.meeting_location AS meeting_location
      FROM users u LEFT JOIN host_settings h ON h.user_id = u.id WHERE u.slug = ?1`).bind(params.slug).first();
  if (!u) return json({ error: "That time is no longer available." }, 404);

  const tz = u.timezone || "Africa/Johannesburg";
  const start = startTs(date, startMin, tz);
  if (!Number.isFinite(start)) return json({ error: "Pick a time first." }, 400);
  if (start <= Date.now()) return json({ error: "That time has already passed." }, 400);

  // The length must be one the host actually offers.
  let offered = [];
  try { offered = JSON.parse(u.durations || "[30]"); } catch (e) { offered = [30]; }
  if (!Array.isArray(offered) || !offered.length) offered = [30];
  if (!offered.includes(dur)) return json({ error: "That meeting length is not offered." }, 400);

  // The time must sit inside the host's own hours for that weekday.
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const windows = (await env.DB.prepare("SELECT start_min, end_min FROM availability WHERE user_id = ?1 AND weekday = ?2")
    .bind(u.id, weekday).all()).results || [];
  // The host's slot interval decides which starts exist: the same grid the
  // public slots endpoint publishes, counted from the start of each window.
  let step = DEFAULT_STEP;
  try {
    const hs = await env.DB.prepare("SELECT slot_min FROM host_settings WHERE user_id = ?1").bind(u.id).first();
    const n = Number(hs && hs.slot_min);
    if (Number.isFinite(n) && n >= 5 && n <= 240) step = n;
  } catch (e) {}

  const fits = windows.some((w) => startMin >= w.start_min && startMin + dur <= w.end_min && (startMin - w.start_min) % step === 0);
  if (!fits) return json({ error: "That time is outside the host's hours." }, 400);

  // One statement, so two guests racing for the same slot cannot both win.
  const id = crypto.randomUUID();
  const ins = await env.DB.prepare(`INSERT INTO bookings (id, user_id, date, start_min, duration, start_ts, guest_name, guest_email,
      notes, status, created_at, reminders, guest_tz)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,'confirmed',?10,?11,?12
      WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE user_id = ?2 AND date = ?3 AND status = 'confirmed'
        AND ?4 < start_min + duration AND start_min < ?13)`)
    .bind(id, u.id, date, startMin, dur, start, name, email, String(b.notes || ""), new Date().toISOString(),
      JSON.stringify(reminders), String(b.guest_tz || ""), startMin + dur).run();
  if (!ins.meta || ins.meta.changes !== 1) return json({ error: "That time is no longer available." }, 409);

  const hostName = u.display_name || u.name || "your host";
  const guestTzRaw = String(b.guest_tz || "");
  const guestTz = tzOk(guestTzRaw) ? guestTzRaw : tz;
  const when = `${date} at ${hhmm(startMin)} (${tz})`;
  const whenGuest = whenIn(start, guestTz);
  const guestLine = guestTz === tz ? "" : `That is ${when} for ${hostName}.\n`;
  const ics = buildIcs({
    uid: `${id}@bookings.nahalabs.co.za`, start, end: start + dur * 60000,
    summary: `${u.meeting_title || "Meeting"} with ${hostName}`, description: b.notes || "",
    location: u.meeting_location || "", organizer: u.email || env.FROM_EMAIL, attendee: email, tz,
    alarmMinutes: reminders.length ? Math.min(...reminders) : 0,
  });
  const icsName = "invite.ics";
  const res = await Promise.all([
    sendMail(env, { to: email, subject: `Confirmed: ${u.meeting_title || "Meeting"} with ${hostName} — ${whenGuest}`,
      text: `Hi ${name},\n\nYour booking with ${hostName} is confirmed for ${whenGuest}, your time.\n${guestLine}${u.meeting_location ? "Join link: " + u.meeting_location + "\n" : ""}\nA calendar invite is attached. Accept it to add the meeting to your calendar.\n\nNeed to change it? Reschedule or cancel: ${(env.SITE_URL || "https://bookings.nahalabs.co.za").replace(/\/+$/, "")}/b/${id}\n\nSee you then.`,
      icsName, ics }),
    sendMail(env, { to: u.email, subject: `New booking: ${name} — ${when}`,
      text: `New booking.\n\n${name} <${email}> booked ${u.meeting_title || "a meeting"} for ${when}${guestTz === tz ? "" : ` (${whenGuest} for the guest)`}.\n${b.notes ? "Notes: " + b.notes + "\n" : ""}${u.meeting_location ? "Join link: " + u.meeting_location + "\n" : ""}`,
      icsName, ics }),
  ]);

  // Optional: mirror the booking into the host's Google Calendar. A failure here
  // never affects the booking itself, which is already saved and emailed.
  let googleEventId = null;
  try {
    const ga = await env.DB.prepare("SELECT refresh_token FROM google_accounts WHERE user_id = ?1 AND calendar_write IS NOT NULL").bind(u.id).first();
    if (ga && ga.refresh_token) {
      googleEventId = await insertEvent(env, ga.refresh_token, {
        summary: `${u.meeting_title || "Meeting"} with ${name}`,
        description: `${name} <${email}>${b.notes ? "\n" + b.notes : ""}\n\nBooked through NahaLabs Bookings.`,
        location: u.meeting_location || "",
        start, end: start + dur * 60000, timeZone: tz,
      });
      if (googleEventId) await env.DB.prepare("UPDATE bookings SET google_event_id = ?1 WHERE id = ?2").bind(googleEventId, id).run();
    }
  } catch (e) {}

  return json({ ok: true, id, date, time: hhmm(startMin), start_ts: start, when: whenGuest, when_host: when, tz: guestTz,
    google_event: Boolean(googleEventId),
    location: u.meeting_location || "",
    reminders, mail: { guest: res[0].ok, host: res[1].ok } });
}
