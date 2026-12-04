import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import QRCode from "https://cdn.jsdelivr.net/npm/qrcode@1.5.3/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "../config.js";

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const app = document.getElementById("app");
const modal = document.getElementById("modal");
const LANGS = { fr: "Français", en: "English", ar: "العربية" };
const ALLERGENS = ["Gluten","Milk","Eggs","Fish","Shellfish","Nuts","Peanuts","Soy","Sesame","Celery","Mustard","Sulphites","Vegan","Vegetarian","Spicy"];
const MENU_BASE = new URL("../m/", location.href).href;

/* ---------- helpers ---------- */
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const t = (obj, lang) => (obj && (obj[lang] || obj.fr || obj.en || obj.ar || Object.values(obj)[0])) || "";
const money = (n, cur) => `${Number(n || 0).toLocaleString("fr-MA", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ${cur || "MAD"}`;
const slugify = (s) => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
const modelUrl = (path) => (path ? sb.storage.from("models").getPublicUrl(path).data.publicUrl : "");
const fmtSize = (b) => (b > 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.round(b / 1e3) + " KB");
const USER_RE = /^[a-z0-9._-]{3,30}$/;
async function resolveLogin(v) { v = v.trim(); if (v.includes("@")) return v.toLowerCase(); const { data } = await sb.rpc("email_for_login", { p_login: v }); return data || null; }
async function usernameError(u, mine) { if (!u) return ""; if (!USER_RE.test(u)) return "Username: 3–30 characters, lowercase letters, numbers, dot, dash or underscore."; if (u === mine) return ""; const { data } = await sb.rpc("username_available", { p_username: u }); return data === false ? "That username is already taken." : ""; }
const one = (x) => (Array.isArray(x) ? x[0] : x) || null;
const priceOr = (n, cur, quote = "On quote") => (n == null || +n === 0 ? quote : money(n, cur));
function applyCoupon(price, c, part) {
  if (price == null || !c || !(c.applies_to === "both" || c.applies_to === part)) return price;
  const v = c.kind === "percent" ? price * (1 - c.value / 100) : price - c.value;
  return Math.max(0, Math.round(v * 100) / 100);
}
const couponLabel = (c) => !c ? "" : `${c.kind === "percent" ? `−${+c.value}%` : `−${money(c.value, "MAD")}`} on ${c.applies_to === "both" ? "setup & monthly" : c.applies_to === "setup" ? "setup" : "monthly"}`;
let toastT;
function toast(msg, bad = false) {
  const el = document.getElementById("toast");
  el.textContent = msg; el.className = "toast on" + (bad ? " bad" : "");
  clearTimeout(toastT); toastT = setTimeout(() => (el.className = "toast"), 3200);
}
function check(res) { if (res.error) throw res.error; return res.data; }
function friendly(e) {
  const m = e?.message || String(e);
  if (/duplicate key.*slug/i.test(m)) return "That web address is already taken — choose another.";
  if (/Invalid login/i.test(m)) return "Wrong email, username or password.";
  return m;
}
async function guard(fn) { try { return await fn(); } catch (e) { console.error(e); toast(friendly(e), true); } }

/* ---------- state ---------- */
const S = { session: null, me: null, plans: [] };
const realSuper = () => S.me?.role === "super_admin";
const isSuper = () => realSuper() && !S.preview;
/* staff = works at a restaurant they don't own: sees Orders, Kitchen and Stock only */
const isStaffAt = (r) => !isSuper() && !S.preview && r.owner_id !== S.me?.id && (S.staffOf || []).includes(r.id);

/* ---------- boot ---------- */
if (SUPABASE_URL.startsWith("__")) {
  app.innerHTML = `<div class="auth"><div class="card"><h1>Almost ready</h1><p>The database isn't connected yet. Add the Supabase URL and anon key to <code>config.js</code>.</p></div></div>`;
} else {
  if (/type=(invite|recovery)/.test(location.hash)) S.needPw = /type=invite/.test(location.hash) ? "invite" : "recovery";
  sb.auth.onAuthStateChange(async (e, session) => { if (e === "PASSWORD_RECOVERY") S.needPw = "recovery"; S.session = session; await loadMe(); route(); });
  addEventListener("hashchange", route);
}

async function loadMe() {
  if (!S.session) { S.me = null; return; }
  const { data } = await sb.from("profiles").select("*").eq("id", S.session.user.id).maybeSingle();
  S.me = data || { id: S.session.user.id, email: S.session.user.email, role: "owner" };
  S.plans = (await sb.from("plans").select("*").order("position")).data || [];
  S.staffOf = ((await sb.from("restaurant_staff").select("restaurant_id").eq("user_id", S.me.id)).data || []).map((x) => x.restaurant_id);
  if (S.me.role === "super_admin") S.newLeads = (await sb.from("leads").select("id", { count: "exact", head: true }).eq("status", "new")).count || 0;
}

/* ---------- router ---------- */
async function route() {
  closeModal();
  document.body.classList.remove("kitchen-mode");
  if (S.wake) { S.wake.release?.().catch(() => {}); S.wake = null; }
  if (S.chan) { sb.removeChannel(S.chan); S.chan = null; }
  if (/access_token=|type=(invite|recovery)/.test(location.hash)) { if (!S.session) return; history.replaceState(null, "", location.pathname + location.search + "#/"); }
  if (!S.session) return authView();
  if (S.needPw) return setPasswordView();
  if (S.me?.disabled) { app.innerHTML = shell(`<div class="card empty"><h3>Account disabled</h3><p>Contact the platform administrator.</p></div>`); return; }
  const h = location.hash.replace(/^#\/?/, "");
  const [a, b, c] = h.split("/");
  try {
    if (!a) return await restaurantsView();
    if (a === "r" && b) return await restaurantView(b, c);
    if (a === "kitchen" && b) return await kitchenView(b);
    if (a === "analytics" && isSuper()) return await analyticsView();
    if (a === "leads" && isSuper()) return await leadsView();
    if (a === "users" && isSuper()) return await usersView();
    if (a === "plans" && isSuper()) return await plansView();
    if (a === "coupons" && isSuper()) return await couponsView();
    if (a === "whatsapp" && isSuper()) return await whatsappView();
    if (a === "account") return await accountView();
    location.hash = "#/";
  } catch (e) { console.error(e); app.innerHTML = shell(`<div class="err">${esc(friendly(e))}</div>`); }
}

function shell(content, active = "") {
  const nav = [["#/", "Restaurants", "rest"], ...(isSuper() ? [["#/analytics", "Analytics", "analytics"], ["#/leads", `Quote requests${S.newLeads ? ` <span class="pill red">${S.newLeads}</span>` : ""}`, "leads"], ["#/plans", "Plans", "plans"], ["#/coupons", "Coupons", "coupons"], ["#/whatsapp", "WhatsApp", "whatsapp"], ["#/users", "Users", "users"]] : []), ["#/account", "Account", "account"]];
  return `<div class="shell"><nav class="side" aria-label="Main">
    <div class="logo">AR Menu</div>
    ${nav.map(([href, label, k]) => `<a href="${href}" class="${active === k ? "on" : ""}">${label}</a>`).join("")}
    <div class="me"><span>${esc(S.preview ? `Preview · ${S.preview.owner || "owner"}` : S.me?.email || "")}${isSuper() ? " · super admin" : ""}</span><button data-act="logout">Sign out</button></div>
  </nav><main class="main">${S.preview ? `<div class="card noprint" style="background:#fff3d6;border-color:#f0c36b;margin-bottom:18px;display:flex;gap:12px;align-items:center;flex-wrap:wrap"><b>Owner preview</b><span class="muted" style="flex:1;min-width:200px">You see ${esc(S.preview.name)} exactly as its owner does. Changes you make here are real.</span><button class="btn small dark" data-act="endpreview">Exit preview</button></div>` : ""}${content}</main></div>`;
}

app.addEventListener("click", (e) => { if (e.target.closest("[data-act=logout]")) sb.auth.signOut(); if (e.target.closest("[data-act=endpreview]")) { const id = S.preview.rid; S.preview = null; location.hash = `#/r/${id}`; route(); } });

/* ---------- auth ---------- */
function authView(mode = "login", err = "") {
  const signup = mode === "signup";
  app.innerHTML = `<div class="auth"><form class="card" id="authf" novalidate>
    <h1>${signup ? "Create your account" : "Welcome back"}</h1>
    <p>${signup ? "Use the email address your invitation was sent to." : "Sign in to manage your menus."}</p>
    ${err ? `<div class="err">${esc(err)}</div>` : ""}
    ${signup ? `<label class="field"><span>Your name</span><input type="text" name="name" required autocomplete="name"></label>` : ""}
    <label class="field"><span>${signup ? "Email" : "Email or username"}</span><input type="${signup ? "email" : "text"}" name="email" required autocomplete="${signup ? "email" : "username"}" autocapitalize="none" spellcheck="false"></label>
    <label class="field"><span>Password</span><input type="password" name="password" required minlength="8" autocomplete="${signup ? "new-password" : "current-password"}"></label>
    <button class="btn primary" style="width:100%" type="submit">${signup ? "Create account" : "Sign in"}</button>
    ${!signup ? `<div class="switch"><button type="button" data-mode="reset">Forgot password?</button></div>` : ""}
    ${signup ? `<div class="switch">Already have an account? <button type="button" data-mode="login">Sign in</button></div>`
      : `<div class="switch">New restaurant? <a href="../#quote" style="color:var(--accent);font-weight:600">Request a quote</a></div><div class="switch">Invited by AR Menu? <button type="button" data-mode="signup">Create your account</button></div>`}
  </form></div>`;
  const f = document.getElementById("authf");
  f.addEventListener("click", async (e) => {
    const m = e.target.closest("[data-mode]")?.dataset.mode; if (!m) return;
    if (m === "reset") {
      const login = f.email.value.trim(); if (!login) return authView("login", "Type your email or username first, then tap “Forgot password?”.");
      const email = await resolveLogin(login); if (!email) return authView("login", "No account found with that username.");
      await sb.auth.resetPasswordForEmail(email, { redirectTo: location.href.split("#")[0] });
      return toast("Password reset email sent.");
    }
    authView(m);
  });
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const login = f.email.value.trim(), password = f.password.value;
    if (!login || password.length < 8) return authView(mode, signup ? "Enter your email and a password of at least 8 characters." : "Enter your email or username and your password.");
    const email = signup ? login : await resolveLogin(login);
    if (!email) return authView(mode, "Wrong username or password.");
    f.querySelector("button[type=submit]").disabled = true;
    const res = signup
      ? await sb.auth.signUp({ email, password, options: { data: { full_name: f.name.value.trim() }, emailRedirectTo: location.href.split("#")[0] } })
      : await sb.auth.signInWithPassword({ email, password });
    if (res.error) return authView(mode, friendly(res.error));
    if (signup && !res.data.session) authView("login", "Check your inbox to confirm your email, then sign in.");
  });
}

/* ---------- choose a password (invitation / reset link) ---------- */
function setPasswordView(err = "") {
  const inv = S.needPw === "invite";
  app.innerHTML = `<div class="auth"><form class="card" id="spf" novalidate>
    <h1>${inv ? "Welcome to AR Menu" : "Choose a new password"}</h1>
    <p>${inv ? `You've been invited as <b>${esc(S.session.user.email)}</b>. Choose a password to open your restaurant dashboard.` : "Type your new password below."}</p>
    ${err ? `<div class="err">${esc(err)}</div>` : ""}
    ${inv ? `<label class="field"><span>Your name</span><input type="text" name="name" autocomplete="name" value="${esc(S.me?.full_name || "")}"></label>
      <label class="field"><span>Username (optional)</span><input type="text" name="uname" autocomplete="username" autocapitalize="none" spellcheck="false" value="${esc(S.me?.username || "")}" placeholder="e.g. bistro.atlas"><small>You can sign in with this or with your email.</small></label>` : ""}
    <label class="field"><span>Password</span><input type="password" name="pw" minlength="8" autocomplete="new-password" required></label>
    <label class="field"><span>Repeat password</span><input type="password" name="pw2" minlength="8" autocomplete="new-password" required></label>
    <button class="btn primary" style="width:100%">${inv ? "Open my dashboard" : "Save password"}</button></form></div>`;
  const f = document.getElementById("spf");
  f.onsubmit = async (e) => { e.preventDefault();
    if (f.pw.value.length < 8) return setPasswordView("Use at least 8 characters.");
    if (f.pw.value !== f.pw2.value) return setPasswordView("The two passwords don't match.");
    const uname = inv ? f.uname.value.trim().toLowerCase() : ""; const uerr = await usernameError(uname, S.me?.username); if (uerr) return setPasswordView(uerr);
    f.querySelector("button").disabled = true;
    const { error } = await sb.auth.updateUser({ password: f.pw.value }); if (error) return setPasswordView(friendly(error));
    if (inv) await sb.from("profiles").update({ full_name: f.name.value.trim() || S.me?.full_name || null, username: uname || S.me?.username || null }).eq("id", S.session.user.id);
    S.needPw = null; await loadMe(); toast("Password saved."); location.hash = "#/"; route();
  };
}

/* ---------- restaurants list ---------- */
async function restaurantsView() {
  let q = sb.from("restaurants").select("*, items(count), owner:profiles!restaurants_owner_id_fkey(email,full_name), sub:subscriptions(plan_id,status)").order("created_at");
  if (S.preview) q = q.eq("id", S.preview.rid); else if (!isSuper()) q = S.staffOf.length ? q.or(`owner_id.eq.${S.me.id},id.in.(${S.staffOf.join(",")})`) : q.eq("owner_id", S.me.id);
  const list = check(await q);
  app.innerHTML = shell(`
    <div class="head"><div><h1>${isSuper() ? "All restaurants" : "Your restaurants"}</h1><p>${list.length} restaurant${list.length === 1 ? "" : "s"}</p></div>
      <div class="row">${isSuper() && !list.some((r) => r.slug === "dar-zellige") ? `<button class="btn" id="demo">Import demo restaurant</button>` : ""}${isSuper() ? `<button class="btn primary" id="newr">+ New restaurant</button>` : `<a class="btn" href="../#quote" target="_blank" rel="noopener">Add another restaurant</a>`}</div></div>
    ${list.length ? `<div class="cards">${list.map((r) => `
      <a class="card rcard" href="#/r/${r.id}${isStaffAt(r) ? "/" + (r.ordering_enabled ? "orders" : "stock") : ""}">
        <div class="top"><div class="swatch" style="background-color:${esc(r.brand_color)};${r.logo_path ? `background-image:url('${esc(modelUrl(r.logo_path))}')` : ""}">${r.logo_path ? "" : esc(r.name[0] || "?")}</div>
          <div><h3>${esc(r.name)}</h3><div class="muted" style="font-size:13px">${esc(r.city || "")} ${r.city ? "·" : ""} /${esc(r.slug)}</div></div></div>
        <div class="stat"><span>${r.items?.[0]?.count ?? 0} dishes</span><span>${r.languages.map((l) => l.toUpperCase()).join(" · ")}</span>
          ${isStaffAt(r) ? `<span class="pill">Team member</span>` : ""}${r.active ? `<span class="pill green">Live</span>` : `<span class="pill">Hidden</span>`}${r.ordering_enabled ? `<span class="pill gold">Orders on</span>` : ""}</div>
        ${isStaffAt(r) ? "" : (() => { const sb_ = one(r.sub), pl = S.plans.find((x) => x.id === sb_?.plan_id); return `<div style="font-size:13px" class="row"><span class="pill ${pl ? "" : "red"}">${pl ? esc(pl.name) : "No plan"}</span>${sb_ ? `<span class="muted">${esc(sb_.status)}</span>` : ""}</div>`; })()}
        ${isSuper() && r.order_mode === "pos" && r.pos_provider ? `<div style="font-size:13px"><span class="pill red">POS request: ${esc(r.pos_provider)}</span></div>` : ""}
        ${isSuper() ? `<div class="muted" style="font-size:13px">Owner: ${esc(r.owner?.email || (r.owner_email ? r.owner_email + " (invited)" : "none"))}</div>` : ""}
      </a>`).join("")}</div>`
    : `<div class="card empty"><h3>No restaurant yet</h3>${isSuper() ? `<p>Create a restaurant, choose its plan, then add dishes.</p><button class="btn primary" id="newr2">+ New restaurant</button>` : `<p>Your restaurant is being set up by AR Menu. It will appear here as soon as it's ready.</p>`}</div>`}
  `, "rest");
  for (const id of ["newr", "newr2"]) document.getElementById(id)?.addEventListener("click", () => restaurantForm());
  document.getElementById("demo")?.addEventListener("click", (e) => importDemo(e.target));
}

/* one-click demo: Dar Zellige with the two real scans that ship in /models */
async function importDemo(btn) {
  btn.disabled = true; btn.textContent = "Importing…";
  await guard(async () => {
    const r = check(await sb.from("restaurants").insert({ name: "Dar Zellige", slug: "dar-zellige", city: "Casablanca", tagline: "Restaurant & Café", owner_id: S.me.id, tables_count: 10 }).select().single());
    check(await sb.from("restaurant_tables").insert([...Array(10)].map((_, i) => ({ restaurant_id: r.id, label: String(i + 1), position: i + 1 }))));
    const [pz, su] = (check(await sb.from("categories").insert([
      { restaurant_id: r.id, name: { fr: "Pizzas", en: "Pizza", ar: "بيتزا" }, position: 0 },
      { restaurant_id: r.id, name: { fr: "Sushis", en: "Sushi", ar: "سوشي" }, position: 1 }]).select()) || []).sort((x, y) => x.position - y.position);
    const dishes = [
      { file: "pizza.glb", cat: pz.id, price: 60, kcal: null, size: 0.32, allergens: ["Gluten", "Milk"],
        name: { fr: "Pizza bresaola roquette", en: "Pizza bresaola & rocket", ar: "بيتزا بريزاولا والجرجير" },
        description: { fr: "Pâte au feu de bois, sauce tomate et mozzarella, garnie de bresaola de bœuf, roquette fraîche et câpres.", en: "Wood-fired base, tomato sauce and mozzarella, topped with beef bresaola, fresh rocket and capers.", ar: "عجينة في فرن الحطب، صلصة طماطم وموزاريلا، مع بريزاولا البقر والجرجير الطازج والكبار." } },
      { file: "sushi-boat.glb", cat: su.id, price: 180, kcal: null, size: 0.46, allergens: ["Fish", "Shellfish", "Eggs", "Soy"],
        name: { fr: "Bateau de sushis nigiri", en: "Nigiri sushi boat", ar: "قارب سوشي نيجيري" },
        description: { fr: "Un bateau en bois de nigiris pressés à la main sur riz vinaigré : saumon, tamago, thon, anguille et crevette.", en: "A wooden boat of hand-pressed nigiri on seasoned rice: salmon, tamago, tuna, eel and shrimp.", ar: "قارب خشبي من النيجيري المضغوط يدويًا على أرز متبّل: سلمون، تاماغو، تونة، أنقليس وجمبري." } },
    ];
    for (const [n, d] of dishes.entries()) {
      btn.textContent = `Uploading ${d.file}…`;
      const blob = await (await fetch(new URL(`../models/${d.file}`, location.href))).blob();
      const path = `${r.id}/${d.file.replace(".glb", "")}-${Date.now()}.glb`;
      check(await sb.storage.from("models").upload(path, blob, { contentType: "model/gltf-binary" }));
      check(await sb.from("items").insert({ restaurant_id: r.id, category_id: d.cat, name: d.name, description: d.description, price: d.price, kcal: d.kcal, allergens: d.allergens, model_path: path, model_size_m: d.size, is_scan: true, position: n }));
    }
    toast("Demo restaurant imported."); location.hash = `#/r/${r.id}/items`;
  });
  btn.disabled = false; btn.textContent = "Import demo restaurant";
}

