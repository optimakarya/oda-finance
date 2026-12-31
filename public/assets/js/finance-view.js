/* Finance Workspace, Biaya Iklan Non-API, & Master/Pengaturan (SKU, Fee, Koneksi PG/Sheets, RBAC, Audit Log) */
(function () {
  const { api, h, state, rangeQS, withBtn, toast, openModal, closeModal, confirmDialog, formFields, readForm, can } = ODA;
  const { $, $$, esc, rp, fmtDate, today, CHANNEL_LABEL, channelBadge } = h;
  let finTab = "settle";
  let setTab = "fees";
  let adsTab = "ALL";

  // ===================== 1. FINANCE WORKSPACE =====================
  ODA.views.finance = async function (root) {
    const jumpFin = localStorage.getItem("oda_finance_jump_tab");
    if (jumpFin) {
      localStorage.removeItem("oda_finance_jump_tab");
      finTab = jumpFin;
    }
    root.innerHTML = `
      <div class="op-pill-tabs" id="finTabs">
        <button class="tab ${finTab === "settle" ? "active" : ""}" data-t="settle">📥 Rekonsiliasi Settlement</button>
        <button class="tab ${finTab === "verify" ? "active" : ""}" data-t="verify">✅ Verifikasi Transfer WA</button>
        <button class="tab ${finTab === "rts" ? "active" : ""}" data-t="rts">📦 Paket Return (RTS)</button>
        <button class="tab ${finTab === "opex" ? "active" : ""}" data-t="opex">🧾 Buku Kas OPEX</button>
        <button class="tab ${finTab === "hpp" ? "active" : ""}" data-t="hpp">🥜 Harga Bahan &amp; Master HPP</button>
        <button class="tab ${finTab === "aging" ? "active" : ""}" data-t="aging">⏳ Piutang COD</button>
      </div>
      <div id="finBody"></div>`;
    $$("#finTabs .tab", root).forEach((b) => b.onclick = () => { finTab = b.dataset.t; ODA.views.finance(root); });
    const body = $("#finBody", root);
    if (finTab === "settle") renderSettlement(body);
    else if (finTab === "verify") await renderVerifyTransfer(body);
    else if (finTab === "rts") await renderRtsCrud(body);
    else if (finTab === "opex") await renderOpexCrud(body);
    else if (finTab === "hpp") await renderCombinedHppPanel(body);
    else if (finTab === "aging") await renderPiutangCod(body);
  };

  let codSubTab = "receivables"; // receivables | unmatched | logs
  let codStatusFilter = "UNSETTLED";
  let codCourierFilter = "ALL";
  let codSearchText = "";
  let unmatchedFilter = "OPEN";
  let logFilter = "ALL";

  async function renderPiutangCod(body) {
    let data;
    try {
      data = await api(`/finance/cod-receivables?status=${encodeURIComponent(codStatusFilter)}&courier=${encodeURIComponent(codCourierFilter)}&search=${encodeURIComponent(codSearchText)}`);
    } catch (err) {
      if (String(err.message || "").includes("404")) {
        body.innerHTML = `
          <div class="card panel">
            <div class="error-box" style="margin-bottom:12px">
              <b>⚠️ Backend Server Belum Di-Restart (HTTP 404 pada <code>/api/finance/cod-receivables</code>)</b><br>
              Tampilan frontend terbaru sudah termuat di browser, tetapi proses <b>Node.js backend</b> di server/PC Anda masih menjalankan versi lama sebelum endpoint <b>Piutang COD</b> ditambahkan.
            </div>
            <div class="hint" style="line-height:1.7;font-size:12.5px;margin-bottom:12px">
              <b>Cara memperbaikinya:</b><br>
              • <b>Di VPS / aaPanel</b>: Buka <i>Website → Node Project</i> lalu klik <b>Restart</b> (atau jalankan <code>pm2 restart all</code> / <code>docker compose up -d --build</code>).<br>
              • <b>Di PC Lokal (PowerShell)</b>: Tekan <code>Ctrl + C</code> pada terminal server, lalu jalankan ulang <code>$env:PORT=3010; npm.cmd run dev</code> (atau <code>npm.cmd start</code>).
            </div>
            <button class="btn btn-primary" id="btnRetryCod">🔄 Coba Muat Ulang</button>
          </div>`;
        $("#btnRetryCod", body).onclick = () => renderPiutangCod(body);
        return;
      }
      throw err;
    }
    const { kpi, rows, unmatchedOpenCount, logStats, config, mengantarConfigured, mengantarWebhookSecretConfigured, webhookSecretConfigured, webhookSecretValue } = data;
    const webhookBase = `${window.location.origin}/api/webhooks/cod-status`;
    const webhookUrl = webhookSecretValue ? `${webhookBase}?secret=${webhookSecretValue}` : webhookBase;
    const mengantarWebhookUrl = `${window.location.origin}/webhook`;
    const authInsecureAutoSettle = config.delivered_settlement_mode === "AUTO_SETTLE" && config.webhook_auth_mode !== "STRICT" && !mengantarWebhookSecretConfigured && !webhookSecretConfigured;

    const warnMin = Number(config.aging_warn_min_days ?? 8);
    const macetGt = Number(config.aging_macet_gt_days ?? 14);
    const staleGt = Number(config.stale_tracking_gt_days ?? 5);
    const isAutoSettle = config.delivered_settlement_mode === "AUTO_SETTLE";

    const statusBadge = (s) => {
      if (s === "DELIVERED") return `<span class="badge b-settled">DELIVERED</span>`;
      if (s === "RTS") return `<span class="badge b-rts">RTS</span>`;
      return `<span class="badge b-est">${esc(s || "ON GOING")}</span>`;
    };
    const agingBadge = (d, finStatus, delivStatus, staleDays, isStale) => {
      if (finStatus === "SETTLED") return `<span class="badge b-settled">CAIR</span>`;
      if (delivStatus !== "DELIVERED") {
        return isStale
          ? `<span class="badge b-rts" title="Resi belum ada update > ${staleGt} hari">⏱️ ${staleDays} hr macet</span>`
          : `<span class="hint">${d} hr</span>`;
      }
      if (d > macetGt) return `<span class="badge b-rts">🚨 ${d} hr</span>`;
      if (d >= warnMin) return `<span class="badge b-est">⚠️ ${d} hr</span>`;
      return `<span class="badge b-ch">${d} hr</span>`;
    };

    body.innerHTML = `
      <div class="card panel" style="margin-bottom:14px">
        <div class="section-title" style="margin-top:0;flex-wrap:wrap;gap:8px">
          <span>⏳ Piutang COD, Integrasi Mengantar &amp; Penerima Webhook (24/7)</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-secondary" id="btnSimWebhook" style="padding:6px 11px;font-size:12px">🧪 Simulasi Webhook</button>
            <button class="btn btn-primary" id="btnSyncMengantar" style="padding:6px 12px;font-size:12px">🔄 Tarik API Mengantar</button>
            <button class="btn btn-secondary" id="btnCodSettings" style="padding:6px 11px;font-size:12px">⚙️ Pengaturan COD &amp; Disk</button>
          </div>
        </div>

        <div class="cod-webhook-bar">
          <div style="flex:1;min-width:260px">
            <div class="hint" style="font-size:11px;margin-bottom:4px">
              <b>URL Webhook n8n</b> (menerima JSON lengkap / ringkas via token secret)
            </div>
            <div style="display:flex;gap:6px;align-items:center">
              <input id="codWebhookUrlBox" class="mono" readonly value="${esc(webhookUrl)}" style="font-size:11.5px;padding:7px 10px" />
              <button class="btn btn-secondary" id="btnCopyWebhookUrl" style="white-space:nowrap;padding:7px 11px;font-size:12px">📋 Copy n8n</button>
            </div>
          </div>
          <div class="cod-active-mode-card ${isAutoSettle ? "mode-auto" : "mode-wait"}" id="btnQuickOpenModeSettings" title="Klik untuk mengubah Mode di Pengaturan COD & Disk">
            <div class="cod-mode-pill-row">
              <span class="badge ${isAutoSettle ? "b-settled" : "b-est"}">${isAutoSettle ? "⚡ MODE 2 AKTIF" : "⏳ MODE 1 AKTIF"}</span>
              <span class="hint" style="font-size:10.5px;text-decoration:underline">Ubah di Pengaturan</span>
            </div>
            <div style="font-size:12.5px;font-weight:700;margin-top:4px">${isAutoSettle ? "Otomatis Langsung Cair (SETTLED)" : "Masuk Piutang COD (Tunggu Klik Cair)"}</div>
            <div class="hint" style="font-size:10.5px;margin-top:2px">${isAutoSettle ? "Status DELIVERED langsung mengunci dana cair." : "Status DELIVERED menunggu rekonsiliasi / klik Cair."}</div>
          </div>
        </div>

        <div class="hint" style="font-size:11px;margin-top:8px;display:flex;gap:14px;flex-wrap:wrap">
          <span>API Mengantar: <b>${mengantarConfigured ? "✅ Terhubung" : "⚠️ Belum diisi"}</b></span>
          <span>Auto-GET Detail Mengantar: <b>${config.auto_fetch_mengantar_detail !== false ? "ON" : "OFF"}</b></span>
          <span>Keamanan Webhook: <b>${config.webhook_auth_mode === "STRICT" ? "🔒 Ketat (Strict)" : "🔓 Fleksibel (Mengantar + n8n)"}</b></span>
          <span>Update Ongkir &amp; Fee COD: <b>${config.update_shipping_and_fee ? "ON" : "OFF"}</b></span>
          <span>Auto-RTS Loss: <b>${config.auto_create_rts_loss ? "ON" : "OFF"}</b></span>
          <span>Batas Hari: <b>Umur ${warnMin}–${macetGt} hr · Macet &gt; ${macetGt} hr · Tidak Update &gt; ${staleGt} hr</b></span>
          <span>Kuota Log Disk: <b>${logStats.count} / ${logStats.maxRows} baris</b> (Retensi ${logStats.retentionDays} hari)</span>
        </div>
        ${authInsecureAutoSettle ? `<div class="error-box" style="margin-top:8px;font-size:11.5px">⚠️ <b>Peringatan Keamanan:</b> Mode <b>Auto-Settle</b> aktif saat Keamanan Webhook masih <b>Fleksibel</b> tanpa Secret/Signature. Aktifkan Mode Ketat &amp; isi Webhook Secret di Pengaturan.</div>` : ""}
      </div>

      <div class="kpi-grid cod-kpi-grid" style="margin-bottom:14px">
        <div class="card kpi clickable ${codStatusFilter === "UNSETTLED" ? "kpi-active" : ""}" data-kpi-filter="UNSETTLED">
          <div class="kpi-label">💰 Total Piutang COD Belum Cair</div>
          <div class="kpi-val">${rp(kpi.totalUnsettledAmount)}</div>
          <div class="kpi-sub">${kpi.totalUnsettledCount} paket aktif</div>
        </div>
        <div class="card kpi clickable ${codStatusFilter === "ON_GOING" ? "kpi-active" : ""}" data-kpi-filter="ON_GOING">
          <div class="kpi-label">🚚 Dalam Pengiriman (ON GOING)</div>
          <div class="kpi-val">${rp(kpi.onGoingAmount)}</div>
          <div class="kpi-sub">${kpi.onGoingCount} paket di kurir</div>
        </div>
        <div class="card kpi clickable ${codStatusFilter === "STALE_TRACKING" ? "kpi-active" : ""}" data-kpi-filter="STALE_TRACKING">
          <div class="kpi-label">⏱️ Tidak Update &gt; ${staleGt} Hari</div>
          <div class="kpi-val" style="color:${kpi.staleTrackingCount > 0 ? "var(--coral)" : "inherit"}">${kpi.staleTrackingCount} paket</div>
          <div class="kpi-sub">${rp(kpi.staleTrackingAmount)} resi stagnan</div>
        </div>
        <div class="card kpi clickable ${codStatusFilter === "DELIVERED_UNSETTLED" ? "kpi-active" : ""}" data-kpi-filter="DELIVERED_UNSETTLED">
          <div class="kpi-label">📦 Terkirim Belum Cair</div>
          <div class="kpi-val" style="color:var(--mint)">${rp(kpi.deliveredUnsettledAmount)}</div>
          <div class="kpi-sub">${kpi.deliveredUnsettledCount} paket DELIVERED</div>
        </div>
        <div class="card kpi clickable ${codStatusFilter === "AGING_WARN" || codStatusFilter === "AGING_8_14" ? "kpi-active" : ""}" data-kpi-filter="AGING_WARN">
          <div class="kpi-label">⚠️ Umur ${warnMin}–${macetGt} Hari</div>
          <div class="kpi-val" style="color:var(--gold)">${kpi.agingWarnCount} paket</div>
          <div class="kpi-sub">Perlu follow-up ekspedisi</div>
        </div>
        <div class="card kpi clickable ${codStatusFilter === "AGING_OVERDUE" || codStatusFilter === "AGING_15_PLUS" ? "kpi-active" : ""}" data-kpi-filter="AGING_OVERDUE">
          <div class="kpi-label">🚨 Macet &gt; ${macetGt} Hari</div>
          <div class="kpi-val" style="color:var(--coral)">${rp(kpi.agingOverdueAmount)}</div>
          <div class="kpi-sub">${kpi.agingOverdueCount} paket tertahan</div>
        </div>
      </div>

      <div class="op-pill-tabs" id="codSubTabs" style="margin-bottom:12px">
        <button class="tab ${codSubTab === "receivables" ? "active" : ""}" data-st="receivables">⏳ Daftar Piutang COD &amp; Aging (${rows.length})</button>
        <button class="tab ${codSubTab === "unmatched" ? "active" : ""}" data-st="unmatched">⚠️ Paket Belum Ada di Website ${unmatchedOpenCount > 0 ? `<span class="badge b-rts" style="margin-left:4px">${unmatchedOpenCount}</span>` : ""}</button>
        <button class="tab ${codSubTab === "logs" ? "active" : ""}" data-st="logs">📡 Log Webhook (${logStats.count})</button>
      </div>

      <div id="codSubBody"></div>
    `;

    $("#btnCopyWebhookUrl", body).onclick = () => {
      navigator.clipboard?.writeText(webhookUrl);
      toast("URL Webhook n8n disalin! Tempel ke node HTTP Request di n8n.");
    };

    $$("[data-kpi-filter]", body).forEach((k) => {
      k.onclick = () => {
        codSubTab = "receivables";
        codStatusFilter = k.dataset.kpiFilter;
        renderPiutangCod(body);
      };
    });

    $$("#codSubTabs .tab", body).forEach((b) => {
      b.onclick = () => { codSubTab = b.dataset.st; renderPiutangCod(body); };
    });

    const openCodSettingsModal = () => {
      const genSecret = () => Array.from(crypto.getRandomValues(new Uint8Array(16))).map((x) => x.toString(16).padStart(2, "0")).join("");
      let selectedMode = config.delivered_settlement_mode === "AUTO_SETTLE" ? "AUTO_SETTLE" : "WAITING_SETTLEMENT";
      openModal("⚙️ Pengaturan Piutang COD, Mode Pencairan & Disk", `
        <div class="form-grid" id="codCfgForm">
          <div class="full">
            <label style="margin-bottom:6px;display:block">Pilih Mode Akuntansi saat Status Paket <b>DELIVERED</b></label>
            <div class="cod-mode-switch-grid">
              <div class="cod-mode-card ${selectedMode === "WAITING_SETTLEMENT" ? "active" : ""}" data-pick-mode="WAITING_SETTLEMENT">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                  <b>⏳ Mode 1 (Default)</b>
                  <span class="badge ${selectedMode === "WAITING_SETTLEMENT" ? "b-est" : ""}" data-mode-tag="WAITING_SETTLEMENT">${selectedMode === "WAITING_SETTLEMENT" ? "✔ AKTIF" : "Pilih"}</span>
                </div>
                <div class="hint" style="font-size:11px;margin-top:4px">Masuk daftar <b>Piutang COD</b> (status <code>ESTIMATED</code>) sampai direkonsiliasi / diklik <b>Cair</b>.</div>
              </div>
              <div class="cod-mode-card ${selectedMode === "AUTO_SETTLE" ? "active" : ""}" data-pick-mode="AUTO_SETTLE">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                  <b>⚡ Mode 2 (Auto-Settle)</b>
                  <span class="badge ${selectedMode === "AUTO_SETTLE" ? "b-settled" : ""}" data-mode-tag="AUTO_SETTLE">${selectedMode === "AUTO_SETTLE" ? "✔ AKTIF" : "Pilih"}</span>
                </div>
                <div class="hint" style="font-size:11px;margin-top:4px">Begitu status kurir <b>DELIVERED</b>, otomatis langsung dianggap <b>Cair (SETTLED)</b>.</div>
              </div>
            </div>
            <input type="hidden" name="delivered_settlement_mode" id="inpDeliveredMode" value="${selectedMode}" />
          </div>

          <div class="full" style="border-top:1px solid var(--border);padding-top:10px;margin-top:2px"><b>⏱️ Batas Hari Monitoring Piutang &amp; Resi Stagnan</b></div>
          <div><label>Mulai Umur Peringatan (Hari)</label><input name="aging_warn_min_days" type="number" min="1" max="90" value="${warnMin}" /><div class="hint" style="font-size:10.5px">Default: 8 (menjadi rentang ${warnMin}–${macetGt} hr)</div></div>
          <div><label>Batas Macet &gt; (Hari)</label><input name="aging_macet_gt_days" type="number" min="2" max="180" value="${macetGt}" /><div class="hint" style="font-size:10.5px">Default: 14 (Macet &gt; ${macetGt} hari)</div></div>
          <div><label>Tidak Update Resi &gt; (Hari)</label><input name="stale_tracking_gt_days" type="number" min="1" max="90" value="${staleGt}" /><div class="hint" style="font-size:10.5px">Default: 5 (ON GOING tanpa update &gt; ${staleGt} hr)</div></div>
          <div><label>Rentang Hari Pencocokan WA (hari)</label><input name="match_window_days" type="number" min="7" max="180" value="${config.match_window_days || 45}" /></div>

          <div class="full" style="border-top:1px solid var(--border);padding-top:10px;margin-top:2px"><b>🔗 URL Webhook Langsung Mengantar</b></div>
          <div class="full">
            <label>Endpoint Webhook Mengantar (mendukung <code>x-signature</code> &amp; <code>x-timestamp</code>, otomatis <code>GET ?order_id=...</code>)</label>
            <div style="display:flex;gap:6px;align-items:center">
              <input id="codMengantarUrlBox" class="mono" readonly value="${esc(mengantarWebhookUrl)}" style="font-size:11.5px;padding:7px 10px" />
              <button type="button" class="btn btn-secondary" id="btnCopyMengantarUrl" style="white-space:nowrap;padding:7px 11px;font-size:12px">📋 Copy Mengantar</button>
            </div>
          </div>

          ${can("users") ? `
          <div class="full" style="border-top:1px solid var(--border);padding-top:10px;margin-top:2px"><b>🔗 Kredensial API Mengantar &amp; Keamanan Webhook (Khusus Owner)</b></div>
          <div class="full"><label>MENGANTAR API KEY ${mengantarConfigured ? "(✔ Tersimpan)" : "(Belum diisi)"}</label><input name="mengantarApiKey" type="password" placeholder="Kosongkan jika tidak ingin mengubah API Key Mengantar..." /></div>
          <div><label>Mengantar Webhook Secret (<code>x-signature</code>) ${mengantarWebhookSecretConfigured ? "✔" : ""}</label><input name="mengantarWebhookSecret" type="password" placeholder="Webhook Secret dari dashboard Mengantar..." /></div>
          <div><label>Mode Keamanan Webhook</label><select name="webhook_auth_mode">
            <option value="FLEXIBLE" ${config.webhook_auth_mode !== "STRICT" ? "selected" : ""}>Fleksibel (Terima Mengantar &amp; n8n)</option>
            <option value="STRICT" ${config.webhook_auth_mode === "STRICT" ? "selected" : ""}>Ketat / Strict (Wajib Signature / Token)</option>
          </select></div>
          <div class="full">
            <label>Secret Token Webhook n8n (Opsional — Keamanan 24/7)</label>
            <div style="display:flex;gap:6px">
              <input name="webhookInboundSecret" id="inpCodSecret" value="${esc(webhookSecretValue || "")}" placeholder="Kosongkan atau klik Generate Token" />
              <button type="button" class="btn btn-secondary" id="btnGenSecret">🔑 Generate</button>
            </div>
          </div>` : ""}
          <div class="full"><label class="conn-check"><input type="checkbox" name="auto_fetch_mengantar_detail" ${config.auto_fetch_mengantar_detail !== false ? "checked" : ""} /><span>Otomatis panggil <code>GET /order?order_id=...</code> ke Mengantar saat webhook hanya mengirim data ringkas</span></label></div>
          <div class="full"><label class="conn-check"><input type="checkbox" name="update_shipping_and_fee" ${config.update_shipping_and_fee ? "checked" : ""} /><span>Otomatis update Ongkir (<code>price</code>) &amp; Fee COD (<code>estimatedPrice - price</code>) dari Mengantar</span></label></div>
          <div class="full"><label class="conn-check"><input type="checkbox" name="auto_create_rts_loss" ${config.auto_create_rts_loss ? "checked" : ""} /><span>Otomatis tandai order VOID &amp; buat catatan kerugian RTS saat status RTS</span></label></div>
          <div class="full" style="border-top:1px solid var(--border);padding-top:10px;margin-top:4px"><b>🛡️ Pengaman Disk Server (Khusus Tabel Log Teknis — Tidak Menghapus Paket Belum Terdaftar)</b></div>
          <div><label>Batas Maksimal Baris Log</label><input name="max_log_rows" type="number" min="100" max="10000" value="${config.max_log_rows || 1000}" /></div>
          <div><label>Retensi Umur Log (Hari)</label><input name="retention_days" type="number" min="1" max="90" value="${config.retention_days || 14}" /></div>
          <div class="full"><label class="conn-check"><input type="checkbox" name="skip_duplicate_noop_logs" ${config.skip_duplicate_noop_logs ? "checked" : ""} /><span>Gabungkan log duplikat berulang (No-Op / Unmatched sama) ke 1 baris dengan <code>repeat_count</code></span></label></div>
        </div>`, [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan Pengaturan", onClick: (btn) => withBtn(btn, async () => {
          const v = readForm($("#codCfgForm"));
          await api("/finance/cod-config", { method: "PUT", body: v });
          toast("Pengaturan Piutang COD, Batas Hari & Pengaman Disk tersimpan.");
          closeModal();
          await renderPiutangCod(body);
        }) }
      ]);
      const mb = $("#modalBody");
      const btnCopyMengantar = $("#btnCopyMengantarUrl", mb);
      if (btnCopyMengantar) {
        btnCopyMengantar.onclick = () => {
          navigator.clipboard?.writeText(mengantarWebhookUrl);
          toast("URL Webhook Langsung Mengantar disalin! Tempel di dashboard Mengantar.");
        };
      }
      const btnGen = $("#btnGenSecret", mb);
      if (btnGen) btnGen.onclick = () => { $("#inpCodSecret", mb).value = genSecret(); };
      $$("[data-pick-mode]", mb).forEach((card) => {
        card.onclick = () => {
          selectedMode = card.dataset.pickMode;
          $("#inpDeliveredMode", mb).value = selectedMode;
          $$("[data-pick-mode]", mb).forEach((c) => {
            const isSel = c.dataset.pickMode === selectedMode;
            c.classList.toggle("active", isSel);
            const tag = $("[data-mode-tag]", c);
            if (tag) {
              tag.textContent = isSel ? "✔ AKTIF" : "Pilih";
              tag.className = `badge ${isSel ? (selectedMode === "AUTO_SETTLE" ? "b-settled" : "b-est") : ""}`;
            }
          });
        };
      });
    };
    $("#btnCodSettings", body).onclick = openCodSettingsModal;
    $("#btnQuickOpenModeSettings", body).onclick = openCodSettingsModal;

    $("#btnSyncMengantar", body).onclick = () => {
      const rRange = ODA.resolveRange();
      openModal("🔄 Tarik & Sinkronisasi Order dari API Mengantar", `
        <p class="hint" style="margin-top:0">Mengambil daftar order langsung dari <code>api-public.mengantar.com</code> memakai pagination cursor, lalu mencocokkan via Resi, Order ID, atau Nomor WhatsApp.</p>
        <div class="form-grid" id="mengantarSyncForm">
          <div><label>Dari Tanggal (WIB)</label><input type="date" name="since" value="${rRange.since}" /></div>
          <div><label>Sampai Tanggal (WIB)</label><input type="date" name="until" value="${rRange.until}" /></div>
          <div><label>Filter Kurir</label><select name="courier">
            <option value="ALL">Semua Kurir</option>
            <option value="JT">J&amp;T (JT)</option>
            <option value="JNE">JNE</option>
            <option value="spx">SPX</option>
            <option value="iDexpress">iDexpress</option>
            <option value="SiCepat">SiCepat</option>
            <option value="Sap">SAP</option>
            <option value="anteraja">AnterAja</option>
            <option value="lion">Lion Parcel</option>
            <option value="pos">POS Indonesia</option>
          </select></div>
          <div><label>Jenis Pembayaran</label><select name="cod"><option value="COD">Hanya COD</option><option value="ALL">Semua (COD &amp; Non-COD)</option></select></div>
          <div class="full"><label>Filter Status</label><select name="status">
            <option value="ALL">Semua Status</option>
            <option value="DELIVERED">DELIVERED</option>
            <option value="RTS">RTS</option>
            <option value="DELIVERED_PENDING,RTS">DELIVERED_PENDING &amp; RTS</option>
          </select></div>
        </div>`, [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "🚀 Tarik & Sinkronkan Sekarang", onClick: (btn) => withBtn(btn, async () => {
          const r = await api("/finance/mengantar/sync", { method: "POST", body: readForm($("#mengantarSyncForm")) });
          toast(`Sync Mengantar selesai: ${r.total} order dibaca · ${r.matchedUpdated} diupdate · ${r.matchedNoop} sama · ${r.unmatched} belum ada di web.`);
          closeModal();
          await renderPiutangCod(body);
        }) }
      ]);
    };

    $("#btnSimWebhook", body).onclick = () => {
      const sampleFull = {
        ORDER_ID: "261110KQ7M2D",
        cnote_no: "JJ6000001911",
        courier: "JT",
        status: "DELIVERED",
        RECEIVER_NAME: "Budi Santoso",
        RECEIVER_PHONE: "081234567890",
        RECEIVER_ADDR1: "Jalan Melati No. 5",
        RECEIVER_CITY: "JAKARTA SELATAN",
        COD_AMOUNT: 142000,
        GOODS_AMOUNT: 142000,
        price: 12000,
        estimatedPrice: 16260,
        WEIGHT: 1,
        GOODS_DESC: "2x Pedas Sedang 500g",
        createdAt: new Date().toISOString(),
        lastStatusChange: new Date().toISOString()
      };
      const sampleConcise = {
        cnote_no: "JNE1234567890",
        order_id: "261110HX4B6V",
        courier: "JNE",
        status_category: "DELIVERED"
      };
      openModal("🧪 Simulasi Test Webhook Masuk", `
        <p class="hint" style="margin-top:0">Pilih preset di bawah untuk menguji <b>Webhook Ringkas Mengantar</b> (otomatis GET detail via API Mengantar) atau <b>Payload Lengkap n8n</b>.</p>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
          <button type="button" class="link-chip" id="btnPresetConcise">⚡ Preset Ringkas Mengantar (order_id)</button>
          <button type="button" class="link-chip" id="btnPresetFull">📦 Preset Lengkap n8n (RECEIVER_PHONE)</button>
        </div>
        <textarea id="simPayloadBox" class="mono" style="width:100%;min-height:240px;font-size:12px">${esc(JSON.stringify(sampleFull, null, 2))}</textarea>
      `, [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "▶️ Jalankan Simulasi", onClick: (btn) => withBtn(btn, async () => {
          const parsed = JSON.parse($("#simPayloadBox", $("#modalBody")).value);
          const r = await api("/finance/webhook-logs/simulate", { method: "POST", body: parsed });
          toast(`Simulasi selesai: ${r.hydrated ? `${r.hydrated} Auto-GET Mengantar · ` : ""}${r.matchedUpdated} diupdate · ${r.matchedNoop} no-op · ${r.unmatched} belum ada di web.`);
          closeModal();
          await renderPiutangCod(body);
        }) }
      ]);
      $("#btnPresetConcise", $("#modalBody")).onclick = () => { $("#simPayloadBox", $("#modalBody")).value = JSON.stringify(sampleConcise, null, 2); };
      $("#btnPresetFull", $("#modalBody")).onclick = () => { $("#simPayloadBox", $("#modalBody")).value = JSON.stringify(sampleFull, null, 2); };
    };

    const subBody = $("#codSubBody", body);
    if (codSubTab === "receivables") {
      renderCodReceivablesTable(subBody, body, rows, statusBadge, agingBadge, { warnMin, macetGt, staleGt });
    } else if (codSubTab === "unmatched") {
      await renderCodUnmatchedTab(subBody, body, statusBadge);
    } else {
      await renderCodWebhookLogsTab(subBody, body, config);
    }
  }

  function renderCodReceivablesTable(subBody, parentBody, rows, statusBadge, agingBadge, thresholds = {}) {
    const { warnMin = 8, macetGt = 14, staleGt = 5 } = thresholds;
    const couriers = [...new Set(rows.map((r) => r.courier).filter(Boolean))];
    subBody.innerHTML = `
      <div class="card panel">
        <div class="filter-row" style="margin-bottom:12px">
          <select id="codFStatus" style="max-width:240px">
            <option value="UNSETTLED" ${codStatusFilter === "UNSETTLED" ? "selected" : ""}>Semua Belum Cair (ESTIMATED)</option>
            <option value="DELIVERED_UNSETTLED" ${codStatusFilter === "DELIVERED_UNSETTLED" ? "selected" : ""}>Sudah DELIVERED Belum Cair</option>
            <option value="ON_GOING" ${codStatusFilter === "ON_GOING" ? "selected" : ""}>Dalam Pengiriman (ON GOING)</option>
            <option value="STALE_TRACKING" ${codStatusFilter === "STALE_TRACKING" ? "selected" : ""}>Resi Tidak Update &gt; ${staleGt} Hari</option>
            <option value="AGING_WARN" ${codStatusFilter === "AGING_WARN" || codStatusFilter === "AGING_8_14" ? "selected" : ""}>Umur ${warnMin}–${macetGt} Hari</option>
            <option value="AGING_OVERDUE" ${codStatusFilter === "AGING_OVERDUE" || codStatusFilter === "AGING_15_PLUS" ? "selected" : ""}>Macet &gt; ${macetGt} Hari</option>
            <option value="SETTLED" ${codStatusFilter === "SETTLED" ? "selected" : ""}>Sudah Cair (SETTLED)</option>
            <option value="ALL" ${codStatusFilter === "ALL" ? "selected" : ""}>Semua Order COD</option>
          </select>
          <select id="codFCourier" style="max-width:160px">
            <option value="ALL">Semua Kurir</option>
            ${couriers.map((c) => `<option value="${esc(c)}" ${codCourierFilter === c ? "selected" : ""}>${esc(c)}</option>`).join("")}
          </select>
          <input id="codFSearch" placeholder="Cari nama, WA (628...), resi, ID order..." value="${esc(codSearchText)}" style="flex:1;min-width:200px" />
          <button class="btn btn-secondary" id="btnCodFilter">🔍 Terapkan</button>
          <button class="btn btn-primary" id="btnBulkSettle" style="display:none">✅ Cairkan Terpilih (<span id="bulkCnt">0</span>)</button>
        </div>

        <div class="table-wrap"><table>
          <thead><tr>
            <th style="width:28px"><input type="checkbox" id="chkAllCod" /></th>
            <th>Tanggal</th><th>Pelanggan &amp; WA</th><th>Resi / Kurir</th>
            <th class="r">Nominal COD</th><th class="r">Ongkir + Fee</th><th class="r">Est. Cair</th>
            <th>Umur</th><th>Status</th><th>Aksi</th>
          </tr></thead>
          <tbody>${rows.map((o) => `<tr>
            <td>${o.finance_status !== "SETTLED" ? `<input type="checkbox" class="chkCodRow" value="${o.id}" />` : ""}</td>
            <td><b>${fmtDate(o.order_date)}</b>${o.delivered_at ? `<div class="hint" style="font-size:10.5px">Tiba: ${fmtDate(o.delivered_at)}</div>` : ""}</td>
            <td class="wrap"><b>${esc(o.customer_name)}</b><div class="hint mono" style="font-size:11px">${esc(o.customer_wa || "—")} · ${esc(o.external_order_id)}</div></td>
            <td class="wrap"><span class="mono" style="font-size:11.5px">${esc(o.resi_number || "—")}</span><div class="hint">${esc(o.courier || o.aggregator || "—")} ${o.tracking_status_raw ? `· ${esc(o.tracking_status_raw)}` : ""}</div></td>
            <td class="r">${rp(o.gross_amount)}</td>
            <td class="r hint">${rp(Number(o.shipping_cost || 0) + Number(o.platform_or_cod_fee || 0))}</td>
            <td class="r"><b>${rp(o.finance_status === "SETTLED" && o.actual_net_payout !== null ? o.actual_net_payout : o.estimated_net_payout)}</b></td>
            <td>${agingBadge(o.aging_days, o.finance_status, o.delivery_status, o.stale_days, o.is_stale)}</td>
            <td>${statusBadge(o.delivery_status)}</td>
            <td><div class="row-actions">
              ${o.finance_status !== "SETTLED" ? `<button class="btn btn-primary" style="padding:4px 9px;font-size:11px" data-settle-one="${o.id}">✅ Cair</button>` : `<span class="hint" style="font-size:11px">${fmtDate(o.settled_date)}</span>`}
              ${(o.mengantar_order_id || o.resi_number) ? `<button class="icon-btn" title="Lacak Kurir &amp; Bukti Foto Mengantar" data-track-order="${esc(o.mengantar_order_id || "")}" data-track-resi="${esc(o.resi_number || "")}">🚚</button>` : ""}
            </div></td>
          </tr>`).join("") || `<tr><td colspan="10" style="text-align:center;padding:26px" class="hint">Tidak ada data Piutang COD pada filter ini.</td></tr>`}</tbody>
        </table></div>
      </div>`;

    const applyFilter = () => {
      codStatusFilter = $("#codFStatus", subBody).value;
      codCourierFilter = $("#codFCourier", subBody).value;
      codSearchText = $("#codFSearch", subBody).value.trim();
      renderPiutangCod(parentBody);
    };
    $("#btnCodFilter", subBody).onclick = applyFilter;
    $("#codFStatus", subBody).onchange = applyFilter;
    $("#codFCourier", subBody).onchange = applyFilter;
    $("#codFSearch", subBody).onkeydown = (e) => { if (e.key === "Enter") applyFilter(); };

    const updateBulkBtn = () => {
      const checked = $$(".chkCodRow:checked", subBody).map((c) => c.value);
      const btn = $("#btnBulkSettle", subBody);
      $("#bulkCnt", subBody).textContent = checked.length;
      btn.style.display = checked.length > 0 ? "inline-flex" : "none";
      return checked;
    };
    $("#chkAllCod", subBody).onchange = (e) => {
      $$(".chkCodRow", subBody).forEach((c) => { c.checked = e.target.checked; });
      updateBulkBtn();
    };
    $$(".chkCodRow", subBody).forEach((c) => { c.onchange = updateBulkBtn; });

    $("#btnBulkSettle", subBody).onclick = (e) => withBtn(e.currentTarget, async () => {
      const ids = updateBulkBtn();
      if (!ids.length) return;
      const r = await api("/finance/cod-settle", { method: "POST", body: { orderIds: ids, settled_date: today(), settlement_ref: "Pencairan COD Massal" } });
      toast(`${r.settledCount} pesanan COD berhasil ditandai Cair (SETTLED).`);
      await renderPiutangCod(parentBody);
    });

    const rowMap = Object.fromEntries(rows.map((r) => [r.id, r]));
    $$("[data-settle-one]", subBody).forEach((b) => {
      b.onclick = () => {
        const o = rowMap[b.dataset.settleOne];
        openModal(`✅ Tandai Cair COD — ${o.customer_name}`, `
          <div class="form-grid" id="settleOneForm">
            <div><label>Dana Cair Aktual (Rp)</label><input type="number" name="actual_net_payout" value="${Math.round(Number(o.estimated_net_payout || 0))}" /></div>
            <div><label>Tanggal Cair</label><input type="date" name="settled_date" value="${today()}" /></div>
            <div class="full"><label>Referensi Mutasi / Batch</label><input name="settlement_ref" value="Pencairan COD Mengantar" /></div>
          </div>`, [
          { label: "Batal", cls: "btn-secondary", onClick: closeModal },
          { label: "✅ Simpan Cair (SETTLED)", onClick: (btn) => withBtn(btn, async () => {
            const v = readForm($("#settleOneForm"));
            await api("/finance/cod-settle", { method: "POST", body: { orderId: o.id, ...v } });
            toast(`COD ${o.external_order_id} ditandai SETTLED.`);
            closeModal();
            await renderPiutangCod(parentBody);
          }) }
        ]);
      };
    });

    $$("[data-track-order]", subBody).forEach((b) => {
      b.onclick = () => withBtn(b, async () => {
        const oid = b.dataset.trackOrder;
        const resi = b.dataset.trackResi;
        const qs = oid ? `order_id=${encodeURIComponent(oid)}` : `tracking_id=${encodeURIComponent(resi)}`;
        const { order: m } = await api(`/finance/mengantar/track?${qs}`);
        if (!m) return toast("Order tidak ditemukan di Mengantar.");
        const proofs = (m.proofHistory || []).map((p) => `
          <div style="margin-bottom:8px">
            <div class="hint">${esc(p.status)} · ${esc(p.date || "")}</div>
            ${p.photo ? `<a href="${esc(p.photo)}" target="_blank" rel="noopener"><img src="${esc(p.photo)}" style="max-width:220px;border-radius:8px;border:1px solid var(--border);margin-top:4px" /></a>` : ""}
            ${p.video ? `<div style="margin-top:4px"><a href="${esc(p.video)}" target="_blank" rel="noopener" class="link-chip">🎥 Buka Video Bukti</a></div>` : ""}
          </div>`).join("");
        const hist = (m.history || []).slice().reverse().map((hItem) => `
          <div class="track-step">
            <div class="track-dot"></div>
            <div><b>${esc(hItem.date || "")}</b> ${hItem.code ? `<span class="badge b-ch">${esc(hItem.code)}</span>` : ""}<div class="hint">${esc(hItem.desc || "")} ${hItem.location ? `(${esc(hItem.location)})` : ""}</div>${hItem.proofUrl ? `<div style="margin-top:4px"><a href="${esc(hItem.proofUrl)}" target="_blank" rel="noopener"><img src="${esc(hItem.proofUrl)}" style="max-width:190px;border-radius:8px;border:1px solid var(--border)" /></a></div>` : ""}</div>
          </div>`).join("");
        openModal(`🚚 Tracking Live Mengantar — ${esc(m.cnote_no || m.ORDER_ID)}`, `
          <div class="hint" style="margin-bottom:10px">Kurir: <b>${esc(m.courier || "—")}</b> · Status: <b>${esc(m.status || "—")}</b> · Penerima: <b>${esc(m.RECEIVER_NAME || "—")}</b></div>
          ${proofs ? `<div style="margin-bottom:12px"><b>📸 Bukti Pengiriman:</b>${proofs}</div>` : ""}
          <div style="max-height:300px;overflow-y:auto">${hist || `<div class="hint">Belum ada riwayat scan kurir.</div>`}</div>
        `, [{ label: "Tutup", cls: "btn-secondary", onClick: closeModal }]);
      });
    });
  }

  async function renderCodUnmatchedTab(subBody, parentBody, statusBadge) {
    const { rows } = await api(`/finance/unmatched-shipments?status=${encodeURIComponent(unmatchedFilter)}`);
    subBody.innerHTML = `
      <div class="card panel">
        <div class="success-box" style="margin-bottom:12px;font-size:12px">
          🛡️ <b>Tabel Permanen Terpisah dari Log Webhook:</b> Data paket di sini <b>TIDAK PERNAH ikut terhapus</b> saat Log Webhook dibersihkan, dan otomatis terhubung jika CS menyusul menginput order dengan nomor WA yang sama.
        </div>
        <div class="filter-row" style="margin-bottom:12px">
          <select id="unmFilter" style="max-width:220px">
            <option value="OPEN" ${unmatchedFilter === "OPEN" ? "selected" : ""}>Belum Terhubung (OPEN)</option>
            <option value="RESOLVED" ${unmatchedFilter === "RESOLVED" ? "selected" : ""}>Sudah Terselesaikan (RESOLVED)</option>
            <option value="IGNORED" ${unmatchedFilter === "IGNORED" ? "selected" : ""}>Diabaikan (IGNORED)</option>
            <option value="ALL" ${unmatchedFilter === "ALL" ? "selected" : ""}>Semua</option>
          </select>
          <button class="btn btn-primary" id="btnRematchAll">🔄 Cocokkan Ulang Semua</button>
        </div>

        <div class="table-wrap"><table>
          <thead><tr>
            <th>Update Terakhir</th><th>Penerima &amp; WA</th><th>Resi / Order ID Mengantar</th>
            <th class="r">COD / Barang</th><th class="r">Ongkir / Est.</th><th>Status</th><th>Solusi Cepat</th>
          </tr></thead>
          <tbody>${rows.map((u) => `<tr>
            <td>${new Date(u.last_seen_at).toLocaleString("id-ID")}<div class="hint" style="font-size:10.5px">${esc(u.source)} · ${u.hit_count}x update</div></td>
            <td class="wrap"><b>${esc(u.receiver_name || "—")}</b><div class="mono hint" style="font-size:11px">${esc(u.normalized_wa || u.raw_phone || "—")}</div><div class="hint" style="font-size:10.5px">${esc((u.goods_desc || "").slice(0, 60))}</div></td>
            <td class="wrap"><span class="mono" style="font-size:11.5px">${esc(u.resi_number || "—")}</span><div class="hint">${esc(u.courier || "—")} · ${esc(u.external_order_id || "—")}</div></td>
            <td class="r"><b>${rp(u.cod_amount || u.goods_amount)}</b></td>
            <td class="r hint">${rp(u.shipping_price)}<div style="font-size:10.5px">Est: ${rp(u.estimated_price)}</div></td>
            <td>${statusBadge(u.mapped_status)}<div class="hint" style="font-size:10.5px">${esc(u.raw_status)}</div></td>
            <td>${u.resolution_status === "OPEN" ? `<div class="row-actions" style="flex-wrap:wrap;gap:4px">
              <button class="btn btn-primary" style="padding:4px 8px;font-size:11px" data-unm-create="${u.id}">➕ Buat Order</button>
              <button class="btn btn-secondary" style="padding:4px 8px;font-size:11px" data-unm-link="${u.id}">🔗 Hubungkan</button>
              <button class="icon-btn" title="Abaikan" data-unm-ignore="${u.id}">🙈</button>
            </div>` : `<span class="badge ${u.resolution_status === "RESOLVED" ? "b-settled" : "b-est"}">${esc(u.resolution_status)} ${u.resolved_order_ext_id ? `(${esc(u.resolved_order_ext_id)})` : ""}</span>`}</td>
          </tr>`).join("") || `<tr><td colspan="7" style="text-align:center;padding:26px" class="hint">Tidak ada paket pada antrean ini. Semua data sudah cocok!</td></tr>`}</tbody>
        </table></div>
      </div>`;

    $("#unmFilter", subBody).onchange = (e) => { unmatchedFilter = e.target.value; renderPiutangCod(parentBody); };
    $("#btnRematchAll", subBody).onclick = (e) => withBtn(e.currentTarget, async () => {
      const r = await api("/finance/unmatched-shipments/rematch", { method: "POST" });
      toast(`Dipindai ${r.scanned} paket · ${r.matched} berhasil dicocokkan ke order website.`);
      await renderPiutangCod(parentBody);
    });

    $$("[data-unm-create]", subBody).forEach((b) => {
      b.onclick = () => withBtn(b, async () => {
        const r = await api(`/finance/unmatched-shipments/${b.dataset.unmCreate}/create-order`, { method: "POST" });
        toast(`Order ${r.order.external_order_id} dibuat (${r.order.items_summary || "SKU otomatis"}). Dapat diedit di Operasional Order.`);
        await renderPiutangCod(parentBody);
      });
    });

    $$("[data-unm-ignore]", subBody).forEach((b) => {
      b.onclick = () => withBtn(b, async () => {
        await api(`/finance/unmatched-shipments/${b.dataset.unmIgnore}/ignore`, { method: "POST" });
        toast("Paket ditandai IGNORED.");
        await renderPiutangCod(parentBody);
      });
    });

    $$("[data-unm-link]", subBody).forEach((b) => {
      b.onclick = async () => {
        const unmId = b.dataset.unmLink;
        const { orders } = await api(`/orders?since=2020-01-01&until=${today()}&channel=ALL`);
        openModal("🔗 Hubungkan Paket ke Order Existing", `
          <p class="hint" style="margin-top:0">Pilih pesanan di website jika nomor HP penerima berbeda dengan nomor WA chat CS. Setelah terhubung, resi &amp; Order ID akan terkunci untuk update selanjutnya.</p>
          <input id="linkSearchBox" placeholder="Ketik nama pelanggan / no WA / ID order..." style="margin-bottom:10px" />
          <div id="linkOrderList" style="max-height:280px;overflow-y:auto;display:flex;flex-direction:column;gap:6px"></div>
        `, [{ label: "Batal", cls: "btn-secondary", onClick: closeModal }]);

        const modalBody = $("#modalBody");
        const drawList = (q = "") => {
          const ql = q.toLowerCase();
          const list = orders.filter((o) =>
            !ql || String(o.customer_name || "").toLowerCase().includes(ql) || String(o.customer_wa || "").includes(ql) || String(o.external_order_id || "").toLowerCase().includes(ql)
          ).slice(0, 30);
          $("#linkOrderList", modalBody).innerHTML = list.map((o) => `
            <div class="card panel" style="padding:9px 12px;display:flex;justify-content:space-between;align-items:center;gap:8px">
              <div><b>${esc(o.customer_name)}</b> <span class="mono hint">${esc(o.customer_wa || "")}</span><div class="hint" style="font-size:11px">${fmtDate(o.order_date)} · ${esc(o.external_order_id)} · ${rp(o.gross_amount)}</div></div>
              <button class="btn btn-primary" style="padding:5px 10px;font-size:11.5px" data-pick-order="${o.id}">Pilih</button>
            </div>`).join("") || `<div class="hint">Order tidak ditemukan.</div>`;
          $$("[data-pick-order]", modalBody).forEach((pb) => {
            pb.onclick = () => withBtn(pb, async () => {
              await api(`/finance/unmatched-shipments/${unmId}/link-order`, { method: "POST", body: { order_id: pb.dataset.pickOrder } });
              toast("Paket berhasil dihubungkan ke pesanan.");
              closeModal();
              await renderPiutangCod(parentBody);
            });
          });
        };
        drawList();
        $("#linkSearchBox", modalBody).oninput = (e) => drawList(e.target.value);
      };
    });
  }

  async function renderCodWebhookLogsTab(subBody, parentBody, config) {
    const { rows, stats } = await api(`/finance/webhook-logs?status=${encodeURIComponent(logFilter)}`);
    const badgeFor = (s) => {
      if (s === "MATCHED_UPDATED") return `<span class="badge b-settled">COCOK &amp; UPDATE</span>`;
      if (s === "MATCHED_NOOP") return `<span class="badge b-ch">SAMA (NO-OP)</span>`;
      if (s === "UNMATCHED") return `<span class="badge b-est">BELUM ADA DI WEB</span>`;
      return `<span class="badge b-rts">ERROR</span>`;
    };
    subBody.innerHTML = `
      <div class="card panel">
        <div class="filter-row" style="justify-content:space-between;margin-bottom:12px">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <select id="logFilterSel" style="max-width:220px">
              <option value="ALL" ${logFilter === "ALL" ? "selected" : ""}>Semua Log</option>
              <option value="MATCHED_UPDATED" ${logFilter === "MATCHED_UPDATED" ? "selected" : ""}>Cocok &amp; Update</option>
              <option value="MATCHED_NOOP" ${logFilter === "MATCHED_NOOP" ? "selected" : ""}>Sama (No-Op)</option>
              <option value="UNMATCHED" ${logFilter === "UNMATCHED" ? "selected" : ""}>Belum Ada di Web</option>
              <option value="ERROR" ${logFilter === "ERROR" ? "selected" : ""}>Error</option>
            </select>
            <span class="hint" style="font-size:12px">📊 Disk Log: <b>${stats.count} / ${stats.maxRows} baris</b> (~${stats.approxKb} KB) · Retensi <b>${stats.retentionDays} hari</b></span>
          </div>
          <div style="display:flex;gap:6px">
            <button class="btn btn-secondary" id="btnCleanOldLogs" style="font-size:12px">🧹 Bersihkan Log Lama</button>
            <button class="btn btn-secondary" id="btnClearAllLogs" style="font-size:12px;color:var(--coral)">🗑️ Kosongkan Log</button>
          </div>
        </div>

        <div class="table-wrap"><table>
          <thead><tr><th>Waktu</th><th>Sumber</th><th>Penerima &amp; WA</th><th>Resi / Status</th><th>Hasil</th><th>Ringkasan</th><th>JSON</th></tr></thead>
          <tbody>${rows.map((l) => `<tr>
            <td style="white-space:nowrap">${new Date(l.received_at).toLocaleString("id-ID")}</td>
            <td><span class="badge b-ch">${esc(l.source)}</span></td>
            <td class="wrap"><b>${esc(l.receiver_name || "—")}</b><div class="mono hint" style="font-size:11px">${esc(l.normalized_wa || l.raw_phone || "—")}</div></td>
            <td class="wrap"><span class="mono" style="font-size:11px">${esc(l.resi_number || l.external_order_id || "—")}</span><div class="hint">${esc(l.courier || "—")} · ${esc(l.raw_status || "—")}</div></td>
            <td>${badgeFor(l.process_status)} ${l.repeat_count > 1 ? `<span class="badge b-est" title="Digabung otomatis oleh pengaman disk">×${l.repeat_count}</span>` : ""}</td>
            <td class="wrap" style="font-size:12px">${esc(l.summary || "—")}</td>
            <td><button class="icon-btn" data-log-json="${l.id}">🔍</button></td>
          </tr>`).join("") || `<tr><td colspan="7" style="text-align:center;padding:26px" class="hint">Belum ada log webhook masuk.</td></tr>`}</tbody>
        </table></div>
      </div>`;

    $("#logFilterSel", subBody).onchange = (e) => { logFilter = e.target.value; renderPiutangCod(parentBody); };
    $("#btnCleanOldLogs", subBody).onclick = (e) => withBtn(e.currentTarget, async () => {
      const r = await api("/finance/webhook-logs/cleanup", { method: "POST", body: {} });
      toast(`Pembersihan selesai: ${r.deletedByAge || 0} log lama + ${r.trimmedByQuota || 0} log melebihi kuota dihapus. Paket Belum Terdaftar tetap aman.`);
      await renderPiutangCod(parentBody);
    });
    $("#btnClearAllLogs", subBody).onclick = () => confirmDialog("Kosongkan semua log teknis webhook? (Tenang: daftar 'Paket Belum Ada di Website' TIDAK ikut terhapus)", async () => {
      await api("/finance/webhook-logs/cleanup", { method: "POST", body: { clearAll: true } });
      toast("Log teknis webhook dikosongkan.");
      await renderPiutangCod(parentBody);
    });

    const logMap = Object.fromEntries(rows.map((r) => [r.id, r]));
    $$("[data-log-json]", subBody).forEach((b) => {
      b.onclick = () => {
        const l = logMap[b.dataset.logJson];
        openModal("🔍 Detail Payload Webhook", `<pre class="mono" style="max-height:380px;overflow:auto;font-size:11.5px;background:var(--bg);padding:12px;border-radius:10px">${esc(JSON.stringify(l.raw_payload || {}, null, 2))}</pre>`, [{ label: "Tutup", cls: "btn-secondary", onClick: closeModal }]);
      };
    });
  }

  function renderSettlement(body) {
    body.innerHTML = `
      <div class="card panel">
        <div class="section-title" style="margin-top:0">📥 Upload & Rekonsiliasi File Pencairan (Settlement)</div>
        <p class="hint">Upload file Excel/CSV pencairan dari <b>Shopee (Penghasilan Saya)</b>, <b>TikTok Shop (Settlement)</b>, atau <b>KiriminAja / KomShip / Mengantar</b>. Sistem mencocokkan ID Pesanan / No. Resi, mengunci <b>Dana Cair Aktual</b>, mendeteksi selisih, dan menandai paket RTS otomatis.</p>
        <div class="form-grid" style="margin:14px 0">
          <div><label>Sumber Pencairan</label><input id="stSource" placeholder="Shopee / TikTok / KiriminAja..." value="Settlement Batch" /></div>
          <div><label>Tanggal Dana Cair</label><input type="date" id="stDate" value="${today()}" /></div>
          <div><label>File Excel / CSV</label><input type="file" id="stFile" accept=".xlsx,.xls,.csv" /></div>
        </div>
        <div style="display:flex;gap:8px">
          <button class="btn btn-secondary" id="btnStPrev">👁️ Preview Pencocokan</button>
          <button class="btn btn-primary" id="btnStRun">✅ Terapkan Settlement ke PostgreSQL & Sheets</button>
        </div>
        <div id="stOut" style="margin-top:14px"></div>
      </div>`;

    const run = (dryRun, btn) => withBtn(btn, async () => {
      const f = $("#stFile", body).files[0];
      if (!f) throw new Error("Pilih file pencairan (.xlsx / .csv) terlebih dahulu.");
      const fd = new FormData();
      fd.append("file", f);
      fd.append("dryRun", String(dryRun));
      fd.append("settled_date", $("#stDate", body).value);
      fd.append("source_label", $("#stSource", body).value);
      const r = await api("/finance/reconcile-settlement", { method: "POST", form: fd });
      $("#stOut", body).innerHTML = `
        <div class="success-box">Cocok: <b>${r.matched}</b> · ${dryRun ? "Preview siap diterapkan" : `<b>${r.settled}</b> SETTLED, <b>${r.markedRts}</b> ditandai RTS`} · Tidak ditemukan: ${r.unmatched.length}</div>
        ${r.variances.length ? `<div class="error-box">⚠️ ${r.variances.length} pesanan memiliki selisih potongan > 2% antara Estimasi vs Cair Aktual.</div>` : ""}
        <div class="table-wrap"><table>
          <thead><tr><th>ID Pesanan</th><th>Channel</th><th class="r">Est. Cair</th><th class="r">Cair Aktual</th><th class="r">Selisih</th><th>Status</th></tr></thead>
          <tbody>${r.preview.slice(0, 50).map((p) => `<tr>
            <td><b>${esc(p.external_order_id)}</b></td><td>${esc(p.channel)}</td>
            <td class="r">${rp(p.estimated)}</td><td class="r">${p.actual !== null ? rp(p.actual) : "—"}</td>
            <td class="r ${p.variance >= 0 ? "pos" : "neg"}">${rp(p.variance)}</td>
            <td>${p.isRts ? `<span class="badge b-rts">RTS</span>` : `<span class="badge b-settled">CAIR</span>`}</td>
          </tr>`).join("")}</tbody>
        </table></div>`;
      if (!dryRun) toast(`Rekonsiliasi selesai: ${r.settled} SETTLED, ${r.markedRts} RTS.`);
    }).catch(() => {});

    $("#btnStPrev", body).onclick = (e) => run(true, e.currentTarget);
    $("#btnStRun", body).onclick = (e) => run(false, e.currentTarget);
  }

  async function renderVerifyTransfer(body) {
    const { orders } = await api(`/orders?since=2020-01-01&until=${today()}&channel=WA_TF&finance_status=UNVERIFIED_TF`);
    body.innerHTML = `
      <div class="section-title" style="margin-top:0">✅ Antrian Verifikasi Transfer Bank WhatsApp (${orders.length})</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Tanggal</th><th>ID</th><th>Pelanggan</th><th class="r">Nominal Bayar</th><th class="r">Ongkir</th><th class="r">Est. Bersih</th><th>Aksi</th></tr></thead>
        <tbody>${orders.map((o) => `<tr>
          <td>${fmtDate(o.order_date)}</td><td><b>${esc(o.external_order_id)}</b></td>
          <td class="wrap">${esc(o.customer_name)} <span class="hint">${esc(o.customer_wa || "")}</span></td>
          <td class="r">${rp(o.gross_amount)}</td><td class="r">${rp(o.shipping_cost)}</td>
          <td class="r"><b>${rp(o.estimated_net_payout)}</b></td>
          <td><button class="btn btn-primary" style="padding:5px 10px;font-size:12px" data-ver="${o.id}">✔ Verifikasi Masuk</button></td>
        </tr>`).join("") || `<tr><td colspan="7" style="text-align:center;padding:24px" class="hint">Semua transfer bank WhatsApp sudah terverifikasi.</td></tr>`}</tbody>
      </table></div>`;
    $$("[data-ver]", body).forEach((b) => b.onclick = () => withBtn(b, async () => {
      await api(`/orders/${b.dataset.ver}/verify-transfer`, { method: "POST", body: { settled_date: today(), settlement_ref: "Mutasi Bank" } });
      toast("Transfer WA diverifikasi (SETTLED).");
      await renderVerifyTransfer(body);
    }).catch(() => {}));
  }

  async function renderRtsCrud(body) {
    const { rows } = await api(`/returns?${rangeQS()}`);
    body.innerHTML = `
      <div class="section-title" style="margin-top:0"><span>📦 Daftar Paket Return (RTS) — Kerugian Riil</span></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Tanggal</th><th>Channel</th><th>Pelanggan / Kurir</th><th class="r">Ongkir Pergi</th><th class="r">Ongkir Retur</th><th class="r">Packing</th><th class="r">HPP Rusak</th><th class="r">Total Loss Riil</th><th>Aksi</th></tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td>${fmtDate(r.return_date)}</td><td>${channelBadge(r.channel_code)}</td>
          <td class="wrap"><b>${esc(r.customer_name || r.external_order_id || "—")}</b><div class="hint">${esc(r.aggregator || "")} · ${esc(r.courier || "")} ${r.is_restocked ? "· Restock" : "· Rusak"}</div></td>
          <td class="r">${rp(r.outbound_shipping_loss)}</td><td class="r">${rp(r.return_shipping_loss)}</td>
          <td class="r">${rp(r.damaged_packing_loss)}</td><td class="r">${rp(r.damaged_product_hpp_loss)}</td>
          <td class="r neg"><b>${rp(r.total_real_loss)}</b></td>
          <td><div class="row-actions">
            <button class="icon-btn" data-er="${r.id}">✏️</button>
            <button class="icon-btn" data-dr="${r.id}" style="color:var(--coral)">🗑️</button>
          </div></td>
        </tr>`).join("") || `<tr><td colspan="9" style="text-align:center;padding:24px" class="hint">Tidak ada paket return pada periode ini.</td></tr>`}</tbody>
      </table></div>`;
    const map = Object.fromEntries(rows.map((r) => [r.id, r]));
    $$("[data-er]", body).forEach((b) => b.onclick = () => {
      const r = map[b.dataset.er];
      openModal("Edit Paket Return", formFields([
        { name: "return_date", label: "Tanggal", type: "date" },
        { name: "channel_code", label: "Channel", type: "select", options: [["WA_COD", "🛡 WA COD"], ["WA_TF", "🏦 WA Transfer"], ["SHOPEE", "🛒 Shopee"], ["TIKTOK", "🎵 TikTok"], ["OTHER", "🏪 Lainnya"]], render: channelBadge },
        { name: "outbound_shipping_loss", label: "Ongkir Pergi (Rp)", type: "number" },
        { name: "return_shipping_loss", label: "Ongkir Retur (Rp)", type: "number" },
        { name: "damaged_packing_loss", label: "Packing Rusak (Rp)", type: "number" },
        { name: "damaged_product_hpp_loss", label: "HPP Produk Rusak (Rp)", type: "number" },
        { name: "is_restocked", label: "Restock?", type: "checkbox", checkLabel: "Produk layak jual ulang (HPP produk = 0)" },
        { name: "notes", label: "Catatan", type: "textarea", full: true }
      ], r), [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan", onClick: (btn) => withBtn(btn, async () => { await api(`/returns/${r.id}`, { method: "PUT", body: readForm($("#modalBody")) }); toast("RTS diperbarui."); closeModal(); await renderRtsCrud(body); }) }
      ]);
    });
    $$("[data-dr]", body).forEach((b) => b.onclick = () => confirmDialog("Hapus data Paket Return ini?", async () => {
      await api(`/returns/${b.dataset.dr}`, { method: "DELETE" }); toast("RTS dihapus."); await renderRtsCrud(body);
    }));
  }

  let opexTypeFilter = "ALL";
  async function renderOpexCrud(body) {
    const data = await api(`/opex?${rangeQS()}`);
    const rows = data.rows || [];
    const rules = data.recurringRules || [];
    const csCommPerOrder = Number(data.csCommissionPerOrder || 0);

    const activeRules = rules.filter((r) => r.is_active);
    const totalMonthlyRecurring = activeRules.reduce((s, r) => s + Number(r.monthly_amount || 0), 0);
    const daysInCurrMonth = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate();
    const estDailyRecurring = Math.round(totalMonthlyRecurring / Math.max(1, daysInCurrMonth));
    const hasActiveKomisiRule = activeRules.some((r) => r.category === "KOMISI_CS");

    const filteredRows = rows.filter((r) => {
      if (opexTypeFilter === "AUTO") return Boolean(r.is_auto_recurring);
      if (opexTypeFilter === "MANUAL") return !r.is_auto_recurring;
      return true;
    });
    const totalProratedPeriod = filteredRows.reduce((s, r) => s + Number(r.prorated_amount ?? r.amount ?? 0), 0);

    const opexCategories = ["GAJI_TETAP", "KOMISI_CS", "SEWA_UTILITAS", "INTERNET_SERVER", "OPERASIONAL_GUDANG", "PAJAK_ADMIN_BANK", "LAINNYA"];
    const opexAllocOpts = [["GENERAL", "🏢 Umum (Bottom-Line)"], ["WHATSAPP", "💬 WhatsApp"], ["SHOPEE", "🛒 Shopee"], ["TIKTOK", "🎵 TikTok Shop"], ["OTHER", "🏪 Lainnya"]];

    const opexFields = [
      { name: "expense_date", label: "Tanggal Mulai", type: "date", value: today() },
      { name: "end_date", label: "Tanggal Selesai (Opsional — Sebar Pro-Rata)", type: "date", value: "" },
      { name: "category", label: "Kategori", type: "select", options: opexCategories },
      { name: "allocated_channel", label: "Alokasi Channel", type: "select", options: opexAllocOpts, render: channelBadge },
      { name: "amount", label: "Nominal Total (Rp)", type: "number" },
      { name: "payment_account", label: "Rekening / Kas", placeholder: "BCA Bisnis / Kas Kecil" },
      { name: "description", label: "Keterangan", type: "textarea", full: true }
    ];

    const ruleFields = [
      { name: "title", label: "Nama Pos Rutin", placeholder: "Contoh: Gaji Tim Packing / Internet Biznet" },
      { name: "category", label: "Kategori", type: "select", options: opexCategories },
      { name: "allocated_channel", label: "Alokasi Channel", type: "select", options: opexAllocOpts, render: channelBadge },
      { name: "monthly_amount", label: "Nominal per Bulan (Rp)", type: "number" },
      { name: "start_month", label: "Mulai Bulan (YYYY-MM)", placeholder: "2026-12", value: today().slice(0, 7) },
      { name: "end_month", label: "Sampai Bulan (Opsional)", placeholder: "Kosongkan jika terus aktif" },
      { name: "payment_account", label: "Rekening / Kas", placeholder: "BCA Bisnis" },
      { name: "is_active", label: "Status Aturan", type: "checkbox", checkLabel: "Aktif (otomatis dibuat & dibagi rata per hari tiap bulan)", value: true },
      { name: "description", label: "Catatan", type: "textarea", full: true }
    ];

    body.innerHTML = `
      <div class="card panel" style="margin-bottom:14px;border-top:3px solid var(--teal)">
        <div class="section-title" style="margin-top:0;flex-wrap:wrap;gap:8px">
          <span>🔄 Pengaturan Pengeluaran Rutin Bulanan (Otomatis Pro-Rata Harian)</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-secondary" id="btnSyncRecurringOpex" style="font-size:12px">🔄 Sinkronkan Bulan Ini</button>
            <button class="btn btn-primary" id="btnAddRecurringOpex">+ Tambah Pos Rutin</button>
          </div>
        </div>
        <p class="hint" style="margin-top:0;margin-bottom:12px;font-size:12px">
          Pos yang <b>AKTIF</b> otomatis dibuat <b>1 baris/bulan</b> di Buku Kas OPEX dan <b>dibagi rata per hari</b> pada laporan <b>📊 Performa Order</b> &amp; <b>🏦 Kas Sudah Cair</b> agar hari gajian tidak membuat profit hari tersebut minus mendadak.
        </p>

        ${hasActiveKomisiRule && csCommPerOrder > 0 ? `
          <div class="error-box" style="margin-bottom:12px;font-size:12px">
            ⚠️ <b>Info Anti-Dobel Komisi CS:</b> Anda mengaktifkan pos rutin <b>KOMISI_CS</b> sementara tarif Komisi CS per-order WA masih aktif sebesar <b>${rp(csCommPerOrder)}/order DELIVERED</b>. Jika tidak ingin terhitung ganda, ubah Komisi CS per-order menjadi <code>0</code> di <b>⚙️ Master &amp; Pengaturan → Tarif Fee</b>.
          </div>` : ""}

        <div class="kpi-grid cod-kpi-grid" style="margin-bottom:12px">
          <div class="card kpi"><div class="kpi-label">📅 Total Rutin Aktif / Bulan</div><div class="kpi-val">${rp(totalMonthlyRecurring)}</div><div class="kpi-sub">${activeRules.length} pos aktif</div></div>
          <div class="card kpi"><div class="kpi-label">☀️ Estimasi Beban / Hari</div><div class="kpi-val" style="color:var(--teal)">${rp(estDailyRecurring)}</div><div class="kpi-sub">Basis ${daysInCurrMonth} hari bulan ini</div></div>
          <div class="card kpi"><div class="kpi-label">🧾 Beban OPEX Periode Ini</div><div class="kpi-val neg">${rp(totalProratedPeriod)}</div><div class="kpi-sub">${filteredRows.length} baris (pro-rata terhitung)</div></div>
        </div>

        <div class="table-wrap"><table>
          <thead><tr><th>Status</th><th>Nama Pos</th><th>Kategori</th><th>Alokasi</th><th class="r">Nominal / Bulan</th><th class="r">Est. / Hari</th><th>Periode Aktif</th><th>Aksi</th></tr></thead>
          <tbody>${rules.map((rl) => `<tr>
            <td><button class="badge ${rl.is_active ? "b-settled" : "b-est"}" style="cursor:pointer;border:0" data-toggle-rule="${rl.id}" title="Klik untuk ON/OFF">${rl.is_active ? "✔ AKTIF" : "⏸ NONAKTIF"}</button></td>
            <td class="wrap"><b>${esc(rl.title)}</b>${rl.description ? `<div class="hint" style="font-size:11px">${esc(rl.description)}</div>` : ""}</td>
            <td><b>${esc(rl.category)}</b></td>
            <td>${channelBadge(rl.allocated_channel)}</td>
            <td class="r"><b>${rp(rl.monthly_amount)}</b></td>
            <td class="r hint">${rp(Math.round(Number(rl.monthly_amount || 0) / daysInCurrMonth))}/hr</td>
            <td><span class="mono" style="font-size:11px">${esc(rl.start_month)} s/d ${esc(rl.end_month || "∞")}</span></td>
            <td><div class="row-actions">
              <button class="icon-btn" data-erule="${rl.id}" title="Edit pos rutin">✏️</button>
              <button class="icon-btn" data-drule="${rl.id}" style="color:var(--coral)" title="Hapus pos rutin">🗑️</button>
            </div></td>
          </tr>`).join("") || `<tr><td colspan="8" style="text-align:center;padding:18px" class="hint">Belum ada pos pengeluaran rutin. Klik <b>+ Tambah Pos Rutin</b> untuk Gaji Tetap, Internet, Sewa, atau Komisi CS bulanan.</td></tr>`}</tbody>
        </table></div>
      </div>

      <div class="card panel">
        <div class="section-title" style="margin-top:0;flex-wrap:wrap;gap:8px">
          <span>🧾 Buku Kas Pengeluaran Operasional (OPEX)</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <select id="opexTypeSel" style="max-width:170px">
              <option value="ALL" ${opexTypeFilter === "ALL" ? "selected" : ""}>Semua OPEX (${rows.length})</option>
              <option value="AUTO" ${opexTypeFilter === "AUTO" ? "selected" : ""}>🔄 Auto-Rutin</option>
              <option value="MANUAL" ${opexTypeFilter === "MANUAL" ? "selected" : ""}>✍️ Manual</option>
            </select>
            <button class="btn btn-primary" id="btnAddOpex">+ Tambah OPEX Manual</button>
          </div>
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>Rentang Tanggal</th><th>Kategori</th><th>Alokasi</th><th>Keterangan</th><th class="r">Nominal Penuh</th><th class="r">Beban / Hari</th><th class="r">Beban Periode Ini</th><th>Aksi</th></tr></thead>
          <tbody>${filteredRows.map((r) => {
            const sd = fmtDate(r.expense_date);
            const ed = r.end_date ? fmtDate(r.end_date) : sd;
            const isMulti = ed !== sd;
            return `<tr>
              <td class="wrap"><b>${sd}</b>${isMulti ? `<div class="hint" style="font-size:10.5px">s/d ${ed} (${r.total_days || 1} hr)</div>` : ""}</td>
              <td class="wrap"><b>${esc(r.category)}</b><div>${r.is_auto_recurring ? `<span class="badge b-ch" style="font-size:9.5px">🔄 Rutin</span>` : `<span class="badge b-est" style="font-size:9.5px">✍️ Manual</span>`} ${r.is_manual_override ? `<span class="badge b-unv" style="font-size:9.5px">✏️ Override</span>` : ""}</div></td>
              <td>${channelBadge(r.allocated_channel)}</td>
              <td class="wrap">${esc(r.description || "—")}<div class="hint" style="font-size:10.5px">${esc(r.payment_account || "")}</div></td>
              <td class="r">${rp(r.amount)}</td>
              <td class="r hint">${rp(r.daily_amount ?? r.amount)}/hr</td>
              <td class="r neg"><b>${rp(r.prorated_amount ?? r.amount)}</b>${isMulti ? `<div class="hint" style="font-size:10px">${r.inter_days || 0}/${r.total_days || 1} hr</div>` : ""}</td>
              <td><div class="row-actions">
                <button class="icon-btn" data-eo="${r.id}">✏️</button>
                <button class="icon-btn" data-do="${r.id}" style="color:var(--coral)">🗑️</button>
              </div></td>
            </tr>`;
          }).join("") || `<tr><td colspan="8" style="text-align:center;padding:24px" class="hint">Belum ada pengeluaran OPEX pada periode ini.</td></tr>`}</tbody>
        </table></div>
      </div>`;

    const ruleMap = Object.fromEntries(rules.map((r) => [r.id, r]));
    const rowMap = Object.fromEntries(rows.map((r) => [r.id, r]));

    $("#opexTypeSel", body).onchange = (e) => { opexTypeFilter = e.target.value; renderOpexCrud(body); };
    $("#btnSyncRecurringOpex", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      const r = await api("/opex/recurring/sync", { method: "POST", body: {} });
      toast(r.created > 0 ? `${r.created} pos OPEX rutin bulan ini berhasil dibuat.` : "Semua pos OPEX rutin bulan ini sudah lengkap.");
      await renderOpexCrud(body);
    });

    $("#btnAddRecurringOpex", body).onclick = () => openModal("Tambah Pos Pengeluaran Rutin", formFields(ruleFields), [
      { label: "Batal", cls: "btn-secondary", onClick: closeModal },
      { label: "💾 Simpan Pos Rutin", onClick: (btn) => withBtn(btn, async () => {
        await api("/opex/recurring", { method: "POST", body: readForm($("#modalBody")) });
        toast("Pos rutin tersimpan & otomatis aktif untuk bulan ini.");
        closeModal();
        await renderOpexCrud(body);
      }) }
    ]);

    $$("[data-toggle-rule]", body).forEach((b) => b.onclick = () => withBtn(b, async () => {
      const rl = ruleMap[b.dataset.toggleRule];
      await api(`/opex/recurring/${rl.id}`, { method: "PUT", body: { is_active: !rl.is_active } });
      toast(`Aturan "${rl.title}" ${!rl.is_active ? "diaktifkan" : "dinonaktifkan"}.`);
      await renderOpexCrud(body);
    }));

    $$("[data-erule]", body).forEach((b) => b.onclick = () => {
      const rl = ruleMap[b.dataset.erule];
      openModal(`Edit Pos Rutin — ${rl.title}`, formFields(ruleFields, rl), [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan Perubahan", onClick: (btn) => withBtn(btn, async () => {
          await api(`/opex/recurring/${rl.id}`, { method: "PUT", body: readForm($("#modalBody")) });
          toast("Pos rutin diperbarui & disinkronkan ke bulan berjalan.");
          closeModal();
          await renderOpexCrud(body);
        }) }
      ]);
    });

    $$("[data-drule]", body).forEach((b) => b.onclick = () => {
      const rl = ruleMap[b.dataset.drule];
      confirmDialog(`Hapus pos rutin "${rl.title}"? (Catatan bulan-bulan sebelumnya di Buku Kas OPEX tetap aman & tidak terhapus)`, async () => {
        await api(`/opex/recurring/${rl.id}`, { method: "DELETE" });
        toast("Pos rutin dihapus.");
        await renderOpexCrud(body);
      });
    });

    $("#btnAddOpex", body).onclick = () => openModal("Tambah Pengeluaran OPEX", formFields(opexFields), [
      { label: "Batal", cls: "btn-secondary", onClick: closeModal },
      { label: "💾 Simpan", onClick: (btn) => withBtn(btn, async () => { await api("/opex", { method: "POST", body: readForm($("#modalBody")) }); toast("OPEX tersimpan."); closeModal(); await renderOpexCrud(body); }) }
    ]);
    $$("[data-eo]", body).forEach((b) => b.onclick = () => {
      const r = rowMap[b.dataset.eo];
      openModal("Edit OPEX", formFields(opexFields, r), [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan", onClick: (btn) => withBtn(btn, async () => { await api(`/opex/${r.id}`, { method: "PUT", body: readForm($("#modalBody")) }); toast("OPEX diperbarui."); closeModal(); await renderOpexCrud(body); }) }
      ]);
    });
    $$("[data-do]", body).forEach((b) => b.onclick = () => confirmDialog("Hapus catatan OPEX ini?", async () => {
      await api(`/opex/${b.dataset.do}`, { method: "DELETE" }); toast("OPEX dihapus."); await renderOpexCrud(body);
    }));
  }

  // ===================== 2. BIAYA IKLAN MULTI-PLATFORM =====================
  let adsOnlyMissing = false;
  let pendingFocusRowIdx = null;

  function buildDatesDescending(since, until) {
    const capUntil = until > today() ? today() : until;
    if (!since || !capUntil || since > capUntil) return [];
    const [sy, sm, sd] = since.split("-").map(Number);
    const [uy, um, ud] = capUntil.split("-").map(Number);
    const startUtc = Date.UTC(sy, sm - 1, sd);
    let curUtc = Date.UTC(uy, um - 1, ud);
    const out = [];
    let guard = 0;
    while (curUtc >= startUtc && guard < 95) {
      out.push(new Date(curUtc).toISOString().split("T")[0]);
      curUtc -= 86400000;
      guard++;
    }
    return out;
  }

  function buildPlatformDailyRows(plat, allRows, datesDesc, shopeeCpasEnabled, taxRules) {
    const platRows = allRows.filter((r) => r.platform === plat);
    const byDate = new Map();
    platRows.forEach((r) => {
      const d = fmtDate(r.spend_date);
      if (!byDate.has(d)) byDate.set(d, []);
      byDate.get(d).push(r);
    });

    const taxPct = plat === "GOOGLE"
      ? Number(taxRules.google_ppn_pct ?? 11)
      : plat === "SHOPEE_ADS"
        ? Number(taxRules.shopee_ads_ppn_pct ?? 0)
        : plat === "TIKTOK_ADS"
          ? Number(taxRules.tiktok_ads_ppn_pct ?? 0)
          : 0;
    const makeVirtual = (d, placement, targetCh, keySuffix) => ({
      id: `virt::${plat}::${d}::${keySuffix}`,
      _virtual: true,
      spend_date: d,
      end_date: d,
      platform: plat,
      placement_detail: placement,
      target_channel: targetCh,
      campaign_name: "",
      raw_spend: 0,
      tax_pct: taxPct,
      tax_ppn_amount: 0,
      total_spend: 0,
      source_type: "MANUAL",
      notes: ""
    });

    const combined = [];
    const coveredDates = new Set(datesDesc);

    // Keep any future-dated DB rows (> today) at top
    platRows.forEach((r) => {
      const d = fmtDate(r.spend_date);
      if (!coveredDates.has(d)) combined.push(r);
    });

    for (const d of datesDesc) {
      const dayRows = byDate.get(d) || [];
      if (plat === "GOOGLE") {
        if (dayRows.length > 0) combined.push(...dayRows);
        else combined.push(makeVirtual(d, "Search LPWA", "WHATSAPP", "LPWA"));
      } else if (plat === "TIKTOK_ADS") {
        if (dayRows.length > 0) combined.push(...dayRows);
        else combined.push(makeVirtual(d, "GMV Max", "TIKTOK", "GMV"));
      } else if (plat === "SHOPEE_ADS") {
        if (!shopeeCpasEnabled) {
          if (dayRows.length > 0) combined.push(...dayRows);
          else combined.push(makeVirtual(d, "GMV Max", "SHOPEE", "GMV"));
        } else {
          const nonCpas = dayRows.filter((r) => !/cpas/i.test(r.placement_detail || ""));
          const cpas = dayRows.filter((r) => /cpas/i.test(r.placement_detail || ""));
          if (nonCpas.length > 0) combined.push(...nonCpas);
          else combined.push(makeVirtual(d, "GMV Max", "SHOPEE", "GMV"));
          if (cpas.length > 0) combined.push(...cpas);
          else combined.push(makeVirtual(d, "CPAS", "SHOPEE", "CPAS"));
        }
      }
    }
    return combined;
  }

  function shortDateId(ymdStr) {
    if (!ymdStr) return "";
    const [, m, d] = String(ymdStr).split("-").map(Number);
    const months = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
    return `${d} ${months[(m || 1) - 1] || ""}`;
  }

  ODA.views.ads = async function (root, opts = {}) {
    const autoMetaSync = localStorage.getItem("oda_meta_auto_sync") === "true";
    const selectedMetaAccs = JSON.parse(localStorage.getItem("oda_meta_accounts") || "[]");
    const range = ODA.resolveRange();

    // Jika tab Meta dibuka & Auto-Update ON, tarik gabungan spend harian dari Live Meta Ads
    // Lewati auto-sync saat reload pasca-edit manual agar perubahan Spend Dasar (termasuk Rp0) tidak tertimpa.
    if (adsTab === "META" && autoMetaSync && !opts.skipAutoSync) {
      try {
        await api("/meta/sync-spend", { method: "POST", body: { ...range, accountIds: selectedMetaAccs } });
      } catch (_) {}
    }

    const { rows } = await api(`/ad-spends?${rangeQS()}`);
    const sumBy = (plat) => rows.filter((r) => r.platform === plat).reduce((s, r) => s + Number(r.total_spend || 0), 0);

    const taxRules = state.bootstrap.settings?.ad_tax_and_attribution || {};
    const slotCfg = state.bootstrap.settings?.ad_daily_slots || {};
    const slotOn = {
      GOOGLE: slotCfg.google_enabled !== false,
      SHOPEE_ADS: slotCfg.shopee_enabled !== false,
      TIKTOK_ADS: slotCfg.tiktok_enabled !== false
    };
    const shopeeCpasEnabled = Boolean(slotCfg.shopee_cpas_enabled);
    const datesDesc = buildDatesDescending(range.since, range.until);

    const dailyByPlat = {
      GOOGLE: slotOn.GOOGLE ? buildPlatformDailyRows("GOOGLE", rows, datesDesc, shopeeCpasEnabled, taxRules) : rows.filter((r) => r.platform === "GOOGLE"),
      SHOPEE_ADS: slotOn.SHOPEE_ADS ? buildPlatformDailyRows("SHOPEE_ADS", rows, datesDesc, shopeeCpasEnabled, taxRules) : rows.filter((r) => r.platform === "SHOPEE_ADS"),
      TIKTOK_ADS: slotOn.TIKTOK_ADS ? buildPlatformDailyRows("TIKTOK_ADS", rows, datesDesc, shopeeCpasEnabled, taxRules) : rows.filter((r) => r.platform === "TIKTOK_ADS")
    };
    const missCount = {
      GOOGLE: slotOn.GOOGLE ? dailyByPlat.GOOGLE.filter((r) => r._virtual).length : 0,
      SHOPEE_ADS: slotOn.SHOPEE_ADS ? dailyByPlat.SHOPEE_ADS.filter((r) => r._virtual).length : 0,
      TIKTOK_ADS: slotOn.TIKTOK_ADS ? dailyByPlat.TIKTOK_ADS.filter((r) => r._virtual).length : 0
    };

    const isDailySlotTab = ["GOOGLE", "SHOPEE_ADS", "TIKTOK_ADS"].includes(adsTab);
    const currentSlotEnabled = isDailySlotTab ? slotOn[adsTab] : false;
    let displayRows;
    if (adsTab === "ALL") displayRows = rows;
    else if (adsTab === "META") displayRows = rows.filter((r) => r.platform === "META");
    else {
      const fullList = dailyByPlat[adsTab] || [];
      displayRows = currentSlotEnabled && adsOnlyMissing ? fullList.filter((r) => r._virtual) : fullList;
    }

    const activeMissingSlots = isDailySlotTab && currentSlotEnabled ? (dailyByPlat[adsTab] || []).filter((r) => r._virtual) : [];

    const buildAdFields = (presetPlat) => {
      const plat = presetPlat && presetPlat !== "ALL" ? presetPlat : "GOOGLE";
      const placementOpts = plat === "SHOPEE_ADS"
        ? [["GMV Max", "GMV Max"], ["CPAS", "CPAS"], ["Iklan Pencarian / Produk", "Iklan Pencarian / Produk"], ["Shopee Live Ads", "Shopee Live Ads"]]
        : plat === "TIKTOK_ADS"
          ? [["GMV Max", "GMV Max"], ["Live Shopping Ads", "Live Shopping Ads"], ["Video Shopping Ads", "Video Shopping Ads"]]
          : plat === "META"
            ? [["Gabungan Akun Meta", "Gabungan Akun Meta"], ["LPWA", "LPWA (WhatsApp)"], ["CTWA", "CTWA (Click to WA)"], ["CPAS Shopee", "CPAS Shopee"]]
            : [["Search LPWA", "Google Search — LPWA"], ["LP Shopee", "Google — LP Shopee"], ["Performance Max", "Performance Max"]];

      const defaultCh = plat === "SHOPEE_ADS" ? "SHOPEE" : (plat === "TIKTOK_ADS" ? "TIKTOK" : "WHATSAPP");

      return [
        { name: "spend_date", label: "Tanggal Mulai", type: "date", value: today() },
        { name: "end_date", label: "Tanggal Selesai", type: "date", value: today() },
        { name: "platform", label: "Platform Iklan", type: "select", value: plat, options: [["META", "Meta"], ["GOOGLE", "Google"], ["SHOPEE_ADS", "Shopee Ads (GMV Max / CPAS)"], ["TIKTOK_ADS", "TikTok Ads"], ["OTHER", "Lainnya / Endorse"]] },
        { name: "target_channel", label: "Channel Tujuan Penjualan", type: "select", value: defaultCh, options: [["WHATSAPP", "💬 WhatsApp (LPWA / CTWA)"], ["WA_COD", "🛡 WA COD"], ["WA_TF", "🏦 WA Transfer"], ["SHOPEE", "🛒 Shopee (GMV Max / CPAS / LP)"], ["TIKTOK", "🎵 TikTok Shop"], ["OTHER", "🏪 Channel Lainnya"]], render: channelBadge },
        { name: "placement_detail", label: "Tipe / Penempatan Iklan", type: "select", options: placementOpts },
        { name: "campaign_name", label: "Nama Campaign (Opsional)" },
        { name: "raw_spend", label: "Biaya Iklan Sebelum Pajak (Rp)", type: "number" },
        { name: "tax_pct", label: "PPN / Pajak (%)", type: "number", placeholder: "Kosongkan = default (11% Meta/Google)" },
        { name: "source_type", label: "Tipe Pencatatan", type: "select", options: [["MANUAL", "Input Manual"], ["BANK_ADJUSTMENT", "Penyesuaian Tagihan Bank"], ["API_AUTO", "Auto Sinkron Meta API"]] },
        { name: "notes", label: "Catatan", type: "textarea", full: true }
      ];
    };

    const tabLabel = { ALL: "Semua Platform", META: "Meta", GOOGLE: "Google", SHOPEE_ADS: "Shopee Ads (GMV Max, CPAS)", TIKTOK_ADS: "TikTok Ads" }[adsTab];
    const missPill = (n) => (n > 0 ? `<span class="tab-miss-pill" title="${n} slot tanggal belum diinput">${n}</span>` : "");

    const totalExpectedSlots = isDailySlotTab ? (dailyByPlat[adsTab] || []).length : 0;
    const filledSlotsCount = Math.max(0, totalExpectedSlots - activeMissingSlots.length);
    const completionPct = totalExpectedSlots > 0 ? Math.round((filledSlotsCount / totalExpectedSlots) * 100) : 100;

    root.innerHTML = `
      <div class="grid g-4" style="margin-bottom:16px">
        <div class="card kpi" style="border-top:3px solid #1877F2;cursor:pointer" data-adtab="META">
          <div class="kpi-label">📘 Meta Ads</div>
          <div class="kpi-value gold">${rp(sumBy("META"))}</div>
          <div class="kpi-sub">Gabungan Harian Semua Akun (+PPN)</div>
        </div>
        <div class="card kpi" style="border-top:3px solid #4285F4;cursor:pointer" data-adtab="GOOGLE">
          <div class="kpi-label" style="display:flex;justify-content:space-between;align-items:center">
            <span>🔍 Google Ads</span>
            ${!slotOn.GOOGLE ? `<span class="badge b-ch" style="font-size:9.5px">Slot OFF</span>` : (missCount.GOOGLE > 0 ? `<span class="badge b-est" style="font-size:9.5px">${missCount.GOOGLE} kosong</span>` : `<span class="badge b-settled" style="font-size:9.5px">Lengkap</span>`)}
          </div>
          <div class="kpi-value gold">${rp(sumBy("GOOGLE"))}</div>
          <div class="kpi-sub">Search LPWA · LP Shopee (inc. PPN)</div>
        </div>
        <div class="card kpi" style="border-top:3px solid #EE4D2D;cursor:pointer" data-adtab="SHOPEE_ADS">
          <div class="kpi-label" style="display:flex;justify-content:space-between;align-items:center">
            <span>🛒 Shopee Ads</span>
            ${!slotOn.SHOPEE_ADS ? `<span class="badge b-ch" style="font-size:9.5px">Slot OFF</span>` : (missCount.SHOPEE_ADS > 0 ? `<span class="badge b-est" style="font-size:9.5px">${missCount.SHOPEE_ADS} kosong</span>` : `<span class="badge b-settled" style="font-size:9.5px">Lengkap</span>`)}
          </div>
          <div class="kpi-value gold">${rp(sumBy("SHOPEE_ADS"))}</div>
          <div class="kpi-sub">${!slotOn.SHOPEE_ADS ? "Auto-Slot Harian: OFF" : (shopeeCpasEnabled ? "2 Slot/Hari: GMV Max + CPAS" : "1 Slot/Hari: GMV Max")}</div>
        </div>
        <div class="card kpi" style="border-top:3px solid var(--teal);cursor:pointer" data-adtab="TIKTOK_ADS">
          <div class="kpi-label" style="display:flex;justify-content:space-between;align-items:center">
            <span>🎵 TikTok Ads</span>
            ${!slotOn.TIKTOK_ADS ? `<span class="badge b-ch" style="font-size:9.5px">Slot OFF</span>` : (missCount.TIKTOK_ADS > 0 ? `<span class="badge b-est" style="font-size:9.5px">${missCount.TIKTOK_ADS} kosong</span>` : `<span class="badge b-settled" style="font-size:9.5px">Lengkap</span>`)}
          </div>
          <div class="kpi-value gold">${rp(sumBy("TIKTOK_ADS"))}</div>
          <div class="kpi-sub">GMV Max · Live · Video Ads</div>
        </div>
      </div>

      <div class="op-pill-tabs" id="adsTabs">
        <button class="tab ${adsTab === "ALL" ? "active" : ""}" data-adtab="ALL">📊 Semua (${rows.length})</button>
        <button class="tab ${adsTab === "META" ? "active" : ""}" data-adtab="META">📘 Meta</button>
        <button class="tab ${adsTab === "GOOGLE" ? "active" : ""}" data-adtab="GOOGLE">🔍 Google${missPill(missCount.GOOGLE)}</button>
        <button class="tab ${adsTab === "SHOPEE_ADS" ? "active" : ""}" data-adtab="SHOPEE_ADS">🛒 Shopee Ads${missPill(missCount.SHOPEE_ADS)}</button>
        <button class="tab ${adsTab === "TIKTOK_ADS" ? "active" : ""}" data-adtab="TIKTOK_ADS">🎵 TikTok Ads${missPill(missCount.TIKTOK_ADS)}</button>
      </div>

      ${adsTab === "META" ? `
      <div class="card ads-slot-card is-meta">
        <div class="ads-slot-header">
          <div class="ads-slot-brand">
            <div class="ads-slot-orb">🔄</div>
            <div>
              <div class="ads-slot-title">
                <span>Auto-Update Spend Harian Meta Ads</span>
                <span class="badge b-settled" style="font-size:10px">1 Baris Gabungan / Hari</span>
              </div>
              <div class="ads-slot-sub">
                <span>Menjumlahkan spend seluruh akun terpilih per tanggal (bukan per kampanye) · Akun: <b>${selectedMetaAccs.length ? selectedMetaAccs.join(", ") : "Semua akun spending"}</b></span>
              </div>
            </div>
          </div>
          <div class="ads-slot-controls">
            <label class="ads-switch-pill">
              <span>Auto-Sync</span>
              <span class="toggle-switch"><input type="checkbox" id="toggleMetaAutoSync" ${autoMetaSync ? "checked" : ""} /><span class="toggle-slider"></span></span>
              <span id="metaAutoSyncLabel" class="${autoMetaSync ? "pos" : "hint"}">${autoMetaSync ? "ON" : "OFF"}</span>
            </label>
            <button class="btn btn-secondary" id="btnSyncMetaNow" style="height:31px;padding:0 13px;font-size:12px">⚡ Sinkron Sekarang</button>
          </div>
        </div>
      </div>` : ""}

      ${isDailySlotTab ? `
      <div class="card ads-slot-card ${!currentSlotEnabled ? "is-off" : (activeMissingSlots.length === 0 ? "is-complete" : "")}">
        <div class="ads-slot-header">
          <div class="ads-slot-brand">
            <div class="ads-slot-orb">${!currentSlotEnabled ? "⏸️" : (activeMissingSlots.length === 0 ? "✅" : "📅")}</div>
            <div>
              <div class="ads-slot-title">
                <span>Auto-Slot Input Harian</span>
                <span class="badge b-ch" style="font-size:10px">${esc(tabLabel)}</span>
              </div>
              <div class="ads-slot-sub">
                ${!currentSlotEnabled
                  ? `<span>Nonaktif — baris pengingat tanggal kosong disembunyikan (hanya menampilkan transaksi tersimpan).</span>`
                  : `<span class="ads-prog-wrap">
                       <span class="ads-prog-track"><i style="width:${completionPct}%"></i></span>
                       <b>${filledSlotsCount}/${totalExpectedSlots}</b> slot terisi (${completionPct}%)
                     </span>
                     <span>·</span>
                     <span>${activeMissingSlots.length === 0
                       ? `<b class="pos">Seluruh tanggal periode aktif sudah lengkap</b>`
                       : `<b class="gold">${activeMissingSlots.length} slot menunggu input</b>`}</span>`}
              </div>
            </div>
          </div>

          <div class="ads-slot-controls">
            ${currentSlotEnabled && adsTab === "SHOPEE_ADS" ? `
            <div class="segmented" title="Jumlah slot harian Shopee Ads">
              <button type="button" data-shopee-slot="1" class="${!shopeeCpasEnabled ? "active" : ""}">1 Slot · GMV Max</button>
              <button type="button" data-shopee-slot="2" class="${shopeeCpasEnabled ? "active" : ""}">2 Slot · + CPAS</button>
            </div>` : ""}
            ${currentSlotEnabled ? `
            <div class="segmented">
              <button type="button" data-miss-filter="all" class="${!adsOnlyMissing ? "active" : ""}">Semua</button>
              <button type="button" data-miss-filter="missing" class="${adsOnlyMissing ? "active" : ""}">Kosong (${activeMissingSlots.length})</button>
            </div>` : ""}
            <label class="ads-switch-pill" title="Nyalakan atau matikan Auto-Slot Harian untuk platform ini">
              <span>Auto-Slot</span>
              <span class="toggle-switch"><input type="checkbox" id="toggleDailySlotPlat" ${currentSlotEnabled ? "checked" : ""} /><span class="toggle-slider"></span></span>
              <span class="${currentSlotEnabled ? "pos" : "hint"}">${currentSlotEnabled ? "ON" : "OFF"}</span>
            </label>
          </div>
        </div>

        ${currentSlotEnabled && activeMissingSlots.length > 0 ? `
        <div class="ads-date-ribbon">
          <div class="missing-chips">
            <span class="ribbon-label">Belum diisi:</span>
            ${activeMissingSlots.slice(0, 20).map((s) => `<button type="button" class="missing-chip" data-jump-slot="${esc(s.id)}" title="Klik untuk langsung isi nominal ${esc(s.spend_date)}">${esc(shortDateId(s.spend_date))}${adsTab === "SHOPEE_ADS" && shopeeCpasEnabled ? ` · ${esc(s.placement_detail)}` : ""}</button>`).join("")}
            ${activeMissingSlots.length > 20 ? `<span class="hint">+${activeMissingSlots.length - 20} lainnya</span>` : ""}
          </div>
          ${activeMissingSlots.length > 1 ? `<button type="button" class="slot-bulk-zero" id="btnBulkZeroSlots">✓ Tandai Semua Kosong = Libur (Rp0)</button>` : ""}
        </div>` : ""}
      </div>` : ""}

      <div class="section-title" style="margin-top:0">
        <span>📢 Daftar Biaya Iklan — ${esc(tabLabel)}</span>
        <button class="btn btn-primary btn-shimmer" id="btnAddAd">+ Input Manual</button>
      </div>
      <div class="table-wrap">
        <div class="hint" style="padding:8px 14px;border-bottom:1px solid var(--border);background:var(--sub);display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px">
          <span>⚡ <b>Spreadsheet Mode:</b> Klik / ketik langsung nominal pada kotak <b>Ketik Rp...</b> lalu tekan <b>Enter</b> untuk simpan &amp; turun ke baris berikutnya.</span>
          <span>Mendukung <b>Ctrl+C / Ctrl+V</b> multi-sel dari Excel</span>
        </div>
        <table id="adsSheetTable">
        <thead><tr><th>Aksi</th><th>Status</th><th>Tanggal</th><th>Platform</th><th>Tipe / Penempatan</th><th>Target Channel</th><th>Campaign / Ket.</th><th class="r">Spend Dasar</th><th class="r">PPN (%)</th><th class="r">PPN (Rp)</th><th class="r">Total Beban</th></tr></thead>
        <tbody>${displayRows.map((r, rIdx) => {
          const isVirt = Boolean(r._virtual);
          const sc = (field, type, raw, displayHtml, cls = "") =>
            `<td class="sheet-cell ${cls}" tabindex="0" data-row="${rIdx}" data-id="${esc(r.id)}" data-field="${field}" data-type="${type}" data-raw="${esc(raw ?? "")}">${displayHtml}</td>`;
          const statusBadge = isVirt
            ? `<span class="slot-pill slot-pending"><i></i>Menunggu Input</span>`
            : Number(r.raw_spend) === 0
              ? `<span class="slot-pill slot-zero"><i></i>Libur · Rp0</span>`
              : r.source_type === "API_AUTO"
                ? `<span class="slot-pill slot-done"><i></i>Auto Harian</span>`
                : `<span class="slot-pill slot-done"><i></i>Terisi</span>`;
          return `<tr class="${isVirt ? "virtual-slot-row" : ""}" data-row-id="${esc(r.id)}">
          <td><div class="row-actions" style="align-items:center">
            ${isVirt
              ? `<button type="button" class="slot-zero-btn" data-zero-slot="${esc(r.id)}" title="Tandai tanggal ini tidak beriklan (Rp0)">Libur Rp0</button>
                 <button type="button" class="icon-btn" style="padding:4px 8px;font-size:11.5px" data-open-slot="${esc(r.id)}" title="Buka form detail">✎</button>`
              : `<button type="button" class="icon-btn" data-ea="${r.id}" title="Edit lengkap">✏️</button>
                 <button type="button" class="icon-btn" data-da="${r.id}" style="color:var(--coral)" title="Hapus">🗑️</button>`}
          </div></td>
          <td>${statusBadge}</td>
          ${sc("spend_date", "date", fmtDate(r.spend_date), `<b>${fmtDate(r.spend_date)}</b>`)}
          ${sc("platform", "select", r.platform, `<b>${esc(r.platform)}</b>`)}
          ${sc("placement_detail", "text", r.placement_detail || "", `<span class="badge b-est">${esc(r.placement_detail || "—")}</span>`)}
          ${sc("target_channel", "select", r.target_channel, channelBadge(r.target_channel))}
          ${sc("campaign_name", "text", r.campaign_name || "", isVirt ? `<span class="hint">Slot harian otomatis</span>` : esc(r.campaign_name || "—"), "wrap")}
          ${sc("raw_spend", "number", isVirt ? "" : r.raw_spend, isVirt ? `<span class="spend-prompt">Ketik Rp...</span>` : rp(r.raw_spend), "r")}
          ${sc("tax_pct", "number", r.tax_pct, `${r.tax_pct}%`, "r")}
          <td class="r">${isVirt ? "—" : rp(r.tax_ppn_amount)}</td>
          <td class="r ${isVirt ? "hint" : "gold"}"><b>${isVirt ? "—" : rp(r.total_spend)}</b></td>
        </tr>`;
        }).join("") || `<tr><td colspan="11" style="text-align:center;padding:28px" class="hint">${adsOnlyMissing ? "✨ Seluruh slot tanggal pada periode ini sudah lengkap terisi." : `Belum ada biaya iklan ${esc(tabLabel)} pada periode ini.`}</td></tr>`}</tbody>
      </table></div>`;

    $$("[data-adtab]", root).forEach((el) => el.onclick = () => { adsTab = el.dataset.adtab; ODA.views.ads(root); });
    $$("[data-miss-filter]", root).forEach((btn) => btn.onclick = () => {
      adsOnlyMissing = btn.dataset.missFilter === "missing";
      ODA.views.ads(root);
    });
    const togSlotPlat = $("#toggleDailySlotPlat", root);
    if (togSlotPlat) {
      togSlotPlat.onchange = async () => {
        const keyMap = { GOOGLE: "google_enabled", SHOPEE_ADS: "shopee_enabled", TIKTOK_ADS: "tiktok_enabled" };
        const cfgKey = keyMap[adsTab];
        if (!cfgKey) return;
        try {
          const out = await api("/ad-spends/slot-config", { method: "PUT", body: { [cfgKey]: togSlotPlat.checked } });
          if (!state.bootstrap.settings) state.bootstrap.settings = {};
          state.bootstrap.settings.ad_daily_slots = out.ad_daily_slots;
          toast(`Auto-Slot Harian ${tabLabel} ${togSlotPlat.checked ? "DIAKTIFKAN (ON)" : "DINONAKTIFKAN (OFF)"}.`);
          await ODA.views.ads(root);
        } catch (err) { toast(err.message, "err"); }
      };
    }
    $$("[data-shopee-slot]", root).forEach((btn) => btn.onclick = async () => {
      const enableCpas = btn.dataset.shopeeSlot === "2";
      try {
        const out = await api("/ad-spends/slot-config", { method: "PUT", body: { shopee_cpas_enabled: enableCpas } });
        if (!state.bootstrap.settings) state.bootstrap.settings = {};
        state.bootstrap.settings.ad_daily_slots = out.ad_daily_slots;
        toast(enableCpas ? "Shopee Ads diatur ke 2 Slot/Hari (GMV Max + CPAS)." : "Shopee Ads diatur ke 1 Slot/Hari (GMV Max saja).");
        await ODA.views.ads(root);
      } catch (err) { toast(err.message, "err"); }
    });

    const togAuto = $("#toggleMetaAutoSync", root);
    if (togAuto) {
      togAuto.onchange = async () => {
        localStorage.setItem("oda_meta_auto_sync", String(togAuto.checked));
        toast(`Auto-Update Harian Meta Ads ${togAuto.checked ? "DIAKTIFKAN (ON)" : "DINONAKTIFKAN (OFF)"}.`);
        if (togAuto.checked) await ODA.views.ads(root);
        else {
          const lb = $("#metaAutoSyncLabel", root);
          if (lb) { lb.textContent = "OFF"; lb.className = "hint"; }
        }
      };
    }
    const syncNowBtn = $("#btnSyncMetaNow", root);
    if (syncNowBtn) {
      syncNowBtn.onclick = (e) => withBtn(e.currentTarget, async () => {
        const r = await api("/meta/sync-spend", { method: "POST", body: { ...ODA.resolveRange(), accountIds: selectedMetaAccs } });
        toast(`${r.syncedCount} hari spend gabungan Meta (+${r.taxPct}% PPN) diperbarui.`);
        await ODA.views.ads(root);
      }, "Menyinkronkan...").catch(() => {});
    }

    const map = Object.fromEntries(displayRows.map((r) => [r.id, r]));
    rows.forEach((r) => { map[r.id] = r; });

    $$("[data-jump-slot]", root).forEach((chip) => chip.onclick = () => {
      const slotId = chip.dataset.jumpSlot;
      const cell = root.querySelector(`td.sheet-cell[data-id="${CSS.escape(slotId)}"][data-field="raw_spend"]`);
      if (cell) {
        cell.scrollIntoView({ behavior: "smooth", block: "center" });
        cell.focus();
        cell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      }
    });

    $$("[data-zero-slot]", root).forEach((btn) => btn.onclick = () => withBtn(btn, async () => {
      const slot = map[btn.dataset.zeroSlot];
      if (!slot) return;
      await api("/ad-spends", {
        method: "POST",
        body: {
          spend_date: slot.spend_date,
          end_date: slot.spend_date,
          platform: slot.platform,
          target_channel: slot.target_channel,
          placement_detail: slot.placement_detail,
          campaign_name: "Libur / Tidak Beriklan",
          raw_spend: 0,
          tax_pct: slot.tax_pct,
          source_type: "MANUAL",
          notes: "Ditandai Rp0 (tidak menjalankan iklan pada tanggal ini)"
        }
      });
      toast(`Tanggal ${slot.spend_date} ditandai Rp0 (Libur).`);
      await ODA.views.ads(root);
    }, "..."));

    const bulkZeroBtn = $("#btnBulkZeroSlots", root);
    if (bulkZeroBtn) {
      bulkZeroBtn.onclick = () => confirmDialog(
        `Tandai seluruh ${activeMissingSlots.length} slot kosong pada ${tabLabel} sebagai Libur / Tidak Beriklan (Rp0)?`,
        async () => {
          for (const slot of activeMissingSlots) {
            await api("/ad-spends", {
              method: "POST",
              body: {
                spend_date: slot.spend_date,
                end_date: slot.spend_date,
                platform: slot.platform,
                target_channel: slot.target_channel,
                placement_detail: slot.placement_detail,
                campaign_name: "Libur / Tidak Beriklan",
                raw_spend: 0,
                tax_pct: slot.tax_pct,
                source_type: "MANUAL",
                notes: "Ditandai Rp0 massal (tidak menjalankan iklan)"
              }
            });
          }
          toast(`${activeMissingSlots.length} slot tanggal ditandai Libur (Rp0).`);
          await ODA.views.ads(root);
        },
        "✓ Ya, Tandai Rp0"
      );
    }

    $$("[data-open-slot]", root).forEach((btn) => btn.onclick = () => {
      const slot = map[btn.dataset.openSlot];
      if (!slot) return;
      openModal(`Input Biaya Iklan — ${slot.spend_date}`, formFields(buildAdFields(slot.platform), slot), [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan", onClick: (b) => withBtn(b, async () => { await api("/ad-spends", { method: "POST", body: readForm($("#modalBody")) }); toast("Biaya iklan tersimpan."); closeModal(); await ODA.views.ads(root); }) }
      ]);
    });

    $("#btnAddAd", root).onclick = () => openModal(`Input Biaya Iklan — ${tabLabel}`, formFields(buildAdFields(adsTab)), [
      { label: "Batal", cls: "btn-secondary", onClick: closeModal },
      { label: "💾 Simpan", onClick: (btn) => withBtn(btn, async () => { await api("/ad-spends", { method: "POST", body: readForm($("#modalBody")) }); toast("Biaya iklan tersimpan."); closeModal(); await ODA.views.ads(root); }) }
    ]);
    $$("[data-ea]", root).forEach((b) => b.onclick = () => {
      const r = map[b.dataset.ea];
      openModal("Edit Biaya Iklan", formFields(buildAdFields(r.platform), r), [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan", onClick: (btn) => withBtn(btn, async () => { await api(`/ad-spends/${r.id}`, { method: "PUT", body: readForm($("#modalBody")) }); toast("Biaya iklan diperbarui."); closeModal(); await ODA.views.ads(root, { skipAutoSync: true }); }) }
      ]);
    });
    $$("[data-da]", root).forEach((b) => b.onclick = () => confirmDialog("Hapus biaya iklan ini?", async () => {
      await api(`/ad-spends/${b.dataset.da}`, { method: "DELETE" }); toast("Biaya iklan dihapus."); await ODA.views.ads(root, { skipAutoSync: true });
    }));

    const tableEl = $("#adsSheetTable", root);
    bindAdsSpreadsheet(tableEl, map, async (nextRowToFocus = null) => {
      pendingFocusRowIdx = nextRowToFocus;
      await ODA.views.ads(root, { skipAutoSync: true });
    });

    if (pendingFocusRowIdx !== null && tableEl) {
      const targetTr = tableEl.querySelector(`tbody tr:nth-child(${pendingFocusRowIdx + 1})`);
      const targetCell = targetTr?.querySelector(`td.sheet-cell[data-field="raw_spend"]`);
      pendingFocusRowIdx = null;
      if (targetCell) targetCell.focus();
    }
  };

  function bindAdsSpreadsheet(table, rowMap, reloadFn) {
    if (!table) return;
    const SELECT_OPTS = {
      platform: ["META", "GOOGLE", "SHOPEE_ADS", "TIKTOK_ADS", "OTHER"],
      target_channel: ["WHATSAPP", "SHOPEE", "TIKTOK", "OTHER"],
      source_type: ["MANUAL", "BANK_ADJUSTMENT", "API_AUTO"]
    };
    const getCoords = (td) => ({ r: Number(td.dataset.row), c: $$("td.sheet-cell", td.closest("tr")).indexOf(td) });
    const focusAt = (r, c) => {
      const tr = table.querySelector(`tbody tr:nth-child(${r + 1})`);
      if (!tr) return;
      const cells = $$("td.sheet-cell", tr);
      const t = cells[Math.max(0, Math.min(c, cells.length - 1))];
      if (t) t.focus();
    };
    const cleanVal = (type, raw) => {
      const s = String(raw ?? "").trim();
      if (type === "number") {
        if (!s || s === "-" || s === "—") return 0;
        return Number(s.replace(/,\d{1,2}$/, "").replace(/[^0-9.-]/g, "")) || 0;
      }
      return s;
    };
    const saveMerged = async (id, patch) => {
      const base = rowMap[id];
      if (!base) return;
      const bodyPayload = {
        spend_date: fmtDate(base.spend_date),
        end_date: fmtDate(base.end_date || base.spend_date),
        platform: base.platform,
        target_channel: base.target_channel,
        placement_detail: base.placement_detail || "",
        campaign_name: base.campaign_name || "",
        raw_spend: base.raw_spend,
        tax_pct: base.tax_pct,
        source_type: base.source_type || "MANUAL",
        notes: base.notes || "",
        ...patch
      };
      if (base._virtual) {
        await api("/ad-spends", { method: "POST", body: bodyPayload });
      } else {
        await api(`/ad-spends/${id}`, { method: "PUT", body: bodyPayload });
      }
    };

    const startEdit = (td, initChar = null) => {
      if (td.classList.contains("editing")) return;
      const { type, field, raw: oldRaw = "" } = td.dataset;
      const base = rowMap[td.dataset.id];
      const origHtml = td.innerHTML;
      td.classList.add("editing");

      let input;
      if (type === "select") {
        input = document.createElement("select");
        (SELECT_OPTS[field] || []).forEach((opt) => {
          const o = document.createElement("option");
          o.value = opt; o.textContent = opt;
          if (opt === oldRaw) o.selected = true;
          input.appendChild(o);
        });
      } else {
        input = document.createElement("input");
        input.type = type === "date" ? "date" : (type === "number" ? "number" : "text");
        input.value = initChar !== null ? initChar : oldRaw;
      }
      td.innerHTML = ""; td.appendChild(input); input.focus();
      if (initChar === null && input.select) input.select();

      let done = false;
      const finish = async (save, dir = null) => {
        if (done) return; done = true;
        const rawTrim = String(input.value).trim();
        td.classList.remove("editing");
        const { r, c } = getCoords(td);
        // If virtual row and user left number input completely blank on blur, cancel instead of saving accidental 0
        if (!save || (base?._virtual && field === "raw_spend" && rawTrim === "")) {
          td.innerHTML = origHtml;
          if (dir === "down") focusAt(r + 1, c);
          else if (dir === "right") focusAt(r, c + 1);
          else if (dir === "left") focusAt(r, c - 1);
          else td.focus();
          return;
        }
        const val = type === "number" ? (Number(rawTrim) || 0) : input.value;
        if (!base?._virtual && String(val) === String(oldRaw)) {
          td.innerHTML = origHtml;
          if (dir === "down") focusAt(r + 1, c);
          else if (dir === "right") focusAt(r, c + 1);
          else if (dir === "left") focusAt(r, c - 1);
          else td.focus();
          return;
        }
        try {
          await saveMerged(td.dataset.id, { [field]: val });
          toast(base?._virtual ? `Tanggal ${base.spend_date} tersimpan (${rp(val)}).` : `Biaya iklan (${field}) diperbarui.`);
          await reloadFn(dir === "down" ? r + 1 : r);
        } catch (err) { td.innerHTML = origHtml; toast(err.message, "err"); }
      };

      input.onblur = () => finish(true);
      if (type === "select") input.onchange = () => finish(true);
      input.onkeydown = (e) => {
        if (e.key === "Escape") { e.preventDefault(); finish(false); }
        else if (e.key === "Enter") { e.preventDefault(); finish(true, "down"); }
        else if (e.key === "Tab") { e.preventDefault(); finish(true, e.shiftKey ? "left" : "right"); }
      };
    };

    $$("td.sheet-cell", table).forEach((td) => {
      td.ondblclick = () => startEdit(td);
      td.onkeydown = (e) => {
        if (td.classList.contains("editing")) return;
        const { r, c } = getCoords(td);
        if (e.key === "ArrowDown") { e.preventDefault(); focusAt(r + 1, c); }
        else if (e.key === "ArrowUp") { e.preventDefault(); focusAt(r - 1, c); }
        else if (e.key === "ArrowRight") { e.preventDefault(); focusAt(r, c + 1); }
        else if (e.key === "ArrowLeft") { e.preventDefault(); focusAt(r, c - 1); }
        else if (e.key === "Enter" || e.key === "F2") { e.preventDefault(); startEdit(td); }
        else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
          e.preventDefault();
          navigator.clipboard?.writeText(td.dataset.raw ?? "").then(() => toast("Sel disalin.", "info")).catch(() => {});
        } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
          e.preventDefault(); startEdit(td, e.key);
        }
      };
      td.onpaste = async (e) => {
        if (td.classList.contains("editing")) return;
        e.preventDefault();
        const text = (e.clipboardData || window.clipboardData)?.getData("text") || "";
        if (!text.trim()) return;
        const matrix = text.replace(/\r/g, "").split("\n").filter((l) => l.length > 0).map((l) => l.split("\t"));
        const { r: startR, c: startC } = getCoords(td);
        const patches = new Map();
        matrix.forEach((rowVals, dr) => {
          const tr = table.querySelector(`tbody tr:nth-child(${startR + dr + 1})`);
          if (!tr) return;
          const cells = $$("td.sheet-cell", tr);
          rowVals.forEach((val, dc) => {
            const target = cells[startC + dc];
            if (!target) return;
            if (!patches.has(target.dataset.id)) patches.set(target.dataset.id, {});
            patches.get(target.dataset.id)[target.dataset.field] = cleanVal(target.dataset.type, val);
          });
        });
        try {
          for (const [id, patch] of patches.entries()) await saveMerged(id, patch);
          toast(`${patches.size} baris biaya iklan diperbarui via Paste.`);
          await reloadFn();
        } catch (err) { toast(err.message, "err"); }
      };
    });
  }

  // ===================== 3. MASTER & PENGATURAN =====================
  ODA.views.settings = async function (root) {
    const availTabs = [];
    if (can("settings")) {
      availTabs.push(
        { id: "fees", label: "⚖️ Tarif Fee & Atribusi Iklan" },
        { id: "wapresets", label: "💬 Template WA & Gambar" }
      );
    }
    if (can("users")) {
      availTabs.push(
        { id: "conn", label: "🔌 Koneksi & Kredensial" },
        { id: "users", label: "👥 User & Role" }
      );
    }
    if (can("audit")) availTabs.push({ id: "audit", label: "📜 Audit Log" });
    availTabs.push({ id: "password", label: "🔑 Ganti Password" });

    if (!availTabs.find((t) => t.id === setTab)) setTab = availTabs[0].id;

    root.innerHTML = `
      <div class="op-pill-tabs" id="setTabs">
        ${availTabs.map((t) => `<button class="tab ${setTab === t.id ? "active" : ""}" data-t="${t.id}">${t.label}</button>`).join("")}
      </div>
      <div id="setBody" class="op-stage"></div>`;
    $$("#setTabs .tab", root).forEach((b) => b.onclick = () => { setTab = b.dataset.t; ODA.views.settings(root); });
    const body = $("#setBody", root);
    if (setTab === "fees") await renderFeeSettings(body);
    else if (setTab === "wapresets") await renderWaPresetsSettings(body);
    else if (setTab === "conn") await renderConnections(body);
    else if (setTab === "users") await renderUsers(body);
    else if (setTab === "audit") await renderAuditLog(body);
    else if (setTab === "password") renderChangePassword(body);
  };

  const ING_ICONS = {
    kacang: "🥜",
    bawang_putih: "🧄",
    cabe_merah: "🌶️",
    cabe_rawit: "🔥",
    gula_jawa: "🍯",
    garam: "🧂",
    asam_jawa: "🌰",
    daun_jeruk: "🍃"
  };

  async function renderCombinedHppPanel(body) {
    body.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:18px">
        <div id="hppIngBox"></div>
        <div id="hppSkuBox" class="card panel"></div>
        <div id="hppHistoryBox"></div>
      </div>`;
    const ingBox = $("#hppIngBox", body);
    const skuBox = $("#hppSkuBox", body);
    const historyBox = $("#hppHistoryBox", body);
    const refreshAll = async () => {
      await renderIngredientHpp(ingBox, refreshAll, historyBox);
      await renderSkuMaster(skuBox, ingBox);
    };
    await refreshAll();
  }

  async function renderIngredientHpp(body, onRefresh = null, historyTargetEl = null) {
    const reload = onRefresh || (() => renderIngredientHpp(body, null, historyTargetEl));
    const data = await api("/ingredients/hpp-logs");
    const recipe = data.recipe || { yield_kg: 18, ingredients: [] };
    const logs = data.logs || [];
    const logsAsc = [...logs].reverse();

    const getBaselineForDate = (ymdStr) => {
      let matched = null;
      for (const l of logsAsc) {
        if (l.effective_date <= ymdStr) matched = l;
        else break;
      }
      return {
        prices: matched ? (matched.resolved_prices || {}) : (data.latestPrices || {}),
        procCost: matched ? Number(matched.processing_cost || 0) : Number(data.latestProcessingCost || 0),
        prevHppPerKg: matched ? Number(matched.hpp_per_kg || 0) : Number(data.currentHpp?.hpp_per_kg || 0)
      };
    };

    body.innerHTML = `
      <div class="grid g-2" style="align-items:start;margin-bottom:18px">
        <!-- KIRI: FORM INPUT PARTIAL HARGA BAHAN PER KG -->
        <form id="formIngHpp" class="card panel">
          <div class="section-title" style="margin-top:0">
            <span>⚡ Input / Update Harga Bahan per Kg</span>
            <div style="display:flex;gap:6px">
              <button type="button" class="link-chip" id="btnPrefillIng" title="Isi semua kolom dari harga terakhir">📋 Isi Harga Terakhir</button>
              <button type="button" class="link-chip" id="btnClearIng">🗑️ Reset</button>
            </div>
          </div>
          <p class="hint" style="margin-bottom:12px">
            Cukup isi <b>bahan yang harganya berubah saja</b> (misal hanya <b>Bawang Putih</b>). Kolom yang dikosongkan otomatis memakai harga terakhir sebelumnya dan langsung memperbarui HPP mulai tanggal tersebut.
          </p>

          <div class="form-step" style="margin-bottom:12px">
            <div class="form-grid">
              <div>
                <label>📅 Tanggal Berlaku Perubahan HPP</label>
                <input type="date" name="effective_date" id="ingEffDate" value="${today()}" required />
              </div>
              <div>
                <label>⚙️ Biaya Olah / Batch (Minyak/Gas — Opsional)</label>
                <input type="number" min="0" data-ing-proc="1" id="ingProcCost" placeholder="Tetap Rp0" />
              </div>
            </div>
          </div>

          <div class="form-grid" id="ingInputsGrid">
            ${recipe.ingredients.map((ing) => `
              <div>
                <label>${ING_ICONS[ing.key] || "🥣"} ${esc(ing.label)} <span class="hint" style="text-transform:none">(${String(ing.qty_kg).replace(".", ",")} kg/batch)</span></label>
                <input type="number" min="0" data-ing-key="${esc(ing.key)}" placeholder="Rp / Kg..." />
              </div>
            `).join("")}
          </div>

          <div style="margin-top:12px">
            <label>📝 Catatan Perubahan (Opsional)</label>
            <input name="notes" id="ingNotes" placeholder="Contoh: Update kenaikan harga bawang putih..." />
          </div>

          <div style="margin-top:14px;display:flex;justify-content:flex-end">
            <button type="submit" class="btn btn-primary btn-shimmer" id="btnSaveIngHpp">💾 Simpan &amp; Update HPP Tanggal Ini</button>
          </div>
        </form>

        <!-- KANAN: SIMULASI LIVE RESEP 1 BATCH (10 KG KACANG -> 18 KG JADI) -->
        <div class="card panel" style="border-top:3px solid var(--teal)">
          <div class="section-title" style="margin-top:0">
            <span>🧮 Simulasi Resep 1 Batch → <span class="gold">${String(recipe.yield_kg).replace(".", ",")} Kg Jadi</span></span>
            <button type="button" class="link-chip" id="btnEditRecipeBom">⚖️ Edit Takaran Resep</button>
          </div>
          <div class="table-wrap" style="margin-bottom:12px"><table>
            <thead><tr><th>Bahan Baku</th><th class="r">Takaran</th><th class="r">Harga / Kg</th><th class="r">Subtotal Batch</th></tr></thead>
            <tbody id="ingSimBody"></tbody>
          </table></div>

          <div class="calc-box calc-box-pro" style="margin-top:0;grid-template-columns:repeat(2,1fr)">
            <div><span>Total Biaya 1 Batch</span><b id="simBatchTotal">Rp0</b></div>
            <div><span>HPP per 1 Kg Jadi (÷ ${String(recipe.yield_kg).replace(".", ",")} kg)</span><b class="gold" id="simHppKg">Rp0</b> <span id="simHppDelta"></span></div>
          </div>
          <div class="calc-box" style="margin-top:10px;grid-template-columns:repeat(3,1fr)">
            <div><span>HPP Kemasan 500g</span><b class="pos" id="simHpp500">Rp0</b></div>
            <div><span>HPP Kemasan 250g</span><b class="pos" id="simHpp250">Rp0</b></div>
            <div><span>HPP Kemasan 100g</span><b class="pos" id="simHpp100">Rp0</b></div>
          </div>
        </div>
      </div>`;

    const historyHtml = `
      <div class="card panel">
        <div class="section-title" style="margin-top:0">
          <span>📋 Riwayat Perubahan Harga Bahan &amp; HPP per Tanggal (${logs.length} periode)</span>
          <span class="hint">Tersinkron otomatis ke Master SKU, Pesanan di Rentang Tanggal, &amp; Google Sheets</span>
        </div>
        <div class="table-wrap"><table>
          <thead>
            <tr>
              <th>Aksi</th><th>Tgl Berlaku</th><th>Bahan Diupdate</th>
              <th class="r">HPP / Kg</th><th class="r">HPP 500g</th><th class="r">HPP 250g</th><th class="r">HPP 100g</th>
              <th class="r">Total 1 Batch</th><th class="r">Order</th><th>Rincian Harga Aktif (Rp/Kg)</th><th>Catatan</th>
            </tr>
          </thead>
          <tbody>${logs.map((l) => {
            const rpMap = l.resolved_prices || {};
            const priceSummary = recipe.ingredients.map((i) => `${i.label.split(" ")[0]}: ${rp(rpMap[i.key] || 0)}`).join(" · ");
            return `<tr>
              <td><div class="row-actions">
                <button type="button" class="icon-btn" title="Muat ke form untuk diedit" data-load-ing="${l.id}">✏️</button>
                <button type="button" class="icon-btn" style="color:var(--coral)" title="Hapus periode ini" data-del-ing="${l.id}">🗑️</button>
              </div></td>
              <td><b>${esc(l.effective_date)}</b></td>
              <td class="wrap"><span class="badge b-est">${esc(l.changed_fields || "Update")}</span></td>
              <td class="r gold"><b>${rp(l.hpp_per_kg)}</b></td>
              <td class="r pos"><b>${rp(l.hpp_500g)}</b></td>
              <td class="r">${rp(l.hpp_250g)}</td>
              <td class="r">${rp(l.hpp_100g)}</td>
              <td class="r">${rp(l.total_batch_cost)}</td>
              <td class="r"><span class="badge b-ch">${l.affected_orders_count} order</span></td>
              <td class="wrap"><span class="hint" style="font-size:11px">${esc(priceSummary)}${Number(l.processing_cost) > 0 ? ` · Olah: ${rp(l.processing_cost)}` : ""}</span></td>
              <td class="wrap">${esc(l.notes || "—")}</td>
            </tr>`;
          }).join("") || `<tr><td colspan="11" style="text-align:center;padding:26px" class="hint">Belum ada riwayat harga bahan. Silakan masukkan harga awal ke-8 bahan baku di form kiri atas untuk mengaktifkan Auto-HPP per tanggal.</td></tr>`}</tbody>
        </table></div>
      </div>`;

    const histHost = historyTargetEl || body;
    if (historyTargetEl) {
      historyTargetEl.innerHTML = historyHtml;
    } else {
      body.insertAdjacentHTML("beforeend", historyHtml);
    }

    const dateInput = $("#ingEffDate", body);
    const procInput = $("#ingProcCost", body);
    const notesInput = $("#ingNotes", body);
    const ingInputs = $$("[data-ing-key]", body);

    const refreshSimulation = () => {
      const base = getBaselineForDate(dateInput.value || today());
      procInput.placeholder = `Tetap ${rp(base.procCost)}`;

      let batchSum = 0;
      const rowsHtml = recipe.ingredients.map((ing) => {
        const inp = body.querySelector(`[data-ing-key="${ing.key}"]`);
        const basePrice = Number(base.prices[ing.key] || 0);
        if (inp) {
          inp.placeholder = basePrice > 0 ? `Tetap ${rp(basePrice)}/kg` : "Isi Rp/kg...";
        }
        const rawTyped = inp ? String(inp.value).trim() : "";
        const isEdited = rawTyped !== "";
        const usedPrice = isEdited ? Math.max(0, Number(rawTyped) || 0) : basePrice;
        const sub = Math.round(ing.qty_kg * usedPrice);
        batchSum += sub;
        return `<tr>
          <td>${ING_ICONS[ing.key] || "🥣"} <b>${esc(ing.label)}</b> ${isEdited ? `<span class="badge b-settled" style="font-size:9.5px">BARU</span>` : ""}</td>
          <td class="r">${String(ing.qty_kg).replace(".", ",")} kg</td>
          <td class="r ${isEdited ? "gold" : ""}">${rp(usedPrice)}</td>
          <td class="r"><b>${rp(sub)}</b></td>
        </tr>`;
      });

      const procTyped = String(procInput.value).trim() !== "";
      const usedProc = procTyped ? Math.max(0, Number(procInput.value) || 0) : base.procCost;
      if (usedProc > 0 || procTyped) {
        batchSum += Math.round(usedProc);
        rowsHtml.push(`<tr>
          <td>⚙️ <b>Biaya Olah / Batch</b> ${procTyped ? `<span class="badge b-settled" style="font-size:9.5px">BARU</span>` : ""}</td>
          <td class="r">1 batch</td>
          <td class="r">${rp(usedProc)}</td>
          <td class="r"><b>${rp(usedProc)}</b></td>
        </tr>`);
      }

      $("#ingSimBody", body).innerHTML = rowsHtml.join("");
      const yieldKg = Math.max(0.001, Number(recipe.yield_kg || 18));
      const hppKg = Math.round(batchSum / yieldKg);
      $("#simBatchTotal", body).textContent = rp(batchSum);
      $("#simHppKg", body).textContent = rp(hppKg);
      $("#simHpp500", body).textContent = rp(Math.round(hppKg * 0.5));
      $("#simHpp250", body).textContent = rp(Math.round(hppKg * 0.25));
      $("#simHpp100", body).textContent = rp(Math.round(hppKg * 0.1));

      const deltaEl = $("#simHppDelta", body);
      const diff = hppKg - base.prevHppPerKg;
      if (base.prevHppPerKg > 0 && diff !== 0) {
        deltaEl.innerHTML = `<span class="trend-pill ${diff > 0 ? "trend-down" : "trend-up"}">${diff > 0 ? "▲ +" : "▼ "}${rp(diff)}/kg</span>`;
      } else {
        deltaEl.innerHTML = "";
      }
    };

    dateInput.onchange = refreshSimulation;
    procInput.oninput = refreshSimulation;
    ingInputs.forEach((inp) => { inp.oninput = refreshSimulation; });
    refreshSimulation();

    $("#btnPrefillIng", body).onclick = () => {
      const base = getBaselineForDate(dateInput.value || today());
      ingInputs.forEach((inp) => {
        const v = base.prices[inp.dataset.ingKey];
        inp.value = v !== undefined && Number(v) > 0 ? Number(v) : "";
      });
      procInput.value = base.procCost > 0 ? base.procCost : "";
      refreshSimulation();
    };
    $("#btnClearIng", body).onclick = () => {
      ingInputs.forEach((inp) => { inp.value = ""; });
      procInput.value = "";
      notesInput.value = "";
      refreshSimulation();
    };

    let replaceInputsMode = false;
    const logMap = Object.fromEntries(logs.map((l) => [l.id, l]));
    $$("[data-load-ing]", histHost).forEach((btn) => {
      btn.onclick = () => {
        const l = logMap[btn.dataset.loadIng];
        if (!l) return;
        replaceInputsMode = true;
        dateInput.value = l.effective_date;
        const inpObj = l.input_prices || {};
        ingInputs.forEach((inp) => {
          const k = inp.dataset.ingKey;
          inp.value = inpObj[k] !== undefined ? inpObj[k] : (l.resolved_prices?.[k] ?? "");
        });
        procInput.value = inpObj.__processing_cost !== undefined ? inpObj.__processing_cost : (Number(l.processing_cost) > 0 ? Number(l.processing_cost) : "");
        notesInput.value = l.notes || "";
        refreshSimulation();
        dateInput.scrollIntoView({ behavior: "smooth", block: "center" });
        toast(`Data tanggal ${l.effective_date} dimuat ke form. Ubah lalu klik Simpan.`);
      };
    });

    $$("[data-del-ing]", histHost).forEach((btn) => {
      btn.onclick = () => {
        const l = logMap[btn.dataset.delIng];
        confirmDialog(`Hapus riwayat harga bahan tanggal ${l?.effective_date}? Timeline HPP & pesanan terkait akan dihitung ulang otomatis.`, async () => {
          const r = await api(`/ingredients/hpp-logs/${btn.dataset.delIng}`, { method: "DELETE" });
          state.bootstrap = await api("/bootstrap");
          toast(`Riwayat dihapus (${r.syncStats?.updatedOrdersCount || 0} pesanan disesuaikan).`);
          await reload();
        });
      };
    });

    $("#btnEditRecipeBom", body).onclick = () => {
      const fieldsHtml = `
        <div class="form-grid" id="recipeBomModalForm">
          <div class="full">
            <label>🎯 Hasil Jadi Standar 1 Batch (Kg Sambal Pecel)</label>
            <input type="number" step="0.01" min="0.1" name="yield_kg" value="${recipe.yield_kg}" />
          </div>
          ${recipe.ingredients.map((ing) => `
            <div>
              <label>${ING_ICONS[ing.key] || "🥣"} Takaran ${esc(ing.label)} (Kg)</label>
              <input type="number" step="0.01" min="0" data-bom-key="${esc(ing.key)}" data-bom-label="${esc(ing.label)}" value="${ing.qty_kg}" />
            </div>
          `).join("")}
        </div>`;
      openModal("⚖️ Standar Takaran Resep 1 Batch", fieldsHtml, [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan Resep & Hitung Ulang HPP", onClick: (btn) => withBtn(btn, async () => {
          const modalEl = $("#recipeBomModalForm");
          const yieldKg = Math.max(0.1, Number(modalEl.querySelector("[name=yield_kg]").value) || 18);
          const ingredients = $$("[data-bom-key]", modalEl).map((el) => ({
            key: el.dataset.bomKey,
            label: el.dataset.bomLabel,
            qty_kg: Math.max(0, Number(el.value) || 0)
          }));
          const out = await api("/settings/recipe_bom", { method: "PUT", body: { yield_kg: yieldKg, ingredients } });
          state.bootstrap = await api("/bootstrap");
          toast(`Resep disimpan! ${out.syncStats?.updatedOrdersCount || 0} pesanan diperbarui.`);
          closeModal();
          await reload();
        }) }
      ]);
    };

    $("#formIngHpp", body).onsubmit = (e) => {
      e.preventDefault();
      withBtn($("#btnSaveIngHpp", body), async () => {
        const prices = {};
        ingInputs.forEach((inp) => {
          if (String(inp.value).trim() !== "") prices[inp.dataset.ingKey] = Number(inp.value);
        });
        const payload = {
          effective_date: dateInput.value || today(),
          prices,
          processing_cost: String(procInput.value).trim() !== "" ? Number(procInput.value) : undefined,
          notes: notesInput.value.trim(),
          replace_inputs: replaceInputsMode
        };
        const r = await api("/ingredients/hpp-logs", { method: "POST", body: payload });
        replaceInputsMode = false;
        state.bootstrap = await api("/bootstrap");
        toast(`HPP tgl ${r.row.effective_date} diperbarui: Rp${Number(r.row.hpp_per_kg).toLocaleString("id-ID")}/kg (${r.syncStats.updatedOrdersCount} pesanan disesuaikan).`);
        await reload();
      }, "Menghitung HPP...").catch(() => {});
    };
  }

  async function renderSkuMaster(body, ingSectionEl = null) {
    const { rows } = await api("/skus");
    const fields = [
      { name: "sku_code", label: "Kode SKU", placeholder: "PEDAS_250G" },
      { name: "variant_name", label: "Varian Rasa", placeholder: "Pedas Sedang" },
      { name: "pack_size", label: "Kemasan", placeholder: "250g" },
      { name: "weight_kg", label: "Berat (Kg)", type: "number", step: "0.01" },
      { name: "default_price", label: "Harga Jual Default (Rp)", type: "number" },
      { name: "hpp_product", label: "HPP Produk (Rp/pack)", type: "number" },
      { name: "hpp_packaging", label: "Biaya Packing (Rp/pack)", type: "number" },
      { name: "effective_from", label: "Berlaku Mulai", type: "date", value: today() }
    ];
    body.innerHTML = `
      <div class="section-title" style="margin-top:0">
        <span>📦 Master Produk, Kemasan & HPP</span>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary" id="btnJumpIng">🥜 Hitung dari Harga Bahan Baku</button>
          <button class="btn btn-primary" id="btnAddSku">+ Tambah SKU</button>
        </div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Kode SKU</th><th>Varian</th><th>Kemasan</th><th class="r">Berat</th><th class="r">Harga Default</th><th class="r">HPP Produk</th><th class="r">Packing/Pack</th><th>Berlaku</th><th>Aksi</th></tr></thead>
        <tbody>${rows.map((s) => `<tr>
          <td><b>${esc(s.sku_code)}</b></td><td>${esc(s.variant_name)}</td><td>${esc(s.pack_size)}</td>
          <td class="r">${s.weight_kg} kg</td><td class="r">${rp(s.default_price)}</td>
          <td class="r gold"><b>${rp(s.hpp_product)}</b></td><td class="r">${rp(s.hpp_packaging)}</td>
          <td>${fmtDate(s.effective_from)}</td>
          <td><div class="row-actions">
            <button class="icon-btn" data-es="${s.id}">✏️</button>
            <button class="icon-btn" data-ds="${s.id}" style="color:var(--coral)">🗑️</button>
          </div></td>
        </tr>`).join("")}</tbody>
      </table></div>`;
    const map = Object.fromEntries(rows.map((s) => [s.id, s]));
    $("#btnJumpIng", body).onclick = () => {
      if (ingSectionEl) ingSectionEl.scrollIntoView({ behavior: "smooth", block: "start" });
    };
    $("#btnAddSku", body).onclick = () => openModal("Tambah SKU & HPP", formFields(fields), [
      { label: "Batal", cls: "btn-secondary", onClick: closeModal },
      { label: "💾 Simpan", onClick: (btn) => withBtn(btn, async () => { await api("/skus", { method: "POST", body: readForm($("#modalBody")) }); state.bootstrap = await api("/bootstrap"); toast("SKU tersimpan."); closeModal(); await renderSkuMaster(body); }) }
    ]);
    $$("[data-es]", body).forEach((b) => b.onclick = () => {
      const s = map[b.dataset.es];
      openModal(`Edit SKU ${s.sku_code}`, formFields(fields, s), [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan", onClick: (btn) => withBtn(btn, async () => { await api(`/skus/${s.id}`, { method: "PUT", body: readForm($("#modalBody")) }); state.bootstrap = await api("/bootstrap"); toast("HPP SKU diperbarui."); closeModal(); await renderSkuMaster(body); }) }
      ]);
    });
    $$("[data-ds]", body).forEach((b) => b.onclick = () => confirmDialog("Hapus SKU ini?", async () => {
      await api(`/skus/${b.dataset.ds}`, { method: "DELETE" }); state.bootstrap = await api("/bootstrap"); toast("SKU dihapus."); await renderSkuMaster(body);
    }));
  }

  async function renderWaPresetsSettings(body) {
    const s = await api("/settings");
    const presets = JSON.parse(JSON.stringify(s.wa_manual_presets || { images: [], templates: [] }));

    const draw = () => {
      body.innerHTML = `<div class="grid g-2">
        <div class="card panel">
          <div class="section-title" style="margin-top:0"><span>🖼️ Daftar URL Gambar WA Manual</span><button class="btn btn-secondary" id="btnAddImg" style="padding:5px 10px;font-size:12px">+ Tambah Gambar</button></div>
          <p class="hint" style="margin-bottom:12px">Mendukung link Google Drive (otomatis dikonversi ke preview thumbnail) maupun URL gambar langsung (.jpg/.png).</p>
          <div id="imgPresetList" style="display:flex;flex-direction:column;gap:10px">
            ${presets.images.map((im, i) => `<div style="display:grid;grid-template-columns:120px 1fr auto;gap:8px;align-items:center">
              <input data-im="${i}" data-k="label" value="${esc(im.label || "")}" placeholder="Nama gambar" />
              <input data-im="${i}" data-k="url" value="${esc(im.url || "")}" placeholder="https://drive.google.com/file/d/..." />
              <button class="icon-btn" data-rmim="${i}" style="color:var(--coral)">✕</button>
            </div>`).join("") || `<div class="hint">Belum ada gambar.</div>`}
          </div>
        </div>

        <div class="card panel">
          <div class="section-title" style="margin-top:0"><span>📝 Template Teks Pesan WA</span><button class="btn btn-secondary" id="btnAddTpl" style="padding:5px 10px;font-size:12px">+ Tambah Template</button></div>
          <p class="hint" style="margin-bottom:12px">Template ini muncul sebagai tombol cepat 1-klik di halaman <b>💬 Kirim WA Manual</b>.</p>
          <div id="tplPresetList" style="display:flex;flex-direction:column;gap:12px">
            ${presets.templates.map((t, i) => `<div style="padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--sub)">
              <div style="display:flex;gap:8px;margin-bottom:8px">
                <input data-tp="${i}" data-k="label" value="${esc(t.label || "")}" placeholder="Judul template (misal: Konfirmasi COD)" />
                <button class="icon-btn" data-rmtp="${i}" style="color:var(--coral)">✕</button>
              </div>
              <textarea data-tp="${i}" data-k="text" rows="2" placeholder="Isi teks pesan...">${esc(t.text || "")}</textarea>
            </div>`).join("") || `<div class="hint">Belum ada template teks.</div>`}
          </div>
        </div>
      </div>
      <div style="margin-top:16px;display:flex;justify-content:flex-end">
        <button class="btn btn-primary btn-shimmer" id="btnSaveWaPresets" style="padding:11px 22px">💾 Simpan Template WA &amp; Gambar</button>
      </div>`;

      $$("[data-im]", body).forEach((el) => el.oninput = () => { presets.images[el.dataset.im][el.dataset.k] = el.value; });
      $$("[data-rmim]", body).forEach((b) => b.onclick = () => { presets.images.splice(Number(b.dataset.rmim), 1); draw(); });
      $("#btnAddImg", body).onclick = () => { presets.images.push({ label: `Gambar ${presets.images.length + 1}`, url: "" }); draw(); };

      $$("[data-tp]", body).forEach((el) => el.oninput = () => { presets.templates[el.dataset.tp][el.dataset.k] = el.value; });
      $$("[data-rmtp]", body).forEach((b) => b.onclick = () => { presets.templates.splice(Number(b.dataset.rmtp), 1); draw(); });
      $("#btnAddTpl", body).onclick = () => { presets.templates.push({ label: "Template Baru", text: "" }); draw(); };

      $("#btnSaveWaPresets", body).onclick = (e) => withBtn(e.currentTarget, async () => {
        const clean = {
          images: presets.images.filter((x) => (x.url || "").trim()),
          templates: presets.templates.filter((x) => (x.label || "").trim() && (x.text || "").trim())
        };
        await api("/settings/wa_manual_presets", { method: "PUT", body: clean });
        state.bootstrap = await api("/bootstrap");
        toast("Template WA & Daftar Gambar berhasil disimpan.");
      }).catch(() => {});
    };
    draw();
  }

  async function renderFeeSettings(body) {
    const s = await api("/settings");
    body.innerHTML = `<div class="grid g-2">
      <div class="card panel">
        <div class="section-title" style="margin-top:0">🚚 Biaya Packing Dasar & Komisi CS</div>
        <div id="opCostForm">${formFields([
          { name: "base_packing_per_order", label: "Biaya Packing Dasar per Paket/Resi (Rp)", type: "number", value: s.operational_costs.base_packing_per_order },
          { name: "cs_commission_wa_delivered", label: "Komisi CS per Order WA (Rp)", type: "number", value: s.operational_costs.cs_commission_wa_delivered },
          {
            name: "cs_commission_mode",
            label: "Mode Pengakuan Komisi CS",
            type: "select",
            full: true,
            value: s.operational_costs.cs_commission_mode || "on_delivered",
            options: [
              ["on_delivered", "📦 Komisi CS baru diakui saat order DELIVERED"],
              ["on_create", "📝 Komisi CS baru diakui saat order dibuat"]
            ]
          }
        ])}</div>
        <button class="btn btn-primary" style="margin-top:12px" id="btnSaveOpCost">💾 Simpan</button>
      </div>
      <div class="card panel">
        <div class="section-title" style="margin-top:0">📢 PPN Iklan & Default Channel Meta</div>
        <div id="adTaxForm">${formFields([
          { name: "meta_ppn_pct", label: "PPN Meta Ads (%)", type: "number", value: s.ad_tax_and_attribution.meta_ppn_pct },
          { name: "google_ppn_pct", label: "PPN Google Ads (%)", type: "number", value: s.ad_tax_and_attribution.google_ppn_pct },
          { name: "shopee_ads_ppn_pct", label: "PPN Shopee Ads (%)", type: "number", value: s.ad_tax_and_attribution.shopee_ads_ppn_pct ?? 0 },
          { name: "tiktok_ads_ppn_pct", label: "PPN TikTok Ads (%)", type: "number", value: s.ad_tax_and_attribution.tiktok_ads_ppn_pct ?? 0 },
          { name: "default_meta_channel", label: "Default Channel Meta", type: "select", value: s.ad_tax_and_attribution.default_meta_channel, options: ["WHATSAPP", "SHOPEE", "TIKTOK", "OTHER"] }
        ])}</div>
        <button class="btn btn-primary" style="margin-top:12px" id="btnSaveAdTax">💾 Simpan</button>
      </div>
      <div class="card panel">
        <div class="section-title" style="margin-top:0">💳 Tarif Fee COD Aggregator (JSON)</div>
        <textarea id="aggJson" rows="7" class="mono">${esc(JSON.stringify(s.aggregator_fees, null, 2))}</textarea>
        <button class="btn btn-primary" style="margin-top:10px" id="btnSaveAgg">💾 Simpan Tarif COD</button>
      </div>
      <div class="card panel">
        <div class="section-title" style="margin-top:0">🛒 Default Potongan Marketplace (JSON)</div>
        <textarea id="mpJson" rows="7" class="mono">${esc(JSON.stringify(s.marketplace_fees, null, 2))}</textarea>
        <button class="btn btn-primary" style="margin-top:10px" id="btnSaveMpFee">💾 Simpan Tarif MP</button>
      </div>
    </div>`;

    $("#btnSaveOpCost", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      const v = readForm($("#opCostForm", body));
      await api("/settings/operational_costs", {
        method: "PUT",
        body: {
          base_packing_per_order: Number(v.base_packing_per_order),
          cs_commission_wa_delivered: Number(v.cs_commission_wa_delivered),
          cs_commission_mode: v.cs_commission_mode || "on_delivered"
        }
      });
      state.bootstrap = await api("/bootstrap");
      toast("Biaya operasional & komisi tersimpan.");
    }).catch(() => {});
    $("#btnSaveAdTax", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      const v = readForm($("#adTaxForm", body));
      await api("/settings/ad_tax_and_attribution", {
        method: "PUT",
        body: {
          ...s.ad_tax_and_attribution,
          meta_ppn_pct: Number(v.meta_ppn_pct || 0),
          google_ppn_pct: Number(v.google_ppn_pct || 0),
          shopee_ads_ppn_pct: Number(v.shopee_ads_ppn_pct || 0),
          tiktok_ads_ppn_pct: Number(v.tiktok_ads_ppn_pct || 0),
          default_meta_channel: v.default_meta_channel
        }
      });
      state.bootstrap = await api("/bootstrap");
      toast("Aturan pajak & atribusi iklan tersimpan.");
    }).catch(() => {});
    $("#btnSaveAgg", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      await api("/settings/aggregator_fees", { method: "PUT", body: JSON.parse($("#aggJson", body).value) });
      state.bootstrap = await api("/bootstrap"); toast("Tarif COD tersimpan.");
    }).catch(() => {});
    $("#btnSaveMpFee", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      await api("/settings/marketplace_fees", { method: "PUT", body: JSON.parse($("#mpJson", body).value) });
      state.bootstrap = await api("/bootstrap"); toast("Tarif Marketplace tersimpan.");
    }).catch(() => {});
  }

  async function renderConnections(body) {
    const st = await api("/status");
    const ig = st.integrations || {};
    const pgConnected = st.db?.mode === "postgresql";
    const gsOk = Boolean(st.backup?.configured);
    const n8nOn = st.n8n?.enabled !== false;

    body.innerHTML = `
      <div class="section-title" style="margin-top:0">🗄️ Database Utama, Live Backup &amp; Webhook</div>
      <div class="conn-grid-3">
        <!-- 1. POSTGRESQL -->
        <div class="card conn-card" style="border-top:3px solid #336791">
          <div class="conn-head">
            <span class="conn-title">🐘 PostgreSQL Utama</span>
            <span class="badge ${pgConnected ? "b-settled" : "b-est"}">${pgConnected ? "✔ Terhubung" : "In-Memory"}</span>
          </div>
          <p class="conn-desc">Mode aktif: <b>${esc(st.db.mode)}</b> (${esc(st.db.host)} / ${esc(st.db.database)}).</p>
          <div id="pgForm" class="conn-body">
            <div>
              <label>DATABASE_URL (Opsional)</label>
              <input name="connectionString" placeholder="postgresql://user:pass@host:5432/oda_finance" />
            </div>
            <div class="conn-row-2">
              <div><label>Host</label><input name="host" placeholder="localhost / IP Server" /></div>
              <div><label>Port</label><input name="port" type="number" value="5432" /></div>
            </div>
            <div class="conn-row-2">
              <div><label>Nama Database</label><input name="database" placeholder="oda_finance" /></div>
              <div><label>Username</label><input name="user" placeholder="postgres" /></div>
            </div>
            <div>
              <label>Password Database</label>
              <input name="password" type="password" placeholder="••••••••" />
            </div>
            <label class="conn-check">
              <input type="checkbox" name="ssl" />
              <span>Gunakan SSL (PostgreSQL Cloud / Remote)</span>
            </label>
          </div>
          <div class="conn-foot">
            <button class="btn btn-primary" id="btnConnPg">🔌 Uji &amp; Hubungkan PostgreSQL</button>
          </div>
        </div>

        <!-- 2. GOOGLE SHEETS LIVE BACKUP -->
        <div class="card conn-card" style="border-top:3px solid #0F9D58">
          <div class="conn-head">
            <span class="conn-title">📗 Backup Google Sheets</span>
            <span class="badge ${gsOk ? "b-settled" : "b-est"}">${gsOk ? "✔ Aktif" : "Belum diisi"}</span>
          </div>
          <p class="conn-desc">${gsOk ? `Service Account: <b>${esc(st.backup.serviceAccountEmail)}</b>.` : "Share Google Sheet kosong sebagai <b>Editor</b> ke email Service Account."}</p>
          <div id="gsForm" class="conn-body">
            <div>
              <label>Google Spreadsheet ID</label>
              <input name="spreadsheetId" value="${esc(st.backup.spreadsheetId || "")}" placeholder="1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms" />
            </div>
            <div class="conn-grow">
              <label>Isi File JSON Service Account</label>
              <textarea name="serviceAccountJson" class="mono" placeholder='{"type":"service_account","client_email":"...","private_key":"..."}'></textarea>
            </div>
          </div>
          <div class="conn-foot">
            <button class="btn btn-primary" id="btnSaveGs">💾 Simpan Sheets</button>
            <button class="btn btn-secondary" id="btnFullResync">🔄 Full Re-Sync</button>
          </div>
        </div>

        <!-- 3. WEBHOOK KELUAR KE N8N -->
        <div class="card conn-card" style="border-top:3px solid #EA4B71">
          <div class="conn-head">
            <span class="conn-title">🔗 Webhook Keluar n8n</span>
            <span class="badge ${n8nOn ? "b-settled" : "b-est"}">${n8nOn ? `✔ Aktif (${st.n8n?.totalSent || 0}x)` : "Nonaktif"}</span>
          </div>
          <p class="conn-desc">Pengiriman non-blocking otomatis untuk setiap transaksi &amp; ekstraksi AI.</p>
          <div id="n8nForm" class="conn-body">
            <div>
              <label>URL Webhook Form (WA, MP, Iklan, Return)</label>
              <input name="formUrl" value="${esc(st.n8n?.formUrl || "")}" placeholder="https://n8n-78f029.app2.flaz.my.id/webhook/tracking-purchase" />
            </div>
            <div>
              <label>URL Webhook Meta Reload</label>
              <input name="metaUrl" value="${esc(st.n8n?.metaUrl || "")}" placeholder="https://n8n-78f029.app2.flaz.my.id/webhook/meta" />
            </div>
            <label class="conn-check">
              <input type="checkbox" name="enabled" ${n8nOn ? "checked" : ""} />
              <span>Aktifkan pengiriman otomatis ke Webhook n8n</span>
            </label>
            <div class="conn-meta-box">
              <div>📡 Total Terkirim: <b>${st.n8n?.totalSent || 0} payload</b></div>
              <div>⚡ Mode: <b>Asynchronous Non-Blocking POST</b></div>
              <div>📦 Event: Closing WA, MP, Iklan, RTS, Smart AI &amp; Meta</div>
            </div>
          </div>
          <div class="conn-foot">
            <button class="btn btn-primary" id="btnSaveN8n">💾 Simpan Webhook n8n</button>
          </div>
        </div>
      </div>

      <div class="section-title" style="margin-top:24px">🔐 Kredensial API Pihak Ketiga (Disimpan Aman di Server)</div>
      <div class="conn-grid-2">
        <!-- 1. META MARKETING API -->
        <div class="card conn-card" style="border-top:3px solid #1877F2">
          <div class="conn-head">
            <span class="conn-title">📘 Meta Marketing API</span>
            <span class="badge ${ig.metaConfigured ? "b-settled" : "b-est"}">${ig.metaConfigured ? "✔ Tersimpan" : "Belum diisi"}</span>
          </div>
          <p class="conn-desc">Digunakan oleh menu <b>Live Meta Ads</b> &amp; Auto-Sync Spend Meta. Kosongkan token jika tidak ingin mengganti.</p>
          <div id="metaCredForm" class="conn-body">
            <div>
              <label>Meta Access Token</label>
              <input name="metaAccessToken" type="password" placeholder="EAA..." />
            </div>
            <div class="conn-row-2">
              <div><label>Default Ad Account IDs</label><input name="metaDefaultAccountIds" value="${esc(ig.metaDefaultAccountIds || "")}" placeholder="3220573934825464" /></div>
              <div><label>Versi Graph API</label><input name="metaApiVersion" value="${esc(ig.metaApiVersion || "v19.0")}" placeholder="v19.0" /></div>
            </div>
          </div>
          <div class="conn-foot">
            <button class="btn btn-primary" data-save-integ="metaCredForm">💾 Simpan Meta API</button>
          </div>
        </div>

        <!-- 2. TELEGRAM BOT OTP -->
        <div class="card conn-card" style="border-top:3px solid #26A5E4">
          <div class="conn-head">
            <span class="conn-title">✈️ Telegram Bot OTP</span>
            <span class="badge ${ig.telegramConfigured ? "b-settled" : "b-est"}">${ig.telegramConfigured ? "✔ Tersimpan" : "Belum diisi"}</span>
          </div>
          <p class="conn-desc">Digunakan untuk pengiriman kode login OTP 6-digit ke grup/chat Telegram resmi tim Anda.</p>
          <div id="tgCredForm" class="conn-body">
            <div>
              <label>Telegram Bot Token</label>
              <input name="telegramBotToken" type="password" placeholder="123456789:AAG..." />
            </div>
            <div>
              <label>Telegram Chat ID Grup / Tujuan</label>
              <input name="telegramChatId" value="${esc(ig.telegramChatId || "")}" placeholder="-1002126985643" />
            </div>
          </div>
          <div class="conn-foot">
            <button class="btn btn-primary" data-save-integ="tgCredForm">💾 Simpan Telegram OTP</button>
          </div>
        </div>

        <!-- 3. GOOGLE GEMINI AI -->
        <div class="card conn-card" style="border-top:3px solid var(--gold)">
          <div class="conn-head">
            <span class="conn-title">✨ Google Gemini AI</span>
            <span class="badge ${ig.geminiConfigured ? "b-settled" : "b-est"}">${ig.geminiConfigured ? "✔ Tersimpan" : "Belum diisi"}</span>
          </div>
          <p class="conn-desc">Digunakan sebagai ekstraktor AI pada <b>Smart AI Auto-Fill Chat WhatsApp</b> apabila webhook tidak aktif.</p>
          <div id="geminiCredForm" class="conn-body">
            <div>
              <label>Gemini API Key</label>
              <input name="geminiApiKey" type="password" placeholder="AIzaSy..." />
            </div>
            <div>
              <label>Model Gemini AI</label>
              <input name="geminiModel" value="${esc(ig.geminiModel || "gemini-2.5-flash")}" placeholder="gemini-2.5-flash" />
            </div>
          </div>
          <div class="conn-foot">
            <button class="btn btn-primary" data-save-integ="geminiCredForm">💾 Simpan Gemini AI</button>
          </div>
        </div>

        <!-- 4. WAHA (WHATSAPP HTTP API) -->
        <div class="card conn-card" style="border-top:3px solid #25D366">
          <div class="conn-head">
            <span class="conn-title">💬 WA Gateway — WAHA</span>
            <span class="badge ${ig.waGatewayConfigured ? "b-settled" : "b-est"}">${ig.waGatewayConfigured ? "✔ Aktif" : "Belum diisi"}</span>
          </div>
          <p class="conn-desc">Terhubung langsung ke server <b>WAHA</b> (<code>/api/sendText</code> &amp; <code>/api/sendImage</code> dengan header <code>X-Api-Key</code> dan format <code>@c.us</code>).</p>
          <div id="wahaCredForm" class="conn-body">
            <div>
              <label>WAHA Server URL</label>
              <input name="waGatewayUrl" value="${esc(ig.waGatewayUrl || "")}" placeholder="https://waha.domainanda.com" />
            </div>
            <div class="conn-row-2">
              <div><label>WAHA Session Name</label><input name="wahaSession" value="${esc(ig.wahaSession || "default")}" placeholder="default" /></div>
              <div><label>WAHA API Key ${ig.waGatewayTokenConfigured ? "· ✔" : ""}</label><input name="waGatewayToken" type="password" placeholder="X-Api-Key WAHA..." /></div>
            </div>
          </div>
          <div class="conn-foot">
            <button class="btn btn-primary" data-save-integ="wahaCredForm">💾 Simpan Kredensial WAHA</button>
          </div>
        </div>

        <!-- 5. MENGANTAR PUBLIC API & WEBHOOK MASUK -->
        <div class="card conn-card" style="border-top:3px solid #FF9F1C">
          <div class="conn-head">
            <span class="conn-title">🚚 Mengantar API &amp; Webhook Masuk</span>
            <span class="badge ${ig.mengantarConfigured ? "b-settled" : "b-est"}">${ig.mengantarConfigured ? "✔ API Key Aktif" : "Opsional"}</span>
          </div>
          <p class="conn-desc">Dipakai oleh menu <b>Piutang COD</b> untuk menarik data resi langsung dari <code>api-public.mengantar.com</code> dan mengamankan webhook masuk 24/7.</p>
          <div id="mengantarCredForm" class="conn-body">
            <div>
              <label>Mengantar Public API Key</label>
              <input name="mengantarApiKey" type="password" placeholder="API Key Check order status..." />
            </div>
            <div>
              <label>Mengantar Webhook Secret (<code>x-signature</code>) ${ig.mengantarWebhookSecretConfigured ? "· ✔ Aktif" : ""}</label>
              <input name="mengantarWebhookSecret" type="password" placeholder="Webhook Secret dari dashboard Mengantar..." />
            </div>
            <div>
              <label>Secret Token Webhook n8n ${ig.inboundWebhookSecretConfigured ? "· ✔ Aktif" : ""}</label>
              <input name="webhookInboundSecret" type="password" placeholder="Token rahasia opsional untuk ?secret=..." />
            </div>
          </div>
          <div class="conn-foot">
            <button class="btn btn-primary" data-save-integ="mengantarCredForm">💾 Simpan Kredensial Mengantar</button>
          </div>
        </div>
      </div>`;

    $("#btnConnPg", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      const r = await api("/connections/postgres", { method: "POST", body: readForm($("#pgForm", body)) });
      toast(r.message); ODA.refreshStatus();
    }, "Menghubungkan...").catch(() => {});
    $("#btnSaveGs", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      await api("/connections/google-sheets", { method: "POST", body: readForm($("#gsForm", body)) });
      toast("Kredensial Google Sheets tersimpan."); ODA.refreshStatus(); await renderConnections(body);
    }).catch(() => {});
    $("#btnSaveN8n", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      await api("/connections/n8n-webhook", { method: "POST", body: readForm($("#n8nForm", body)) });
      toast("Pengaturan Webhook n8n tersimpan."); ODA.refreshStatus(); await renderConnections(body);
    }).catch(() => {});
    $$("[data-save-integ]", body).forEach((btn) => {
      btn.onclick = () => withBtn(btn, async () => {
        const container = $(`#${btn.dataset.saveInteg}`, body);
        const r = await api("/connections/integrations", { method: "POST", body: readForm(container) });
        toast(r.message); ODA.refreshStatus(); await renderConnections(body);
      }).catch(() => {});
    });
    $("#btnFullResync", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      const r = await api("/backup/full-resync", { method: "POST", body: ODA.resolveRange() });
      toast(`Full Re-Sync selesai: ${JSON.stringify(r.counts)}`); ODA.refreshStatus();
    }, "Sinkronisasi...").catch(() => {});
  }

  function renderChangePassword(body) {
    body.innerHTML = `
      <form id="formChangePwdPage" class="card panel" style="max-width:520px">
        <div class="section-title" style="margin-top:0">🔑 Ganti Password Akun (${esc(state.user?.username || "")})</div>
        <p class="hint" style="margin-bottom:14px">Gunakan minimal 6 karakter untuk menjaga keamanan akses akun Anda.</p>
        ${formFields([
          { name: "old_password", label: "Password Saat Ini", type: "password", full: true },
          { name: "new_password", label: "Password Baru (min. 6 karakter)", type: "password", full: true },
          { name: "confirm_password", label: "Konfirmasi Password Baru", type: "password", full: true }
        ])}
        <div style="margin-top:16px;display:flex;justify-content:flex-end">
          <button type="submit" class="btn btn-primary btn-shimmer" id="btnSubmitPwdPage">💾 Perbarui Password</button>
        </div>
      </form>`;
    $("#formChangePwdPage", body).onsubmit = (e) => {
      e.preventDefault();
      withBtn($("#btnSubmitPwdPage", body), async () => {
        const d = readForm(e.target);
        if (!d.new_password || d.new_password.length < 6) throw new Error("Password baru minimal 6 karakter.");
        if (d.new_password !== d.confirm_password) throw new Error("Konfirmasi password baru tidak sama.");
        await api("/users/change-password", { method: "POST", body: { old_password: d.old_password, new_password: d.new_password } });
        toast("Password akun berhasil diperbarui.");
        e.target.reset();
      }).catch(() => {});
    };
  }

  const FALLBACK_ALL_PERMS = [
    { key: "pnl", label: "💰 Profit per Channel & Export P&L", desc: "Akses dashboard Profit per Channel, Target Bulanan, dan Export Excel/PDF P&L." },
    { key: "orders", label: "🛒 Operasional Order & Produksi", desc: "Input & riwayat Closing WA, Marketplace, Kirim WA Manual, RTS, & Rekap Produksi." },
    { key: "orders_financial", label: "💵 Lihat/Edit HPP & Dana Cair Order", desc: "Melihat & mengedit kolom sensitif HPP, Biaya Packing, Komisi CS, & Dana Cair Aktual." },
    { key: "finance", label: "🏦 Finance Workspace & OPEX", desc: "Rekonsiliasi Settlement, Verifikasi Transfer WA, Buku Kas OPEX, & Manajemen RTS." },
    { key: "ads", label: "📢 Biaya Iklan (Multi-Platform)", desc: "Input, edit spreadsheet, dan sinkronisasi biaya iklan Meta, Google, Shopee, & TikTok." },
    { key: "meta", label: "📊 Live Meta Ads & Kontrol Kampanye", desc: "Pantau Live Meta Ads, grafik performa, dan ON/OFF kampanye/adset Meta." },
    { key: "settings", label: "⚙️ Master SKU, Fee, Template WA & Target", desc: "Kelola Master SKU & HPP, Tarif Fee, Template WA/Gambar, dan Target Bulanan." },
    { key: "backup", label: "📗 Live Backup Google Sheets", desc: "Menjalankan tombol Full Re-Sync & sinkronisasi backup ke Google Sheets." },
    { key: "audit", label: "📜 Audit Log Perubahan Data", desc: "Melihat riwayat lengkap perubahan data (siapa, kapan, sebelum & sesudah)." },
    { key: "users", label: "👥 Manajemen User, RBAC & Koneksi Server", desc: "Kelola akun user, hak akses spesifik per user, database PostgreSQL, & kredensial API." }
  ];
  const FALLBACK_ROLE_PERMS = {
    owner: ["pnl", "orders", "orders_financial", "finance", "ads", "meta", "settings", "users", "audit", "backup"],
    finance: ["pnl", "orders", "orders_financial", "finance", "ads", "settings", "audit", "backup"],
    advertiser: ["meta", "ads", "orders"],
    cs: ["orders"]
  };

  async function renderUsers(body) {
    const res = await api("/users");
    const rows = res.rows || [];
    const allPerms = Array.isArray(res.all_permissions) && res.all_permissions.length ? res.all_permissions : FALLBACK_ALL_PERMS;
    const rolePerms = res.role_permissions && Object.keys(res.role_permissions).length ? res.role_permissions : FALLBACK_ROLE_PERMS;
    const backendOutdated = !Array.isArray(res.all_permissions);

    body.innerHTML = `
      <div class="section-title" style="margin-top:0">
        <span>👥 Manajemen User &amp; Hak Akses Spesifik (RBAC)</span>
        <button class="btn btn-primary" id="btnAddUser">+ Tambah User</button>
      </div>
      ${backendOutdated ? `<div class="error-box" style="margin-bottom:12px">⚠️ <b>Server perlu di-restart:</b> Tekan <code>Ctrl + C</code> di PowerShell lalu jalankan ulang <code>$env:PORT=3010; npm.cmd run dev</code> agar penyimpanan Hak Akses Spesifik aktif di backend.</div>` : ""}
      <p class="hint" style="margin-bottom:14px">Setiap username mengikuti hak akses <b>Role Dasar</b> secara default, dan dapat diberikan <b>fitur tambahan (+)</b> atau <b>pembatasan fitur (−)</b> secara spesifik. Perubahan langsung berlaku seketika.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Aksi</th><th>Username</th><th>Nama</th><th>Role</th><th>Hak Akses Fitur</th><th>Kode Admin</th><th>Status</th></tr></thead>
        <tbody>${rows.map((u) => {
          const def = u.default_role_permissions || rolePerms[u.role] || [];
          const eff = u.effective_permissions || def;
          const isCustom = Array.isArray(u.custom_permissions);
          const added = eff.filter((p) => !def.includes(p));
          const restricted = def.filter((p) => !eff.includes(p));
          return `<tr>
            <td><button class="btn btn-secondary" style="padding:5px 10px;font-size:11.5px" data-edit-user="${u.id}">🔐 Atur Akses</button></td>
            <td><b>${esc(u.username)}</b></td>
            <td>${esc(u.display_name)}</td>
            <td><span class="badge b-ch">${esc(u.role)}</span></td>
            <td class="wrap">
              <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center">
                <span class="badge ${isCustom ? "b-est" : "b-settled"}">${isCustom ? `✨ Custom (${eff.length}/${allPerms.length})` : `Default (${eff.length} fitur)`}</span>
                ${added.map((k) => `<span class="badge b-settled" title="Tambahan khusus">+${esc(k)}</span>`).join("")}
                ${restricted.map((k) => `<span class="badge b-rts" title="Dibatasi dari role default">−${esc(k)}</span>`).join("")}
              </div>
            </td>
            <td>${esc(u.admin_code || "—")}</td>
            <td>${u.is_active ? `<span class="badge b-settled">AKTIF</span>` : `<span class="badge b-rts">NONAKTIF</span>`}</td>
          </tr>`;
        }).join("")}</tbody>
      </table></div>`;

    const buildPermChecklistHtml = (selectedSet, baseRole) => {
      const baseSet = new Set(rolePerms[baseRole] || []);
      return allPerms.map((p) => {
        const checked = selectedSet.has(p.key);
        const inBase = baseSet.has(p.key);
        let tag = `<span class="hint" style="font-size:10px">Bawaan</span>`;
        if (checked && !inBase) tag = `<span class="badge b-settled" style="font-size:10px">+ Tambahan</span>`;
        else if (!checked && inBase) tag = `<span class="badge b-rts" style="font-size:10px">− Dibatasi</span>`;
        else if (!checked && !inBase) tag = `<span class="hint" style="font-size:10px">—</span>`;
        return `<label class="conn-check" style="justify-content:space-between;align-items:flex-start;gap:10px;padding:9px 11px">
          <span style="display:flex;gap:8px;align-items:flex-start">
            <input type="checkbox" data-perm-key="${p.key}" ${checked ? "checked" : ""} style="margin-top:2px" />
            <span><b style="font-size:12.5px">${esc(p.label)}</b><br><span class="hint" style="font-size:11px">${esc(p.desc)}</span></span>
          </span>
          <span data-perm-tag="${p.key}" style="white-space:nowrap">${tag}</span>
        </label>`;
      }).join("");
    };

    const openUserRbacModal = (u) => {
      const selected = new Set(u.effective_permissions || rolePerms[u.role] || []);
      let currentRole = u.role;

      openModal(`🔐 Atur Hak Akses — ${u.username}`, `
        <div class="form-grid" id="userMetaForm">
          <div><label>Nama Tampilan</label><input name="display_name" value="${esc(u.display_name || "")}" /></div>
          <div><label>Role Dasar</label><select name="role" id="editUserRole">${["cs", "advertiser", "finance", "owner"].map((r) => `<option value="${r}" ${r === u.role ? "selected" : ""}>${r}</option>`).join("")}</select></div>
          <div><label>Kode Admin</label><input name="admin_code" value="${esc(u.admin_code || "")}" placeholder="Opsional" /></div>
          <div><label>Reset Password (Opsional)</label><input name="password" type="password" placeholder="Kosongkan jika tidak ubah" /></div>
          <div class="full">
            <label class="conn-check">
              <input type="checkbox" name="is_active" ${u.is_active ? "checked" : ""} />
              <span>Akun Aktif (nonaktifkan untuk memblokir akses login akun ini)</span>
            </label>
          </div>
        </div>
        <div class="section-title" style="margin-top:16px;margin-bottom:8px;font-size:13.5px">
          <span>🛡️ Hak Akses Fitur Spesifik</span>
          <div style="display:flex;gap:6px">
            <button type="button" class="link-chip" id="btnResetRolePerms">🔄 Default Role</button>
            <button type="button" class="link-chip" id="btnAllPerms">✅ Pilih Semua</button>
          </div>
        </div>
        <div id="permChecklist" style="display:flex;flex-direction:column;gap:7px;max-height:310px;overflow-y:auto;padding-right:4px">
          ${buildPermChecklistHtml(selected, currentRole)}
        </div>
      `, [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan Hak Akses", onClick: (btn) => withBtn(btn, async () => {
          const meta = readForm($("#userMetaForm"));
          const chosen = Array.from(selected).sort();
          const roleDef = [...(rolePerms[meta.role] || [])].sort();
          const isSameAsDefault = chosen.length === roleDef.length && chosen.every((v, i) => v === roleDef[i]);

          await api(`/users/${u.id}`, {
            method: "PUT",
            body: {
              display_name: meta.display_name,
              role: meta.role,
              admin_code: meta.admin_code,
              is_active: Boolean(meta.is_active),
              ...(meta.password ? { password: meta.password } : {}),
              custom_permissions: isSameAsDefault ? null : chosen
            }
          });
          toast(`Hak akses ${u.username} berhasil diperbarui.`);
          closeModal();
          await renderUsers(body);
        }) }
      ]);

      const modalBody = $("#modalBody");
      const redrawPerms = () => {
        $("#permChecklist", modalBody).innerHTML = buildPermChecklistHtml(selected, currentRole);
        $$("[data-perm-key]", modalBody).forEach((cb) => {
          cb.onchange = () => {
            if (cb.checked) selected.add(cb.dataset.permKey);
            else selected.delete(cb.dataset.permKey);
            redrawPerms();
          };
        });
      };
      redrawPerms();

      $("#editUserRole", modalBody).onchange = (e) => {
        currentRole = e.target.value;
        selected.clear();
        (rolePerms[currentRole] || []).forEach((p) => selected.add(p));
        redrawPerms();
      };
      $("#btnResetRolePerms", modalBody).onclick = () => {
        selected.clear();
        (rolePerms[currentRole] || []).forEach((p) => selected.add(p));
        redrawPerms();
      };
      $("#btnAllPerms", modalBody).onclick = () => {
        allPerms.forEach((p) => selected.add(p.key));
        redrawPerms();
      };
    };

    const userMap = Object.fromEntries(rows.map((u) => [u.id, u]));
    $$("[data-edit-user]", body).forEach((b) => {
      b.onclick = () => openUserRbacModal(userMap[b.dataset.editUser]);
    });

    $("#btnAddUser", body).onclick = () => openModal("Tambah User Baru", formFields([
      { name: "username", label: "Username" },
      { name: "display_name", label: "Nama Tampilan" },
      { name: "role", label: "Role Dasar", type: "select", options: ["cs", "advertiser", "finance", "owner"] },
      { name: "admin_code", label: "Kode Admin (opsional)" },
      { name: "password", label: "Password", type: "password", full: true }
    ]), [
      { label: "Batal", cls: "btn-secondary", onClick: closeModal },
      { label: "💾 Buat User", onClick: (btn) => withBtn(btn, async () => { await api("/users", { method: "POST", body: readForm($("#modalBody")) }); toast("User berhasil dibuat. Klik 'Atur Akses' untuk kustomisasi fitur spesifik."); closeModal(); await renderUsers(body); }) }
    ]);
  }

  async function renderAuditLog(body) {
    const data = await api("/audit-logs");
    const rows = data.rows || [];
    const stats = data.stats || { count: rows.length, maxRows: 1000, retentionDays: 30, approxKb: 0 };
    const cfg = data.config || { max_rows: 1000, retention_days: 30, store_payload_diff: false, mirror_to_sheets: false, sheets_max_rows: 200 };

    body.innerHTML = `
      <div class="section-title" style="margin-top:0;flex-wrap:wrap;gap:8px">
        <span>📜 Audit Log Perubahan Data</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <span class="badge ${cfg.mirror_to_sheets ? "b-settled" : "b-est"}">${cfg.mirror_to_sheets ? `📗 Sync Sheets Aktif (Maks ${cfg.sheets_max_rows} baris)` : "🚫 Sync Sheets Dinonaktifkan (Hemat Kuota)"}</span>
          <button class="btn btn-secondary" id="btnAuditCfg" style="font-size:12px">⚙️ Pengaman Disk &amp; Sheets</button>
        </div>
      </div>

      <div class="filter-row" style="justify-content:space-between;margin-bottom:12px;background:var(--bg);padding:10px 12px;border-radius:10px;border:1px solid var(--border)">
        <div class="hint" style="font-size:12px">
          🛡️ <b>Pengaman Disk Audit:</b> <b>${stats.count} / ${stats.maxRows} baris</b> (~${stats.approxKb} KB) · Retensi <b>${stats.retentionDays} hari</b> · Detail JSON: <b>${cfg.store_payload_diff ? "ON" : "OFF (Hemat Disk)"}</b>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button class="btn btn-secondary" id="btnCleanAudit" style="font-size:12px">🧹 Bersihkan Log Lama</button>
          <button class="btn btn-secondary" id="btnClearAudit" style="font-size:12px;color:var(--coral)">🗑️ Kosongkan Log</button>
        </div>
      </div>

      <div class="table-wrap"><table>
        <thead><tr><th>Waktu</th><th>User</th><th>Aksi</th><th>Tabel</th><th>Ringkasan Perubahan</th><th>Sheets</th></tr></thead>
        <tbody>${rows.map((a) => `<tr>
          <td style="white-space:nowrap">${new Date(a.created_at).toLocaleString("id-ID")}</td>
          <td><b>${esc(a.actor_username)}</b> <span class="hint">(${esc(a.actor_role)})</span></td>
          <td><span class="badge ${a.action_type === "DELETE" ? "b-rts" : "b-settled"}">${esc(a.action_type)}</span></td>
          <td>${esc(a.entity_table)}</td>
          <td class="wrap">${esc(a.change_summary)}</td>
          <td>${a.sheets_synced ? "✅" : cfg.mirror_to_sheets ? "⏳" : "—"}</td>
        </tr>`).join("") || `<tr><td colspan="6" style="text-align:center;padding:24px" class="hint">Belum ada riwayat perubahan.</td></tr>`}</tbody>
      </table></div>`;

    $("#btnAuditCfg", body).onclick = () => {
      openModal("⚙️ Pengaman Disk Audit Log & Kuota Google Sheets", `
        <div class="form-grid" id="auditCfgForm">
          <div><label>Batas Maksimal Baris (FIFO)</label><input name="max_rows" type="number" min="50" max="20000" value="${cfg.max_rows}" /><div class="hint" style="font-size:10.5px">Log paling lama otomatis terhapus saat melewati batas.</div></div>
          <div><label>Retensi Umur Log (Hari)</label><input name="retention_days" type="number" min="1" max="365" value="${cfg.retention_days}" /><div class="hint" style="font-size:10.5px">Hapus otomatis log yang lebih tua dari X hari.</div></div>
          <div class="full"><label class="conn-check"><input type="checkbox" name="store_payload_diff" ${cfg.store_payload_diff ? "checked" : ""} /><span>Simpan detail JSON <code>before_data / after_data</code> (Matikan untuk hemat disk PostgreSQL secara drastis)</span></label></div>
          <div class="full" style="border-top:1px solid var(--border);padding-top:10px;margin-top:2px"><b>📗 Pembatasan Kuota Google Sheets (Tab <code>audit_logs</code>)</b></div>
          <div class="full"><label class="conn-check"><input type="checkbox" name="mirror_to_sheets" ${cfg.mirror_to_sheets ? "checked" : ""} /><span>Aktifkan Sync Audit Log ke Tab <code>audit_logs</code> Google Sheets (Matikan untuk menghemat kuota API &amp; sel Google Sheet)</span></label></div>
          <div class="full"><label>Batas Baris <code>audit_logs</code> saat Full Re-Sync</label><input name="sheets_max_rows" type="number" min="20" max="2000" value="${cfg.sheets_max_rows}" /></div>
        </div>`, [
        { label: "Batal", cls: "btn-secondary", onClick: closeModal },
        { label: "💾 Simpan Pengaturan", onClick: (btn) => withBtn(btn, async () => {
          await api("/audit-logs/config", { method: "PUT", body: readForm($("#auditCfgForm")) });
          toast("Pengaturan Pengaman Disk & Kuota Sheets Audit Log tersimpan.");
          closeModal();
          await renderAuditLog(body);
        }) }
      ]);
    };

    $("#btnCleanAudit", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      const r = await api("/audit-logs/cleanup", { method: "POST", body: {} });
      toast(`Pembersihan selesai: ${r.deletedByAge || 0} log lama + ${r.trimmedByQuota || 0} log melebihi kuota dihapus.`);
      await renderAuditLog(body);
    });

    $("#btnClearAudit", body).onclick = () => confirmDialog("Kosongkan seluruh riwayat Audit Log di database? (Data pesanan, iklan, & keuangan utama TIDAK ikut terhapus)", async () => {
      await api("/audit-logs/cleanup", { method: "POST", body: { clearAll: true } });
      toast("Audit Log berhasil dikosongkan.");
      await renderAuditLog(body);
    });
  }
})();
