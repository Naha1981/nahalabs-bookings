/* NahaLabs Bookings - front end */
const $ = (s, r) => (r || document).querySelector(s);
const app = $("#app"), nav = $("#nav"), navx = $("#navx"), foot = $("#foot");
const esc = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function hm(m) { return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"); }
function pm(s) { const [h, m] = s.split(":").map(Number); return h * 60 + m; }
function remLabel(m) { return m === 15 ? "15 minutes" : m === 30 ? "30 minutes" : m === 60 ? "1 hour" : m === 1440 ? "1 day" : m + " minutes"; }
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("on"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("on"), 2600); }
async function api(path, body) {
  const isPublic = path.startsWith("/api/u/") || path.startsWith("/api/b/") || path.startsWith("/api/public-config");
  const t = isPublic ? null : await clerkToken();
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (t) headers["Authorization"] = "Bearer " + t;
  const r = await fetch(path, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
  let j = {}; try { j = await r.json(); } catch (e) { }
  return { ok: r.ok, status: r.status, ...j };
}
let publicConfigPromise;
function publicConfig() {
  if (!publicConfigPromise) publicConfigPromise = fetch("/api/public-config").then(async response => {
    if (!response.ok) throw new Error("public config unavailable");
    return await response.json();
  }).catch(() => ({ turnstile_required: true, turnstile_site_key: "" }));
  return publicConfigPromise;
}
async function waitForTurnstile() {
  for (let i = 0; i < 100; i++) {
    if (window.turnstile && typeof window.turnstile.render === "function") return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

/* ---------- Clerk auth ---------- */
const clerkReady = (async () => {
  for (let i = 0; i < 200; i++) { if (window.Clerk && window.Clerk.load) break; await new Promise(r => setTimeout(r, 100)); }
  const c = window.Clerk;
  if (!c) { console.warn("Clerk script missing"); return null; }
  if (c.loaded) return c;
  try { await c.load(); } catch (e) { console.warn("clerk load error", e); }
  return c.loaded ? c : null;
})();
async function clerkToken() {
  const c = await clerkReady;
  if (!c || !c.session) return null;
  try { return await c.session.getToken(); } catch (e) { return null; }
}
async function clerkUser() { const c = await clerkReady; return c ? c.user : null; }
async function clerkSync() {
  const u = await clerkUser(); if (!u) return null;
  const email = (u.primaryEmailAddress && u.primaryEmailAddress.emailAddress) || "";
  const name = u.fullName || [u.firstName, u.lastName].filter(Boolean).join(" ") || "";
  let timezone = ""; try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { }
  return await api("/api/clerk/sync", { email, name, timezone });
}
async function clerkAuthed() { const t = await clerkToken(); return !!t; }
function mountClerk(kind) {
  const el = $("#clerk-mount");
  if (!el) return;
  clerkReady.then(c => {
    if (!c) { el.innerHTML = '<p class="err">Sign-in could not load. Refresh the page.</p>'; return; }
    const opts = { appearance: { variables: { colorPrimary: "#0A1F1A", borderRadius: "10px", fontFamily: "inherit" } } };
    c.addListener(async ({ session }) => {
      if (!session) return;
      const s = await clerkSync();
      if (s && s.ok) go("/app");
    });
    if (c.session) { clerkSync().then(s => { if (s && s.ok) go("/app"); }); return; }
    try {
      if (kind === "signup") c.mountSignUp(el, opts);
      else c.mountSignIn(el, opts);
    } catch (e) { console.warn("clerk mount failed", e); el.innerHTML = '<p class="err">Sign-in could not load. Refresh the page.</p>'; }
  });
}
function go(p) { const menu = $("#navlinks"); if (menu) menu.style.display = ""; history.pushState({}, "", p); route(); window.scrollTo(0, 0); }
window.onpopstate = route;
document.addEventListener("click", e => {
  const a = e.target.closest("a[data-go]");
  if (a) { e.preventDefault(); go(a.getAttribute("href")); return; }
  const an = e.target.closest("a[data-anchor]");
  if (an) { e.preventDefault(); const menu = $("#navlinks"); if (menu) menu.style.display = ""; const id = an.getAttribute("href").split("#")[1]; if (location.pathname !== "/") { go("/"); setTimeout(() => { const el = document.getElementById(id); if (el) el.scrollIntoView({ behavior: "smooth" }); }, 60); } else { const el = document.getElementById(id); if (el) el.scrollIntoView({ behavior: "smooth" }); } }
});

/* ---------- icons ---------- */
const I = {
    ms: '<svg class="gicon" viewBox="0 0 23 23" aria-hidden="true"><rect x="1" y="1" width="10" height="10" fill="#F25022"/><rect x="12" y="1" width="10" height="10" fill="#7FBA00"/><rect x="1" y="12" width="10" height="10" fill="#00A4EF"/><rect x="12" y="12" width="10" height="10" fill="#FFB900"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="3" y="6" width="12" height="12" rx="2.5"/><path d="M15 10.5 21 7v10l-6-3.5z"/></svg>',
  cal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M8 3v4M16 3v4M3 11h18"/></svg>',
  bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M18 9a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6"/><path d="M10.5 20a2 2 0 0 0 3 0"/></svg>',
  link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11z"/><circle cx="12" cy="10" r="2.6"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="m12 3 2.4 5.6L20 11l-5.6 2.4L12 19l-2.4-5.6L4 11l5.6-2.4z"/></svg>',
  users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="9" cy="8" r="3.2"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 5.5a3.2 3.2 0 0 1 0 6M17.5 20a6.6 6.6 0 0 0-2-4.7"/></svg>'
};

/* ---------- nav / footer ---------- */
function setTheme() { const d = document.documentElement; d.dataset.theme = d.dataset.theme === "dark" ? "light" : "dark"; try { localStorage.setItem("nb_theme", d.dataset.theme); } catch (e) { } }
function themeBtn() { return '<button class="icon-btn" id="tg" aria-label="Toggle colour theme">' + (document.documentElement.dataset.theme === "dark" ? "☀" : "☾") + "</button>"; }
function wireMobileNav() {
  const button = $("#burger"), links = $("#navlinks");
  if (!button || !links) return;
  button.onclick = () => {
    const open = getComputedStyle(links).display !== "none";
    links.style.display = open ? "none" : "flex";
  };
}
function showMobileAuth(show) {
  document.querySelectorAll("#navlinks .mobile-auth").forEach(link => { link.hidden = !show; });
}
function navPublic() {
  showMobileAuth(true);
  navx.innerHTML = '<a class="btn btn-ghost" href="/login" data-go>Sign in</a><a class="btn btn-dark" href="/signup" data-go>Sign up</a>' + themeBtn();
  $("#tg").onclick = () => { setTheme(); navPublic(); };
  wireMobileNav();
}
function navGuest() {
  showMobileAuth(true);
  navx.innerHTML = themeBtn();
  const t = $("#tg"); if (t) t.onclick = () => { setTheme(); navGuest(); };
  const nl = $("#navlinks"); if (nl) nl.style.display = "none";
  wireMobileNav();
}
function navPrivate() {
  showMobileAuth(false);
  navx.innerHTML = '<a class="btn btn-ghost" href="/app" data-go>Dashboard</a><button class="btn btn-outline" id="lo">Log out</button>' + themeBtn();
  $("#tg").onclick = () => { setTheme(); navPrivate(); };
  wireMobileNav();
  $("#lo").onclick = async () => { const c = await clerkReady; if (c) { try { await c.signOut(); } catch (e) { } } go("/"); };
}
function footer() {
  foot.classList.remove("hide");
  foot.innerHTML = `<div class="wrap"><div class="cols">
    <div><div class="brand"><span class="mark">N</span> NahaLabs</div>
      <p class="small" style="margin-top:14px;max-width:280px;opacity:.8">An early-release product for simple one-to-one booking pages. Email and calendar behavior depends on configuration.</p></div>
    <div><h4>Product</h4><a href="/#product" data-anchor>Booking page</a><a href="/#reminders" data-anchor>Reminders</a><a href="/#how" data-anchor>How it works</a></div>
    <div><h4>Account</h4><a href="/login" data-go>Log in</a><a href="/signup" data-go>Create an account</a><a href="/forgot" data-go>Reset password</a></div>
    <div><h4>Policies and contact</h4><p class="small" style="max-width:260px;opacity:.8">Privacy and terms are not yet published. Please do not submit sensitive information.</p><a href="https://nahalabs.co.za" target="_blank" rel="noopener">NahaLabs website</a></div>
  </div><div class="bottom"><span>© ${new Date().getFullYear()} NahaLabs. All rights reserved.</span><span>Made in South Africa</span></div></div>`;
}
window.addEventListener("scroll", () => { nav.classList.toggle("scrolled", window.scrollY > 6); }, { passive: true });
function reveals() {
  const els = document.querySelectorAll(".reveal");
  if (!("IntersectionObserver" in window)) { els.forEach(e => e.classList.add("in")); return; }
  const io = new IntersectionObserver((entries) => entries.forEach(en => { if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); } }), { rootMargin: "0px 0px -12% 0px", threshold: .08 });
  els.forEach(e => io.observe(e));
}

/* ---------- router ---------- */
function route() {
  const p = location.pathname.replace(/\/+$/, "") || "/";
  if (location.search.indexOf("__clerk") !== -1) return ssoCallback();
  if (p.startsWith("/u/")) return booking(p.split("/")[2]);
  if (p.startsWith("/b/")) return manage(p.split("/")[2]);
  if (p === "/app") return dash();
  if (p === "/login") return login();
  if (p === "/signup") return signup();
  if (p === "/sso-callback") return ssoCallback();
  if (p === "/forgot" || p === "/reset") return login();
  if (p === "/") { home(); clerkReady.then(c => { if (c && c.session && location.pathname === "/") go("/app"); }); return; }
  return home();
}

/* ---------- home ---------- */
const TABS = [
  { id: "book", icon: I.cal, label: "Booking page", chip: "One-to-one bookings", title: "A straightforward page for one-to-one meetings", body: "Set one meeting title, your weekly hours, and the lengths you offer. Share one link; guests choose a time in their selected time zone.", mock: "slots" },
  { id: "remind", icon: I.bell, label: "Reminders", chip: "Scheduled reminders", title: "Choose when a reminder is scheduled", body: "Select 15 minutes, 30 minutes, 1 hour, or 1 day before. Email delivery depends on the configured mail provider and scheduler.", mock: "remind" },
  { id: "invite", icon: I.cal, label: "Calendar file", chip: "Calendar file", title: "A standard .ics invitation", body: "Booking emails include an .ics invitation when the mail provider accepts the message. Calendar apps may display it differently.", mock: "invite" },
  { id: "hours", icon: I.clock, label: "Your hours", chip: "Weekly availability", title: "Publish your weekly availability", body: "Set recurring weekly time blocks, meeting lengths, and a booking window. Exceptions, buffers, and date-specific overrides are not included.", mock: "hours" }
];
function mockFor(kind) {
  if (kind === "slots") return '<div class="mock-card"><div class="mock-row"><div class="avatar">LB</div><div><b style="font-size:14px">Intro call</b><div class="small mut">30 min · Africa/Johannesburg</div></div></div><div class="slotgrid"><div class="slot">09:00</div><div class="slot on">09:30</div><div class="slot">10:00</div><div class="slot">10:30</div><div class="slot">11:00</div><div class="slot">11:30</div></div></div>';
  if (kind === "remind") return '<div class="mock-card"><div class="mock-row"><div class="avatar">' + I.bell + '</div><div><b style="font-size:14px">Reminders</b><div class="small mut">Scheduled before the meeting</div></div></div><div style="margin-top:12px;display:grid;gap:8px"><div class="pill-ok">15 minutes before</div><div class="pill-ok" style="background:#F1F0EA;color:#6B5B33">1 day before</div></div></div>';
  if (kind === "invite") return '<div class="mock-card"><div class="mock-row"><div class="avatar">' + I.cal + '</div><div><b style="font-size:14px">meeting.ics</b><div class="small mut">Standard .ics invitation</div></div></div><div class="pill-ok" style="margin-top:14px">' + "Calendar file created" + '</div></div>';
  return '<div class="mock-card"><div class="mock-row"><div class="avatar">' + I.clock + '</div><div><b style="font-size:14px">Weekly hours</b><div class="small mut">Mon–Fri · 09:00–17:00</div></div></div><div style="margin-top:12px;display:grid;gap:6px">' + ["Mon", "Tue", "Wed", "Thu", "Fri"].map(d => '<div style="display:flex;justify-content:space-between;font-size:12.5px;color:#3E5A50"><span>' + d + '</span><span>09:00 – 17:00</span></div>').join("") + '</div></div>';
}
async function home() {
  navPublic(); footer();
  if ($("#tg")) $("#tg").onclick = () => { setTheme(); home(); };
  app.innerHTML = `
  <section class="hero">
    <div class="hero-card">
      <div class="hero-in">
        <h1>Simple one-to-one<br>booking pages.</h1>
        <p class="sub">Share your availability, let guests pick a time, and keep the booking in one place.</p>
        <div class="hero-cta">
          <a class="btn btn-white btn-lg" href="/signup" data-go>Create your booking page</a>
        </div>
        <p class="hero-alt">Early release: one host, one meeting type, and recurring weekly hours.</p>
      </div>
      <div class="prod" id="product">
        <div class="tabs" role="tablist" aria-label="Product">
          <button class="tab-nav" id="tprev" aria-label="Previous">‹</button>
          ${TABS.map((t, i) => `<button class="tab" role="tab" data-tab="${t.id}" aria-selected="${i === 0}" title="${t.label}" aria-label="${t.label}">${t.icon}</button>`).join("")}
          <button class="tab-nav" id="tnext" aria-label="Next">›</button>
        </div>
        <div class="float-card" id="fcard"></div>
      </div>
    </div>
  </section>

  <section class="section tight" id="reminders">
    <div class="wrap split">
      <div class="reveal">
        <div class="chip"><span class="dot"></span> Scheduling</div>
        <h2 class="display" style="margin-top:14px">A simple booking flow</h2>
        <div class="acc" id="acc">
          <div class="acc-item open"><button class="acc-head">${I.cal} Reminders that fit the meeting</button><div class="acc-body"><p>15 minutes, 30 minutes, 1 hour or 1 day before.</p></div></div>
          <div class="acc-item"><button class="acc-head">${I.users} One meeting type</button><div class="acc-body"><p>Set one title and choose which meeting lengths guests can book.</p></div></div>
          <div class="acc-item"><button class="acc-head">${I.link} One link, everywhere</button><div class="acc-body"><p>Email signature, proposal or WhatsApp.</p></div></div>
          <div class="acc-item"><button class="acc-head">${I.clock} Hours you control</button><div class="acc-body"><p>Change your week, the page updates.</p></div></div>
        </div>
      </div>
      <div class="acc-panel reveal"><div class="acc-visual">
        <div class="mock-row"><div class="avatar">LB</div><div><b style="font-size:14px">Intro call</b><div class="small mut">30 min · pick a time</div></div></div>
        <div class="slotgrid"><div class="slot">09:00</div><div class="slot">09:30</div><div class="slot on">10:00</div><div class="slot">10:30</div><div class="slot">11:00</div><div class="slot">11:30</div></div>
        <div style="margin-top:14px;border-top:1px solid #EFF3F1;padding-top:12px;display:grid;gap:8px">
          <div class="small" style="font-weight:600">Remind me before the meeting</div>
          <div class="small mut">☑ 15 minutes &nbsp; ☐ 30 minutes &nbsp; ☑ 1 hour &nbsp; ☐ 1 day</div>
        </div>
      </div></div>
    </div>
  </section>

  <section class="section tight" id="how">
    <div class="wrap">
      <div class="center reveal" style="margin-bottom:44px"><p class="eyebrow">How it works</p><h2 class="display">How the booking page works</h2></div>
      <div class="grid-3">
        <div class="tile reveal"><div class="ic">${I.users}</div><h3>1. Create your account</h3><p>Name, title, hours. Two minutes.</p></div>
        <div class="tile reveal"><div class="ic">${I.link}</div><h3>2. Share your link</h3><p>Your real availability, in their time zone.</p></div>
        <div class="tile reveal"><div class="ic">${I.bell}</div><h3>3. It handles the rest</h3><p>Booking details are saved; email messages depend on provider setup.</p></div>
      </div>
    </div>
  </section>

  <section class="section tight">
    <div class="wrap">
      <div class="center reveal" style="margin-bottom:44px"><p class="eyebrow">Included in this release</p><h2 class="display">The essentials for one-to-one bookings</h2></div>
      <div class="grid-3">
        <div class="tile reveal"><div class="ic">${I.spark}</div><h3>Host details</h3><p>Set a meeting title and share your available times.</p></div>
        <div class="tile reveal"><div class="ic">${I.cal}</div><h3>Calendar file</h3><p>A standard .ics attachment is generated for booking emails.</p></div>
        <div class="tile reveal"><div class="ic">${I.bell}</div><h3>Reminder options</h3><p>Choose reminder times; delivery depends on the email and scheduler setup.</p></div>
      </div>
    </div>
  </section>

  <section class="band">
    <div class="band-in reveal">
      <h2>Start with one simple<br>booking page.</h2>
      <p class="release-note">This early release is for one host and one meeting type. Team and group bookings, payments, video integrations, Outlook sync, embeds, and webhooks are not included. It is not a Calendly or Cal.com replacement.</p>
      <a class="btn btn-white btn-lg" href="/signup" data-go>Create an account</a>
    </div>
  </section>`;
  renderTab(0);
  $("#tprev").onclick = () => renderTab((curTab + TABS.length - 1) % TABS.length);
  $("#tnext").onclick = () => renderTab((curTab + 1) % TABS.length);
  document.querySelectorAll("[data-tab]").forEach(b => b.onclick = () => renderTab(TABS.findIndex(t => t.id === b.dataset.tab)));
  document.querySelectorAll(".acc-head").forEach(h => h.onclick = () => { const it = h.parentElement; const open = it.classList.contains("open"); document.querySelectorAll(".acc-item").forEach(x => x.classList.remove("open")); if (!open) it.classList.add("open"); });
    reveals();
}
let curTab = 0;
function renderTab(i) {
  curTab = i; const t = TABS[i];
  document.querySelectorAll("[data-tab]").forEach(b => b.setAttribute("aria-selected", String(b.dataset.tab === t.id)));
  const c = $("#fcard");
  c.style.animation = "none"; void c.offsetWidth; c.style.animation = "";
  c.innerHTML = `<div><span class="chip"><span class="dot"></span> ${t.chip}</span><h2 style="margin-top:14px">${t.title}</h2><p>${t.body}</p><a class="learn" href="/signup" data-go>Get started ${I.arrow}</a></div><div class="mock">${mockFor(t.mock)}</div>`;
}

/* ---------- auth screens ---------- */
function authShell(inner) {
  foot.innerHTML = "";
  app.innerHTML = `<div class="auth"><div class="auth-card">${inner}</div></div>`;
}
// AUTHENTICATION IS EMAIL ONLY, decided 10 Dec 2026: an email address and a six-digit code.
// There is no social or third-party sign-in route, by design.
function authButtons() { return ""; }
function wireAuthButtons() {}
function authNote(msg, kind) {
  const el = $("#anote"); if (!el) return;
  el.textContent = msg || "";
  el.style.color = kind === "ok" ? "var(--ok)" : "var(--err)";
}
function busy(on, label) {
  const b = $("#asubmit"); if (!b) return;
  b.disabled = !!on;
  b.textContent = on ? (label || "Please wait…") : (b.dataset.label || "Continue");
}
async function signInStart(email) {
  const c = await clerkReady;
  if (!c) throw new Error("Sign-in could not load. Refresh the page.");
  const created = await c.client.signIn.create({ identifier: email });
  const factors = created.supportedFirstFactors || [];
  const emailFactor = factors.find(f => f.strategy === "email_code");
  if (!emailFactor) throw new Error("That account cannot sign in with a code. Please contact NahaLabs support.");
  await created.prepareFirstFactor({ strategy: "email_code", emailAddressId: emailFactor.emailAddressId });
  return created;
}
async function signInVerify(si, code) {
  const c = await clerkReady;
  const res = await si.attemptFirstFactor({ strategy: "email_code", code });
  if (res.status === "complete") { await c.setActive({ session: res.createdSessionId }); return true; }
  return false;
}
async function signUpStart(email, first, last) {
  const c = await clerkReady;
  if (!c) throw new Error("Sign-up could not load. Refresh the page.");
  const su = await c.client.signUp.create({ emailAddress: email, firstName: first || undefined, lastName: last || undefined });
  await su.prepareEmailAddressVerification({ strategy: "email_code" });
  return su;
}
async function signUpVerify(su, code) {
  const c = await clerkReady;
  const res = await su.attemptEmailAddressVerification({ code });
  if (res.status === "complete") { await c.setActive({ session: res.createdSessionId }); return true; }
  return false;
}
async function login() {
  const existing = await clerkReady;
  if (existing && existing.session) { const s0 = await clerkSync(); if (s0 && s0.ok) { go("/app"); return; } }
  navPublic();
  authShell(`
    <h1>Log in to your account</h1>
    <form id="af">
      <div class="field" id="emailf"><label for="ae">Email</label><input class="input" id="ae" type="email" autocomplete="email" placeholder="you@company.com" required></div>
      <div class="field hide" id="codef"><label for="ac">Six-digit code</label><input class="input" id="ac" inputmode="numeric" autocomplete="one-time-code" placeholder="123456" maxlength="6"></div>
      <button class="btn btn-dark btn-block" id="asubmit" data-label="Continue with email" type="submit">Continue with email</button>
      ${authButtons()}
      <div class="err" id="anote" role="alert"></div>
    </form>
    <p class="auth-foot">Don't have an account? <a href="/signup" data-go>Create an account</a></p>`);
  wireAuthButtons();
  let si = null;
  $("#af").onsubmit = async e => {
    e.preventDefault();
    authNote("");
    try {
      if (!si) {
        busy(true, "Sending code…");
        si = await signInStart($("#ae").value.trim());
        $("#emailf").classList.add("hide"); $("#codef").classList.remove("hide");
        $("#asubmit").dataset.label = "Sign in"; busy(false);
        $("#ac").focus();
        authNote("We emailed you a six-digit code. It expires in a few minutes.", "ok");
        return;
      }
      busy(true, "Checking…");
      const ok = await signInVerify(si, $("#ac").value.trim());
      if (ok) { await clerkSync(); go("/app"); return; }
      busy(false); authNote("That code did not work. Check it and try again.");
    } catch (err) {
      busy(false);
      const msg = String(err && err.message || err);
      authNote(/Couldn't find|not found|form_identifier_not_found/i.test(msg) ? "No account found for that email. Sign up instead." : msg);
    }
  };
}
async function signup() {
  const existing = await clerkReady;
  if (existing && existing.session) { const s0 = await clerkSync(); if (s0 && s0.ok) { go("/app"); return; } }
  navPublic();
  authShell(`
    <h1>Create your account</h1>
    <form id="af">
      <div class="field" id="namef"><label for="an">Full name</label><input class="input" id="an" autocomplete="name" placeholder="Your name" required></div>
      <div class="field" id="emailf"><label for="ae">Work email</label><input class="input" id="ae" type="email" autocomplete="email" placeholder="you@company.com" required></div>
      <div class="field hide" id="codef"><label for="ac">Six-digit code</label><input class="input" id="ac" inputmode="numeric" autocomplete="one-time-code" placeholder="123456" maxlength="6"></div>
      <button class="btn btn-dark btn-block" id="asubmit" data-label="Create my booking page" type="submit">Create my booking page</button>
      ${authButtons()}
      <div class="err" id="anote" role="alert"></div>
    </form>
    <p class="auth-foot">Already have an account? <a href="/login" data-go>Log in</a></p>`);
  wireAuthButtons();
  let su = null;
  $("#af").onsubmit = async e => {
    e.preventDefault();
    authNote("");
    try {
      if (!su) {
        busy(true, "Sending code…");
        const nm = $("#an").value.trim(), parts = nm.split(/\s+/);
        su = await signUpStart($("#ae").value.trim(), parts[0] || "", parts.slice(1).join(" ") || "");
        $("#emailf").classList.add("hide"); $("#namef").classList.add("hide"); $("#codef").classList.remove("hide");
        $("#asubmit").dataset.label = "Verify and continue"; busy(false);
        $("#ac").focus();
        authNote("We emailed you a six-digit code to confirm your address.", "ok");
        return;
      }
      busy(true, "Checking…");
      const ok = await signUpVerify(su, $("#ac").value.trim());
      if (ok) { await clerkSync(); go("/app"); return; }
      busy(false); authNote("That code did not work. Check it and try again.");
    } catch (err) {
      busy(false);
      authNote(String(err && err.message || err));
    }
  };
}
async function ssoCallback() {
  navPublic();
  authShell(`<h1>Signing you in…</h1><p class="mut small">One moment while we finish signing you in.</p>`);
  const c = await clerkReady;
  if (c) {
    try { if (typeof c.handleRedirectCallback === "function") await c.handleRedirectCallback({}); } catch (e) { console.warn("redirect callback", e); }
    if (c.session) { await clerkSync(); go("/app"); return; }
  }
  setTimeout(async () => {
    const c2 = await clerkReady;
    if (c2 && c2.session) { await clerkSync(); go("/app"); } else { go("/login"); }
  }, 3000);
}

/* ---------- dashboard ---------- */
async function dash() {
  let me = await api("/api/me");
  if (!me.ok) {
    // the session token can take a moment to be usable after sign-in; retry before bouncing to /login
    for (let i = 0; i < 4 && !me.ok; i++) {
      await clerkSync();
      me = await api("/api/me");
      if (!me.ok) await new Promise(r => setTimeout(r, 350));
    }
  }
  if (me.ok && (!me.availability || !me.availability.length)) {
    await new Promise(r => setTimeout(r, 600));
    const again = await api("/api/me");
    if (again.ok) me = again;
  }
  const me2 = me;
  if (!me2.ok) return go("/login");
  navPrivate(); footer();
  const u = me2.user, base = u.site_url || location.origin, link = base + "/u/" + u.slug;
  const settingsResponse = await api("/api/host/settings");
  const hostSettings = settingsResponse.ok ? settingsResponse : {
    meeting_title: u.meeting_title, durations: u.durations || [30],
    slot_min: u.slot_min || 15, min_notice_min: (me2.booking_settings || {}).min_notice_min ?? 60,
    max_days_ahead: (me2.booking_settings || {}).max_days_ahead ?? 90,
  };
  const savedDurations = Array.isArray(hostSettings.durations) && hostSettings.durations.length ? hostSettings.durations.map(Number) : [30];
  const durationChoices = [...new Set([...savedDurations, 15, 30, 45, 60, 90, 120])].sort((a, b) => a - b);
  const tzs = (Intl.supportedValuesOf ? Intl.supportedValuesOf("timeZone") : ["Africa/Johannesburg"]);
  const av = {}; (me.availability || []).forEach(r => { (av[r.weekday] = av[r.weekday] || []).push(r); });
  const order = [1, 2, 3, 4, 5, 6, 0];
  app.innerHTML = `<div class="dash">
    <div class="dash-head"><div><h1>Hello, ${esc((u.display_name || "").split(" ")[0] || "there")}</h1></div></div>
    <div class="card booking-defaults" style="margin-bottom:22px"><h2>Your booking defaults</h2>
      <div class="field"><label for="mt">Meeting title</label><input class="input" id="mt" maxlength="100" value="${esc(hostSettings.meeting_title || u.meeting_title)}"></div>
      <div class="booking-settings-grid">
        <fieldset class="durations-field"><legend>Meeting lengths guests can choose</legend>
          <div class="duration-checks">${durationChoices.map(minutes => `<label class="duration-check"><input type="checkbox" name="offered-duration" value="${minutes}" ${savedDurations.includes(minutes) ? "checked" : ""}><span>${lenLabel(minutes)}</span></label>`).join("")}</div>
          <div class="note">Select one or more offered lengths.</div>
        </fieldset>
        <div class="booking-window-fields">
          <div class="field"><label for="mn">Minimum notice</label><div class="number-suffix"><input class="input" id="mn" type="number" min="0" max="43200" step="15" value="${Number(hostSettings.min_notice_min ?? 60)}"><span>minutes</span></div></div>
          <div class="field"><label for="mh">Maximum booking horizon</label><div class="number-suffix"><input class="input" id="mh" type="number" min="1" max="730" step="1" value="${Number(hostSettings.max_days_ahead ?? 90)}"><span>days</span></div></div>
        </div>
      </div>
      <div class="err" id="hse" role="alert"></div><button class="btn btn-dark" id="ps">Save booking settings</button>
    </div>
    <div class="card" style="margin-bottom:22px"><h2>Your booking link</h2><div class="copyrow"><input class="input" id="lk" value="${esc(link)}" readonly><button class="btn btn-outline" id="cp">Copy</button><a class="btn btn-dark" href="${esc(link)}" target="_blank" rel="noopener">Open page</a></div></div>
    ${u.feed_path ? `<div class="card" style="margin-bottom:22px"><h2>Your calendar</h2><div class="copyrow"><input class="input" id="fd" value="${esc(base + u.feed_path)}" readonly><button class="btn btn-outline" id="fcp">Copy</button></div>${u.calendar && u.calendar.configured ? `<div style="margin-top:16px;border-top:1px solid rgba(0,0,0,.08);padding-top:14px">${u.calendar.connected ? `<p class="mut small" style="margin-bottom:10px">Google Calendar: ${esc(u.calendar.email || "connected")}</p>${u.calendar.check ? "" : '<p class="err" style="margin-bottom:10px">Availability checking is not configured for this connection. Disconnect and connect it again before accepting bookings.</p>'}<button class="btn btn-outline" id="gd">Disconnect Google Calendar</button>` : `<button class="btn btn-outline" id="gc">Connect Google Calendar</button>`}</div>` : ""}</div>` : ""}
    <div class="grid-2" style="align-items:start">
      <div class="card"><h2>Your details</h2>
        <div class="field"><label for="dn">Display name</label><input class="input" id="dn" value="${esc(u.display_name)}"></div>
        <div class="field"><label for="ml">Meeting location or video link</label><input class="input" id="ml" value="${esc(u.meeting_location || "")}" placeholder="Video link, address, or phone number"></div>
        <div class="field"><label for="tz">Time zone</label><select class="input" id="tz">${tzs.map(z => `<option ${z === u.timezone ? "selected" : ""}>${z}</option>`).join("")}</select></div>
        <div class="field"><label for="sl">Link name</label><input class="input" id="sl" value="${esc(u.slug)}"></div>
        <div class="field"><label for="si">Slots start every</label>
          <select class="input" id="si">${[10, 15, 20, 30, 45, 60, 90, 120].map(n => `<option value="${n}" ${n === (u.slot_min || 15) ? "selected" : ""}>${n} minutes</option>`).join("")}</select>
          
        </div>
        <div class="err" id="pe" role="alert"></div><button class="btn btn-dark" id="ps2">Save details</button>
      </div>
      <div class="card"><h2>Weekly hours</h2>
        ${order.map(d => `<div class="avail-day" data-day="${d}">
          <div class="avail-head"><b>${DAYS[d]}</b><button type="button" class="btn btn-ghost av-add" data-day="${d}" style="padding:3px 8px;font-size:12px">+ Add block</button></div>
          <div class="avail-rows" id="rows${d}">${((av[d] && av[d].length) ? av[d] : [null]).map(r => availRow(d, r)).join("")}</div>
        </div>`).join("")}
        <div class="err" id="ae" role="alert"></div><button class="btn btn-dark" id="as">Save hours</button>
      </div>
    </div>
    <div class="card" style="margin-top:22px"><h2>Upcoming bookings</h2><div id="bl" class="mut small">Loading…</div></div>
  </div>`;
  const durationInputs = [...document.querySelectorAll('input[name="offered-duration"]')];
  durationInputs.forEach(input => input.addEventListener("change", () => {
    const selected = durationInputs.filter(item => item.checked).length;
    if (selected > 8) {
      input.checked = false;
      $("#hse").textContent = "Choose no more than 8 meeting lengths.";
    } else if ($("#hse").textContent === "Choose no more than 8 meeting lengths.") $("#hse").textContent = "";
  }));
  $("#cp").onclick = () => { navigator.clipboard && navigator.clipboard.writeText(link); $("#cp").textContent = "Copied"; toast("Link copied"); };
  if ($("#fcp")) $("#fcp").onclick = () => { navigator.clipboard && navigator.clipboard.writeText($("#fd").value); $("#fcp").textContent = "Copied"; toast("Calendar link copied"); };
  if ($("#gc")) $("#gc").onclick = async () => { const r = await api("/api/google/start"); if (r.url) { location.href = r.url; return; } toast(r.error === "unavailable" ? "Google Calendar is not available right now. Everything else works." : "Could not start Google Calendar. You can try again later."); };
  if ($("#gd")) $("#gd").onclick = async () => { const r = await api("/api/google/disconnect", {}); if (r.ok) { toast("Google Calendar disconnected"); dash(); } else toast("Could not disconnect."); };
  const gq = new URLSearchParams(location.search).get("google");
  if (gq) {
    if (gq === "connected") toast("Google Calendar connected");
    else if (gq === "unavailable") toast("Google Calendar is not available right now. Everything else works.");
    else if (gq === "error") toast("Google Calendar did not connect. You can try again later.");
    history.replaceState(null, "", location.pathname);
  }
  const saveBookingSettings = async () => {
    const durations = [...document.querySelectorAll('input[name="offered-duration"]')]
      .filter(input => input.checked).map(input => Number(input.value));
    const message = $("#hse");
    if (!durations.length || durations.length > 8) {
      message.textContent = durations.length ? "Choose no more than 8 meeting lengths." : "Choose at least one meeting length.";
      return;
    }
    const response = await api("/api/host/settings", {
      meeting_title: $("#mt").value,
      durations,
      min_notice_min: Number($("#mn").value),
      max_days_ahead: Number($("#mh").value),
    });
    if (response.ok) {
      message.textContent = "";
      toast("Booking settings saved");
    } else {
      message.textContent = response.error || "Could not save booking settings.";
      toast(message.textContent);
    }
  };
  const saveProfile = async () => {
    const response = await api("/api/profile", {
      display_name: $("#dn").value,
      meeting_title: $("#mt").value,
      meeting_location: $("#ml").value,
      timezone: $("#tz").value,
      slug: $("#sl").value.trim(),
      slot_min: Number($("#si").value),
    });
    if (response.ok) { toast("Details saved"); setTimeout(dash, 500); }
    else {
      toast(response.error || "Could not save.");
      const error = $("#pe");
      if (error) error.textContent = response.error || "Could not save.";
    }
  };
  $("#ps").onclick = saveBookingSettings;
  if ($("#ps2")) $("#ps2").onclick = saveProfile;
  function wireAvailRows() {
    document.querySelectorAll(".av-del").forEach(b => b.onclick = () => {
      const row = b.closest(".avail-row"), box = row.parentElement;
      row.remove();
      if (!box.querySelectorAll(".avail-row").length) box.insertAdjacentHTML("beforeend", availRow(+box.id.replace("rows", ""), null));
    });
  }
  document.querySelectorAll(".av-add").forEach(btn => btn.onclick = () => {
    const d = +btn.dataset.day, box = $("#rows" + d);
    if (box.querySelectorAll(".avail-row").length >= 6) { toast("Up to 6 blocks a day"); return; }
    box.insertAdjacentHTML("beforeend", availRow(d, null));
    wireAvailRows();
  });
  wireAvailRows();
  $("#as").onclick = async () => {
    const ranges = []; let bad = false;
    document.querySelectorAll(".avail-day").forEach(dayEl => {
      const d = +dayEl.dataset.day;
      dayEl.querySelectorAll(".avail-row").forEach(row => {
        const s = row.querySelector(".av-s").value, e = row.querySelector(".av-e").value;
        if (!s && !e) return;
        if (!s || !e || pm(e) <= pm(s)) { bad = true; return; }
        ranges.push({ weekday: d, start_min: pm(s), end_min: pm(e) });
      });
    });
    if (bad) { $("#ae").textContent = "Each block needs a start and an end, and the end must be after the start."; return; }
    const r = await api("/api/availability", { ranges });
    if (r.ok) { $("#ae").textContent = ""; toast("Hours saved"); } else $("#ae").textContent = r.error || "Could not save.";
  };
  const bl = await api("/api/bookings");
  if (!bl.ok) {
    $("#bl").textContent = bl.error || "Could not load upcoming bookings.";
    return;
  }
  const upcoming = (bl.bookings || []).filter(booking => booking.status === "confirmed");
  $("#bl").innerHTML = upcoming.length ? upcoming.map(booking => `<div class="bk"><div><span class="who">${esc(booking.guest_name)}</span> <span class="mut">${esc(booking.guest_email)}</span><br><span class="small mut">${esc(booking.date)} at ${hm(booking.start_min)} (${esc(tzLabel(u.timezone))}) · ${Number(booking.duration)} min${booking.notes ? " · " + esc(booking.notes) : ""}</span></div><button class="btn btn-outline" data-c="${esc(booking.id)}">Cancel</button></div>`).join("") : "No upcoming bookings.";
  document.querySelectorAll("[data-c]").forEach(button => button.onclick = async () => {
    if (!confirm("Cancel this booking? A cancellation email will be attempted.")) return;
    const result = await api("/api/bookings/" + encodeURIComponent(button.dataset.c) + "/cancel", {});
    if (!result.ok) { toast(result.error || "Could not cancel the booking."); return; }
    const status = result.mail && result.mail.guest;
    toast(status === "accepted" ? "Booking cancelled; email accepted for delivery."
      : status === "queued" ? "Booking cancelled; email queued for retry."
      : "Booking cancelled; email could not be queued.");
    dash();
  });
}

/* ---------- public booking page ---------- */
function availRow(day, r) {
  return `<div class="avail-row" data-day="${day}">
    <input class="input av-s" type="time" value="${r ? hm(r.start_min) : ""}" aria-label="${DAYS[day]} start">
    <input class="input av-e" type="time" value="${r ? hm(r.end_min) : ""}" aria-label="${DAYS[day]} end">
    <button type="button" class="btn btn-ghost av-del" aria-label="Remove this block" style="padding:3px 8px">x</button>
  </div>`;
}
function initials(n) { return (n || "?").split(" ").filter(Boolean).slice(0, 2).map(x => x[0].toUpperCase()).join(""); }

/* ---------- timezones: a visitor anywhere sees their own clock ---------- */
let activeGuestTz = "";
function validTz(value) { try { if (!value) return false; new Intl.DateTimeFormat("en-GB", { timeZone: value }); return true; } catch (e) { return false; } }
function visitorTz() {
  if (activeGuestTz && validTz(activeGuestTz)) return activeGuestTz;
  const q = new URLSearchParams(location.search).get("tz");
  if (validTz(q)) return q;
  try {
    const saved = sessionStorage.getItem("nb_guest_tz");
    if (validTz(saved)) return saved;
  } catch (e) { }
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch (e) { return "UTC"; }
}
function setVisitorTz(value) {
  if (!validTz(value)) return;
  activeGuestTz = value;
  try { sessionStorage.setItem("nb_guest_tz", value); } catch (e) { }
}
function timeZoneOptions(current, host) {
  let zones = ["UTC", "Africa/Johannesburg"];
  try { if (Intl.supportedValuesOf) zones = zones.concat(Intl.supportedValuesOf("timeZone")); } catch (e) { }
  zones.push(current || "UTC", host || "UTC");
  return [...new Set(zones.filter(validTz))].sort((a, b) => a.localeCompare(b));
}
function ymdIn(ts, tz) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ts));
  const get = type => parts.find(part => part.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}