/* ---------- restaurant form (create / edit) ---------- */
function restaurantForm(r = null, preset = {}) {
  const edit = !!r;
  r = r || { ...preset, ...{ name: "", slug: "", city: "", tagline: "", currency: "MAD", languages: ["fr", "en", "ar"], default_lang: "fr", brand_color: "#2f9e6b", tables_count: 10, active: true }, ...preset };
  openModal(`<form id="rf" novalidate>
    <div class="bar"><h2>${edit ? "Restaurant details" : "New restaurant"}</h2><button type="button" class="x" data-close aria-label="Close">×</button></div>
    <div class="err" id="rferr" hidden></div>
    <div class="grid2">
      <label class="field"><span>Name</span><input type="text" name="name" value="${esc(r.name)}" required></label>
      <label class="field"><span>Web address</span><input type="text" name="slug" value="${esc(r.slug)}" required pattern="[a-z0-9-]+"><small>${esc(MENU_BASE)}?r=<b id="slugp">${esc(r.slug || "…")}</b></small></label>
      <label class="field"><span>City</span><input type="text" name="city" value="${esc(r.city || "")}"></label>
      <label class="field"><span>Tagline</span><input type="text" name="tagline" value="${esc(r.tagline || "")}" placeholder="Restaurant & Café"></label>
    </div>
    <div class="grid3">
      <label class="field"><span>Currency</span><select name="currency">${["MAD", "EUR", "USD", "GBP", "AED", "SAR"].map((c) => `<option ${c === r.currency ? "selected" : ""}>${c}</option>`).join("")}</select></label>
      <label class="field"><span>Default language</span><select name="default_lang">${Object.entries(LANGS).map(([k, v]) => `<option value="${k}" ${k === r.default_lang ? "selected" : ""}>${v}</option>`).join("")}</select></label>
      ${edit ? `<div class="field"><span>Tables</span><small style="margin-top:8px">Add, rename and print tables in the <b>Tables & QR codes</b> tab.</small></div>` : `<label class="field"><span>Tables to create</span><input type="number" name="tables_count" min="1" max="300" value="${r.tables_count}"><small>Numbered 1, 2, 3… You can rename them later.</small></label>`}
    </div>
    <div class="field"><span>Menu languages</span><div class="row">${Object.entries(LANGS).map(([k, v]) => `<label class="check"><input type="checkbox" name="lang" value="${k}" ${r.languages.includes(k) ? "checked" : ""}>${v}${k === "ar" ? " (right-to-left)" : ""}</label>`).join("")}</div></div>
    <div class="row">
      <label class="field"><span>Brand colour</span><input type="color" name="brand_color" value="${esc(r.brand_color)}"></label>
      <label class="field" style="flex:1"><span>Logo (optional, square PNG works best)</span><input type="file" name="logo" accept="image/png,image/jpeg,image/webp"></label>
    </div>
    <div class="field"><span>Welcome screen (shown when customers scan the QR code)</span><small>Leave empty to use “Welcome to ${esc(r.name || "your restaurant")}” and the standard instructions.</small></div>
    ${Object.entries(LANGS).map(([k, v]) => `<div class="grid2" data-wl="${k}" ${r.languages.includes(k) ? "" : "hidden"}>
      <label class="field"><span>Title · ${v}</span><input type="text" name="wt_${k}" dir="${k === "ar" ? "rtl" : "ltr"}" value="${esc((r.welcome_title || {})[k] || "")}" placeholder="${esc({ fr: "Bienvenue chez ", en: "Welcome to ", ar: "مرحبًا بكم في " }[k] + (r.name || "…"))}"></label>
      <label class="field"><span>Text · ${v}</span><input type="text" name="wx_${k}" dir="${k === "ar" ? "rtl" : "ltr"}" value="${esc((r.welcome_text || {})[k] || "")}" placeholder="${esc({ fr: "Pointez la caméra vers la table…", en: "Point your camera at the table…", ar: "وجّه الكاميرا نحو الطاولة…" }[k])}"></label></div>`).join("")}
    <label class="field"><span>Google review link (optional)</span><input type="url" name="google_review_url" value="${esc(r.google_review_url || "")}" placeholder="https://g.page/r/…/review"><small>Happy guests (4 or 5 stars) are invited to post their review on Google. In Google Business Profile: <b>Ask for reviews</b> → copy the link.</small></label>
    <div class="card" style="margin:6px 0 14px;background:#f1faf5;display:grid;gap:6px"><h3>WhatsApp alerts</h3>
      <label class="check"><input type="checkbox" name="wa_on" ${r.whatsapp_alerts ? "checked" : ""}> Send new orders, waiter calls and bill requests by WhatsApp</label>
      <label class="field" style="margin:0"><span>Phone numbers (international format, comma separated)</span><input type="text" name="wa_nums" inputmode="tel" value="${esc((r.whatsapp_numbers || []).join(", "))}" placeholder="+212 6 12 34 56 78, +212 7 …"><small>The manager's phone, the counter… Messages come from the AR Menu WhatsApp number.</small></label></div>
    <label class="check"><input type="checkbox" name="active" ${r.active ? "checked" : ""}> Menu is live for customers</label>
    ${isSuper() ? (() => { const sub = one(r.sub) || {}; return `<div class="card" style="margin-top:14px;background:#fff8ef;display:grid;gap:4px">
      <h3>Plan & subscription</h3><small class="muted">The plan decides whether the menu has the order button.</small>
      <div class="grid2" style="margin-top:10px">
        <label class="field"><span>Plan</span><select name="plan_id"><option value="">No plan yet</option>${S.plans.map((p) => `<option value="${p.id}" ${p.id === sub.plan_id ? "selected" : ""}>${esc(p.name)}${p.includes_ordering ? " · with ordering" : ""}</option>`).join("")}</select></label>
        <label class="field"><span>Status</span><select name="sub_status">${["pending", "active", "paused", "cancelled"].map((k) => `<option ${k === (sub.status || "pending") ? "selected" : ""}>${k}</option>`).join("")}</select></label>
        <label class="field"><span>Coupon code</span><div class="row" style="flex-wrap:nowrap"><input type="text" name="coupon" value="${esc(sub.coupon_code || "")}" placeholder="Optional" style="text-transform:uppercase"><button type="button" class="btn small" id="applyc">Apply</button></div><small id="cinfo" class="muted"></small></label>
        <label class="field"><span>Start date</span><input type="text" name="started_on" value="${esc(sub.started_on || "")}" placeholder="YYYY-MM-DD"></label>
        <label class="field"><span>Setup fee (one-time)</span><input type="number" name="setup_price" min="0" step="1" value="${sub.setup_price ?? ""}" placeholder="Plan price"></label>
        <label class="field"><span>Monthly subscription</span><input type="number" name="monthly_price" min="0" step="1" value="${sub.monthly_price ?? ""}" placeholder="Plan price"></label>
      </div><small class="muted" id="pinfo"></small>
      <label class="field" style="margin:6px 0 0"><span>Internal note</span><input type="text" name="sub_note" value="${esc(sub.note || "")}" placeholder="Payment method, agreement…"></label></div>`; })() : ""}
    ${isSuper() ? `<label class="field" style="margin-top:12px"><span>Owner's email</span><input type="email" name="owner_email" value="${esc(r.owner?.email || r.owner_email || "")}" placeholder="owner@restaurant.ma"><small>If this person has no account yet, the restaurant is linked to them automatically when they sign up with this email.</small></label>` : ""}
    <div class="foot">${edit ? `<button type="button" class="btn danger" id="delr">Delete</button><span class="spacer"></span>` : ""}<button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">${edit ? "Save" : "Create restaurant"}</button></div>
  </form>`);
  const f = document.getElementById("rf"), err = document.getElementById("rferr");
  let slugTouched = edit;
  let coupon = null;
  if (isSuper()) {
    const sub = one(r.sub) || {};
    const plan = () => S.plans.find((p) => p.id === f.plan_id.value);
    const refresh = (overwrite) => {
      const p = plan(); if (!p) { document.getElementById("pinfo").textContent = ""; return; }
      const s1 = applyCoupon(+p.setup_price || 0, coupon, "setup"), m1 = applyCoupon(+p.price_month || 0, coupon, "monthly");
      if (overwrite) { f.setup_price.value = +p.setup_price ? s1 : ""; f.monthly_price.value = +p.price_month ? m1 : ""; }
      document.getElementById("pinfo").textContent = `Plan price: setup ${priceOr(p.setup_price, p.currency)} · monthly ${priceOr(p.price_month, p.currency)}${coupon ? ` → with ${coupon.code}: ${priceOr(s1, p.currency)} · ${priceOr(m1, p.currency)}` : ""}`;
    };
    const checkCoupon = async () => {
      const code = f.coupon.value.trim().toUpperCase(); f.coupon.value = code; const info = document.getElementById("cinfo");
      if (!code) { coupon = null; info.textContent = ""; refresh(true); return; }
      const c = (await sb.from("coupons").select("*").eq("code", code).maybeSingle()).data;
      const today = new Date().toISOString().slice(0, 10);
      const bad = !c ? "Unknown code" : !c.active ? "Inactive" : c.starts_on && today < c.starts_on ? "Not started yet" : c.ends_on && today > c.ends_on ? "Expired"
        : c.max_uses && c.used_count >= c.max_uses && c.id !== sub.coupon_id ? "Already used up" : c.plan_id && f.plan_id.value && c.plan_id !== f.plan_id.value ? "Not valid for this plan" : "";
      coupon = bad ? null : c; info.textContent = bad || couponLabel(c); info.style.color = bad ? "var(--danger)" : "#1d6b47"; refresh(true);
    };
    f.plan_id.onchange = () => (coupon ? checkCoupon() : refresh(true));
    document.getElementById("applyc").onclick = checkCoupon;
    if (sub.coupon_id) sb.from("coupons").select("*").eq("id", sub.coupon_id).maybeSingle().then(({ data }) => { if (data) { f.coupon.value = data.code; coupon = data; document.getElementById("cinfo").textContent = couponLabel(data); refresh(false); } });
    else refresh(!sub.plan_id);
    f._sub = () => ({ plan_id: f.plan_id.value || null, coupon_id: coupon?.id || null, status: f.sub_status.value,
      setup_price: f.setup_price.value === "" ? null : +f.setup_price.value, monthly_price: f.monthly_price.value === "" ? null : +f.monthly_price.value,
      started_on: /^\d{4}-\d{2}-\d{2}$/.test(f.started_on.value.trim()) ? f.started_on.value.trim() : null, note: f.sub_note.value.trim() || null, currency: plan()?.currency || "MAD" });
  }
  f.addEventListener("change", (e) => { if (e.target.name === "lang") f.querySelectorAll("[data-wl]").forEach((g) => (g.hidden = !f.querySelector(`input[name=lang][value=${g.dataset.wl}]`).checked)); });
  f.slug.addEventListener("input", () => { slugTouched = true; f.slug.value = slugify(f.slug.value) || f.slug.value.toLowerCase(); document.getElementById("slugp").textContent = f.slug.value || "…"; });
  f.name.addEventListener("input", () => { if (!slugTouched) { f.slug.value = slugify(f.name.value); document.getElementById("slugp").textContent = f.slug.value || "…"; } });
  document.getElementById("delr")?.addEventListener("click", () => confirmBox(`Delete “${r.name}”?`, "All its categories, dishes and QR links stop working. This cannot be undone.", "Delete restaurant", async () => {
    await guard(async () => { check(await sb.from("restaurants").delete().eq("id", r.id)); toast("Restaurant deleted."); location.hash = "#/"; });
  }));
  f.addEventListener("submit", async (e) => {
    e.preventDefault(); err.hidden = true;
    const langs = [...f.querySelectorAll("input[name=lang]:checked")].map((i) => i.value);
    const row = {
      name: f.name.value.trim(), slug: slugify(f.slug.value), city: f.city.value.trim() || null, tagline: f.tagline.value.trim() || null,
      currency: f.currency.value, default_lang: langs.includes(f.default_lang.value) ? f.default_lang.value : langs[0], languages: langs,
      welcome_title: Object.fromEntries(langs.map((l) => [l, f["wt_" + l].value.trim()]).filter(([, v]) => v)),
      welcome_text: Object.fromEntries(langs.map((l) => [l, f["wx_" + l].value.trim()]).filter(([, v]) => v)),
      whatsapp_alerts: f.wa_on.checked,
      whatsapp_numbers: f.wa_nums.value.split(/[,;\n]/).map((x) => x.replace(/[^\d+]/g, "")).filter((x) => x.replace(/\D/g, "").length >= 8).slice(0, 5),
      google_review_url: /^https:\/\/\S+$/.test(f.google_review_url.value.trim()) ? f.google_review_url.value.trim() : null,
      brand_color: f.brand_color.value, ...(edit ? {} : { tables_count: Math.max(1, Math.min(300, +f.tables_count.value || 10)) }), active: f.active.checked,
    };
    if (!row.name || !row.slug) { err.textContent = "Name and web address are required."; err.hidden = false; return; }
    if (!langs.length) { err.textContent = "Choose at least one menu language."; err.hidden = false; return; }
    const btn = f.querySelector("button[type=submit]"); btn.disabled = true;
    try {
      if (isSuper()) {
        const email = f.owner_email.value.trim().toLowerCase();
        row.owner_email = email || null;   // the database links the matching account automatically
        if (!email && !edit) row.owner_id = S.me.id;
      }
      let saved;
      if (edit) saved = check(await sb.from("restaurants").update(row).eq("id", r.id).select().single());
      else saved = check(await sb.from("restaurants").insert(row).select().single());
      if (isSuper()) check(await sb.from("subscriptions").upsert({ restaurant_id: saved.id, ...f._sub() }));
      if (!edit) check(await sb.from("restaurant_tables").insert([...Array(saved.tables_count)].map((_, i) => ({ restaurant_id: saved.id, label: String(i + 1), position: i + 1 }))));
      const logo = f.logo.files[0];
      if (logo) {
        const path = `${saved.id}/logo-${Date.now()}.${logo.name.split(".").pop().toLowerCase()}`;
        check(await sb.storage.from("models").upload(path, logo, { upsert: true, contentType: logo.type }));
        if (saved.logo_path) await sb.storage.from("models").remove([saved.logo_path]);
        check(await sb.from("restaurants").update({ logo_path: path }).eq("id", saved.id));
      }
      toast(edit ? "Saved." : "Restaurant created.");
      closeModal();
      if (edit) route(); else location.hash = `#/r/${saved.id}/categories`;
    } catch (e2) { err.textContent = friendly(e2); err.hidden = false; btn.disabled = false; }
  });
}

