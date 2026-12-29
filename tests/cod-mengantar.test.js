/**
 * Automated Verification Suite for Piutang COD, Mengantar Integration & 24/7 Webhook Receiver
 */
process.env.USE_IN_MEMORY_PG = "true";
process.env.SKIP_PREVIEW_SEED = "true";
process.env.N8N_WEBHOOK_ENABLED = "false";
process.env.N8N_WEBHOOK_FORM_URL = "";
process.env.N8N_WEBHOOK_META_URL = "";
process.env.MENGANTAR_API_KEY = "";
process.env.WEBHOOK_INBOUND_SECRET = "test_secret_123";

const assert = require("assert");
const { createApp } = require("../server/server");
const { query } = require("../server/db/pool");
const cod = require("../server/services/codWebhookService");
const orderSvc = require("../server/services/orderService");

const REAL_MENGANTAR_PAYLOAD = {
  QTY: 2,
  _id: "6b2f4d9e6deee5cf5b027c83",
  TYPE: "PICKUP",
  price: 8500,
  WEIGHT: 1,
  isFlat: true,
  isPaid: true,
  status: "INBOUND",
  COD_FEE: 3696.2999999999997,
  apiData: { d_code: "SRG21618", o_code: "MDN20400", weight: 1, price_per_kg: 8500, current_status: "IN", freight_charge: 8500 },
  courier: "SiCepat",
  COD_FLAG: "YES",
  ORDER_ID: "26122622TQ8R",
  cnote_no: "999525175983",
  discount: 100,
  discountExtra: 0,
  createdAt: "2026-12-26T05:16:14.721Z",
  COD_AMOUNT: 111000,
  GOODS_DESC: "Sambal Pecel Bunda - Pedas Sedang (2) -",
  GOODS_AMOUNT: 111000,
  RECEIVER_NAME: "Beny Supriyatno",
  RECEIVER_ADDR1: "jl. Bima II no. 14-16, Perumahan Mapagan",
  RECEIVER_PHONE: "6281392553627",
  RECEIVER_DISTRICT: "UNGARAN BARAT",
  RECEIVER_CITY: "Kab. Semarang",
  RECEIVER_REGION: "JAWA TENGAH",
  receiverGl: { data: { JNE: { rate: 10 }, SiCepat: { rate: 0 } } },
  receiverScore: { rts: 0, delivered: 0 },
  _webhook_event: { courier: "SiCepat", cnote_no: "999525175983", order_id: "26122622TQ8R", status_category: "DELIVERY COURIER" },
  estimatedPrice: 12196.3,
  estimatedSpecialPrice: 12096,
  statusCategory: "ON PROCESS",
  lastStatusChange: "2026-12-29T01:36:00.000Z"
};

async function resetTables() {
  for (const t of ["webhook_logs", "cod_unmatched_shipments", "order_items", "returns_rts", "orders"]) {
    await query(`DELETE FROM ${t}`);
  }
}

