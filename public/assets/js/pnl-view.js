/* Executive Profit per Channel (P&L Waterfall) — Guided UX & Elegant Animations */
(function () {
  const { api, h, rangeQS, withBtn, toast, can, openModal, closeModal, formFields, readForm } = ODA;
  const { $, $$, esc, rp, pct, num, signClass, channelBadge } = h;
  const CH_GLYPH = { WA_COD: "🛡 COD", WA_TF: "🏦 Transfer", WHATSAPP: "💬 WhatsApp", SHOPEE: "🛒 Shopee", TIKTOK: "🎵 TikTok", OTHER: "🏪 Lainnya", TOTAL: "Σ Total" };
  const chLabel = (c) => CH_GLYPH[c.key] || c.label;

  let mode = localStorage.getItem("oda_pnl_mode") || "order_date";
  let tableDetail = localStorage.getItem("oda_pnl_detail_v2") === "compact" ? "compact" : "full";
  let chartType = localStorage.getItem("oda_pnl_chart") || "grouped";
  let chart = null;
  let lastChartCols = null;

  ODA.onThemeChange = () => {
    if (ODA.state.view === "pnl" && lastChartCols && document.getElementById("pnlChart")) {
      drawChart(lastChartCols);
    }
  };

  function renderTrend(deltaPct, suffix = "", invertGood = false) {
    if (deltaPct === null || deltaPct === undefined || Number.isNaN(Number(deltaPct))) {
      return `<span class="trend-pill trend-flat">• Baru ${esc(suffix)}</span>`;
    }
    const v = Number(deltaPct);
    if (v === 0) return `<span class="trend-pill trend-flat">• 0% ${esc(suffix)}</span>`;
    const isUp = v > 0;
    const isGood = invertGood ? !isUp : isUp;
    const cls = isGood ? "trend-up" : "trend-down";
    return `<span class="trend-pill ${cls}">${isUp ? "▲" : "▼"} ${isUp ? "+" : ""}${v.toFixed(1)}% ${esc(suffix)}</span>`;
  }

  function animateNumbers(root) {
    $$("[data-count-rp]", root).forEach((el) => {
      const target = Number(el.dataset.countRp || 0);
      const dur = 1050;
      const t0 = performance.now();
      const step = (now) => {
        const p = Math.min(1, (now - t0) / dur);
        const eased = 1 - Math.pow(1 - p, 4);
        el.textContent = rp(Math.round(target * eased));
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
    $$("[data-count-pct]", root).forEach((el) => {
      const target = Number(el.dataset.countPct || 0);
      const dur = 950;
      const t0 = performance.now();
      const step = (now) => {
        const p = Math.min(1, (now - t0) / dur);
        const eased = 1 - Math.pow(1 - p, 3);
        el.textContent = `${(target * eased).toFixed(1)}%`;
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  function bindInteractiveSpotlights(root) {
    $$(".flow-step, .ch-card", root).forEach((card) => {
      card.addEventListener("mousemove", (e) => {
        const rect = card.getBoundingClientRect();
        card.style.setProperty("--mx", `${e.clientX - rect.left}px`);
        card.style.setProperty("--my", `${e.clientY - rect.top}px`);
      });
    });
  }

  ODA.views.pnl = async function (root, stale = () => false) {
    if (chart) { chart.destroy(); chart = null; }
    const data = await api(`/pnl/summary?${rangeQS()}&mode=${mode}`);
    if (stale()) return;
    const T = data.buckets.TOTAL;
    const cols = data.channels;
    const ps = data.pendingSettlements;
    const cmp = data.comparison || null;
    const mt = data.monthlyTargetProgress || null;

    // Determine best profitable main channel
    const mainChannels = [data.buckets.WHATSAPP, data.buckets.SHOPEE, data.buckets.TIKTOK, data.buckets.OTHER];
    const bestCh = [...mainChannels].sort((a, b) => b.channelNetProfit - a.channelNetProfit)[0];
    const bestKey = bestCh && bestCh.channelNetProfit > 0 ? bestCh.key : null;

    const grossBase = Math.max(1, T.grossOmzet);
    const netRevShare = Math.max(0, Math.min(100, (T.netRevenue / grossBase) * 100));
    const grossProfShare = Math.max(0, Math.min(100, (T.grossProfit / grossBase) * 100));
    const netProfShare = Math.max(0, Math.min(100, (Math.max(0, data.bottomLineNetProfit) / grossBase) * 100));
    const isProfitable = data.bottomLineNetProfit >= 0;

    const modeDesc = mode === "order_date"
      ? "Menampilkan seluruh order pada tanggal pesanan dibuat (memakai dana cair aktual jika sudah SETTLED, atau estimasi jika masih berjalan)."
      : "Hanya menghitung pesanan yang uangnya sudah benar-benar cair / diverifikasi Finance pada periode ini.";

    root.innerHTML = `
      <!-- 1. CLEAR MODE BAR WITH PLAIN-LANGUAGE EXPLANATION -->
      <div class="pnl-mode-bar pnl-stagger pnl-d1">
        <div class="pnl-mode-info">
          <span class="badge b-ch" style="font-size:11.5px;padding:5px 11px">📅 ${esc(data.since)} s/d ${esc(data.until)}</span>
          <span class="pnl-mode-desc">${esc(modeDesc)}</span>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <div class="segmented" title="Pilih cara perhitungan laporan">
            <button data-mode="order_date" class="${mode === "order_date" ? "active" : ""}">📊 Performa Order</button>
            <button data-mode="settled_date" class="${mode === "settled_date" ? "active" : ""}">🏦 Kas Sudah Cair</button>
          </div>
          <a class="btn btn-secondary" href="/api/reports/export/pnl.xlsx?${rangeQS()}&mode=${mode}" target="_blank" style="padding:7px 12px;text-decoration:none" title="Download laporan multi-sheet Excel (.xlsx)">📥 Excel</a>
          <button type="button" class="btn btn-secondary" id="btnPrintPnl" style="padding:7px 12px" title="Cetak atau simpan sebagai PDF">🖨️ PDF</button>
          ${can("backup") ? `<button class="btn btn-secondary" id="btnResync" style="padding:7px 12px">🔄 Sheets</button>` : ""}
        </div>
      </div>

      <!-- 2. EXECUTIVE HERO & VISUAL MONEY FLOW (ALUR UANG MASUK -> PROFIT BERSIH) -->
      <div class="pnl-hero">
        <div class="pnl-hero-top">
          <div>
            <div class="kpi-label" style="margin-bottom:4px">💰 Profit Bersih Akhir Perusahaan (Setelah Semua Biaya &amp; OPEX)</div>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
              <div class="pnl-hero-profit ${signClass(data.bottomLineNetProfit)}" data-count-rp="${Math.round(data.bottomLineNetProfit)}">${rp(data.bottomLineNetProfit)}</div>
              ${cmp ? renderTrend(cmp.deltaNetProfitPct, cmp.label) : ""}
            </div>
            <div class="hint" style="font-size:12.5px">
              Margin bersih <b data-count-pct="${Number(data.bottomLineMarginPct || 0).toFixed(2)}">${pct(data.bottomLineMarginPct)}</b> dari omzet · <b>${T.ordersCount}</b> order aktif (${T.settledOrdersCount} cair · ${T.estimatedOrdersCount ?? Math.max(0, T.ordersCount - T.settledOrdersCount)} estimasi) · Real Net ROAS <b>${T.netRoas !== null && T.netRoas !== undefined ? T.netRoas.toFixed(2) + "x" : "—"}</b>
              ${cmp ? ` · Periode lalu (${esc(cmp.prevSince)} s/d ${esc(cmp.prevUntil)}): <b>${rp(cmp.prevNetProfit)}</b>` : ""}
            </div>
          </div>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px">
            <span class="pnl-health-pill ${isProfitable ? "good" : "bad"}">
              <span class="dot ${isProfitable ? "ok" : "err"}"></span>
              ${isProfitable ? "Bisnis Profit & Positif" : "Evaluasi Biaya / Margin Negatif"}
            </span>
            ${ps.totalOrders > 0 ? `<button type="button" class="link-chip" id="btnJumpPending" title="Buka Finance Workspace untuk pencairan">⏳ Piutang Belum Cair: <b style="color:var(--blue)" data-count-rp="${Math.round(ps.totalAmount)}">${rp(ps.totalAmount)}</b> (${ps.totalOrders} order) →</button>` : ""}
          </div>
        </div>

        <div class="flow-strip">
          <div class="flow-step">
            <span class="flow-arrow">➜</span>
            <div class="flow-num"><i>1</i> Omzet Kotor (GMV)</div>
            <div class="flow-val" data-count-rp="${Math.round(T.grossOmzet)}">${rp(T.grossOmzet)}</div>
            <div class="flow-deduct">${T.ordersCount} pesanan ${cmp ? renderTrend(cmp.deltaGrossPct, "") : ""}</div>
            <div class="flow-bar"><span style="width:100%;background:var(--blue)"></span></div>
          </div>
          <div class="flow-step">
            <span class="flow-arrow" style="animation-delay:.3s">➜</span>
            <div class="flow-num"><i>2</i> Dana Bersih (Net Rev)</div>
            <div class="flow-val pos" data-count-rp="${Math.round(T.netRevenue)}">${rp(T.netRevenue)}</div>
            <div class="flow-deduct">Potong ongkir &amp; fee platform: <b class="neg">-${rp(T.totalDeductions)}</b></div>
            <div class="flow-bar"><span style="width:${netRevShare.toFixed(1)}%;background:var(--teal)"></span></div>
          </div>
          <div class="flow-step">
            <span class="flow-arrow" style="animation-delay:.6s">➜</span>
            <div class="flow-num"><i>3</i> Laba Kotor</div>
            <div class="flow-val" data-count-rp="${Math.round(T.grossProfit)}">${rp(T.grossProfit)}</div>
            <div class="flow-deduct">Potong HPP, Bonus &amp; Packing: <b class="neg">-${rp(T.totalHppAndPacking)}</b></div>
            <div class="flow-bar"><span style="width:${grossProfShare.toFixed(1)}%;background:var(--gold)"></span></div>
          </div>
          <div class="flow-step final-step">
            <div class="flow-num"><i>4</i> Profit Bersih Akhir</div>
            <div class="flow-val ${signClass(data.bottomLineNetProfit)}" data-count-rp="${Math.round(data.bottomLineNetProfit)}">${rp(data.bottomLineNetProfit)}</div>
            <div class="flow-deduct">Potong Iklan (${rp(T.adSpend)}), RTS (${rp(T.rtsLoss)}), Komisi &amp; OPEX (${rp(data.generalOpex + T.commission + T.allocatedOpex)})</div>
            <div class="flow-bar"><span style="width:${netProfShare.toFixed(1)}%;background:${isProfitable ? "var(--teal)" : "var(--coral)"}"></span></div>
          </div>
        </div>
      </div>

      ${mt ? `<!-- 2A. TARGET BULANAN & PROYEKSI AKHIR BULAN -->
      <div class="section card target-panel pnl-stagger pnl-d2">
        <div class="section-title" style="margin-top:0;margin-bottom:4px">
          <span>🎯 Target Bulanan — ${esc(mt.monthLabel)} <span class="hint" style="font-weight:500">(Akumulasi ${esc(mt.mtdSince)} s/d ${esc(mt.mtdUntil)} · Hari ke-${mt.daysPassed} dari ${mt.daysInMonth} · Basis Performa Order)</span></span>
          ${can("settings") ? `<button type="button" class="link-chip" id="btnEditTargets">✏️ Atur Target</button>` : ""}
        </div>
        <div class="target-grid">
          <div class="target-item">
            <div class="target-head"><span>💰 Target Omzet Kotor</span><b class="gold">${mt.progressPct.grossOmzet}%</b></div>
            <div class="target-vals">${rp(mt.actual.grossOmzet)} <span class="hint" style="font-size:11.5px">/ ${rp(mt.targets.gross_omzet_target)}</span></div>
            <div class="target-bar"><span style="width:${Math.max(0, Math.min(100, mt.progressPct.grossOmzet))}%;background:linear-gradient(90deg,var(--blue),var(--teal))"></span></div>
            <div class="target-meta"><span>Proyeksi akhir bulan:</span><b>${rp(mt.forecast.projectedGrossOmzet)}</b></div>
          </div>
          <div class="target-item">
            <div class="target-head"><span>🏆 Target Net Profit Bersih</span><b class="${mt.progressPct.netProfit >= 100 ? "pos" : "gold"}">${mt.progressPct.netProfit}%</b></div>
            <div class="target-vals ${signClass(mt.actual.netProfit)}">${rp(mt.actual.netProfit)} <span class="hint" style="font-size:11.5px">/ ${rp(mt.targets.net_profit_target)}</span></div>
            <div class="target-bar"><span style="width:${Math.max(0, Math.min(100, mt.progressPct.netProfit))}%;background:linear-gradient(90deg,var(--gold),var(--teal))"></span></div>
            <div class="target-meta"><span>Proyeksi akhir bulan:</span><b class="${signClass(mt.forecast.projectedNetProfit)}">${rp(mt.forecast.projectedNetProfit)}</b></div>
          </div>
          <div class="target-item">
            <div class="target-head"><span>📦 Target Jumlah Order</span><b class="pos">${mt.progressPct.ordersCount}%</b></div>
            <div class="target-vals">${num(mt.actual.ordersCount)} <span class="hint" style="font-size:11.5px">/ ${num(mt.targets.total_orders_target)} order</span></div>
            <div class="target-bar"><span style="width:${Math.max(0, Math.min(100, mt.progressPct.ordersCount))}%;background:linear-gradient(90deg,var(--gold),var(--gold-h))"></span></div>
            <div class="target-meta"><span>Proyeksi akhir bulan:</span><b>${num(mt.forecast.projectedOrders)} order</b></div>
          </div>
        </div>
      </div>` : ""}

      <!-- 2B. RINGKASAN BEBAN & PIUTANG (KPI CARDS LENGKAP) -->
      <div class="section grid g-4 pnl-stagger pnl-d2">
        <div class="card kpi">
          <div class="kpi-label">📢 Total Biaya Iklan (inc. PPN)</div>
          <div class="kpi-value gold" data-count-rp="${Math.round(T.adSpend)}">${rp(T.adSpend)}</div>
          <div class="kpi-sub">Meta ${rp(T.adSpendMeta)} · Google ${rp(T.adSpendGoogle)} · MP ${rp(T.adSpendMarketplace)}${T.adSpendOther > 0 ? ` · Lainnya ${rp(T.adSpendOther)}` : ""} ${cmp ? renderTrend(cmp.deltaAdsPct, "", true) : ""}</div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">📦 Kerugian Riil RTS</div>
          <div class="kpi-value neg" data-count-rp="${Math.round(T.rtsLoss)}">${rp(T.rtsLoss)}</div>
          <div class="kpi-sub">${T.rtsCount} paket retur · RTS rate <b>${pct(T.rtsRatePct)}</b></div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">🧾 OPEX &amp; Komisi CS</div>
          <div class="kpi-value neg" data-count-rp="${Math.round(data.generalOpex + T.commission + T.allocatedOpex)}">${rp(data.generalOpex + T.commission + T.allocatedOpex)}</div>
          <div class="kpi-sub">OPEX Umum ${rp(data.generalOpex)} · OPEX Channel ${rp(T.allocatedOpex)} · Komisi ${rp(T.commission)}</div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">⏳ Piutang Belum Cair (Total)</div>
          <div class="kpi-value" style="color:var(--blue)" data-count-rp="${Math.round(ps.totalAmount)}">${rp(ps.totalAmount)}</div>
          <div class="kpi-sub">${ps.totalOrders} pesanan total · Periode ini: ${ps.periodOrders ?? 0} (${rp(ps.periodAmount ?? 0)})</div>
        </div>
      </div>

      <!-- 3. KARTU HASIL PROFIT MASING-MASING CHANNEL -->
      <div class="section pnl-stagger pnl-d3">
        <div class="section-title">
          <span>🏆 Hasil Profit Bersih Masing-Masing Channel</span>
          <span class="hint">Klik <b>Rincian</b> untuk bedah biaya channel atau <b>Lihat Order</b> untuk cek transaksinya</span>
        </div>
        <div class="ch-grid">
          ${renderChannelCard(data.buckets.WHATSAPP, "ch-wa", "💬 WhatsApp", `<span class="ch-split"><span class="ch-split-i">${channelBadge("WA_COD")}<b>${rp(data.buckets.WA_COD.channelNetProfit)}</b></span><span class="ch-split-i">${channelBadge("WA_TF")}<b>${rp(data.buckets.WA_TF.channelNetProfit)}</b></span></span>`, bestKey === "WHATSAPP", "WHATSAPP", cmp?.byChannel?.WHATSAPP)}
          ${renderChannelCard(data.buckets.SHOPEE, "ch-shopee", "🛒 Shopee", `Potongan aplikasi: ${rp(data.buckets.SHOPEE.totalDeductions)}`, bestKey === "SHOPEE", "SHOPEE", cmp?.byChannel?.SHOPEE)}
          ${renderChannelCard(data.buckets.TIKTOK, "ch-tiktok", "🎵 TikTok Shop", `Potongan aplikasi: ${rp(data.buckets.TIKTOK.totalDeductions)}`, bestKey === "TIKTOK", "TIKTOK", cmp?.byChannel?.TIKTOK)}
          ${renderChannelCard(data.buckets.OTHER, "ch-other", "🏪 Channel Lainnya", `Potongan aplikasi: ${rp(data.buckets.OTHER.totalDeductions)}`, bestKey === "OTHER", "OTHER", cmp?.byChannel?.OTHER)}
        </div>
      </div>

      <!-- 4. GRAFIK VISUAL & TINDAK LANJUT CEPAT (PIUTANG & OPEX) -->
      <div class="section grid g-2 pnl-stagger pnl-d4">
        <div class="card panel">
          <div class="section-title" style="margin-top:0">
            <span>📊 Visualisasi Perbandingan Channel</span>
            <div class="segmented">
              <button data-chart="grouped" class="${chartType === "grouped" ? "active" : ""}">Komponen</button>
              <button data-chart="profit" class="${chartType === "profit" ? "active" : ""}">Fokus Profit</button>
            </div>
          </div>
          <div class="chart-box"><canvas id="pnlChart"></canvas></div>
        </div>

        <div class="card panel">
          <div class="section-title" style="margin-top:0">
            <span>⏳ Piutang Menggantung (Dana Belum Cair)</span>
            ${can("finance") ? `<button type="button" class="link-chip" id="btnGoFinance">🏦 Buka Rekonsiliasi →</button>` : ""}
          </div>
          <div class="mini-list">
            ${Object.entries(ps.byGroup).map(([gk, g]) => `<div class="mini-row">
              <span>${gk === "waCodAggregator" ? channelBadge("WA_COD") : gk === "waTransferUnverified" ? channelBadge("WA_TF") : ""}${esc(g.label)} <span class="hint">(${g.count} pesanan)</span></span>
              <b style="color:${g.amount > 0 ? "var(--blue)" : "var(--muted)"}">${rp(g.amount)}</b>
            </div>`).join("")}
          </div>

          <div class="section-title" style="margin-top:18px">
            <span>🧾 Biaya Operasional Umum (OPEX): ${rp(data.generalOpex)}</span>
            ${can("finance") ? `<button type="button" class="link-chip" id="btnGoOpex">+ Kelola OPEX →</button>` : ""}
          </div>
          <div class="mini-list">
            ${Object.entries(data.generalOpexByCategory || data.opexByCategory).map(([k, v]) => `<div class="mini-row"><span>${esc(k)}</span><b class="neg">-${rp(v)}</b></div>`).join("") || `<div class="hint">Belum ada catatan OPEX umum pada periode ini.</div>`}
          </div>
        </div>
      </div>

      <!-- 5. TABEL WATERFALL LABA RUGI (MODE RINGKAS vs LENGKAP) -->
      <div class="section pnl-stagger pnl-d5">
        <div class="section-title">
          <span>📑 Tabel Laba Rugi (Waterfall) per Channel</span>
          <div class="segmented">
            <button data-detail="compact" class="${tableDetail === "compact" ? "active" : ""}">✨ Ringkas (Inti)</button>
            <button data-detail="full" class="${tableDetail === "full" ? "active" : ""}">📋 Rincian Lengkap</button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="pnl-table" id="pnlWaterfallTable">
            <thead><tr><th>Komponen Laba Rugi</th>${cols.map((c) => `<th class="r ${c.key === "TOTAL" ? "total-col" : ""} ${c.key === "WA_COD" ? "col-cod" : c.key === "WA_TF" ? "col-tf" : ""}">${esc(chLabel(c))}</th>`).join("")}</tr></thead>
            <tbody>${buildRows(cols, data, tableDetail === "compact")}</tbody>
          </table>
        </div>
        <p class="hint" style="margin-top:8px">
          💡 <b>Tips:</b> Gunakan tampilan <b>✨ Ringkas</b> untuk membaca hasil inti dengan cepat, atau klik <b>📋 Rincian Lengkap</b> untuk memeriksa detail ongkir, HPP bonus, pajak iklan per platform, dan selisih settlement.
        </p>
      </div>`;

    animateNumbers(root);
    bindInteractiveSpotlights(root);

    // Event Bindings
    $$("[data-mode]", root).forEach((b) => b.onclick = () => {
      mode = b.dataset.mode; localStorage.setItem("oda_pnl_mode", mode); ODA.navigate("pnl");
    });

    $$("[data-detail]", root).forEach((b) => b.onclick = () => {
      tableDetail = b.dataset.detail;
      localStorage.setItem("oda_pnl_detail_v2", tableDetail);
      $$("[data-detail]", root).forEach((x) => x.classList.toggle("active", x.dataset.detail === tableDetail));
      $$("#pnlWaterfallTable tr.detail-row", root).forEach((tr, idx) => {
        tr.classList.toggle("collapsed", tableDetail === "compact");
        if (tableDetail === "full") {
          tr.style.animation = "none";
          void tr.offsetWidth;
          tr.style.animation = `rowCascade .32s cubic-bezier(.16,1,.3,1) ${idx * 18}ms both`;
        }
      });
    });

    const chartCols = cols.filter((c) => ["WA_COD", "WA_TF", "SHOPEE", "TIKTOK", "OTHER"].includes(c.key));
    lastChartCols = chartCols;
    $$("[data-chart]", root).forEach((b) => b.onclick = () => {
      chartType = b.dataset.chart;
      localStorage.setItem("oda_pnl_chart", chartType);
      $$("[data-chart]", root).forEach((x) => x.classList.toggle("active", x.dataset.chart === chartType));
      drawChart(chartCols);
    });

    const rs = $("#btnResync", root);
    if (rs) rs.onclick = () => withBtn(rs, async () => {
      const r = ODA.resolveRange();
      const out = await api("/backup/full-resync", { method: "POST", body: r });
      toast(`Backup Google Sheets diperbarui (${Object.values(out.counts).reduce((a, b) => a + b, 0)} baris).`);
    }, "Sinkron...").catch(() => {});

    const printBtn = $("#btnPrintPnl", root);
    if (printBtn) printBtn.onclick = () => window.print();

    const editTargetBtn = $("#btnEditTargets", root);
    if (editTargetBtn && mt) {
      editTargetBtn.onclick = () => openModal("🎯 Atur Target Bulanan", formFields([
        { name: "gross_omzet_target", label: "Target Omzet Kotor / Bulan (Rp)", type: "number", full: true, value: mt.targets.gross_omzet_target },
        { name: "net_profit_target", label: "Target Net Profit Bersih / Bulan (Rp)", type: "number", full: true, value: mt.targets.net_profit_target },
        { name: "total_orders_target", label: "Target Jumlah Pesanan / Bulan", type: "number", full: true, value: mt.targets.total_orders_target }
      ]), [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan Target", onClick: (btn) => withBtn(btn, async () => {
          const v = readForm($("#modalBody"));
          await api("/settings/monthly_targets", {
            method: "PUT",
            body: {
              gross_omzet_target: Number(v.gross_omzet_target) || 0,
              net_profit_target: Number(v.net_profit_target) || 0,
              total_orders_target: Number(v.total_orders_target) || 0
            }
          });
          toast("Target bulanan berhasil diperbarui.");
          closeModal();
          await ODA.navigate("pnl");
        }) }
      ]);
    }

    const goFinTab = (tab) => { localStorage.setItem("oda_finance_jump_tab", tab); ODA.navigate("finance"); };
    if ($("#btnJumpPending", root)) $("#btnJumpPending", root).onclick = () => goFinTab("settle");
    if ($("#btnGoFinance", root)) $("#btnGoFinance", root).onclick = () => goFinTab("settle");
    if ($("#btnGoOpex", root)) $("#btnGoOpex", root).onclick = () => goFinTab("opex");

    const bucketMap = data.buckets;
    $$("[data-ch-detail]", root).forEach((btn) => btn.onclick = () => openChannelModal(bucketMap[btn.dataset.chDetail], data));
    $$("[data-ch-orders]", root).forEach((btn) => btn.onclick = () => {
      localStorage.setItem("oda_orders_jump_channel", btn.dataset.chOrders);
      ODA.navigate("orders");
    });

    drawChart(chartCols);
  };

  function renderChannelCard(b, cls, title, subtitle, isBest, chKey, chCmp) {
    const base = Math.max(1, b.grossOmzet);
    const deductPct = Math.max(0, Math.min(100, (b.totalDeductions / base) * 100));
    const hppPct = Math.max(0, Math.min(100 - deductPct, (b.totalHppAndPacking / base) * 100));
    const adRtsPct = Math.max(0, Math.min(100 - deductPct - hppPct, ((b.adSpend + b.rtsLoss + b.commission + b.allocatedOpex) / base) * 100));
    const profPct = Math.max(0, 100 - deductPct - hppPct - adRtsPct);
    const waTotal = Number(b.waCodOmzet || 0) + Number(b.waTfOmzet || 0);
    const codShare = waTotal > 0 ? Math.round((b.waCodOmzet / waTotal) * 100) : 50;
    const tfShare = 100 - codShare;

    let statusHint = "Belum ada transaksi";
    if (b.ordersCount > 0 || b.adSpend > 0 || b.rtsLoss > 0) {
      if (b.channelNetProfit > 0) statusHint = `🟢 Untung (${pct(b.netMarginPct)} dari omzet)`;
      else if (b.channelNetProfit === 0) statusHint = "⚪ Impas (0%)";
      else statusHint = "🔴 Rugi — cek potongan, iklan, atau RTS";
    }

    return `<div class="card ch-card ${cls} ${isBest ? "ch-best" : ""}">
      <div>
        <div class="ch-head">
          <span class="ch-name">
            ${title}
            ${isBest ? `<span class="crown-badge">👑 Tertinggi</span>` : ""}
          </span>
          <span class="badge ${b.channelNetProfit >= 0 ? "b-settled" : "b-rts"}" data-count-pct="${Number(b.netMarginPct || 0).toFixed(2)}">${pct(b.netMarginPct)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="ch-profit ${signClass(b.channelNetProfit)}" data-count-rp="${Math.round(b.channelNetProfit)}">${rp(b.channelNetProfit)}</div>
          ${chCmp ? renderTrend(chCmp.deltaPct, "") : ""}
        </div>
        <div class="hint">${esc(statusHint)} · ${subtitle}</div>
        ${b.key === "WHATSAPP" ? `<div class="ch-split-row">
          ${channelBadge("WA_COD")}<span class="ch-split-bar cod" style="width:${codShare}%"></span>
          ${channelBadge("WA_TF")}<span class="ch-split-bar tf" style="width:${tfShare}%"></span>
        </div>` : ""}

        <div class="ch-comp-wrap" title="Komposisi penggunaan Omzet Kotor pada channel ini">
          <div class="ch-comp-bar">
            <span style="width:${deductPct.toFixed(1)}%;background:#64748B" title="Ongkir & Fee: ${rp(b.totalDeductions)}"></span>
            <span style="width:${hppPct.toFixed(1)}%;background:var(--gold)" title="HPP & Packing: ${rp(b.totalHppAndPacking)}"></span>
            <span style="width:${adRtsPct.toFixed(1)}%;background:var(--coral)" title="Iklan, RTS, Komisi & OPEX: ${rp(b.adSpend + b.rtsLoss + b.commission + b.allocatedOpex)}"></span>
            <span style="width:${profPct.toFixed(1)}%;background:var(--teal)" title="Profit Bersih: ${rp(Math.max(0, b.channelNetProfit))}"></span>
          </div>
          <div class="ch-comp-legend">
            <span><i style="background:#64748B"></i>Fee/Ongkir</span>
            <span><i style="background:var(--gold)"></i>HPP</span>
            <span><i style="background:var(--coral)"></i>Iklan/RTS</span>
            <span><i style="background:var(--teal)"></i>Profit</span>
          </div>
        </div>

        <div class="ch-stats">
          <div><span>Omzet → Dana Bersih</span><b>${rp(b.grossOmzet)} → <span class="pos">${rp(b.netRevenue)}</span></b></div>
          <div><span>HPP + Packing</span><b>${rp(b.totalHppAndPacking)}</b></div>
          <div><span>Biaya Iklan (inc. PPN)</span><b class="gold">${rp(b.adSpend)}</b></div>
          <div><span>Order / Loss RTS</span><b>${b.ordersCount} ok · <span class="${b.rtsLoss > 0 ? "neg" : ""}">${rp(b.rtsLoss)}</span></b></div>
        </div>
      </div>

      <div class="ch-foot">
        <span class="hint">ROAS: <b>${b.netRoas !== null && b.netRoas !== undefined ? b.netRoas.toFixed(2) + "x" : "—"}</b></span>
        <div style="display:flex;gap:6px">
          <button type="button" class="link-chip" data-ch-detail="${chKey}">🔍 Rincian</button>
          <button type="button" class="link-chip" data-ch-orders="${chKey}">📋 Order ↗</button>
        </div>
      </div>
    </div>`;
  }

  function openChannelModal(b, data) {
    if (!b) return;
    const isWa = b.key === "WHATSAPP";
    const cod = data.buckets.WA_COD;
    const tf = data.buckets.WA_TF;
    const html = `
      <div class="calc-box calc-box-pro" style="margin-top:0;margin-bottom:14px">
        <div><span>Omzet Kotor</span><b>${rp(b.grossOmzet)}</b></div>
        <div><span>Dana Bersih</span><b class="pos">${rp(b.netRevenue)}</b></div>
        <div><span>Total Beban &amp; HPP</span><b class="neg">-${rp(b.totalHppAndPacking + b.adSpend + b.rtsLoss + b.commission + b.allocatedOpex)}</b></div>
        <div><span>Profit Bersih Channel</span><b class="${signClass(b.channelNetProfit)}">${rp(b.channelNetProfit)}</b></div>
      </div>
      <div class="mini-list">
        <div class="mini-row"><span>Pesanan Berhasil vs Paket Return (RTS)</span><b>${b.ordersCount} berhasil · ${b.rtsCount} RTS (${pct(b.rtsRatePct)})</b></div>
        <div class="mini-row"><span>Potongan Ongkir &amp; Fee Platform / COD</span><b class="neg">-${rp(b.totalDeductions)}</b></div>
        <div class="mini-row"><span>HPP Produk (${rp(b.hppProduct)}) + Bonus (${rp(b.hppBonus)}) + Packing (${rp(b.packingCost)})</span><b class="neg">-${rp(b.totalHppAndPacking)}</b></div>
        <div class="mini-row"><span>Biaya Iklan (Meta ${rp(b.adSpendMeta)} · Google ${rp(b.adSpendGoogle)} · MP Ads ${rp(b.adSpendMarketplace)})</span><b class="gold">-${rp(b.adSpend)}</b></div>
        <div class="mini-row"><span>Kerugian Kas Riil RTS + Komisi CS</span><b class="neg">-${rp(b.rtsLoss + b.commission)}</b></div>
        ${isWa ? `<div class="mini-row" style="background:var(--sub)"><span>Perbandingan Sub-Channel WhatsApp</span><b>COD: ${rp(cod.channelNetProfit)} · Transfer: ${rp(tf.channelNetProfit)}</b></div>` : ""}
      </div>`;
    openModal(`Rincian Profit — ${b.label}`, html, [{ label: "Tutup", cls: "btn-primary", onClick: closeModal }]);
  }

  function buildRows(cols, data, isCompact) {
    const row = (label, fn, { cls = "", indent = false, fmt = rp, detail = false } = {}) => {
      const collapseCls = detail ? `detail-row ${isCompact ? "collapsed" : ""}` : "";
      return `<tr class="${cls} ${collapseCls}"><td class="${indent ? "indent" : ""}">${label}</td>${cols.map((c) => {
        const v = fn(c);
        const colorCls = cls === "final" || cls === "subtotal" ? signClass(v) : "";
        return `<td class="r ${c.key === "TOTAL" ? "total-col" : ""} ${c.key === "WA_COD" ? "col-cod" : c.key === "WA_TF" ? "col-tf" : ""} ${colorCls}">${fmt(v)}</td>`;
      }).join("")}</tr>`;
    };
    const intFmt = (v) => Math.round(num(v)).toLocaleString("id-ID");
    const sub = (v) => (v === 0 ? "Rp0" : "-" + rp(v).replace("-", ""));

    return [
      row("Order aktif (Cair + Estimasi)", (c) => c.ordersCount, { fmt: intFmt }),
      row("Order RTS / Retur", (c) => c.rtsCount, { indent: true, fmt: intFmt, detail: true }),
      row("RTS rate", (c) => c.rtsRatePct, { indent: true, fmt: pct, detail: true }),
      row("Omzet kotor (GMV, inc. ongkir pembeli)", (c) => c.grossOmzet),
      row("(−) Ongkir ekspedisi", (c) => c.shippingCost, { indent: true, fmt: sub, detail: true }),
      row("(−) Potongan aplikasi / Fee COD", (c) => c.platformOrCodFee, { indent: true, fmt: sub, detail: true }),
      row("(−) Potongan lain & selisih settlement", (c) => c.otherDeductions + c.settlementVariance, { indent: true, fmt: (v) => (v >= 0 ? sub(v) : "+" + rp(-v)), detail: true }),
      row("(−) Total Ongkir & Potongan Platform", (c) => c.totalDeductions, { indent: true, fmt: sub }),
      row("= Net Revenue (Dana Cair Bersih)", (c) => c.netRevenue, { cls: "subtotal" }),
      row("(−) HPP produk terjual", (c) => c.hppProduct, { indent: true, fmt: sub, detail: true }),
      row("(−) HPP Bonus / NG", (c) => c.hppBonus, { indent: true, fmt: sub, detail: true }),
      row("(−) Biaya packing", (c) => c.packingCost, { indent: true, fmt: sub, detail: true }),
      row("(−) Total HPP + Bonus + Packing", (c) => c.totalHppAndPacking, { indent: true, fmt: sub }),
      row("= Laba Kotor (Gross Profit)", (c) => c.grossProfit, { cls: "subtotal" }),
      row("Gross margin", (c) => c.grossMarginPct, { indent: true, fmt: pct, detail: true }),
      row("(−) Iklan Meta (inc. PPN)", (c) => c.adSpendMeta, { indent: true, fmt: sub, detail: true }),
      row("(−) Iklan Google (inc. PPN)", (c) => c.adSpendGoogle, { indent: true, fmt: sub, detail: true }),
      row("(−) Shopee / TikTok Ads", (c) => c.adSpendMarketplace, { indent: true, fmt: sub, detail: true }),
      row("(−) Iklan lainnya", (c) => c.adSpendOther, { indent: true, fmt: sub, detail: true }),
      row("(−) Total Biaya Iklan (inc. PPN)", (c) => c.adSpend, { indent: true, fmt: sub }),
      row("(−) Kerugian riil RTS", (c) => c.rtsLoss, { indent: true, fmt: sub }),
      row("(−) Komisi CS / Affiliate & OPEX Channel", (c) => c.commission + c.allocatedOpex, { indent: true, fmt: sub }),
      row("= PROFIT BERSIH CHANNEL", (c) => c.channelNetProfit, { cls: "final" }),
      row("Net margin (dari omzet)", (c) => c.netMarginPct, { indent: true, fmt: pct }),
      row("Real Net ROAS (Net Revenue ÷ Iklan)", (c) => c.netRoas, { indent: true, fmt: (v) => (v !== null && v !== undefined ? v.toFixed(2) + "x" : "—"), detail: true }),
      `<tr><td class="indent">(−) OPEX umum perusahaan</td>${cols.map((c) => `<td class="r ${c.key === "TOTAL" ? "total-col" : ""} ${c.key === "WA_COD" ? "col-cod" : c.key === "WA_TF" ? "col-tf" : ""}">${c.key === "TOTAL" ? sub(data.generalOpex) : ""}</td>`).join("")}</tr>`,
      `<tr class="final"><td>= PROFIT BERSIH AKHIR PERUSAHAAN</td>${cols.map((c) => `<td class="r ${c.key === "TOTAL" ? "total-col " + signClass(data.bottomLineNetProfit) : ""} ${c.key === "WA_COD" ? "col-cod" : c.key === "WA_TF" ? "col-tf" : ""}">${c.key === "TOTAL" ? rp(data.bottomLineNetProfit) : ""}</td>`).join("")}</tr>`
    ].join("");
  }

  function drawChart(cols) {
    const ctx = document.getElementById("pnlChart");
    if (!ctx || typeof Chart === "undefined") return;
    if (chart) chart.destroy();
    const css = getComputedStyle(document.documentElement);
    const text = css.getPropertyValue("--muted").trim();
    const grid = css.getPropertyValue("--border").trim();

    const datasets = chartType === "profit"
      ? [{
          label: "Profit Bersih Channel",
          data: cols.map((c) => c.channelNetProfit),
          backgroundColor: cols.map((c) => (c.channelNetProfit >= 0 ? "#2FA8A4" : "#E26853")),
          borderRadius: 8
        }]
      : [
          { label: "Dana Bersih (Net Rev)", data: cols.map((c) => c.netRevenue), backgroundColor: "#4FBDBA", borderRadius: 6 },
          { label: "HPP + Packing", data: cols.map((c) => c.totalHppAndPacking), backgroundColor: "#94A3B8", borderRadius: 6 },
          { label: "Iklan + RTS + Komisi", data: cols.map((c) => c.adSpend + c.rtsLoss + c.commission + c.allocatedOpex), backgroundColor: "#E2725B", borderRadius: 6 },
          { label: "Profit Bersih", data: cols.map((c) => c.channelNetProfit), backgroundColor: "#D4A15C", borderRadius: 6 }
        ];

    chart = new Chart(ctx, {
      type: "bar",
      data: { labels: cols.map(chLabel), datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 1100, easing: "easeOutQuart" },
        plugins: {
          legend: { labels: { color: text, font: { size: 11 } } },
          tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${rp(c.raw)}` } }
        },
        scales: {
          x: { ticks: { color: text }, grid: { color: grid } },
          y: {
            ticks: {
              color: text,
              callback: (v) => (Math.abs(v) >= 1e6 ? (v / 1e6).toFixed(1) + "jt" : Math.abs(v) >= 1e3 ? (v / 1e3).toFixed(0) + "rb" : v)
            },
            grid: { color: grid }
          }
        }
      }
    });
  }
})();
