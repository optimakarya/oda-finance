/**
 * Reconciliation & Regression Tests for Profit per Channel (K1, K2, K3-migration, K4)
 * Runs against in-memory PostgreSQL (pg-mem) with external webhooks disabled.
 *
 * NOTE on K1:
 *   `pg-mem` does not use the `pg` wire protocol type parser (`types.setTypeParser(1082, ...)`).
 *   This suite verifies `serializeParam` (local Date -> YYYY-MM-DD) and that `pg.types.getTypeParser(1082)`
 *   returns raw strings, while full end-to-end DATE round-trip must be verified against real PostgreSQL.
 */
process.env.USE_IN_MEMORY_PG = "true";
process.env.SKIP_PREVIEW_SEED = "true";
process.env.N8N_WEBHOOK_ENABLED = "false";
process.env.N8N_WEBHOOK_FORM_URL = "";
process.env.N8N_WEBHOOK_META_URL = "";

const assert = require("assert");
const pg = require("pg");
const { createApp } = require("../server/server");
const { query, todayWib } = require("../server/db/pool");
const { computePnlReport, calculateOrderFinancials, getActiveSkus, getSettingsMap } = require("../server/services/profitService");
const { parseMoney, reconcileSettlementRows } = require("../server/services/orderService");
const { upsertAggregatedDailyMetaMap } = require("../server/services/metaAdsService");
const { serializeParam } = require("../server/services/crud");

function assertReconciled(r, ctx = "") {
  const B = r.buckets;
  const sum = (keys, f) => keys.reduce((s, k) => s + B[k][f], 0);
  const additive = [
    "ordersCount",
    "settledOrdersCount",
    "estimatedOrdersCount",
    "rtsCount",
    "grossOmzet",
    "shippingCost",
    "platformOrCodFee",
    "otherDeductions",
    "totalDeductions",
    "netRevenue",
    "estimatedNetRevenue",
    "hppProduct",
    "hppBonus",
    "packingCost",
    "totalHppAndPacking",
    "grossProfit",
    "adSpendMeta",
    "adSpendGoogle",
    "adSpendMarketplace",
    "adSpendOther",
    "adSpend",
    "rtsLoss",
    "commission",
    "allocatedOpex",
    "channelNetProfit"
  ];

  for (const f of additive) {
    assert.strictEqual(
      B.WA_COD[f] + B.WA_TF[f],
      B.WHATSAPP[f],
      `${ctx}: WA_COD + WA_TF !== WHATSAPP for ${f} (${B.WA_COD[f]} + ${B.WA_TF[f]} !== ${B.WHATSAPP[f]})`
    );
    assert.strictEqual(
      sum(["WHATSAPP", "SHOPEE", "TIKTOK", "OTHER"], f),
      B.TOTAL[f],
      `${ctx}: sum(parents) !== TOTAL for ${f}`
    );
  }

  for (const k of Object.keys(B)) {
    const b = B[k];
    const expectedNet =
      b.netRevenue -
      b.totalHppAndPacking -
      b.adSpend -
      b.rtsLoss -
      b.commission -
      b.allocatedOpex;
    assert.ok(
      Math.abs(expectedNet - b.channelNetProfit) < 0.5,
      `${ctx}: ${k} channelNetProfit mismatch (${expectedNet} vs ${b.channelNetProfit})`
    );
    for (const f of Object.keys(b)) {
      if (typeof b[f] === "number") {
        assert.ok(Number.isFinite(b[f]), `${ctx}: ${k}.${f} is not finite (${b[f]})`);
      }
    }
  }

  assert.strictEqual(
    B.TOTAL.channelNetProfit - r.generalOpex,
    r.bottomLineNetProfit,
    `${ctx}: TOTAL.channelNetProfit - generalOpex !== bottomLineNetProfit`
  );
}

async function resetTables() {
  for (const t of ["order_items", "returns_rts", "orders", "ad_spends", "opex_expenses"]) {
    await query(`DELETE FROM ${t}`);
  }
}

