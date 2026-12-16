const crypto = require("crypto");
const { query, recordAudit } = require("../db/pool");
const { getSettingsMap, getActiveSkus } = require("./profitService");
const { enqueueMirror } = require("./sheetsMirror");

const DEFAULT_RECIPE_BOM = {
  yield_kg: 18,
  ingredients: [
    { key: "kacang", label: "Kacang Tanah", qty_kg: 10 },
    { key: "bawang_putih", label: "Bawang Putih", qty_kg: 1 },
    { key: "cabe_merah", label: "Cabe Merah", qty_kg: 1 },
    { key: "cabe_rawit", label: "Cabe Rawit", qty_kg: 1 },
    { key: "gula_jawa", label: "Gula Jawa", qty_kg: 4 },
    { key: "garam", label: "Garam", qty_kg: 0.5 },
    { key: "asam_jawa", label: "Asam Jawa", qty_kg: 0.05 },
    { key: "daun_jeruk", label: "Daun Jeruk", qty_kg: 0.1 }
  ]
};

function fmtDateYmd(v) {
  if (!v) return new Date().toISOString().split("T")[0];
  if (v instanceof Date) return v.toISOString().split("T")[0];
  return String(v).slice(0, 10);
}

function parseJsonObj(v) {
  if (!v) return {};
  if (typeof v === "string") {
    try { return JSON.parse(v); } catch (_) { return {}; }
  }
  return typeof v === "object" ? v : {};
}

async function getActiveRecipeBom() {
  const settings = await getSettingsMap();
  const raw = settings.recipe_bom;
  if (!raw || !Array.isArray(raw.ingredients) || raw.ingredients.length === 0) {
    return JSON.parse(JSON.stringify(DEFAULT_RECIPE_BOM));
  }
  return {
    yield_kg: Math.max(0.001, Number(raw.yield_kg || 18)),
    ingredients: raw.ingredients.map((ing) => ({
      key: String(ing.key),
      label: String(ing.label || ing.key),
      qty_kg: Math.max(0, Number(ing.qty_kg || 0))
    }))
  };
}

function calculateBatchHpp(resolvedPrices, processingCost, recipe) {
  let ingredientsCost = 0;
  const breakdown = [];
  for (const ing of recipe.ingredients) {
    const pricePerKg = Math.max(0, Number(resolvedPrices[ing.key] || 0));
    const subtotal = Math.round(ing.qty_kg * pricePerKg);
    ingredientsCost += subtotal;
    breakdown.push({
      key: ing.key,
      label: ing.label,
      qty_kg: ing.qty_kg,
      price_per_kg: pricePerKg,
      subtotal
    });
  }
  const procCost = Math.max(0, Math.round(Number(processingCost || 0)));
  const totalBatchCost = ingredientsCost + procCost;
  const yieldKg = Math.max(0.001, Number(recipe.yield_kg || 18));
  const hppPerKg = Math.round(totalBatchCost / yieldKg);
  return {
    breakdown,
    ingredients_cost: ingredientsCost,
    processing_cost: procCost,
    total_batch_cost: totalBatchCost,
    yield_kg: yieldKg,
    hpp_per_kg: hppPerKg,
    hpp_500g: Math.round(hppPerKg * 0.5),
    hpp_250g: Math.round(hppPerKg * 0.25),
    hpp_100g: Math.round(hppPerKg * 0.1)
  };
}

/**
 * Recomputes the chronological ingredient price timeline (carry-forward),
 * updates Master SKU HPP, and recalculates affected historical/current orders by effective_date.
 */
