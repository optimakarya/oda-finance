/**
 * Production & Packing Summary + Multi-Sheet Excel (.xlsx) Export Service
 */
const XLSX = require("xlsx");
const { query } = require("../db/pool");
const { computePnlWithComparisonAndTargets, getActiveSkus } = require("./profitService");

function fmtDateYmd(v) {
  if (!v) return "";
  if (v instanceof Date) return v.toISOString().split("T")[0];
  return String(v).slice(0, 10);
}

/**
 * Computes daily/period Production & Packing Summary grouped by SKU/Variant/Pack Size
 * and per-order packing list (excluding CANCELLED & RTS by default).
 */
async function computeProductionSummary({ since, until, channel = "ALL", status = "ACTIVE" }) {
  const skus = await getActiveSkus();
  const skuMap = Object.fromEntries(skus.map((s) => [s.sku_code, s]));

  const params = [since, until];
  let sql = `SELECT * FROM orders WHERE order_date >= $1 AND order_date <= $2`;

  if (status === "PROCESSING") {
    sql += ` AND delivery_status = 'PROCESSING'`;
  } else if (status === "DELIVERED") {
    sql += ` AND delivery_status = 'DELIVERED'`;
  } else {
    sql += ` AND delivery_status NOT IN ('CANCELLED', 'RTS') AND finance_status <> 'VOID'`;
  }

  if (channel === "MARKETPLACE") {
    sql += ` AND parent_channel IN ('SHOPEE', 'TIKTOK', 'OTHER')`;
  } else if (channel && channel !== "ALL") {
    params.push(channel);
    sql += ` AND (parent_channel = $${params.length} OR channel_code = $${params.length})`;
  }

  sql += ` ORDER BY order_date DESC, created_at DESC LIMIT 2000`;
  const orders = (await query(sql, params)).rows;

  const bySku = new Map();
  const byCombo = new Map();
  const byChannel = {
    WHATSAPP: { label: "WhatsApp", orders: 0, packs: 0, weightKg: 0 },
    SHOPEE: { label: "Shopee", orders: 0, packs: 0, weightKg: 0 },
    TIKTOK: { label: "TikTok Shop", orders: 0, packs: 0, weightKg: 0 },
    OTHER: { label: "Lainnya", orders: 0, packs: 0, weightKg: 0 }
  };

  let totalRegularPacks = 0;
  let totalBonusPacks = 0;
  let totalNgPacks = 0;
  let totalWeightKg = 0;
  const packingList = [];

  for (const o of orders) {
    let items = [];
    try {
      items = Array.isArray(o.items_json) ? o.items_json : JSON.parse(o.items_json || "[]");
    } catch (_) {
      items = [];
    }

    const chKey = byChannel[o.parent_channel] ? o.parent_channel : "OTHER";
    byChannel[chKey].orders += 1;

    let orderPacks = 0;
    let orderKg = 0;
    const mergedOrderItems = new Map();

    for (const it of items) {
      const qty = Math.max(1, parseInt(it.qty, 10) || 1);
      const code = String(it.sku_code || "UNKNOWN").toUpperCase();
      const sku = skuMap[code];
      const variantName = sku?.variant_name || it.item_label || code;
      const packSize = sku?.pack_size || (code.includes("500G") ? "500g" : code.includes("250G") ? "250g" : code.includes("100G") ? "100g" : "-");
      const unitKg = Number(sku?.weight_kg ?? it.weight_kg_unit ?? 0.5);
      const bonusType = String(it.bonus_type || (it.is_bonus_or_ng ? "BONUS" : "REGULAR")).toUpperCase();
      const kg = Number((qty * unitKg).toFixed(3));

      if (!bySku.has(code)) {
        bySku.set(code, {
          sku_code: code,
          variant_name: variantName,
          pack_size: packSize,
          weight_kg_unit: unitKg,
          regular_qty: 0,
          bonus_qty: 0,
          ng_qty: 0,
          total_qty: 0,
          total_weight_kg: 0
        });
      }
      const agg = bySku.get(code);
      if (bonusType === "BONUS") {
        agg.bonus_qty += qty;
        totalBonusPacks += qty;
      } else if (bonusType === "NG") {
        agg.ng_qty += qty;
        totalNgPacks += qty;
      } else {
        agg.regular_qty += qty;
        totalRegularPacks += qty;
      }
      agg.total_qty += qty;
      agg.total_weight_kg = Number((agg.total_weight_kg + kg).toFixed(2));
      orderPacks += qty;
      orderKg += kg;

      // Merge identical SKU + bonusType within the same order for canonical combination grouping
      const itemKey = `${code}::${bonusType}`;
      if (!mergedOrderItems.has(itemKey)) {
        mergedOrderItems.set(itemKey, {
          sku_code: code,
          variant_name: variantName,
          pack_size: packSize,
          weight_kg_unit: unitKg,
          bonus_type: bonusType,
          qty: 0
        });
      }
      mergedOrderItems.get(itemKey).qty += qty;
    }

    const finalOrderKg = Number((orderKg || Number(o.total_weight_kg || 0)).toFixed(2));
    byChannel[chKey].packs += orderPacks;
    byChannel[chKey].weightKg = Number((byChannel[chKey].weightKg + finalOrderKg).toFixed(2));
    totalWeightKg = Number((totalWeightKg + finalOrderKg).toFixed(2));

    // Build canonical combination signature for this customer's order
    const bonusRank = { REGULAR: 0, BONUS: 1, NG: 2 };
    const canonicalParts = Array.from(mergedOrderItems.values()).sort((a, b) =>
      (bonusRank[a.bonus_type] ?? 9) - (bonusRank[b.bonus_type] ?? 9) ||
      b.weight_kg_unit - a.weight_kg_unit ||
      a.variant_name.localeCompare(b.variant_name)
    );

    if (canonicalParts.length > 0) {
      const comboKey = canonicalParts.map((p) => `${p.sku_code}:${p.bonus_type}:${p.qty}`).join("|");
      const allSame500g = canonicalParts.every((p) => p.pack_size === "500g");
      const labelParts = canonicalParts.map((p) => {
        const sizeTag = allSame500g ? "" : ` (${p.pack_size})`;
        const bonusTag = p.bonus_type === "BONUS" ? " [Bonus]" : p.bonus_type === "NG" ? " [NG]" : "";
        return `${p.qty} ${p.variant_name}${sizeTag}${bonusTag}`;
      });
      const comboLabel = labelParts.length === 2
        ? `${labelParts[0]} dan ${labelParts[1]}`
        : labelParts.join(" + ");
      const kgLabel = Number.isInteger(finalOrderKg) ? `${finalOrderKg}` : String(finalOrderKg).replace(".", ",");
      const packSizeNote = allSame500g ? "500g" : [...new Set(canonicalParts.map((p) => p.pack_size))].join("/");

      if (!byCombo.has(comboKey)) {
        byCombo.set(comboKey, {
          combo_key: comboKey,
          combo_label: comboLabel,
          pack_size_note: packSizeNote,
          weight_kg: finalOrderKg,
          package_label: `Paket ${kgLabel} Kg`,
          is_mixed: canonicalParts.length > 1,
          packs_per_order: orderPacks,
          customer_count: 0,
          total_weight_kg: 0,
          customers: []
        });
      }
      const cAgg = byCombo.get(comboKey);
      cAgg.customer_count += 1;
      cAgg.total_weight_kg = Number((cAgg.total_weight_kg + finalOrderKg).toFixed(2));
      cAgg.customers.push({
        name: o.customer_name || "-",
        external_order_id: o.external_order_id,
        channel_code: o.channel_code
      });
    }

    packingList.push({
      id: o.id,
      order_date: fmtDateYmd(o.order_date),
      external_order_id: o.external_order_id,
      channel_code: o.channel_code,
      parent_channel: o.parent_channel,
      customer_name: o.customer_name,
      customer_wa: o.customer_wa || "",
      aggregator: o.aggregator || "",
      courier: o.courier || "",
      delivery_status: o.delivery_status,
      items_summary: o.items_summary || "-",
      total_packs: orderPacks,
      total_weight_kg: finalOrderKg,
      notes: o.notes || ""
    });
  }

  const skuSummary = Array.from(bySku.values()).sort((a, b) =>
    a.variant_name.localeCompare(b.variant_name) || b.weight_kg_unit - a.weight_kg_unit
  );

  const comboSummary = Array.from(byCombo.values()).sort((a, b) =>
    b.customer_count - a.customer_count || a.weight_kg - b.weight_kg || a.combo_label.localeCompare(b.combo_label)
  );

  // Build ready-to-paste WhatsApp text for Kitchen / Packing Team
  const periodLabel = since === until ? since : `${since} s/d ${until}`;
  const lines = [
    `📦 *REKAP PRODUKSI & PACKING — ${periodLabel}*`,
    `Total Paket/Resi: *${orders.length} pelanggan* | Total Berat: *${totalWeightKg.toFixed(2)} kg*`,
    ``,
    `📦 *KOMBINASI PAKET (TIM PACKING):*`,
    ...(comboSummary.length
      ? comboSummary.map((c) => `• ${c.combo_label} : *${c.customer_count} pelanggan* (${c.package_label})`)
      : ["• Belum ada paket."]),
    ``,
    `🌶️ *TOTAL PRODUKSI PER VARIAN (DAPUR):*`,
    ...(skuSummary.length
      ? skuSummary.map((s) => {
          const extra = [];
          if (s.bonus_qty > 0) extra.push(`Bonus: ${s.bonus_qty}`);
          if (s.ng_qty > 0) extra.push(`NG: ${s.ng_qty}`);
          return `• *${s.variant_name} (${s.pack_size})*: *${s.total_qty} bks* (${s.total_weight_kg} kg)${extra.length ? ` [${extra.join(", ")}]` : ""}`;
        })
      : ["• Belum ada item."]),
    `--------------------------------`,
    `Reguler: ${totalRegularPacks} bks | Bonus: ${totalBonusPacks} bks | NG: ${totalNgPacks} bks`,
    `Channel: WA (${byChannel.WHATSAPP.orders}), Shopee (${byChannel.SHOPEE.orders}), TikTok (${byChannel.TIKTOK.orders}), Lainnya (${byChannel.OTHER.orders})`
  ];

  return {
    since,
    until,
    channel,
    status,
    totals: {
      totalOrders: orders.length,
      totalRegularPacks,
      totalBonusPacks,
      totalNgPacks,
      totalAllPacks: totalRegularPacks + totalBonusPacks + totalNgPacks,
      totalWeightKg,
      totalComboTypes: comboSummary.length
    },
    byChannel,
    comboSummary,
    skuSummary,
    packingList,
    whatsappText: lines.join("\n")
  };
}