async function run() {
  const app = await createApp();
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://localhost:${port}/api`;
  const range = { since: "2026-12-01", until: "2026-12-31" };

  async function req(path, { method = "GET", body, cookie } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (cookie) headers["Cookie"] = cookie;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const setCookie = res.headers.get("set-cookie");
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, cookie: setCookie ? setCookie.split(";")[0] : cookie };
  }

  try {
    const login = await req("/auth/login", {
      method: "POST",
      body: { username: "owner", password: process.env.DEFAULT_OWNER_PASSWORD || "oda_owner_2026" }
    });
    assert.strictEqual(login.status, 200, "Owner login must succeed");
    const cookie = login.cookie;

    // -----------------------------------------------------------------------
    // T-K1: Date serialization & pg OID 1082 parser
    // -----------------------------------------------------------------------
    console.log("1. T-K1: Date serialization & pg DATE parser...");
    const localDate = new Date(2026, 11, 10); // 2026-12-10 00:00:00 local time
    assert.strictEqual(
      serializeParam(localDate),
      "2026-12-10",
      "serializeParam must format local Date without UTC -1 day shift"
    );
    assert.strictEqual(
      pg.types.getTypeParser(1082)("2026-12-10"),
      "2026-12-10",
      "pg OID 1082 DATE parser must return raw YYYY-MM-DD string"
    );
    console.log("   ✔ T-K1 unit checks OK (Note: full round-trip requires real PostgreSQL)");

    // -----------------------------------------------------------------------
    // T-K2a: Ad spend attribution for WA_COD / WA_TF & rejection of TOTAL
    // -----------------------------------------------------------------------
    console.log("2. T-K2a: Ad spend sub-channel aggregation & validation...");
    await resetTables();
    await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-WA-COD-1",
        order_date: "2026-12-10",
        customer_name: "Buyer COD",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-WA-TF-1",
        order_date: "2026-12-10",
        customer_name: "Buyer TF",
        payment_method: "BANK_TRANSFER",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });

    const addAd = (target_channel, raw_spend) =>
      req("/ad-spends", {
        method: "POST",
        cookie,
        body: {
          spend_date: "2026-12-10",
          end_date: "2026-12-10",
          platform: "META",
          target_channel,
          raw_spend,
          tax_pct: 0
        }
      });

    assert.strictEqual((await addAd("WHATSAPP", 10000)).status, 201);
    assert.strictEqual((await addAd("WA_COD", 5000)).status, 201);
    assert.strictEqual((await addAd("WA_TF", 3000)).status, 201);
    assert.strictEqual((await addAd("TOTAL", 7000)).status, 400, "target_channel=TOTAL must be rejected");

    let r = await computePnlReport(range);
    assertReconciled(r, "T-K2a");
    assert.strictEqual(r.buckets.WA_COD.adSpend, 10000, "WA_COD gets 5k direct + 5k split");
    assert.strictEqual(r.buckets.WA_TF.adSpend, 8000, "WA_TF gets 3k direct + 5k split");
    assert.strictEqual(r.buckets.WHATSAPP.adSpend, 18000, "WHATSAPP includes direct sub-channel ads");
    assert.strictEqual(r.buckets.TOTAL.adSpend, 18000, "TOTAL counts each ad once");
    console.log("   ✔ T-K2a OK");

    // -----------------------------------------------------------------------
    // T-K2b: OPEX sub-channel aggregation & validation
    // -----------------------------------------------------------------------
    console.log("3. T-K2b: OPEX sub-channel aggregation & validation...");
    const addOpex = (allocated_channel, amount, category = "OPERASIONAL") =>
      req("/opex", {
        method: "POST",
        cookie,
        body: { expense_date: "2026-12-10", category, allocated_channel, amount }
      });

    assert.strictEqual((await addOpex("WA_COD", 100000, "Gaji CS")).status, 201);
    assert.strictEqual((await addOpex("SHOPEE", 20000, "Promo Shopee")).status, 201);
    assert.strictEqual((await addOpex("GENERAL", 30000, "Listrik")).status, 201);
    assert.strictEqual((await addOpex("TOTAL", 50000, "Sewa")).status, 400, "allocated_channel=TOTAL must be rejected");

    r = await computePnlReport(range);
    assertReconciled(r, "T-K2b");
    assert.strictEqual(r.buckets.WA_COD.allocatedOpex, 100000);
    assert.strictEqual(r.buckets.WHATSAPP.allocatedOpex, 100000);
    assert.strictEqual(r.buckets.SHOPEE.allocatedOpex, 20000);
    assert.strictEqual(r.buckets.TOTAL.allocatedOpex, 120000);
    assert.strictEqual(r.generalOpex, 30000);
    console.log("   ✔ T-K2b OK");

    // -----------------------------------------------------------------------
    // T-K3: RTS mark-rts idempotency & unique index
    // -----------------------------------------------------------------------
    console.log("4. T-K3: RTS mark-rts idempotency & unique returns_rts...");
    await resetTables();
    const rtsOrder = await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-RTS-1",
        order_date: "2026-12-10",
        customer_name: "Buyer RTS",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    const orderId = rtsOrder.data.order.id;
    const firstMark = await req(`/orders/${orderId}/mark-rts`, { method: "POST", cookie, body: {} });
    assert.strictEqual(firstMark.status, 200);
    const secondMark = await req(`/orders/${orderId}/mark-rts`, { method: "POST", cookie, body: {} });
    assert.strictEqual(secondMark.status, 409, "Second mark-rts on same order must return 409");

    const rtsRows = await query("SELECT id FROM returns_rts WHERE order_id = $1", [orderId]);
    assert.strictEqual(rtsRows.rows.length, 1, "Only 1 returns_rts row may exist per order");

    r = await computePnlReport(range);
    assertReconciled(r, "T-K3");
    assert.strictEqual(r.buckets.TOTAL.rtsCount, 1);
    assert.strictEqual(r.buckets.TOTAL.ordersCount, 0);
    console.log("   ✔ T-K3 OK");

    // -----------------------------------------------------------------------
    // T-K4: VOID non-RTS excluded; Cash mode requires actual_net_payout; labels/counts
    // -----------------------------------------------------------------------
    console.log("5. T-K4: VOID exclusion & Cash mode actual_net_payout guard...");
    await resetTables();
    const voidOrd = await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-VOID-1",
        order_date: "2026-12-10",
        customer_name: "Buyer VOID",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    await query("UPDATE orders SET finance_status = 'VOID' WHERE id = $1", [voidOrd.data.order.id]);

    r = await computePnlReport(range);
    assertReconciled(r, "T-K4a");
    assert.strictEqual(r.buckets.TOTAL.ordersCount, 0, "VOID non-RTS order must not count as active order");
    assert.strictEqual(r.buckets.TOTAL.grossOmzet, 0);

    // T-K4b: SETTLED with null actual_net_payout in settled_date mode
    await resetTables();
    const nullAct = await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-NULLACT-1",
        order_date: "2026-12-10",
        customer_name: "Buyer NullActual",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    await query(
      "UPDATE orders SET finance_status = 'SETTLED', settled_date = '2026-12-11', actual_net_payout = NULL WHERE id = $1",
      [nullAct.data.order.id]
    );
    const cashRes = await computePnlReport({ ...range, mode: "settled_date" });
    assertReconciled(cashRes, "T-K4b");
    assert.strictEqual(cashRes.buckets.TOTAL.ordersCount, 0, "Cash mode must ignore SETTLED order without actual_net_payout");
    assert.strictEqual(cashRes.buckets.TOTAL.netRevenue, 0);

    // T-K4c: Settled vs Estimated counts in order_date mode
    await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-EST-1",
        order_date: "2026-12-10",
        customer_name: "Buyer Est",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    await query(
      "UPDATE orders SET actual_net_payout = 87000 WHERE id = $1",
      [nullAct.data.order.id]
    );
    const ordRes = await computePnlReport({ ...range, mode: "order_date" });
    assertReconciled(ordRes, "T-K4c");
    assert.strictEqual(ordRes.buckets.TOTAL.ordersCount, 2);
    assert.strictEqual(ordRes.buckets.TOTAL.settledOrdersCount, 1);
    assert.strictEqual(ordRes.buckets.TOTAL.estimatedOrdersCount, 1);
    console.log("   ✔ T-K4 OK");

    // -----------------------------------------------------------------------
    // T-S1: Channel/Parent drift & QRIS classification
    // -----------------------------------------------------------------------
    console.log("6. T-S1: Channel/Parent drift & QRIS classification...");
    await resetTables();
    const dr1 = await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-DR-1",
        order_date: "2026-12-10",
        customer_name: "Drift 1",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    await req(`/orders/${dr1.data.order.id}`, {
      method: "PUT",
      cookie,
      body: { payment_method: "BANK_TRANSFER" }
    });
    const dr2 = await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-DR-2",
        order_date: "2026-12-10",
        customer_name: "Drift 2",
        channel_code: "WA_COD",
        payment_method: "COD",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    await req(`/orders/${dr2.data.order.id}`, {
      method: "PUT",
      cookie,
      body: { channel_code: "SHOPEE" }
    });
    const [skus, settings] = await Promise.all([getActiveSkus(), getSettingsMap()]);
    const qrisFin = calculateOrderFinancials(
      { order_date: "2026-12-10", payment_method: "QRIS", gross_amount: 50000, items: [{ sku_code: "PEDAS_250G", qty: 1 }] },
      skus,
      settings
    );
    assert.strictEqual(qrisFin.channel_code, "WA_TF", "QRIS must map to WA_TF");

    r = await computePnlReport(range);
    assertReconciled(r, "T-S1");
    assert.strictEqual(r.buckets.WA_TF.ordersCount, 1);
    assert.strictEqual(r.buckets.WA_COD.ordersCount, 0);
    assert.strictEqual(r.buckets.SHOPEE.ordersCount, 1);
    console.log("   ✔ T-S1 OK");

    // -----------------------------------------------------------------------
    // T-S2 & T-S4: generalOpexByCategory & multi-day ad spend pro-rata
    // -----------------------------------------------------------------------
    console.log("7. T-S2 & T-S4: generalOpexByCategory & pro-rata multi-day ads...");
    await resetTables();
    await req("/opex", {
      method: "POST",
      cookie,
      body: { expense_date: "2026-12-10", category: "Promo WA", allocated_channel: "WHATSAPP", amount: 15000 }
    });
    await req("/opex", {
      method: "POST",
      cookie,
      body: { expense_date: "2026-12-10", category: "Listrik", allocated_channel: "GENERAL", amount: 30000 }
    });
    await req("/ad-spends", {
      method: "POST",
      cookie,
      body: {
        spend_date: "2026-12-01",
        end_date: "2026-12-07",
        platform: "GOOGLE",
        target_channel: "WHATSAPP",
        raw_spend: 700000,
        tax_pct: 0
      }
    });
    const pr57 = await computePnlReport({ since: "2026-12-05", until: "2026-12-07" });
    assertReconciled(pr57, "T-S4_5to7");
    assert.strictEqual(pr57.buckets.TOTAL.adSpend, 300000, "3/7 of 700k = 300k");

    const pr11 = await computePnlReport({ since: "2026-12-01", until: "2026-12-01" });
    assertReconciled(pr11, "T-S4_1to1");
    assert.strictEqual(pr11.buckets.TOTAL.adSpend, 100000, "1/7 of 700k = 100k");

    const prFull = await computePnlReport(range);
    assertReconciled(prFull, "T-S2_full");
    assert.strictEqual(prFull.buckets.TOTAL.adSpend, 700000);
    assert.deepStrictEqual(prFull.generalOpexByCategory, { Listrik: 30000 }, "generalOpexByCategory must exclude channel OPEX");
    console.log("   ✔ T-S2 & T-S4 OK");

    // -----------------------------------------------------------------------
    // T-S3: RTS basis return_date, revert cleanup, settlement conflict
    // -----------------------------------------------------------------------
    console.log("8. T-S3: RTS return_date basis, revert cleanup, & settlement conflict...");
    await resetTables();
    const rtsDec = await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-RTS-DEC",
        order_date: "2026-12-30",
        customer_name: "Buyer CrossMonth",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    const rtsDecId = rtsDec.data.order.id;
    await req(`/orders/${rtsDecId}/mark-rts`, {
      method: "POST",
      cookie,
      body: { return_date: "2027-01-03" }
    });
    const decPnl = await computePnlReport({ since: "2026-12-01", until: "2026-12-31" });
    const janPnl = await computePnlReport({ since: "2027-01-01", until: "2027-01-31" });
    assertReconciled(decPnl, "T-S3_dec");
    assertReconciled(janPnl, "T-S3_jan");
    assert.strictEqual(decPnl.buckets.TOTAL.rtsCount, 0);
    assert.strictEqual(decPnl.buckets.TOTAL.rtsLoss, 0);
    assert.strictEqual(janPnl.buckets.TOTAL.rtsCount, 1);
    assert.ok(janPnl.buckets.TOTAL.rtsLoss > 0);

    // Settlement on RTS order must not resurrect it
    const conflictOut = await reconcileSettlementRows(
      [{ "No. Pesanan": "RECON-RTS-DEC", "Total Penghasilan": "80000" }],
      { actor: { username: "audit", role: "owner" }, settledDate: "2027-01-04", sourceLabel: "test" }
    );
    assert.strictEqual(conflictOut.conflicts.length, 1);
    assert.strictEqual(conflictOut.settled, 0);

    // Revert RTS -> DELIVERED deletes returns_rts row
    await req(`/orders/${rtsDecId}`, {
      method: "PUT",
      cookie,
      body: { delivery_status: "DELIVERED", finance_status: "ESTIMATED" }
    });
    const janAfterRevert = await computePnlReport({ since: "2027-01-01", until: "2027-01-31" });
    assert.strictEqual(janAfterRevert.buckets.TOTAL.rtsCount, 0);
    assert.strictEqual(janAfterRevert.buckets.TOTAL.rtsLoss, 0);
    console.log("   ✔ T-S3 OK");

    // -----------------------------------------------------------------------
    // T-S5, T-S9, T-S10: parseMoney, idempotent settlement, Meta sync guard, todayWib
    // -----------------------------------------------------------------------
    console.log("9. T-S5, T-S9, T-S10: parseMoney, idempotent settlement, Meta guard, todayWib...");
    assert.strictEqual(parseMoney("1,250.50"), 1250.5);
    assert.strictEqual(parseMoney("1250.5"), 1250.5);
    assert.strictEqual(parseMoney("1.250.500"), 1250500);
    assert.strictEqual(parseMoney("-5.000"), -5000);
    assert.strictEqual(parseMoney("(5.000)"), -5000);

    await resetTables();
    await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-SET-1",
        order_date: "2026-12-10",
        customer_name: "Buyer Settle",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    const s1 = await reconcileSettlementRows(
      [{ "No. Pesanan": "RECON-SET-1", "Total Penghasilan": "80000" }],
      { actor: { username: "audit", role: "owner" }, settledDate: "2026-12-12", sourceLabel: "f1" }
    );
    const s2 = await reconcileSettlementRows(
      [{ "No. Pesanan": "RECON-SET-1", "Total Penghasilan": "80000" }],
      { actor: { username: "audit", role: "owner" }, settledDate: "2026-12-20", sourceLabel: "f2" }
    );
    assert.strictEqual(s1.settled, 1);
    assert.strictEqual(s2.settled, 0);
    assert.strictEqual(s2.skippedDuplicate, 1);

    // S9: Meta sync skips dates with manual META entry
    await req("/ad-spends", {
      method: "POST",
      cookie,
      body: { spend_date: "2026-12-10", end_date: "2026-12-10", platform: "META", target_channel: "WHATSAPP", raw_spend: 50000, tax_pct: 0 }
    });
    const dailyMap = new Map([["2026-12-10", { rawSpend: 50000, accountNames: new Set(["Acc1"]) }]]);
    const syncOut = await upsertAggregatedDailyMetaMap({ dailyMap, cleanedIds: ["123"], taxPct: 0, actor: { username: "audit", role: "owner" } });
    assert.strictEqual(syncOut.syncedCount, 0);
    assert.deepStrictEqual(syncOut.skippedManualDates, ["2026-12-10"]);

    // S10: todayWib format
    assert.match(todayWib(), /^\d{4}-\d{2}-\d{2}$/);
    console.log("   ✔ T-S5, T-S9, T-S10 OK");

    // -----------------------------------------------------------------------
    // T-S6, T-S7, T-R1, T-R2, T-R4
    // -----------------------------------------------------------------------
    console.log("10. T-S6, T-S7, T-R1, T-R2, T-R4: SKU validation, marketplace fee footing, CS commission, period pending, 50/50 split, date validation, PUT /returns merge...");
    // S6: Unknown explicit SKU rejected with 400
    const badSkuRes = await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-BAD-SKU",
        order_date: "2026-12-10",
        customer_name: "Bad SKU",
        payment_method: "COD",
        gross_amount: 50000,
        items: [{ sku_code: "TYPO_SKU_XYZ", qty: 1 }]
      }
    });
    assert.strictEqual(badSkuRes.status, 400, "Unknown explicit SKU must return 400");

    // S6: Marketplace fee footing when estimated_net_payout & shipping_cost are both provided
    const mpFin = calculateOrderFinancials(
      { marketplace: "Shopee", gross_amount: 100000, shipping_cost: 12000, estimated_net_payout: 80000, items: [{ sku_code: "PEDAS_250G", qty: 1 }] },
      skus,
      settings
    );
    assert.strictEqual(mpFin.shipping_cost + mpFin.platform_or_cod_fee + mpFin.other_deductions, 20000, "shipping + fee + other must equal gross - estimated_net_payout");

    // S7: CS commission only accrued on DELIVERED, not PROCESSING; periodPendingSettlements
    await resetTables();
    const procOrd = await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-COMM-1",
        order_date: "2026-12-10",
        customer_name: "Comm Test",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        delivery_status: "PROCESSING",
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    assert.strictEqual(Number(procOrd.data.order.cs_commission), 0, "PROCESSING order must have 0 default CS commission");
    const delivOrd = await req(`/orders/${procOrd.data.order.id}`, {
      method: "PUT",
      cookie,
      body: { delivery_status: "DELIVERED" }
    });
    assert.ok(Number(delivOrd.data.order.cs_commission) > 0, "DELIVERED order must accrue CS commission");

    // Test cs_commission_mode = "on_create"
    const setOnCreate = await req("/settings/operational_costs", {
      method: "PUT",
      cookie,
      body: { ...settings.operational_costs, cs_commission_mode: "on_create" }
    });
    assert.strictEqual(setOnCreate.status, 200);
    const onCreateOrd = await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-COMM-CREATE",
        order_date: "2026-12-10",
        customer_name: "Comm OnCreate",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        delivery_status: "PROCESSING",
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    assert.ok(Number(onCreateOrd.data.order.cs_commission) > 0, "on_create mode must accrue CS commission on PROCESSING");
    const rtsOnCreate = await req(`/orders/${onCreateOrd.data.order.id}`, {
      method: "PUT",
      cookie,
      body: { delivery_status: "RTS" }
    });
    assert.strictEqual(Number(rtsOnCreate.data.order.cs_commission), 0, "RTS order must reset CS commission to 0");
    await req("/settings/operational_costs", {
      method: "PUT",
      cookie,
      body: { ...settings.operational_costs, cs_commission_mode: "on_delivered" }
    });

    await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-PEND-JAN",
        order_date: "2027-01-05",
        customer_name: "Pending Jan",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    const decPend = await computePnlReport(range);
    assert.strictEqual(decPend.pendingSettlements.totalOrders, 2);
    assert.strictEqual(decPend.pendingSettlements.periodOrders, 1, "periodOrders must only count orders in [since, until]");

    // R1: 50/50 split when 0 omzet & 0 orders
    await resetTables();
    await req("/ad-spends", {
      method: "POST",
      cookie,
      body: { spend_date: "2026-12-10", end_date: "2026-12-10", platform: "META", target_channel: "WHATSAPP", raw_spend: 10000, tax_pct: 0 }
    });
    const split50 = await computePnlReport(range);
    assertReconciled(split50, "T-R1");
    assert.strictEqual(split50.buckets.WA_COD.adSpend, 5000);
    assert.strictEqual(split50.buckets.WA_TF.adSpend, 5000);

    // R2: invalid date / since > until rejected with 400
    assert.strictEqual((await req("/pnl/summary?since=abc&until=2026-12-31", { cookie })).status, 400);
    assert.strictEqual((await req("/pnl/summary?since=2026-12-31&until=2026-12-01", { cookie })).status, 400);

    // R4: PUT /returns/:id preserves existing fields
    const rtsCreate = await req("/returns", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-RET-MERGE",
        return_date: "2026-12-15",
        channel_code: "SHOPEE",
        outbound_shipping_loss: 10000,
        return_shipping_loss: 5000,
        is_restocked: true
      }
    });
    const rtsUpd = await req(`/returns/${rtsCreate.data.row.id}`, {
      method: "PUT",
      cookie,
      body: { notes: "updated note" }
    });
    assert.strictEqual(rtsUpd.status, 200);
    assert.strictEqual(rtsUpd.data.row.channel_code, "SHOPEE", "PUT /returns must preserve channel_code");
    assert.strictEqual(rtsUpd.data.row.is_restocked, true, "PUT /returns must preserve is_restocked");

    // Target Bulanan consistency across order_date and settled_date modes
    await resetTables();
    await req("/orders", {
      method: "POST",
      cookie,
      body: {
        external_order_id: "RECON-TGT-1",
        order_date: "2026-12-23",
        customer_name: "Target Buyer",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 100000,
        shipping_cost: 10000,
        items: [{ sku_code: "PEDAS_250G", qty: 2 }]
      }
    });
    const pnlOrdMode = await req("/pnl/summary?since=2026-12-23&until=2026-12-23&mode=order_date", { cookie });
    const pnlCashMode = await req("/pnl/summary?since=2026-12-23&until=2026-12-23&mode=settled_date", { cookie });
    assert.strictEqual(pnlOrdMode.status, 200);
    assert.strictEqual(pnlCashMode.status, 200);
    assert.deepStrictEqual(
      pnlOrdMode.data.monthlyTargetProgress.actual,
      pnlCashMode.data.monthlyTargetProgress.actual,
      "monthlyTargetProgress.actual must stay consistent across order_date and settled_date modes"
    );

    // Regression: editing an API_AUTO Meta ad row marks it MANUAL so reload auto-sync does not overwrite it
    await resetTables();
    const autoMap = new Map([["2026-12-23", { rawSpend: 50000, accountNames: new Set(["Acc1"]) }]]);
    const syncInit = await upsertAggregatedDailyMetaMap({
      dailyMap: autoMap,
      cleanedIds: ["123"],
      taxPct: 11,
      actor: { username: "audit", role: "owner" }
    });
    assert.strictEqual(syncInit.syncedCount, 1);
    const autoRow = (await query("SELECT * FROM ad_spends WHERE spend_date = '2026-12-23'")).rows[0];
    assert.strictEqual(autoRow.source_type, "API_AUTO");

    const editAutoRes = await req(`/ad-spends/${autoRow.id}`, {
      method: "PUT",
      cookie,
      body: {
        spend_date: "2026-12-23",
        end_date: "2026-12-23",
        platform: "META",
        target_channel: "WHATSAPP",
        raw_spend: 75000,
        tax_pct: 11,
        source_type: "API_AUTO"
      }
    });
    assert.strictEqual(editAutoRes.status, 200);
    assert.strictEqual(editAutoRes.data.row.source_type, "MANUAL", "Edited API_AUTO row must switch to MANUAL");
    assert.strictEqual(Number(editAutoRes.data.row.raw_spend), 75000);

    // Simulate reload auto-sync from Meta API (returns old 50000) -> must NOT overwrite 75000
    const syncAfterEdit = await upsertAggregatedDailyMetaMap({
      dailyMap: autoMap,
      cleanedIds: ["123"],
      taxPct: 11,
      actor: { username: "audit", role: "owner" }
    });
    assert.strictEqual(syncAfterEdit.syncedCount, 0);
    assert.deepStrictEqual(syncAfterEdit.skippedManualDates, ["2026-12-23"]);
    const afterReloadRow = (await query("SELECT * FROM ad_spends WHERE id = $1", [autoRow.id])).rows[0];
    assert.strictEqual(Number(afterReloadRow.raw_spend), 75000, "Reload auto-sync must not overwrite edited raw_spend");
    console.log("   ✔ T-S6, T-S7, T-R1, T-R2, T-R4 OK");

    console.log("\n✅ ALL P&L RECONCILIATION TESTS PASSED!");
  } finally {
    server.close();
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("❌ TEST FAILED:", err);
    process.exit(1);
  });