async function run() {
  const app = await createApp();
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://localhost:${port}/api`;
  const rootBase = `http://localhost:${port}`;

  async function req(path, { method = "GET", body, cookie, abs = false } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (cookie) headers["Cookie"] = cookie;
    const res = await fetch(`${abs ? rootBase : base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const setCookie = res.headers.get("set-cookie");
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, cookie: setCookie ? setCookie.split(";")[0] : cookie };
  }

  try {
    const ownerLogin = await req("/auth/login", {
      method: "POST",
      body: { username: "owner", password: process.env.DEFAULT_OWNER_PASSWORD || "oda_owner_2026" }
    });
    assert.strictEqual(ownerLogin.status, 200);
    const ownerCookie = ownerLogin.cookie;

    const finLogin = await req("/auth/login", {
      method: "POST",
      body: { username: "finance", password: process.env.DEFAULT_FINANCE_PASSWORD || "oda_finance_2026" }
    });
    assert.strictEqual(finLogin.status, 200);
    const finCookie = finLogin.cookie;

    // 1. S-COD1: Net shipping after Mengantar discount + explicit COD_FEE + slimPayload
    console.log("1. Testing S-COD1 & R-COD2 (Net shipping after discount, COD_FEE, slimPayload)...");
    await resetTables();
    const ord1 = await req("/orders", {
      method: "POST",
      cookie: ownerCookie,
      body: {
        order_date: "2026-12-26",
        customer_name: "Beny Supriyatno",
        customer_wa: "081392553627",
        payment_method: "COD",
        aggregator: "Mengantar",
        gross_amount: 111000,
        shipping_cost: 0,
        items: [{ sku_code: "PEDAS_500G", qty: 2 }]
      }
    });
    assert.strictEqual(ord1.status, 201);
    const wh1 = await req("/webhook", { method: "POST", body: REAL_MENGANTAR_PAYLOAD, abs: true });
    assert.strictEqual(wh1.status, 200, JSON.stringify(wh1.data));
    assert.strictEqual(wh1.data.matchedUpdated, 1, JSON.stringify(wh1.data));

    const updated1 = (await query("SELECT * FROM orders WHERE id = $1", [ord1.data.order.id])).rows[0];
    assert.strictEqual(Number(updated1.shipping_cost), 8400, "Net shipping = 8500 - 100 discount (12096 - 3696)");
    assert.strictEqual(Number(updated1.platform_or_cod_fee), 3696, "COD fee rounded from COD_FEE");
    assert.strictEqual(Number(updated1.estimated_net_payout), 98904, "111000 - 8400 - 3696 = 98904");
    assert.strictEqual(updated1.resi_number, "999525175983");
    assert.strictEqual(updated1.mengantar_order_id, "26122622TQ8R");

    const logRow1 = (await query("SELECT raw_payload FROM webhook_logs LIMIT 1")).rows[0];
    const logPayload = typeof logRow1.raw_payload === "string" ? JSON.parse(logRow1.raw_payload) : logRow1.raw_payload;
    assert.strictEqual(logPayload.receiverGl, undefined, "receiverGl must be stripped by slimPayload");
    assert.strictEqual(logPayload.receiverScore, undefined, "receiverScore must be stripped by slimPayload");
    console.log("   ✔ S-COD1 & R-COD2 OK");

    // 2. K-COD1: Repeat order protection (must NOT hijack old SETTLED order)
    console.log("2. Testing K-COD1 (Repeat order does NOT hijack old SETTLED order)...");
    await resetTables();
    const oldSettled = await orderSvc.createOrder({
      order_date: "2026-09-15",
      customer_name: "Beny Supriyatno",
      customer_wa: "081392553627",
      payment_method: "COD",
      aggregator: "KiriminAja",
      gross_amount: 65000,
      shipping_cost: 14000,
      actual_net_payout: 48500,
      finance_status: "SETTLED",
      delivery_status: "DELIVERED",
      settled_date: "2026-09-20",
      items: [{ sku_code: "PEDAS_500G", qty: 1 }]
    }, { username: "audit", role: "owner" });

    const wh2 = await req("/webhook", { method: "POST", body: REAL_MENGANTAR_PAYLOAD, abs: true });
    assert.strictEqual(wh2.status, 200);
    assert.strictEqual(wh2.data.unmatched, 1, "New Mengantar shipment must go to unmatched instead of hijacking old SETTLED order");
    const oldCheck = (await query("SELECT shipping_cost, resi_number, finance_status FROM orders WHERE id = $1", [oldSettled.id])).rows[0];
    assert.strictEqual(Number(oldCheck.shipping_cost), 14000);
    assert.strictEqual(oldCheck.resi_number, null);
    console.log("   ✔ K-COD1 OK");

    // 3. K-COD2: 1-Click Create Order detects SKU + HPP, and remains editable
    console.log("3. Testing K-COD2 (1-Click Create Order auto-SKU + HPP + editable)...");
    const unmRow = (await query("SELECT * FROM cod_unmatched_shipments WHERE resolution_status = 'OPEN' LIMIT 1")).rows[0];
    assert.ok(unmRow, "Unmatched shipment must exist");
    const created1Click = await req(`/finance/unmatched-shipments/${unmRow.id}/create-order`, { method: "POST", cookie: ownerCookie });
    assert.strictEqual(created1Click.status, 201);
    const createdOrd = created1Click.data.order;
    assert.strictEqual(Number(createdOrd.shipping_cost), 8400);
    assert.strictEqual(Number(createdOrd.platform_or_cod_fee), 3696);
    assert.strictEqual(Number(createdOrd.total_hpp_product), 56000, "2x PEDAS_500G HPP = 56000");
    assert.ok(createdOrd.items_summary.includes("Pedas Sedang 500g"));

    // Editable afterward if user wants to change SKU
    const editSku = await req(`/orders/${createdOrd.id}`, {
      method: "PUT",
      cookie: ownerCookie,
      body: { items: [{ sku_code: "ORI_500G", qty: 2, bonus_type: "REGULAR" }] }
    });
    assert.strictEqual(editSku.status, 200);
    assert.strictEqual(Number(editSku.data.order.total_hpp_product), 54000, "Edited to 2x ORI_500G HPP = 54000");
    console.log("   ✔ K-COD2 OK");

    // 4. K-COD3: Shopee COD does NOT leak into Piutang COD & cod-settle
    console.log("4. Testing K-COD3 (Isolate WA COD from Marketplace COD)...");
    await resetTables();
    const shpCod = await orderSvc.createOrder({
      external_order_id: "SHP-COD-TEST",
      marketplace: "Shopee",
      order_date: "2026-12-26",
      customer_name: "Pembeli Shopee COD",
      payment_method: "COD",
      gross_amount: 81000,
      items: [{ sku_code: "PEDAS_250G", qty: 3 }]
    }, { username: "audit", role: "owner" });
    const recRes = await req("/finance/cod-receivables?status=UNSETTLED", { cookie: finCookie });
    assert.strictEqual(recRes.status, 200);
    assert.strictEqual(recRes.data.rows.length, 0, "Shopee COD must NOT appear in Piutang COD");
    assert.strictEqual(recRes.data.webhookSecretValue, "", "Non-owner finance must NOT receive plaintext webhookSecretValue");
    const settleShp = await req("/finance/cod-settle", { method: "POST", cookie: finCookie, body: { orderIds: [shpCod.id] } });
    assert.strictEqual(settleShp.data.settledCount, 0, "cod-settle must ignore Marketplace COD");
    console.log("   ✔ K-COD3 & S-COD5 OK");

    // 5. S-COD3 & S-COD4: Underscore RTS status & SETTLED order protection against RTS webhook
    console.log("5. Testing S-COD3 & S-COD4 (RETURN_TO_SHIPPER & SETTLED RTS guard)...");
    await resetTables();
    const settledWa = await orderSvc.createOrder({
      external_order_id: "WA-SETTLED-GUARD",
      order_date: "2026-12-26",
      customer_name: "Sudah Cair",
      customer_wa: "081234567899",
      resi_number: "RESI-GUARD-1",
      payment_method: "COD",
      aggregator: "Mengantar",
      gross_amount: 100000,
      shipping_cost: 8400,
      actual_net_payout: 88000,
      finance_status: "SETTLED",
      delivery_status: "DELIVERED",
      settled_date: "2026-12-28",
      items: [{ sku_code: "PEDAS_500G", qty: 1 }]
    }, { username: "audit", role: "owner" });

    await req("/webhook", {
      method: "POST",
      abs: true,
      body: { ...REAL_MENGANTAR_PAYLOAD, ORDER_ID: "M-RTS-1", cnote_no: "RESI-GUARD-1", status: "RETURN_TO_SHIPPER", status_category: "RTS_IN_PROGRESS" }
    });
    const afterGuard = (await query("SELECT finance_status, delivery_status FROM orders WHERE id = $1", [settledWa.id])).rows[0];
    assert.strictEqual(afterGuard.finance_status, "SETTLED", "SETTLED order must NOT be flipped to VOID by RTS webhook");
    assert.strictEqual(afterGuard.delivery_status, "DELIVERED");
    const rtsRowsCount = Number((await query("SELECT COUNT(*) AS c FROM returns_rts WHERE order_id = $1", [settledWa.id])).rows[0].c);
    assert.strictEqual(rtsRowsCount, 0, "SETTLED order must NOT auto-create returns_rts");

    // Unmatched underscore RTS status must map to RTS
    await req("/webhook", {
      method: "POST",
      abs: true,
      body: { ...REAL_MENGANTAR_PAYLOAD, ORDER_ID: "M-RTS-UNM", cnote_no: "RESI-UNM-RTS", RECEIVER_PHONE: "081111222333", status: "RETURN_TO_SHIPPER", status_category: "RTS_IN_PROGRESS" }
    });
    const unmRts = (await query("SELECT mapped_status FROM cod_unmatched_shipments WHERE external_order_id = 'M-RTS-UNM'")).rows[0];
    assert.strictEqual(unmRts.mapped_status, "RTS", "RETURN_TO_SHIPPER must map to RTS");
    console.log("   ✔ S-COD3 & S-COD4 OK");

    console.log("\n✅ ALL COD & MENGANTAR INTEGRATION TESTS PASSED!");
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