/**
 * Generates multi-sheet Excel (.xlsx) Buffer for Profit per Channel P&L Report
 */
async function buildPnlExcelBuffer({ since, until, mode = "order_date" }) {
  const pnl = await computePnlWithComparisonAndTargets({ since, until, mode });
  const wb = XLSX.utils.book_new();

  // Sheet 1: Waterfall P&L per Channel
  const cols = pnl.channels;
  const rowsDef = [
    ["Jumlah Order Aktif", (c) => c.ordersCount],
    ["Total Berat (Kg)", (c) => c.totalWeightKg],
    ["Paket Return / RTS", (c) => c.rtsCount],
    ["Omzet Kotor (Gross Revenue)", (c) => c.grossOmzet],
    ["(-) Ongkir Ekspedisi", (c) => -c.shippingCost],
    ["(-) Fee COD / Potongan Aplikasi", (c) => -c.platformOrCodFee],
    ["(-) Potongan Lain / Voucher", (c) => -c.otherDeductions],
    ["= Pendapatan Bersih (Net Revenue)", (c) => c.netRevenue],
    ["(-) HPP Produk Terjual", (c) => -c.hppProduct],
    ["(-) HPP Bonus & Barang NG", (c) => -c.hppBonus],
    ["(-) Biaya Packing", (c) => -c.packingCost],
    ["= LABA KOTOR (Gross Profit)", (c) => c.grossProfit],
    ["(-) Biaya Iklan Total (+PPN)", (c) => -c.adSpend],
    ["(-) Kerugian Riil Paket Return (RTS)", (c) => -c.rtsLoss],
    ["(-) Komisi CS / Admin", (c) => -c.commission],
    ["(-) OPEX Khusus Channel", (c) => -c.allocatedOpex],
    ["= PROFIT BERSIH CHANNEL (Net Profit)", (c) => c.channelNetProfit],
    ["Net Profit Margin (%)", (c) => Number(c.netMarginPct.toFixed(2))],
    ["Net ROAS (x)", (c) => (c.netRoas === null ? "-" : Number(c.netRoas.toFixed(2)))]
  ];

  const header = ["Komponen Laporan Laba Rugi", ...cols.map((c) => c.name)];
  const sheet1Data = [
    [`LAPORAN PROFIT PER CHANNEL — ODA FINANCE`],
    [`Periode: ${since} s/d ${until} | Mode: ${mode === "settled_date" ? "Kas Cair (Cash)" : "Tanggal Order (Akrual)"}`],
    [],
    header,
    ...rowsDef.map(([label, fn]) => [label, ...cols.map((c) => fn(c))]),
    [],
    ["(-) Biaya Operasional Umum (OPEX General)", ...cols.slice(0, -1).map(() => ""), -pnl.generalOpex],
    ["= BOTTOM-LINE NET PROFIT PERUSAHAAN", ...cols.slice(0, -1).map(() => ""), pnl.bottomLineNetProfit],
    ["Bottom-Line Margin (%)", ...cols.slice(0, -1).map(() => ""), Number(pnl.bottomLineMarginPct.toFixed(2))]
  ];
  const ws1 = XLSX.utils.aoa_to_sheet(sheet1Data);
  ws1["!cols"] = [{ wch: 38 }, ...cols.map(() => ({ wch: 18 }))];
  XLSX.utils.book_append_sheet(wb, ws1, "Profit per Channel");

  // Sheet 2: Orders in period
  const dateCol = mode === "settled_date" ? "settled_date" : "order_date";
  const ordersRes = await query(
    `SELECT order_date, external_order_id, channel_code, customer_name, customer_wa, payment_method, aggregator,
            items_summary, total_weight_kg, gross_amount, shipping_cost, platform_or_cod_fee,
            estimated_net_payout, actual_net_payout, total_hpp_product, total_hpp_bonus, total_packing_cost,
            delivery_status, finance_status, settled_date
     FROM orders WHERE ${dateCol} >= $1 AND ${dateCol} <= $2 ORDER BY order_date DESC LIMIT 2000`,
    [since, until]
  );
  const orderRows = ordersRes.rows.map((o) => ({
    Tanggal: fmtDateYmd(o.order_date),
    "ID Pesanan": o.external_order_id,
    Channel: o.channel_code,
    Pelanggan: o.customer_name,
    WhatsApp: o.customer_wa || "",
    Metode: o.payment_method,
    Aggregator: o.aggregator || "",
    "Rincian Item": o.items_summary || "",
    "Berat (Kg)": Number(o.total_weight_kg || 0),
    "Omzet Kotor": Number(o.gross_amount || 0),
    Ongkir: Number(o.shipping_cost || 0),
    "Fee COD / MP": Number(o.platform_or_cod_fee || 0),
    "Est. Cair": Number(o.estimated_net_payout || 0),
    "Cair Aktual": o.actual_net_payout !== null ? Number(o.actual_net_payout) : "",
    "HPP Produk": Number(o.total_hpp_product || 0),
    "HPP Bonus/NG": Number(o.total_hpp_bonus || 0),
    Packing: Number(o.total_packing_cost || 0),
    Pengiriman: o.delivery_status,
    Finance: o.finance_status,
    "Tgl Cair": fmtDateYmd(o.settled_date)
  }));
  const ws2 = XLSX.utils.json_to_sheet(orderRows.length ? orderRows : [{ Info: "Tidak ada pesanan pada periode ini." }]);
  XLSX.utils.book_append_sheet(wb, ws2, "Daftar Pesanan");

  // Sheet 3: Ad Spends & OPEX
  const [adsRes, opexRes] = await Promise.all([
    query(`SELECT spend_date, platform, target_channel, placement_detail, campaign_name, raw_spend, tax_pct, total_spend, source_type FROM ad_spends WHERE spend_date >= $1 AND spend_date <= $2 ORDER BY spend_date DESC`, [since, until]),
    query(`SELECT expense_date, category, description, allocated_channel, amount FROM opex_expenses WHERE expense_date >= $1 AND expense_date <= $2 ORDER BY expense_date DESC`, [since, until])
  ]);
  const adRows = adsRes.rows.map((a) => ({
    Tanggal: fmtDateYmd(a.spend_date),
    Platform: a.platform,
    "Target Channel": a.target_channel,
    Penempatan: a.placement_detail || "",
    Campaign: a.campaign_name || "",
    "Spend Awal": Number(a.raw_spend || 0),
    "PPN (%)": Number(a.tax_pct || 0),
    "Total (+PPN)": Number(a.total_spend || 0),
    Sumber: a.source_type
  }));
  const ws3 = XLSX.utils.json_to_sheet(adRows.length ? adRows : [{ Info: "Tidak ada biaya iklan pada periode ini." }]);
  XLSX.utils.book_append_sheet(wb, ws3, "Biaya Iklan");

  const opexRows = opexRes.rows.map((e) => ({
    Tanggal: fmtDateYmd(e.expense_date),
    Kategori: e.category,
    Keterangan: e.description,
    Alokasi: e.allocated_channel,
    Nominal: Number(e.amount || 0)
  }));
  const ws4 = XLSX.utils.json_to_sheet(opexRows.length ? opexRows : [{ Info: "Tidak ada OPEX pada periode ini." }]);
  XLSX.utils.book_append_sheet(wb, ws4, "OPEX Operasional");

  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

/**
 * Generates multi-sheet Excel (.xlsx) Buffer for Production & Packing Summary
 */
async function buildProductionExcelBuffer({ since, until, channel = "ALL", status = "ACTIVE" }) {
  const prod = await computeProductionSummary({ since, until, channel, status });
  const wb = XLSX.utils.book_new();

  const comboRows = (prod.comboSummary || []).map((c) => ({
    "Kombinasi Varian": c.combo_label,
    "Kategori Paket": c.package_label,
    "Tipe Paket": c.is_mixed ? "Campur" : "1 Varian",
    Kemasan: c.pack_size_note,
    "Jumlah Pelanggan": c.customer_count,
    "Total Berat (Kg)": c.total_weight_kg,
    "Daftar Pelanggan": c.customers.map((x) => x.name).join(", ")
  }));
  const wsCombo = XLSX.utils.json_to_sheet(comboRows.length ? comboRows : [{ Info: "Tidak ada kombinasi paket pada periode ini." }]);
  XLSX.utils.book_append_sheet(wb, wsCombo, "Kombinasi Paket");

  const skuRows = prod.skuSummary.map((s) => ({
    "Kode SKU": s.sku_code,
    "Varian Rasa": s.variant_name,
    Kemasan: s.pack_size,
    "Qty Reguler": s.regular_qty,
    "Qty Bonus": s.bonus_qty,
    "Qty NG": s.ng_qty,
    "Total Bungkus": s.total_qty,
    "Total Berat (Kg)": s.total_weight_kg
  }));
  const ws1 = XLSX.utils.json_to_sheet(skuRows.length ? skuRows : [{ Info: "Tidak ada data produksi pada periode ini." }]);
  XLSX.utils.book_append_sheet(wb, ws1, "Rekap Produksi SKU");

  const packRows = prod.packingList.map((p) => ({
    Tanggal: p.order_date,
    "ID Pesanan": p.external_order_id,
    Channel: p.channel_code,
    Pelanggan: p.customer_name,
    WhatsApp: p.customer_wa,
    Aggregator: p.aggregator,
    Kurir: p.courier,
    Status: p.delivery_status,
    "Rincian Item": p.items_summary,
    "Total Bungkus": p.total_packs,
    "Berat (Kg)": p.total_weight_kg,
    Catatan: p.notes
  }));
  const ws2 = XLSX.utils.json_to_sheet(packRows.length ? packRows : [{ Info: "Tidak ada packing list." }]);
  XLSX.utils.book_append_sheet(wb, ws2, "Packing List Order");

  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

module.exports = {
  computeProductionSummary,
  buildPnlExcelBuffer,
  buildProductionExcelBuffer
};
