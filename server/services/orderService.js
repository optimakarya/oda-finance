const crypto = require("crypto");
const XLSX = require("xlsx");
const { query, todayWib } = require("../db/pool");
const { calculateOrderFinancials, getSettingsMap, getActiveSkus } = require("./profitService");
const { getEffectiveSkusForDate } = require("./ingredientHppService");
const { createRecord, updateRecord, deleteRecord } = require("./crud");

/**
 * Normalisasi nomor WhatsApp ke format internasional tanpa "+": "62" + nomor tanpa 0 di depan.
 * Contoh: "+628-1338740817" / "081338740817" / "81338740817" -> "6281338740817"
 */
function normalizeWa(v) {
  const digits = String(v ?? "").replace(/\D/g, "");
  if (!digits) return null;
  if (digits.startsWith("62")) return digits;
  if (digits.startsWith("0")) return "62" + digits.slice(1);
  if (digits.startsWith("8")) return "62" + digits;
  return digits;
}

const ORDER_COLUMNS = [
  "external_order_id", "channel_code", "parent_channel", "order_date", "source_order_date", "customer_name", "customer_wa",
  "customer_address", "payment_method", "aggregator", "courier", "resi_number", "mengantar_order_id",
  "tracking_status_raw", "delivered_at", "tracking_updated_at", "items_summary", "items_json",
  "total_weight_kg", "gross_amount", "shipping_cost", "platform_or_cod_fee", "other_deductions",
  "estimated_net_payout", "actual_net_payout", "total_hpp_product", "total_hpp_bonus", "total_packing_cost",
  "cs_commission", "delivery_status", "finance_status", "settled_date", "settlement_ref", "admin_code", "notes"
];