/* ---------- restaurant detail ---------- */
async function restaurantView(id, tab) {
  const r = check(await sb.from("restaurants").select("*, owner:profiles!restaurants_owner_id_fkey(email,full_name), sub:subscriptions(*)").eq("id", id).maybeSingle());
  if (!r) { location.hash = "#/"; return; }
  const staff = isStaffAt(r);
  const allowed = staff ? [...(r.ordering_enabled ? ["orders"] : []), "stock"] : [...(r.ordering_enabled ? ["orders"] : []), "items", "categories", "qr", "reviews", "team", "stats"];
  if (!allowed.includes(tab)) { location.hash = `#/r/${id}/${allowed[0] === "orders" && !staff ? "items" : allowed[0]}`; return; }
  const cats = check(await sb.from("categories").select("*").eq("restaurant_id", id).order("position"));
  const items = check(await sb.from("items").select("*").eq("restaurant_id", id).order("position"));
  const L = r.default_lang;
  const link = `${MENU_BASE}?r=${encodeURIComponent(r.slug)}`;
  const tabs = staff ? [...(r.ordering_enabled ? [["orders", "Orders"]] : []), ["stock", "Sold out"]]
    : [...(r.ordering_enabled ? [["orders", "Orders"]] : []), ["items", `Dishes (${items.length})`], ["categories", `Categories (${cats.length})`], ["qr", "Tables & QR codes"], ["reviews", "Reviews"], ["team", "Team"], ["stats", "Views"]];
  let body = "";
  if (tab === "items") body = itemsTab(r, cats, items, L);
  else if (tab === "categories") body = catsTab(r, cats, items, L);
  else if (tab === "qr") body = `<div id="tablesBox"><p class="muted">Loading tables…</p></div>`;
  else if (tab === "orders" && r.ordering_enabled) body = `<div id="ordersBox"><p class="muted">Loading orders…</p></div>`;
  else if (tab === "stock") body = stockTab(r, cats, items, L);
  else if (tab === "reviews") body = `<div id="revBox"><p class="muted">Loading reviews…</p></div>`;
  else if (tab === "team") body = `<div id="teamBox"><p class="muted">Loading team…</p></div>`;
  else { const since = new Date(Date.now() - 30 * 864e5).toISOString();
    const vis = (await sb.from("menu_visits").select("table_label,created_at").eq("restaurant_id", r.id).gte("created_at", since).limit(20000)).data || [];
    body = statsTab(r, items, L, vis); }
  app.innerHTML = shell(`
    <div class="crumb"><a href="#/">Restaurants</a> /</div>
    <div class="head"><div><h1>${esc(r.name)}</h1><p>${r.active ? `<span class="pill green">Live</span>` : `<span class="pill">Hidden</span>`} <a href="${esc(link)}" target="_blank" rel="noopener">${esc(link.replace(/^https?:\/\//, ""))}</a></p></div>
      <div class="row">${r.ordering_enabled ? `<a class="btn dark" href="#/kitchen/${r.id}">Kitchen screen</a>` : ""}${isSuper() ? `<button class="btn" id="preview">Preview as owner</button>` : ""}<a class="btn" href="${esc(link)}" target="_blank" rel="noopener">Open menu</a>${staff ? "" : `<button class="btn" id="editr">Restaurant settings</button>`}</div></div>
    <nav class="tabs">${tabs.map(([k, v]) => `<a href="#/r/${id}/${k}" class="${tab === k ? "on" : ""}">${v}</a>`).join("")}</nav>
    ${body}`, "rest");
  document.getElementById("editr")?.addEventListener("click", () => restaurantForm(r));
  document.getElementById("preview")?.addEventListener("click", () => { S.preview = { rid: r.id, name: r.name, owner: r.owner?.email || r.owner_email }; location.hash = "#/"; route(); });
  if (tab === "items") bindItems(r, cats, items);
  if (tab === "categories") bindCats(r, cats);
  if (tab === "qr") tablesView(r);
  if (tab === "orders" && r.ordering_enabled) ordersView(r, staff);
  if (tab === "stock") bindStock();
  if (tab === "reviews") reviewsView(r);
  if (tab === "team") teamView(r);
}

/* ---------- dishes ---------- */
function itemsTab(r, cats, items, L) {
  if (!cats.length) return `<div class="card empty"><h3>Start with categories</h3><p>Create a few categories (for example Pizzas, Sushis, Drinks) before adding dishes.</p><a class="btn primary" href="#/r/${r.id}/categories">Add categories</a></div>`;
  const groups = [...cats.map((c) => [c, items.filter((i) => i.category_id === c.id)]), [null, items.filter((i) => !cats.some((c) => c.id === i.category_id))]].filter(([c, l]) => c || l.length);
  return `<div class="row" style="margin-bottom:14px"><span class="muted">${items.length} dish${items.length === 1 ? "" : "es"} · ${items.filter((i) => i.model_path).length} with 3D</span><span class="spacer"></span><button class="btn primary" data-new-item>+ Add dish</button></div>
  ${items.length ? groups.map(([c, list]) => `
    <div class="cat-title">${esc(c ? t(c.name, L) : "Uncategorised")} <span class="pill">${list.length}</span></div>
    <div class="items">${list.map((i) => `
      <div class="card item">
        <div class="thumb">${i.model_path ? `<model-viewer src="${esc(modelUrl(i.model_path))}" loading="lazy" reveal="auto" camera-orbit="30deg 60deg auto" interaction-prompt="none" disable-zoom></model-viewer>` : "No 3D yet"}</div>
        <div><h3>${esc(t(i.name, L))}</h3><div class="meta">${i.sold_out ? `<span class="pill red">Sold out</span>` : ""}${i.is_special ? `<span class="pill gold">Today's special</span>` : ""}${i.is_chef ? `<span class="pill">Chef's choice</span>` : ""}${i.available_from && i.available_to ? `<span class="pill">${esc(i.available_from.slice(0, 5))}–${esc(i.available_to.slice(0, 5))}</span>` : ""}${(i.options || []).length ? `<span class="pill">${i.options.length} option${i.options.length > 1 ? "s" : ""}</span>` : ""}${i.available ? "" : `<span class="pill red">Hidden</span>`}${i.model_path ? `<span class="pill green">3D</span>` : `<span class="pill gold">No 3D</span>`}${(i.allergens || []).slice(0, 4).map((a) => `<span>${esc(a)}</span>`).join("")}</div></div>
        <div class="right"><div class="price">${esc(money(i.price, r.currency))}</div><div class="acts">
          <button class="btn small" data-move="${i.id}" data-dir="-1" aria-label="Move up">↑</button><button class="btn small" data-move="${i.id}" data-dir="1" aria-label="Move down">↓</button>
          <button class="btn small" data-tog="sold_out" data-id="${i.id}" title="Sold out today">${i.sold_out ? "Back in stock" : "Sold out"}</button>
          <button class="btn small" data-tog="is_special" data-id="${i.id}" title="Today's special" aria-pressed="${i.is_special}" style="${i.is_special ? "background:#f7ebcf" : ""}">★ Today</button>
          <button class="btn small" data-edit-item="${i.id}">Edit</button></div></div>
      </div>`).join("")}${!list.length ? `<p class="muted">No dishes in this category yet.</p>` : ""}</div>`).join("")
  : `<div class="card empty"><h3>No dishes yet</h3><p>Add your first dish and upload its 3D scan (.glb).</p><button class="btn primary" data-new-item>+ Add dish</button></div>`}`;
}
function bindItems(r, cats, items) {
  app.querySelectorAll("[data-new-item]").forEach((b) => (b.onclick = () => itemForm(r, cats, null, items)));
  app.querySelectorAll("[data-edit-item]").forEach((b) => (b.onclick = () => itemForm(r, cats, items.find((i) => i.id === b.dataset.editItem), items)));
  app.querySelectorAll("[data-tog]").forEach((b) => (b.onclick = () => guard(async () => {
    const it = items.find((i) => i.id === b.dataset.id), k = b.dataset.tog, v = !it[k];
    check(await sb.from("items").update({ [k]: v }).eq("id", it.id)); it[k] = v;
    toast(k === "sold_out" ? (v ? "Marked sold out. Guests can't order it." : "Back in stock.") : v ? "Shown as today's special." : "No longer today's special."); route();
  })));
  app.querySelectorAll("[data-move]").forEach((b) => (b.onclick = () => guard(async () => {
    const it = items.find((i) => i.id === b.dataset.move), same = items.filter((i) => i.category_id === it.category_id);
    const k = same.indexOf(it), j = k + +b.dataset.dir; if (j < 0 || j >= same.length) return;
    [same[k], same[j]] = [same[j], same[k]];
    await Promise.all(same.map((x, n) => sb.from("items").update({ position: n }).eq("id", x.id)));
    route();
  })));
}

function itemForm(r, cats, it, items) {
  const edit = !!it;
  it = it || { name: {}, description: {}, price: "", kcal: "", allergens: [], category_id: cats[0]?.id, available: true, is_scan: true, model_path: null, model_size_m: null, position: items.length };
  let lang = r.languages[0];
  let file = null;
  const name = { ...it.name }, desc = { ...it.description };
  openModal(`<form id="itf" novalidate>
    <div class="bar"><h2>${edit ? "Edit dish" : "New dish"}</h2><button type="button" class="x" data-close aria-label="Close">×</button></div>
    <div class="err" id="iterr" hidden></div>
    <div class="ltabs" id="ltabs">${r.languages.map((l) => `<button type="button" data-l="${l}">${LANGS[l]}</button>`).join("")}</div>
    <label class="field"><span>Dish name <em id="lname"></em></span><input type="text" name="name"></label>
    <label class="field"><span>Description</span><textarea name="desc"></textarea></label>
    <div class="grid3">
      <label class="field"><span>Price (${esc(r.currency)})</span><input type="number" name="price" min="0" step="0.5" value="${esc(it.price)}" inputmode="decimal"></label>
      <label class="field"><span>Category</span><select name="category_id">${cats.map((c) => `<option value="${c.id}" ${c.id === it.category_id ? "selected" : ""}>${esc(t(c.name, r.default_lang))}</option>`).join("")}</select></label>
      <label class="field"><span>Calories (kcal)</span><input type="number" name="kcal" min="0" value="${esc(it.kcal ?? "")}" inputmode="numeric"></label>
    </div>
    <div class="field"><span>Allergens & labels</span><div class="row">${ALLERGENS.map((a) => `<label class="check" style="min-height:30px"><input type="checkbox" name="al" value="${a}" ${(it.allergens || []).includes(a) ? "checked" : ""}>${a}</label>`).join("")}</div></div>
    <div class="field"><span>3D model (.glb)</span>
      <div class="drop" id="drop">
        ${it.model_path ? `<model-viewer id="mvp" src="${esc(modelUrl(it.model_path))}" camera-controls auto-rotate></model-viewer>` : `<model-viewer id="mvp" camera-controls auto-rotate hidden></model-viewer><p class="muted" id="nomodel" style="margin:0">No 3D model yet</p>`}
        <div class="row"><label class="btn"><input type="file" name="glb" accept=".glb,model/gltf-binary" hidden>${it.model_path ? "Replace .glb" : "Upload .glb"}</label>${it.model_path ? `<button type="button" class="btn danger small" id="rmglb">Remove</button>` : ""}</div>
        <small id="glbinfo" class="muted">Scan with KIRI Engine, Polycam or RealityScan and export as GLB. Up to 50 MB; under 5 MB loads fastest on phones.</small>
        <div class="progress" id="prog" hidden><i></i></div>
      </div></div>
    <div class="grid2">
      <label class="field"><span>Real width on the table (cm)</span><input type="number" name="size" min="3" max="150" value="${it.model_size_m ? Math.round(it.model_size_m * 100) : ""}" placeholder="e.g. 32 for a pizza"><small>Leave empty to use the scan's own size.</small></label>
      <div class="field"><span>Display</span><label class="check"><input type="checkbox" name="available" ${it.available ? "checked" : ""}> Visible on the menu</label><label class="check"><input type="checkbox" name="is_scan" ${it.is_scan ? "checked" : ""}> Show “Real 3D scan” badge</label></div>
    </div>
    <div class="grid2">
      <div class="field"><span>Highlights</span><label class="check"><input type="checkbox" name="is_special" ${it.is_special ? "checked" : ""}> Today's special (shown first)</label><label class="check"><input type="checkbox" name="is_chef" ${it.is_chef ? "checked" : ""}> Chef's choice</label><label class="check"><input type="checkbox" name="sold_out" ${it.sold_out ? "checked" : ""}> Sold out right now</label><small>“Popular” is added automatically to your most viewed dishes.</small></div>
      <div class="field"><span>Served only between (optional)</span><div class="row" style="flex-wrap:nowrap"><input type="time" name="from" value="${esc((it.available_from || "").slice(0, 5))}" style="min-height:44px"><span>and</span><input type="time" name="to" value="${esc((it.available_to || "").slice(0, 5))}" style="min-height:44px"></div><small>e.g. breakfast 07:00–12:00. Outside these hours guests see it but can't order it.</small></div>
    </div>
    <div class="field"><span>Choices & extras <small class="muted" style="font-weight:400">(sizes, cooking, sauces, supplements…)</small></span><div id="optEd" style="display:grid;gap:10px"></div><button type="button" class="btn small" id="addGrp" style="justify-self:start">+ Add a choice group</button></div>
    ${items.filter((x) => x.id !== it.id).length ? `<div class="field"><span>Goes well with <small class="muted" style="font-weight:400">(suggested in the guest's order)</small></span><div class="row">${items.filter((x) => x.id !== it.id).map((x) => `<label class="check" style="min-height:30px"><input type="checkbox" name="pair" value="${x.id}" ${(it.pairs_with || []).includes(x.id) ? "checked" : ""}>${esc(t(x.name, r.default_lang))}</label>`).join("")}</div></div>` : ""}
    <div class="foot">${edit ? `<button type="button" class="btn danger" id="deli">Delete</button><span class="spacer"></span>` : ""}<button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">${edit ? "Save dish" : "Add dish"}</button></div>
  </form>`);
  const f = document.getElementById("itf"), err = document.getElementById("iterr"), mv = document.getElementById("mvp");
  let removeModel = false;
  const syncLang = () => {
    document.querySelectorAll("#ltabs button").forEach((b) => b.classList.toggle("on", b.dataset.l === lang));
    f.name.value = name[lang] || ""; f.desc.value = desc[lang] || "";
    f.name.dir = f.desc.dir = lang === "ar" ? "rtl" : "ltr";
    document.getElementById("lname").textContent = `(${LANGS[lang]})`;
  };
  f.name.addEventListener("input", () => (name[lang] = f.name.value));
  f.desc.addEventListener("input", () => (desc[lang] = f.desc.value));
  document.getElementById("ltabs").onclick = (e) => { const b = e.target.closest("button"); if (b) { lang = b.dataset.l; syncLang(); } };
  syncLang();
  /* choices & extras editor */
  let groups = JSON.parse(JSON.stringify(it.options || []));
  const LS = r.languages, ph = { fr: "Français", en: "English", ar: "العربية" };
  const drawOpts = () => {
    document.getElementById("optEd").innerHTML = groups.map((g, gi) => `<div class="card" style="padding:12px;background:#fffdf8;display:grid;gap:8px">
      <div class="row" style="flex-wrap:nowrap"><b style="flex:1">Group ${gi + 1}</b><label class="check" style="min-height:30px"><input type="checkbox" data-greq="${gi}" ${g.required ? "checked" : ""}> Required</label><label class="check" style="min-height:30px"><input type="checkbox" data-gmul="${gi}" ${g.multi ? "checked" : ""}> Several allowed</label><button type="button" class="btn small danger" data-gdel="${gi}" aria-label="Remove group">×</button></div>
      <div class="row">${LS.map((l) => `<input type="text" data-gname="${gi}" data-l="${l}" value="${esc((g.name || {})[l] || "")}" placeholder="Group name · ${ph[l]} (e.g. ${l === "ar" ? "الحجم" : l === "en" ? "Size" : "Taille"})" dir="${l === "ar" ? "rtl" : "ltr"}" style="flex:1;min-width:140px;min-height:40px">`).join("")}</div>
      ${(g.choices || []).map((c, ci) => `<div class="row" style="flex-wrap:nowrap;gap:6px">${LS.map((l) => `<input type="text" data-cname="${gi}:${ci}" data-l="${l}" value="${esc((c.name || {})[l] || "")}" placeholder="${ph[l]}" dir="${l === "ar" ? "rtl" : "ltr"}" style="flex:1;min-width:0;min-height:40px">`).join("")}<input type="number" data-cprice="${gi}:${ci}" value="${+c.price || ""}" placeholder="+ ${esc(r.currency)}" min="0" step="1" style="width:90px;min-height:40px"><button type="button" class="btn small" data-cdel="${gi}:${ci}" aria-label="Remove choice">×</button></div>`).join("")}
      <button type="button" class="btn small" data-cadd="${gi}" style="justify-self:start">+ Add a choice</button></div>`).join("") || `<p class="muted" style="margin:0;font-size:14px">No choices. Add a group for sizes (Small / Large), cooking, sauces or paid extras.</p>`;
  };
  const ed = () => document.getElementById("optEd");
  document.getElementById("addGrp").onclick = () => { groups.push({ name: {}, required: false, multi: false, choices: [{ name: {}, price: 0 }, { name: {}, price: 0 }] }); drawOpts(); };
  f.addEventListener("input", (e) => { const d = e.target.dataset;
    if (d.gname !== undefined) (groups[+d.gname].name ||= {})[d.l] = e.target.value;
    if (d.cname !== undefined) { const [g, c] = d.cname.split(":").map(Number); (groups[g].choices[c].name ||= {})[d.l] = e.target.value; }
    if (d.cprice !== undefined) { const [g, c] = d.cprice.split(":").map(Number); groups[g].choices[c].price = +e.target.value || 0; } });
  f.addEventListener("change", (e) => { const d = e.target.dataset; if (d.greq !== undefined) groups[+d.greq].required = e.target.checked; if (d.gmul !== undefined) groups[+d.gmul].multi = e.target.checked; });
  f.addEventListener("click", (e) => { const d = e.target.dataset;
    if (d.gdel !== undefined) { groups.splice(+d.gdel, 1); drawOpts(); }
    if (d.cadd !== undefined) { groups[+d.cadd].choices.push({ name: {}, price: 0 }); drawOpts(); }
    if (d.cdel !== undefined) { const [g, c] = d.cdel.split(":").map(Number); groups[g].choices.splice(c, 1); drawOpts(); } });
  drawOpts();
  f.glb.addEventListener("change", async () => {
    const picked = f.glb.files[0]; if (!picked) return;
    if (!/\.glb$/i.test(picked.name)) { file = null; return toast("Please choose a .glb file.", true); }
    if (picked.size > 400 * 1024 * 1024) { file = null; return toast("That file is over 400 MB. Please export a lighter version.", true); }
    const info = document.getElementById("glbinfo"), sub = f.querySelector("button[type=submit]"), head = `${picked.name} · ${fmtSize(picked.size)}`;
    file = null; sub.disabled = true; info.textContent = `${head} — optimizing…`;
    try {
      const { optimizeGlb } = await import(`./optimize.js${new URL(import.meta.url).search}`);
      const res = await optimizeGlb(picked, (step) => (info.textContent = `${head} — ${step}`));
      file = res.file.size < picked.size ? res.file : picked;
      info.textContent = file === picked ? `${head} — already light, uploaded as is.` : `${head} → ${fmtSize(file.size)}, optimized automatically for phones.`;
    } catch (e2) { console.warn(e2); file = picked; info.textContent = `${head} — couldn't optimize this file, it will be uploaded as is.`; }
    sub.disabled = false;
    if (file.size > 50 * 1024 * 1024) { file = null; info.textContent += " Still over 50 MB: please export a lighter version."; return; }
    if (file.size > 8e6) info.textContent += " Still large: may load slowly on mobile data.";
    mv.hidden = false; document.getElementById("nomodel")?.remove();
    mv.src = URL.createObjectURL(file); removeModel = false;
  });
  document.getElementById("rmglb")?.addEventListener("click", () => { removeModel = true; file = null; mv.hidden = true; document.getElementById("glbinfo").textContent = "The 3D model will be removed when you save."; });
  document.getElementById("deli")?.addEventListener("click", () => confirmBox(`Delete “${t(it.name, r.default_lang)}”?`, "The dish and its 3D file are removed from the menu.", "Delete dish", () => guard(async () => {
    check(await sb.from("items").delete().eq("id", it.id));
    if (it.model_path) await sb.storage.from("models").remove([it.model_path]);
    toast("Dish deleted."); route();
  })));
  f.addEventListener("submit", async (e) => {
    e.preventDefault(); err.hidden = true;
    if (!Object.values(name).some((v) => v && v.trim())) { err.textContent = "Give the dish a name in at least one language."; err.hidden = false; return; }
    if (f.price.value === "" || +f.price.value < 0) { err.textContent = "Enter a price."; err.hidden = false; return; }
    const btn = f.querySelector("button[type=submit]"); btn.disabled = true;
    const prog = document.getElementById("prog"), bar = prog.querySelector("i");
    const clean = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, (v || "").trim()]).filter(([, v]) => v));
    const row = {
      restaurant_id: r.id, category_id: f.category_id.value || null, name: clean(name), description: clean(desc),
      price: +f.price.value, kcal: f.kcal.value === "" ? null : Math.round(+f.kcal.value),
      allergens: [...f.querySelectorAll("input[name=al]:checked")].map((i) => i.value),
      model_size_m: f.size.value ? +f.size.value / 100 : null, available: f.available.checked, is_scan: f.is_scan.checked,
      is_special: f.is_special.checked, is_chef: f.is_chef.checked, sold_out: f.sold_out.checked,
      available_from: f.from.value && f.to.value ? f.from.value : null, available_to: f.from.value && f.to.value ? f.to.value : null,
      pairs_with: [...f.querySelectorAll("input[name=pair]:checked")].map((i) => i.value),
      options: groups.map((g) => ({ name: clean(g.name || {}), required: !!g.required, multi: !!g.multi,
        choices: (g.choices || []).map((c) => ({ name: clean(c.name || {}), price: +c.price || 0 })).filter((c) => Object.keys(c.name).length) })).filter((g) => g.choices.length),
    };
    try {
      if (file) {
        prog.hidden = false; bar.style.width = "15%";
        const tick = setInterval(() => (bar.style.width = Math.min(90, parseFloat(bar.style.width) + 5) + "%"), 400);
        const path = `${r.id}/${slugify(t(row.name, r.default_lang)) || "dish"}-${Date.now()}.glb`;
        const up = await sb.storage.from("models").upload(path, file, { contentType: "model/gltf-binary", upsert: false });
        clearInterval(tick); bar.style.width = "100%";
        check(up);
        if (it.model_path) await sb.storage.from("models").remove([it.model_path]);
        row.model_path = path;
      } else if (removeModel) {
        if (it.model_path) await sb.storage.from("models").remove([it.model_path]);
        row.model_path = null;
      }
      if (edit) check(await sb.from("items").update(row).eq("id", it.id));
      else check(await sb.from("items").insert({ ...row, position: items.length }));
      toast(edit ? "Dish saved." : "Dish added."); closeModal(); route();
    } catch (e2) { err.textContent = friendly(e2); err.hidden = false; btn.disabled = false; prog.hidden = true; }
  });
}

