/* ODA Core: API client, state, router, helpers, modal */
window.ODA = (function () {
  const state = {
    user: null,
    bootstrap: { skus: [], settings: {}, channels: [] },
    view: null,
    theme: localStorage.getItem("oda_theme") || "light",
    preset: localStorage.getItem("oda_preset") || "last_7d",
    since: null,
    until: null
  };
  const views = {};

  const NAV = [
    { id: "pnl", icon: "💰", label: "Profit per Channel", perm: "pnl" },
    { id: "orders", icon: "🛒", label: "Operasional Order", perm: "orders" },
    { id: "finance", icon: "🏦", label: "Finance Workspace", perm: "finance" },
    { id: "ads", icon: "📢", label: "Biaya Iklan", perm: "ads" },
    { id: "meta", icon: "📊", label: "Live Meta Ads", perm: "meta" },
    { id: "settings", icon: "⚙️", label: "Master dan Pengaturan", perm: "settings", topRightOnly: true }
  ];

  // ---------- Helpers ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (v) => Number(v || 0);
  const rp = (v) => (num(v) < 0 ? "-Rp" : "Rp") + Math.abs(Math.round(num(v))).toLocaleString("id-ID");
  const pct = (v) => (v === null || v === undefined || isNaN(v) ? "—" : `${Number(v).toFixed(1)}%`);
  const fmtDate = (d) => (d ? String(d).slice(0, 10) : "—");
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const today = () => ymd(new Date());
  const can = (perm) => (state.user?.permissions || []).includes(perm);
  const signClass = (v) => (num(v) >= 0 ? "pos" : "neg");
  const CHANNEL_META = {
    WA_COD: { label: "WA COD", glyph: "🛡", cls: "ch-wa_cod", tip: "COD — bayar di tempat, uang masuk lewat kurir/aggregator" },
    WA_TF: { label: "WA Transfer", glyph: "🏦", cls: "ch-wa_tf", tip: "Transfer bank / QRIS — uang masuk langsung ke rekening" },
    WHATSAPP: { label: "WhatsApp", glyph: "💬", cls: "ch-wa", tip: "WhatsApp (COD + Transfer)" },
    SHOPEE: { label: "Shopee", glyph: "🛒", cls: "ch-shopee", tip: "Shopee" },
    TIKTOK: { label: "TikTok Shop", glyph: "🎵", cls: "ch-tiktok", tip: "TikTok Shop" },
    OTHER: { label: "Lainnya", glyph: "🏪", cls: "ch-other", tip: "Channel lainnya" },
    GENERAL: { label: "Umum", glyph: "🏢", cls: "ch-general", tip: "Alokasi umum (bottom-line)" }
  };
  const CHANNEL_LABEL = Object.fromEntries(Object.entries(CHANNEL_META).map(([k, v]) => [k, v.label]));
  const channelBadge = (code) => {
    const key = String(code || "").toUpperCase();
    const meta = CHANNEL_META[key] || { label: key || "—", glyph: "🏷", cls: "ch-other", tip: key || "Channel tidak dikenal" };
    return `<span class="badge b-ch cb ${meta.cls}" title="${esc(meta.tip)}"><span class="cb-ico">${meta.glyph}</span>${esc(meta.label)}</span>`;
  };
  const finBadge = (s) => {
    const m = { SETTLED: "b-settled", ESTIMATED: "b-est", UNVERIFIED_TF: "b-unv", VOID: "b-void" };
    const l = { SETTLED: "CAIR", ESTIMATED: "ESTIMASI", UNVERIFIED_TF: "CEK TF", VOID: "VOID" };
    return `<span class="badge ${m[s] || "b-ch"}">${l[s] || esc(s)}</span>`;
  };
  const delivBadge = (s) => `<span class="badge ${s === "RTS" || s === "CANCELLED" ? "b-rts" : s === "DELIVERED" ? "b-settled" : "b-ch"}">${esc(s)}</span>`;

  function toast(msg, type = "ok") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    $("#toasts").appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  async function api(path, { method = "GET", body, form } = {}) {
    const opts = { method, credentials: "same-origin", headers: {} };
    if (form) opts.body = form;
    else if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`/api${path}`, opts);
    let data = {};
    try { data = await res.json(); } catch (_) {}
    if (res.status === 401 && !path.startsWith("/auth/login") && state.user) {
      state.user = null;
      showLogin();
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function withBtn(btn, fn, label = "Memproses...") {
    const orig = btn ? btn.innerHTML : "";
    if (btn) { btn.disabled = true; btn.innerHTML = `<span class="spinner"></span> ${label}`; }
    try { return await fn(); }
    catch (e) { toast(e.message, "err"); throw e; }
    finally { if (btn) { btn.disabled = false; btn.innerHTML = orig; } }
  }

  // ---------- Date range ----------
  function resolveRange() {
    const t = new Date();
    const p = state.preset;
    let s = new Date(t), u = new Date(t);
    if (p === "yesterday") { s.setDate(t.getDate() - 1); u = new Date(s); }
    else if (p === "last_7d") s.setDate(t.getDate() - 6);
    else if (p === "last_30d") s.setDate(t.getDate() - 29);
    else if (p === "this_month") s = new Date(t.getFullYear(), t.getMonth(), 1);
    else if (p === "last_month") { s = new Date(t.getFullYear(), t.getMonth() - 1, 1); u = new Date(t.getFullYear(), t.getMonth(), 0); }
    else if (p === "custom") return { since: state.since || today(), until: state.until || today() };
    return { since: ymd(s), until: ymd(u) };
  }
  const rangeQS = () => { const r = resolveRange(); return `since=${r.since}&until=${r.until}`; };

  // ---------- Modal ----------
  function openModal(title, bodyHtml, buttons = []) {
    $("#modalTitle").textContent = title;
    $("#modalBody").innerHTML = bodyHtml;
    $$("#modalBody select").forEach((sel) => {
      const fn = badgeRenderers.get(sel.name);
      const slot = $(`#modalBody [data-badge-for="${sel.name}"]`);
      if (fn && slot) sel.onchange = () => { slot.innerHTML = fn(sel.value); };
    });
    const foot = $("#modalFoot");
    foot.innerHTML = "";
    buttons.forEach((b) => {
      const el = document.createElement("button");
      el.className = `btn ${b.cls || "btn-primary"}`;
      el.innerHTML = b.label;
      el.onclick = () => b.onClick(el);
      foot.appendChild(el);
    });
    $("#modal").classList.add("open");
  }
  const closeModal = () => $("#modal").classList.remove("open");

  function confirmDialog(message, onYes, yesLabel = "🗑️ Ya, Hapus") {
    openModal("Konfirmasi", `<p>${esc(message)}</p><p class="hint">Perubahan juga akan diterapkan ke backup Google Sheets dan dicatat di Audit Log.</p>`, [
      { label: "Batal", cls: "btn-secondary", onClick: closeModal },
      { label: yesLabel, cls: "btn-danger", onClick: (b) => withBtn(b, async () => { await onYes(); closeModal(); }) }
    ]);
  }

  /** Builds form fields from schema: [{name,label,type,options,full,step,value,render}] (render = custom HTML value builder for select) */
  const badgeRenderers = new Map();
  function formFields(fields, data = {}) {
    badgeRenderers.clear();
    return `<div class="form-grid">${fields.map((f) => {
      const v = data[f.name] ?? f.value ?? "";
      let input;
      if (f.type === "select") {
        const opts = f.options.map((o) => { const [val, lab] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(val)}" ${String(val) === String(v) ? "selected" : ""}>${esc(lab)}</option>`; }).join("");
        input = `<select name="${f.name}">${opts}</select>`;
        if (f.render) {
          input += `<div class="field-badge" data-badge-for="${f.name}">${f.render(v)}</div>`;
          badgeRenderers.set(f.name, f.render);
        }
      }
      else if (f.type === "textarea") input = `<textarea name="${f.name}" rows="2">${esc(v)}</textarea>`;
      else if (f.type === "checkbox") input = `<label style="text-transform:none;display:flex;gap:6px;align-items:center"><input type="checkbox" name="${f.name}" ${v === true || v === "true" ? "checked" : ""}/> ${esc(f.checkLabel || "Ya")}</label>`;
      else input = `<input name="${f.name}" type="${f.type || "text"}" ${f.step ? `step="${f.step}"` : ""} value="${esc(f.type === "date" ? fmtDate(v === "—" ? "" : v) : v)}" ${f.placeholder ? `placeholder="${esc(f.placeholder)}"` : ""}/>`;
      return `<div class="${f.full ? "full" : ""}"><label>${esc(f.label)}</label>${input}${f.hint ? `<div class="hint">${esc(f.hint)}</div>` : ""}</div>`;
    }).join("")}</div>`;
  }
  function readForm(root) {
    const out = {};
    $$("input,select,textarea", root).forEach((el) => {
      if (!el.name) return;
      if (el.type === "checkbox") out[el.name] = el.checked;
      else if (el.type === "radio") { if (el.checked) out[el.name] = el.value; }
      else out[el.name] = el.value;
    });
    return out;
  }

  // ---------- Status pills ----------
  async function refreshStatus() {
    try {
      const s = await api("/status");
      const db = s.db || {};
      const dbOk = db.mode === "postgresql";
      $("#dbPill").innerHTML = `<span class="dot ${dbOk ? "ok" : "warn"}"></span> ${dbOk ? `PostgreSQL · ${esc(db.database)}` : "Mode Preview (In-Memory)"}`;
      $("#dbPill").title = dbOk ? `Terhubung langsung ke ${db.host}` : "Belum terhubung ke PostgreSQL produksi. Atur di Master & Pengaturan → Koneksi.";
      const b = s.backup || {};
      const sheetCls = !b.configured ? "" : b.lastError ? "err" : b.pendingJobs > 0 ? "warn" : "ok";
      const sheetTxt = !b.configured ? "Sheets belum diatur" : b.lastError ? "Sheets error" : b.pendingJobs > 0 ? `Sync ${b.pendingJobs} antrian` : "Sheets tersinkron";
      $("#sheetPill").innerHTML = `<span class="dot ${sheetCls}"></span> ${sheetTxt}`;
      $("#sheetPill").title = b.lastError || (b.lastSyncedAt ? `Sinkron terakhir: ${new Date(b.lastSyncedAt).toLocaleString("id-ID")}` : "");

      const n = s.n8n || {};
      const nPill = $("#n8nPill");
      if (nPill) {
        const nCls = !n.enabled ? "" : n.lastError ? "err" : "ok";
        nPill.innerHTML = `<span class="dot ${nCls}"></span> ${n.enabled ? `n8n (${n.totalSent || 0})` : "n8n off"}`;
        nPill.title = n.lastError || (n.formUrl ? `Webhook: ${n.formUrl}` : "Webhook n8n belum diatur");
      }
      return s;
    } catch (_) { return null; }
  }

  // ---------- Navigation ----------
  function setMobileMenu(open) {
    const panel = $("#navPanel"), btn = $("#btnMenu"), scrim = $("#navScrim");
    if (!panel || !btn) return;
    panel.classList.toggle("open", open);
    btn.classList.toggle("open", open);
    btn.setAttribute("aria-expanded", String(open));
    if (scrim) scrim.classList.toggle("show", open);
  }
  const closeMobileMenu = () => setMobileMenu(false);

  function renderNav() {
    $("#navList").innerHTML = NAV.filter((n) => !n.topRightOnly && can(n.perm)).map((n) =>
      `<button class="nav-btn ${state.view === n.id ? "active" : ""}" data-nav="${n.id}">${n.icon} ${n.label}</button>`).join("");
    $$("[data-nav]").forEach((b) => b.onclick = () => navigate(b.dataset.nav));
    const setBtn = $("#btnSettingsTop");
    if (setBtn) {
      setBtn.classList.remove("hidden");
      setBtn.classList.toggle("active", state.view === "settings");
    }
    const setMenuBtn = $("#btnSettingsMenu");
    if (setMenuBtn) setMenuBtn.classList.toggle("active", state.view === "settings");
    const themeItem = $("#btnThemeMenu");
    if (themeItem) themeItem.classList.toggle("on", state.theme === "dark");
    const roleLabel = { owner: "Owner", finance: "Finance", advertiser: "Advertiser", cs: "CS / Admin" }[state.user.role];
    $("#userBadge").innerHTML = `<b>${esc(state.user.display_name || state.user.username)}</b><br><span class="hint">${roleLabel}</span>`;
  }

  let navSeq = 0;
  async function navigate(id) {
    const seq = ++navSeq;
    const stale = () => seq !== navSeq;
    const allowed = NAV.filter((n) => can(n.perm) || n.id === "settings");
    if (!allowed.find((n) => n.id === id)) id = allowed[0]?.id;
    state.view = id;
    localStorage.setItem("oda_view", id);
    renderNav();
    closeMobileMenu();
    const nav = NAV.find((n) => n.id === id);
    $("#pageTitle").textContent = nav ? nav.label : "";
    const root = $("#view");
    root.innerHTML = `<div class="hint" style="padding:30px;text-align:center"><span class="spinner" style="border-top-color:var(--gold)"></span> Memuat...</div>`;
    try {
      if (views[id]) await views[id](root, stale);
    } catch (e) {
      if (!stale()) root.innerHTML = `<div class="error-box">⚠ ${esc(e.message)}</div>`;
    }
    if (!stale()) refreshStatus();
  }

  // ---------- Auth ----------
  function showLogin() {
    $("#app").style.display = "none";
    $("#loginScreen").style.display = "flex";
    api("/health").then((h) => {
      if (h && h.dbMode && h.dbMode !== "postgresql") {
        $("#loginDbHint").innerHTML = "⚠️ Server berjalan dalam <b>Mode Preview</b> (database in-memory dengan data contoh). Login sebagai <b>owner</b> lalu hubungkan PostgreSQL di Master & Pengaturan.";
      }
    }).catch(() => {});
  }

  async function enterApp(user) {
    state.user = user;
    state.bootstrap = await api("/bootstrap");
    $("#loginScreen").style.display = "none";
    $("#app").style.display = "block";
    navigate(localStorage.getItem("oda_view") || "pnl");
  }

  function toggleTheme() {
    state.theme = state.theme === "light" ? "dark" : "light";
    localStorage.setItem("oda_theme", state.theme);
    document.documentElement.setAttribute("data-theme", state.theme);
    const themeItem = $("#btnThemeMenu");
    if (themeItem) themeItem.classList.toggle("on", state.theme === "dark");
    if (typeof ODA.onThemeChange === "function") ODA.onThemeChange();
  }

  async function doLogout() {
    await api("/auth/logout", { method: "POST" }).catch(() => {});
    state.user = null;
    closeMobileMenu();
    showLogin();
  }

  function bindGlobal() {
    document.documentElement.setAttribute("data-theme", state.theme);
    $("#btnTheme").onclick = toggleTheme;
    $("#btnThemeMenu").onclick = toggleTheme;
    $("#btnMenu").onclick = () => {
      const panel = $("#navPanel");
      setMobileMenu(panel ? !panel.classList.contains("open") : false);
    };
    $("#navScrim").onclick = closeMobileMenu;
    $("#btnSettingsMenu").onclick = () => navigate("settings");
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMobileMenu(); });
    document.addEventListener("click", (e) => {
      const panel = $("#navPanel"), btn = $("#btnMenu");
      if (panel && panel.classList.contains("open") && !panel.contains(e.target) && (!btn || !btn.contains(e.target))) closeMobileMenu();
    });
    $("#modalClose").onclick = closeModal;
    $("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });

    const presetEl = $("#datePreset");
    presetEl.value = state.preset;
    const syncCustom = () => {
      const custom = state.preset === "custom";
      $("#dateSince").classList.toggle("hidden", !custom);
      $("#dateUntil").classList.toggle("hidden", !custom);
      if (custom) { $("#dateSince").value = state.since || today(); $("#dateUntil").value = state.until || today(); }
    };
    syncCustom();
    presetEl.onchange = () => { state.preset = presetEl.value; localStorage.setItem("oda_preset", state.preset); syncCustom(); if (state.preset !== "custom") navigate(state.view); };
    $("#dateSince").onchange = () => { state.since = $("#dateSince").value; navigate(state.view); };
    $("#dateUntil").onchange = () => { state.until = $("#dateUntil").value; navigate(state.view); };
    $("#btnRefresh").onclick = () => navigate(state.view);

    // ---------- Login UI: tab OTP Telegram (default) / Password ----------
    const loginForm = $("#loginForm");
    const setLoginMode = (mode) => {
      loginForm.dataset.mode = mode;
      $$(".lg-tab", loginForm).forEach((t) => t.classList.toggle("active", t.dataset.lgMode === mode));
      $$(".lg-panel", loginForm).forEach((p) => p.classList.toggle("active", p.dataset.lgPanel === mode));
      $("#loginMsg").innerHTML = "";
      setTimeout(() => (mode === "otp" ? $("#loginOtp") : $("#loginPass")).focus(), 60);
    };
    $$(".lg-tab", loginForm).forEach((t) => t.onclick = () => setLoginMode(t.dataset.lgMode));
    setLoginMode("otp");
    $("#loginUser").focus();

    $("#btnTogglePass").onclick = () => {
      const p = $("#loginPass");
      const show = p.type === "password";
      p.type = show ? "text" : "password";
      $("#btnTogglePass").textContent = show ? "🙈" : "👁️";
    };
    $("#loginOtp").oninput = (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 6); };

    const shakeLogin = () => {
      loginForm.classList.remove("shake");
      void loginForm.offsetWidth;
      loginForm.classList.add("shake");
    };

    $("#loginForm").onsubmit = async (e) => {
      e.preventDefault();
      $("#loginMsg").innerHTML = "";
      const mode = loginForm.dataset.mode;
      const body = { username: $("#loginUser").value };
      if (mode === "otp") {
        if (!$("#loginOtp").value.trim()) {
          $("#loginMsg").innerHTML = `<div class="error-box">⚠ Masukkan kode OTP 6 digit dari Telegram (klik "Kirim OTP" terlebih dahulu).</div>`;
          shakeLogin();
          return;
        }
        body.otp = $("#loginOtp").value;
      } else {
        body.password = $("#loginPass").value;
      }
      await withBtn($("#btnLogin"), async () => {
        try {
          const r = await api("/auth/login", { method: "POST", body });
          $("#loginPass").value = ""; $("#loginOtp").value = "";
          await enterApp(r.user);
        } catch (err) {
          $("#loginMsg").innerHTML = `<div class="error-box">⚠ ${esc(err.message)}</div>`;
          shakeLogin();
          throw err;
        }
      }, "Masuk...").catch(() => {});
    };

    let otpCooldownTimer = null;
    const startOtpCooldown = (secs = 60) => {
      const btn = $("#btnRequestOtp");
      let left = secs;
      btn.disabled = true;
      clearInterval(otpCooldownTimer);
      const tick = () => {
        if (left <= 0) {
          clearInterval(otpCooldownTimer);
          btn.disabled = false;
          btn.innerHTML = "📨 Kirim Ulang";
          return;
        }
        btn.innerHTML = `⏳ ${left}s`;
        left -= 1;
      };
      tick();
      otpCooldownTimer = setInterval(tick, 1000);
    };

    $("#btnRequestOtp").onclick = async () => {
      if (!$("#loginUser").value.trim()) {
        $("#loginMsg").innerHTML = `<div class="error-box">⚠ Isi username terlebih dahulu.</div>`;
        shakeLogin();
        $("#loginUser").focus();
        return;
      }
      const btn = $("#btnRequestOtp");
      const orig = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = `<span class="spinner" style="border-top-color:var(--teal)"></span>`;
      try {
        const r = await api("/auth/request-otp", { method: "POST", body: { username: $("#loginUser").value } });
        $("#loginMsg").innerHTML = `<div class="success-box">✅ ${esc(r.message)}</div>`;
        startOtpCooldown(60);
        $("#loginOtp").focus();
      } catch (err) {
        btn.disabled = false;
        btn.innerHTML = orig;
        $("#loginMsg").innerHTML = `<div class="error-box">⚠ ${esc(err.message)}</div>`;
        shakeLogin();
      }
    };
    $("#btnLogout").onclick = doLogout;
    $("#btnLogoutMenu").onclick = doLogout;
    $("#btnSettingsTop").onclick = () => navigate("settings");
    setInterval(() => { if (state.user) refreshStatus(); }, 15000);
  }

  async function boot() {
    bindGlobal();
    try {
      const r = await api("/auth/me");
      await enterApp(r.user);
    } catch (_) {
      showLogin();
    }
  }

  return {
    state, views, api, toast, withBtn, openModal, closeModal, confirmDialog, formFields, readForm,
    resolveRange, rangeQS, navigate, refreshStatus, can, boot,
    h: { $, $$, esc, num, rp, pct, fmtDate, today, signClass, finBadge, delivBadge, CHANNEL_LABEL, channelBadge }
  };
})();
