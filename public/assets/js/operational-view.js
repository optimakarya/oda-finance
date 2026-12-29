/* Operasional Order: Riwayat Pesanan (CRUD), Closing WA (AI + SKU + Ongkir/COD), Marketplace Batch/Paste, Kirim WA Manual, Return */
(function () {
  const { api, h, state, rangeQS, withBtn, toast, openModal, closeModal, confirmDialog, formFields, readForm, can } = ODA;
  const { $, $$, esc, rp, fmtDate, today, finBadge, delivBadge, CHANNEL_LABEL, channelBadge } = h;
  let activeTab = "global";
  let pendingChannelFilter = null;
  let waItems = [{ sku_code: "PEDAS_500G", qty: 1, bonus_type: "REGULAR" }];
  let reloadContextListFn = null;

  ODA.views.orders = async function (root) {
    const jumpCh = localStorage.getItem("oda_orders_jump_channel");
    if (jumpCh) {
      localStorage.removeItem("oda_orders_jump_channel");
      activeTab = "global";
      pendingChannelFilter = jumpCh;
    }
    const contextTitles = {
      global: "📋 Riwayat Pesanan Masuk (Live) — Global (Semua Channel)",
      wa: "📋 Riwayat Pesanan Masuk (Live) — Closing WhatsApp",
      mp: "📋 Riwayat Pesanan Masuk (Live) — Penjualan Marketplace",
      wamanual: "📋 Riwayat Kirim WA Manual (Live)",
      rts: "📋 Riwayat Paket Return / RTS (Live)",
      production: ""
    };

    root.innerHTML = `
      <div class="op-pill-tabs" id="opTabs">
        <button class="tab ${activeTab === "global" ? "active" : ""}" data-t="global">📋 Riwayat Global</button>
        <button class="tab ${activeTab === "wa" ? "active" : ""}" data-t="wa">🤝 Closing WhatsApp</button>
        <button class="tab ${activeTab === "mp" ? "active" : ""}" data-t="mp">🛒 Penjualan Marketplace</button>
        <button class="tab ${activeTab === "wamanual" ? "active" : ""}" data-t="wamanual">💬 Kirim WA Manual</button>
        <button class="tab ${activeTab === "rts" ? "active" : ""}" data-t="rts">📦 Input Paket Return</button>
        <button class="tab ${activeTab === "production" ? "active" : ""}" data-t="production">🏭 Rekap Produksi &amp; Packing</button>
      </div>
      <div id="opBody" class="op-stage"></div>
      <div class="section op-stage ${activeTab === "production" ? "hidden" : ""}" id="opOrdersAlways">
        <div class="section-title"><span>${contextTitles[activeTab] || "📋 Riwayat Pesanan Masuk (Live)"}</span></div>
        <div id="opOrdersMount"></div>
      </div>`;

    $$("#opTabs .tab", root).forEach((b) => {
      b.onclick = () => { activeTab = b.dataset.t; ODA.views.orders(root); };
    });

    const body = $("#opBody", root);
    const mount = $("#opOrdersMount", root);

    if (activeTab === "global") {
      body.innerHTML = "";
      await renderOrdersList(mount, "global");
    } else if (activeTab === "wa") {
      renderWaForm(body);
      await renderOrdersList(mount, "wa");
    } else if (activeTab === "mp") {
      renderMpForm(body);
      await renderOrdersList(mount, "mp");
    } else if (activeTab === "wamanual") {
      renderWaManual(body);
      await renderWaManualHistory(mount);
    } else if (activeTab === "rts") {
      renderRtsInput(body);
      await renderRtsHistory(mount);
    } else if (activeTab === "production") {
      await renderProductionSummary(body);
    }
  };

  // ---------- 1. RIWAYAT PESANAN (GLOBAL / WA / MARKETPLACE) ----------
  async function renderOrdersList(body, scope = "global") {
    const channelOpts = scope === "wa"
      ? `<option value="WHATSAPP">WhatsApp (Semua)</option><option value="WA_COD">WA COD</option><option value="WA_TF">WA Transfer</option>`
      : scope === "mp"
        ? `<option value="MARKETPLACE">Marketplace (Semua)</option><option value="SHOPEE">Shopee</option><option value="TIKTOK">TikTok Shop</option><option value="OTHER">Lainnya</option>`
        : `<option value="ALL">Semua Channel (Global)</option><option value="WHATSAPP">WhatsApp (Semua)</option><option value="WA_COD">WA COD</option><option value="WA_TF">WA Transfer</option><option value="MARKETPLACE">Marketplace (Semua)</option><option value="SHOPEE">Shopee</option><option value="TIKTOK">TikTok Shop</option><option value="OTHER">Lainnya</option>`;

    body.innerHTML = `
      <div class="filter-row">
        <input id="fSearch" placeholder="Cari ID, nama, WA, resi..." style="min-width:220px" />
        <select id="fSearchRange" title="Rentang waktu otomatis saat kolom pencarian diisi">
          <option value="MAX">🌐 Cari: Hari Maksimal (Semua Data)</option>
          <option value="90D">📅 Cari: 90 Hari Terakhir</option>
          <option value="30D">📅 Cari: 30 Hari Terakhir</option>
          <option value="GLOBAL">📅 Cari: Sesuai Filter Tanggal Atas</option>
        </select>
        <select id="fChan">${channelOpts}</select>
        <select id="fStat">
          <option value="ALL">Semua Status Finance</option>
          <option value="SETTLED">CAIR (Settled)</option>
          <option value="ESTIMATED">ESTIMASI</option>
          <option value="UNVERIFIED_TF">CEK TRANSFER</option>
          <option value="VOID">VOID / RTS</option>
        </select>
        <button class="btn btn-secondary" id="fGo">🔍 Filter</button>
      </div>
      <div class="orders-sheet-frame" id="ordersTableWrap"></div>`;

    if (pendingChannelFilter && $("#fChan", body)) {
      $("#fChan", body).value = pendingChannelFilter;
      pendingChannelFilter = null;
    }

    const load = async () => {
      const searchVal = $("#fSearch", body).value.trim();
      const searchRange = $("#fSearchRange", body).value;
      let dateQS = rangeQS();
      let isCrossDateSearch = false;
      if (searchVal) {
        if (searchRange === "MAX") {
          dateQS = `since=2020-01-01&until=${today()}`;
          isCrossDateSearch = true;
        } else if (searchRange === "90D") {
          const d = new Date();
          d.setDate(d.getDate() - 89);
          dateQS = `since=${h.ymd(d)}&until=${today()}`;
          isCrossDateSearch = true;
        } else if (searchRange === "30D") {
          const d = new Date();
          d.setDate(d.getDate() - 29);
          dateQS = `since=${h.ymd(d)}&until=${today()}`;
          isCrossDateSearch = true;
        }
      }
      const qs = `${dateQS}&channel=${$("#fChan", body).value}&finance_status=${$("#fStat", body).value}&search=${encodeURIComponent(searchVal)}`;
      const { orders } = await api(`/orders?${qs}`);
      const showFin = can("orders_financial");

      $("#ordersTableWrap", body).innerHTML = `
        <div class="orders-frame-bar">
          <span class="hint" style="font-size:11.5px">
            ⚡ <b>Mode Spreadsheet Aktif:</b> Klik sel · Double-click edit · <b>Tab / Enter / Panah</b> · <b>Ctrl+C / Ctrl+V</b>
            ${isCrossDateSearch ? `<span class="badge b-settled" style="margin-left:6px">🌐 Pencarian Lintas Tanggal (${orders.length} hasil)</span>` : ""}
          </span>
          <div style="display:flex;gap:6px;align-items:center">
            <button type="button" class="link-chip" id="btnScrollLeft">◀ Geser Kiri</button>
            <button type="button" class="link-chip" id="btnScrollRight">Geser Kanan ▶</button>
          </div>
        </div>
        <div class="orders-top-scroll" id="ordersTopScroll"><div id="ordersTopScrollSpacer"></div></div>
        <div class="orders-sheet-scroll" id="ordersSheetScroll">
        <table id="ordersSheetTable">
        <thead><tr>
          <th>Aksi</th><th>Tanggal</th><th>Channel</th><th>Pelanggan</th><th>WhatsApp</th><th>Alamat</th><th>Item / SKU</th>
          <th class="r">Omzet Kotor</th><th class="r">Ongkir</th><th class="r">Fee/Potongan</th>
          <th class="r">Est. Cair</th><th class="r">Cair Aktual</th>
          ${showFin ? `<th class="r">HPP+Pack</th>` : ""}
          <th>Kirim</th><th>Finance</th><th>ID Pesanan</th>
        </tr></thead>
        <tbody>${orders.map((o, rIdx) => {
          const hppTotal = Number(o.total_hpp_product || 0) + Number(o.total_hpp_bonus || 0) + Number(o.total_packing_cost || 0);
          const sc = (field, type, raw, displayHtml, cls = "") =>
            `<td class="sheet-cell ${cls}" tabindex="0" data-row="${rIdx}" data-id="${o.id}" data-field="${field}" data-type="${type}" data-raw="${esc(raw ?? "")}">${displayHtml}</td>`;
          return `<tr>
            <td><div class="row-actions">
              <button class="icon-btn" data-edit="${o.id}" title="Edit lengkap">✏️</button>
              ${(o.mengantar_order_id || o.resi_number) ? `<button class="icon-btn" data-track-order="${esc(o.mengantar_order_id || "")}" data-track-resi="${esc(o.resi_number || "")}" title="🚚 Tracking Live Mengantar">🚚</button>` : ""}
              ${o.delivery_status !== "RTS" ? `<button class="icon-btn" data-rts="${o.id}" title="Tandai RTS">📦</button>` : ""}
              <button class="icon-btn" data-del="${o.id}" title="Hapus" style="color:var(--coral)">🗑️</button>
            </div></td>
            ${sc("order_date", "date", fmtDate(o.order_date), fmtDate(o.order_date))}
            <td>${channelBadge(o.channel_code)}</td>
            ${sc("customer_name", "text", o.customer_name, `<b>${esc(o.customer_name)}</b>`, "wrap")}
            ${sc("customer_wa", "text", o.customer_wa || "", esc(o.customer_wa || "—"))}
            ${sc("customer_address", "text", o.customer_address || "", esc(o.customer_address || "—"), "wrap")}
            <td class="wrap">${esc(o.items_summary || "—")}</td>
            ${sc("gross_amount", "number", o.gross_amount, rp(o.gross_amount), "r")}
            ${sc("shipping_cost", "number", o.shipping_cost, rp(o.shipping_cost), "r")}
            ${sc("platform_or_cod_fee", "number", o.platform_or_cod_fee, rp(o.platform_or_cod_fee), "r")}
            <td class="r">${rp(o.estimated_net_payout)}</td>
            ${showFin
              ? sc("actual_net_payout", "number", o.actual_net_payout ?? "", o.actual_net_payout !== null ? `<b class="pos">${rp(o.actual_net_payout)}</b>` : "—", "r")
              : `<td class="r">${o.actual_net_payout !== null ? `<b class="pos">${rp(o.actual_net_payout)}</b>` : "—"}</td>`}
            ${showFin ? `<td class="r">${rp(hppTotal)}</td>` : ""}
            ${sc("delivery_status", "select", o.delivery_status, delivBadge(o.delivery_status))}
            ${showFin
              ? sc("finance_status", "select", o.finance_status, finBadge(o.finance_status))
              : `<td>${finBadge(o.finance_status)}</td>`}
            ${sc("external_order_id", "text", o.external_order_id, `<b>${esc(o.external_order_id)}</b>`)}
          </tr>`;
        }).join("") || `<tr><td colspan="${showFin ? 16 : 15}" style="text-align:center;padding:24px" class="hint">Belum ada pesanan pada rentang tanggal ini.</td></tr>`}</tbody>
      </table></div>`;

      const topSc = $("#ordersTopScroll", body);
      const sheetSc = $("#ordersSheetScroll", body);
      const spacer = $("#ordersTopScrollSpacer", body);
      const tbl = $("#ordersSheetTable", body);
      if (topSc && sheetSc && spacer && tbl) {
        const syncWidth = () => { spacer.style.width = `${tbl.scrollWidth}px`; };
        syncWidth();
        let lock = false;
        topSc.onscroll = () => { if (lock) return; lock = true; sheetSc.scrollLeft = topSc.scrollLeft; lock = false; };
        sheetSc.onscroll = () => { if (lock) return; lock = true; topSc.scrollLeft = sheetSc.scrollLeft; lock = false; };
        $("#btnScrollLeft", body).onclick = () => { sheetSc.scrollBy({ left: -320, behavior: "smooth" }); };
        $("#btnScrollRight", body).onclick = () => { sheetSc.scrollBy({ left: 320, behavior: "smooth" }); };
      }

      const map = Object.fromEntries(orders.map((o) => [o.id, o]));
      $$("[data-edit]", body).forEach((b) => b.onclick = () => openEditOrderModal(map[b.dataset.edit], load));
      $$("[data-track-order]", body).forEach((b) => {
        b.onclick = () => withBtn(b, async () => {
          const oid = b.dataset.trackOrder;
          const resi = b.dataset.trackResi;
          const qsTrack = oid ? `order_id=${encodeURIComponent(oid)}` : `tracking_id=${encodeURIComponent(resi)}`;
          const { order: m } = await api(`/finance/mengantar/track?${qsTrack}`);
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
      $$("[data-rts]", body).forEach((b) => b.onclick = () => openMarkRtsModal(map[b.dataset.rts], load));
      $$("[data-del]", body).forEach((b) => b.onclick = () => {
        const o = map[b.dataset.del];
        confirmDialog(`Hapus pesanan ${o.external_order_id} (${o.customer_name})?`, async () => {
          await api(`/orders/${o.id}`, { method: "DELETE" });
          toast("Pesanan dihapus & disinkronkan ke Google Sheets.");
          await load();
        });
      });
      bindOrdersSpreadsheet($("#ordersSheetTable", body), load);
    };

    reloadContextListFn = load;
    $("#fGo", body).onclick = load;
    $("#fChan", body).onchange = load;
    $("#fStat", body).onchange = load;
    $("#fSearchRange", body).onchange = () => { if ($("#fSearch", body).value.trim()) load(); };
    $("#fSearch", body).onkeydown = (e) => { if (e.key === "Enter") load(); };
    await load();
  }

  // ---------- SPREADSHEET ENGINE (Inline Edit, Arrow/Tab Nav, Copy/Paste Multi-Cell) ----------
  function bindOrdersSpreadsheet(table, reloadFn) {
    if (!table) return;
    const SELECT_OPTS = {
      delivery_status: ["PROCESSING", "DELIVERED", "RTS", "CANCELLED"],
      finance_status: ["ESTIMATED", "UNVERIFIED_TF", "SETTLED", "VOID"]
    };

    const getCellCoords = (td) => {
      const tr = td.closest("tr");
      const rowCells = $$("td.sheet-cell", tr);
      return { r: Number(td.dataset.row), c: rowCells.indexOf(td) };
    };
    const focusCellAt = (r, c) => {
      const tr = table.querySelector(`tbody tr:nth-child(${r + 1})`);
      if (!tr) return;
      const cells = $$("td.sheet-cell", tr);
      const target = cells[Math.max(0, Math.min(c, cells.length - 1))];
      if (target) target.focus();
    };
    const cleanPastedValue = (type, raw) => {
      const s = String(raw ?? "").trim();
      if (type === "number") {
        if (!s || s === "-" || s === "—") return "";
        const cleaned = s.replace(/,\d{1,2}$/, "").replace(/[^0-9-]/g, "");
        return cleaned === "" ? "" : Number(cleaned);
      }
      return s;
    };

    const commitCell = async (td, newVal) => {
      const oldRaw = td.dataset.raw ?? "";
      if (String(newVal ?? "") === String(oldRaw)) return false;
      const payload = { [td.dataset.field]: newVal };
      await api(`/orders/${td.dataset.id}`, { method: "PUT", body: payload });
      td.classList.add("saved");
      return true;
    };

    const startEdit = (td, initialChar = null) => {
      if (td.classList.contains("editing")) return;
      const type = td.dataset.type;
      const field = td.dataset.field;
      const oldRaw = td.dataset.raw ?? "";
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
        input.value = initialChar !== null ? initialChar : oldRaw;
      }

      td.innerHTML = "";
      td.appendChild(input);
      input.focus();
      if (initialChar === null && input.select) input.select();

      let done = false;
      const finish = async (save, moveDir = null) => {
        if (done) return;
        done = true;
        const val = type === "number" ? (input.value === "" ? "" : Number(input.value)) : input.value;
        td.classList.remove("editing");
        const coords = getCellCoords(td);
        if (!save) {
          td.innerHTML = origHtml;
          td.focus();
          return;
        }
        try {
          const changed = await commitCell(td, val);
          if (changed) {
            toast(`Kolom ${field} diperbarui (PostgreSQL + Sheets).`);
            await reloadFn();
            if (moveDir === "down") focusCellAt(coords.r + 1, coords.c);
            else if (moveDir === "right") focusCellAt(coords.r, coords.c + 1);
            else if (moveDir === "left") focusCellAt(coords.r, coords.c - 1);
            else focusCellAt(coords.r, coords.c);
          } else {
            td.innerHTML = origHtml;
            if (moveDir === "down") focusCellAt(coords.r + 1, coords.c);
            else if (moveDir === "right") focusCellAt(coords.r, coords.c + 1);
            else if (moveDir === "left") focusCellAt(coords.r, coords.c - 1);
          }
        } catch (err) {
          td.innerHTML = origHtml;
          toast(err.message, "err");
        }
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
        const { r, c } = getCellCoords(td);
        if (e.key === "ArrowDown") { e.preventDefault(); focusCellAt(r + 1, c); }
        else if (e.key === "ArrowUp") { e.preventDefault(); focusCellAt(r - 1, c); }
        else if (e.key === "ArrowRight") { e.preventDefault(); focusCellAt(r, c + 1); }
        else if (e.key === "ArrowLeft") { e.preventDefault(); focusCellAt(r, c - 1); }
        else if (e.key === "Enter" || e.key === "F2") { e.preventDefault(); startEdit(td); }
        else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
          e.preventDefault();
          navigator.clipboard?.writeText(td.dataset.raw ?? "").then(() => toast("Sel disalin ke clipboard.", "info")).catch(() => {});
        } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
          e.preventDefault();
          startEdit(td, e.key);
        }
      };

      td.onpaste = async (e) => {
        if (td.classList.contains("editing")) return;
        e.preventDefault();
        const text = (e.clipboardData || window.clipboardData)?.getData("text") || "";
        if (!text.trim()) return;
        const matrix = text.replace(/\r/g, "").split("\n").filter((l) => l.length > 0).map((l) => l.split("\t"));
        const { r: startR, c: startC } = getCellCoords(td);
        const updatesById = new Map();

        matrix.forEach((rowVals, dr) => {
          const tr = table.querySelector(`tbody tr:nth-child(${startR + dr + 1})`);
          if (!tr) return;
          const cells = $$("td.sheet-cell", tr);
          rowVals.forEach((val, dc) => {
            const target = cells[startC + dc];
            if (!target) return;
            const id = target.dataset.id;
            if (!updatesById.has(id)) updatesById.set(id, {});
            updatesById.get(id)[target.dataset.field] = cleanPastedValue(target.dataset.type, val);
          });
        });

        try {
          for (const [id, payload] of updatesById.entries()) {
            await api(`/orders/${id}`, { method: "PUT", body: payload });
          }
          toast(`${updatesById.size} baris pesanan diperbarui via Paste (PostgreSQL + Sheets).`);
          await reloadFn();
          focusCellAt(startR, startC);
        } catch (err) {
          toast(err.message, "err");
        }
      };
    });
  }

  async function renderWaManualHistory(mount) {
    const load = async () => {
      const { rows } = await api("/wa/history");
      mount.innerHTML = `<div class="table-wrap"><table>
        <thead><tr><th>Waktu</th><th>No. WhatsApp</th><th>Isi Pesan</th><th>Pengirim</th><th>Mode</th></tr></thead>
        <tbody>${rows.map((r) => {
          const d = typeof r.after_data === "string" ? JSON.parse(r.after_data || "{}") : (r.after_data || {});
          return `<tr>
            <td>${new Date(r.created_at).toLocaleString("id-ID")}</td>
            <td><b>${esc(r.whatsapp || d.whatsapp || "—")}</b></td>
            <td class="wrap">${esc(d.message || r.change_summary || "—")}</td>
            <td>${esc(r.actor_username || "—")}</td>
            <td><span class="badge b-settled">${esc(d.mode || "sent")}</span></td>
          </tr>`;
        }).join("") || `<tr><td colspan="5" style="text-align:center;padding:24px" class="hint">Belum ada riwayat Kirim WA Manual.</td></tr>`}</tbody>
      </table></div>`;
    };
    reloadContextListFn = load;
    await load();
  }

  async function renderRtsHistory(mount) {
    const load = async () => {
      const { rows } = await api(`/returns?${rangeQS()}`);
      mount.innerHTML = `<div class="table-wrap"><table>
        <thead><tr><th>Aksi</th><th>Tanggal</th><th>Channel</th><th>ID Pesanan / Sumber</th><th>Pelanggan / Kurir</th><th class="r">Ongkir Pergi</th><th class="r">Ongkir Retur</th><th class="r">Packing</th><th class="r">HPP Rusak</th><th class="r">Total Loss Riil</th></tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td><div class="row-actions">
            <button class="icon-btn" data-erts="${r.id}" title="Edit RTS">✏️</button>
            ${can("finance") ? `<button class="icon-btn" data-drts="${r.id}" style="color:var(--coral)" title="Hapus">🗑️</button>` : ""}
          </div></td>
          <td>${fmtDate(r.return_date)}</td>
          <td>${channelBadge(r.channel_code)}</td>
          <td>
            <b>${esc(r.external_order_id || "—")}</b>
            <div>${r.order_id ? `<span class="badge b-settled" style="font-size:10px">🔗 Order DB</span>` : `<span class="badge b-est" style="font-size:10px">📝 Standalone</span>`}</div>
          </td>
          <td class="wrap"><b>${esc(r.customer_name || r.external_order_id || "—")}</b><div class="hint">${esc(r.aggregator || "—")} · ${esc(r.courier || "—")} · ${r.is_restocked ? "Restock" : "<span class='neg'>Rusak</span>"}</div></td>
          <td class="r">${rp(r.outbound_shipping_loss)}</td><td class="r">${rp(r.return_shipping_loss)}</td>
          <td class="r">${rp(r.damaged_packing_loss)}</td><td class="r">${rp(r.damaged_product_hpp_loss)}</td>
          <td class="r neg"><b>${rp(r.total_real_loss)}</b></td>
        </tr>`).join("") || `<tr><td colspan="10" style="text-align:center;padding:24px" class="hint">Belum ada riwayat Paket Return pada periode ini.</td></tr>`}</tbody>
      </table></div>`;
      const rMap = Object.fromEntries(rows.map((r) => [r.id, r]));
      $$("[data-erts]", mount).forEach((b) => b.onclick = () => {
        const r = rMap[b.dataset.erts];
        openModal(`Edit Paket Return — ${r.external_order_id || r.customer_name || ""}`, formFields([
          { name: "return_date", label: "Tanggal Return", type: "date" },
          { name: "channel_code", label: "Channel", type: "select", options: [["SHOPEE", "🛒 Shopee"], ["TIKTOK", "🎵 TikTok Shop"], ["WA_COD", "💬 WA COD"], ["WA_TF", "🏦 WA Transfer"], ["OTHER", "🏪 Lainnya"]] },
          { name: "external_order_id", label: "ID Pesanan / Resi" },
          { name: "customer_name", label: "Nama Pelanggan" },
          { name: "outbound_shipping_loss", label: "Ongkir Pergi Hangus (Rp)", type: "number" },
          { name: "return_shipping_loss", label: "Ongkir Retur (Rp)", type: "number" },
          { name: "damaged_packing_loss", label: "Packing Rusak (Rp)", type: "number" },
          { name: "damaged_product_hpp_loss", label: "HPP Produk Rusak (Rp)", type: "number" },
          { name: "is_restocked", label: "Status Barang", type: "checkbox", checkLabel: "Produk layak jual ulang (Restock — HPP rusak = 0)" },
          { name: "notes", label: "Keterangan Evaluasi", type: "textarea", full: true }
        ], r), [
          { label: "Batal", cls: "btn-secondary", onClick: closeModal },
          { label: "💾 Simpan", onClick: (btn) => withBtn(btn, async () => { await api(`/returns/${r.id}`, { method: "PUT", body: readForm($("#modalBody")) }); toast("Data Paket Return diperbarui."); closeModal(); await load(); }) }
        ]);
      });
      $$("[data-drts]", mount).forEach((b) => b.onclick = () => confirmDialog("Hapus data Paket Return ini?", async () => {
        await api(`/returns/${b.dataset.drts}`, { method: "DELETE" }); toast("RTS dihapus."); await load();
      }));
    };
    reloadContextListFn = load;
    await load();
  }

  function openEditOrderModal(o, onDone) {
    const showFin = can("orders_financial");
    const fields = [
      { name: "order_date", label: "Tanggal Order", type: "date" },
      { name: "external_order_id", label: "ID Pesanan" },
      { name: "customer_name", label: "Nama Pelanggan" },
      { name: "customer_wa", label: "No. WhatsApp" },
      { name: "customer_address", label: "Alamat Lengkap", type: "textarea", full: true },
      { name: "aggregator", label: "Aggregator / Platform" },
      { name: "courier", label: "Kurir" },
      { name: "resi_number", label: "No. Resi" },
      { name: "gross_amount", label: "Omzet Kotor / Nominal Bayar (Rp)", type: "number" },
      { name: "shipping_cost", label: "Ongkir Ekspedisi (Rp)", type: "number" },
      { name: "platform_or_cod_fee", label: "Fee COD / Potongan Aplikasi (Rp)", type: "number" },
      { name: "delivery_status", label: "Status Pengiriman", type: "select", options: ["PROCESSING", "DELIVERED", "RTS", "CANCELLED"] }
    ];
    if (showFin) {
      fields.push(
        { name: "finance_status", label: "Status Finance", type: "select", options: ["ESTIMATED", "UNVERIFIED_TF", "SETTLED", "VOID"] },
        { name: "actual_net_payout", label: "Dana Cair Aktual (Rp)", type: "number" },
        { name: "settled_date", label: "Tanggal Cair", type: "date" },
        { name: "settlement_ref", label: "Referensi Pencairan" }
      );
    }
    fields.push({ name: "notes", label: "Catatan", type: "textarea", full: true });

    openModal(`Edit Pesanan ${o.external_order_id}`, formFields(fields, o), [
      { label: "Batal", cls: "btn-secondary", onClick: closeModal },
      { label: "💾 Simpan Perubahan", onClick: (b) => withBtn(b, async () => {
        const data = readForm($("#modalBody"));
        await api(`/orders/${o.id}`, { method: "PUT", body: data });
        toast("Pesanan diperbarui (PostgreSQL + Google Sheets).");
        closeModal();
        await onDone();
      }) }
    ]);
  }

  function openMarkRtsModal(o, onDone) {
    openModal(`Tandai Paket Return (RTS) — ${o.external_order_id}`, formFields([
      { name: "return_date", label: "Tanggal Return", type: "date", value: today() },
      { name: "outbound_shipping_loss", label: "Ongkir Pergi Hangus (Rp)", type: "number", value: o.shipping_cost || 0 },
      { name: "return_shipping_loss", label: "Ongkir Retur (Rp)", type: "number", value: Math.round(Number(o.shipping_cost || 0) * 0.5) },
      { name: "damaged_packing_loss", label: "Kerugian Packing Rusak (Rp)", type: "number", value: 1500 },
      { name: "is_restocked", label: "Status Barang", type: "checkbox", value: true, checkLabel: "Produk masih layak jual ulang (Restock — HPP produk tidak hangus)" },
      { name: "notes", label: "Keterangan Evaluasi RTS", type: "textarea", full: true }
    ]), [
      { label: "Batal", cls: "btn-secondary", onClick: closeModal },
      { label: "📦 Konfirmasi RTS", cls: "btn-danger", onClick: (b) => withBtn(b, async () => {
        await api(`/orders/${o.id}/mark-rts`, { method: "POST", body: readForm($("#modalBody")) });
        toast("Pesanan ditandai RTS & kerugian riil dicatat.");
        closeModal();
        await onDone();
      }) }
    ]);
  }

  // ---------- 2. FORM CLOSING WHATSAPP (AI + SKU + ONGKIR/COD) ----------
  function renderWaForm(body) {
    const skus = state.bootstrap.skus || [];
    body.innerHTML = `
      <div class="op-wa-layout">
        <form id="formWaNew" class="card panel">
          <div class="section-title" style="margin-top:0">🤝 Form Closing WhatsApp <span class="badge b-settled">Pisah Ongkir &amp; Fee COD</span></div>

          <div class="form-step">
            <div class="step-head"><span class="step-title"><span class="step-num">1</span> Data Pembeli &amp; Alamat</span></div>
            <div class="form-grid">
              <div><label>Tanggal Order</label><input type="date" name="order_date" value="${today()}" required /></div>
              <div><label>Nama Pembeli</label><input name="customer_name" placeholder="Nama lengkap..." required /></div>
              <div><label>Nomor WhatsApp</label><input name="customer_wa" placeholder="08... / 628..." required /></div>
              <div class="full"><label>Alamat Lengkap</label><textarea name="customer_address" rows="2" placeholder="Jalan, RT/RW, Kel/Kec, Kota & patokan..."></textarea></div>
            </div>
          </div>

          <div class="form-step">
            <div class="step-head"><span class="step-title"><span class="step-num">2</span> Metode Pembayaran &amp; Nominal</span></div>
            <div class="form-grid">
              <div>
                <label>Metode Pembayaran</label>
                <div class="pay-pills">
                  <label class="pay-pill" data-paymode="cod"><input type="radio" name="payment_method" value="COD" checked /> 💵 COD</label>
                  <label class="pay-pill" data-paymode="transfer"><input type="radio" name="payment_method" value="BANK_TRANSFER" /> 🏦 Transfer</label>
                </div>
              </div>
              <div><label>Nominal Total Pembeli (Rp, inc. Ongkir)</label><input type="number" name="gross_amount" placeholder="110000" required /></div>
            </div>
          </div>

          <div class="form-step">
            <div class="step-head"><span class="step-title"><span class="step-num">3</span> Pengiriman &amp; Ongkir</span></div>
            <div class="form-grid">
              <div>
                <label>Aggregator Pengiriman</label>
                <select name="aggregator">
                  <option value="Mengantar">Mengantar</option>
                  <option value="KiriminAja">KiriminAja</option>
                  <option value="KomShip">KomShip</option>
                  <option value="Request">Request</option>
                  <option value="Direct">Direct (Non-COD)</option>
                </select>
              </div>
              <div><label>Kurir</label><input name="courier" placeholder="J&T, JNE, IDEXPRESS..." /></div>
              <div><label>Ongkir Ekspedisi (Rp)</label><input type="number" name="shipping_cost" placeholder="14000" value="0" required /></div>
            </div>
          </div>

          <div class="form-step">
            <div class="step-head">
              <span class="step-title"><span class="step-num">4</span> Rincian SKU / Kemasan &amp; Bonus/NG</span>
              <button type="button" class="btn btn-secondary" id="btnAddSkuRow" style="padding:5px 11px;font-size:12px">+ Tambah Item</button>
            </div>
            <div class="table-wrap"><table class="items-table">
              <thead><tr><th>SKU / Varian &amp; Kemasan</th><th style="width:90px">Qty</th><th style="width:155px">Tipe Item</th><th style="width:46px"></th></tr></thead>
              <tbody id="waItemsBody"></tbody>
            </table></div>
          </div>

          <div class="calc-box calc-box-pro" id="waCalcBox">
            <div class="calc-item">
              <span>Omzet Total Pembeli <span class="pay-mode-badge" id="badgeGross"></span></span>
              <b id="cGross" class="num-anim">Rp0</b>
            </div>
            <div class="calc-item">
              <span>Ongkir Ekspedisi <span class="pay-mode-badge" id="badgeShip"></span></span>
              <b id="cShip" class="num-anim">Rp0</b>
            </div>
            <div class="calc-item">
              <span>Estimasi Fee COD <span class="pay-mode-badge" id="badgeFee"></span></span>
              <b id="cFee" class="num-anim">Rp0</b>
            </div>
            <div class="calc-item highlight">
              <span>Estimasi Dana Cair Bersih <span class="pay-mode-badge" id="badgeNet"></span></span>
              <b class="pos num-anim" id="cNet">Rp0</b>
            </div>
          </div>

          <div style="margin-top:16px;display:flex;justify-content:flex-end">
            <button type="submit" class="btn btn-primary btn-shimmer" id="btnSaveWa" style="padding:11px 22px">💾 Simpan Closing WA</button>
          </div>
        </form>

        <div class="card panel ai-hero-card" id="aiHeroCard">
          <div class="step-head">
            <span class="step-title">🤖 Smart AI Auto-Fill</span>
            <div style="display:flex;gap:6px">
              <button type="button" class="icon-btn" id="btnAiPaste" title="Tambahkan Enter lalu Paste dari clipboard" style="color:var(--teal);border-color:var(--teal)">📋 Paste</button>
              <button type="button" class="icon-btn" id="btnAiClear" title="Bersihkan">🗑️ Reset</button>
            </div>
          </div>
          <p class="hint" style="margin:0 0 10px">Tempel chat pesanan WhatsApp pembeli — klik <b>📋 Paste</b> untuk menambahkan chat baru di baris bawahnya, lalu ekstrak otomatis.</p>
          <textarea id="aiWaRaw" rows="7" style="resize:none;overflow-y:hidden;transition:height .18s ease" placeholder="Tempel chat order WA di sini...&#10;Contoh:&#10;Nama: Nursiah&#10;WA: 0813...&#10;Alamat: Jl. Batas 2...&#10;Paket B (Pedas Sedang & Ekstra Pedas)&#10;COD 110rb"></textarea>
          <button type="button" class="btn btn-primary btn-block btn-shimmer" id="btnAiWa" style="margin-top:10px">✨ Ekstrak &amp; Isi Form Otomatis</button>
          <div id="aiWebhookWrap" class="hidden" style="margin-top:12px">
            <label>Respons Webhook n8n</label>
            <textarea id="aiWebhookResp" rows="4" readonly class="mono" style="font-size:11px;background:var(--surface)"></textarea>
          </div>
        </div>
      </div>`;

    const form = $("#formWaNew", body);
    const renderItems = () => {
      $("#waItemsBody", body).innerHTML = waItems.map((it, idx) => `<tr>
        <td><select data-i="${idx}" data-k="sku_code">${skus.map((s) => `<option value="${esc(s.sku_code)}" ${s.sku_code === it.sku_code ? "selected" : ""}>${esc(s.variant_name)} ${esc(s.pack_size)} (${s.weight_kg}kg)</option>`).join("")}</select></td>
        <td><input type="number" min="1" data-i="${idx}" data-k="qty" value="${it.qty}" /></td>
        <td><select data-i="${idx}" data-k="bonus_type">
          <option value="REGULAR" ${it.bonus_type === "REGULAR" ? "selected" : ""}>Reguler</option>
          <option value="BONUS" ${it.bonus_type === "BONUS" ? "selected" : ""}>BONUS (HPP 0 omzet)</option>
          <option value="NG" ${it.bonus_type === "NG" ? "selected" : ""}>NG (HPP 0 omzet)</option>
        </select></td>
        <td><button type="button" class="icon-btn" data-rm="${idx}" style="color:var(--coral)">✕</button></td>
      </tr>`).join("");
      $$("#waItemsBody [data-i]", body).forEach((el) => {
        el.onchange = () => { waItems[el.dataset.i][el.dataset.k] = el.dataset.k === "qty" ? Number(el.value) || 1 : el.value; previewCalc(); };
      });
      $$("#waItemsBody [data-rm]", body).forEach((b) => {
        b.onclick = () => { if (waItems.length > 1) { waItems.splice(Number(b.dataset.rm), 1); renderItems(); previewCalc(); } };
      });
    };

    const previewCalc = () => {
      const d = readForm(form);
      const gross = Number(d.gross_amount || 0);
      const ship = Number(d.shipping_cost || 0);
      const isCod = d.payment_method === "COD";
      const aggMap = state.bootstrap.settings?.aggregator_fees || {};
      let fee = 0;
      if (isCod && gross > 0) {
        const rule = aggMap[d.aggregator] || { cod_fee_pct: 3, min_fee: 0 };
        fee = Math.max(Number(rule.min_fee || 0), Math.round((gross * Number(rule.cod_fee_pct || 0)) / 100));
      }
      const net = gross - ship - fee;

      const setNum = (sel, val, sign = "") => {
        const el = $(sel, body);
        if (!el) return;
        const next = sign + rp(Math.abs(val));
        if (el.textContent !== next) {
          el.textContent = next;
          el.classList.remove("num-flash");
          void el.offsetWidth;
          el.classList.add("num-flash");
        }
      };
      setNum("#cGross", gross);
      setNum("#cShip", ship, ship > 0 ? "-" : "");
      setNum("#cFee", fee, fee > 0 ? "-" : "");
      setNum("#cNet", net, net < 0 ? "-" : "");

      const badgeCls = isCod ? "pay-mode-badge cod" : "pay-mode-badge transfer";
      const badgeTxt = isCod ? "💵 COD" : "🏦 Transfer";
      ["#badgeGross", "#badgeShip", "#badgeFee", "#badgeNet"].forEach((sel) => {
        const el = $(sel, body);
        if (el) { el.className = badgeCls; el.textContent = badgeTxt; }
      });
      const box = $("#waCalcBox", body);
      if (box) box.dataset.mode = isCod ? "cod" : "transfer";
    };

    $("#btnAddSkuRow", body).onclick = () => { waItems.push({ sku_code: skus[0]?.sku_code || "PEDAS_250G", qty: 1, bonus_type: "REGULAR" }); renderItems(); };
    form.oninput = previewCalc;
    form.onchange = previewCalc;
    renderItems();
    previewCalc();

    const aiRawEl = $("#aiWaRaw", body);
    const aiCardEl = $("#aiHeroCard", body);
    const autoResizeAiInput = () => {
      if (!aiRawEl || !form || !aiCardEl) return;
      aiRawEl.style.height = "auto";
      const isMobileStack = window.innerWidth < 1080;
      const formHeight = form.offsetHeight || 620;
      const nonTextareaHeight = Math.max(180, aiCardEl.offsetHeight - aiRawEl.offsetHeight);
      const maxH = isMobileStack ? 300 : Math.max(160, formHeight - nonTextareaHeight);
      const needed = aiRawEl.scrollHeight + 4;
      aiRawEl.style.height = `${Math.min(needed, maxH)}px`;
      aiRawEl.style.overflowY = needed > maxH ? "auto" : "hidden";
    };

    aiRawEl.oninput = autoResizeAiInput;
    aiRawEl.onpaste = () => setTimeout(autoResizeAiInput, 10);

    $("#btnAiPaste", body).onclick = async () => {
      try {
        const clip = await navigator.clipboard.readText();
        if (!clip) { toast("Clipboard kosong.", "info"); return; }
        const curr = aiRawEl.value;
        aiRawEl.value = curr ? `${curr}\n${clip}` : clip;
        autoResizeAiInput();
        aiRawEl.focus();
        aiRawEl.scrollTop = aiRawEl.scrollHeight;
      } catch (err) {
        toast("Izinkan akses clipboard di browser atau tekan Ctrl+V.", "err");
      }
    };

    $("#btnAiClear", body).onclick = () => {
      aiRawEl.value = "";
      aiRawEl.style.height = "";
      aiRawEl.style.overflowY = "hidden";
      $("#aiWebhookWrap", body).classList.add("hidden");
      $("#aiWebhookResp", body).value = "";
    };
    $("#btnAiWa", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      const text = $("#aiWaRaw", body).value.trim();
      if (!text) throw new Error("Tempelkan chat WhatsApp terlebih dahulu.");
      const p = await api("/ai/parse-wa", { method: "POST", body: { text } });
      if (p.webhookResponse) {
        $("#aiWebhookResp", body).value = p.webhookResponse;
        $("#aiWebhookWrap", body).classList.remove("hidden");
      }
      if (p.nama) form.querySelector("[name=customer_name]").value = p.nama;
      if (p.whatsapp) form.querySelector("[name=customer_wa]").value = p.whatsapp;
      if (p.alamat) form.querySelector("[name=customer_address]").value = p.alamat;
      if (p.gross_amount) form.querySelector("[name=gross_amount]").value = p.gross_amount;
      if (p.shipping_cost !== undefined) form.querySelector("[name=shipping_cost]").value = p.shipping_cost;
      if (p.courier) form.querySelector("[name=courier]").value = p.courier;
      if (p.payment_method) {
        const r = form.querySelector(`[name=payment_method][value="${p.payment_method}"]`);
        if (r) r.checked = true;
      }
      if (p.aggregator) form.querySelector("[name=aggregator]").value = p.aggregator;
      let parsedItems = Array.isArray(p.items) && p.items.length > 0 ? p.items : [];
      if (parsedItems.length === 0 && p.webhookResponse) {
        try {
          const rawW = JSON.parse(p.webhookResponse);
          const obj = Array.isArray(rawW) ? rawW[0] : (rawW?.data || rawW);
          if (obj && typeof obj === "object") {
            const pil = Array.isArray(obj.pilihan_tambahan) ? obj.pilihan_tambahan : [];
            const suf = pil.some((x) => String(x).toLowerCase().includes("250")) ? "250G" : "500G";
            if (parseInt(obj.varian_pedas_sedang, 10) > 0) parsedItems.push({ sku_code: `PEDAS_${suf}`, qty: parseInt(obj.varian_pedas_sedang, 10), bonus_type: "REGULAR" });
            if (parseInt(obj.varian_tidak_pedas, 10) > 0) parsedItems.push({ sku_code: `ORI_${suf}`, qty: parseInt(obj.varian_tidak_pedas, 10), bonus_type: "REGULAR" });
            if (parseInt(obj.varian_ekstra_pedas, 10) > 0) parsedItems.push({ sku_code: `EKS_${suf}`, qty: parseInt(obj.varian_ekstra_pedas, 10), bonus_type: "REGULAR" });
            pil.forEach((x) => {
              const s = String(x).toLowerCase();
              if (s.includes("bonus")) parsedItems.push({ sku_code: "PEDAS_100G", qty: 1, bonus_type: "BONUS" });
              else if (/\bng\b/.test(s)) parsedItems.push({ sku_code: "PEDAS_100G", qty: 1, bonus_type: "NG" });
            });
          }
        } catch (_) {}
      }
      if (parsedItems.length > 0) { waItems = parsedItems; renderItems(); }
      previewCalc();
      const srcLabel = p.source === "n8n_webhook" ? "Webhook n8n" : (p.source === "gemini_ai" ? "Gemini AI" : "Parser Lokal");
      toast(`Chat berhasil diekstrak (${srcLabel}).`);
    }, "Mengekstrak...").catch(() => {});

    form.onsubmit = (e) => {
      e.preventDefault();
      withBtn($("#btnSaveWa", body), async () => {
        const d = readForm(form);
        await api("/orders", { method: "POST", body: { ...d, items: waItems } });
        toast("Closing WA tersimpan ke PostgreSQL & Google Sheets.");
        form.reset();
        form.querySelector("[name=order_date]").value = today();
        waItems = [{ sku_code: "PEDAS_500G", qty: 1, bonus_type: "REGULAR" }];
        renderItems();
        previewCalc();
        if (reloadContextListFn) await reloadContextListFn();
      }, "Menyimpan...").catch(() => {});
    };
  }

  // ---------- 3. PENJUALAN MARKETPLACE (BATCH EXCEL + QUICK PASTE + SKU MANUAL) ----------
  // Komponen bersama: baris SKU builder yang dipakai ulang oleh form satuan & tabel pertinjau batch.
  const BONUS_OPTS = [["REGULAR", "Reguler"], ["BONUS", "🎁 Bonus"], ["NG", "⚠️ NG"]];
  const skuOptionsHtml = (skus, selected) =>
    skus.map((s) => `<option value="${esc(s.sku_code)}" ${s.sku_code === selected ? "selected" : ""}>${esc(s.variant_name)} ${esc(s.pack_size)} (HPP ${rp(s.hpp_product)})</option>`).join("");
  const skuRowHtml = (skus, it, flags) => {
    const { name, idx, deletable = true } = flags;
    const q = it.qty === "" || it.qty === null || it.qty === undefined ? "" : it.qty;
    return `<tr data-skurow="${idx}" class="${!it.sku_code || !(Number(q) > 0) ? "row-incomplete" : ""}">
      <td><select data-${name}="${idx}" data-k="sku_code"><option value="">— Pilih SKU —</option>${skuOptionsHtml(skus, it.sku_code)}</select>${it._hint ? `<div class="hint" style="margin-top:3px">${esc(it._hint)}</div>` : ""}</td>
      <td><input type="number" min="1" value="${q}" data-${name}="${idx}" data-k="qty" /></td>
      <td><select data-${name}="${idx}" data-k="bonus_type">${BONUS_OPTS.map(([v, l]) => `<option value="${v}" ${(it.bonus_type || "REGULAR") === v ? "selected" : ""}>${l}</option>`).join("")}</select></td>
      <td>${deletable ? `<button type="button" class="icon-btn" data-${name}rm="${idx}" style="color:var(--coral)">✕</button>` : ""}</td>
    </tr>`;
  };
  const readSkuRows = (root, name) =>
    $$(`[data-${name}]`, root)
      .filter((el) => el.dataset.k)
      .reduce((acc, el) => {
        const i = Number(el.dataset[name]);
        acc[i] = acc[i] || {};
        acc[i][el.dataset.k] = el.dataset.k === "qty" ? (el.value === "" ? "" : Math.max(1, Number(el.value || 1))) : el.value;
        return acc;
      }, [])
      .map((it) => it || {});
  const bindSkuRows = (root, name, onChange) => {
    $$(`[data-${name}]`, root).forEach((el) => { el.onchange = onChange; el.oninput = onChange; });
    $$(`[data-${name}rm]`, root).forEach((b) => (b.onclick = () => onChange(null, Number(b.dataset[`${name}rm`]))));
  };

  function renderMpForm(body) {
    const skus = state.bootstrap.skus || [];
    const skuMap = Object.fromEntries(skus.map((s) => [s.sku_code, s]));
    const mpFees = state.bootstrap.settings?.marketplace_fees || {};
    // Pakai ?? (bukan ||) agar nilai 0 tetap 0 — sama dengan rumus server di profitService.
    const basePack = Number(state.bootstrap.settings?.operational_costs?.base_packing_per_order ?? 0);

    body.innerHTML = `
      <div class="grid g-1" style="align-items:start">
        <div class="card panel">
          <div class="section-title collapse-head" id="mpBatchHead" role="button" tabindex="0" aria-expanded="false" aria-controls="mpBatchBody" style="margin-top:0;cursor:pointer;user-select:none">
            <span>📂 Batch Upload Excel / CSV Seller Center</span>
            <span class="collapse-chevron" aria-hidden="true">▾</span>
          </div>
          <div id="mpBatchBody" class="collapse-body hidden">
          <p class="hint">Upload file export pesanan (.xlsx / .csv) dari Shopee atau TikTok Shop. Sistem otomatis mendeteksi duplikasi ID Pesanan, kemasan (100g / 250g / 500g), dan menghitung HPP. Pesanan yang diupload dihitung masuk <b>hari ini</b> untuk tampilan Live &amp; Rekap Produksi (tanggal asli file tetap disimpan).</p>
          <div class="form-grid" style="margin:12px 0">
            <div><label>Marketplace <span class="hint">(wajib dipilih)</span></label><select id="mpBatchPlat" required><option value="">— Pilih Marketplace —</option><option value="Shopee">Shopee</option><option value="Tiktok Shop">TikTok Shop</option><option value="Marketplace Lainnya">Lainnya</option></select></div>
            <div><label>File Excel / CSV</label><input type="file" id="mpBatchFile" accept=".xlsx,.xls,.csv" /></div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-secondary" id="btnMpPreview">👁️ Preview &amp; Tinjau</button>
            <button class="btn btn-primary hidden" id="btnMpConfirm">⬆️ Import ke PostgreSQL</button>
            <button class="btn btn-secondary hidden" id="btnMpCancel" style="color:var(--coral)">✕ Batal</button>
          </div>
          <div id="mpBatchSummary" style="margin-top:12px"></div>
          <div id="mpBatchOut" style="margin-top:12px"></div>
          </div>
        </div>

        <form id="formMpSingle" class="card panel">
          <div class="section-title" style="margin-top:0">⚡ Input Satuan / Quick Copy-Paste <span class="badge b-settled">HPP Presisi</span></div>
          <textarea id="mpPaste" rows="2" placeholder="Tempel 1 baris: ID [Tab] Metode [Tab] Total [Tab] Subtotal [Tab] Penghasilan Akhir [Tab] SKU/Variasi [Tab] Platform" style="margin-bottom:10px"></textarea>
          <div class="form-grid">
            <div><label>Tanggal</label><input type="date" name="order_date" value="${today()}" required /></div>
            <div><label>Marketplace</label><select name="marketplace"><option value="Shopee">Shopee</option><option value="Tiktok Shop">TikTok Shop / Tokopedia</option><option value="Marketplace Lainnya">Marketplace Lainnya</option></select></div>
            <div><label>ID Pemesanan</label><input name="external_order_id" required /></div>
            <div><label>Metode</label><select name="payment_method"><option value="COD">COD</option><option value="ONLINE_PAYMENT">Online Payment</option></select></div>
            <div><label>Pemasukan Kotor (Rp)</label><input type="number" name="gross_amount" required /></div>
            <div><label>Estimasi Dana Cair (Rp)</label><input type="number" name="estimated_net_payout" placeholder="Kosongkan = auto rumus" /></div>
            <div class="full">
              <label>SKU / Varian &amp; Kemasan <span id="mpVarianHint" class="hint" style="margin-left:6px;font-family:'IBM Plex Mono'"></span></label>
              <select name="kemasan_varian" id="mpVarianSel">
                <option value="auto" selected>🪄 Otomatis (Deteksi Sesuai Nominal)</option>
                <option value="250g">📦 Kemasan 250g (0.25 Kg/pack)</option>
                <option value="100g">📦 Kemasan 100g (0.1 Kg/pack)</option>
                <option value="500g">📦 Kemasan 500g (0.5 Kg/pack)</option>
                <option value="manual">🎯 Pilih SKU &amp; Qty Manual (HPP 100% Presisi)</option>
              </select>
            </div>
          </div>

          <div id="mpManualSkuBox" class="form-step" style="margin-top:12px;margin-bottom:0">
            <div class="step-head">
              <span class="step-title">📦 Rincian SKU / Kemasan &amp; Qty</span>
              <button type="button" class="btn btn-secondary" id="btnAddMpSku" style="padding:4px 10px;font-size:12px">+ Tambah SKU</button>
            </div>
            <div class="table-wrap"><table class="items-table mp-sku-table">
              <thead><tr><th>SKU / Varian &amp; Kemasan</th><th style="width:76px">Qty</th><th style="width:125px">Tipe</th><th style="width:40px"></th></tr></thead>
              <tbody id="mpItemsBody"></tbody>
            </table></div>
          </div>

          <div class="calc-box calc-box-pro" style="margin-top:12px">
            <div><span>Est. Dana Cair</span><b id="mpCalcNet">Rp0</b></div>
            <div><span>HPP Produk &amp; Bonus</span><b class="neg" id="mpCalcHpp">Rp0</b></div>
            <div><span>Biaya Packing</span><b id="mpCalcPack">Rp0</b></div>
            <div><span>Est. Laba Kotor</span><b class="pos" id="mpCalcGp">Rp0</b></div>
          </div>

          <div style="margin-top:14px;display:flex;justify-content:flex-end">
            <button type="submit" class="btn btn-primary btn-shimmer" id="btnSaveMp">💾 Simpan Pesanan MP</button>
          </div>
        </form>
      </div>`;

    // ---- Batch Upload: minimize/expand panel (default: tertutup) ----
    const batchHead = $("#mpBatchHead", body);
    const batchBodyEl = $("#mpBatchBody", body);
    const setBatchOpen = (open) => {
      batchBodyEl.classList.toggle("hidden", !open);
      batchHead.setAttribute("aria-expanded", String(open));
      batchHead.classList.toggle("open", open);
    };
    batchHead.onclick = () => setBatchOpen(batchBodyEl.classList.contains("hidden"));
    batchHead.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); batchHead.click(); } };
    setBatchOpen(false);

    // ---- Batch Upload: Preview -> Tabel Pertinjau (pilih SKU/Qty) -> Konfirmasi Import ----
    let batchRows = null; // null = belum ada pertinjau; array = baris hasil parse yang menunggu konfirmasi

    function updateBatchSummary() {
      const el = $("#mpBatchSummary", body);
      if (!el) return;
      if (!batchRows) { el.innerHTML = ""; return; }
      const total = batchRows.length;
      const filled = batchRows.filter((r) => (r.items || []).some((i) => i.sku_code && Number(i.qty) > 0)).length;
      const missing = total - filled;
      el.innerHTML = `<div class="${missing ? "error-box" : "success-box"}" style="${missing ? "" : "border-color:rgba(47,168,164,.4)"}">
        📊 Ringkasan: <b>${total}</b> baris total · <b class="${filled ? "pos" : ""}">${filled}</b> sudah diisi · <b class="${missing ? "neg" : ""}">${missing}</b> belum diisi.
        ${missing ? " Lengkapi SKU &amp; Qty pada baris yang ditandai merah sebelum import." : " Semua baris siap diimport."}
      </div>`;
    }

    function renderBatchReview() {
      const out = $("#mpBatchOut", body);
      if (!batchRows) { out.innerHTML = ""; return; }
      out.innerHTML = `
        <div class="section-title" style="margin:14px 0 8px"><span>📋 Tabel Pertinjau — ${batchRows.length} baris</span></div>
        <div class="table-wrap"><table class="items-table">
          <thead><tr>
            <th>ID Pemesanan</th><th>Tgl Asli</th><th>Metode</th>
            <th class="r">Total</th><th class="r">Dana Cair</th>
            <th style="min-width:230px">📦 Rincian SKU / Kemasan &amp; Qty</th>
          </tr></thead>
          <tbody>${batchRows.map((r, ri) => `
                <tr data-row="${ri}">
              <td><b>${esc(r.external_order_id)}</b></td>
              <td>${esc(r.source_order_date || "—")}</td>
              <td><span class="badge ${r.payment_method === "COD" ? "b-rts" : "b-unv"}">${esc(r.payment_method)}</span></td>
              <td class="r">${rp(r.gross_amount)}</td>
              <td class="r">${r.estimated_net_payout !== null && r.estimated_net_payout !== undefined ? rp(r.estimated_net_payout) : "—"}</td>
              <td>
                <table class="items-table" style="border:0"><tbody data-subbody="${ri}">
                  ${(r.items && r.items.length ? r.items : [{ sku_code: "", qty: "", bonus_type: "REGULAR" }]).map((it, ii) => skuRowHtml(skus, it, { name: "bri", idx: ii, deletable: true })).join("")}
                </tbody></table>
                <button type="button" class="btn btn-secondary" data-badd="${ri}" style="padding:3px 9px;font-size:11px;margin-top:4px">+ SKU</button>
              </td>
            </tr>`).join("")}</tbody>
        </table></div>`;

      // Sinkronkan baris SKU tiap order dari DOM ke state batchRows
      const applyRowClasses = (ri) => {
        const ok = (batchRows[ri]?.items || []).some((i) => i.sku_code && Number(i.qty) > 0);
        const sub = out.querySelector(`[data-subbody="${ri}"]`);
        if (sub) Array.from(sub.querySelectorAll("tr")).forEach((tr) => tr.classList.toggle("row-incomplete", !ok));
      };
      const syncRow = (ri) => {
        const sub = out.querySelector(`[data-subbody="${ri}"]`);
        if (!sub) return;
        batchRows[ri].items = readSkuRows(sub, "bri").filter((i) => i.sku_code);
        applyRowClasses(ri);
        updateBatchSummary();
      };
      const rebind = (ri) => {
        const sub = out.querySelector(`[data-subbody="${ri}"]`);
        bindSkuRows(sub, "bri", (el, rmIdx) => {
          if (rmIdx !== undefined) {
            const cur = readSkuRows(sub, "bri").filter((i) => i.sku_code || i.qty !== "");
            cur.splice(rmIdx, 1);
            batchRows[ri].items = cur.length ? cur : [{ sku_code: "", qty: "", bonus_type: "REGULAR" }];
            renderBatchReview();
            return;
          }
          syncRow(ri);
        });
      };
      batchRows.forEach((_, ri) => {
        rebind(ri);
        out.querySelector(`[data-badd="${ri}"]`).onclick = () => {
          syncRow(ri);
          batchRows[ri].items = [...(batchRows[ri].items || []), { sku_code: "", qty: "", bonus_type: "REGULAR" }];
          renderBatchReview();
        };
      });
      // Tandai baris yang belum lengkap dengan warna merah.
      batchRows.forEach((_, ri) => applyRowClasses(ri));
    }

    const resetBatch = () => {
      batchRows = null;
      $("#mpBatchOut", body).innerHTML = "";
      $("#mpBatchSummary", body).innerHTML = "";
      $("#btnMpConfirm", body).classList.add("hidden");
      $("#btnMpCancel", body).classList.add("hidden");
      $("#btnMpPreview", body).classList.remove("hidden");
    };

    $("#btnMpPreview", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      const f = $("#mpBatchFile", body).files[0];
      if (!f) throw new Error("Pilih file .xlsx atau .csv terlebih dahulu.");
      const mp = $("#mpBatchPlat", body).value;
      if (!mp) throw new Error("Pilih Marketplace terlebih dahulu sebelum preview.");
      const fd = new FormData();
      fd.append("file", f);
      fd.append("marketplace", mp);
      fd.append("dryRun", "true");
      const r = await api("/orders/import-marketplace", { method: "POST", form: fd });
      if (!r.preview || r.preview.length === 0) throw new Error("Tidak ada baris terbaca dari file. Periksa format kolomnya.");
      batchRows = r.preview.map((p) => ({ ...p, items: (p.items && p.items.length ? p.items : [{ sku_code: "", qty: "", bonus_type: "REGULAR" }]) }));
      renderBatchReview();
      updateBatchSummary();
      $("#btnMpPreview", body).classList.add("hidden");
      $("#btnMpConfirm", body).classList.remove("hidden");
      $("#btnMpCancel", body).classList.remove("hidden");
      if (r.errors && r.errors.length) $("#mpBatchSummary", body).innerHTML += `<div class="error-box">${esc(r.errors.slice(0, 5).join("; "))}</div>`;
      toast(`${r.preview.length} baris siap ditinjau.`);
    }).catch(() => {});

    $("#btnMpCancel", body).onclick = () => { resetBatch(); toast("Batch dibatalkan, tidak ada yang disimpan.", "info"); };

    $("#btnMpConfirm", body).onclick = (e) => withBtn(e.currentTarget, async () => {
      if (!batchRows) return;
      const missing = batchRows.filter((r) => !(r.items || []).some((i) => i.sku_code && Number(i.qty) > 0));
      if (missing.length > 0) {
        toast(`${missing.length} baris belum diisi SKU/Qty. Lengkapi dulu (ditandai merah).`, "err");
        throw new Error(`Import dibatalkan: ${missing.length} baris belum diisi Rincian SKU / Kemasan & Qty.`);
      }
      const mp = $("#mpBatchPlat", body).value;
      const r = await api("/orders/import-marketplace", { method: "POST", body: { marketplace: mp, rows: batchRows } });
      $("#mpBatchOut", body).innerHTML = `<div class="success-box">Selesai: <b>${r.created}</b> masuk, ${r.skipped} dilewati (duplikat/kosong).</div>` +
        (r.errors.length ? `<div class="error-box">${esc(r.errors.slice(0, 5).join("; "))}</div>` : "");
      $("#mpBatchSummary", body).innerHTML = "";
      $("#btnMpConfirm", body).classList.add("hidden");
      $("#btnMpCancel", body).classList.add("hidden");
      $("#btnMpPreview", body).classList.remove("hidden");
      batchRows = null;
      toast(`${r.created} pesanan marketplace tersimpan.`);
      if (reloadContextListFn) await reloadContextListFn();
    }).catch(() => {});

    // Quick copy-paste + Manual SKU Picker + Live HPP Preview
    const form = $("#formMpSingle", body);
    const varSel = $("#mpVarianSel", body);
    const manualBox = $("#mpManualSkuBox", body);
    let mpItems = [{ sku_code: skuMap.PEDAS_500G ? "PEDAS_500G" : (skus[0]?.sku_code || "PEDAS_250G"), qty: 1, bonus_type: "REGULAR" }];
    let mpItemsDirty = false; // true setelah user mengedit tabel manual -> tidak ditimpa auto-deteksi

    // Harga efektif per pack (mengikuti Meta Dashboard.html: harga diskon marketplace)
    const EFFECTIVE_PRICE = { "100g": 16000, "250g": 25000, "500g": 50000 };
    const PACK_KG = { "100g": 0.1, "250g": 0.25, "500g": 0.5 };
    const pickSku = (flavor, size) => skuMap[`${flavor}_${size}`] || skus.find((s) => s.pack_size === size) || skus[0];

    /** Meniru getKgCalculation() Meta Dashboard.html: kembalikan SKU, qty, berat & label hint. */
    function detectByAmount(gross, mode) {
      if (gross <= 0) return null;
      if (mode === "100g" || mode === "250g" || mode === "500g") {
        const s = pickSku("PEDAS", mode);
        const qty = Math.max(1, Math.round(gross / EFFECTIVE_PRICE[mode]));
        return { sku_code: s?.sku_code, qty, kg: Number((qty * PACK_KG[mode]).toFixed(2)), hint: `(${mode} · ${qty} pack)` };
      }
      // Auto — rentang harga mengikuti referensi
      if (gross < 21000) return { sku_code: pickSku("PEDAS", "100g")?.sku_code, qty: 1, kg: 0.1, hint: "(Deteksi: 100g · 1 pack)" };
      if (gross < 29500) return { sku_code: pickSku("PEDAS", "250g")?.sku_code, qty: 1, kg: 0.25, hint: "(Deteksi: 250g · 1 pack)" };
      if (gross < 41000) return { sku_code: pickSku("PEDAS", "100g")?.sku_code, qty: 2, kg: 0.2, hint: "(Deteksi: 100g · 2 pack)" };
      const s = pickSku("PEDAS", "250g");
      const qty = Math.max(1, Math.round(gross / EFFECTIVE_PRICE["250g"]));
      return { sku_code: s?.sku_code, qty, kg: Number((qty * PACK_KG["250g"]).toFixed(2)), hint: `(Deteksi: 250g · ${qty} pack)` };
    }

    function updateMpPreview() {
      const mode = varSel.value;
      // Tabel SKU selalu tampil agar bisa dipilih manual kapan saja (auto hanya mengisinya otomatis).
      manualBox.classList.remove("hidden");
      const gross = Math.max(0, Number(form.querySelector("[name=gross_amount]").value || 0));
      const estInp = form.querySelector("[name=estimated_net_payout]").value;
      const mp = form.querySelector("[name=marketplace]").value;
      const rule = mpFees[mp] || { fee_pct: 12, flat_fee: 1250 };
      const net = estInp !== "" ? Math.max(0, Number(estInp)) : Math.max(0, Math.round(gross - (gross * (rule.fee_pct || 0) / 100 + (rule.flat_fee || 0))));

      const hintEl = $("#mpVarianHint", body);
      // Auto-deteksi: tulis ulang tabel Rincian SKU dari nominal (kecuali user sudah mengedit manual)
      if (mode !== "manual" && !mpItemsDirty) {
        const det = detectByAmount(gross, mode);
        if (det && det.sku_code) {
          const next = [{ sku_code: det.sku_code, qty: det.qty, bonus_type: "REGULAR" }];
          if (JSON.stringify(next) !== JSON.stringify(mpItems.filter((it) => it.bonus_type === "REGULAR").map((it) => ({ sku_code: it.sku_code, qty: it.qty, bonus_type: "REGULAR" }))) || mpItems.length !== 1) {
            mpItems = next;
            renderMpItems();
          }
        }
        if (hintEl) hintEl.textContent = det ? det.hint + ` · ${det.kg} Kg` : "";
      } else if (hintEl) {
        hintEl.textContent = mode === "manual" ? "(Qty manual dari tabel di bawah)" : "";
      }

      // Perhitungan preview harus mengikuti tabel bila user memilih/mengedit SKU secara manual.
      const used = (mpItemsDirty || mode === "manual") ? mpItems.filter((it) => it.sku_code && Number(it.qty) > 0) : inferPreviewItems(gross, mode);
      let hpp = 0, pack = used.length > 0 || gross > 0 ? basePack : 0;
      used.forEach((it) => {
        const s = skuMap[it.sku_code];
        const q = Math.max(1, Number(it.qty || 1));
        if (s) {
          hpp += q * Number(s.hpp_product || 0);
          pack += q * Number(s.hpp_packaging || 0);
        }
      });
      const gp = net - hpp - pack;
      $("#mpCalcNet", body).textContent = rp(net);
      $("#mpCalcHpp", body).textContent = rp(hpp);
      $("#mpCalcPack", body).textContent = rp(pack);
      const gpEl = $("#mpCalcGp", body);
      gpEl.textContent = rp(gp);
      gpEl.className = gp >= 0 ? "pos" : "neg";
    }

    function inferPreviewItems(gross, mode) {
      if (gross <= 0) return [];
      const det = detectByAmount(gross, mode);
      return det && det.sku_code ? [{ sku_code: det.sku_code, qty: det.qty, bonus_type: "REGULAR" }] : [];
    }

    function renderMpItems() {
      $("#mpItemsBody", body).innerHTML = mpItems.map((it, idx) => skuRowHtml(skus, it, { name: "mi", idx, deletable: mpItems.length > 1 })).join("");
      bindSkuRows($("#mpItemsBody", body), "mi", (el, rmIdx) => {
        if (rmIdx !== undefined) { mpItems.splice(rmIdx, 1); mpItemsDirty = true; renderMpItems(); updateMpPreview(); return; }
        const next = readSkuRows($("#mpItemsBody", body), "mi");
        mpItems = next;
        mpItemsDirty = true;
        updateMpPreview();
      });
    }

    $("#btnAddMpSku", body).onclick = () => {
      mpItems.push({ sku_code: skuMap.PEDAS_500G ? "PEDAS_500G" : (skus[0]?.sku_code || "PEDAS_250G"), qty: 1, bonus_type: "REGULAR" });
      mpItemsDirty = true;
      renderMpItems();
      updateMpPreview();
    };
    varSel.onchange = () => { if (varSel.value === "manual") mpItemsDirty = true; else mpItemsDirty = false; updateMpPreview(); };
    form.addEventListener("input", updateMpPreview);
    renderMpItems();
    updateMpPreview();

    function parseMpSkuText(rawSku, gross) {
      const text = String(rawSku || "").trim();
      if (!text || text === "-") return [];
      const parts = text.split(/\s*[+;|]\s*/).map((p) => p.trim()).filter(Boolean);
      const out = [];
      for (const part of parts) {
        const lower = part.toLowerCase();
        // Rasa: XP/EKS/Ekstra = EKS, TP/Tidak Pedas = ORI, selain itu (ORI / Pedas Sedang) = PEDAS
        let flavor = "PEDAS";
        if (/^\d*\s*xp\b|\bxp\b|\beks\b|ekstra|extra/i.test(lower)) flavor = "EKS";
        else if (/^\d*\s*tp\b|\btp\b|tidak\s*pedas|non\s*pedas/i.test(lower)) flavor = "ORI";

        // Kemasan & pengali berat (mis. 1KG = 2 x 500g)
        let size = null;
        let kgMult = 1;
        const kgMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*kg\b/);
        if (kgMatch) {
          const kgVal = parseFloat(kgMatch[1].replace(",", ".")) || 1;
          size = "500G";
          kgMult = Math.max(1, Math.round(kgVal / 0.5));
        } else if (/\b1000\s*g?\b/.test(lower)) {
          size = "500G";
          kgMult = 2;
        } else if (/\b100\s*g?\b/.test(lower)) {
          size = "100G";
        } else if (/\b250\s*g?\b/.test(lower)) {
          size = "250G";
        } else if (/\b500\s*g?\b/.test(lower)) {
          size = "500G";
        } else if (gross > 0 && gross < 21000) {
          size = "100G";
        } else if (gross >= 21000 && gross < 29500) {
          size = "250G";
        } else {
          size = "500G";
        }

        // Jumlah pack dari awalan angka (mis. "1ORI", "2 (Pedas Sedang)"), atau ", 2 Pack" / "x2"
        let packs = 1;
        const leadMatch = part.match(/^(\d+)(?=\s*(?:[A-Za-z(]|$))/);
        const packWordMatch = lower.match(/(\d+)\s*pack\b/);
        const xMatch = lower.match(/\bx\s*(\d+)\b/);
        if (leadMatch && !["100", "250", "500", "1000"].includes(leadMatch[1])) {
          packs = Math.max(1, parseInt(leadMatch[1], 10));
        } else if (packWordMatch) {
          packs = Math.max(1, parseInt(packWordMatch[1], 10));
        } else if (xMatch) {
          packs = Math.max(1, parseInt(xMatch[1], 10));
        }

        const sku = pickSku(flavor, size);
        if (sku?.sku_code) {
          out.push({ sku_code: sku.sku_code, qty: packs * kgMult, bonus_type: "REGULAR" });
        }
      }
      return out;
    }

    $("#mpPaste", body).oninput = (e) => {
      const lines = e.target.value
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .filter((l) => !/^#?\s*id pemesanan/i.test(l) && !/^no\.?\s*pesanan/i.test(l));
      if (lines.length === 0) return;
      let cols = lines[0].split(/\t|\s{2,}/).map((c) => c.trim());
      if (cols.length >= 6 && /^\d{1,4}$/.test(cols[0])) {
        cols = cols.slice(1);
      }
      if (cols.length < 4) return;
      const toNum = (s) => parseInt(String(s || "").replace(/,\d{1,2}$/, "").replace(/[^0-9]/g, ""), 10) || "";
      const orderId = cols[0];
      const gross = cols.length >= 5 ? toNum(cols[3]) : toNum(cols[2]);
      const payout = cols.length >= 5 ? toNum(cols[4]) : toNum(cols[3]);

      form.querySelector("[name=external_order_id]").value = orderId;
      form.querySelector("[name=payment_method]").value = /cod|bayar di tempat/i.test(cols[1]) ? "COD" : "ONLINE_PAYMENT";

      const platRaw = (cols[6] || "").trim();
      let marketplace = /^\d{15,20}$/.test(orderId) ? "Tiktok Shop" : "Shopee";
      if (platRaw) {
        if (/shopee/i.test(platRaw)) marketplace = "Shopee";
        else if (/tiktok|tokopedia/i.test(platRaw)) marketplace = "Tiktok Shop";
        else marketplace = "Marketplace Lainnya";
      }
      form.querySelector("[name=marketplace]").value = marketplace;
      form.querySelector("[name=gross_amount]").value = gross;
      form.querySelector("[name=estimated_net_payout]").value = payout;

      const parsedItems = cols.length >= 6 ? parseMpSkuText(cols[5], Number(gross || 0)) : [];
      if (parsedItems.length > 0) {
        varSel.value = "manual";
        mpItems = parsedItems;
        mpItemsDirty = true;
        renderMpItems();
      } else {
        varSel.value = "auto";
        mpItemsDirty = false;
      }
      updateMpPreview();
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      withBtn($("#btnSaveMp", body), async () => {
        const d = readForm(form);
        // Kirim SKU hasil deteksi (auto) atau tabel manual -> HPP presisi, bukan tebakan server
        const detected = (mpItemsDirty || d.kemasan_varian === "manual")
          ? mpItems.filter((it) => it.sku_code && Number(it.qty) > 0)
          : inferPreviewItems(Number(d.gross_amount || 0), d.kemasan_varian);
        const payload = {
          ...d,
          customer_name: `Pembeli ${d.marketplace} #${String(d.external_order_id).slice(-6)}`,
          ...(detected && detected.length > 0 ? { items: detected } : {})
        };
        await api("/orders", { method: "POST", body: payload });
        toast("Pesanan marketplace tersimpan (HPP presisi terhitung).");
        const keepMode = varSel.value;
        form.reset();
        form.querySelector("[name=order_date]").value = today();
        varSel.value = keepMode;
        $("#mpPaste", body).value = "";
        mpItems = [{ sku_code: skuMap.PEDAS_500G ? "PEDAS_500G" : (skus[0]?.sku_code || "PEDAS_250G"), qty: 1, bonus_type: "REGULAR" }];
        mpItemsDirty = false;
        renderMpItems();
        updateMpPreview();
        if (reloadContextListFn) await reloadContextListFn();
      }, "Menyimpan...").catch(() => {});
    };
  }

  // ---------- 4. KIRIM WA MANUAL ----------
  function resolveDriveThumb(url) {
    const m = String(url || "").match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (m) return { direct: `https://lh3.googleusercontent.com/d/${m[1]}`, fallback: `https://drive.google.com/thumbnail?id=${m[1]}&sz=w500` };
    return { direct: url, fallback: url };
  }

  function renderWaManual(body) {
    const presets = state.bootstrap.settings?.wa_manual_presets || { images: [], templates: [] };
    const images = presets.images || [];
    const templates = presets.templates || [];
    let selectedImgUrl = "";

    body.innerHTML = `
      <form id="formWaSend" class="card panel">
        <div class="section-title" style="margin-top:0">
          <span>💬 Kirim Pesan WhatsApp Manual</span>
          <span class="hint">Atur gambar &amp; template di <b>Master &amp; Pengaturan → Template WA &amp; Gambar</b></span>
        </div>

        <div class="grid g-2" style="align-items:start">
          <div>
            <div class="form-step">
              <div class="step-head">
                <span class="step-title"><span class="step-num">1</span> Pilih Lampiran Gambar (Opsional)</span>
                <button type="button" class="icon-btn hidden" id="btnClearWaImg" style="color:var(--coral)">✕ Batal Pilih</button>
              </div>
              <div class="wa-img-grid" id="waImgGallery">
                ${images.map((im, idx) => {
                  const t = resolveDriveThumb(im.url);
                  return `<div class="wa-img-card" data-img-idx="${idx}" data-url="${esc(im.url)}">
                    <span class="wa-img-badge">✓ Dipilih</span>
                    <div class="wa-img-thumb">
                      <img src="${esc(t.direct)}" alt="${esc(im.label)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.onerror=null;this.src='${esc(t.fallback)}';" />
                    </div>
                    <div class="wa-img-label">${esc(im.label)}</div>
                    <a href="${esc(im.url)}" target="_blank" rel="noopener noreferrer" class="hint" onclick="event.stopPropagation()">Buka link ↗</a>
                  </div>`;
                }).join("") || `<div class="hint">Belum ada gambar diatur di Master &amp; Pengaturan.</div>`}
              </div>
            </div>

            <div class="form-step" style="margin-bottom:0">
              <div class="step-head"><span class="step-title"><span class="step-num">2</span> Template Pesan</span></div>
              ${templates.length ? `<div class="tpl-chips" id="waTplChips" style="margin-bottom:0">
                ${templates.map((tp, idx) => `<button type="button" class="tpl-chip" data-tpl="${idx}">✨ ${esc(tp.label)}</button>`).join("")}
              </div>` : `<div class="hint">Belum ada template teks diatur di Master &amp; Pengaturan.</div>`}
            </div>
          </div>

          <div>
            <div class="form-step">
              <div class="step-head"><span class="step-title"><span class="step-num">3</span> Nomor Tujuan</span></div>
              <input name="whatsapp" placeholder="Contoh: 081234567890 atau 6281234567890" required />
            </div>

            <div class="form-step">
              <div class="step-head"><span class="step-title"><span class="step-num">4</span> Teks Pesan</span></div>
              <textarea name="message" id="waManualMsg" rows="8" required placeholder="Klik template di sebelah kiri atau tulis pesan WhatsApp di sini..."></textarea>
            </div>

            <div style="display:flex;justify-content:flex-end">
              <button type="submit" class="btn btn-primary btn-block btn-shimmer" id="btnSendWa" style="padding:12px 22px">📲 Kirim Pesan WhatsApp</button>
            </div>
            <div id="waSendRes" style="margin-top:12px"></div>
          </div>
        </div>
      </form>`;

    const clearImgBtn = $("#btnClearWaImg", body);
    const updateImgSelection = (card) => {
      const wasSelected = card && card.classList.contains("selected");
      $$(".wa-img-card", body).forEach((c) => c.classList.remove("selected"));
      if (card && !wasSelected) {
        card.classList.add("selected");
        selectedImgUrl = card.dataset.url || "";
        clearImgBtn.classList.remove("hidden");
      } else {
        selectedImgUrl = "";
        clearImgBtn.classList.add("hidden");
      }
    };
    $$(".wa-img-card", body).forEach((c) => c.onclick = () => updateImgSelection(c));
    clearImgBtn.onclick = () => updateImgSelection(null);

    $$("[data-tpl]", body).forEach((btn) => btn.onclick = () => {
      $$("[data-tpl]", body).forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const msgEl = $("#waManualMsg", body);
      msgEl.value = templates[Number(btn.dataset.tpl)]?.text || "";
      msgEl.focus();
    });

    $("#formWaSend", body).onsubmit = (e) => {
      e.preventDefault();
      withBtn($("#btnSendWa", body), async () => {
        const d = readForm(e.target);
        const r = await api("/wa/send-manual", { method: "POST", body: { whatsapp: d.whatsapp, message: d.message, imageUrl: selectedImgUrl } });
        if (r.mode === "wa_deeplink") {
          $("#waSendRes", body).innerHTML = `<div class="success-box">${esc(r.message)} <a href="${esc(r.waLink)}" target="_blank"><b>Buka WhatsApp ↗</b></a></div>`;
        } else if (r.mode === "n8n_webhook") {
          toast("Pesan WhatsApp berhasil dikirim ke Webhook!");
          $("#waSendRes", body).innerHTML = `<div class="success-box">✅ <b>Terkirim ke Webhook:</b> Pesan untuk <code>${esc(r.phone)}</code> berhasil dikirim.${r.webhookResponse ? `<br><span class="hint">Respons: ${esc(r.webhookResponse)}</span>` : ""}</div>`;
        } else {
          toast("Pesan WhatsApp berhasil dikirim!");
          $("#waSendRes", body).innerHTML = `<div class="success-box">✅ Terkirim ke <code>${esc(r.phone)}</code>${r.webhookResponse ? `<br><span class="hint">Webhook n8n: ${esc(r.webhookResponse)}</span>` : ""}</div>`;
        }
        if (reloadContextListFn) await reloadContextListFn();
      }).catch(() => {});
    };
  }

  // ---------- 5. INPUT PAKET RETURN (RTS) — CARI DB & INPUT MANDIRI SHOPEE/TIKTOK ----------
  function renderRtsInput(body) {
    const basePacking = Number(state.bootstrap.settings?.operational_costs?.base_packing_per_order ?? 1500);
    const skus = state.bootstrap.skus || [];
    const ref500 = skus.find((s) => s.pack_size === "500g") || skus[0];
    const hppPerKgEst = ref500 && Number(ref500.weight_kg) > 0 && Number(ref500.hpp_product) > 0
      ? Math.round(Number(ref500.hpp_product) / Number(ref500.weight_kg))
      : 28000;

    let rtsMode = "search"; // "search" | "manual"
    let selectedOrder = null;
    let searchTimer = null;

    const COURIERS = ["", "SPX", "J&T", "JNE", "IDEXPRESS", "SICEPAT", "AnterAja", "Ninja", "POSind", "Lion Parcel", "SAP", "Tiki", "Lainnya"];
    const AGGREGATORS = ["Shopee", "Tiktok", "Mengantar", "KiriminAja", "KomShip", "Lincah", "Lainnya"];
    const QUICK_REASONS = [
      "Gagal kirim / Penerima tidak di tempat",
      "Ditolak pembeli (COD)",
      "Alamat tidak lengkap / No. tidak aktif",
      "Kemasan rusak / Komplain pembeli"
    ];

    body.innerHTML = `
      <form id="formRtsNew" class="card panel">
        <div class="section-title" style="margin-top:0">
          <span>📦 Input Paket Return (RTS) Berbasis Kerugian Riil</span>
          <div class="segmented" id="rtsModeSwitch">
            <button type="button" data-rts-mode="search" class="active">🔍 Cari di Database</button>
            <button type="button" data-rts-mode="manual">➕ Input Manual (Belum di DB)</button>
          </div>
        </div>

        <div class="grid g-2" style="align-items:start">
          <!-- KIRI: Pencarian DB atau Input Identitas Paket Shopee/TikTok/WA -->
          <div>
            <div class="form-step" id="rtsSearchStep">
              <div class="step-head"><span class="step-title"><span class="step-num">1</span> Cari Pesanan (ID Shopee/TikTok, Resi, WA, atau Nama)</span></div>
              <div style="display:flex;gap:8px;align-items:center">
                <input id="rtsUnifiedQuery" placeholder="Tempel ID Pesanan Shopee/TikTok, No. Resi, No. WA, atau Nama..." autocomplete="off" />
                <button type="button" class="btn btn-secondary" id="btnRtsSearchNow" style="white-space:nowrap">🔍 Cari</button>
              </div>
              <div id="rtsSearchResults" style="margin-top:12px">
                <div class="hint">Ketik minimal 2 karakter (ID Pesanan, Resi, WA, atau Nama). Jika belum ada di database, bisa langsung klik <b>Input Manual</b>.</div>
              </div>
            </div>

            <div class="form-step hidden" id="rtsLinkedBox" style="border-color:rgba(47,168,164,.45)">
              <div class="step-head">
                <span class="step-title"><span class="step-num">2</span> Pesanan Ditandai Return (RTS)</span>
                <button type="button" class="icon-btn" id="btnClearRtsOrder" style="color:var(--coral)">✕ Ganti</button>
              </div>
              <div id="rtsSelectedInfo" class="success-box" style="margin:0"></div>
            </div>

            <div class="form-step hidden" id="rtsManualStep">
              <div class="step-head">
                <span class="step-title"><span class="step-num">1</span> Identitas Paket Return (Belum Ada di DB)</span>
                <span class="badge b-est">Standalone</span>
              </div>
              <label style="margin-bottom:6px">Pilih Channel Penjualan Cepat</label>
              <div class="tpl-chips" id="rtsChannelChips" style="margin-bottom:12px">
                <button type="button" class="tpl-chip active" data-rts-ch="SHOPEE">🛒 Shopee</button>
                <button type="button" class="tpl-chip" data-rts-ch="TIKTOK">🎵 TikTok Shop</button>
                <button type="button" class="tpl-chip" data-rts-ch="WA_COD">💬 WA COD</button>
                <button type="button" class="tpl-chip" data-rts-ch="WA_TF">🏦 WA Transfer</button>
                <button type="button" class="tpl-chip" data-rts-ch="OTHER">🏪 Lainnya</button>
              </div>
              <input type="hidden" name="channel_code" id="rtsChannelInput" value="SHOPEE" />
              <div class="form-grid">
                <div class="full">
                  <label>ID Pesanan / No. Resi (Shopee / TikTok / Ekspedisi)</label>
                  <input name="external_order_id" id="rtsExtId" placeholder="Contoh: 261228ABC123 atau 579812345678901234" />
                </div>
                <div>
                  <label>Penyedia / Platform</label>
                  <select name="aggregator" id="rtsAggSelect">
                    ${AGGREGATORS.map((a) => `<option value="${a}" ${a === "Shopee" ? "selected" : ""}>${a}</option>`).join("")}
                  </select>
                </div>
                <div>
                  <label>Kurir Ekspedisi</label>
                  <select name="courier" id="rtsCourierSelect">
                    ${COURIERS.map((c) => `<option value="${c}" ${c === "SPX" ? "selected" : ""}>${c || "Pilih Kurir..."}</option>`).join("")}
                  </select>
                </div>
                <div><label>Nama Pelanggan <span class="hint" style="text-transform:none">(opsional utk MP)</span></label><input name="customer_name" id="rtsCustName" placeholder="Otomatis jika kosong" /></div>
                <div><label>No. WhatsApp <span class="hint" style="text-transform:none">(opsional)</span></label><input name="customer_wa" id="rtsCustWa" placeholder="08... (kosongkan utk MP)" /></div>
                <div><label>Berat Paket (Kg)</label><input type="number" step="0.05" min="0" name="weight_kg" id="rtsWeightKg" value="0.5" /></div>
                <div><label>Lost Omzet (Info, Rp)</label><input type="number" min="0" name="lost_gross_omzet" id="rtsLostOmzet" value="0" placeholder="Harga jual paket" /></div>
              </div>
            </div>
          </div>

          <!-- KANAN: Rincian Kerugian Riil & Simpan -->
          <div>
            <div class="form-step">
              <div class="step-head"><span class="step-title"><span class="step-num">2</span> Rincian Kerugian Riil RTS</span></div>
              <div class="form-grid">
                <div><label>Tanggal Return</label><input type="date" name="return_date" value="${today()}" required /></div>
                <div><label>Ongkir Pergi Hangus (Rp)</label><input type="number" min="0" name="outbound_shipping_loss" value="0" required /></div>
                <div><label>Ongkir Retur (Rp)</label><input type="number" min="0" name="return_shipping_loss" value="0" required /></div>
                <div><label>Biaya Packing Rusak (Rp)</label><input type="number" min="0" name="damaged_packing_loss" value="${basePacking}" required /></div>
                <div class="full">
                  <label class="conn-check" style="margin-top:2px">
                    <input type="checkbox" name="is_restocked" id="rtsRestockCheck" checked />
                    <span>Produk masih layak jual ulang (Restock — HPP produk tidak hangus)</span>
                  </label>
                </div>
                <div class="full hidden" id="rtsHppLossWrap">
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
                    <label style="margin:0">HPP Produk Rusak / Tidak Layak Jual (Rp)</label>
                    <button type="button" class="link-chip" id="btnEstHppLoss" style="padding:2px 8px;font-size:11px">⚡ Estimasi dari Berat</button>
                  </div>
                  <input type="number" min="0" name="damaged_product_hpp_loss" id="rtsHppLossInput" value="0" />
                </div>
                <div class="full">
                  <label>Keterangan Evaluasi Return</label>
                  <div class="tpl-chips" style="margin-bottom:8px">
                    ${QUICK_REASONS.map((rsn) => `<button type="button" class="tpl-chip" data-rts-reason="${esc(rsn)}" style="padding:4px 10px;font-size:11px">${esc(rsn)}</button>`).join("")}
                  </div>
                  <textarea name="notes" id="rtsNotes" rows="2" placeholder="Alasan paket retur / evaluasi kurir..." required></textarea>
                </div>
              </div>
            </div>

            <div class="calc-box calc-box-pro" style="margin-top:0;margin-bottom:14px">
              <div><span>Total Kerugian Kas Riil</span><b class="neg" id="rtsRealLossPreview">${rp(basePacking)}</b></div>
              <div><span>Mode Penyimpanan</span><b id="rtsReadyStatus" class="neg">Menunggu Pilih Order</b></div>
            </div>

            <button type="submit" class="btn btn-primary btn-block btn-shimmer" id="btnSaveRts" disabled style="padding:12px 22px">💾 Simpan Paket Return</button>
          </div>
        </div>
      </form>`;

    const form = $("#formRtsNew", body);
    const qInput = $("#rtsUnifiedQuery", body);
    const resBox = $("#rtsSearchResults", body);
    const searchStep = $("#rtsSearchStep", body);
    const linkedBox = $("#rtsLinkedBox", body);
    const manualStep = $("#rtsManualStep", body);
    const selInfo = $("#rtsSelectedInfo", body);
    const clearBtn = $("#btnClearRtsOrder", body);
    const saveBtn = $("#btnSaveRts", body);
    const restockCheck = $("#rtsRestockCheck", body);
    const hppWrap = $("#rtsHppLossWrap", body);
    const hppInput = $("#rtsHppLossInput", body);
    const channelInput = $("#rtsChannelInput", body);
    const extIdInput = $("#rtsExtId", body);
    const aggSel = $("#rtsAggSelect", body);
    const courierSel = $("#rtsCourierSelect", body);

    const updateLossPreview = () => {
      const d = readForm(form);
      const isRestocked = Boolean(restockCheck.checked);
      hppWrap.classList.toggle("hidden", isRestocked);
      const hppLoss = isRestocked ? 0 : Math.max(0, Number(d.damaged_product_hpp_loss || 0));
      const total = Math.max(0, Number(d.outbound_shipping_loss || 0))
        + Math.max(0, Number(d.return_shipping_loss || 0))
        + Math.max(0, Number(d.damaged_packing_loss || 0))
        + hppLoss;
      $("#rtsRealLossPreview", body).textContent = rp(total);
    };

    const applyChannelPreset = (ch, resetCosts = true) => {
      channelInput.value = ch;
      $$("[data-rts-ch]", body).forEach((b) => b.classList.toggle("active", b.dataset.rtsCh === ch));
      if (ch === "SHOPEE") {
        aggSel.value = "Shopee";
        courierSel.value = "SPX";
        if (resetCosts) {
          form.querySelector("[name=outbound_shipping_loss]").value = 0;
          form.querySelector("[name=return_shipping_loss]").value = 0;
          form.querySelector("[name=damaged_packing_loss]").value = basePacking;
        }
      } else if (ch === "TIKTOK") {
        aggSel.value = "Tiktok";
        courierSel.value = "J&T";
        if (resetCosts) {
          form.querySelector("[name=outbound_shipping_loss]").value = 0;
          form.querySelector("[name=return_shipping_loss]").value = 0;
          form.querySelector("[name=damaged_packing_loss]").value = basePacking;
        }
      } else if (ch === "WA_COD" || ch === "WA_TF") {
        aggSel.value = "Mengantar";
        courierSel.value = "J&T";
        if (resetCosts) {
          form.querySelector("[name=damaged_packing_loss]").value = basePacking;
        }
      } else {
        aggSel.value = "Lainnya";
        courierSel.value = "Lainnya";
      }
      updateLossPreview();
    };

    const setMode = (mode) => {
      rtsMode = mode;
      $$("[data-rts-mode]", body).forEach((b) => b.classList.toggle("active", b.dataset.rtsMode === mode));
      if (mode === "manual") {
        selectedOrder = null;
        searchStep.classList.add("hidden");
        linkedBox.classList.add("hidden");
        manualStep.classList.remove("hidden");
        saveBtn.disabled = false;
        $("#rtsReadyStatus", body).textContent = "Standalone (Belum di DB) ✔";
        $("#rtsReadyStatus", body).className = "pos";
      } else {
        manualStep.classList.add("hidden");
        searchStep.classList.remove("hidden");
        linkedBox.classList.toggle("hidden", !selectedOrder);
        saveBtn.disabled = !selectedOrder;
        $("#rtsReadyStatus", body).textContent = selectedOrder ? "Terkait Order DB ✔" : "Menunggu Pilih Order";
        $("#rtsReadyStatus", body).className = selectedOrder ? "pos" : "neg";
      }
      updateLossPreview();
    };

    const switchToManualWithQuery = (rawQuery = "") => {
      const q = String(rawQuery || "").trim();
      setMode("manual");
      if (q) {
        if (/^\d{15,20}$/.test(q)) {
          extIdInput.value = q;
          applyChannelPreset("TIKTOK", true);
        } else if (/^0?8\d{7,}$|^628\d{7,}$/.test(q.replace(/[^0-9]/g, "")) && q.replace(/[^0-9]/g, "").length <= 14) {
          $("#rtsCustWa", body).value = q;
          applyChannelPreset("WA_COD", true);
        } else if (/[0-9]/.test(q) && !/\s/.test(q)) {
          extIdInput.value = q;
          applyChannelPreset("SHOPEE", true);
        } else {
          $("#rtsCustName", body).value = q;
          applyChannelPreset("SHOPEE", true);
        }
      } else {
        applyChannelPreset(channelInput.value || "SHOPEE", true);
      }
      extIdInput.focus();
    };

    const setSelectedOrder = (o) => {
      selectedOrder = o;
      if (o) {
        linkedBox.classList.remove("hidden");
        form.querySelector("[name=lost_gross_omzet]").value = Number(o.gross_amount || 0);
        form.querySelector("[name=outbound_shipping_loss]").value = Number(o.shipping_cost || 0);
        form.querySelector("[name=return_shipping_loss]").value = o.parent_channel === "WHATSAPP"
          ? Math.round(Number(o.shipping_cost || 0) * 0.5)
          : 0;
        form.querySelector("[name=damaged_packing_loss]").value = Number(o.total_packing_cost || basePacking);
        hppInput.value = Math.round(Number(o.total_hpp_product || 0) + Number(o.total_hpp_bonus || 0));
        selInfo.innerHTML = `✅ <b>Ditandai Paket Return (RTS):</b> <code>${esc(o.external_order_id)}</code> · <b>${esc(o.customer_name)}</b> (${esc(CHANNEL_LABEL[o.channel_code] || o.channel_code)} · ${rp(o.gross_amount)})`;
        saveBtn.disabled = false;
        $("#rtsReadyStatus", body).textContent = "Terkait Order DB ✔";
        $("#rtsReadyStatus", body).className = "pos";
      } else {
        linkedBox.classList.add("hidden");
        saveBtn.disabled = rtsMode === "search";
        $("#rtsReadyStatus", body).textContent = "Menunggu Pilih Order";
        $("#rtsReadyStatus", body).className = "neg";
      }
      updateLossPreview();
    };

    const runSearch = async () => {
      const q = qInput.value.trim();
      if (q.length < 2) {
        resBox.innerHTML = `<div class="hint">Ketik minimal 2 karakter (ID Pesanan, Resi, WA, atau Nama).</div>`;
        return;
      }
      resBox.innerHTML = `<div class="hint">🔍 Mencari pesanan "${esc(q)}"...</div>`;
      try {
        const { orders } = await api(`/orders?since=2020-01-01&until=${today()}&search=${encodeURIComponent(q)}`);
        const activeOrders = orders.filter((o) => o.delivery_status !== "RTS" && o.delivery_status !== "CANCELLED");
        if (activeOrders.length === 0) {
          resBox.innerHTML = `
            <div class="error-box" style="margin:0 0 10px">Tidak ditemukan pesanan aktif di database untuk "<b>${esc(q)}</b>".</div>
            <button type="button" class="btn btn-primary btn-block" id="btnJumpRtsManual">➕ Input Manual untuk "${esc(q)}" (Belum Ada di DB)</button>`;
          $("#btnJumpRtsManual", resBox).onclick = () => switchToManualWithQuery(q);
          return;
        }
        resBox.innerHTML = `<div class="mini-list" style="max-height:240px;overflow-y:auto">
          ${activeOrders.slice(0, 10).map((o) => `<div class="mini-row" style="align-items:center;gap:8px;flex-wrap:wrap">
            <div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                ${channelBadge(o.channel_code)}
                <b>${esc(o.external_order_id)}</b>
                <span class="hint">${fmtDate(o.order_date)}</span>
              </div>
              <div class="hint" style="margin-top:3px">${esc(o.customer_name)} ${o.customer_wa ? `(${esc(o.customer_wa)})` : ""} · <b>${rp(o.gross_amount)}</b></div>
            </div>
            <button type="button" class="btn btn-danger" style="padding:6px 10px;font-size:11.5px" data-pick-rts="${o.id}">📦 Tandai RTS</button>
          </div>`).join("")}
        </div>`;
        const oMap = Object.fromEntries(activeOrders.map((o) => [o.id, o]));
        $$("[data-pick-rts]", resBox).forEach((btn) => {
          btn.onclick = () => {
            setSelectedOrder(oMap[btn.dataset.pickRts]);
            toast("Pesanan ditandai RTS! Silakan cek rincian kerugian lalu klik Simpan Paket Return.");
          };
        });
      } catch (err) {
        resBox.innerHTML = `<div class="error-box" style="margin:0">${esc(err.message)}</div>`;
      }
    };

    $$("[data-rts-mode]", body).forEach((b) => b.onclick = () => setMode(b.dataset.rtsMode));
    $$("[data-rts-ch]", body).forEach((b) => b.onclick = () => applyChannelPreset(b.dataset.rtsCh, true));
    $$("[data-rts-reason]", body).forEach((b) => b.onclick = () => {
      $("#rtsNotes", body).value = b.dataset.rtsReason;
      $("#rtsNotes", body).focus();
    });

    extIdInput.oninput = () => {
      const val = extIdInput.value.trim();
      if (/^\d{15,20}$/.test(val) && channelInput.value !== "TIKTOK") {
        applyChannelPreset("TIKTOK", false);
      } else if (/^[A-Z0-9]{12,18}$/i.test(val) && /[A-Z]/i.test(val) && channelInput.value === "TIKTOK") {
        applyChannelPreset("SHOPEE", false);
      }
    };

    $("#btnEstHppLoss", body).onclick = () => {
      if (selectedOrder) {
        hppInput.value = Math.round(Number(selectedOrder.total_hpp_product || 0) + Number(selectedOrder.total_hpp_bonus || 0));
      } else {
        const kg = Number($("#rtsWeightKg", body).value || 0.5);
        hppInput.value = Math.round(kg * hppPerKgEst);
      }
      updateLossPreview();
    };

    qInput.oninput = () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(runSearch, 280);
    };
    $("#btnRtsSearchNow", body).onclick = runSearch;
    clearBtn.onclick = () => setSelectedOrder(null);
    restockCheck.onchange = updateLossPreview;
    form.oninput = updateLossPreview;
    updateLossPreview();

    form.onsubmit = (e) => {
      e.preventDefault();
      withBtn(saveBtn, async () => {
        const d = readForm(form);
        if (rtsMode === "search") {
          if (!selectedOrder) throw new Error("Cari & tandai pesanan terlebih dahulu, atau pindah ke tab 'Input Manual (Belum di DB)'.");
          await api(`/orders/${selectedOrder.id}/mark-rts`, { method: "POST", body: d });
          toast("Paket Return (RTS) terkait order tersimpan ke PostgreSQL & Google Sheets.");
        } else {
          const r = await api("/returns", { method: "POST", body: d });
          toast(r.autoLinked
            ? "ID Pesanan cocok dengan order di DB — otomatis ditautkan & ditandai RTS!"
            : "Paket Return (Belum di DB) tersimpan & langsung terhitung di Profit per Channel.");
        }
        const keepMode = rtsMode;
        const keepCh = channelInput.value || "SHOPEE";
        form.reset();
        form.querySelector("[name=return_date]").value = today();
        form.querySelector("[name=damaged_packing_loss]").value = basePacking;
        form.querySelector("[name=weight_kg]").value = "0.5";
        restockCheck.checked = true;
        setSelectedOrder(null);
        resBox.innerHTML = `<div class="hint">Ketik minimal 2 karakter (ID Pesanan, Resi, WA, atau Nama). Jika belum ada di database, bisa langsung klik <b>Input Manual</b>.</div>`;
        if (keepMode === "manual") {
          setMode("manual");
          applyChannelPreset(keepCh, true);
        }
        if (reloadContextListFn) await reloadContextListFn();
      }, "Menyimpan...").catch(() => {});
    };
  }

  // ---------- 6. REKAP PRODUKSI & PACKING HARIAN (1-KLIK) ----------
  let prodStatus = "ACTIVE";
  let prodChannel = "ALL";
  async function renderProductionSummary(body) {
    const qs = `${rangeQS()}&status=${encodeURIComponent(prodStatus)}&channel=${encodeURIComponent(prodChannel)}`;
    const data = await api(`/reports/production-summary?${qs}`);
    const t = data.totals;
    const ch = data.byChannel;

    body.innerHTML = `
      <div class="card panel" style="margin-bottom:16px">
        <div class="section-title" style="margin-top:0">
          <span>🏭 Rekap Produksi &amp; Packing Harian — <span class="gold">${esc(data.since === data.until ? data.since : `${data.since} s/d ${data.until}`)}</span></span>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-primary btn-shimmer" id="btnCopyProdWa">📋 Copy Teks WA Produksi</button>
            <a class="btn btn-secondary" href="/api/reports/export/production.xlsx?${qs}" target="_blank" style="text-decoration:none">📥 Export Excel</a>
            <button type="button" class="btn btn-secondary" id="btnPrintProd">🖨️ Cetak / PDF</button>
          </div>
        </div>
        <div class="filter-row no-print" style="margin-bottom:0">
          <select id="prodStatusSel">
            <option value="ACTIVE" ${prodStatus === "ACTIVE" ? "selected" : ""}>Semua Order Aktif (Non-RTS/Cancel)</option>
            <option value="PROCESSING" ${prodStatus === "PROCESSING" ? "selected" : ""}>Hanya Belum Dikirim (PROCESSING)</option>
            <option value="DELIVERED" ${prodStatus === "DELIVERED" ? "selected" : ""}>Sudah Terkirim (DELIVERED)</option>
          </select>
          <select id="prodChSel">
            <option value="ALL" ${prodChannel === "ALL" ? "selected" : ""}>Semua Channel</option>
            <option value="WHATSAPP" ${prodChannel === "WHATSAPP" ? "selected" : ""}>WhatsApp</option>
            <option value="MARKETPLACE" ${prodChannel === "MARKETPLACE" ? "selected" : ""}>Semua Marketplace</option>
            <option value="SHOPEE" ${prodChannel === "SHOPEE" ? "selected" : ""}>Shopee</option>
            <option value="TIKTOK" ${prodChannel === "TIKTOK" ? "selected" : ""}>TikTok Shop</option>
          </select>
          <span class="hint">WA: <b>${ch.WHATSAPP.orders}</b> pkt · Shopee: <b>${ch.SHOPEE.orders}</b> pkt · TikTok: <b>${ch.TIKTOK.orders}</b> pkt · Lainnya: <b>${ch.OTHER.orders}</b> pkt</span>
        </div>
      </div>

      <div class="grid g-4" style="margin-bottom:16px">
        <div class="card kpi">
          <div class="kpi-label">📦 Total Paket / Resi</div>
          <div class="kpi-value gold">${t.totalOrders}</div>
          <div class="kpi-sub">Paket siap dipacking</div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">🌶️ Total Bungkus Reguler</div>
          <div class="kpi-value pos">${t.totalRegularPacks} bks</div>
          <div class="kpi-sub">Dari seluruh varian rasa</div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">🎁 Bonus &amp; ⚠️ NG</div>
          <div class="kpi-value">${t.totalBonusPacks + t.totalNgPacks} bks</div>
          <div class="kpi-sub">Bonus: ${t.totalBonusPacks} · NG: ${t.totalNgPacks}</div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">⚖️ Total Berat Produksi</div>
          <div class="kpi-value" style="color:var(--blue)">${t.totalWeightKg} kg</div>
          <div class="kpi-sub">Total ${t.totalAllPacks} bungkus</div>
        </div>
      </div>

      <div class="card panel" style="margin-bottom:18px;border-left:4px solid var(--teal)">
        <div class="section-title" style="margin-top:0">
          <span>📦 Rekap Kombinasi Paket per Pelanggan (Tim Packing) — <span class="gold">${(data.comboSummary || []).length} jenis kombinasi</span></span>
          <span class="hint">Otomatis mengelompokkan pesanan dengan kombinasi varian &amp; berat yang sama</span>
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>Kombinasi Varian &amp; Qty</th><th>Kategori Paket</th><th>Tipe</th><th class="r">Jumlah Pelanggan</th><th class="r">Total Berat</th><th>Daftar Pelanggan</th></tr></thead>
          <tbody>${(data.comboSummary || []).map((c) => {
            const names = (c.customers || []).map((x) => x.name);
            const shown = names.slice(0, 4).join(", ");
            const more = names.length > 4 ? ` +${names.length - 4} lainnya` : "";
            return `<tr>
              <td class="wrap"><b>${esc(c.combo_label)}</b> <span class="hint">(${esc(c.pack_size_note)})</span></td>
              <td><span class="badge b-ch">${esc(c.package_label)}</span></td>
              <td><span class="badge ${c.is_mixed ? "b-est" : "b-settled"}">${c.is_mixed ? "Campur" : "1 Varian"}</span></td>
              <td class="r pos" style="font-size:14px"><b>${c.customer_count} pelanggan</b></td>
              <td class="r"><b>${c.total_weight_kg} kg</b></td>
              <td class="wrap"><span class="hint">${esc(shown)}${more ? ` <b>${esc(more)}</b>` : ""}</span></td>
            </tr>`;
          }).join("") || `<tr><td colspan="6" style="text-align:center;padding:24px" class="hint">Belum ada kombinasi paket pada filter ini.</td></tr>`}</tbody>
        </table></div>
      </div>

      <div class="grid g-2" style="align-items:start;margin-bottom:18px">
        <div class="card panel">
          <div class="section-title" style="margin-top:0">🌶️ Total Produksi per Varian &amp; Kemasan (Tim Dapur)</div>
          <div class="table-wrap"><table>
            <thead><tr><th>Varian Rasa</th><th>Kemasan</th><th class="r">Reguler</th><th class="r">Bonus</th><th class="r">NG</th><th class="r">Total Bks</th><th class="r">Berat (Kg)</th></tr></thead>
            <tbody>${data.skuSummary.map((s) => `<tr>
              <td><b>${esc(s.variant_name)}</b><br><span class="hint">${esc(s.sku_code)}</span></td>
              <td><span class="badge b-ch">${esc(s.pack_size)}</span></td>
              <td class="r">${s.regular_qty}</td>
              <td class="r">${s.bonus_qty || "—"}</td>
              <td class="r">${s.ng_qty || "—"}</td>
              <td class="r pos"><b>${s.total_qty} bks</b></td>
              <td class="r"><b>${s.total_weight_kg} kg</b></td>
            </tr>`).join("") || `<tr><td colspan="7" style="text-align:center;padding:24px" class="hint">Belum ada pesanan pada filter ini.</td></tr>`}</tbody>
          </table></div>
        </div>

        <div class="card panel no-print">
          <div class="section-title" style="margin-top:0">💬 Preview Teks WA untuk Grup Produksi / Gudang</div>
          <textarea id="prodWaPreview" rows="11" readonly class="mono" style="font-size:12px;background:var(--sub)">${esc(data.whatsappText)}</textarea>
          <p class="hint" style="margin-top:8px">Klik <b>📋 Copy Teks WA Produksi</b> di atas untuk langsung menempelkan rekap ke grup WhatsApp dapur/packing.</p>
        </div>
      </div>

      <div class="card panel">
        <div class="section-title" style="margin-top:0">📋 Packing List per Pesanan (${data.packingList.length} paket)</div>
        <div class="table-wrap"><table>
          <thead><tr><th>Tanggal</th><th>ID Pesanan</th><th>Channel</th><th>Pelanggan</th><th>Aggregator / Kurir</th><th>Rincian Item</th><th class="r">Bungkus</th><th class="r">Berat</th><th>Status</th></tr></thead>
          <tbody>${data.packingList.map((p) => `<tr>
            <td>${esc(p.order_date)}</td>
            <td><b>${esc(p.external_order_id)}</b></td>
            <td>${channelBadge(p.channel_code)}</td>
            <td class="wrap"><b>${esc(p.customer_name)}</b>${p.customer_wa ? `<br><span class="hint">${esc(p.customer_wa)}</span>` : ""}</td>
            <td>${esc(p.aggregator || "—")}${p.courier ? ` / ${esc(p.courier)}` : ""}</td>
            <td class="wrap">${esc(p.items_summary)}</td>
            <td class="r"><b>${p.total_packs}</b></td>
            <td class="r">${p.total_weight_kg} kg</td>
            <td>${delivBadge(p.delivery_status)}</td>
          </tr>`).join("") || `<tr><td colspan="9" style="text-align:center;padding:24px" class="hint">Belum ada paket untuk dipacking.</td></tr>`}</tbody>
        </table></div>
      </div>`;

    $("#prodStatusSel", body).onchange = (e) => { prodStatus = e.target.value; renderProductionSummary(body); };
    $("#prodChSel", body).onchange = (e) => { prodChannel = e.target.value; renderProductionSummary(body); };
    $("#btnPrintProd", body).onclick = () => window.print();
    $("#btnCopyProdWa", body).onclick = () => {
      navigator.clipboard?.writeText(data.whatsappText || "").then(() => {
        toast("Rekap Produksi WA disalin ke clipboard! Siap paste ke grup gudang.");
      }).catch(() => {
        const ta = $("#prodWaPreview", body);
        if (ta) { ta.select(); document.execCommand("copy"); toast("Rekap Produksi WA disalin."); }
      });
    };
  }
})();