function genExternalId(channel) {
  const d = new Date();
  const ymd = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return `${channel.startsWith("WA") ? "WA" : channel}-${ymd}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

async function buildOrderRow(input, existing = null) {
  const merged = { ...(existing || {}), ...input };
  const effectiveOrderDate = merged.order_date || todayWib();
  const [baseSkus, settings] = await Promise.all([getActiveSkus(), getSettingsMap()]);
  const skus = await getEffectiveSkusForDate(effectiveOrderDate, baseSkus);
  if (!Array.isArray(merged.items) && existing?.items_json) {
    merged.items = typeof existing.items_json === "string" ? JSON.parse(existing.items_json) : existing.items_json;
  }
  // Recompute fees/payout ONLY when a field that feeds them actually changes in this edit.
  // (Deleting them on every edit silently wiped manually-set Fee/Potongan and Est. Cair,
  //  so editing any unrelated cell like "Pelanggan" reverted those columns to rule defaults.)
  const changedInEdit = (...fields) =>
    fields.some((f) => input[f] !== undefined && String(input[f]) !== String(existing?.[f] ?? ""));
  if (existing && input.channel_code === undefined && merged.parent_channel === "WHATSAPP" && changedInEdit("payment_method")) {
    delete merged.channel_code;
    if (input.finance_status === undefined && existing.finance_status !== "SETTLED" && existing.finance_status !== "VOID") {
      delete merged.finance_status;
    }
  }
  if (existing && changedInEdit("channel_code") && input.parent_channel === undefined) {
    delete merged.parent_channel;
  }
  const feeRuleChanged = changedInEdit("gross_amount", "payment_method", "aggregator", "channel_code");
  const estRuleChanged = feeRuleChanged || changedInEdit("shipping_cost", "other_deductions");
  if (existing && input.platform_or_cod_fee === undefined && feeRuleChanged) delete merged.platform_or_cod_fee;
  if (existing && input.estimated_net_payout === undefined && merged.parent_channel === "WHATSAPP" && estRuleChanged) delete merged.estimated_net_payout;
  // Only reset a manually-set Finance status / Komisi CS on a VOID transition (RTS/Cancelled), or
  // when reverting out of one. Previously ANY delivery_status in the payload — even an unchanged one
  // sent by the full edit modal — wiped them back to rule defaults, so unrelated edits lost data.
  const newDeliv = String(input.delivery_status ?? "").toUpperCase();
  const prevDeliv = String(existing?.delivery_status ?? "").toUpperCase();
  const isVoidState = (s) => s === "RTS" || s === "CANCELLED";
  const voidTransition = changedInEdit("delivery_status") && (isVoidState(newDeliv) !== isVoidState(prevDeliv));
  if (existing && input.finance_status === undefined && voidTransition) delete merged.finance_status;
  if (existing && input.cs_commission === undefined && changedInEdit("delivery_status")) delete merged.cs_commission;

  const fin = calculateOrderFinancials(merged, skus, settings);
  const row = {
    external_order_id: merged.external_order_id || genExternalId(fin.channel_code),
    channel_code: fin.channel_code,
    parent_channel: fin.parent_channel,
    order_date: merged.order_date || todayWib(),
    source_order_date: merged.source_order_date || null,
    customer_name: merged.customer_name || "Pembeli",
    customer_wa: normalizeWa(merged.customer_wa),
    customer_address: merged.customer_address || null,
    payment_method: fin.payment_method,
    aggregator: fin.aggregator,
    courier: merged.courier || null,
    resi_number: merged.resi_number || null,
    mengantar_order_id: merged.mengantar_order_id || null,
    tracking_status_raw: merged.tracking_status_raw || null,
    delivered_at: merged.delivered_at || null,
    tracking_updated_at: merged.tracking_updated_at || null,
    items_summary: fin.items_summary,
    items_json: fin.resolved_items,
    total_weight_kg: fin.total_weight_kg,
    gross_amount: fin.gross_amount,
    shipping_cost: fin.shipping_cost,
    platform_or_cod_fee: fin.platform_or_cod_fee,
    other_deductions: fin.other_deductions,
    estimated_net_payout: fin.estimated_net_payout,
    actual_net_payout: fin.actual_net_payout,
    total_hpp_product: fin.total_hpp_product,
    total_hpp_bonus: fin.total_hpp_bonus,
    total_packing_cost: fin.total_packing_cost,
    cs_commission: fin.cs_commission,
    delivery_status: fin.delivery_status,
    finance_status: fin.finance_status,
    settled_date: merged.settled_date || (fin.finance_status === "SETTLED" ? todayWib() : null),
    settlement_ref: merged.settlement_ref || null,
    admin_code: merged.admin_code || null,
    notes: merged.notes || null
  };
  return row;
}

async function replaceOrderItems(orderId, items) {
  await query("DELETE FROM order_items WHERE order_id = $1", [orderId]);
  for (const it of items || []) {
    await query(
      `INSERT INTO order_items (id, order_id, sku_code, item_label, qty, is_bonus_or_ng, bonus_type, weight_kg_unit, unit_hpp_snapshot, unit_packing_snapshot)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [crypto.randomUUID(), orderId, it.sku_code, it.item_label, it.qty, it.is_bonus_or_ng, it.bonus_type, it.weight_kg_unit, it.unit_hpp_snapshot, it.unit_packing_snapshot]
    );
  }
}

async function createOrder(input, actor) {
  const row = await buildOrderRow({ ...input, admin_code: input.admin_code || actor?.admin_code || actor?.username });
  const dup = await query("SELECT id FROM orders WHERE external_order_id = $1", [row.external_order_id]);
  if (dup.rows.length > 0) throw Object.assign(new Error(`ID Pesanan ${row.external_order_id} sudah ada.`), { status: 409 });
  const saved = await createRecord("orders", row, actor,
    `Tambah pesanan ${row.external_order_id} [${row.channel_code}] Rp${Number(row.gross_amount).toLocaleString("id-ID")}`,
    { kemasan_varian: input.kemasan_varian || "auto" });
  await replaceOrderItems(saved.id, row.items_json);
  // Auto-catchup from permanent cod_unmatched_shipments if Mengantar webhook arrived before CS input
  if (!input._skipAutoCatchup) {
    try {
      const { autoCatchupOrderFromUnmatched } = require("./codWebhookService");
      const catchup = await autoCatchupOrderFromUnmatched(saved, actor);
      if (catchup?.updatedOrder) return catchup.updatedOrder;
    } catch (e) {
      console.warn("[OrderAutoCatchup]", e.message);
    }
  }
  return saved;
}