function addYmd(ymd, days) { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); }
function guestDays(count, tz) { const first = ymdIn(Date.now(), tz || visitorTz()); return [...Array(count)].map((_, index) => addYmd(first, index)); }
function civilDateLabel(ymd) {
  const d = new Date(`${ymd}T12:00:00Z`);
  return { weekday: new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" }).format(d), day: d.getUTCDate(), month: new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" }).format(d) };
}
function tzLabel(tz) { return String(tz || "UTC").replace(/_/g, " "); }
function tzShort(tz) { try { const p = new Intl.DateTimeFormat("en-GB", { timeZone: tz, timeZoneName: "short" }).formatToParts(new Date()).find(x => x.type === "timeZoneName"); return p ? p.value : tzLabel(tz); } catch (e) { return tzLabel(tz); } }
function shortWhen(ts, tz) { if (typeof ts !== "number") return ""; const d = new Date(ts); try { const day = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: tz }).format(d); const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(d); return day + ", " + time; } catch (e) { return d.toISOString(); } }
function fullWhen(ts, tz) {
  if (typeof ts !== "number") return "";
  const d = new Date(ts);
  try {
    const day = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: tz }).format(d);
    const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(d);
    return day + " at " + time + " (" + tzLabel(tz) + ")";
  } catch (e) { return d.toISOString(); }
}
function longWhen(ts, tz) { try { const d = new Date(ts); const pp = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).formatToParts(d).reduce((a, x) => (a[x.type] = x.value, a), {}); const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(d); return pp.weekday + ", " + pp.day + " " + pp.month + " at " + time; } catch (e) { return new Date(ts).toISOString(); } }
function lenLabel(n) { const v = +n; if (v >= 60 && v % 60 === 0) return (v / 60) + (v === 60 ? " hour" : " hours"); return v + " min"; }
function slotLabel(s, visitorZone, hostZone) {
  if (!s || typeof s.ts !== "number" || !visitorZone || visitorZone === hostZone) return s ? s.time : "";
  const d = new Date(s.ts);
  const hhmm = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: visitorZone }).format(d);
  const dayV = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: visitorZone }).format(d);
  const dayH = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: hostZone }).format(d);
  return hhmm + (dayV > dayH ? " +1d" : dayV < dayH ? " -1d" : "");
}
async function booking(slug) {
  navGuest(); foot.innerHTML = ""; foot.classList.add("hide");
  const h = await api("/api/u/" + encodeURIComponent(slug));
  if (!h.ok) {
    app.innerHTML = `<div class="book"><div class="booked"><h1>Booking page not found</h1><p style="margin-top:22px"><a class="btn btn-dark" href="/" data-go>Go to NahaLabs Bookings</a></p></div></div>`;
    return;
  }
  const host = h.host;
  const durations = Array.isArray(host.durations) && host.durations.length ? host.durations : [30];
  const maxDaysAhead = Math.max(1, Math.min(730, Number(host.max_days_ahead) || 90));
  const maxDateCount = maxDaysAhead + 1;
  let dur = Number(durations[0]) || 30, selectedSlot = null;
  let visibleDayCount = Math.min(14, maxDateCount), days = guestDays(visibleDayCount, visitorTz()), curDay = 0;
  let loadSequence = 0, turnstileWidget = null, turnstileToken = "", turnstileRequired = false;
  const config = await publicConfig();
  turnstileRequired = Boolean(config.turnstile_required);
  app.innerHTML = `<div class="book"><div class="book-shell">
    <aside class="book-side">
      <div class="brand"><span class="mark">N</span> NahaLabs</div>
      <div class="host"><div class="avatar">${esc(initials(host.display_name))}</div><div><b>${esc(host.display_name)}</b><div class="small mut">${esc(host.meeting_title)}</div></div></div>
      <h1 id="btitle">${esc(host.meeting_title)}</h1>
      <p class="desc">Choose a time in your selected time zone. A confirmation email and optional reminders depend on provider setup.</p>
      <div class="meta">${I.clock}<span id="bdur">${lenLabel(dur)}</span></div>
      <div class="meta">${I.cal}<span class="tzchip">${esc(tzShort(host.timezone))}</span></div>
      ${host.meeting_location ? `<div class="meta">${/^https?:\/\//i.test(host.meeting_location) ? I.video : I.pin}<span>${esc(host.meeting_location)}</span></div>` : ""}
    </aside>
    <section class="book-main" id="bmain"></section>
  </div><p class="powered">Powered by <b>NahaLabs Bookings</b></p></div>`;
  const main = $("#bmain");

  function clearTurnstile() {
    turnstileToken = "";
    if (turnstileWidget !== null && window.turnstile) {
      try { window.turnstile.remove(turnstileWidget); } catch (e) { }
    }
    turnstileWidget = null;
  }

  function stepPick() {
    clearTurnstile();
    const selectedTz = visitorTz();
    days = guestDays(visibleDayCount, selectedTz);
    curDay = Math.min(curDay, days.length - 1);
    const zones = timeZoneOptions(selectedTz, host.timezone);
    main.innerHTML = `<div class="slothead"><h2>Select a date and time</h2></div>
      <div class="field guest-timezone"><label for="guesttz">Your time zone</label><select class="input" id="guesttz">${zones.map(zone => `<option value="${esc(zone)}" ${zone === selectedTz ? "selected" : ""}>${esc(zone)}</option>`).join("")}</select></div>
      ${durations.length > 1 ? `<div class="dur-row">${durations.map(value => `<button type="button" class="dur ${Number(value) === dur ? "on" : ""}" data-d="${Number(value)}">${lenLabel(value)}</button>`).join("")}</div>` : ""}
      <div class="days" id="days">${days.map((ymd, index) => { const label = civilDateLabel(ymd); return `<button type="button" class="day ${index === curDay ? "on" : ""}" data-i="${index}" aria-label="${esc(ymd)} ${esc(label.weekday)}"><span>${esc(label.weekday)} · ${esc(label.month)}</span><b>${label.day}</b></button>`; }).join("")}</div>
      ${days.length < maxDateCount ? `<div class="date-more"><span class="note">Showing ${days.length} of up to ${maxDateCount} dates.</span><button type="button" class="btn btn-outline" id="more-days">Show later dates</button></div>` : ""}
      <div id="slots" class="slots" aria-live="polite"><div class="empty">Loading times…</div></div>`;
    $("#guesttz").onchange = event => {
      setVisitorTz(event.target.value);
      curDay = 0;
      visibleDayCount = Math.min(14, maxDateCount);
      stepPick();
    };
    const moreDaysButton = $("#more-days");
    if (moreDaysButton) moreDaysButton.onclick = () => {
      visibleDayCount = Math.min(maxDateCount, days.length + 14);
      days = guestDays(visibleDayCount, visitorTz());
      stepPick();
    };
    document.querySelectorAll(".dur").forEach(button => button.onclick = () => {
      dur = Number(button.dataset.d);
      $("#bdur").textContent = lenLabel(dur);
      document.querySelectorAll(".dur").forEach(item => item.classList.toggle("on", item === button));
      loadDay(days[curDay]);
    });
    document.querySelectorAll("#days .day").forEach(button => button.onclick = () => {
      curDay = Number(button.dataset.i);
      document.querySelectorAll("#days .day").forEach(item => item.classList.toggle("on", item === button));
      loadDay(days[curDay]);
    });
    loadDay(days[curDay]);
  }

  async function loadDay(ymd) {
    const requestId = ++loadSequence;
    const box = $("#slots");
    if (!box) return;
    box.innerHTML = '<div class="empty">Loading times…</div>';
    const zone = visitorTz();
    try {
      const query = new URLSearchParams({ date: ymd, duration: String(dur), timezone: zone });
      const response = await api(`/api/u/${encodeURIComponent(slug)}/slots?${query}`);
      if (requestId !== loadSequence || !$("#slots")) return;
      const currentBox = $("#slots");
      if (!response.ok) {
        currentBox.innerHTML = `<div class="empty">${esc(response.error || "Could not load times. Please try again.")}</div>`;
        return;
      }
      if (!response.slots || !response.slots.length) {
        currentBox.innerHTML = `<div class="empty">${esc(response.error || `No times on ${civilDateLabel(ymd).weekday}, ${civilDateLabel(ymd).day} ${civilDateLabel(ymd).month} in ${tzLabel(zone)}. Try another date.`)}</div>`;
        return;
      }
      currentBox.innerHTML = response.slots.map((item, index) => `<button type="button" class="slot-btn" data-slot="${index}">${esc(slotLabel(item, zone, response.timezone))}</button>`).join("");
      currentBox.querySelectorAll("[data-slot]").forEach(button => button.onclick = () => {
        selectedSlot = response.slots[Number(button.dataset.slot)];
        stepForm(shortWhen(selectedSlot.ts, visitorTz()), tzShort(visitorTz()));
      });
    } catch (error) {
      if (requestId === loadSequence && $("#slots")) $("#slots").innerHTML = '<div class="empty">Could not load times. Please try again.</div>';
    }
  }

  function stepForm(timeLabel, zoneLabel) {
    clearTurnstile();
    main.innerHTML = `<h2>${esc(host.meeting_title)} · ${esc(timeLabel)} <span class="tzchip">${esc(zoneLabel)}</span></h2>
      <form id="bf" class="form-grid">
        <div class="field"><label for="gn">Your name</label><input class="input" id="gn" required autocomplete="name" maxlength="100"></div>
        <div class="field"><label for="ge">Your email</label><input class="input" id="ge" type="email" required autocomplete="email" maxlength="254"></div>
        <div class="field"><label for="gt">Notes (optional)</label><textarea class="textarea" id="gt" rows="3" maxlength="1000"></textarea><div class="note">Up to 1,000 characters.</div></div>
        <fieldset class="rem"><legend>Remind me</legend>
          ${[[15, "15 min"], [30, "30 min"], [60, "1 hour"], [1440, "1 day"]].map(([value, label]) => `<label class="rem-opt"><input type="checkbox" name="rem" value="${value}" ${value === 60 ? "checked" : ""}> ${label}</label>`).join("")}
          <div class="small" id="remsum" aria-live="polite" style="margin-top:6px"></div>
        </fieldset>
        <div class="hp" aria-hidden="true"><label for="cw">Leave this field blank</label><input id="cw" tabindex="-1" autocomplete="off"></div>
        ${turnstileRequired ? '<div class="turnstile-wrap"><div id="turnstile"></div><div class="note">Verification protects this booking form from automated abuse.</div></div>' : ""}
        <div class="err" id="be" role="alert" aria-live="polite"></div>
        <div style="display:flex;gap:10px;margin-top:6px"><button class="btn btn-outline" type="button" id="back">Back</button><button class="btn btn-dark" type="submit" id="bsubmit" style="flex:1">Confirm booking</button></div>
      </form>`;
    $("#back").onclick = stepPick;
    const submitButton = $("#bsubmit");
    const errorBox = $("#be");
    const remBoxes = [...document.querySelectorAll("#bf input[name=rem]")];
    const remSum = $("#remsum");
    const updateRemSum = () => {
      const chosen = remBoxes.filter(item => item.checked).map(item => remLabel(Number(item.value)));
      remSum.textContent = chosen.length
        ? `Reminder scheduled for ${chosen.join(" and ")} before the meeting; delivery depends on email and scheduler configuration.`
        : "No reminder is scheduled.";
    };
    remBoxes.forEach(item => item.onchange = updateRemSum);
    updateRemSum();

    if (turnstileRequired) {
      if (!config.turnstile_site_key) {
        submitButton.disabled = true;
        errorBox.textContent = "Booking verification is temporarily unavailable. Please try again later.";
      } else {
        waitForTurnstile().then(ready => {
          if (!ready || !$("#turnstile")) {
            errorBox.textContent = "Booking verification could not load. Check your connection and try again.";
            submitButton.disabled = true;
            return;
          }
          try {
            turnstileWidget = window.turnstile.render("#turnstile", {
              sitekey: config.turnstile_site_key,
              action: "booking",
              callback: token => { turnstileToken = token; submitButton.disabled = false; errorBox.textContent = ""; },
              "expired-callback": () => { turnstileToken = ""; submitButton.disabled = true; },
              "error-callback": () => { turnstileToken = ""; submitButton.disabled = true; errorBox.textContent = "Verification failed. Please retry the challenge."; },
            });
          } catch (error) {
            submitButton.disabled = true;
            errorBox.textContent = "Booking verification could not load. Please try again later.";
          }
        });
      }
    }

    $("#bf").onsubmit = async event => {
      event.preventDefault();
      if (turnstileRequired && !turnstileToken) {
        errorBox.textContent = "Complete the verification before confirming.";
        return;
      }
      if (!selectedSlot) { errorBox.textContent = "Choose a time first."; return; }
      const reminders = remBoxes.filter(item => item.checked).map(item => Number(item.value));
      submitButton.disabled = true;
      submitButton.textContent = "Booking…";
      errorBox.textContent = "";
      try {
        const response = await api(`/api/u/${encodeURIComponent(slug)}/book`, {
          date: selectedSlot.date, duration: dur, start_min: selectedSlot.start_min,
          guest_name: $("#gn").value, guest_email: $("#ge").value, notes: $("#gt").value,
          reminders, guest_tz: visitorTz(), turnstile_token: turnstileToken,
          company_website: $("#cw").value,
        });
        if (!response.ok) {
          errorBox.textContent = response.error || "That time is no longer available.";
          submitButton.textContent = "Confirm booking";
          if (turnstileRequired) {
            turnstileToken = "";
            try { if (turnstileWidget !== null) window.turnstile.reset(turnstileWidget); } catch (error) { submitButton.disabled = true; }
            submitButton.disabled = true;
          } else submitButton.disabled = false;
          return;
        }
        stepBooked(response);
      } catch (error) {
        errorBox.textContent = "Could not reach the booking service. Please try again.";
        submitButton.textContent = "Confirm booking";
        submitButton.disabled = turnstileRequired;
      }
    };
  }

  function stepBooked(response) {
    clearTurnstile();
    window.scrollTo(0, 0);
    const guestState = response.mail && response.mail.guest
      ? "Your confirmation email was accepted for delivery."
      : response.mail && response.mail.guest_queued
        ? "Your booking is confirmed; the confirmation email is queued for retry."
        : "Your booking is confirmed, but a confirmation email could not be queued. Use the links below to manage your booking and save the calendar file.";
    const hostState = response.mail && response.mail.host
      ? "A notification was accepted for delivery to the host."
      : response.mail && response.mail.host_queued
        ? "The host notification is queued for retry."
        : "The host notification could not be queued.";
    const reminderLabels = (response.reminders || []).map(remLabel);
    const isUrl = /^https?:\/\//i.test(response.location || "");
    app.innerHTML = `<div class="book"><div class="booked">
      <div class="tick">${I.check}</div>
      <h1>Booking confirmed.</h1>
      <p class="when"><b>${esc(fullWhen(response.start_ts, visitorTz()))}</b></p>
      <div class="detail confirmation-status"><div>${esc(guestState)}</div><div class="small mut">${esc(hostState)}</div>
        ${reminderLabels.length ? `<div class="small mut">Reminder scheduled: ${esc(reminderLabels.join(" and "))}. Delivery depends on the email provider and scheduler.</div>` : ""}
      </div>
      ${response.location ? `<div class="detail"><div class="row">${isUrl ? I.video : I.pin}<span>${isUrl ? '<a href="' + esc(response.location) + '" target="_blank" rel="noopener">' + esc(response.location) + "</a>" : esc(response.location)}</span></div></div>` : ""}
      <div class="confirmation-actions">
        <a class="btn btn-dark" href="${esc(response.calendar_url || "#")}">Add to calendar (.ics)</a>
        <a class="btn btn-outline" href="${esc(response.manage_url || "#")}">Manage, reschedule or cancel</a>
      </div>
    </div><p class="powered">Powered by <b>NahaLabs Bookings</b></p></div>`;
  }

  stepPick();
}
/* ---------- guest manages their own booking, from the link in their email ---------- */
async function manage(id) {
  const t = new URLSearchParams(location.search).get("t") || "";
  navGuest(); foot.innerHTML = ""; foot.classList.add("hide");
  app.innerHTML = `<div class="book"><div class="booked"><h1>Loading your booking…</h1></div></div>`;
  const r = await api("/api/b/" + encodeURIComponent(id) + "?t=" + encodeURIComponent(t));
  if (!r.ok) {
    app.innerHTML = `<div class="book"><div class="booked"><h1>This link is not valid</h1><p class="mut" style="margin-top:12px">${esc(r.error || "Check the link in your email and try again.")}</p></div></div>`;
    return;
  }
  const bk = r.booking, host = r.host;
  const vt = visitorTz();
  let rescheduleVisibleDayCount = 0, rescheduleLoadSequence = 0;
  function fmtWhen(ts, tz) {
    try { return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(new Date(ts)); }
    catch (e) { return new Date(ts).toISOString(); }
  }
  function shell(body) {
    const when = fmtWhen(bk.start_ts, vt);
    const hostWhen = fmtWhen(bk.start_ts, host.timezone);
    app.innerHTML = `<div class="book"><div class="booked">
      <div class="brand" style="margin-bottom:18px;justify-content:center"><span class="mark">N</span> NahaLabs</div>
      <h1>${esc(host.meeting_title)}</h1>
      <p class="when">with ${esc(host.display_name)} · ${bk.duration} min</p>
      <div class="detail">
        <div class="row">${I.cal}<span>${esc(when)} your time</span></div>
        <div class="row">${I.clock}<span>${esc(hostWhen)} ${esc(tzLabel(host.timezone))}</span></div>
        ${host.meeting_location ? `<div class="row">${I.pin}<span>${esc(host.meeting_location)}</span></div>` : ""}
      </div>
      <div id="mbody" style="margin-top:22px">${body}</div>
    </div><p class="powered">Powered by <b>NahaLabs Bookings</b></p></div>`;
  }
  if (bk.status !== "confirmed") {
    shell(`<p class="mut">Cancelled. <a href="/u/${esc(host.slug)}" data-go>Book a new time</a></p>`);
    return;
  }
  function summaryView(msg) {
    shell(`${msg ? `<div class="pill-ok" style="margin-bottom:16px">${esc(msg)}</div>` : ""}
      <div style="display:flex;gap:10px;flex-wrap:wrap">
        <button class="btn btn-dark" id="rs">Pick a new time</button>
        <button class="btn btn-outline" id="cn">Cancel booking</button>
        <a class="btn btn-outline" href="${esc(bk.calendar_path || `/api/b/${bk.id}/calendar.ics`)}">Download calendar file</a>
      </div>`);
    $("#rs").onclick = () => pickView();
    $("#cn").onclick = () => {
      $("#mbody").innerHTML = `<p class="mut small" style="margin-bottom:12px">Cancel this booking?</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn btn-dark" id="cy">Yes, cancel it</button><button class="btn btn-outline" id="ck">Keep my booking</button></div>`;
      $("#ck").onclick = () => summaryView("");
      $("#cy").onclick = async () => {
        $("#cy").textContent = "Cancelling…";
        const c = await api("/api/b/" + encodeURIComponent(id), { action: "cancel" });
        if (c.ok) {
          const state = c.mail && c.mail.guest;
          summaryView(state === "accepted" ? "Cancelled. A cancellation email was accepted for delivery."
            : state === "queued" ? "Cancelled. The cancellation email is queued for retry."
            : "Cancelled. The cancellation email could not be queued.");
        } else { $("#cy").textContent = "Yes, cancel it"; toast(c.error || "Could not cancel. Try again."); }
      };
    };
  }
  async function pickView() {
    const timezone = visitorTz();
    const maxDaysAhead = Math.max(1, Math.min(730, Number(host.max_days_ahead) || 90));
    const maxDateCount = maxDaysAhead + 1;
    if (!rescheduleVisibleDayCount) rescheduleVisibleDayCount = Math.min(14, maxDateCount);
    const days = guestDays(rescheduleVisibleDayCount, timezone);
    let currentDay = 0;
    shell(`<h2 style="font-size:16px;margin-bottom:6px">Pick a new time</h2>
      <p class="note">Dates and times below are shown in ${esc(tzLabel(timezone))}.</p>
      <div class="days" id="days" style="display:flex;gap:6px;overflow-x:auto;padding-bottom:6px;margin-top:12px">${days.map((ymd, index) => {
        const label = civilDateLabel(ymd);
        return `<button type="button" class="day ${index === 0 ? "on" : ""}" data-i="${index}" style="min-width:68px"><span>${esc(label.weekday)} · ${esc(label.month)}</span><b>${label.day}</b></button>`;
      }).join("")}</div>
      ${days.length < maxDateCount ? `<div class="date-more"><span class="note">Showing ${days.length} of up to ${maxDateCount} dates.</span><button type="button" class="btn btn-outline" id="more-manage-days">Show later dates</button></div>` : ""}
      <div id="slots" class="slots" aria-live="polite" style="margin-top:14px;display:grid;grid-template-columns:repeat(auto-fill,minmax(84px,1fr));gap:8px"><div class="empty">Loading times…</div></div>
      <button class="btn btn-outline" id="back" style="margin-top:16px">Back</button>`);
    const moreDaysButton = $("#more-manage-days");
    if (moreDaysButton) moreDaysButton.onclick = () => {
      rescheduleVisibleDayCount = Math.min(maxDateCount, days.length + 14);
      pickView();
    };
    $("#back").onclick = () => summaryView("");
    document.querySelectorAll("#days .day").forEach(button => button.onclick = () => {
      currentDay = Number(button.dataset.i);
      document.querySelectorAll("#days .day").forEach(item => item.classList.toggle("on", item === button));
      loadDay(days[currentDay]);
    });

    async function loadDay(ymd) {
      const requestId = ++rescheduleLoadSequence;
      const box = $("#slots");
      if (!box) return;
      box.innerHTML = '<div class="empty">Loading times…</div>';
      try {
        const query = new URLSearchParams({ date: ymd, duration: String(bk.duration), timezone });
        const response = await api(`/api/u/${encodeURIComponent(host.slug)}/slots?${query}`);
        if (requestId !== rescheduleLoadSequence || !$("#slots")) return;
        const currentBox = $("#slots");
        if (!response.ok) { currentBox.innerHTML = `<div class="empty">${esc(response.error || "Could not load times.")}</div>`; return; }
        if (!response.slots || !response.slots.length) {
          currentBox.innerHTML = `<div class="empty">${esc(response.error || `No times on ${ymd} in ${tzLabel(timezone)}.`)}</div>`;
          return;
        }
        currentBox.innerHTML = response.slots.map((slot, index) => `<button type="button" class="slot-btn" data-slot="${index}">${esc(slotLabel(slot, timezone, host.timezone))}</button>`).join("");
        currentBox.querySelectorAll("[data-slot]").forEach(button => button.onclick = async () => {
          const choice = response.slots[Number(button.dataset.slot)];
          button.textContent = "Moving…";
          button.disabled = true;
          try {
            const moved = await api("/api/b/" + encodeURIComponent(id), {
              action: "reschedule", date: choice.date, start_min: choice.start_min,
            });
            if (!moved.ok) {
              toast(moved.error || "Could not move the booking. Try another time.");
              button.textContent = slotLabel(choice, timezone, host.timezone);
              button.disabled = false;
              return;
            }
            const fresh = await api("/api/b/" + encodeURIComponent(id));
            if (fresh.ok) Object.assign(bk, fresh.booking);
            else Object.assign(bk, { date: moved.date, start_min: moved.start_min, start_ts: moved.start_ts, ics_sequence: moved.ics_sequence });
            const delivery = moved.mail && moved.mail.guest;
            const notice = moved.unchanged ? "This booking is already at that time."
              : delivery === "accepted" ? "Moved. The updated invitation was accepted for delivery."
              : delivery === "queued" ? "Moved. The updated invitation is queued for retry."
              : "Moved. The updated invitation could not be queued.";
            summaryView(notice);
          } catch (error) {
            toast("Could not reach the booking service. Please try again.");
            button.textContent = slotLabel(choice, timezone, host.timezone);
            button.disabled = false;
          }
        });
      } catch (error) {
        if (requestId === rescheduleLoadSequence && $("#slots")) $("#slots").innerHTML = '<div class="empty">Could not load times. Please try again.</div>';
      }
    }
    loadDay(days[currentDay]);
  }

  summaryView("");
}
route();

/* ---------- boot: a signed-in visitor goes straight to the dashboard ---------- */
(function bootRedirect() {
  let tries = 0;
  const t = setInterval(() => {
    tries++;
    const c = window.Clerk;
    const p = location.pathname;
    if (c && c.loaded && c.session && (p === "/" || p === "/login" || p === "/signup")) { clearInterval(t); go("/app"); return; }
    if (tries > 40) clearInterval(t);
  }, 500);
})();
