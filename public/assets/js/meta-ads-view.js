/* Live Meta Ads Manager — 100% Parity with Meta Dashboard.html + Finance Attribution & Sync */
(function () {
  const { api, h, rangeQS, withBtn, toast, openModal, closeModal } = ODA;
  const { $, $$, esc, rp, pct } = h;

  const OPTIONAL_METRICS = [
    { field: "impressions", label: "Impressions", icon: "👁", fmt: (v) => Math.round(v || 0).toLocaleString("id-ID") },
    { field: "cpm", label: "CPM", icon: "📊", fmt: rp },
    { field: "reach", label: "Reach", icon: "🧑‍🤝‍🧑", fmt: (v) => Math.round(v || 0).toLocaleString("id-ID") },
    { field: "clicks", label: "Clicks (All)", icon: "🖱", fmt: (v) => Math.round(v || 0).toLocaleString("id-ID") },
    { field: "linkClicks", label: "Link Clicks", icon: "🔗", fmt: (v) => Math.round(v || 0).toLocaleString("id-ID") },
    { field: "ctr", label: "CTR", icon: "📈", fmt: pct },
    { field: "cpc", label: "CPC", icon: "💳", fmt: rp },
    { field: "frequency", label: "Frequency", icon: "🔁", fmt: (v) => Number(v || 0).toFixed(2) },
    { field: "landingPageViews", label: "Landing Page Views", icon: "📄", fmt: (v) => Math.round(v || 0).toLocaleString("id-ID") },
    { field: "addToCart", label: "Add to Cart", icon: "🛒", fmt: (v) => Math.round(v || 0).toLocaleString("id-ID") },
    { field: "addPaymentInfo", label: "Add Payment Info", icon: "💳", fmt: (v) => Math.round(v || 0).toLocaleString("id-ID") },
    { field: "lpvRatio", label: "Rasio LPV", icon: "🌐", fmt: pct },
    { field: "convRatio", label: "Rasio Konversi", icon: "💳", fmt: pct },
    { field: "roas", label: "ROAS", icon: "🚀", fmt: (v) => (v === null || v === undefined ? "—" : Number(v).toFixed(2) + "x") }
  ];

  const DEFAULT_VIS = { impressions: true, cpm: true, reach: true, clicks: true, linkClicks: false, ctr: true, cpc: true, frequency: true, landingPageViews: false, addToCart: false, addPaymentInfo: false, lpvRatio: true, convRatio: true, roas: true };

  const mState = {
    selectedAccounts: JSON.parse(localStorage.getItem("oda_meta_accounts") || "[]"),
    resultActionType: localStorage.getItem("oda_meta_event") || "add_payment_info",
    statusFilter: localStorage.getItem("oda_meta_filter") || "spending",
    visibleCols: { ...DEFAULT_VIS, ...JSON.parse(localStorage.getItem("oda_meta_cols") || "{}") },
    refreshSec: Number(localStorage.getItem("oda_meta_refresh") || "0"),
    sortField: "spend",
    sortDir: "desc",
    expandedIds: new Set(),
    showBilling: false,
    chartDays: 30,
    chartMetrics: ["spend", "conversions"],
    chartInst: null,
    refreshTimer: null,
    countdownTimer: null,
    secondsLeft: 0,
    data: null
  };

  function savePrefs() {
    localStorage.setItem("oda_meta_accounts", JSON.stringify(mState.selectedAccounts));
    localStorage.setItem("oda_meta_event", mState.resultActionType);
    localStorage.setItem("oda_meta_filter", mState.statusFilter);
    localStorage.setItem("oda_meta_cols", JSON.stringify(mState.visibleCols));
    localStorage.setItem("oda_meta_refresh", String(mState.refreshSec));
  }

  function friendlyEvent(type) {
    const m = {
      purchase: "Pembelian (Purchase)", omni_purchase: "Pembelian (Purchase)", "offsite_conversion.fb_pixel_purchase": "Pembelian (Pixel)",
      lead: "Prospek (Lead)", add_payment_info: "Info Pembayaran", add_to_cart: "Add to Cart",
      initiate_checkout: "Mulai Checkout", landing_page_view: "Landing Page View", link_click: "Klik Tautan"
    };
    return m[type] || String(type || "").replace(/_/g, " ").replace(/\./g, " · ");
  }

  function recomputeResults(campaigns) {
    const type = mState.resultActionType;
    const prio = ["add_payment_info", "purchase", "offsite_conversion.fb_pixel_purchase", "lead", "complete_registration"];
    campaigns.forEach((c) => {
      const actions = c.rawActions || [];
      let res = 0;
      if (type === "__auto__") {
        for (const k of prio) { const f = actions.find((a) => a.action_type === k); if (f) { res = Number(f.value) || 0; break; } }
      } else {
        const f = actions.find((a) => a.action_type === type);
        if (f) res = Number(f.value) || 0;
      }
      c.conversions = res;
      c.costPerResult = res > 0 ? c.spend / res : null;
    });
  }

  function clearTimers() {
    clearInterval(mState.refreshTimer);
    clearInterval(mState.countdownTimer);
  }

  ODA.views.meta = async function (root) {
    clearTimers();
    const accQs = mState.selectedAccounts.length ? `&accounts=${encodeURIComponent(mState.selectedAccounts.join(","))}` : "";
    const data = await api(`/meta/live?${rangeQS()}${accQs}`);

    if (!data.configured) {
      root.innerHTML = `<div class="card panel">
        <div class="section-title" style="margin-top:0">📡 Live Meta Ads Manager</div>
        <div class="error-box">⚠️ ${esc(data.message || "META_ACCESS_TOKEN belum diisi.")}</div>
        <p class="hint">Atur <b>Meta Access Token</b> di menu <b>Master &amp; Pengaturan → 🔌 Koneksi &amp; Kredensial</b>.</p>
      </div>`;
      return;
    }

    mState.data = data;
    recomputeResults(data.campaigns || []);
    const updatedAt = new Date().toLocaleTimeString("id-ID");

    root.innerHTML = `
      <div class="card panel" style="margin-bottom:16px;padding:12px 16px">
        <div style="display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between;align-items:center">
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
            <select id="metaEventPicker" style="width:auto" title="Event Pixel Hasil">
              <option value="__auto__" ${mState.resultActionType === "__auto__" ? "selected" : ""}>Otomatis (deteksi umum)</option>
              <option value="add_payment_info" ${mState.resultActionType === "add_payment_info" ? "selected" : ""}>Info Pembayaran</option>
              ${(data.availableEvents || []).filter((e) => e !== "add_payment_info").map((ev) => `<option value="${esc(ev)}" ${mState.resultActionType === ev ? "selected" : ""}>${esc(friendlyEvent(ev))}</option>`).join("")}
            </select>
            <select id="metaRefreshSel" style="width:auto" title="Auto-Refresh">
              <option value="0" ${mState.refreshSec === 0 ? "selected" : ""}>Manual</option>
              <option value="30" ${mState.refreshSec === 30 ? "selected" : ""}>30s</option>
              <option value="60" ${mState.refreshSec === 60 ? "selected" : ""}>1m</option>
              <option value="300" ${mState.refreshSec === 300 ? "selected" : ""}>5m</option>
            </select>
            <span class="hint mono" id="metaCountdown">${mState.refreshSec > 0 ? mState.refreshSec + "s" : "manual"}</span>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
            <button class="btn btn-secondary" id="btnMetaConfig" style="padding:7px 12px">🗂 Akun &amp; Metrik</button>
            <button class="btn btn-secondary" id="btnToggleBill" style="padding:7px 12px">🧾 ${mState.showBilling ? "Sembunyikan Tagihan" : "Tagihan Siklus Tgl 9"}</button>
            <label style="display:inline-flex;align-items:center;gap:6px;margin:0;padding:5px 10px;border:1px solid var(--border);border-radius:10px;background:var(--sub);cursor:pointer;text-transform:none;font-family:'Inter';font-size:12px;font-weight:600" title="Auto-Update spend Meta ke Biaya Iklan & Finance">
              <span class="toggle-switch"><input type="checkbox" id="metaLiveAutoSync" ${localStorage.getItem("oda_meta_auto_sync") === "true" ? "checked" : ""} /><span class="toggle-slider"></span></span>
              Auto-Sync
            </label>
            <button class="btn btn-primary btn-shimmer" id="btnSyncMeta" style="padding:7px 14px">🔄 Sinkron Spend (+${data.ppnPct}% PPN)</button>
          </div>
        </div>
      </div>

      <div id="metaHeroMount"></div>

      <!-- GRAFIK PERBANDINGAN PERFORMA (0-100% NORMALISASI) -->
      <div class="section card panel">
        <div class="section-title" style="margin-top:0">
          <span>📈 Grafik Perbandingan Performa (Normalisasi 0–100%)</span>
          <div style="display:flex;gap:8px;align-items:center">
            <input type="number" id="metaChartDays" value="${mState.chartDays}" min="1" max="90" style="width:72px;padding:6px 8px" />
            <span class="hint">Hari</span>
            <button class="btn btn-primary" id="btnLoadChart" style="padding:6px 14px">Muat Grafik</button>
          </div>
        </div>
        <div class="filter-row" id="metaChartChecks" style="padding:10px;background:var(--sub);border:1px solid var(--border);border-radius:10px">
          ${[
            ["spend", "Spend"], ["conversions", "Hasil"], ["ctr", "CTR"], ["cpm", "CPM"],
            ["cpc", "CPC"], ["impressions", "Impressions"], ["linkClicks", "Clicks Link"],
            ["lpvRatio", "Rasio LPV"], ["convRatio", "Rasio Konversi"]
          ].map(([k, l]) => `<label style="display:inline-flex;align-items:center;gap:5px;margin:0;text-transform:none;font-family:'Inter';cursor:pointer"><input type="checkbox" value="${k}" ${mState.chartMetrics.includes(k) ? "checked" : ""} /> ${l}</label>`).join("")}
        </div>
        <div class="chart-box" style="height:270px"><canvas id="metaPerfChart"></canvas></div>
      </div>

      <!-- TAGIHAN IKLAN SIKLUS TGL 9 (COLLAPSIBLE) -->
      <div id="metaBillingMount" class="${mState.showBilling ? "" : "hidden"}"></div>

      <!-- 14 KARTU MINI EFISIENSI -->
      <div class="section">
        <div class="section-title"><span>⚡ Efisiensi &amp; Rasio Konversi</span><span class="hint">Klik kartu untuk urutkan tabel</span></div>
        <div class="mini-grid" id="metaMiniMount"></div>
      </div>

      <!-- FILTER CHIP & TABEL CAMPAIGN -->
      <div class="section">
        <div class="filter-row" id="metaFilterBar"></div>
        <div class="table-wrap" id="metaTableMount"></div>
      </div>`;

    const renderBody = () => {
      renderHero($("#metaHeroMount", root), data, updatedAt);
      renderBilling($("#metaBillingMount", root), data);
      renderMiniGrid($("#metaMiniMount", root), data.campaigns || [], renderBody);
      renderFilterBar($("#metaFilterBar", root), renderBody);
      renderCampaignTable($("#metaTableMount", root), data, renderBody);
    };

    renderBody();
    loadDailyChart(root);

    // Wiring controls
    $("#metaEventPicker", root).onchange = (e) => {
      mState.resultActionType = e.target.value; savePrefs();
      recomputeResults(data.campaigns || []); renderBody(); loadDailyChart(root);
    };
    $("#metaRefreshSel", root).onchange = (e) => {
      mState.refreshSec = Number(e.target.value); savePrefs(); setupAutoRefresh(root);
    };
    $("#btnToggleBill", root).onclick = () => {
      mState.showBilling = !mState.showBilling;
      $("#metaBillingMount", root).classList.toggle("hidden", !mState.showBilling);
      $("#btnToggleBill", root).textContent = mState.showBilling ? "🧾 Sembunyikan Tagihan" : "🧾 Tagihan Siklus Tgl 9";
    };
    $("#btnLoadChart", root).onclick = () => {
      mState.chartDays = Number($("#metaChartDays", root).value) || 30;
      mState.chartMetrics = $$("#metaChartChecks input:checked", root).map((cb) => cb.value);
      loadDailyChart(root);
    };
    $("#btnMetaConfig", root).onclick = () => openMetaConfigModal(root);
    const liveAutoCb = $("#metaLiveAutoSync", root);
    if (liveAutoCb) {
      liveAutoCb.onchange = () => {
        localStorage.setItem("oda_meta_auto_sync", String(liveAutoCb.checked));
        toast(`Auto-Update Spend Meta ke Biaya Iklan: ${liveAutoCb.checked ? "ON" : "OFF"}.`);
        if (liveAutoCb.checked) {
          api("/meta/sync-spend", { method: "POST", body: { ...ODA.resolveRange(), accountIds: mState.selectedAccounts } }).catch(() => {});
        }
      };
    }
    if (localStorage.getItem("oda_meta_auto_sync") === "true") {
      api("/meta/sync-spend", { method: "POST", body: { ...ODA.resolveRange(), accountIds: mState.selectedAccounts } }).catch(() => {});
    }
    $("#btnSyncMeta", root).onclick = (e) => withBtn(e.currentTarget, async () => {
      const r = await api("/meta/sync-spend", { method: "POST", body: { ...ODA.resolveRange(), accountIds: mState.selectedAccounts } });
      toast(`${r.syncedCount} baris spend Meta (+${r.taxPct}% PPN) disinkronkan ke PostgreSQL & Sheets.`);
    }, "Menyinkronkan...").catch(() => {});

    setupAutoRefresh(root);
  };

  function setupAutoRefresh(root) {
    clearTimers();
    if (mState.refreshSec > 0) {
      mState.secondsLeft = mState.refreshSec;
      mState.refreshTimer = setInterval(() => { if (ODA.state.view === "meta") ODA.views.meta(root); else clearTimers(); }, mState.refreshSec * 1000);
      mState.countdownTimer = setInterval(() => {
        if (ODA.state.view !== "meta") { clearTimers(); return; }
        mState.secondsLeft = mState.secondsLeft > 0 ? mState.secondsLeft - 1 : mState.refreshSec;
        const el = $("#metaCountdown", root);
        if (el) el.textContent = `${mState.secondsLeft}s`;
      }, 1000);
    } else {
      const el = $("#metaCountdown", root);
      if (el) el.textContent = "manual";
    }
  }

  function renderHero(mount, data, updatedAt) {
    const camps = data.campaigns || [];
    const totalSpend = camps.reduce((s, c) => s + (c.spend || 0), 0);
    const totalSpendTax = camps.reduce((s, c) => s + (c.spendWithTax || 0), 0);
    const totalConv = camps.reduce((s, c) => s + (c.conversions || 0), 0);
    const activeCnt = camps.filter((c) => c.status === "ACTIVE").length;
    const roasCamps = camps.filter((c) => c.roas !== null);
    const blendedRoas = roasCamps.length ? camps.reduce((s, c) => s + (c.roas || 0) * c.spend, 0) / (totalSpend || 1) : null;

    mount.innerHTML = `<div class="grid g-4">
      <div class="card kpi" style="grid-column:span 2;border-color:var(--gold)">
        <div class="kpi-label" style="display:flex;justify-content:space-between">
          <span>Total Spend (${data.accountsInfo.map((a) => esc(a.name)).join(", ")})</span>
          <span class="pos">● LIVE · ${activeCnt} aktif</span>
        </div>
        <div class="kpi-value gold" style="font-size:28px">${rp(totalSpend)}</div>
        <div class="kpi-sub">Inc. PPN ${data.ppnPct}%: <b>${rp(totalSpendTax)}</b> · Diperbarui ${updatedAt}</div>
      </div>
      <div class="card kpi" data-sort-hero="conversions" style="cursor:pointer">
        <div class="kpi-label">🎯 Hasil</div>
        <div class="kpi-value">${Math.round(totalConv).toLocaleString("id-ID")}</div>
        <div class="kpi-sub ${blendedRoas !== null && blendedRoas < 1 ? "neg" : "pos"}">${blendedRoas !== null ? `Blended ROAS ${blendedRoas.toFixed(2)}x` : "ROAS tidak tersedia"}</div>
      </div>
      <div class="card kpi" data-sort-hero="costPerResult" style="cursor:pointer">
        <div class="kpi-label">💵 Biaya / Hasil</div>
        <div class="kpi-value">${totalConv > 0 ? rp(totalSpend / totalConv) : "—"}</div>
        <div class="kpi-sub">Spend ÷ Hasil</div>
      </div>
    </div>`;
  }

  function renderBilling(mount, data) {
    const bills = data.billing || [];
    const totSiklus = bills.reduce((s, b) => s + b.spendSiklus, 0);
    const totEst = bills.reduce((s, b) => s + b.estimasiTagihan, 0);
    const totPaid = bills.reduce((s, b) => s + b.sudahDibayar, 0);
    const dates = bills[0]?.tanggalSiklus;

    mount.innerHTML = `<div class="section card panel">
      <div class="section-title" style="margin-top:0">🧾 Tagihan Iklan (Live Estimasi — Siklus Tanggal 9)</div>
      <div class="grid g-4">
        <div><div class="kpi-label">Total Dibelanjakan (Siklus)</div><div class="kpi-value gold">${rp(totSiklus)}</div></div>
        <div><div class="kpi-label">Estimasi Tagihan Berjalan</div><div class="kpi-value">${rp(totEst)}</div></div>
        <div><div class="kpi-label">Total Terbayar / Lunas</div><div class="kpi-value pos">${rp(totPaid)}</div></div>
        <div><div class="kpi-label">Jumlah Akun</div><div class="kpi-value">${bills.length}</div></div>
      </div>
      ${dates ? `<div class="success-box" style="margin-top:14px">💳 Siklus dihitung dari <b>${dates.since}</b> s/d hari ini. Limit penagihan otomatis Meta: <b>Rp12.500.000</b>.</div>` : ""}
      ${bills.length > 1 ? `<div class="mini-list" style="margin-top:10px">${bills.map((b) => `<div class="mini-row"><span>${esc(b.name)}</span><b>Siklus: ${rp(b.spendSiklus)} · Berjalan: ${rp(b.estimasiTagihan)}</b></div>`).join("")}</div>` : ""}
    </div>`;
  }

  function renderMiniGrid(mount, camps, onSort) {
    const t = camps.reduce((a, c) => {
      a.spend += c.spend; a.impressions += c.impressions; a.reach += c.reach; a.clicks += c.clicks;
      a.linkClicks += c.linkClicks || 0; a.landingPageViews += c.landingPageViews || 0;
      a.addToCart += c.addToCart || 0; a.addPaymentInfo += c.addPaymentInfo || 0;
      return a;
    }, { spend: 0, impressions: 0, reach: 0, clicks: 0, linkClicks: 0, landingPageViews: 0, addToCart: 0, addPaymentInfo: 0 });
    const roasVals = camps.filter((c) => c.roas !== null);
    const vals = {
      impressions: t.impressions, clicks: t.clicks, reach: t.reach, addToCart: t.addToCart,
      linkClicks: t.linkClicks, landingPageViews: t.landingPageViews, addPaymentInfo: t.addPaymentInfo,
      cpm: t.impressions > 0 ? (t.spend / t.impressions) * 1000 : 0,
      ctr: t.impressions > 0 ? (t.clicks / t.impressions) * 100 : 0,
      cpc: t.clicks > 0 ? t.spend / t.clicks : 0,
      frequency: t.reach > 0 ? t.impressions / t.reach : 0,
      lpvRatio: t.linkClicks > 0 ? (t.landingPageViews / t.linkClicks) * 100 : null,
      convRatio: t.landingPageViews > 0 ? (t.addPaymentInfo / t.landingPageViews) * 100 : null,
      roas: roasVals.length ? camps.reduce((s, c) => s + (c.roas || 0) * c.spend, 0) / (t.spend || 1) : null
    };

    mount.innerHTML = OPTIONAL_METRICS.filter((m) => mState.visibleCols[m.field]).map((m) =>
      `<div class="mini-card ${mState.sortField === m.field ? "active" : ""}" data-msort="${m.field}">
        <span class="mini-label">${m.icon} ${m.label}</span>
        <div class="mini-value">${vals[m.field] === null ? "—" : m.fmt(vals[m.field])}</div>
      </div>`
    ).join("");
    $$("[data-msort]", mount).forEach((el) => el.onclick = () => {
      const f = el.dataset.msort;
      mState.sortDir = mState.sortField === f && mState.sortDir === "desc" ? "asc" : "desc";
      mState.sortField = f;
      onSort();
    });
  }

  function renderFilterBar(mount, onChange) {
    const chips = [["all", "Semua"], ["active", "Aktif"], ["paused", "Nonaktif"], ["spending", "Spending"], ["no_spend", "Tanpa Spend"]];
    mount.innerHTML = `<span class="hint">Filter:</span>` + chips.map(([id, lab]) =>
      `<button type="button" class="filter-chip ${mState.statusFilter === id ? "active" : ""}" data-mf="${id}">${lab}</button>`
    ).join("");
    $$("[data-mf]", mount).forEach((b) => b.onclick = () => { mState.statusFilter = b.dataset.mf; savePrefs(); onChange(); });
  }

  function renderCampaignTable(mount, data, onUpdate) {
    let list = [...(data.campaigns || [])];
    if (mState.statusFilter === "active") list = list.filter((c) => c.status === "ACTIVE");
    else if (mState.statusFilter === "paused") list = list.filter((c) => c.status === "PAUSED" || c.status === "CAMPAIGN_PAUSED");
    else if (mState.statusFilter === "spending") list = list.filter((c) => c.spend > 0);
    else if (mState.statusFilter === "no_spend") list = list.filter((c) => c.spend === 0);

    list.sort((a, b) => {
      let av = a[mState.sortField], bv = b[mState.sortField];
      if (typeof av === "string") return mState.sortDir === "asc" ? av.localeCompare(bv || "") : (bv || "").localeCompare(av);
      av = av ?? -Infinity; bv = bv ?? -Infinity;
      return mState.sortDir === "asc" ? av - bv : bv - av;
    });

    const maxSpend = Math.max(1, ...list.map((c) => c.spend));
    const visOpt = OPTIONAL_METRICS.filter((m) => mState.visibleCols[m.field]);
    const thSort = (field, label, align = "r") =>
      `<th class="${align}" style="cursor:pointer" data-thsort="${field}">${label}${mState.sortField === field ? (mState.sortDir === "asc" ? " ▲" : " ▼") : ""}</th>`;

    mount.innerHTML = `<table>
      <thead><tr>
        <th>ON/OFF</th>${thSort("name", "Campaign", "")}<th>Status</th><th>Target Channel</th>
        ${thSort("spend", "Spend")}${thSort("spendWithTax", "Spend+PPN")}${thSort("budget", "Anggaran")}
        ${thSort("conversions", "Hasil")}${thSort("costPerResult", "Biaya/Hasil")}
        ${visOpt.map((m) => thSort(m.field, m.label)).join("")}
      </tr></thead>
      <tbody>${list.map((c) => {
        const isActive = c.status === "ACTIVE";
        const exp = mState.expandedIds.has(c.id);
        const adsets = c.adsets || [];
        let html = `<tr>
          <td><label class="toggle-switch"><input type="checkbox" data-tog="${c.id}" ${isActive ? "checked" : ""} /><span class="toggle-slider"></span></label></td>
          <td class="wrap">
            <button type="button" class="expand-btn" data-exp="${c.id}">${exp ? "▾" : "▸"}</button>
            <b>${esc(c.name)}</b>
            <div class="bar-bg"><div class="bar-fill" style="width:${(c.spend / maxSpend) * 100}%"></div></div>
          </td>
          <td><span class="badge ${isActive ? "b-settled" : "b-ch"}">${isActive ? "AKTIF" : esc(c.status)}</span></td>
          <td><select data-ch="${c.id}" style="width:auto;padding:4px 8px">
            <option value="WHATSAPP" ${c.targetChannel === "WHATSAPP" ? "selected" : ""}>WhatsApp (LPWA)</option>
            <option value="SHOPEE" ${c.targetChannel === "SHOPEE" ? "selected" : ""}>Shopee (CPAS/LP)</option>
            <option value="TIKTOK" ${c.targetChannel === "TIKTOK" ? "selected" : ""}>TikTok Shop</option>
            <option value="OTHER" ${c.targetChannel === "OTHER" ? "selected" : ""}>Lainnya</option>
          </select></td>
          <td class="r gold"><b>${rp(c.spend)}</b></td>
          <td class="r">${rp(c.spendWithTax)}</td>
          <td class="r">${c.budget > 0 ? rp(c.budget) : "—"}</td>
          <td class="r"><b>${Math.round(c.conversions).toLocaleString("id-ID")}</b></td>
          <td class="r">${c.costPerResult !== null ? rp(c.costPerResult) : "—"}</td>
          ${visOpt.map((m) => `<td class="r">${c[m.field] === null || c[m.field] === undefined ? "—" : m.fmt(c[m.field])}</td>`).join("")}
        </tr>`;

        if (exp) {
          const span = 8 + visOpt.length;
          html += adsets.length
            ? adsets.map((as) => `<tr class="adset-row">
                <td><label class="toggle-switch"><input type="checkbox" data-tog-adset="${as.id}" ${as.status === "ACTIVE" ? "checked" : ""} /><span class="toggle-slider"></span></label></td>
                <td colspan="${span - 1}" class="wrap" style="padding-left:28px">↳ ${esc(as.name)}</td>
                <td class="r"><span class="badge ${as.status === "ACTIVE" ? "b-settled" : "b-ch"}">${esc(as.status)}</span></td>
              </tr>`).join("")
            : `<tr class="adset-row"><td colspan="${span + 1}" style="text-align:center">Tidak ada AdSet di campaign ini.</td></tr>`;
        }
        return html;
      }).join("") || `<tr><td colspan="${9 + visOpt.length}" style="text-align:center;padding:24px" class="hint">Tidak ada campaign untuk filter ini.</td></tr>`}</tbody>
    </table>`;

    $$("[data-thsort]", mount).forEach((th) => th.onclick = () => {
      const f = th.dataset.thsort;
      mState.sortDir = mState.sortField === f && mState.sortDir === "desc" ? "asc" : "desc";
      mState.sortField = f; onUpdate();
    });
    $$("[data-exp]", mount).forEach((b) => b.onclick = () => {
      if (mState.expandedIds.has(b.dataset.exp)) mState.expandedIds.delete(b.dataset.exp);
      else mState.expandedIds.add(b.dataset.exp);
      onUpdate();
    });
    $$("[data-tog]", mount).forEach((cb) => cb.onchange = async () => {
      try {
        await api("/meta/toggle", { method: "POST", body: { entityId: cb.dataset.tog, newStatus: cb.checked ? "ACTIVE" : "PAUSED" } });
        toast(`Campaign ${cb.checked ? "diaktifkan" : "dinonaktifkan"}.`);
      } catch (e) { cb.checked = !cb.checked; toast(e.message, "err"); }
    });
    $$("[data-tog-adset]", mount).forEach((cb) => cb.onchange = async () => {
      try {
        await api("/meta/toggle", { method: "POST", body: { entityId: cb.dataset.togAdset, newStatus: cb.checked ? "ACTIVE" : "PAUSED" } });
        toast(`AdSet ${cb.checked ? "diaktifkan" : "dinonaktifkan"}.`);
      } catch (e) { cb.checked = !cb.checked; toast(e.message, "err"); }
    });
    $$("[data-ch]", mount).forEach((sel) => sel.onchange = async () => {
      await api("/meta/campaign-channel", { method: "PUT", body: { campaignId: sel.dataset.ch, targetChannel: sel.value } });
      toast("Pemetaan channel campaign disimpan.");
    });
  }

  async function loadDailyChart(root) {
    try {
      const accQs = mState.selectedAccounts.length ? `&accounts=${encodeURIComponent(mState.selectedAccounts.join(","))}` : "";
      const res = await api(`/meta/daily-chart?days=${mState.chartDays}&resultActionType=${encodeURIComponent(mState.resultActionType)}${accQs}`);
      if (!res.configured) return;
      const dates = res.dates || [];
      const labels = dates.map((d) => { const p = d.split("-"); return `${p[2]}/${p[1]}`; });
      const colors = { spend: "#D4A15C", conversions: "#4FBDBA", ctr: "#E2725B", cpm: "#A5569A", cpc: "#457B9D", impressions: "#81B29A", linkClicks: "#F4A261", lpvRatio: "#E76F51", convRatio: "#38A3A5" };
      const titles = { spend: "Spend", conversions: "Hasil", ctr: "CTR (%)", cpm: "CPM", cpc: "CPC", impressions: "Impressions", linkClicks: "Clicks Link", lpvRatio: "Rasio LPV (%)", convRatio: "Rasio Konversi (%)" };

      const datasets = mState.chartMetrics.map((m) => {
        const raw = dates.map((d) => {
          const it = res.dailyAgg[d];
          if (m === "spend") return it.spend;
          if (m === "conversions") return it.conversions;
          if (m === "ctr") return it.impressions > 0 ? (it.clicks / it.impressions) * 100 : 0;
          if (m === "cpm") return it.impressions > 0 ? (it.spend / it.impressions) * 1000 : 0;
          if (m === "cpc") return it.clicks > 0 ? it.spend / it.clicks : 0;
          if (m === "impressions") return it.impressions;
          if (m === "linkClicks") return it.linkClicks;
          if (m === "lpvRatio") return it.linkClicks > 0 ? (it.landingPageViews / it.linkClicks) * 100 : 0;
          if (m === "convRatio") return it.landingPageViews > 0 ? (it.addPaymentInfo / it.landingPageViews) * 100 : 0;
          return 0;
        });
        const maxV = Math.max(1, ...raw);
        return { label: titles[m], data: raw.map((v) => (v / maxV) * 100), raw, mType: m, borderColor: colors[m] || "#D4A15C", backgroundColor: "transparent", borderWidth: 2, tension: 0.2, pointRadius: 2.5 };
      });

      const ctx = $("#metaPerfChart", root);
      if (!ctx || typeof Chart === "undefined") return;
      if (mState.chartInst) mState.chartInst.destroy();
      const css = getComputedStyle(document.documentElement);
      const text = css.getPropertyValue("--muted").trim();
      const grid = css.getPropertyValue("--border").trim();
      mState.chartInst = new Chart(ctx, {
        type: "line",
        data: { labels, datasets },
        options: {
          responsive: true, maintainAspectRatio: false,
          plugins: {
            legend: { labels: { color: text, font: { size: 11 } } },
            tooltip: {
              mode: "index", intersect: false,
              callbacks: {
                label: (c) => {
                  const v = c.dataset.raw[c.dataIndex];
                  const t = c.dataset.mType;
                  const f = ["spend", "cpm", "cpc"].includes(t) ? rp(v) : (["ctr", "lpvRatio", "convRatio"].includes(t) ? pct(v) : Math.round(v).toLocaleString("id-ID"));
                  return `${c.dataset.label}: ${f}`;
                }
              }
            }
          },
          scales: {
            x: { ticks: { color: text }, grid: { color: grid } },
            y: { ticks: { color: text, callback: (v) => v + "%" }, grid: { color: grid } }
          }
        }
      });
    } catch (_) {}
  }

  async function openMetaConfigModal(root) {
    openModal("🗂 Pilih Akun Iklan & Kolom Metrik", `<div class="hint">Memuat daftar akun iklan...</div>`, [{ label: "Tutup", cls: "btn-secondary", onClick: closeModal }]);
    try {
      const { accounts } = await api(`/meta/accounts?${rangeQS()}`);
      const hasAnySpend = accounts.some((a) => a.periodSpend > 0);
      const html = `
        <div class="section-title" style="margin-top:0">Akun Iklan Meta</div>
        <div class="mini-list" style="max-height:200px;overflow-y:auto;margin-bottom:16px">
          ${accounts.map((a) => {
            const checked = mState.selectedAccounts.length
              ? mState.selectedAccounts.includes(a.cleanId) || mState.selectedAccounts.includes(a.id)
              : (hasAnySpend ? a.periodSpend > 0 : true);
            return `<label class="mini-row" style="cursor:pointer;text-transform:none;font-family:'Inter';margin:0">
              <span style="display:flex;align-items:center;gap:8px"><input type="checkbox" data-acc-cb="${a.cleanId}" ${checked ? "checked" : ""} /> <b>${esc(a.name)}</b> <span class="hint">(${a.id})</span></span>
              <b class="${a.periodSpend > 0 ? "pos" : "hint"}">${a.periodSpend > 0 ? "🔥 " + rp(a.periodSpend) : "Rp0"}</b>
            </label>`;
          }).join("")}
        </div>
        <div class="section-title">Metrik Ditampilkan (Kartu Mini &amp; Tabel)</div>
        <div class="form-grid" style="max-height:180px;overflow-y:auto">
          ${OPTIONAL_METRICS.map((m) => `<label style="display:flex;align-items:center;gap:6px;text-transform:none;font-family:'Inter';margin:0;cursor:pointer">
            <input type="checkbox" data-col-cb="${m.field}" ${mState.visibleCols[m.field] ? "checked" : ""} /> ${m.label}
          </label>`).join("")}
        </div>`;

      openModal("🗂 Pilih Akun Iklan & Kolom Metrik", html, [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Terapkan", onClick: () => {
          mState.selectedAccounts = $$("[data-acc-cb]:checked", $("#modalBody")).map((cb) => cb.dataset.accCb);
          const cols = {};
          $$("[data-col-cb]", $("#modalBody")).forEach((cb) => { cols[cb.dataset.colCb] = cb.checked; });
          mState.visibleCols = cols;
          savePrefs(); closeModal(); ODA.views.meta(root);
        } }
      ]);
    } catch (e) { toast(e.message, "err"); closeModal(); }
  }
})();