async function updateOrder(id, input, actor, actionType = "UPDATE", summary) {
  const existing = (await query("SELECT * FROM orders WHERE id = $1", [id])).rows[0];
  if (!existing) throw Object.assign(new Error("Pesanan tidak ditemukan."), { status: 404 });
  const row = await buildOrderRow(input, existing);
  const saved = await updateRecord("orders", id, row, actor, summary, actionType);
  if (existing.delivery_status === "RTS" && saved.delivery_status !== "RTS") {
    await query("DELETE FROM returns_rts WHERE order_id = $1", [id]);
  }
  if (Array.isArray(input.items)) await replaceOrderItems(id, row.items_json);
  return saved;
}

async function deleteOrder(id, actor) {
  return deleteRecord("orders", id, actor, "Hapus pesanan");
}

// ---------- Spreadsheet parsing helpers ----------
function parseMoney(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return v;
  let s = String(v).trim();
  const neg = s.startsWith("-") || s.startsWith("(");
  s = s.replace(/[^\d.,\-()]/g, "");
  const m = s.match(/^(.*?)[.,](\d{1,2})$/);
  const intPart = (m ? m[1] : s).replace(/[^0-9]/g, "");
  if (!intPart) return null;
  const val = Number(`${intPart}${m ? "." + m[2] : ""}`);
  return neg ? -val : val;
}

function readSheetRows(buffer) {
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { defval: "", raw: false });
}

function findKey(row, patterns) {
  const keys = Object.keys(row);
  for (const p of patterns) {
    const k = keys.find((key) => p.test(key.toLowerCase()));
    if (k) return k;
  }
  return null;
}

const ID_PATTERNS = [/no\.? ?pesanan/, /id pesanan/, /id pemesanan/, /order id/, /order_id/, /external_order_id/, /no\.? ?resi/, /resi/, /tracking/];
const PAYOUT_PATTERNS = [/penghasilan akhir/, /total penghasilan/, /settlement amount/, /total settlement/, /dana cair/, /jumlah cair/, /pencairan/, /payout/, /net amount/, /actual_net_payout/];
const STATUS_PATTERNS = [/status/];

// Terima rows sebagai array, string JSON (multipart), atau objek berindeks.
function toRowsArray(input) {
  if (!input) return [];
  if (Array.isArray(input)) return input;
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  if (typeof input === "object") return Object.values(input);
  return [];
}

// ---- Parser "Nomor Referensi SKU" khas Shopee (satu order = beberapa baris) ----
// Contoh nyata: 1ORI / 500-ORI = 500g Pedas Sedang 1 pack · 2ORI = 2 pack · 2XP = Ekstra Pedas 2 pack.
// Baris tanpa kode SKU + subtotal 0 adalah bonus -> diabaikan (tidak diimpor).
function parseShopeeRefSku(refRaw, varText) {
  const ref = String(refRaw || "").trim().toUpperCase();
  const variasi = String(varText || "").toLowerCase();
  if (!ref) return null;
  // Ukuran: pakai kode bila menyebut 100/250/500, jika tidak deteksi dari nama variasi
  let size = null;
  if (/100/.test(ref)) size = "100G";
  else if (/250/.test(ref)) size = "250G";
  else if (/500/.test(ref)) size = "500G";
  else if (/100\s*g/.test(variasi)) size = "100G";
  else if (/250\s*g/.test(variasi)) size = "250G";
  else size = "500G"; // paket Shopee umumnya 500g
  // Rasa: "XP" pada kode = Ekstra Pedas; selain itu ikuti nama variasi (Pedas Sedang/Ori -> PEDAS)
  const flavor = /\bXP\b|ekstra|extra/.test(ref + " " + variasi)
    ? "EKS"
    : /tidak pedas|non pedas/.test(variasi)
      ? "ORI"
      : "PEDAS";
  // Jumlah pack: digit tunggal di DEPAN kode (mis. "2ORI"=2, "2XP"=2). "500-ORI" bukan jumlah.
  const packs = /^(\d)(?!\d)/.test(ref) ? parseInt(ref[0], 10) : 1;
  return { sku_code: `${flavor}_${size}`, packs };
}