/* ---------- categories ---------- */
function catsTab(r, cats, items, L) {
  return `<div class="card" style="margin-bottom:16px"><form id="catf" class="row" novalidate>
      ${r.languages.map((l) => `<input type="text" name="${l}" placeholder="${LANGS[l]}" dir="${l === "ar" ? "rtl" : "ltr"}" style="flex:1;min-width:140px">`).join("")}
      <button class="btn primary" type="submit">+ Add category</button></form></div>
    ${cats.length ? `<div class="items">${cats.map((c, n) => `
      <div class="card catrow"><div class="order"><button data-cmove="${n}" data-dir="-1" aria-label="Move up">▲</button><button data-cmove="${n}" data-dir="1" aria-label="Move down">▼</button></div>
        <div><b>${esc(t(c.name, L))}</b> <span class="muted" style="font-size:13px">${r.languages.filter((l) => l !== L && c.name[l]).map((l) => esc(c.name[l])).join(" · ")}</span><div class="muted" style="font-size:13px">${items.filter((i) => i.category_id === c.id).length} dishes</div></div>
        <div class="row"><button class="btn small" data-cedit="${c.id}">Rename</button><button class="btn small danger" data-cdel="${c.id}">Delete</button></div></div>`).join("")}</div>`
    : `<div class="card empty"><h3>No categories yet</h3><p>Add one above, for example “Pizzas” / “Pizza” / “بيتزا”.</p></div>`}`;
}
function bindCats(r, cats) {
  const f = document.getElementById("catf");
  f.addEventListener("submit", (e) => { e.preventDefault(); guard(async () => {
    const name = Object.fromEntries(r.languages.map((l) => [l, f[l].value.trim()]).filter(([, v]) => v));
    if (!Object.keys(name).length) return toast("Type the category name.", true);
    check(await sb.from("categories").insert({ restaurant_id: r.id, name, position: cats.length }));
    toast("Category added."); route();
  }); });
  app.querySelectorAll("[data-cmove]").forEach((b) => (b.onclick = () => guard(async () => {
    const k = +b.dataset.cmove, j = k + +b.dataset.dir; if (j < 0 || j >= cats.length) return;
    const list = [...cats]; [list[k], list[j]] = [list[j], list[k]];
    await Promise.all(list.map((c, n) => sb.from("categories").update({ position: n }).eq("id", c.id))); route();
  })));
  app.querySelectorAll("[data-cdel]").forEach((b) => (b.onclick = () => { const c = cats.find((x) => x.id === b.dataset.cdel);
    confirmBox(`Delete “${t(c.name, r.default_lang)}”?`, "Its dishes are kept but become uncategorised.", "Delete category", () => guard(async () => { check(await sb.from("categories").delete().eq("id", c.id)); toast("Category deleted."); route(); })); }));
  app.querySelectorAll("[data-cedit]").forEach((b) => (b.onclick = () => { const c = cats.find((x) => x.id === b.dataset.cedit);
    openModal(`<form id="cef"><div class="bar"><h2>Rename category</h2><button type="button" class="x" data-close aria-label="Close">×</button></div>
      ${r.languages.map((l) => `<label class="field"><span>${LANGS[l]}</span><input type="text" name="${l}" value="${esc(c.name[l] || "")}" dir="${l === "ar" ? "rtl" : "ltr"}"></label>`).join("")}
      <div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div></form>`);
    const ef = document.getElementById("cef");
    ef.onsubmit = (e) => { e.preventDefault(); guard(async () => {
      const name = Object.fromEntries(r.languages.map((l) => [l, ef[l].value.trim()]).filter(([, v]) => v));
      check(await sb.from("categories").update({ name }).eq("id", c.id)); toast("Saved."); route(); }); };
  }));
}

/* ---------- QR codes ---------- */
const SCAN_TXT = { fr: "Scannez pour voir le menu en 3D", en: "Scan to see the menu in 3D", ar: "امسح لرؤية القائمة بالأبعاد الثلاثة" };
async function tablesView(r) {
  const box = document.getElementById("tablesBox");
  let tables = check(await sb.from("restaurant_tables").select("*").eq("restaurant_id", r.id).order("position").order("created_at"));
  const urlFor = (label) => `${MENU_BASE}?r=${encodeURIComponent(r.slug)}${label ? `&t=${encodeURIComponent(label)}` : ""}`;
  const qr = (label) => QRCode.toDataURL(urlFor(label), { margin: 1, width: 600, errorCorrectionLevel: "M", color: { dark: "#1a100a", light: "#ffffff" } });
  const logo = r.logo_path ? modelUrl(r.logo_path) : "";
  const nextNum = () => Math.max(0, ...tables.map((t) => (/^\d+$/.test(t.label) ? +t.label : 0))) + 1;
  const scanLine = r.languages.map((l) => SCAN_TXT[l]).filter(Boolean);
  const render = async () => {
    const cards = await Promise.all([...tables.map((t) => ({ t, label: t.label })), { t: null, label: "" }].map(async ({ t, label }) => `
      <div class="tcard" style="--brand:${esc(r.brand_color)}">
        <div class="tc-head">${logo ? `<img src="${esc(logo)}" alt="" class="tc-logo">` : `<span class="tc-logo tc-ini">${esc(r.name[0] || "")}</span>`}<b>${esc(r.name)}</b></div>
        <img class="tc-qr" src="${await qr(label)}" alt="QR code ${label ? "for table " + esc(label) : "for the menu"}">
        <div class="tc-table">${label ? `Table <span>${esc(label)}</span>` : `Menu`}</div>
        <div class="tc-scan">${scanLine.map((x, i) => `<span ${r.languages[i] === "ar" ? 'dir="rtl"' : ""}>${esc(x)}</span>`).join("")}</div>
        <div class="tc-acts noprint">
          <button class="btn small" data-dl="${esc(label)}">Download</button>
          ${t ? `<button class="btn small" data-ren="${t.id}">Rename</button><button class="btn small danger" data-del="${t.id}" aria-label="Delete table ${esc(label)}">Delete</button>` : `<span class="muted" style="font-size:12px">General QR, no table (window, flyers…)</span>`}
        </div>
      </div>`));
    box.innerHTML = `
      <div class="card noprint" style="margin-bottom:16px;display:grid;gap:12px">
        <div class="row" style="align-items:flex-end">
          <form id="addOne" class="row" style="flex:1;min-width:260px;align-items:flex-end" novalidate><label class="field" style="margin:0;flex:1"><span>New table</span><input type="text" name="label" maxlength="20" placeholder="${nextNum()}  ·  or Terrasse 3, Bar, VIP…"></label><button class="btn primary">+ Add table</button></form>
          <form id="addMany" class="row" style="align-items:flex-end" novalidate><label class="field" style="margin:0;width:90px"><span>How many</span><input type="number" name="n" min="1" max="100" value="5"></label><label class="field" style="margin:0;width:140px"><span>Name prefix</span><input type="text" name="prefix" maxlength="12" placeholder="none"></label><button class="btn">Add several</button></form>
        </div>
        <div class="row"><span class="muted">${tables.length} table${tables.length === 1 ? "" : "s"} · each card has its own QR code; orders and scans show the table name.</span><span class="spacer"></span><button class="btn dark" id="printAll">Print table cards</button></div>
      </div>
      <div class="tcards">${cards.join("")}</div>`;
    box.querySelector("#addOne").onsubmit = (e) => { e.preventDefault(); const v = e.target.label.value.trim() || String(nextNum()); add([v]); };
    box.querySelector("#addMany").onsubmit = (e) => { e.preventDefault(); const n = Math.max(1, Math.min(100, +e.target.n.value || 1)), pre = e.target.prefix.value.trim();
      const start = pre ? Math.max(0, ...tables.map((t) => (t.label.startsWith(pre + " ") && /^\d+$/.test(t.label.slice(pre.length + 1)) ? +t.label.slice(pre.length + 1) : 0))) + 1 : nextNum();
      add([...Array(n)].map((_, i) => (pre ? `${pre} ${start + i}` : String(start + i)))); };
    box.querySelector("#printAll").onclick = () => print();
    box.querySelectorAll("[data-dl]").forEach((b) => (b.onclick = () => downloadCard(b.dataset.dl)));
    box.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => { const t = tables.find((x) => x.id === b.dataset.del);
      confirmBox(`Delete table ${t.label}?`, "Its printed QR code still opens the menu, but orders from it will show no table name you recognise. Reprint or remove the card.", "Delete table", () => guard(async () => {
        check(await sb.from("restaurant_tables").delete().eq("id", t.id)); tables = tables.filter((x) => x.id !== t.id); toast("Table deleted."); render(); })); }));
    box.querySelectorAll("[data-ren]").forEach((b) => (b.onclick = () => { const t = tables.find((x) => x.id === b.dataset.ren);
      openModal(`<form id="renf"><div class="bar"><h2>Rename table</h2><button type="button" class="x" data-close aria-label="Close">×</button></div>
        <label class="field"><span>Table name</span><input type="text" name="label" maxlength="20" value="${esc(t.label)}"></label>
        <p class="muted" style="font-size:14px">The QR code changes with the name, so print the new card afterwards.</p>
        <div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div></form>`);
      document.getElementById("renf").onsubmit = (e) => { e.preventDefault(); const v = e.target.label.value.trim(); if (!v) return;
        guard(async () => { const res = await sb.from("restaurant_tables").update({ label: v }).eq("id", t.id);
          if (res.error) return toast(/duplicate|unique/i.test(res.error.message) ? `There is already a table called “${v}”.` : friendly(res.error), true);
          t.label = v; closeModal(); toast("Table renamed."); render(); }); };
    }));
  };
  const add = (labels) => guard(async () => {
    const clean = [...new Set(labels.map((x) => x.trim()).filter(Boolean))];
    const dup = clean.filter((x) => tables.some((t) => t.label.toLowerCase() === x.toLowerCase()));
    if (dup.length) return toast(`Already exists: ${dup.slice(0, 3).join(", ")}${dup.length > 3 ? "…" : ""}`, true);
    if (clean.some((x) => x.length > 20)) return toast("Table names can be 20 characters at most.", true);
    const pos = Math.max(0, ...tables.map((t) => t.position));
    const rows = check(await sb.from("restaurant_tables").insert(clean.map((label, i) => ({ restaurant_id: r.id, label, position: pos + i + 1 }))).select());
    tables = [...tables, ...rows]; toast(rows.length === 1 ? `Table ${rows[0].label} added.` : `${rows.length} tables added.`); render();
  });
  /* a ready-to-print PNG card (QR + name + table), for printing elsewhere */
  const downloadCard = async (label) => guard(async () => {
    const W = 1000, H = 1400, c = document.createElement("canvas"); c.width = W; c.height = H; const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, W, H); g.fillStyle = r.brand_color; g.fillRect(0, 0, W, 170);
    const loadImg = (src) => new Promise((ok) => { const i = new Image(); i.crossOrigin = "anonymous"; i.onload = () => ok(i); i.onerror = () => ok(null); i.src = src; });
    let x = 60; const lg = logo ? await loadImg(logo) : null;
    if (lg) { const s = 110, k = Math.min(s / lg.width, s / lg.height); g.fillStyle = "#fff"; g.beginPath(); g.roundRect(55, 30, 120, 110, 22); g.fill(); g.drawImage(lg, 60 + (s - lg.width * k) / 2, 30 + (110 - lg.height * k) / 2, lg.width * k, lg.height * k); x = 200; }
    g.fillStyle = "#fff"; g.font = "700 56px Fraunces, Georgia, serif"; g.textBaseline = "middle"; g.fillText(r.name, x, 88, W - x - 50);
    const q = await loadImg(await qr(label)); g.drawImage(q, 170, 250, 660, 660);
    g.fillStyle = "#1a100a"; g.textAlign = "center"; g.font = "700 96px Fraunces, Georgia, serif"; g.fillText(label ? `Table ${label}` : "Menu", W / 2, 1010, W - 80);
    g.fillStyle = "#6e5e52"; g.font = "500 36px Outfit, system-ui, sans-serif"; scanLine.forEach((t, i) => { g.direction = r.languages[i] === "ar" ? "rtl" : "ltr"; g.fillText(t, W / 2, 1120 + i * 56, W - 80); });
    let url; try { url = c.toDataURL("image/png"); } catch { url = await qr(label); }
    const a = document.createElement("a"); a.href = url; a.download = `${r.slug}-${label ? "table-" + slugify(label) : "menu"}.png`; document.body.appendChild(a); a.click(); a.remove();
  });
  render();
}

