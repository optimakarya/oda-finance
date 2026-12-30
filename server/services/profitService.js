const { query } = require("../db/pool");
const { DEFAULT_SETTINGS } = require("../db/migrate");
const opexRecurring = require("./opexRecurringService");

async function getSettingsMap() {
  const res = await query("SELECT setting_key, setting_value FROM system_settings");
  const merged = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  for (const row of res.rows) {
    const parsed =
      typeof row.setting_value === "string"
        ? JSON.parse(row.setting_value)
        : row.setting_value;
    merged[row.setting_key] =
      DEFAULT_SETTINGS[row.setting_key] && typeof DEFAULT_SETTINGS[row.setting_key] === "object" && !Array.isArray(DEFAULT_SETTINGS[row.setting_key])
        ? { ...DEFAULT_SETTINGS[row.setting_key], ...(parsed || {}) }
        : parsed;
  }
  return merged;
}

async function getActiveSkus() {
  const res = await query("SELECT * FROM products_sku ORDER BY variant_name ASC, weight_kg ASC");
  return res.rows;
}

/**
 * Auto-detect marketplace items when user pastes single-row order without explicit SKU list
 */
function inferMarketplaceItems(grossAmount, variantHint, skus) {
  const gross = Number(grossAmount) || 0;
  const findSku = (code, fallbackSize) =>
    skus.find((s) => s.sku_code === code) ||
    skus.find((s) => s.pack_size === fallbackSize) ||
    skus[0];

  if (gross <= 0 || skus.length === 0) return [];

  if (variantHint === "100g") {
    const sku = findSku("PEDAS_100G", "100g");
    const unitPrice = Number(sku?.default_price) || 16000;
    const qty = Math.max(1, Math.round(gross / unitPrice));
    return sku ? [{ sku_code: sku.sku_code, qty, bonus_type: "REGULAR" }] : [];
  }
  if (variantHint === "250g") {
    const sku = findSku("PEDAS_250G", "250g");
    const unitPrice = Number(sku?.default_price) || 25000;
    const qty = Math.max(1, Math.round(gross / unitPrice));
    return sku ? [{ sku_code: sku.sku_code, qty, bonus_type: "REGULAR" }] : [];
  }
  if (variantHint === "500g") {
    const sku = findSku("PEDAS_500G", "500g");
    const unitPrice = Number(sku?.default_price) || 65000;
    const qty = Math.max(1, Math.round(gross / unitPrice));
    return sku ? [{ sku_code: sku.sku_code, qty, bonus_type: "REGULAR" }] : [];
  }

  // Automatic tier detection matching ODA pricing structure
  if (gross < 21000) {
    const sku = findSku("PEDAS_100G", "100g");
    return sku ? [{ sku_code: sku.sku_code, qty: 1, bonus_type: "REGULAR" }] : [];
  }
  if (gross < 29500) {
    const sku = findSku("PEDAS_250G", "250g");
    return sku ? [{ sku_code: sku.sku_code, qty: 1, bonus_type: "REGULAR" }] : [];
  }
  if (gross < 41000) {
    const sku = findSku("PEDAS_100G", "100g");
    return sku ? [{ sku_code: sku.sku_code, qty: 2, bonus_type: "REGULAR" }] : [];
  }
  const qty = Math.max(1, Math.round(gross / 25000));
  const sku = findSku("PEDAS_250G", "250g");
  return sku ? [{ sku_code: sku.sku_code, qty, bonus_type: "REGULAR" }] : [];
}

/**
 * Calculates full order economics: HPP regular, HPP bonus/NG, packing cost,
 * shipping cost separation, aggregator COD fee / marketplace fee, and net payout.
 */