async function importMarketplaceRows(rows, { marketplace, actor, dryRun }) {
  rows = toRowsArray(rows);

  // File Shopee memakai BEBERAPA baris per order (baris SKU + baris bonus ber-subtotal 0).
  // Gabungkan tiap order menjadi satu, lalu isi otomatis Rincian SKU/Kemasan & Qty dari
  // kolom "Nomor Referensi SKU" + "Jumlah". Baris bonus (tanpa kode SKU) diabaikan.
  const sample = rows[0];
  if (sample && sample.external_order_id === undefined) {
    const refSkuKey = findKey(sample, [/nomor referensi sku/, /sku reference/, /seller sku/, /^sku$/]);
    const idKey0 = findKey(sample, ID_PATTERNS);
    const varKey0 = findKey(sample, [/nama variasi/, /variasi/, /variation/]);
    const qtyKey0 = findKey(sample, [/^jumlah$/]);
    if (refSkuKey && idKey0) {
      const groups = new Map();
      for (const r of rows) {
        const id = String(r[idKey0] || "").trim();
        if (!id) continue;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(r);
      }
      rows = [...groups.values()].map((group) => {
        const bySku = new Map();
        for (const r of group) {
          const mapped = parseShopeeRefSku(r[refSkuKey], varKey0 ? r[varKey0] : "");
          if (!mapped) continue; // baris bonus / tanpa kode SKU
          const qty = (parseInt(String((qtyKey0 ? r[qtyKey0] : "") || "1").replace(/[^0-9]/g, ""), 10) || 1) * mapped.packs;
          bySku.set(mapped.sku_code, (bySku.get(mapped.sku_code) || 0) + qty);
        }
        const items = [...bySku.entries()].map(([sku_code, qty]) => ({ sku_code, qty, bonus_type: "REGULAR" }));
        return { ...group[0], items };
      });
    }
  }

  const results = { created: 0, skipped: 0, errors: [], preview: [] };
  for (const r of rows) {
    // Baris dari tabel Pertinjau (dikirim ulang klien) memakai nama field internal kita sendiri.
    // Deteksi lebih dulu, supaya tidak salah dibaca oleh pola kolom Excel (mis. "tanggal").
    const isInternal = r.external_order_id !== undefined;
    const idKey = isInternal ? "external_order_id" : findKey(r, ID_PATTERNS);
    const extId = idKey ? String(r[idKey]).trim() : "";
    if (!extId) { results.skipped++; continue; }
    const subtotalKey = isInternal ? "gross_amount" : findKey(r, [/subtotal pesanan/, /subtotal/, /harga awal/, /total harga produk/, /sku subtotal/]);
    const totalKey = isInternal ? "gross_amount" : findKey(r, [/total pembayaran/, /total bayar/, /order amount/]);
    const payoutKey = isInternal ? "estimated_net_payout" : findKey(r, [/penghasilan akhir/, /estimasi penghasilan/, /settlement/, /dana cair/]);
    const methodKey = isInternal ? "payment_method" : findKey(r, [/metode pembayaran/, /payment method/]);
    const dateKey = isInternal ? "source_order_date" : findKey(r, [/waktu pesanan dibuat/, /tanggal pesanan/, /created time/, /order date/, /tanggal/]);
    const varKey = isInternal ? null : findKey(r, [/nama variasi/, /variasi/, /variation/, /nama produk/, /product name/, /seller sku/, /^sku$/]);
    const qtyKey = isInternal ? null : findKey(r, [/^jumlah$/, /qty/, /quantity/]);
    const gross = parseMoney(subtotalKey ? r[subtotalKey] : null) ?? parseMoney(totalKey ? r[totalKey] : null) ?? 0;
    const payout = parseMoney(payoutKey ? r[payoutKey] : null);
    const method = methodKey ? String(r[methodKey]) : "";
    let fileOrderDate = dateKey ? String(r[dateKey]).slice(0, 10) : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fileOrderDate)) fileOrderDate = "";
    // Order hari ini: batch upload dianggap masuk hari ini untuk Live & Rekap Produksi,
    // sedangkan tanggal asli dari file tetap disimpan di kolom source_order_date.
    const orderDate = todayWib();

    let mp = marketplace;
    if (!mp || mp === "auto") mp = /^\d{15,20}$/.test(extId) ? "Tiktok Shop" : "Shopee";

    // Auto-detect kemasan / SKU from Excel product or variation column if available
    const varText = varKey ? String(r[varKey] || "").toLowerCase() : "";
    let kemasanVarian = "auto";
    let parsedItems;
    if (/500\s*g|0[.,]5\s*kg/.test(varText)) kemasanVarian = "500g";
    else if (/250\s*g/.test(varText)) kemasanVarian = "250g";
    else if (/100\s*g/.test(varText)) kemasanVarian = "100g";

    const parsedQty = qtyKey ? parseInt(String(r[qtyKey] || "").replace(/[^0-9]/g, ""), 10) : 0;
    if (kemasanVarian !== "auto" && parsedQty > 0) {
      const sizeCode = kemasanVarian.toUpperCase();
      const flavorPrefix = /tidak pedas|ori|original/.test(varText)
        ? "ORI"
        : /ekstra|extra/.test(varText)
          ? "EKS"
          : "PEDAS";
      parsedItems = [{ sku_code: `${flavorPrefix}_${sizeCode}`, qty: parsedQty, bonus_type: "REGULAR" }];
    }

    // Baris yang dikirim ulang dari tabel Pertinjau membawa `items` eksplisit (SKU/Qty pilihan user).
    // Bila ada, pakai apa adanya dan gantikan hasil auto-deteksi dari kolom Excel.
    const explicitItems = Array.isArray(r.items)
      ? r.items
          .filter((i) => i && i.sku_code && Number(i.qty) > 0)
          .map((i) => ({ sku_code: String(i.sku_code), qty: Math.max(1, parseInt(i.qty, 10) || 1), bonus_type: i.bonus_type || "REGULAR" }))
      : null;
    const items = explicitItems && explicitItems.length > 0 ? explicitItems : parsedItems;
    const paymentMethod = /cod|bayar di tempat/i.test(method) ? "COD" : "ONLINE_PAYMENT";

    const input = {
      external_order_id: extId,
      marketplace: mp,
      order_date: orderDate,
      source_order_date: fileOrderDate || null,
      customer_name: `Pembeli ${mp} #${extId.slice(-6)}`,
      payment_method: paymentMethod,
      gross_amount: gross,
      estimated_net_payout: payout !== null ? payout : undefined,
      kemasan_varian: kemasanVarian,
      ...(items && items.length ? { items } : {})
    };
    results.preview.push({ external_order_id: extId, marketplace: mp, gross_amount: gross, estimated_net_payout: payout, payment_method: paymentMethod, order_date: orderDate, source_order_date: fileOrderDate || null, items: items || [] });
    if (dryRun) continue;
    try {
      const dup = await query("SELECT id FROM orders WHERE external_order_id = $1", [extId]);
      if (dup.rows.length > 0) { results.skipped++; continue; }
      await createOrder(input, actor);
      results.created++;
    } catch (e) {
      results.errors.push(`${extId}: ${e.message}`);
    }
  }
  return results;
}