/* ---------- stats ---------- */
function statsTab(r, items, L, vis = []) {
  const sorted = [...items].sort((a, b) => b.views - a.views), max = Math.max(1, ...items.map((i) => i.views));
  const total = items.reduce((s, i) => s + i.views, 0);
  const days = [...Array(30)].map((_, i) => { const d = new Date(Date.now() - (29 - i) * 864e5).toISOString().slice(0, 10); return [d, vis.filter((v) => v.created_at.slice(0, 10) === d).length]; });
  const dmax = Math.max(1, ...days.map((d) => d[1]));
  const byTable = Object.entries(vis.reduce((a, v) => ((a[v.table_label || "—"] = (a[v.table_label || "—"] || 0) + 1), a), {})).sort((a, b) => b[1] - a[1]).slice(0, 8);
  return `<div class="grid2" style="margin-bottom:16px"><div class="card"><h3 style="margin-bottom:4px">${vis.length.toLocaleString()} menu scans</h3><p class="muted" style="margin:0 0 14px">Last 30 days · each QR scan or menu opening</p>
      <div style="display:flex;align-items:flex-end;gap:3px;height:120px">${days.map(([d, n]) => `<div title="${d}: ${n}" style="flex:1;background:${n ? "var(--accent)" : "#efe6da"};height:${Math.max(3, (n / dmax) * 100)}%;border-radius:3px 3px 0 0"></div>`).join("")}</div>
      <div class="row muted" style="font-size:12px;margin-top:6px"><span>${days[0][0].slice(5)}</span><span class="spacer"></span><span>today</span></div></div>
    <div class="card"><h3 style="margin-bottom:12px">Scans by table</h3>${byTable.length ? byTable.map(([t, n]) => `<div style="margin-bottom:8px"><div class="row" style="font-size:14px"><span>${t === "—" ? "No table" : "Table " + esc(t)}</span><span class="spacer"></span><b>${n}</b></div><div class="progress"><i style="width:${(n / byTable[0][1]) * 100}%"></i></div></div>`).join("") : `<p class="muted">No scans yet.</p>`}</div></div>
  <div class="card"><h3 style="margin-bottom:4px">${total.toLocaleString()} dish views</h3><p class="muted" style="margin:0 0 16px">Counted each time a customer brings a dish onto their table.</p>
    ${sorted.length ? sorted.map((i) => `<div style="margin-bottom:10px"><div class="row" style="font-size:14px"><span>${esc(t(i.name, L))}</span><span class="spacer"></span><b>${i.views}</b></div>
      <div class="progress"><i style="width:${(i.views / max) * 100}%"></i></div></div>`).join("") : `<p class="muted">No dishes yet.</p>`}</div>`;
}

/* ---------- users (super admin) ---------- */
async function usersView() {
  const users = check(await sb.from("profiles").select("*, restaurants:restaurants!restaurants_owner_id_fkey(name)").order("created_at"));
  app.innerHTML = shell(`<div class="head"><div><h1>Users</h1><p>${users.length} account${users.length === 1 ? "" : "s"}. To add an owner, create their restaurant with their email: they get access as soon as they sign up.</p></div></div>
    <div class="card scroll"><table><thead><tr><th>User</th><th>Username</th><th>Role</th><th>Restaurants</th><th>Status</th><th></th></tr></thead><tbody>
    ${users.map((u) => `<tr><td><b>${esc(u.full_name || "—")}</b><br><span class="muted" style="font-size:13px">${esc(u.email)}</span></td>
      <td><input type="text" data-uname="${u.id}" data-old="${esc(u.username || "")}" value="${esc(u.username || "")}" placeholder="—" autocapitalize="none" spellcheck="false" style="min-height:36px;width:150px;font-size:14px"></td>
      <td><select data-role="${u.id}" ${u.id === S.me.id ? "disabled" : ""}><option value="owner" ${u.role === "owner" ? "selected" : ""}>Owner</option><option value="super_admin" ${u.role === "super_admin" ? "selected" : ""}>Super admin</option></select></td>
      <td>${(u.restaurants || []).map((x) => esc(x.name)).join(", ") || `<span class="muted">—</span>`}</td>
      <td>${u.disabled ? `<span class="pill red">Disabled</span>` : `<span class="pill green">Active</span>`}</td>
      <td>${u.id === S.me.id ? "" : `<button class="btn small" data-toggle="${u.id}" data-to="${!u.disabled}">${u.disabled ? "Enable" : "Disable"}</button>`}</td></tr>`).join("")}
    </tbody></table></div>`, "users");
  const upd = (id, patch, msg) => guard(async () => { check(await sb.from("profiles").update(patch).eq("id", id)); toast(msg); });
  app.querySelectorAll("[data-role]").forEach((s) => (s.onchange = () => upd(s.dataset.role, { role: s.value }, "Role updated.")));
  app.querySelectorAll("[data-toggle]").forEach((b) => (b.onclick = async () => { await upd(b.dataset.toggle, { disabled: b.dataset.to === "true" }, "Updated."); route(); }));
  app.querySelectorAll("[data-uname]").forEach((i) => (i.onchange = async () => {
    const u = i.value.trim().toLowerCase(); i.value = u;
    if (u && !USER_RE.test(u)) { i.value = i.dataset.old; return toast("Username: 3–30 characters, lowercase letters, numbers, dot, dash or underscore.", true); }
    const { error } = await sb.from("profiles").update({ username: u || null }).eq("id", i.dataset.uname);
    if (error) { i.value = i.dataset.old; return toast(/duplicate|unique/i.test(error.message) ? "That username is already taken." : friendly(error), true); }
    i.dataset.old = u; toast("Username saved.");
  }));
}

/* ---------- plans (super admin) ---------- */
async function plansView() {
  const plans = check(await sb.from("plans").select("*").order("position"));
  const subs = check(await sb.from("subscriptions").select("plan_id,status"));
  app.innerHTML = shell(`<div class="head"><div><h1>Plans</h1><p>Each plan has a one-time setup fee (implementation and 3D dishes) and a monthly subscription. A price of 0 shows as “on quote” on the homepage.</p></div><button class="btn" id="newp">+ New plan</button></div>
    <div class="cards">${plans.map((p) => `<div class="card" style="display:grid;gap:10px">
      <div class="row"><h3>${esc(p.name)}</h3>${p.includes_ordering ? `<span class="pill gold">With ordering</span>` : `<span class="pill">Menu only</span>`}${p.active ? "" : `<span class="pill">Hidden</span>`}</div>
      <div><div class="muted" style="font-size:13px">Setup fee</div><div style="font:700 26px Fraunces,serif">${esc(priceOr(p.setup_price, p.currency))}</div></div>
      <div><div class="muted" style="font-size:13px">Monthly subscription</div><div style="font:700 26px Fraunces,serif">${esc(priceOr(p.price_month, p.currency))}${+p.price_month ? `<span class="muted" style="font:400 14px Outfit"> / month</span>` : ""}</div></div>
      <p class="muted" style="margin:0;font-size:14px">${esc((p.description || {}).fr || "")}</p>
      <ul style="margin:0;padding-left:18px;font-size:14px">${((p.features || {}).fr || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
      <div class="muted" style="font-size:13px">${subs.filter((x) => x.plan_id === p.id).length} restaurant(s) on this plan</div>
      <button class="btn small" data-editp="${p.id}" style="justify-self:start">Edit plan</button></div>`).join("")}</div>`, "plans");
  document.getElementById("newp").onclick = () => planForm();
  app.querySelectorAll("[data-editp]").forEach((b) => (b.onclick = () => planForm(plans.find((p) => p.id === b.dataset.editp))));
}
function planForm(p = null) {
  const edit = !!p; p = p || { name: "", setup_price: 0, price_month: 0, currency: "MAD", includes_ordering: false, active: true, position: S.plans.length + 1, description: {}, features: {} };
  const d = p.description || {}, ft = p.features || {};
  openModal(`<form id="pf" novalidate><div class="bar"><h2>${edit ? "Edit plan" : "New plan"}</h2><button type="button" class="x" data-close aria-label="Close">×</button></div>
    <label class="field"><span>Name</span><input type="text" name="name" value="${esc(p.name)}" required></label>
    <div class="grid3"><label class="field"><span>Setup fee (one-time)</span><input type="number" name="setup" min="0" step="1" value="${+p.setup_price || ""}" placeholder="0 = on quote"></label>
      <label class="field"><span>Monthly subscription</span><input type="number" name="monthly" min="0" step="1" value="${+p.price_month || ""}" placeholder="0 = on quote"></label>
      <label class="field"><span>Currency</span><select name="currency">${["MAD", "EUR", "USD"].map((c) => `<option ${c === p.currency ? "selected" : ""}>${c}</option>`).join("")}</select></label></div>
    <label class="check"><input type="checkbox" name="ordering" ${p.includes_ordering ? "checked" : ""}> <b>Includes the order button</b> (table ordering + Orders tab)</label>
    <label class="check"><input type="checkbox" name="active" ${p.active ? "checked" : ""}> Shown on the homepage</label>
    <div class="grid2" style="margin-top:12px"><label class="field"><span>Description · Français</span><textarea name="dfr">${esc(d.fr || "")}</textarea></label><label class="field"><span>Description · English</span><textarea name="den">${esc(d.en || "")}</textarea></label>
      <label class="field"><span>Features · Français (one per line)</span><textarea name="ffr" style="min-height:130px">${esc((ft.fr || []).join("\n"))}</textarea></label><label class="field"><span>Features · English (one per line)</span><textarea name="fen" style="min-height:130px">${esc((ft.en || []).join("\n"))}</textarea></label></div>
    <label class="field" style="max-width:160px"><span>Order on the page</span><input type="number" name="position" min="0" value="${p.position || 0}"></label>
    <div class="foot">${edit ? `<button type="button" class="btn danger" id="delp">Delete</button><span class="spacer"></span>` : ""}<button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save plan</button></div></form>`);
  const f = document.getElementById("pf"), lines = (t) => t.split("\n").map((x) => x.trim()).filter(Boolean);
  document.getElementById("delp")?.addEventListener("click", () => confirmBox(`Delete “${p.name}”?`, "Restaurants on this plan keep their agreed prices but lose their plan link (and the order button, if it had one).", "Delete plan", () => guard(async () => {
    check(await sb.from("plans").delete().eq("id", p.id)); S.plans = (await sb.from("plans").select("*").order("position")).data || []; toast("Plan deleted."); route(); })));
  f.onsubmit = (e) => { e.preventDefault(); guard(async () => {
    const row = { name: f.name.value.trim() || "Plan", setup_price: +f.setup.value || 0, price_month: +f.monthly.value || 0, currency: f.currency.value, includes_ordering: f.ordering.checked, active: f.active.checked,
      position: +f.position.value || 0, description: { fr: f.dfr.value.trim(), en: f.den.value.trim() }, features: { fr: lines(f.ffr.value), en: lines(f.fen.value) } };
    check(edit ? await sb.from("plans").update(row).eq("id", p.id) : await sb.from("plans").insert(row));
    S.plans = (await sb.from("plans").select("*").order("position")).data || [];
    toast("Plan saved."); route();
  }); };
}

/* ---------- coupons (super admin) ---------- */
function couponState(c) {
  const today = new Date().toISOString().slice(0, 10);
  if (!c.active) return ["Off", ""];
  if (c.ends_on && today > c.ends_on) return ["Expired", ""];
  if (c.starts_on && today < c.starts_on) return ["Scheduled", "gold"];
  if (c.max_uses && c.used_count >= c.max_uses) return ["Used up", ""];
  return ["Active", "green"];
}
async function couponsView() {
  const list = check(await sb.from("coupons").select("*").order("created_at", { ascending: false }));
  app.innerHTML = shell(`<div class="head"><div><h1>Coupons & discounts</h1><p>Discount codes for the setup fee, the monthly subscription or both. Customers can type a code in the quote form; you apply it in a restaurant's plan settings.</p></div><button class="btn primary" id="newc">+ New coupon</button></div>
    ${list.length ? `<div class="card scroll"><table><thead><tr><th>Code</th><th>Discount</th><th>Plan</th><th>Valid</th><th class="num">Used</th><th>Status</th><th></th></tr></thead><tbody>
      ${list.map((c) => { const st = couponState(c); return `<tr><td><b style="font-family:monospace;font-size:15px">${esc(c.code)}</b>${c.description ? `<br><span class="muted" style="font-size:13px">${esc(c.description)}</span>` : ""}</td>
        <td>${esc(couponLabel(c))}</td><td>${esc(S.plans.find((p) => p.id === c.plan_id)?.name || "Any plan")}</td>
        <td style="font-size:13px">${c.starts_on || c.ends_on ? `${esc(c.starts_on || "…")} → ${esc(c.ends_on || "…")}` : "Always"}</td>
        <td class="num">${c.used_count}${c.max_uses ? ` / ${c.max_uses}` : ""}</td><td><span class="pill ${st[1]}">${st[0]}</span></td>
        <td><button class="btn small" data-editc="${c.id}">Edit</button></td></tr>`; }).join("")}</tbody></table></div>`
    : `<div class="card empty"><h3>No coupons yet</h3><p>Create a code such as LAUNCH20 for −20% on the setup fee.</p></div>`}`, "coupons");
  document.getElementById("newc").onclick = () => couponForm();
  app.querySelectorAll("[data-editc]").forEach((b) => (b.onclick = () => couponForm(list.find((c) => c.id === b.dataset.editc))));
}
function couponForm(c = null) {
  const edit = !!c; c = c || { code: "", description: "", kind: "percent", value: 10, applies_to: "setup", plan_id: null, max_uses: null, starts_on: null, ends_on: null, active: true, used_count: 0 };
  const gen = () => "AR" + Math.random().toString(36).slice(2, 8).toUpperCase();
  openModal(`<form id="cf" novalidate><div class="bar"><h2>${edit ? "Edit coupon" : "New coupon"}</h2><button type="button" class="x" data-close aria-label="Close">×</button></div>
    <div class="err" id="cferr" hidden></div>
    <div class="grid2"><label class="field"><span>Code</span><div class="row" style="flex-wrap:nowrap"><input type="text" name="code" value="${esc(c.code)}" placeholder="LAUNCH20" style="text-transform:uppercase;font-family:monospace">${edit ? "" : `<button type="button" class="btn small" id="genc">Generate</button>`}</div><small>Letters, numbers, - and _ (3–32).</small></label>
      <label class="field"><span>Description (internal)</span><input type="text" name="description" value="${esc(c.description || "")}" placeholder="Launch offer Casablanca"></label>
      <label class="field"><span>Type</span><select name="kind"><option value="percent" ${c.kind === "percent" ? "selected" : ""}>Percentage (%)</option><option value="fixed" ${c.kind === "fixed" ? "selected" : ""}>Fixed amount (MAD)</option></select></label>
      <label class="field"><span>Value</span><input type="number" name="value" min="1" step="1" value="${+c.value}"></label>
      <label class="field"><span>Applies to</span><select name="applies_to"><option value="setup" ${c.applies_to === "setup" ? "selected" : ""}>Setup fee</option><option value="monthly" ${c.applies_to === "monthly" ? "selected" : ""}>Monthly subscription</option><option value="both" ${c.applies_to === "both" ? "selected" : ""}>Both</option></select></label>
      <label class="field"><span>Plan</span><select name="plan_id"><option value="">Any plan</option>${S.plans.map((p) => `<option value="${p.id}" ${p.id === c.plan_id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
      <label class="field"><span>Starts (optional)</span><input type="text" name="starts_on" value="${esc(c.starts_on || "")}" placeholder="YYYY-MM-DD"></label>
      <label class="field"><span>Ends (optional)</span><input type="text" name="ends_on" value="${esc(c.ends_on || "")}" placeholder="YYYY-MM-DD"></label>
      <label class="field"><span>Max uses (optional)</span><input type="number" name="max_uses" min="1" value="${c.max_uses ?? ""}" placeholder="Unlimited"><small>Used ${c.used_count} time(s) so far.</small></label></div>
    <label class="check"><input type="checkbox" name="active" ${c.active ? "checked" : ""}> Active</label>
    <div class="foot">${edit ? `<button type="button" class="btn danger" id="delc">Delete</button><span class="spacer"></span>` : ""}<button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save coupon</button></div></form>`);
  const f = document.getElementById("cf"), err = document.getElementById("cferr"), date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v.trim()) ? v.trim() : null);
  document.getElementById("genc")?.addEventListener("click", () => (f.code.value = gen()));
  f.code.addEventListener("input", () => (f.code.value = f.code.value.toUpperCase().replace(/[^A-Z0-9_-]/g, "")));
  document.getElementById("delc")?.addEventListener("click", () => confirmBox(`Delete ${c.code}?`, "Restaurants that already used it keep their agreed prices.", "Delete coupon", () => guard(async () => { check(await sb.from("coupons").delete().eq("id", c.id)); toast("Coupon deleted."); route(); })));
  f.onsubmit = async (e) => { e.preventDefault(); err.hidden = true;
    const row = { code: f.code.value.trim().toUpperCase(), description: f.description.value.trim() || null, kind: f.kind.value, value: +f.value.value, applies_to: f.applies_to.value,
      plan_id: f.plan_id.value || null, starts_on: date(f.starts_on.value), ends_on: date(f.ends_on.value), max_uses: f.max_uses.value ? +f.max_uses.value : null, active: f.active.checked };
    if (!/^[A-Z0-9_-]{3,32}$/.test(row.code)) { err.textContent = "The code needs 3–32 letters, numbers, - or _."; err.hidden = false; return; }
    if (!(row.value > 0) || (row.kind === "percent" && row.value > 100)) { err.textContent = "Enter a value above 0 (and at most 100 for a percentage)."; err.hidden = false; return; }
    const res = edit ? await sb.from("coupons").update(row).eq("id", c.id) : await sb.from("coupons").insert(row);
    if (res.error) { err.textContent = /duplicate/i.test(res.error.message) ? "That code already exists." : friendly(res.error); err.hidden = false; return; }
    toast("Coupon saved."); closeModal(); route();
  };
}

