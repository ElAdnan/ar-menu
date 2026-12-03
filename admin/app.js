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
  if (/Invalid login/i.test(m)) return "Wrong email or password.";
  return m;
}
async function guard(fn) { try { return await fn(); } catch (e) { console.error(e); toast(friendly(e), true); } }

/* ---------- state ---------- */
const S = { session: null, me: null, plans: [] };
const isSuper = () => S.me?.role === "super_admin";

/* ---------- boot ---------- */
if (SUPABASE_URL.startsWith("__")) {
  app.innerHTML = `<div class="auth"><div class="card"><h1>Almost ready</h1><p>The database isn't connected yet. Add the Supabase URL and anon key to <code>config.js</code>.</p></div></div>`;
} else {
  sb.auth.onAuthStateChange(async (_e, session) => { S.session = session; await loadMe(); route(); });
  addEventListener("hashchange", route);
}

async function loadMe() {
  if (!S.session) { S.me = null; return; }
  const { data } = await sb.from("profiles").select("*").eq("id", S.session.user.id).maybeSingle();
  S.me = data || { id: S.session.user.id, email: S.session.user.email, role: "owner" };
  S.plans = (await sb.from("plans").select("*").order("price_month")).data || [];
  if (S.me.role === "super_admin") S.newLeads = (await sb.from("leads").select("id", { count: "exact", head: true }).eq("status", "new")).count || 0;
}