async function reconcileSettlementRows(rows, { actor, dryRun, settledDate, sourceLabel }) {
  const today = settledDate || todayWib();
  const out = { matched: 0, settled: 0, markedRts: 0, skippedDuplicate: 0, conflicts: [], unmatched: [], variances: [], preview: [] };
  for (const r of rows) {
    const idKey = findKey(r, ID_PATTERNS);
    const key = idKey ? String(r[idKey]).trim() : "";
    if (!key) continue;
    const payoutKey = findKey(r, PAYOUT_PATTERNS);
    const statusKey = findKey(r, STATUS_PATTERNS);
    const payout = parseMoney(payoutKey ? r[payoutKey] : null);
    const statusText = statusKey ? String(r[statusKey]).toLowerCase() : "";
    const isRts = /retur|return|rts|gagal kirim|dikembalikan/.test(statusText);

    const found = await query(
      "SELECT * FROM orders WHERE external_order_id = $1 OR resi_number = $1 LIMIT 1", [key]
    );
    if (found.rows.length === 0) { out.unmatched.push(key); continue; }
    const order = found.rows[0];
    out.matched++;
    const est = Number(order.estimated_net_payout || 0);
    const variance = payout !== null ? payout - est : 0;
    const entry = { id: order.id, external_order_id: order.external_order_id, channel: order.channel_code, estimated: est, actual: payout, variance, isRts };
    out.preview.push(entry);
    if (payout !== null && Math.abs(variance) > Math.max(1000, est * 0.02)) out.variances.push(entry);
    if (dryRun) continue;

    if (!isRts && (["RTS", "CANCELLED"].includes(order.delivery_status) || order.finance_status === "VOID")) {
      out.conflicts.push({ ...entry, reason: `Order sudah berstatus ${order.delivery_status}/${order.finance_status}` });
      continue;
    }

    if (isRts) {
      await updateOrder(order.id, { delivery_status: "RTS", finance_status: "VOID", actual_net_payout: payout !== null && payout < 0 ? payout : null, settlement_ref: sourceLabel },
        actor, "SETTLE", `Rekonsiliasi ${sourceLabel || "settlement"}: ${order.external_order_id} ditandai RTS`);
      // Auto-create real RTS loss record if missing
      const exists = await query("SELECT id FROM returns_rts WHERE order_id = $1", [order.id]);
      if (exists.rows.length === 0) {
        const returnShip = payout !== null && payout < 0 ? Math.abs(payout) : Math.round(Number(order.shipping_cost || 0) * 0.5);
        const outbound = Number(order.shipping_cost || 0);
        const packing = Number(order.total_packing_cost || 0);
        await createRecord("returns_rts", {
          order_id: order.id, external_order_id: order.external_order_id, return_date: today,
          channel_code: order.channel_code, parent_channel: order.parent_channel, aggregator: order.aggregator,
          courier: order.courier, customer_name: order.customer_name, customer_wa: order.customer_wa,
          weight_kg: order.total_weight_kg, lost_gross_omzet: order.gross_amount,
          outbound_shipping_loss: outbound, return_shipping_loss: returnShip, damaged_packing_loss: packing,
          damaged_product_hpp_loss: 0, is_restocked: true, total_real_loss: outbound + returnShip + packing,
          notes: `Otomatis dari rekonsiliasi ${sourceLabel || "settlement"}`, admin_code: actor?.username
        }, actor, `RTS otomatis ${order.external_order_id}`);
      }
      out.markedRts++;
    } else if (payout !== null) {
      const alreadySettledSamePayout =
        order.finance_status === "SETTLED" &&
        order.actual_net_payout !== null &&
        Math.abs(Number(order.actual_net_payout) - payout) < 0.01;
      if (alreadySettledSamePayout) {
        out.skippedDuplicate++;
        continue;
      }
      await updateOrder(order.id, { actual_net_payout: payout, finance_status: "SETTLED", delivery_status: "DELIVERED", settled_date: order.settled_date || today, settlement_ref: sourceLabel },
        actor, "SETTLE", `Settlement ${order.external_order_id}: cair Rp${payout.toLocaleString("id-ID")} (selisih ${variance.toLocaleString("id-ID")})`);
      out.settled++;
    }
  }
  return out;
}

module.exports = {
  ORDER_COLUMNS, createOrder, updateOrder, deleteOrder, buildOrderRow, normalizeWa,
  readSheetRows, importMarketplaceRows, reconcileSettlementRows, parseMoney
};