/* ---------- account ---------- */
async function accountView() {
  const mine = isSuper() ? [] : check(await (S.preview ? sb.from("restaurants").select("name, sub:subscriptions(*)").eq("id", S.preview.rid) : sb.from("restaurants").select("name, sub:subscriptions(*)").eq("owner_id", S.me.id)));
  app.innerHTML = shell(`<div class="head"><div><h1>Account</h1></div></div>
    <div class="grid2"><form class="card" id="af"><h3 style="margin-bottom:14px">Profile</h3>
      <label class="field"><span>Name</span><input type="text" name="full_name" value="${esc(S.me.full_name || "")}"></label>
      <label class="field"><span>Username</span><input type="text" name="username" value="${esc(S.me.username || "")}" autocapitalize="none" spellcheck="false" placeholder="e.g. bistro.atlas"><small>Sign in with your username or your email.</small></label>
      <label class="field"><span>Email</span><input type="email" value="${esc(S.me.email || "")}" disabled></label>
      <button class="btn primary">Save</button></form>
    <div class="card"><h3 style="margin-bottom:14px">${isSuper() ? "Role" : "Plan"}</h3>
      ${isSuper() ? `<div style="font:700 24px Fraunces,serif">Super admin</div><p class="muted">No limits. You manage all restaurants, plans, coupons and users.</p>`
        : mine.length ? mine.map((r) => { const s1 = one(r.sub), pl = S.plans.find((p) => p.id === s1?.plan_id); return `<div style="margin-bottom:12px"><b>${esc(r.name)}</b><div style="font:700 20px Fraunces,serif">${esc(pl?.name || "Plan being set up")}</div>
          ${s1 ? `<p class="muted" style="margin:2px 0">Setup: ${esc(priceOr(s1.setup_price, s1.currency, "—"))} · Monthly: ${esc(priceOr(s1.monthly_price, s1.currency, "—"))} · ${esc(s1.status)}</p>` : ""}</div>`; }).join("")
        : `<p class="muted">No restaurant yet.</p>`}
      <form id="pwf" style="margin-top:18px"><label class="field"><span>New password</span><input type="password" name="pw" minlength="8" autocomplete="new-password"></label><button class="btn">Change password</button></form></div></div>`, "account");
  document.getElementById("af").onsubmit = (e) => { e.preventDefault(); guard(async () => {
    const f = e.target, u = f.username.value.trim().toLowerCase(), err = await usernameError(u, S.me.username); if (err) return toast(err, true);
    check(await sb.from("profiles").update({ full_name: f.full_name.value.trim(), username: u || null }).eq("id", S.me.id));
    S.me.full_name = f.full_name.value.trim(); S.me.username = u || null; f.username.value = u; toast("Saved."); }); };
  document.getElementById("pwf").onsubmit = (e) => { e.preventDefault(); const pw = e.target.pw.value; if (pw.length < 8) return toast("Use at least 8 characters.", true);
    guard(async () => { check(await sb.auth.updateUser({ password: pw })); e.target.reset(); toast("Password changed."); }); };
}

/* ---------- modal ---------- */
function openModal(html) {
  modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">${html}</div>`; modal.hidden = false;
  modal.querySelector("input,select,textarea")?.focus();
}
function closeModal() { modal.hidden = true; modal.innerHTML = ""; }
modal.addEventListener("click", (e) => { if (e.target === modal || e.target.closest("[data-close]")) closeModal(); });
addEventListener("keydown", (e) => { if (e.key === "Escape" && !modal.hidden) closeModal(); });
function confirmBox(title, text, label, onYes) {
  openModal(`<div class="bar"><h2>${esc(title)}</h2></div><p class="muted">${esc(text)}</p>
    <div class="foot"><button class="btn" data-close>Cancel</button><button class="btn primary" style="background:var(--danger);border-color:var(--danger)" id="yes">${esc(label)}</button></div>`);
  document.getElementById("yes").onclick = async () => { closeModal(); await onYes(); };
}


/* ---------- orders ---------- */
const OST = { new: ["New", "red"], preparing: ["Preparing", "gold"], ready: ["Ready", "green"], served: ["Served", ""], cancelled: ["Cancelled", ""] };
const NEXT = { new: ["preparing", "Start preparing"], preparing: ["ready", "Mark ready"], ready: ["served", "Mark served"] };
const POS = [["clover", "Clover"], ["square", "Square"], ["lightspeed", "Lightspeed"], ["sumup", "SumUp"], ["toast", "Toast"], ["other", "Other"]];
function ago(d) { const s = Math.max(0, (Date.now() - new Date(d)) / 1000); return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(d).toLocaleString(); }
let audioCtx;
function ding() {
  try { audioCtx = audioCtx || new AudioContext(); const t = audioCtx.currentTime;
    [880, 1320].forEach((f, i) => { const o = audioCtx.createOscillator(), g = audioCtx.createGain(); o.frequency.value = f; o.connect(g); g.connect(audioCtx.destination);
      g.gain.setValueAtTime(0.0001, t + i * 0.18); g.gain.exponentialRampToValueAtTime(0.3, t + i * 0.18 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.18 + 0.35); o.start(t + i * 0.18); o.stop(t + i * 0.18 + 0.4); });
  } catch {}
}
async function ordersView(r, staff = false) {
  const box = document.getElementById("ordersBox");
  let filter = "active", orders = check(await sb.from("orders").select("*").eq("restaurant_id", r.id).order("created_at", { ascending: false }).limit(200));
  let reqs = check(await sb.from("service_requests").select("*").eq("restaurant_id", r.id).eq("status", "open").order("created_at"));
  const render = () => {
    const list = orders.filter((o) => (filter === "active" ? ["new", "preparing", "ready"].includes(o.status) : true));
    const today = orders.filter((o) => new Date(o.created_at).toDateString() === new Date().toDateString() && o.status !== "cancelled");
    box.innerHTML = `
      ${reqs.length ? `<div class="card" style="margin-bottom:16px;border-color:#e9a0a0;box-shadow:0 0 0 3px #f8e1de"><h3 style="margin-bottom:10px">Tables asking for you</h3><div class="row">${reqs.map((q) => `
        <div class="card" style="padding:10px 14px;display:flex;gap:12px;align-items:center"><div><b>${q.table_label ? "Table " + esc(q.table_label) : "No table"}</b><div class="muted" style="font-size:13px">${q.kind === "bill" ? "Asks for the bill" : "Calls a waiter"} · ${esc(ago(q.created_at))}</div></div><button class="btn small primary" data-req="${q.id}">Done</button></div>`).join("")}</div></div>` : ""}
      <div class="grid2" style="margin-bottom:16px">
        ${staff ? `<div class="card"><h3 style="margin-bottom:8px">Alerts</h3><div class="row"><button class="btn small" id="notif">${"Notification" in window && Notification.permission === "granted" ? "Alerts on ✓" : "Turn on alerts"}</button><button class="btn small" id="testding">Test sound</button></div><small class="muted">Keep this page open: new orders and waiter calls ring and pop up.</small></div>` : `
        <div class="card"><div class="row"><h3>How orders reach you</h3></div>
          <label class="check"><input type="radio" name="mode" value="dashboard" ${r.order_mode !== "pos" ? "checked" : ""}> Notifications in this dashboard</label>
          <label class="check"><input type="radio" name="mode" value="pos" ${r.order_mode === "pos" ? "checked" : ""}> Send orders to my POS (cash register)</label>
          <div id="posbox" ${r.order_mode === "pos" ? "" : "hidden"} style="margin-top:10px">
            <div class="grid2"><label class="field"><span>My POS</span><select name="pos">${POS.map(([k, v]) => `<option value="${k}" ${r.pos_provider === k ? "selected" : ""}>${v}</option>`).join("")}</select></label>
            <label class="field"><span>Details (model, contact…)</span><input type="text" name="posnote" value="${esc(r.pos_note || "")}"></label></div>
            <p class="muted" style="font-size:13px;margin:0 0 10px">${r.pos_requested_at ? `Request sent ${esc(ago(r.pos_requested_at))}. We'll contact you to connect it. Until then, orders keep arriving here.` : "We check whether your POS can be connected and get back to you. Until then, orders keep arriving here."}</p>
            <button class="btn small" id="posreq">${r.pos_requested_at ? "Update request" : "Request POS connection"}</button>
          </div>
          <div class="row" style="margin-top:12px"><button class="btn small" id="notif">${"Notification" in window && Notification.permission === "granted" ? "Alerts on ✓" : "Turn on alerts"}</button><button class="btn small" id="testding">Test sound</button></div>
          <small class="muted">Keep this page open on a tablet or the counter computer: new orders ring and pop up.</small>
        </div>`}
        <div class="card"><h3 style="margin-bottom:8px">Today</h3>
          <div style="font:700 34px Fraunces,serif">${today.length} order${today.length === 1 ? "" : "s"}</div>
          <p class="muted">${esc(money(today.reduce((a, o) => a + +o.total, 0), r.currency))} · ${orders.filter((o) => o.status === "new").length} waiting</p></div>
      </div>
      <div class="row" style="margin-bottom:12px"><div class="ltabs" style="margin:0"><button data-f="active" class="${filter === "active" ? "on" : ""}">Active</button><button data-f="all" class="${filter === "all" ? "on" : ""}">All</button></div><span class="spacer"></span><span class="muted" style="font-size:13px" id="live">● live</span></div>
      ${list.length ? `<div class="cards">${list.map((o) => `
        <div class="card" style="display:grid;gap:10px;${o.status === "new" ? "border-color:#e9a0a0;box-shadow:0 0 0 3px #f8e1de" : ""}">
          <div class="row"><h3>#${o.number}</h3>${o.table_label ? `<span class="pill">Table ${esc(o.table_label)}</span>` : ""}<span class="spacer"></span><span class="pill ${OST[o.status][1]}">${OST[o.status][0]}</span></div>
          <div class="muted" style="font-size:13px">${esc(ago(o.created_at))}</div>
          <div>${(o.items || []).map((l) => `<div class="row" style="gap:8px"><b>${l.qty}×</b><span style="flex:1">${esc(l.name)}${l.options?.length ? `<br><small>${esc(l.options.join(", "))}</small>` : ""}${l.note ? `<br><small class="muted">${esc(l.note)}</small>` : ""}</span><span class="muted">${esc(money(l.price * l.qty, o.currency))}</span></div>`).join("")}</div>
          ${o.note ? `<div style="background:#fff8ef;padding:8px 10px;border-radius:10px;font-size:14px">“${esc(o.note)}”</div>` : ""}
          <div class="row"><b>${esc(money(o.total, o.currency))}</b><span class="spacer"></span>
            ${NEXT[o.status] ? `<button class="btn small primary" data-st="${o.id}" data-to="${NEXT[o.status][0]}">${NEXT[o.status][1]}</button>` : ""}
            ${["new", "preparing"].includes(o.status) ? `<button class="btn small danger" data-st="${o.id}" data-to="cancelled">Cancel</button>` : ""}</div>
        </div>`).join("")}</div>`
      : `<div class="card empty"><h3>${filter === "active" ? "No open orders" : "No orders yet"}</h3><p>New orders from the AR menu appear here instantly.</p></div>`}`;
    box.querySelectorAll("[data-f]").forEach((b) => (b.onclick = () => { filter = b.dataset.f; render(); }));
    box.querySelectorAll("[data-req]").forEach((b) => (b.onclick = () => guard(async () => { check(await sb.from("service_requests").update({ status: "done", done_at: new Date().toISOString() }).eq("id", b.dataset.req)); reqs = reqs.filter((q) => q.id !== b.dataset.req); render(); })));
    box.querySelectorAll("[data-st]").forEach((b) => (b.onclick = () => guard(async () => {
      if (b.dataset.to === "cancelled" && !confirm("Cancel this order?")) return;
      const row = check(await sb.from("orders").update({ status: b.dataset.to }).eq("id", b.dataset.st).select().single());
      orders = orders.map((o) => (o.id === row.id ? row : o)); render();
    })));
    box.querySelectorAll("input[name=mode]").forEach((i) => (i.onchange = () => guard(async () => {
      r.order_mode = i.value; check(await sb.from("restaurants").update({ order_mode: i.value }).eq("id", r.id));
      box.querySelector("#posbox").hidden = i.value !== "pos"; toast(i.value === "pos" ? "Choose your POS and send the request." : "Orders arrive in this dashboard.");
    })));
    if (box.querySelector("#posreq")) box.querySelector("#posreq").onclick = () => guard(async () => {
      const patch = { order_mode: "pos", pos_provider: box.querySelector("select[name=pos]").value, pos_note: box.querySelector("input[name=posnote]").value.trim() || null, pos_requested_at: new Date().toISOString() };
      check(await sb.from("restaurants").update(patch).eq("id", r.id)); Object.assign(r, patch); toast("Request sent. We'll get back to you."); render();
    });
    box.querySelector("#notif").onclick = async () => { ding(); if ("Notification" in window) { await Notification.requestPermission(); render(); } };
    box.querySelector("#testding").onclick = ding;
  };
  render();
  const announce = (o) => {
    ding(); toast(`New order #${o.number}${o.table_label ? " · table " + o.table_label : ""}`);
    if ("Notification" in window && Notification.permission === "granted" && document.hidden) new Notification(`New order #${o.number}`, { body: `${o.table_label ? "Table " + o.table_label + " · " : ""}${money(o.total, o.currency)}` });
  };
  /* backup to the live connection: re-check every 10 s */
  const tick = setInterval(async () => {
    if (!document.body.contains(box)) return clearInterval(tick);
    const { data } = await sb.from("orders").select("*").eq("restaurant_id", r.id).order("created_at", { ascending: false }).limit(200);
    if (!data) return;
    const known = new Set(orders.map((o) => o.id)), fresh = data.filter((o) => !known.has(o.id));
    const changed = fresh.length || data.some((o) => { const k = orders.find((x) => x.id === o.id); return k && k.status !== o.status; });
    orders = data; fresh.forEach(announce);
    const rq = (await sb.from("service_requests").select("*").eq("restaurant_id", r.id).eq("status", "open").order("created_at")).data || [];
    const newReq = rq.filter((q) => !reqs.some((x) => x.id === q.id));
    newReq.forEach((q) => { ding(); toast(`${q.table_label ? "Table " + q.table_label : "A table"} ${q.kind === "bill" ? "asks for the bill" : "calls a waiter"}`);
      if ("Notification" in window && Notification.permission === "granted" && document.hidden) new Notification(q.kind === "bill" ? "Bill requested" : "Waiter called", { body: q.table_label ? "Table " + q.table_label : "" }); });
    const reqChanged = newReq.length || rq.length !== reqs.length; reqs = rq;
    if ((changed || reqChanged) && !box.querySelector("select:focus,input:focus")) render();
  }, 8000);
  try { const { data } = await sb.auth.getSession(); if (data.session) sb.realtime.setAuth(data.session.access_token); } catch {}
  S.chan = sb.channel("orders-" + r.id)
    .on("postgres_changes", { event: "*", schema: "public", table: "orders", filter: `restaurant_id=eq.${r.id}` }, (p) => {
      if (p.eventType === "INSERT") { if (orders.some((o) => o.id === p.new.id)) return; orders = [p.new, ...orders]; announce(p.new); } else if (p.eventType === "UPDATE") orders = orders.map((o) => (o.id === p.new.id ? p.new : o));
      else if (p.eventType === "DELETE") orders = orders.filter((o) => o.id !== p.old.id);
      if (!box.querySelector("select:focus,input:focus")) render();
    })
    .subscribe((st) => { const el = document.getElementById("live"); if (el) { el.textContent = st === "SUBSCRIBED" ? "● live" : "○ reconnecting…"; el.style.color = st === "SUBSCRIBED" ? "#1d6b47" : ""; } });
}