function calculateOrderFinancials(input, skus, settings) {
  const skuMap = {};
  skus.forEach((s) => {
    skuMap[s.sku_code] = s;
  });

  // Determine channel & parent channel
  let channelCode = input.channel_code || "";
  let parentChannel = input.parent_channel || "";
  const paymentMethod = (input.payment_method || "COD").toUpperCase();

  if (!channelCode) {
    if (input.marketplace) {
      const mp = String(input.marketplace).toLowerCase();
      if (mp.includes("shopee")) channelCode = "SHOPEE";
      else if (mp.includes("tiktok")) channelCode = "TIKTOK";
      else channelCode = "OTHER";
    } else {
      channelCode = paymentMethod === "COD" ? "WA_COD" : "WA_TF";
    }
  }

  if (!parentChannel) {
    if (channelCode.startsWith("WA")) parentChannel = "WHATSAPP";
    else if (channelCode === "SHOPEE") parentChannel = "SHOPEE";
    else if (channelCode === "TIKTOK") parentChannel = "TIKTOK";
    else parentChannel = "OTHER";
  }

  const grossAmount = Math.max(0, Number(input.gross_amount || 0));
  const shippingCost = Math.max(0, Number(input.shipping_cost || 0));
  const otherDeductions = Math.max(0, Number(input.other_deductions || 0));

  // Build items list
  let rawItems = Array.isArray(input.items) ? input.items.filter((i) => Number(i.qty) > 0) : [];
  if (rawItems.length === 0 && parentChannel !== "WHATSAPP") {
    rawItems = inferMarketplaceItems(grossAmount, input.kemasan_varian || "auto", skus);
  }

  let totalHppProduct = 0;
  let totalHppBonus = 0;
  let itemPackingSum = 0;
  let calcWeightKg = 0;
  const resolvedItems = [];
  const summaryParts = [];

  const isExplicitItems = Array.isArray(input.items) && input.items.length > 0;
  for (const item of rawItems) {
    const qty = Math.max(1, parseInt(item.qty, 10) || 1);
    const sku = skuMap[item.sku_code];
    if (isExplicitItems && !sku && item.unit_hpp_override === undefined) {
      throw Object.assign(new Error(`Kode SKU '${item.sku_code}' tidak ditemukan di Master SKU.`), { status: 400 });
    }
    const bonusType = (item.bonus_type || (item.is_bonus_or_ng ? "BONUS" : "REGULAR")).toUpperCase();
    const isBonus = bonusType === "BONUS" || bonusType === "NG";

    const unitHpp =
      item.unit_hpp_override !== undefined
        ? Number(item.unit_hpp_override)
        : sku
          ? Number(sku.hpp_product || 0)
          : 0;
    const unitPack =
      item.unit_packing_override !== undefined
        ? Number(item.unit_packing_override)
        : sku
          ? Number(sku.hpp_packaging || 0)
          : 0;
    const unitKg = sku ? Number(sku.weight_kg || 0) : 0.25;
    const label = sku ? `${sku.variant_name} ${sku.pack_size}` : item.sku_code;

    if (isBonus) {
      totalHppBonus += qty * unitHpp;
      summaryParts.push(`${qty}x [${bonusType}] ${label}`);
    } else {
      totalHppProduct += qty * unitHpp;
      summaryParts.push(`${qty}x ${label}`);
    }
    itemPackingSum += qty * unitPack;
    calcWeightKg += qty * unitKg;

    resolvedItems.push({
      sku_code: item.sku_code,
      item_label: label,
      qty,
      is_bonus_or_ng: isBonus,
      bonus_type: bonusType,
      weight_kg_unit: unitKg,
      unit_hpp_snapshot: unitHpp,
      unit_packing_snapshot: unitPack
    });
  }

  // Allow explicit HPP overrides if edited directly by Finance
  if (input.total_hpp_product_override !== undefined && input.total_hpp_product_override !== null && input.total_hpp_product_override !== "") {
    totalHppProduct = Number(input.total_hpp_product_override);
  }
  if (input.total_hpp_bonus_override !== undefined && input.total_hpp_bonus_override !== null && input.total_hpp_bonus_override !== "") {
    totalHppBonus = Number(input.total_hpp_bonus_override);
  }

  const baseOrderPacking = Number(settings.operational_costs?.base_packing_per_order || 0);
  let totalPackingCost =
    resolvedItems.length > 0 || grossAmount > 0 ? baseOrderPacking + itemPackingSum : 0;
  if (input.total_packing_cost_override !== undefined && input.total_packing_cost_override !== null && input.total_packing_cost_override !== "") {
    totalPackingCost = Number(input.total_packing_cost_override);
  }

  const totalWeightKg =
    input.total_weight_kg && Number(input.total_weight_kg) > 0
      ? Number(Number(input.total_weight_kg).toFixed(3))
      : Number(calcWeightKg.toFixed(3));

  // Platform or COD Fee Calculation
  let platformOrCodFee = 0;
  const aggregator = input.aggregator || (parentChannel === "WHATSAPP" ? "Direct" : parentChannel);

  if (
    input.platform_or_cod_fee !== undefined &&
    input.platform_or_cod_fee !== null &&
    input.platform_or_cod_fee !== ""
  ) {
    platformOrCodFee = Math.max(0, Number(input.platform_or_cod_fee));
  } else if (parentChannel === "WHATSAPP") {
    if (paymentMethod === "COD") {
      const aggRule =
        settings.aggregator_fees?.[aggregator] || { cod_fee_pct: 3.0, min_fee: 0 };
      const pctFee = Math.round((grossAmount * Number(aggRule.cod_fee_pct || 0)) / 100);
      platformOrCodFee = grossAmount > 0 ? Math.max(Number(aggRule.min_fee || 0), pctFee) : 0;
    } else {
      platformOrCodFee = 0;
    }
  } else {
    // Marketplace
    if (
      input.estimated_net_payout !== undefined &&
      input.estimated_net_payout !== null &&
      input.estimated_net_payout !== ""
    ) {
      platformOrCodFee = Math.max(0, grossAmount - shippingCost - Number(input.estimated_net_payout) - otherDeductions);
    } else {
      const mpKey =
        channelCode === "SHOPEE"
          ? "Shopee"
          : channelCode === "TIKTOK"
            ? "Tiktok Shop"
            : "Marketplace Lainnya";
      const mpRule = settings.marketplace_fees?.[mpKey] || { fee_pct: 15.75, flat_fee: 1250 };
      platformOrCodFee =
        grossAmount > 0
          ? Math.round((grossAmount * Number(mpRule.fee_pct || 0)) / 100 + Number(mpRule.flat_fee || 0))
          : 0;
    }
  }

  const estimatedNetPayout =
    input.estimated_net_payout !== undefined &&
    input.estimated_net_payout !== null &&
    input.estimated_net_payout !== "" &&
    parentChannel !== "WHATSAPP"
      ? Number(input.estimated_net_payout)
      : grossAmount - shippingCost - platformOrCodFee - otherDeductions;

  const hasActual =
    input.actual_net_payout !== undefined &&
    input.actual_net_payout !== null &&
    input.actual_net_payout !== "";
  const actualNetPayout = hasActual ? Number(input.actual_net_payout) : null;

  const deliveryStatus = (input.delivery_status || "PROCESSING").toUpperCase();
  let financeStatus = (input.finance_status || "").toUpperCase();
  if (!financeStatus) {
    if (deliveryStatus === "RTS" || deliveryStatus === "CANCELLED") {
      financeStatus = "VOID";
    } else if (hasActual) {
      financeStatus = "SETTLED";
    } else if (channelCode === "WA_TF") {
      financeStatus = "UNVERIFIED_TF";
    } else {
      financeStatus = "ESTIMATED";
    }
  }

  const commMode = settings.operational_costs?.cs_commission_mode || "on_delivered";
  const isEligibleForComm =
    parentChannel === "WHATSAPP" &&
    deliveryStatus !== "RTS" &&
    deliveryStatus !== "CANCELLED" &&
    (commMode === "on_create" || deliveryStatus === "DELIVERED");
  const defaultCsComm = isEligibleForComm
    ? Number(settings.operational_costs?.cs_commission_wa_delivered || 0)
    : 0;
  const csCommission =
    input.cs_commission !== undefined && input.cs_commission !== null && input.cs_commission !== ""
      ? Number(input.cs_commission)
      : defaultCsComm;

  return {
    channel_code: channelCode,
    parent_channel: parentChannel,
    payment_method: paymentMethod,
    aggregator,
    items_summary: input.items_summary || summaryParts.join(" + ") || `${totalWeightKg} Kg`,
    resolved_items: resolvedItems,
    total_weight_kg: totalWeightKg,
    gross_amount: grossAmount,
    shipping_cost: shippingCost,
    platform_or_cod_fee: platformOrCodFee,
    other_deductions: otherDeductions,
    estimated_net_payout: estimatedNetPayout,
    actual_net_payout: actualNetPayout,
    total_hpp_product: totalHppProduct,
    total_hpp_bonus: totalHppBonus,
    total_packing_cost: totalPackingCost,
    cs_commission: csCommission,
    delivery_status: deliveryStatus,
    finance_status: financeStatus
  };
}