/* ---------- router ---------- */
async function route() {
  closeModal();
  if (S.chan) { sb.removeChannel(S.chan); S.chan = null; }
  if (!S.session) return authView();
  if (S.me?.disabled) { app.innerHTML = shell(`<div class="card empty"><h3>Account disabled</h3><p>Contact the platform administrator.</p></div>`); return; }
  const h = location.hash.replace(/^#\/?/, "");
  const [a, b, c] = h.split("/");
  try {
    if (!a) return await restaurantsView();
    if (a === "r" && b) return await restaurantView(b, c || "items");
    if (a === "leads" && isSuper()) return await leadsView();
    if (a === "users" && isSuper()) return await usersView();
    if (a === "plans" && isSuper()) return await plansView();
    if (a === "account") return accountView();
    location.hash = "#/";
  } catch (e) { console.error(e); app.innerHTML = shell(`<div class="err">${esc(friendly(e))}</div>`); }
}

function shell(content, active = "") {
  const nav = [["#/", "Restaurants", "rest"], ...(isSuper() ? [["#/leads", `Quote requests${S.newLeads ? ` <span class="pill red">${S.newLeads}</span>` : ""}`, "leads"], ["#/users", "Users", "users"], ["#/plans", "Plans & pricing", "plans"]] : []), ["#/account", "Account", "account"]];
  return `<div class="shell"><nav class="side" aria-label="Main">
    <div class="logo">AR Menu</div>
    ${nav.map(([href, label, k]) => `<a href="${href}" class="${active === k ? "on" : ""}">${label}</a>`).join("")}
    <div class="me"><span>${esc(S.me?.email || "")}${isSuper() ? " · super admin" : ""}</span><button data-act="logout">Sign out</button></div>
  </nav><main class="main">${content}</main></div>`;
}

app.addEventListener("click", (e) => { if (e.target.closest("[data-act=logout]")) sb.auth.signOut(); });

/* ---------- auth ---------- */
function authView(mode = "login", err = "") {
  const signup = mode === "signup";
  app.innerHTML = `<div class="auth"><form class="card" id="authf" novalidate>
    <h1>${signup ? "Create your account" : "Welcome back"}</h1>
    <p>${signup ? "Use the email address your invitation was sent to." : "Sign in to manage your menus."}</p>
    ${err ? `<div class="err">${esc(err)}</div>` : ""}
    ${signup ? `<label class="field"><span>Your name</span><input type="text" name="name" required autocomplete="name"></label>` : ""}
    <label class="field"><span>Email</span><input type="email" name="email" required autocomplete="email"></label>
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
      const email = f.email.value.trim(); if (!email) return authView("login", "Type your email first, then tap “Forgot password?”.");
      await sb.auth.resetPasswordForEmail(email, { redirectTo: location.href.split("#")[0] });
      return toast("Password reset email sent.");
    }
    authView(m);
  });
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = f.email.value.trim(), password = f.password.value;
    if (!email || password.length < 8) return authView(mode, "Enter your email and a password of at least 8 characters.");
    f.querySelector("button[type=submit]").disabled = true;
    const res = signup
      ? await sb.auth.signUp({ email, password, options: { data: { full_name: f.name.value.trim() }, emailRedirectTo: location.href.split("#")[0] } })
      : await sb.auth.signInWithPassword({ email, password });
    if (res.error) return authView(mode, friendly(res.error));
    if (signup && !res.data.session) authView("login", "Check your inbox to confirm your email, then sign in.");
  });
}

/* ---------- restaurants list ---------- */
async function restaurantsView() {
  let q = sb.from("restaurants").select("*, items(count), owner:profiles!restaurants_owner_id_fkey(email,full_name)").order("created_at");
  if (!isSuper()) q = q.eq("owner_id", S.me.id);
  const list = check(await q);
  app.innerHTML = shell(`
    <div class="head"><div><h1>${isSuper() ? "All restaurants" : "Your restaurants"}</h1><p>${list.length} restaurant${list.length === 1 ? "" : "s"}</p></div>
      <div class="row">${isSuper() && !list.some((r) => r.slug === "dar-zellige") ? `<button class="btn" id="demo">Import demo restaurant</button>` : ""}<button class="btn primary" id="newr">+ New restaurant</button></div></div>
    ${list.length ? `<div class="cards">${list.map((r) => `
      <a class="card rcard" href="#/r/${r.id}">
        <div class="top"><div class="swatch" style="background-color:${esc(r.brand_color)};${r.logo_path ? `background-image:url('${esc(modelUrl(r.logo_path))}')` : ""}">${r.logo_path ? "" : esc(r.name[0] || "?")}</div>
          <div><h3>${esc(r.name)}</h3><div class="muted" style="font-size:13px">${esc(r.city || "")} ${r.city ? "·" : ""} /${esc(r.slug)}</div></div></div>
        <div class="stat"><span>${r.items?.[0]?.count ?? 0} dishes</span><span>${r.languages.map((l) => l.toUpperCase()).join(" · ")}</span>
          ${r.active ? `<span class="pill green">Live</span>` : `<span class="pill">Hidden</span>`}${r.ordering_enabled ? `<span class="pill gold">Orders on</span>` : ""}</div>
        ${isSuper() && r.order_mode === "pos" && r.pos_provider ? `<div style="font-size:13px"><span class="pill red">POS request: ${esc(r.pos_provider)}</span></div>` : ""}
        ${isSuper() ? `<div class="muted" style="font-size:13px">Owner: ${esc(r.owner?.email || (r.owner_email ? r.owner_email + " (invited)" : "none"))}</div>` : ""}
      </a>`).join("")}</div>`
    : `<div class="card empty"><h3>No restaurant yet</h3><p>Create your first restaurant to start adding dishes.</p><button class="btn primary" id="newr2">+ New restaurant</button></div>`}
  `, "rest");
  for (const id of ["newr", "newr2"]) document.getElementById(id)?.addEventListener("click", () => restaurantForm());
  document.getElementById("demo")?.addEventListener("click", (e) => importDemo(e.target));
}

/* one-click demo: Dar Zellige with the two real scans that ship in /models */
async function importDemo(btn) {
  btn.disabled = true; btn.textContent = "Importing…";
  await guard(async () => {
    const r = check(await sb.from("restaurants").insert({ name: "Dar Zellige", slug: "dar-zellige", city: "Casablanca", tagline: "Restaurant & Café", owner_id: S.me.id, tables_count: 10 }).select().single());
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
      <label class="field"><span>Tables (for QR codes)</span><input type="number" name="tables_count" min="1" max="300" value="${r.tables_count}"></label>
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
    <label class="check"><input type="checkbox" name="active" ${r.active ? "checked" : ""}> Menu is live for customers</label>
    ${isSuper() ? `<div class="card" style="margin-top:14px;background:#fff8ef"><label class="check"><input type="checkbox" name="ordering_enabled" ${r.ordering_enabled ? "checked" : ""}> <b>Ordering enabled</b> (super admin only)</label><small class="muted">Guests can send orders from the AR menu, and the restaurant gets an Orders tab with live notifications.</small></div>` : ""}
    ${isSuper() ? `<label class="field" style="margin-top:12px"><span>Owner's email</span><input type="email" name="owner_email" value="${esc(r.owner?.email || r.owner_email || "")}" placeholder="owner@restaurant.ma"><small>If this person has no account yet, the restaurant is linked to them automatically when they sign up with this email.</small></label>` : ""}
    <div class="foot">${edit ? `<button type="button" class="btn danger" id="delr">Delete</button><span class="spacer"></span>` : ""}<button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">${edit ? "Save" : "Create restaurant"}</button></div>
  </form>`);
  const f = document.getElementById("rf"), err = document.getElementById("rferr");
  let slugTouched = edit;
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
      brand_color: f.brand_color.value, tables_count: Math.max(1, Math.min(300, +f.tables_count.value || 10)), active: f.active.checked,
    };
    if (!row.name || !row.slug) { err.textContent = "Name and web address are required."; err.hidden = false; return; }
    if (!langs.length) { err.textContent = "Choose at least one menu language."; err.hidden = false; return; }
    const btn = f.querySelector("button[type=submit]"); btn.disabled = true;
    try {
      if (isSuper()) {
        row.ordering_enabled = f.ordering_enabled.checked;
        const email = f.owner_email.value.trim().toLowerCase();
        row.owner_email = email || null;
        if (email) { const p = (await sb.from("profiles").select("id").ilike("email", email).maybeSingle()).data; row.owner_id = p?.id || null; }
        else if (!edit) row.owner_id = S.me.id;
      }
      let saved;
      if (edit) saved = check(await sb.from("restaurants").update(row).eq("id", r.id).select().single());
      else saved = check(await sb.from("restaurants").insert(row).select().single());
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
  const r = check(await sb.from("restaurants").select("*, owner:profiles!restaurants_owner_id_fkey(email,full_name)").eq("id", id).maybeSingle());
  if (!r) { location.hash = "#/"; return; }
  const cats = check(await sb.from("categories").select("*").eq("restaurant_id", id).order("position"));
  const items = check(await sb.from("items").select("*").eq("restaurant_id", id).order("position"));
  const L = r.default_lang;
  const link = `${MENU_BASE}?r=${encodeURIComponent(r.slug)}`;
  const tabs = [...(r.ordering_enabled ? [["orders", "Orders"]] : []), ["items", `Dishes (${items.length})`], ["categories", `Categories (${cats.length})`], ["qr", "QR codes"], ["stats", "Views"]];
  let body = "";
  if (tab === "items") body = itemsTab(r, cats, items, L);
  else if (tab === "categories") body = catsTab(r, cats, items, L);
  else if (tab === "qr") body = `<div class="row noprint" style="margin-bottom:14px"><p class="muted" style="margin:0">One QR code per table. Print this page, or tap a code to download it.</p><span class="spacer"></span><button class="btn dark" onclick="print()">Print all</button></div><div class="qrs" id="qrs"></div>`;
  else if (tab === "orders" && r.ordering_enabled) body = `<div id="ordersBox"><p class="muted">Loading orders…</p></div>`;
  else body = statsTab(r, items, L);
  app.innerHTML = shell(`
    <div class="crumb"><a href="#/">Restaurants</a> /</div>
    <div class="head"><div><h1>${esc(r.name)}</h1><p>${r.active ? `<span class="pill green">Live</span>` : `<span class="pill">Hidden</span>`} <a href="${esc(link)}" target="_blank" rel="noopener">${esc(link.replace(/^https?:\/\//, ""))}</a></p></div>
      <div class="row"><a class="btn" href="${esc(link)}" target="_blank" rel="noopener">Open menu</a><button class="btn" id="editr">Restaurant settings</button></div></div>
    <nav class="tabs">${tabs.map(([k, v]) => `<a href="#/r/${id}/${k}" class="${tab === k ? "on" : ""}">${v}</a>`).join("")}</nav>
    ${body}`, "rest");
  document.getElementById("editr").onclick = () => restaurantForm(r);
  if (tab === "items") bindItems(r, cats, items);
  if (tab === "categories") bindCats(r, cats);
  if (tab === "qr") renderQRs(r);
  if (tab === "orders" && r.ordering_enabled) ordersView(r);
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
        <div><h3>${esc(t(i.name, L))}</h3><div class="meta">${i.available ? "" : `<span class="pill red">Hidden</span>`}${i.model_path ? `<span class="pill green">3D</span>` : `<span class="pill gold">No 3D</span>`}${(i.allergens || []).slice(0, 4).map((a) => `<span>${esc(a)}</span>`).join("")}</div></div>
        <div class="right"><div class="price">${esc(money(i.price, r.currency))}</div><div class="acts">
          <button class="btn small" data-move="${i.id}" data-dir="-1" aria-label="Move up">↑</button><button class="btn small" data-move="${i.id}" data-dir="1" aria-label="Move down">↓</button>
          <button class="btn small" data-edit-item="${i.id}">Edit</button></div></div>
      </div>`).join("")}${!list.length ? `<p class="muted">No dishes in this category yet.</p>` : ""}</div>`).join("")
  : `<div class="card empty"><h3>No dishes yet</h3><p>Add your first dish and upload its 3D scan (.glb).</p><button class="btn primary" data-new-item>+ Add dish</button></div>`}`;
}
function bindItems(r, cats, items) {
  app.querySelectorAll("[data-new-item]").forEach((b) => (b.onclick = () => itemForm(r, cats, null, items)));
  app.querySelectorAll("[data-edit-item]").forEach((b) => (b.onclick = () => itemForm(r, cats, items.find((i) => i.id === b.dataset.editItem), items)));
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
      <div class="field"><span>Options</span><label class="check"><input type="checkbox" name="available" ${it.available ? "checked" : ""}> Visible on the menu</label><label class="check"><input type="checkbox" name="is_scan" ${it.is_scan ? "checked" : ""}> Show “Real 3D scan” badge</label></div>
    </div>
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
  f.glb.addEventListener("change", () => {
    file = f.glb.files[0]; if (!file) return;
    if (!/\.glb$/i.test(file.name)) { file = null; return toast("Please choose a .glb file.", true); }
    if (file.size > 50 * 1024 * 1024) { file = null; return toast("That file is over 50 MB. Compress it first.", true); }
    mv.hidden = false; document.getElementById("nomodel")?.remove();
    mv.src = URL.createObjectURL(file); removeModel = false;
    document.getElementById("glbinfo").textContent = `${file.name} · ${fmtSize(file.size)}${file.size > 8e6 ? " — large: may load slowly on mobile data" : ""}`;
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
async function renderQRs(r) {
  const box = document.getElementById("qrs");
  const cards = [];
  for (let n = 1; n <= r.tables_count; n++) {
    const url = `${MENU_BASE}?r=${encodeURIComponent(r.slug)}&t=${n}`;
    const data = await QRCode.toDataURL(url, { margin: 1, width: 600, color: { dark: "#1a100a", light: "#ffffff" } });
    cards.push(`<a class="card qr" href="${data}" download="${esc(r.slug)}-table-${n}.png" title="Download"><img src="${data}" alt="QR code for table ${n}"><b>Table ${n}</b><span class="muted" style="font-size:12px">${esc(r.name)}</span></a>`);
  }
  box.innerHTML = cards.join("");
}

/* ---------- stats ---------- */
function statsTab(r, items, L) {
  const sorted = [...items].sort((a, b) => b.views - a.views), max = Math.max(1, ...items.map((i) => i.views));
  const total = items.reduce((s, i) => s + i.views, 0);
  return `<div class="card"><h3 style="margin-bottom:4px">${total.toLocaleString()} dish views</h3><p class="muted" style="margin:0 0 16px">Counted each time a customer brings a dish onto their table.</p>
    ${sorted.length ? sorted.map((i) => `<div style="margin-bottom:10px"><div class="row" style="font-size:14px"><span>${esc(t(i.name, L))}</span><span class="spacer"></span><b>${i.views}</b></div>
      <div class="progress"><i style="width:${(i.views / max) * 100}%"></i></div></div>`).join("") : `<p class="muted">No dishes yet.</p>`}</div>`;
}

/* ---------- users (super admin) ---------- */
async function usersView() {
  const users = check(await sb.from("profiles").select("*, restaurants:restaurants!restaurants_owner_id_fkey(count)").order("created_at"));
  app.innerHTML = shell(`<div class="head"><div><h1>Users</h1><p>${users.length} account${users.length === 1 ? "" : "s"}. To add an owner, create a restaurant with their email — they get access as soon as they sign up.</p></div></div>
    <div class="card scroll"><table><thead><tr><th>User</th><th>Role</th><th>Plan</th><th class="num">Restaurants</th><th>Status</th><th></th></tr></thead><tbody>
    ${users.map((u) => `<tr><td><b>${esc(u.full_name || "—")}</b><br><span class="muted" style="font-size:13px">${esc(u.email)}</span></td>
      <td><select data-role="${u.id}" ${u.id === S.me.id ? "disabled" : ""}><option value="owner" ${u.role === "owner" ? "selected" : ""}>Owner</option><option value="super_admin" ${u.role === "super_admin" ? "selected" : ""}>Super admin</option></select></td>
      <td><select data-plan="${u.id}"><option value="">No plan</option>${S.plans.map((p) => `<option value="${p.id}" ${p.id === u.plan_id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></td>
      <td class="num">${u.restaurants?.[0]?.count ?? 0}</td>
      <td>${u.disabled ? `<span class="pill red">Disabled</span>` : `<span class="pill green">Active</span>`}</td>
      <td>${u.id === S.me.id ? "" : `<button class="btn small" data-toggle="${u.id}" data-to="${!u.disabled}">${u.disabled ? "Enable" : "Disable"}</button>`}</td></tr>`).join("")}
    </tbody></table></div>`, "users");
  const upd = (id, patch, msg) => guard(async () => { check(await sb.from("profiles").update(patch).eq("id", id)); toast(msg); });
  app.querySelectorAll("[data-role]").forEach((s) => (s.onchange = () => upd(s.dataset.role, { role: s.value }, "Role updated.")));
  app.querySelectorAll("[data-plan]").forEach((s) => (s.onchange = () => upd(s.dataset.plan, { plan_id: s.value || null }, "Plan updated.")));
  app.querySelectorAll("[data-toggle]").forEach((b) => (b.onclick = async () => { await upd(b.dataset.toggle, { disabled: b.dataset.to === "true" }, "Updated."); route(); }));
}

/* ---------- plans (super admin) ---------- */
async function plansView() {
  const plans = check(await sb.from("plans").select("*").order("price_month"));
  const counts = check(await sb.from("profiles").select("plan_id"));
  app.innerHTML = shell(`<div class="head"><div><h1>Plans & pricing</h1><p>What restaurants pay and what they can do. New sign-ups get the default plan.</p></div><button class="btn primary" id="newp">+ New plan</button></div>
    <div class="cards">${plans.map((p) => `<div class="card" style="display:grid;gap:8px">
      <div class="row"><h3>${esc(p.name)}</h3>${p.is_default ? `<span class="pill green">Default</span>` : ""}${p.active ? "" : `<span class="pill">Archived</span>`}</div>
      <div style="font:700 28px Fraunces,serif">${esc(money(p.price_month, p.currency))}<span class="muted" style="font:400 14px Outfit"> / month</span></div>
      <div class="muted" style="font-size:14px">${p.max_items == null ? "Unlimited dishes" : `Up to ${p.max_items} dishes`} · ${p.max_restaurants} restaurant${p.max_restaurants > 1 ? "s" : ""}</div>
      <div class="muted" style="font-size:13px">${counts.filter((c) => c.plan_id === p.id).length} users</div>
      <button class="btn small" data-editp="${p.id}" style="justify-self:start">Edit</button></div>`).join("")}</div>`, "plans");
  document.getElementById("newp").onclick = () => planForm();
  app.querySelectorAll("[data-editp]").forEach((b) => (b.onclick = () => planForm(plans.find((p) => p.id === b.dataset.editp))));
}
function planForm(p = null) {
  const edit = !!p; p = p || { name: "", price_month: 0, currency: "MAD", max_items: null, max_restaurants: 1, is_default: false, active: true };
  openModal(`<form id="pf" novalidate><div class="bar"><h2>${edit ? "Edit plan" : "New plan"}</h2><button type="button" class="x" data-close aria-label="Close">×</button></div>
    <label class="field"><span>Name</span><input type="text" name="name" value="${esc(p.name)}" required></label>
    <div class="grid2"><label class="field"><span>Price per month</span><input type="number" name="price" min="0" step="1" value="${p.price_month}"></label>
      <label class="field"><span>Currency</span><select name="currency">${["MAD", "EUR", "USD"].map((c) => `<option ${c === p.currency ? "selected" : ""}>${c}</option>`).join("")}</select></label>
      <label class="field"><span>Max dishes per restaurant</span><input type="number" name="max_items" min="1" value="${p.max_items ?? ""}" placeholder="Unlimited"></label>
      <label class="field"><span>Max restaurants</span><input type="number" name="max_restaurants" min="1" value="${p.max_restaurants}"></label></div>
    <label class="check"><input type="checkbox" name="is_default" ${p.is_default ? "checked" : ""}> Default plan for new sign-ups</label>
    <label class="check"><input type="checkbox" name="active" ${p.active ? "checked" : ""}> Available</label>
    <div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save plan</button></div></form>`);
  const f = document.getElementById("pf");
  f.onsubmit = (e) => { e.preventDefault(); guard(async () => {
    const row = { name: f.name.value.trim() || "Plan", price_month: +f.price.value || 0, currency: f.currency.value, max_items: f.max_items.value ? +f.max_items.value : null, max_restaurants: Math.max(1, +f.max_restaurants.value || 1), is_default: f.is_default.checked, active: f.active.checked };
    if (row.is_default) check(await sb.from("plans").update({ is_default: false }).neq("id", p.id || "00000000-0000-0000-0000-000000000000"));
    check(edit ? await sb.from("plans").update(row).eq("id", p.id) : await sb.from("plans").insert(row));
    S.plans = (await sb.from("plans").select("*").order("price_month")).data || [];
    toast("Plan saved."); route();
  }); };
}

/* ---------- account ---------- */
function accountView() {
  const plan = S.plans.find((p) => p.id === S.me.plan_id);
  app.innerHTML = shell(`<div class="head"><div><h1>Account</h1></div></div>
    <div class="grid2"><form class="card" id="af"><h3 style="margin-bottom:14px">Profile</h3>
      <label class="field"><span>Name</span><input type="text" name="full_name" value="${esc(S.me.full_name || "")}"></label>
      <label class="field"><span>Email</span><input type="email" value="${esc(S.me.email || "")}" disabled></label>
      <button class="btn primary">Save</button></form>
    <div class="card"><h3 style="margin-bottom:14px">Plan</h3>${isSuper() ? `<div style="font:700 24px Fraunces,serif">Super admin</div><p class="muted">No limits. You manage all restaurants, users and plans.</p>` : plan ? `<div style="font:700 24px Fraunces,serif">${esc(plan.name)}</div><p class="muted">${esc(money(plan.price_month, plan.currency))} / month · ${plan.max_items == null ? "unlimited dishes" : `up to ${plan.max_items} dishes`}</p>` : `<p class="muted">No plan assigned.</p>`}
      <form id="pwf" style="margin-top:18px"><label class="field"><span>New password</span><input type="password" name="pw" minlength="8" autocomplete="new-password"></label><button class="btn">Change password</button></form></div></div>`, "account");
  document.getElementById("af").onsubmit = (e) => { e.preventDefault(); guard(async () => { check(await sb.from("profiles").update({ full_name: e.target.full_name.value.trim() }).eq("id", S.me.id)); S.me.full_name = e.target.full_name.value.trim(); toast("Saved."); }); };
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
async function ordersView(r) {
  const box = document.getElementById("ordersBox");
  let filter = "active", orders = check(await sb.from("orders").select("*").eq("restaurant_id", r.id).order("created_at", { ascending: false }).limit(200));
  const render = () => {
    const list = orders.filter((o) => (filter === "active" ? ["new", "preparing", "ready"].includes(o.status) : true));
    const today = orders.filter((o) => new Date(o.created_at).toDateString() === new Date().toDateString() && o.status !== "cancelled");
    box.innerHTML = `
      <div class="grid2" style="margin-bottom:16px">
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
        </div>
        <div class="card"><h3 style="margin-bottom:8px">Today</h3>
          <div style="font:700 34px Fraunces,serif">${today.length} order${today.length === 1 ? "" : "s"}</div>
          <p class="muted">${esc(money(today.reduce((a, o) => a + +o.total, 0), r.currency))} · ${orders.filter((o) => o.status === "new").length} waiting</p></div>
      </div>
      <div class="row" style="margin-bottom:12px"><div class="ltabs" style="margin:0"><button data-f="active" class="${filter === "active" ? "on" : ""}">Active</button><button data-f="all" class="${filter === "all" ? "on" : ""}">All</button></div><span class="spacer"></span><span class="muted" style="font-size:13px" id="live">● live</span></div>
      ${list.length ? `<div class="cards">${list.map((o) => `
        <div class="card" style="display:grid;gap:10px;${o.status === "new" ? "border-color:#e9a0a0;box-shadow:0 0 0 3px #f8e1de" : ""}">
          <div class="row"><h3>#${o.number}</h3>${o.table_label ? `<span class="pill">Table ${esc(o.table_label)}</span>` : ""}<span class="spacer"></span><span class="pill ${OST[o.status][1]}">${OST[o.status][0]}</span></div>
          <div class="muted" style="font-size:13px">${esc(ago(o.created_at))}</div>
          <div>${(o.items || []).map((l) => `<div class="row" style="gap:8px"><b>${l.qty}×</b><span style="flex:1">${esc(l.name)}${l.note ? `<br><small class="muted">${esc(l.note)}</small>` : ""}</span><span class="muted">${esc(money(l.price * l.qty, o.currency))}</span></div>`).join("")}</div>
          ${o.note ? `<div style="background:#fff8ef;padding:8px 10px;border-radius:10px;font-size:14px">“${esc(o.note)}”</div>` : ""}
          <div class="row"><b>${esc(money(o.total, o.currency))}</b><span class="spacer"></span>
            ${NEXT[o.status] ? `<button class="btn small primary" data-st="${o.id}" data-to="${NEXT[o.status][0]}">${NEXT[o.status][1]}</button>` : ""}
            ${["new", "preparing"].includes(o.status) ? `<button class="btn small danger" data-st="${o.id}" data-to="cancelled">Cancel</button>` : ""}</div>
        </div>`).join("")}</div>`
      : `<div class="card empty"><h3>${filter === "active" ? "No open orders" : "No orders yet"}</h3><p>New orders from the AR menu appear here instantly.</p></div>`}`;
    box.querySelectorAll("[data-f]").forEach((b) => (b.onclick = () => { filter = b.dataset.f; render(); }));
    box.querySelectorAll("[data-st]").forEach((b) => (b.onclick = () => guard(async () => {
      if (b.dataset.to === "cancelled" && !confirm("Cancel this order?")) return;
      const row = check(await sb.from("orders").update({ status: b.dataset.to }).eq("id", b.dataset.st).select().single());
      orders = orders.map((o) => (o.id === row.id ? row : o)); render();
    })));
    box.querySelectorAll("input[name=mode]").forEach((i) => (i.onchange = () => guard(async () => {
      r.order_mode = i.value; check(await sb.from("restaurants").update({ order_mode: i.value }).eq("id", r.id));
      box.querySelector("#posbox").hidden = i.value !== "pos"; toast(i.value === "pos" ? "Choose your POS and send the request." : "Orders arrive in this dashboard.");
    })));
    box.querySelector("#posreq").onclick = () => guard(async () => {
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
    if (changed && !box.querySelector("select:focus,input:focus")) render();
  }, 10000);
  try { const { data } = await sb.auth.getSession(); if (data.session) sb.realtime.setAuth(data.session.access_token); } catch {}
  S.chan = sb.channel("orders-" + r.id)
    .on("postgres_changes", { event: "*", schema: "public", table: "orders", filter: `restaurant_id=eq.${r.id}` }, (p) => {
      if (p.eventType === "INSERT") { if (orders.some((o) => o.id === p.new.id)) return; orders = [p.new, ...orders]; announce(p.new); } else if (p.eventType === "UPDATE") orders = orders.map((o) => (o.id === p.new.id ? p.new : o));
      else if (p.eventType === "DELETE") orders = orders.filter((o) => o.id !== p.old.id);
      if (!box.querySelector("select:focus,input:focus")) render();
    })
    .subscribe((st) => { const el = document.getElementById("live"); if (el) { el.textContent = st === "SUBSCRIBED" ? "● live" : "○ reconnecting…"; el.style.color = st === "SUBSCRIBED" ? "#1d6b47" : ""; } });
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
    restaurantForm(null, { name: l.business, slug: slugify(l.business), city: l.city || "", owner_email: l.email || "" }); }));
}