/* ---------- sold out (staff) ---------- */
function stockTab(r, cats, items, L) {
  if (!items.length) return `<div class="card empty"><h3>No dishes yet</h3></div>`;
  const groups = [...cats.map((c) => [t(c.name, L), items.filter((i) => i.category_id === c.id)]), ["Other", items.filter((i) => !cats.some((c) => c.id === i.category_id))]].filter(([, l]) => l.length);
  return `<p class="muted" style="margin-top:0">Tap a dish when it runs out. Guests see it as sold out and can't order it until you tap it again.</p>
    ${groups.map(([name, l]) => `<h3 style="margin:18px 0 8px">${esc(name)}</h3><div class="cards">${l.map((i) => `
      <button class="card stock ${i.sold_out ? "out" : ""}" data-so="${i.id}" data-v="${i.sold_out ? "" : "1"}"><b>${esc(t(i.name, L))}</b><span class="pill ${i.sold_out ? "red" : "green"}">${i.sold_out ? "Sold out" : "Available"}</span></button>`).join("")}</div>`).join("")}`;
}
function bindStock(root = app, after = route) {
  root.querySelectorAll("[data-so]").forEach((b) => (b.onclick = () => guard(async () => {
    b.disabled = true; check(await sb.rpc("set_sold_out", { p_item: b.dataset.so, p_value: !!b.dataset.v }));
    toast(b.dataset.v ? "Marked sold out." : "Back in stock."); after();
  })));
}

/* ---------- reviews ---------- */
const stars = (n) => `<span class="starsv" aria-label="${n} out of 5">${"★".repeat(n)}<i>${"★".repeat(5 - n)}</i></span>`;
async function reviewsView(r) {
  const box = document.getElementById("revBox");
  const list = check(await sb.from("reviews").select("*").eq("restaurant_id", r.id).order("created_at", { ascending: false }).limit(500));
  const avg = list.length ? list.reduce((a, x) => a + x.rating, 0) / list.length : 0;
  const dist = [5, 4, 3, 2, 1].map((n) => [n, list.filter((x) => x.rating === n).length]);
  const max = Math.max(1, ...dist.map(([, c]) => c));
  box.innerHTML = `
    ${r.google_review_url ? "" : `<div class="card" style="margin-bottom:16px;background:#fff8ef"><b>Add your Google review link</b><p class="muted" style="margin:4px 0 10px">Guests who give 4 or 5 stars are then invited to post their review on Google, which helps you rank higher on Maps.</p><button class="btn small" id="revset">Add the link</button></div>`}
    <div class="grid2" style="margin-bottom:16px">
      <div class="card"><h3 style="margin-bottom:6px">Average rating</h3><div style="font:700 40px Fraunces,serif">${list.length ? avg.toFixed(1) : "–"}</div>${list.length ? stars(Math.round(avg)) : ""}<p class="muted">${list.length} review${list.length === 1 ? "" : "s"} from the AR menu</p></div>
      <div class="card"><h3 style="margin-bottom:10px">Breakdown</h3>${dist.map(([n, c]) => `<div class="row" style="gap:10px;flex-wrap:nowrap;margin-bottom:6px"><span style="width:28px">${n}★</span><div class="rbar"><i style="width:${(c / max) * 100}%"></i></div><span class="muted" style="width:28px;text-align:right">${c}</span></div>`).join("")}</div>
    </div>
    ${list.length ? `<div class="cards">${list.map((x) => `<div class="card" style="display:grid;gap:6px">
      <div class="row">${stars(x.rating)}<span class="spacer"></span>${x.table_label ? `<span class="pill">Table ${esc(x.table_label)}</span>` : ""}</div>
      ${x.comment ? `<div>“${esc(x.comment)}”</div>` : `<div class="muted">No comment</div>`}
      <div class="row"><small class="muted">${esc(ago(x.created_at))}${x.lang ? " · " + esc(x.lang.toUpperCase()) : ""}</small><span class="spacer"></span><button class="btn small" data-revdel="${x.id}">Delete</button></div></div>`).join("")}</div>`
    : `<div class="card empty"><h3>No reviews yet</h3><p>After their order is ready, guests are asked to rate their meal right in the menu.</p></div>`}`;
  document.getElementById("revset")?.addEventListener("click", () => restaurantForm(r));
  box.querySelectorAll("[data-revdel]").forEach((b) => (b.onclick = () => confirmBox("Delete this review?", "It's removed from your list and your average.", "Delete", () => guard(async () => { check(await sb.from("reviews").delete().eq("id", b.dataset.revdel)); toast("Review deleted."); route(); }))));
}

/* ---------- team (staff accounts) ---------- */
async function teamView(r) {
  const box = document.getElementById("teamBox");
  const list = check(await sb.from("restaurant_staff").select("*").eq("restaurant_id", r.id).order("created_at"));
  const signup = new URL("./", location.href).href;
  box.innerHTML = `<div class="grid2" style="align-items:start">
    <form class="card" id="stf" novalidate><h3>Add a team member</h3>
      <p class="muted" style="margin:4px 0 12px">Waiters and kitchen staff see only the orders, the kitchen screen and the sold-out list. They can't change your menu, prices or settings.</p>
      <label class="field"><span>Name</span><input type="text" name="name" placeholder="e.g. Youssef, kitchen"></label>
      <label class="field"><span>Email</span><input type="email" name="email" required placeholder="youssef@gmail.com" autocapitalize="none" spellcheck="false"></label>
      <button class="btn primary">Add to team</button></form>
    <div class="card"><h3 style="margin-bottom:10px">Team (${list.length})</h3>
      ${list.length ? list.map((s) => `<div class="row" style="padding:10px 0;border-top:1px solid var(--line)"><div style="flex:1;min-width:160px"><b>${esc(s.name || s.email)}</b><div class="muted" style="font-size:13px">${esc(s.email)}</div></div>
        <span class="pill ${s.user_id ? "green" : "gold"}">${s.user_id ? "Active" : "Invited"}</span><button class="btn small danger" data-sdel="${s.id}">Remove</button></div>`).join("")
      : `<p class="muted">No one yet.</p>`}
      <div style="background:#f6f3ee;border-radius:12px;padding:12px;margin-top:12px;font-size:14px"><b>How they join</b><br>Send them this link: <a href="${esc(signup)}" target="_blank" rel="noopener">${esc(signup.replace(/^https?:\/\//, ""))}</a>. They choose <b>Create your account</b> with the email you added here, confirm it, and your restaurant appears for them.</div>
    </div></div>`;
  const f = document.getElementById("stf");
  f.onsubmit = (e) => { e.preventDefault(); guard(async () => {
    const email = f.email.value.trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) return toast("Enter a valid email.", true);
    check(await sb.from("restaurant_staff").insert({ restaurant_id: r.id, email, name: f.name.value.trim() || null }));
    toast("Added. Send them the sign-up link."); route();
  }); };
  box.querySelectorAll("[data-sdel]").forEach((b) => (b.onclick = () => confirmBox("Remove this person?", "They lose access to this restaurant right away.", "Remove", () => guard(async () => { check(await sb.from("restaurant_staff").delete().eq("id", b.dataset.sdel)); toast("Removed."); route(); }))));
}

/* ---------- kitchen screen ---------- */
async function kitchenView(id) {
  const r = check(await sb.from("restaurants").select("*").eq("id", id).maybeSingle());
  if (!r || !r.ordering_enabled) { location.hash = r ? `#/r/${id}` : "#/"; return; }
  const items = check(await sb.from("items").select("id,name,category_id,sold_out,position").eq("restaurant_id", id).order("position"));
  const L = r.default_lang;
  const since = new Date(Date.now() - 18 * 3600e3).toISOString();
  const load = async () => ({
    orders: (await sb.from("orders").select("*").eq("restaurant_id", id).in("status", ["new", "preparing", "ready"]).gte("created_at", since).order("created_at")).data,
    reqs: (await sb.from("service_requests").select("*").eq("restaurant_id", id).eq("status", "open").order("created_at")).data,
  });
  let { orders, reqs } = await load(); orders ||= []; reqs ||= [];
  let showStock = false;
  document.body.classList.add("kitchen-mode");
  const cols = [["new", "New"], ["preparing", "Preparing"], ["ready", "Ready"]];
  const age = (d) => Math.floor((Date.now() - new Date(d)) / 60000);
  const render = () => {
    if (!location.hash.startsWith("#/kitchen/")) return;
    app.innerHTML = `<div class="kds">
      <header><a href="#/r/${id}/orders" class="kbtn">← Back</a><h1>${esc(r.name)} · Kitchen</h1><span class="spacer"></span>
        <button class="kbtn" id="kstock">${showStock ? "Close" : "Sold out"}</button><button class="kbtn" id="ksnd">Test sound</button><button class="kbtn" id="kfs">Full screen</button><span class="kclock" id="kclock"></span></header>
      ${reqs.length ? `<div class="kreqs">${reqs.map((q) => `<button data-kreq="${q.id}">${q.kind === "bill" ? "🧾 Bill" : "🙋 Waiter"} · ${q.table_label ? "Table " + esc(q.table_label) : "No table"} <small>${age(q.created_at)} min · tap when done</small></button>`).join("")}</div>` : ""}
      ${showStock ? `<div class="kstock">${items.map((i) => `<button data-so="${i.id}" data-v="${i.sold_out ? "" : "1"}" class="${i.sold_out ? "out" : ""}">${esc(t(i.name, L))}<small>${i.sold_out ? "Sold out · tap to restore" : "Available"}</small></button>`).join("")}</div>` : `
      <div class="kcols">${cols.map(([k, label]) => { const l = orders.filter((o) => o.status === k); return `<section class="kcol k-${k}"><h2>${label} <span>${l.length}</span></h2>
        ${l.map((o) => `<article class="ktick ${age(o.created_at) >= 15 && k !== "ready" ? "late" : ""}" data-adv="${o.id}" data-to="${NEXT[k][0]}">
          <div class="kh"><b>#${o.number}</b>${o.table_label ? `<span>Table ${esc(o.table_label)}</span>` : ""}<small>${age(o.created_at)} min</small></div>
          <ul>${(o.items || []).map((ln) => `<li><b>${ln.qty}×</b> ${esc(ln.name)}${ln.options?.length ? `<em>${esc(ln.options.join(", "))}</em>` : ""}${ln.note ? `<em class="kn">${esc(ln.note)}</em>` : ""}</li>`).join("")}</ul>
          ${o.note ? `<div class="kn">“${esc(o.note)}”</div>` : ""}
          <div class="kgo">${esc(NEXT[k][1])} →</div></article>`).join("") || `<p class="kempty">Nothing here</p>`}</section>`; }).join("")}</div>`}
    </div>`;
    const tick = () => { const c = document.getElementById("kclock"); if (c) c.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); }; tick();
    document.getElementById("kfs").onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch?.(() => {});
    document.getElementById("ksnd").onclick = ding;
    document.getElementById("kstock").onclick = () => { showStock = !showStock; render(); };
    app.querySelectorAll("[data-adv]").forEach((el) => (el.onclick = () => guard(async () => {
      el.style.opacity = ".4"; const row = check(await sb.from("orders").update({ status: el.dataset.to }).eq("id", el.dataset.adv).select().single());
      orders = orders.map((o) => (o.id === row.id ? row : o)).filter((o) => ["new", "preparing", "ready"].includes(o.status)); render();
    })));
    app.querySelectorAll("[data-kreq]").forEach((b) => (b.onclick = () => guard(async () => { check(await sb.from("service_requests").update({ status: "done", done_at: new Date().toISOString() }).eq("id", b.dataset.kreq)); reqs = reqs.filter((q) => q.id !== b.dataset.kreq); render(); })));
    bindStock(app, async () => { const fresh = (await sb.from("items").select("id,name,category_id,sold_out,position").eq("restaurant_id", id).order("position")).data; if (fresh) items.splice(0, items.length, ...fresh); render(); });
  };
  render();
  try { S.wake = await navigator.wakeLock?.request("screen"); } catch {}
  const poll = setInterval(async () => {
    if (!location.hash.startsWith(`#/kitchen/${id}`)) return clearInterval(poll);
    const d = await load(); if (!d.orders) return;
    const fresh = d.orders.filter((o) => !orders.some((x) => x.id === o.id));
    const newReq = (d.reqs || []).filter((q) => !reqs.some((x) => x.id === q.id));
    if (fresh.length || newReq.length) { ding(); fresh.forEach((o) => toast(`New order #${o.number}${o.table_label ? " · table " + o.table_label : ""}`)); }
    orders = d.orders; reqs = d.reqs || []; render();
  }, 5000);
  document.addEventListener("visibilitychange", async function rewake() {
    if (!location.hash.startsWith("#/kitchen/")) return document.removeEventListener("visibilitychange", rewake);
    if (document.visibilityState === "visible") try { S.wake = await navigator.wakeLock?.request("screen"); } catch {}
  });
}