async function recomputeTimelineAndSyncOrders(actor = null) {
  const [recipe, skus, logsRes] = await Promise.all([
    getActiveRecipeBom(),
    getActiveSkus(),
    query("SELECT * FROM ingredient_hpp_logs ORDER BY effective_date ASC, created_at ASC")
  ]);

  const labelMap = Object.fromEntries(recipe.ingredients.map((i) => [i.key, i.label]));
  const skuMap = Object.fromEntries(skus.map((s) => [s.sku_code, s]));
  const logs = logsRes.rows;

  const runningPrices = {};
  recipe.ingredients.forEach((i) => { runningPrices[i.key] = 0; });
  let runningProcCost = 0;
  const timeline = [];

  for (const row of logs) {
    const effDate = fmtDateYmd(row.effective_date);
    const inputObj = parseJsonObj(row.input_prices);
    const changedLabels = [];

    for (const ing of recipe.ingredients) {
      if (inputObj[ing.key] !== undefined && inputObj[ing.key] !== null && inputObj[ing.key] !== "") {
        runningPrices[ing.key] = Math.max(0, Number(inputObj[ing.key]) || 0);
        changedLabels.push(labelMap[ing.key] || ing.key);
      }
    }
    if (inputObj.__processing_cost !== undefined && inputObj.__processing_cost !== null && inputObj.__processing_cost !== "") {
      runningProcCost = Math.max(0, Number(inputObj.__processing_cost) || 0);
      changedLabels.push("Biaya Olah");
    }

    const resolvedSnapshot = { ...runningPrices };
    const calc = calculateBatchHpp(resolvedSnapshot, runningProcCost, recipe);
    const changedText = changedLabels.join(", ") || "Update Resep";

    const upd = await query(
      `UPDATE ingredient_hpp_logs
       SET resolved_prices = $1, recipe_snapshot = $2, processing_cost = $3,
           total_batch_cost = $4, yield_kg = $5, hpp_per_kg = $6,
           hpp_500g = $7, hpp_250g = $8, hpp_100g = $9,
           changed_fields = $10, updated_at = NOW()
       WHERE id = $11 RETURNING *`,
      [
        JSON.stringify(resolvedSnapshot),
        JSON.stringify(recipe),
        calc.processing_cost,
        calc.total_batch_cost,
        calc.yield_kg,
        calc.hpp_per_kg,
        calc.hpp_500g,
        calc.hpp_250g,
        calc.hpp_100g,
        changedText,
        row.id
      ]
    );
    const savedLog = upd.rows[0];
    enqueueMirror({
      tabName: "ingredient_hpp_logs",
      pgTable: "ingredient_hpp_logs",
      action: "UPDATE",
      recordId: savedLog.id,
      record: savedLog
    });

    timeline.push({
      id: savedLog.id,
      effective_date: effDate,
      hpp_per_kg: Number(calc.hpp_per_kg),
      hpp_500g: Number(calc.hpp_500g),
      hpp_250g: Number(calc.hpp_250g),
      hpp_100g: Number(calc.hpp_100g),
      resolved_prices: resolvedSnapshot,
      processing_cost: calc.processing_cost
    });
  }

  let updatedSkusCount = 0;
  let updatedOrdersCount = 0;
  const todayYmd = fmtDateYmd(new Date());

  // 1. Sync Master SKU HPP to the latest effective log <= today (or latest log overall)
  if (timeline.length > 0) {
    const activeForMaster = [...timeline].reverse().find((t) => t.effective_date <= todayYmd) || timeline[timeline.length - 1];
    for (const sku of skus) {
      const nextHpp = Math.round(activeForMaster.hpp_per_kg * Number(sku.weight_kg || 0.5));
      if (Number(sku.hpp_product) !== nextHpp || fmtDateYmd(sku.effective_from) !== activeForMaster.effective_date) {
        const skuUpd = await query(
          `UPDATE products_sku SET hpp_product = $1, effective_from = $2, updated_at = NOW() WHERE id = $3 RETURNING *`,
          [nextHpp, activeForMaster.effective_date, sku.id]
        );
        if (skuUpd.rows[0]) {
          updatedSkusCount += 1;
          enqueueMirror({
            tabName: "products_sku",
            pgTable: "products_sku",
            action: "UPDATE",
            recordId: sku.id,
            record: skuUpd.rows[0]
          });
        }
      }
    }

    // 2. Recalculate orders on or after the earliest ingredient log date
    const earliestDate = timeline[0].effective_date;
    const ordersRes = await query("SELECT * FROM orders WHERE order_date >= $1 ORDER BY order_date ASC", [earliestDate]);

    for (const o of ordersRes.rows) {
      const oDate = fmtDateYmd(o.order_date);
      let activeSnap = null;
      for (const t of timeline) {
        if (t.effective_date <= oDate) activeSnap = t;
        else break;
      }
      if (!activeSnap) continue;

      let items = [];
      try {
        items = Array.isArray(o.items_json) ? o.items_json : JSON.parse(o.items_json || "[]");
      } catch (_) {
        items = [];
      }
      if (items.length === 0) {
        // Fallback by total_weight_kg if order has no itemized rows
        const newHppProd = Math.round(Number(o.total_weight_kg || 0) * activeSnap.hpp_per_kg);
        if (newHppProd > 0 && Number(o.total_hpp_product) !== newHppProd) {
          const updOrd = await query(
            `UPDATE orders SET total_hpp_product = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
            [newHppProd, o.id]
          );
          updatedOrdersCount += 1;
          enqueueMirror({ tabName: "orders_master", pgTable: "orders", action: "UPDATE", recordId: o.id, record: updOrd.rows[0] });
        }
        continue;
      }

      let newHppProduct = 0;
      let newHppBonus = 0;
      const updatedItems = items.map((it) => {
        const qty = Math.max(1, parseInt(it.qty, 10) || 1);
        const sku = skuMap[it.sku_code];
        const unitKg = Number(sku?.weight_kg ?? it.weight_kg_unit ?? 0.5);
        const unitHpp = Math.round(activeSnap.hpp_per_kg * unitKg);
        const bonusType = String(it.bonus_type || (it.is_bonus_or_ng ? "BONUS" : "REGULAR")).toUpperCase();
        const isBonus = bonusType === "BONUS" || bonusType === "NG";
        if (isBonus) newHppBonus += qty * unitHpp;
        else newHppProduct += qty * unitHpp;
        return { ...it, weight_kg_unit: unitKg, unit_hpp_snapshot: unitHpp };
      });

      if (Number(o.total_hpp_product) !== newHppProduct || Number(o.total_hpp_bonus) !== newHppBonus) {
        const updOrd = await query(
          `UPDATE orders SET total_hpp_product = $1, total_hpp_bonus = $2, items_json = $3, updated_at = NOW() WHERE id = $4 RETURNING *`,
          [newHppProduct, newHppBonus, JSON.stringify(updatedItems), o.id]
        );
        await query("DELETE FROM order_items WHERE order_id = $1", [o.id]);
        for (const it of updatedItems) {
          await query(
            `INSERT INTO order_items (id, order_id, sku_code, item_label, qty, is_bonus_or_ng, bonus_type, weight_kg_unit, unit_hpp_snapshot, unit_packing_snapshot)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              crypto.randomUUID(),
              o.id,
              it.sku_code,
              it.item_label || it.sku_code,
              it.qty,
              Boolean(it.is_bonus_or_ng),
              it.bonus_type || "REGULAR",
              it.weight_kg_unit,
              it.unit_hpp_snapshot,
              Number(it.unit_packing_snapshot || 0)
            ]
          );
        }
        updatedOrdersCount += 1;
        enqueueMirror({ tabName: "orders_master", pgTable: "orders", action: "UPDATE", recordId: o.id, record: updOrd.rows[0] });
      }
    }
  }

  return {
    updatedLogsCount: timeline.length,
    updatedSkusCount,
    updatedOrdersCount,
    latestActive: [...timeline].reverse().find((t) => t.effective_date <= todayYmd) || timeline[timeline.length - 1] || null
  };
}