function createEmptyBucket(key, label, isSubChannel = false) {
  return {
    key,
    label,
    isSubChannel,
    ordersCount: 0,
    settledOrdersCount: 0,
    estimatedOrdersCount: 0,
    rtsCount: 0,
    rtsRatePct: 0,
    totalWeightKg: 0,
    grossOmzet: 0,
    shippingCost: 0,
    platformOrCodFee: 0,
    otherDeductions: 0,
    settlementVariance: 0,
    totalDeductions: 0,
    netRevenue: 0,
    estimatedNetRevenue: 0,
    hppProduct: 0,
    hppBonus: 0,
    packingCost: 0,
    totalHppAndPacking: 0,
    grossProfit: 0,
    grossMarginPct: 0,
    adSpendMeta: 0,
    adSpendGoogle: 0,
    adSpendMarketplace: 0,
    adSpendOther: 0,
    adSpend: 0,
    rtsLoss: 0,
    commission: 0,
    allocatedOpex: 0,
    channelNetProfit: 0,
    netMarginPct: 0,
    netRoas: null
  };
}

/**
 * Generates complete Multi-Channel Profit & Loss Waterfall Report
 */
async function computePnlReport({ since, until, mode = "order_date" }) {
  const isCashMode = mode === "settled_date";

  // 1. Query Orders in range
  // Basis tanggal RTS: return_date (dihitung dari returns_rts di step 3)
  const ordersRes = isCashMode
    ? await query(
        `SELECT * FROM orders
         WHERE finance_status = 'SETTLED'
           AND actual_net_payout IS NOT NULL
           AND COALESCE(settled_date, order_date) >= $1
           AND COALESCE(settled_date, order_date) <= $2`,
        [since, until]
      )
    : await query(
        `SELECT * FROM orders WHERE order_date >= $1 AND order_date <= $2`,
        [since, until]
      );

  // 2. Query Ad Spends overlapping range [since, until]
  const adsRes = await query(
    `SELECT * FROM ad_spends
     WHERE spend_date <= $2 AND COALESCE(end_date, spend_date) >= $1`,
    [since, until]
  );

  // 3. Query Returns / RTS in range (basis return_date; abaikan order yang sudah batal RTS)
  const rtsRes = await query(
    `SELECT r.*
     FROM returns_rts r
     LEFT JOIN orders o ON o.id = r.order_id
     WHERE r.return_date >= $1 AND r.return_date <= $2
       AND (r.order_id IS NULL OR o.delivery_status = 'RTS')`,
    [since, until]
  );

  // 4. Auto-ensure recurring monthly OPEX & query OPEX overlapping range [since, until]
  await opexRecurring.ensureRecurringOpexForRange(since, until);
  const opexRes = await query(
    `SELECT * FROM opex_expenses
     WHERE expense_date <= $2 AND COALESCE(end_date, expense_date) >= $1`,
    [since, until]
  );

  // 5. Query Pending Settlements (global & in-period)
  const [pendingRes, periodPendingRes] = await Promise.all([
    query(
      `SELECT channel_code, parent_channel, aggregator, COUNT(*) AS cnt,
              COALESCE(SUM(estimated_net_payout), 0) AS pending_amount
       FROM orders
       WHERE finance_status IN ('ESTIMATED', 'UNVERIFIED_TF')
         AND delivery_status NOT IN ('RTS', 'CANCELLED')
       GROUP BY channel_code, parent_channel, aggregator`
    ),
    query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(estimated_net_payout), 0) AS pending_amount
       FROM orders
       WHERE finance_status IN ('ESTIMATED', 'UNVERIFIED_TF')
         AND delivery_status NOT IN ('RTS', 'CANCELLED')
         AND order_date >= $1 AND order_date <= $2`,
      [since, until]
    )
  ]);

  const buckets = {
    WA_COD: createEmptyBucket("WA_COD", "WhatsApp (COD)", true),
    WA_TF: createEmptyBucket("WA_TF", "WhatsApp (Transfer)", true),
    WHATSAPP: createEmptyBucket("WHATSAPP", "Total WhatsApp", false),
    SHOPEE: createEmptyBucket("SHOPEE", "Shopee", false),
    TIKTOK: createEmptyBucket("TIKTOK", "TikTok Shop", false),
    OTHER: createEmptyBucket("OTHER", "Channel Lainnya", false),
    TOTAL: createEmptyBucket("TOTAL", "Total Bisnis", false)
  };

  function addOrderToBucket(b, o) {
    if (o.delivery_status === "CANCELLED") return;
    if (o.finance_status === "VOID" && o.delivery_status !== "RTS") return;
    if (o.delivery_status === "RTS") {
      // RTS count & loss mengikuti returns_rts.return_date (S3)
      return;
    }

    const gross = Number(o.gross_amount || 0);
    const ship = Number(o.shipping_cost || 0);
    const fee = Number(o.platform_or_cod_fee || 0);
    const otherDed = Number(o.other_deductions || 0);
    const estNet = Number(o.estimated_net_payout || 0);
    const isSettled = o.finance_status === "SETTLED" && o.actual_net_payout !== null;
    if (isCashMode && !isSettled) return;

    const netRev = isSettled ? Number(o.actual_net_payout) : estNet;
    const variance = isSettled ? estNet - Number(o.actual_net_payout) : 0; // positive means extra deduction at settlement

    const hppProd = Number(o.total_hpp_product || 0);
    const hppBon = Number(o.total_hpp_bonus || 0);
    const pack = Number(o.total_packing_cost || 0);
    const comm = Number(o.cs_commission || 0);

    b.ordersCount += 1;
    if (isSettled) {
      b.settledOrdersCount += 1;
    } else {
      b.estimatedOrdersCount += 1;
      b.estimatedNetRevenue += estNet;
    }
    b.totalWeightKg += Number(o.total_weight_kg || 0);
    b.grossOmzet += gross;
    b.shippingCost += ship;
    b.platformOrCodFee += fee;
    b.otherDeductions += otherDed;
    b.settlementVariance += variance;
    b.totalDeductions += gross - netRev;
    b.netRevenue += netRev;
    b.hppProduct += hppProd;
    b.hppBonus += hppBon;
    b.packingCost += pack;
    b.totalHppAndPacking += hppProd + hppBon + pack;
    b.commission += comm;
  }

  for (const o of ordersRes.rows) {
    const ch = o.channel_code;
    const parent = o.parent_channel;
    if (ch === "WA_COD") addOrderToBucket(buckets.WA_COD, o);
    else if (ch === "WA_TF") addOrderToBucket(buckets.WA_TF, o);

    if (buckets[parent]) addOrderToBucket(buckets[parent], o);
    else addOrderToBucket(buckets.OTHER, o);

    addOrderToBucket(buckets.TOTAL, o);
  }

  // Ad Spends Attribution (S4: pro-rata iklan multi-hari berdasarkan hari irisan [since, until])
  const toYmdStr = (v) => {
    if (!v) return null;
    if (v instanceof Date) {
      const p = (n) => String(n).padStart(2, "0");
      return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
    }
    return String(v).slice(0, 10);
  };
  const diffDaysInclusive = (a, b) => {
    const [ay, am, ad] = a.split("-").map(Number);
    const [by, bm, bd] = b.split("-").map(Number);
    const ms = Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad);
    return Math.max(1, Math.round(ms / 86400000) + 1);
  };

  const WA_SUB_CHANNELS = new Set(["WA_COD", "WA_TF"]);
  const PARENT_CHANNELS = new Set(["WHATSAPP", "SHOPEE", "TIKTOK", "OTHER"]);
  let waAdsTotal = { meta: 0, google: 0, mp: 0, other: 0, total: 0 };

  for (const ad of adsRes.rows) {
    const rawTarget = String(ad.target_channel || "OTHER").toUpperCase();
    const target = PARENT_CHANNELS.has(rawTarget) || WA_SUB_CHANNELS.has(rawTarget) ? rawTarget : "OTHER";
    const sd = toYmdStr(ad.spend_date) || since;
    const ed = toYmdStr(ad.end_date) || sd;
    const effStart = sd > since ? sd : since;
    const effEnd = ed < until ? ed : until;
    if (effEnd < effStart) continue;
    const totalDays = diffDaysInclusive(sd, ed >= sd ? ed : sd);
    const interDays = diffDaysInclusive(effStart, effEnd);
    const rawTotalSpend = Number(ad.total_spend || 0);
    const amt = interDays === totalDays ? rawTotalSpend : Math.round((rawTotalSpend * interDays) / totalDays);
    const plat = (ad.platform || "").toUpperCase();

    const applyAd = (b, v) => {
      if (plat === "META") b.adSpendMeta += v;
      else if (plat === "GOOGLE") b.adSpendGoogle += v;
      else if (plat === "SHOPEE_ADS" || plat === "TIKTOK_ADS") b.adSpendMarketplace += v;
      else b.adSpendOther += v;
      b.adSpend += v;
    };

    applyAd(buckets.TOTAL, amt);

    if (WA_SUB_CHANNELS.has(target)) {
      applyAd(buckets[target], amt);
      applyAd(buckets.WHATSAPP, amt);
    } else {
      applyAd(buckets[target], amt);
      if (target === "WHATSAPP") {
        if (plat === "META") waAdsTotal.meta += amt;
        else if (plat === "GOOGLE") waAdsTotal.google += amt;
        else if (plat === "SHOPEE_ADS" || plat === "TIKTOK_ADS") waAdsTotal.mp += amt;
        else waAdsTotal.other += amt;
        waAdsTotal.total += amt;
      }
    }
  }

  // Proportionally split WhatsApp LPWA/CTWA Ad Spend between WA_COD and WA_TF by Gross Omzet (or orders / 50-50 if 0 omzet)
  const waTotalGross = buckets.WA_COD.grossOmzet + buckets.WA_TF.grossOmzet;
  const waTotalOrders = buckets.WA_COD.ordersCount + buckets.WA_TF.ordersCount;
  const codRatio =
    waTotalGross > 0
      ? buckets.WA_COD.grossOmzet / waTotalGross
      : waTotalOrders > 0
        ? buckets.WA_COD.ordersCount / waTotalOrders
        : 0.5;
  const tfRatio = 1 - codRatio;

  ["meta", "google", "mp", "other"].forEach((k) => {
    const propMap = {
      meta: "adSpendMeta",
      google: "adSpendGoogle",
      mp: "adSpendMarketplace",
      other: "adSpendOther"
    };
    const field = propMap[k];
    const codVal = Math.round(waAdsTotal[k] * codRatio);
    const tfVal = waAdsTotal[k] - codVal;
    buckets.WA_COD[field] += codVal;
    buckets.WA_TF[field] += tfVal;
  });
  buckets.WA_COD.adSpend =
    buckets.WA_COD.adSpendMeta +
    buckets.WA_COD.adSpendGoogle +
    buckets.WA_COD.adSpendMarketplace +
    buckets.WA_COD.adSpendOther;
  buckets.WA_TF.adSpend =
    buckets.WA_TF.adSpendMeta +
    buckets.WA_TF.adSpendGoogle +
    buckets.WA_TF.adSpendMarketplace +
    buckets.WA_TF.adSpendOther;

  // Returns / RTS Real Losses & Counts (basis return_date)
  for (const r of rtsRes.rows) {
    const loss = Number(r.total_real_loss || 0);
    const ch = r.channel_code;
    const parent = buckets[r.parent_channel] ? r.parent_channel : "OTHER";

    if (ch === "WA_COD") {
      buckets.WA_COD.rtsLoss += loss;
      buckets.WA_COD.rtsCount += 1;
    } else if (ch === "WA_TF") {
      buckets.WA_TF.rtsLoss += loss;
      buckets.WA_TF.rtsCount += 1;
    }

    buckets[parent].rtsLoss += loss;
    buckets[parent].rtsCount += 1;
    buckets.TOTAL.rtsLoss += loss;
    buckets.TOTAL.rtsCount += 1;
  }

  // OPEX Expenses (General vs Channel-Specific — Pro-Rata Harian bila memiliki rentang end_date)
  let generalOpex = 0;
  const opexByCategory = {};
  const generalOpexByCategory = {};
  for (const ex of opexRes.rows) {
    const amt = opexRecurring.computeProratedOpex(ex, since, until).prorated;
    if (amt <= 0) continue;
    const alloc = String(ex.allocated_channel || "GENERAL").toUpperCase();
    opexByCategory[ex.category] = (opexByCategory[ex.category] || 0) + amt;

    if (WA_SUB_CHANNELS.has(alloc)) {
      buckets[alloc].allocatedOpex += amt;
      buckets.WHATSAPP.allocatedOpex += amt;
      buckets.TOTAL.allocatedOpex += amt;
    } else if (PARENT_CHANNELS.has(alloc)) {
      buckets[alloc].allocatedOpex += amt;
      buckets.TOTAL.allocatedOpex += amt;
      if (alloc === "WHATSAPP") {
        const codOp = Math.round(amt * codRatio);
        buckets.WA_COD.allocatedOpex += codOp;
        buckets.WA_TF.allocatedOpex += amt - codOp;
      }
    } else {
      generalOpex += amt;
      generalOpexByCategory[ex.category] = (generalOpexByCategory[ex.category] || 0) + amt;
    }
  }

  // Finalize derived metrics on every bucket
  Object.values(buckets).forEach((b) => {
    b.totalWeightKg = Number(b.totalWeightKg.toFixed(2));
    const totalAttempted = b.ordersCount + b.rtsCount;
    b.rtsRatePct = totalAttempted > 0 ? (b.rtsCount / totalAttempted) * 100 : 0;
    b.grossProfit = b.netRevenue - b.totalHppAndPacking;
    b.grossMarginPct = b.netRevenue > 0 ? (b.grossProfit / b.netRevenue) * 100 : 0;
    b.channelNetProfit =
      b.grossProfit - b.adSpend - b.rtsLoss - b.commission - b.allocatedOpex;
    b.netMarginPct = b.grossOmzet > 0 ? (b.channelNetProfit / b.grossOmzet) * 100 : 0;
    b.netRoas = b.adSpend > 0 ? b.netRevenue / b.adSpend : null;
  });

  // Pecahan omzet WhatsApp per metode bayar — dipakai untuk bar pembanding COD vs Transfer
  buckets.WHATSAPP.waCodOmzet = buckets.WA_COD.grossOmzet;
  buckets.WHATSAPP.waTfOmzet = buckets.WA_TF.grossOmzet;

  const bottomLineNetProfit = buckets.TOTAL.channelNetProfit - generalOpex;
  const bottomLineMarginPct =
    buckets.TOTAL.grossOmzet > 0
      ? (bottomLineNetProfit / buckets.TOTAL.grossOmzet) * 100
      : 0;

  // Format Pending Settlements Summary
  const pendingSettlements = {
    totalAmount: 0,
    totalOrders: 0,
    periodAmount: Number(periodPendingRes.rows[0]?.pending_amount || 0),
    periodOrders: Number(periodPendingRes.rows[0]?.cnt || 0),
    byGroup: {
      shopeeEscrow: { label: "Shopee (Escrow Belum Cair)", count: 0, amount: 0 },
      tiktokEscrow: { label: "TikTok Shop (Escrow Belum Cair)", count: 0, amount: 0 },
      waCodAggregator: { label: "WhatsApp COD (Saldo Aggregator)", count: 0, amount: 0 },
      waTransferUnverified: { label: "WhatsApp Transfer (Menunggu Verifikasi)", count: 0, amount: 0 },
      otherEscrow: { label: "Marketplace Lainnya", count: 0, amount: 0 }
    }
  };

  for (const p of pendingRes.rows) {
    const cnt = Number(p.cnt || 0);
    const amt = Number(p.pending_amount || 0);
    pendingSettlements.totalOrders += cnt;
    pendingSettlements.totalAmount += amt;

    if (p.channel_code === "SHOPEE") {
      pendingSettlements.byGroup.shopeeEscrow.count += cnt;
      pendingSettlements.byGroup.shopeeEscrow.amount += amt;
    } else if (p.channel_code === "TIKTOK") {
      pendingSettlements.byGroup.tiktokEscrow.count += cnt;
      pendingSettlements.byGroup.tiktokEscrow.amount += amt;
    } else if (p.channel_code === "WA_COD") {
      pendingSettlements.byGroup.waCodAggregator.count += cnt;
      pendingSettlements.byGroup.waCodAggregator.amount += amt;
    } else if (p.channel_code === "WA_TF") {
      pendingSettlements.byGroup.waTransferUnverified.count += cnt;
      pendingSettlements.byGroup.waTransferUnverified.amount += amt;
    } else {
      pendingSettlements.byGroup.otherEscrow.count += cnt;
      pendingSettlements.byGroup.otherEscrow.amount += amt;
    }
  }

  return {
    since,
    until,
    mode,
    channels: [
      buckets.WA_COD,
      buckets.WA_TF,
      buckets.WHATSAPP,
      buckets.SHOPEE,
      buckets.TIKTOK,
      buckets.OTHER,
      buckets.TOTAL
    ],
    buckets,
    generalOpex,
    opexByCategory,
    generalOpexByCategory,
    bottomLineNetProfit,
    bottomLineMarginPct,
    pendingSettlements
  };
}

function shiftDateYmd(ymd, deltaDays) {
  const [y, m, d] = String(ymd).split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays));
  return dt.toISOString().split("T")[0];
}

function calcDeltaPct(curr, prev) {
  const c = Number(curr || 0);
  const p = Number(prev || 0);
  if (p === 0) return c === 0 ? 0 : null;
  return Number((((c - p) / Math.abs(p)) * 100).toFixed(1));
}

async function computePnlWithComparisonAndTargets({ since, until, mode = "order_date" }) {
  // Determine previous equivalent period
  const [sy, sm, sd] = String(since).split("-").map(Number);
  const [uy, um, ud] = String(until).split("-").map(Number);
  const sDate = new Date(Date.UTC(sy, sm - 1, sd));
  const uDate = new Date(Date.UTC(uy, um - 1, ud));
  const lastDayOfUntilMonth = new Date(Date.UTC(uy, um, 0)).getUTCDate();
  const isFullCalendarMonth = sd === 1 && sy === uy && sm === um && ud === lastDayOfUntilMonth;

  let prevSince;
  let prevUntil;
  if (isFullCalendarMonth) {
    const prevFirst = new Date(Date.UTC(sy, sm - 2, 1));
    const prevLast = new Date(Date.UTC(sy, sm - 1, 0));
    prevSince = prevFirst.toISOString().split("T")[0];
    prevUntil = prevLast.toISOString().split("T")[0];
  } else {
    const spanDays = Math.max(1, Math.round((uDate - sDate) / 86400000) + 1);
    prevUntil = shiftDateYmd(since, -1);
    prevSince = shiftDateYmd(prevUntil, -(spanDays - 1));
  }

  // Month-to-date window based on `until` month
  const mtdSince = `${uy}-${String(um).padStart(2, "0")}-01`;
  const mtdUntil = `${uy}-${String(um).padStart(2, "0")}-${String(lastDayOfUntilMonth).padStart(2, "0")}`;
  const isSameAsMtd = since === mtdSince && until === mtdUntil && mode === "order_date";

  const [current, previous, settings, mtdReport] = await Promise.all([
    computePnlReport({ since, until, mode }),
    computePnlReport({ since: prevSince, until: prevUntil, mode }),
    getSettingsMap(),
    isSameAsMtd ? Promise.resolve(null) : computePnlReport({ since: mtdSince, until: mtdUntil, mode: "order_date" })
  ]);

  const mtd = mtdReport || current;
  const targets = {
    gross_omzet_target: Number(settings.monthly_targets?.gross_omzet_target || 150000000),
    net_profit_target: Number(settings.monthly_targets?.net_profit_target || 35000000),
    total_orders_target: Number(settings.monthly_targets?.total_orders_target || 1500)
  };

  const now = new Date();
  const isCurrentMonth = now.getFullYear() === uy && (now.getMonth() + 1) === um;
  const daysPassed = isCurrentMonth ? Math.max(1, now.getDate()) : lastDayOfUntilMonth;
  const runRateFactor = lastDayOfUntilMonth / daysPassed;

  const monthNames = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

  const comparison = {
    prevSince,
    prevUntil,
    label: isFullCalendarMonth ? "vs Bulan Lalu" : "vs Periode Sebelumnya",
    prevGrossOmzet: previous.buckets.TOTAL.grossOmzet,
    prevNetProfit: previous.bottomLineNetProfit,
    prevTotalOrders: previous.buckets.TOTAL.ordersCount,
    prevTotalAds: previous.buckets.TOTAL.adSpend,
    prevMarginPct: previous.bottomLineMarginPct,
    deltaGrossPct: calcDeltaPct(current.buckets.TOTAL.grossOmzet, previous.buckets.TOTAL.grossOmzet),
    deltaNetProfitPct: calcDeltaPct(current.bottomLineNetProfit, previous.bottomLineNetProfit),
    deltaOrdersPct: calcDeltaPct(current.buckets.TOTAL.ordersCount, previous.buckets.TOTAL.ordersCount),
    deltaAdsPct: calcDeltaPct(current.buckets.TOTAL.adSpend, previous.buckets.TOTAL.adSpend),
    deltaMarginPts: Number((current.bottomLineMarginPct - previous.bottomLineMarginPct).toFixed(1)),
    byChannel: {
      WHATSAPP: { prevNetProfit: previous.buckets.WHATSAPP.channelNetProfit, deltaPct: calcDeltaPct(current.buckets.WHATSAPP.channelNetProfit, previous.buckets.WHATSAPP.channelNetProfit) },
      SHOPEE: { prevNetProfit: previous.buckets.SHOPEE.channelNetProfit, deltaPct: calcDeltaPct(current.buckets.SHOPEE.channelNetProfit, previous.buckets.SHOPEE.channelNetProfit) },
      TIKTOK: { prevNetProfit: previous.buckets.TIKTOK.channelNetProfit, deltaPct: calcDeltaPct(current.buckets.TIKTOK.channelNetProfit, previous.buckets.TIKTOK.channelNetProfit) },
      OTHER: { prevNetProfit: previous.buckets.OTHER.channelNetProfit, deltaPct: calcDeltaPct(current.buckets.OTHER.channelNetProfit, previous.buckets.OTHER.channelNetProfit) }
    }
  };

  const monthlyTargetProgress = {
    monthLabel: `${monthNames[um - 1] || ""} ${uy}`,
    basisMode: "order_date",
    mtdSince,
    mtdUntil,
    daysPassed,
    daysInMonth: lastDayOfUntilMonth,
    targets,
    actual: {
      grossOmzet: mtd.buckets.TOTAL.grossOmzet,
      netProfit: mtd.bottomLineNetProfit,
      ordersCount: mtd.buckets.TOTAL.ordersCount
    },
    progressPct: {
      grossOmzet: targets.gross_omzet_target > 0 ? Number(((mtd.buckets.TOTAL.grossOmzet / targets.gross_omzet_target) * 100).toFixed(1)) : 0,
      netProfit: targets.net_profit_target > 0 ? Number(((mtd.bottomLineNetProfit / targets.net_profit_target) * 100).toFixed(1)) : 0,
      ordersCount: targets.total_orders_target > 0 ? Number(((mtd.buckets.TOTAL.ordersCount / targets.total_orders_target) * 100).toFixed(1)) : 0
    },
    forecast: {
      projectedGrossOmzet: Math.round(mtd.buckets.TOTAL.grossOmzet * runRateFactor),
      projectedNetProfit: Math.round(mtd.bottomLineNetProfit * runRateFactor),
      projectedOrders: Math.round(mtd.buckets.TOTAL.ordersCount * runRateFactor)
    }
  };

  return {
    ...current,
    comparison,
    monthlyTargetProgress
  };
}

module.exports = {
  getSettingsMap,
  getActiveSkus,
  calculateOrderFinancials,
  computePnlReport,
  computePnlWithComparisonAndTargets
};