/* ---------- WhatsApp settings (super admin) ---------- */
async function whatsappView() {
  const st = check(await sb.rpc("wa_status"));
  const logs = (await sb.rpc("wa_log")).data || [];
  const restos = check(await sb.from("restaurants").select("id,name,whatsapp_alerts,whatsapp_numbers").order("name"));
  app.innerHTML = shell(`<div class="head"><div><h1>WhatsApp alerts</h1><p>Restaurants get new orders, waiter calls and bill requests on WhatsApp, sent from your WhatsApp Business number.</p></div></div>
    <div class="grid2" style="align-items:start">
      <form class="card" id="waf" novalidate><h3 style="margin-bottom:10px">Meta connection</h3>
        <label class="check"><input type="checkbox" name="enabled" ${st.enabled ? "checked" : ""}> Alerts switched on</label>
        <label class="field"><span>Phone number ID</span><input type="text" name="phone_id" value="${esc(st.phone_id || "")}" placeholder="e.g. 123456789012345" inputmode="numeric"><small>Meta for Developers → your app → WhatsApp → API Setup.</small></label>
        <label class="field"><span>Permanent access token</span><input type="password" name="token" autocomplete="off" placeholder="${st.has_token ? "Saved ✓ — paste a new one to replace it" : "Paste the token"}"><small>Stored encrypted in the database (Supabase Vault). It is never shown again or sent to the website.</small></label>
        <div class="grid3"><label class="field"><span>Order template</span><input type="text" name="tpl_order" value="${esc(st.tpl_order || "")}"></label>
          <label class="field"><span>Request template</span><input type="text" name="tpl_service" value="${esc(st.tpl_service || "")}"></label>
          <label class="field"><span>Template language</span><input type="text" name="tpl_lang" value="${esc(st.tpl_lang || "fr")}"></label></div>
        <button class="btn primary">Save</button></form>
      <div class="card"><h3 style="margin-bottom:8px">Send a test</h3>
        <div class="row" style="flex-wrap:nowrap"><input type="text" id="watest" inputmode="tel" placeholder="+212 6…" style="flex:1"><button class="btn" id="wasend">Send test</button></div>
        <small class="muted">Sends the order template with sample values. Check below for Meta's answer.</small>
        <h3 style="margin:16px 0 8px">Meta's latest answers</h3>
        ${logs.length ? logs.map((l) => `<div style="border-top:1px solid var(--line);padding:8px 0;font-size:13px"><span class="pill ${l.status_code >= 200 && l.status_code < 300 ? "green" : "red"}">${l.status_code ?? "no answer"}</span> <span class="muted">${esc(ago(l.created))}</span><div style="word-break:break-all;margin-top:4px">${esc(l.content || "")}</div></div>`).join("") : `<p class="muted">Nothing sent yet.</p>`}
        <button class="btn small" id="warefresh" style="margin-top:8px">Refresh</button></div>
    </div>
    <div class="card" style="margin-top:16px"><h3 style="margin-bottom:8px">Templates to create in Meta</h3>
      <p class="muted" style="margin-top:0">WhatsApp Manager → Message templates → Create. Category <b>Utility</b>, language French. Use exactly these names and the same numbered variables. Meta refuses a template that starts or ends with a variable, so keep a sentence at the end:</p>
      <div class="grid2"><div><b>new_order</b><pre class="tpl">🛎️ Nouvelle commande #{{1}} – {{2}}
Table : {{3}}
{{4}}
Total : {{5}}
Ouvrez votre tableau de bord AR Menu pour la traiter.</pre></div>
      <div><b>table_request</b><pre class="tpl">🙋 {{1}} : la table {{2}} {{3}}. Merci de vous en occuper.</pre></div></div>
      <small class="muted">Templates are usually approved within minutes to a few hours.</small></div>
    <div class="card" style="margin-top:16px"><h3 style="margin-bottom:8px">Restaurants</h3>
      ${restos.map((x) => `<div class="row" style="padding:8px 0;border-top:1px solid var(--line)"><a href="#/r/${x.id}" style="flex:1;font-weight:600">${esc(x.name)}</a><span class="muted" style="font-size:13px">${esc((x.whatsapp_numbers || []).join(", ") || "no number")}</span><span class="pill ${x.whatsapp_alerts && x.whatsapp_numbers?.length ? "green" : ""}">${x.whatsapp_alerts && x.whatsapp_numbers?.length ? "On" : "Off"}</span></div>`).join("")}
      <small class="muted">Each restaurant sets its numbers in Restaurant settings → WhatsApp alerts.</small></div>`, "whatsapp");
  const f = document.getElementById("waf");
  f.onsubmit = (e) => { e.preventDefault(); guard(async () => {
    check(await sb.rpc("wa_save", { p_phone_id: f.phone_id.value, p_tpl_order: f.tpl_order.value, p_tpl_service: f.tpl_service.value, p_lang: f.tpl_lang.value, p_enabled: f.enabled.checked, p_token: f.token.value || null }));
    f.token.value = ""; toast("WhatsApp settings saved."); route();
  }); };
  document.getElementById("wasend").onclick = () => guard(async () => {
    const to = document.getElementById("watest").value.trim(); if (!to) return toast("Enter a phone number.", true);
    const id = check(await sb.rpc("wa_test", { p_to: to }));
    if (!id) return toast("Not sent: add the phone number ID, the token and the template name first.", true);
    toast("Test sent. Meta's answer appears in a few seconds."); setTimeout(route, 4000);
  });
  document.getElementById("warefresh").onclick = route;
}

/* ---------- quote requests (super admin) ---------- */
const LST = { new: ["New", "red"], contacted: ["Contacted", "gold"], won: ["Won", "green"], lost: ["Lost", ""] };
const WANTS = { ar_menu: "AR menu", scan: "3D scanning", ordering: "Table ordering", pos: "POS connection" };
async function leadsView() {
  const leads = check(await sb.from("leads").select("*").order("created_at", { ascending: false }).limit(300));
  S.newLeads = leads.filter((l) => l.status === "new").length;
  app.innerHTML = shell(`<div class="head"><div><h1>Quote requests</h1><p>${leads.length} request${leads.length === 1 ? "" : "s"} from the homepage form · ${S.newLeads} new</p></div><a class="btn" href="../#quote" target="_blank" rel="noopener">Open the form</a></div>
    ${leads.length ? `<div class="cards">${leads.map((l) => { const wa = (l.phone || "").replace(/[^\d+]/g, "").replace(/^0/, "212").replace(/^\+/, "");
      return `<div class="card" style="display:grid;gap:8px;${l.status === "new" ? "border-color:#e9a0a0" : ""}">
        <div class="row"><h3>${esc(l.business)}</h3><span class="spacer"></span><span class="pill ${LST[l.status][1]}">${LST[l.status][0]}</span></div>
        <div class="muted" style="font-size:14px">${esc(l.name)} · ${esc(l.kind || "")}${l.city ? " · " + esc(l.city) : ""} · ${esc(l.dishes || "?")} dishes</div>
        <div class="muted" style="font-size:13px">${new Date(l.created_at).toLocaleString()} · ${esc((l.lang || "").toUpperCase())}</div>
        ${l.plan_id || l.coupon_code ? `<div class="row" style="gap:6px">${l.plan_id ? `<span class="pill gold">${esc(S.plans.find((p) => p.id === l.plan_id)?.name || "Plan")}</span>` : ""}${l.coupon_code ? `<span class="pill green">Code ${esc(l.coupon_code)}</span>` : ""}</div>` : ""}
        ${l.wants?.length ? `<div class="row" style="gap:6px">${l.wants.map((w) => `<span class="pill">${esc(WANTS[w] || w)}</span>`).join("")}</div>` : ""}
        ${l.message ? `<div style="background:#fff8ef;padding:8px 10px;border-radius:10px;font-size:14px;white-space:pre-wrap">${esc(l.message)}</div>` : ""}
        <div class="row" style="gap:6px">
          ${l.phone ? `<a class="btn small" href="https://wa.me/${esc(wa)}" target="_blank" rel="noopener">WhatsApp</a><a class="btn small" href="tel:${esc(l.phone)}">${esc(l.phone)}</a>` : ""}
          ${l.email ? `<a class="btn small" href="mailto:${esc(l.email)}">${esc(l.email)}</a>` : ""}</div>
        <div class="row" style="gap:6px"><select data-ls="${l.id}" style="width:auto;min-height:36px">${Object.entries(LST).map(([k, v]) => `<option value="${k}" ${k === l.status ? "selected" : ""}>${v[0]}</option>`).join("")}</select>
          <button class="btn small primary" data-lr="${l.id}">Create restaurant</button><span class="spacer"></span><button class="btn small danger" data-ld="${l.id}">Delete</button></div>
      </div>`; }).join("")}</div>`
    : `<div class="card empty"><h3>No quote requests yet</h3><p>Requests sent from the “Demander un devis” form on the homepage appear here.</p></div>`}`, "leads");
  app.querySelectorAll("[data-ls]").forEach((sel) => (sel.onchange = () => guard(async () => { check(await sb.from("leads").update({ status: sel.value }).eq("id", sel.dataset.ls)); toast("Status updated."); route(); })));
  app.querySelectorAll("[data-ld]").forEach((b) => (b.onclick = () => confirmBox("Delete this request?", "It's removed from the list for good.", "Delete", () => guard(async () => { check(await sb.from("leads").delete().eq("id", b.dataset.ld)); toast("Deleted."); route(); }))));
  app.querySelectorAll("[data-lr]").forEach((b) => (b.onclick = () => { const l = leads.find((x) => x.id === b.dataset.lr);
    restaurantForm(null, { name: l.business, slug: slugify(l.business), city: l.city || "", owner_email: l.email || "", sub: { plan_id: l.plan_id, coupon_code: l.coupon_code || "" } });
    if (l.coupon_code) setTimeout(() => document.getElementById("applyc")?.click(), 50); }));
}


/* ---------- analytics (super admin) ---------- */
async function analyticsView(days = +(sessionStorage.getItem("arm-an-days") || 30)) {
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const [rests, subs, leads, orders, visits, items, coupons] = await Promise.all([
    sb.from("restaurants").select("id,name,active,ordering_enabled,created_at"),
    sb.from("subscriptions").select("*"),
    sb.from("leads").select("status,created_at,plan_id"),
    sb.from("orders").select("restaurant_id,total,status,created_at").gte("created_at", since).limit(20000),
    sb.from("menu_visits").select("restaurant_id,created_at").gte("created_at", since).limit(50000),
    sb.from("items").select("name,views,restaurant_id").order("views", { ascending: false }).limit(10),
    sb.from("coupons").select("code,used_count,max_uses,active"),
  ].map((p) => p.then(check)));
  const rmap = Object.fromEntries(rests.map((r) => [r.id, r]));
  const live = subs.filter((x) => x.status === "active");
  const mrr = live.reduce((a, x) => a + (+x.monthly_price || 0), 0);
  const setupBooked = subs.filter((x) => x.status !== "cancelled").reduce((a, x) => a + (+x.setup_price || 0), 0);
  const okOrders = orders.filter((o) => o.status !== "cancelled");
  const ordRev = okOrders.reduce((a, o) => a + +o.total, 0);
  const leadsP = leads.filter((l) => l.created_at >= since), won = leads.filter((l) => l.status === "won").length;
  const conv = leads.length ? Math.round((won / leads.length) * 100) : 0;
  const series = [...Array(days)].map((_, i) => { const d = new Date(Date.now() - (days - 1 - i) * 864e5).toISOString().slice(0, 10);
    return { d, v: visits.filter((x) => x.created_at.slice(0, 10) === d).length, o: orders.filter((x) => x.created_at.slice(0, 10) === d).length }; });
  const per = rests.map((r) => ({ r, sub: subs.find((x) => x.restaurant_id === r.id), v: visits.filter((x) => x.restaurant_id === r.id).length,
    o: okOrders.filter((x) => x.restaurant_id === r.id), })).sort((a, b) => b.v - a.v);
  const kpi = (label, value, sub) => `<div class="card"><div class="muted" style="font-size:13px">${label}</div><div style="font:700 30px Fraunces,serif;line-height:1.15;margin:4px 0">${value}</div><div class="muted" style="font-size:13px">${sub}</div></div>`;
  const bars = (rows) => { const mx = Math.max(1, ...rows.map((x) => x[1])); return rows.map(([k, n, extra]) => `<div style="margin-bottom:10px"><div class="row" style="font-size:14px"><span>${k}</span><span class="spacer"></span><b>${n}</b>${extra ? `<span class="muted" style="font-size:13px">&nbsp;${extra}</span>` : ""}</div><div class="progress"><i style="width:${(n / mx) * 100}%"></i></div></div>`).join(""); };
  app.innerHTML = shell(`<div class="head"><div><h1>Analytics</h1><p>The whole platform at a glance.</p></div>
      <div class="ltabs" style="margin:0">${[7, 30, 90].map((n) => `<button data-days="${n}" class="${n === days ? "on" : ""}">${n} days</button>`).join("")}</div></div>
    <div class="cards" style="grid-template-columns:repeat(auto-fill,minmax(210px,1fr));margin-bottom:16px">
      ${kpi("Monthly recurring revenue", esc(money(mrr, "MAD")), `${live.length} active subscription${live.length === 1 ? "" : "s"}`)}
      ${kpi("Setup fees signed", esc(money(setupBooked, "MAD")), `${subs.filter((x) => x.status !== "cancelled").length} restaurants`)}
      ${kpi("Menu scans", visits.length.toLocaleString(), `last ${days} days`)}
      ${kpi("Orders", okOrders.length.toLocaleString(), `${esc(money(ordRev, "MAD"))} ordered through menus`)}
      ${kpi("Quote requests", leadsP.length, `${conv}% won overall (${won}/${leads.length})`)}
      ${kpi("Restaurants", rests.length, `${rests.filter((r) => r.active).length} live · ${rests.filter((r) => r.ordering_enabled).length} with ordering`)}
    </div>
    <div class="card" style="margin-bottom:16px"><div class="row"><h3>Scans and orders per day</h3><span class="spacer"></span><span class="pill" style="background:#2f9e6b22;color:#1d6b47">● Scans</span><span class="pill" style="background:#ff7a2f22;color:#b14d0e">● Orders</span></div>
      <div class="fig" id="anfig" style="position:relative;height:240px;margin-top:10px"><svg style="position:absolute;inset:0;width:100%;height:100%"></svg></div></div>
    <div class="grid2" style="margin-bottom:16px">
      <div class="card"><h3 style="margin-bottom:12px">Restaurants by plan</h3>${bars([...S.plans.map((p) => [esc(p.name), subs.filter((x) => x.plan_id === p.id && x.status !== "cancelled").length]), ["No plan", rests.filter((r) => !subs.some((x) => x.restaurant_id === r.id && x.plan_id)).length]])}
        <h3 style="margin:18px 0 12px">Subscription status</h3>${bars(["active", "pending", "paused", "cancelled"].map((k) => [k, subs.filter((x) => x.status === k).length]))}</div>
      <div class="card"><h3 style="margin-bottom:12px">Quote requests</h3>${bars([["New", leads.filter((l) => l.status === "new").length], ["Contacted", leads.filter((l) => l.status === "contacted").length], ["Won", won], ["Lost", leads.filter((l) => l.status === "lost").length]])}
        <h3 style="margin:18px 0 12px">Coupons used</h3>${coupons.length ? bars(coupons.sort((a, b) => b.used_count - a.used_count).slice(0, 6).map((c) => [`<span style="font-family:monospace">${esc(c.code)}</span>`, c.used_count, c.max_uses ? `/ ${c.max_uses}` : ""])) : `<p class="muted">No coupons yet.</p>`}</div>
    </div>
    <div class="card scroll" style="margin-bottom:16px"><h3 style="margin-bottom:10px">Restaurants</h3><table><thead><tr><th>Restaurant</th><th>Plan</th><th>Status</th><th class="num">Scans</th><th class="num">Orders</th><th class="num">Ordered</th><th class="num">Monthly</th></tr></thead><tbody>
      ${per.map(({ r, sub, v, o }) => `<tr><td><a href="#/r/${r.id}"><b>${esc(r.name)}</b></a></td><td>${esc(S.plans.find((p) => p.id === sub?.plan_id)?.name || "—")}</td><td>${sub ? esc(sub.status) : "—"}</td>
        <td class="num">${v}</td><td class="num">${o.length}</td><td class="num">${esc(money(o.reduce((a, x) => a + +x.total, 0), "MAD"))}</td><td class="num">${sub?.monthly_price ? esc(money(sub.monthly_price, sub.currency)) : "—"}</td></tr>`).join("")}
    </tbody></table></div>
    <div class="card"><h3 style="margin-bottom:12px">Most viewed dishes</h3>${items.length ? bars(items.map((i) => [`${esc(t(i.name, "fr"))} <span class="muted" style="font-size:13px">· ${esc(rmap[i.restaurant_id]?.name || "")}</span>`, i.views])) : `<p class="muted">No dishes yet.</p>`}</div>`, "analytics");
  app.querySelectorAll("[data-days]").forEach((b) => (b.onclick = () => { sessionStorage.setItem("arm-an-days", b.dataset.days); analyticsView(+b.dataset.days); }));
  const fig = document.getElementById("anfig"), svg = fig.querySelector("svg");
  const draw = () => {
    const W = fig.clientWidth, H = fig.clientHeight, pl = 34, pb = 24, pt = 10, iw = W - pl - 8, ih = H - pb - pt;
    const mx = Math.max(4, ...series.map((x) => Math.max(x.v, x.o))), step = Math.ceil(mx / 4);
    const X = (i) => pl + (series.length === 1 ? iw / 2 : (i / (series.length - 1)) * iw), Y = (v) => pt + ih - (v / (step * 4)) * ih;
    const line = (k, c) => `<path d="${series.map((p, i) => `${i ? "L" : "M"}${X(i).toFixed(1)},${Y(p[k]).toFixed(1)}`).join("")}" fill="none" stroke="${c}" stroke-width="2.5" stroke-linejoin="round"/>`;
    const area = `<path d="M${X(0)},${Y(0)}${series.map((p, i) => `L${X(i).toFixed(1)},${Y(p.v).toFixed(1)}`).join("")}L${X(series.length - 1)},${Y(0)}Z" fill="#2f9e6b1f"/>`;
    const grid = [0, 1, 2, 3, 4].map((g) => `<line x1="${pl}" x2="${W - 8}" y1="${Y(g * step)}" y2="${Y(g * step)}" stroke="#e6dccf"/><text x="${pl - 6}" y="${Y(g * step) + 4}" text-anchor="end" font-size="11" fill="#6e5e52">${g * step}</text>`).join("");
    const lab = W < 520 ? [0, series.length - 1] : [0, Math.floor(series.length / 2), series.length - 1];
    const xl = lab.map((i) => `<text x="${X(i)}" y="${H - 6}" text-anchor="${i === 0 ? "start" : i === series.length - 1 ? "end" : "middle"}" font-size="11" fill="#6e5e52">${series[i].d.slice(5)}</text>`).join("");
    svg.innerHTML = grid + area + line("v", "#2f9e6b") + line("o", "#ff7a2f") + xl;
  };
  const ro = new ResizeObserver(draw); ro.observe(fig);
}