/**
 * Partial or full ingredient price update on a given effective_date
 */
async function upsertIngredientPriceLog({ effective_date, prices = {}, processing_cost, notes, replace_inputs = false }, actor) {
  const recipe = await getActiveRecipeBom();
  const effDate = fmtDateYmd(effective_date);
  const cleanInputs = {};

  for (const ing of recipe.ingredients) {
    const rawVal = prices[ing.key];
    if (rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "") {
      const numVal = Number(String(rawVal).replace(/[^0-9.-]/g, ""));
      if (!Number.isNaN(numVal) && numVal >= 0) {
        cleanInputs[ing.key] = Math.round(numVal);
      }
    }
  }

  if (processing_cost !== undefined && processing_cost !== null && String(processing_cost).trim() !== "") {
    const pNum = Number(String(processing_cost).replace(/[^0-9.-]/g, ""));
    if (!Number.isNaN(pNum) && pNum >= 0) {
      cleanInputs.__processing_cost = Math.round(pNum);
    }
  }

  if (Object.keys(cleanInputs).length === 0) {
    throw Object.assign(new Error("Isi minimal 1 harga bahan baku (atau biaya olah) yang ingin diupdate."), { status: 400 });
  }

  const existingRes = await query("SELECT * FROM ingredient_hpp_logs WHERE effective_date = $1", [effDate]);
  const existing = existingRes.rows[0];
  let targetId;

  if (existing) {
    targetId = existing.id;
    const prevInputs = replace_inputs ? {} : parseJsonObj(existing.input_prices);
    const mergedInputs = { ...prevInputs, ...cleanInputs };
    await query(
      `UPDATE ingredient_hpp_logs SET input_prices = $1, notes = COALESCE($2, notes), admin_code = $3, updated_at = NOW() WHERE id = $4`,
      [JSON.stringify(mergedInputs), notes !== undefined ? (notes || null) : existing.notes, actor?.username || existing.admin_code || "", targetId]
    );
  } else {
    targetId = crypto.randomUUID();
    await query(
      `INSERT INTO ingredient_hpp_logs (id, effective_date, input_prices, resolved_prices, recipe_snapshot, notes, admin_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [targetId, effDate, JSON.stringify(cleanInputs), JSON.stringify(cleanInputs), JSON.stringify(recipe), notes || null, actor?.username || ""]
    );
  }

  const syncStats = await recomputeTimelineAndSyncOrders(actor);
  const savedRow = (await query("SELECT * FROM ingredient_hpp_logs WHERE id = $1", [targetId])).rows[0];

  const audit = await recordAudit(null, {
    actorUsername: actor?.username || "system",
    actorRole: actor?.role || "owner",
    actionType: existing ? "UPDATE" : "CREATE",
    entityTable: "ingredient_hpp_logs",
    entityId: targetId,
    changeSummary: `Update Harga Bahan (${savedRow.changed_fields}) tgl ${effDate} -> HPP/Kg Rp${Number(savedRow.hpp_per_kg).toLocaleString("id-ID")} (${syncStats.updatedOrdersCount} order disesuaikan)`,
    beforeData: existing || null,
    afterData: savedRow
  });
  enqueueMirror({ auditEntry: audit });

  return { row: savedRow, syncStats };
}

async function deleteIngredientPriceLog(id, actor) {
  const existing = (await query("SELECT * FROM ingredient_hpp_logs WHERE id = $1", [id])).rows[0];
  if (!existing) throw Object.assign(new Error("Data riwayat harga bahan tidak ditemukan."), { status: 404 });
  await query("DELETE FROM ingredient_hpp_logs WHERE id = $1", [id]);
  const audit = await recordAudit(null, {
    actorUsername: actor?.username || "system",
    actorRole: actor?.role || "owner",
    actionType: "DELETE",
    entityTable: "ingredient_hpp_logs",
    entityId: id,
    changeSummary: `Hapus riwayat harga bahan tgl ${fmtDateYmd(existing.effective_date)}`,
    beforeData: existing
  });
  enqueueMirror({ tabName: "ingredient_hpp_logs", pgTable: "ingredient_hpp_logs", action: "DELETE", recordId: id, auditEntry: audit });
  const syncStats = await recomputeTimelineAndSyncOrders(actor);
  return { deleted: existing, syncStats };
}

async function getIngredientHppDashboardData() {
  const [recipe, logsRes, ordersRes] = await Promise.all([
    getActiveRecipeBom(),
    query("SELECT * FROM ingredient_hpp_logs ORDER BY effective_date DESC, created_at DESC"),
    query("SELECT order_date FROM orders WHERE delivery_status <> 'CANCELLED'")
  ]);

  const logsAsc = [...logsRes.rows].reverse();
  const orderCountsByLogId = {};
  logsAsc.forEach((l) => { orderCountsByLogId[l.id] = 0; });

  if (logsAsc.length > 0) {
    for (const o of ordersRes.rows) {
      const od = fmtDateYmd(o.order_date);
      let matched = null;
      for (const l of logsAsc) {
        if (fmtDateYmd(l.effective_date) <= od) matched = l;
        else break;
      }
      if (matched) orderCountsByLogId[matched.id] = (orderCountsByLogId[matched.id] || 0) + 1;
    }
  }

  const todayYmd = fmtDateYmd(new Date());
  const currentActiveLog = logsRes.rows.find((l) => fmtDateYmd(l.effective_date) <= todayYmd) || logsRes.rows[0] || null;
  const latestPrices = currentActiveLog ? parseJsonObj(currentActiveLog.resolved_prices) : {};
  const latestProcessingCost = currentActiveLog ? Number(currentActiveLog.processing_cost || 0) : 0;

  const logs = logsRes.rows.map((l) => ({
    ...l,
    effective_date: fmtDateYmd(l.effective_date),
    input_prices: parseJsonObj(l.input_prices),
    resolved_prices: parseJsonObj(l.resolved_prices),
    recipe_snapshot: parseJsonObj(l.recipe_snapshot),
    affected_orders_count: orderCountsByLogId[l.id] || 0
  }));

  return {
    recipe,
    latestPrices,
    latestProcessingCost,
    currentHpp: currentActiveLog
      ? {
          effective_date: fmtDateYmd(currentActiveLog.effective_date),
          hpp_per_kg: Number(currentActiveLog.hpp_per_kg),
          hpp_500g: Number(currentActiveLog.hpp_500g),
          hpp_250g: Number(currentActiveLog.hpp_250g),
          hpp_100g: Number(currentActiveLog.hpp_100g),
          total_batch_cost: Number(currentActiveLog.total_batch_cost)
        }
      : null,
    logs
  };
}

/**
 * Resolves effective SKU HPP array for a given orderDate if ingredient_hpp_logs exist <= orderDate
 */
async function getEffectiveSkusForDate(orderDate, baseSkus = null) {
  const skus = baseSkus || (await getActiveSkus());
  const od = fmtDateYmd(orderDate);
  const res = await query(
    "SELECT hpp_per_kg FROM ingredient_hpp_logs WHERE effective_date <= $1 ORDER BY effective_date DESC LIMIT 1",
    [od]
  );
  if (res.rows.length === 0) return skus;
  const hppPerKg = Number(res.rows[0].hpp_per_kg || 0);
  return skus.map((s) => ({
    ...s,
    hpp_product: Math.round(hppPerKg * Number(s.weight_kg || 0.5))
  }));
}

module.exports = {
  DEFAULT_RECIPE_BOM,
  getActiveRecipeBom,
  calculateBatchHpp,
  recomputeTimelineAndSyncOrders,
  upsertIngredientPriceLog,
  deleteIngredientPriceLog,
  getIngredientHppDashboardData,
  getEffectiveSkusForDate
};
