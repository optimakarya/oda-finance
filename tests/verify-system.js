/**
 * Automated End-to-End Verification Suite for ODA Multi-Channel Profit & Finance Dashboard
 * Verifies: PostgreSQL schema, Auth/RBAC, WA COD shipping/fee separation, Bonus HPP,
 * Meta/Google ad attribution + PPN 11%, Settlement reconciliation, Edit/Delete + Audit Log + Sheets Mirror Queue.
 */
process.env.USE_IN_MEMORY_PG = "true";
process.env.SKIP_PREVIEW_SEED = "true";

const assert = require("assert");
const { createApp } = require("../server/server");
const { flushMirrorQueue, getBackupSyncStatus } = require("../server/services/sheetsMirror");

async function run() {
  const app = await createApp();
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://localhost:${port}/api`;
  const today = new Date().toISOString().split("T")[0];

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
    console.log("1. Testing Auth & RBAC...");
    const loginOwner = await req("/auth/login", { method: "POST", body: { username: "owner", password: "oda_owner_2026" } });
    assert.strictEqual(loginOwner.status, 200, "Owner login should succeed");
    const ownerCookie = loginOwner.cookie;

    const loginCs = await req("/auth/login", { method: "POST", body: { username: "ndy", password: "oda_cs_2026" } });
    assert.strictEqual(loginCs.status, 200, "CS login should succeed");
    const csCookie = loginCs.cookie;

    const csPnl = await req("/pnl/summary", { cookie: csCookie });
    assert.strictEqual(csPnl.status, 403, "CS must be blocked from P&L summary");
    console.log("   ✔ Auth & RBAC OK");

    console.log("2. Testing WA COD Order (Nominal inc. Ongkir + Fee COD 3% + Bonus HPP)...");
    const waRes = await req("/orders", {
      method: "POST",
      cookie: ownerCookie,
      body: {
        external_order_id: "TEST-WA-001",
        order_date: today,
        customer_name: "Budi Uji",
        customer_wa: "081234567890",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 79000,
        shipping_cost: 14000,
        items: [
          { sku_code: "PEDAS_500G", qty: 1, bonus_type: "REGULAR" },
          { sku_code: "PEDAS_100G", qty: 1, bonus_type: "BONUS" }
        ]
      }
    });
    assert.strictEqual(waRes.status, 201);
    const waOrder = waRes.data.order;
    // KiriminAja: 3% of 79000 = 2370, min_fee = 2500 -> fee = 2500
    assert.strictEqual(Number(waOrder.platform_or_cod_fee), 2500, "KiriminAja min fee should be 2500");
    assert.strictEqual(Number(waOrder.estimated_net_payout), 79000 - 14000 - 2500, "Estimated net payout WA = 62500");
    assert.strictEqual(Number(waOrder.total_hpp_product), 28000, "Regular HPP PEDAS_500G = 28000");
    assert.strictEqual(Number(waOrder.total_hpp_bonus), 6500, "Bonus HPP PEDAS_100G = 6500");
    assert.strictEqual(Number(waOrder.total_packing_cost), 1500 + 1800 + 800, "Base 1500 + 1800 + 800 = 4100");
    console.log("   ✔ WA COD Unit Economics OK");

    console.log("3. Testing Shopee Order + Settlement Reconciliation...");
    const mpRes = await req("/orders", {
      method: "POST",
      cookie: ownerCookie,
      body: {
        external_order_id: "261214SHOPEETEST",
        marketplace: "Shopee",
        order_date: today,
        customer_name: "Pembeli Shopee",
        payment_method: "COD",
        gross_amount: 100000,
        items: [{ sku_code: "PEDAS_250G", qty: 4, bonus_type: "REGULAR" }]
      }
    });
    assert.strictEqual(mpRes.status, 201);
    assert.strictEqual(mpRes.data.order.finance_status, "ESTIMATED");

    const recRes = await req("/finance/reconcile-settlement", {
      method: "POST",
      cookie: ownerCookie,
      body: {
        settled_date: today,
        source_label: "Shopee Test",
        rows: [{ "No. Pesanan": "261214SHOPEETEST", "Penghasilan Akhir": "Rp83.000", Status: "Selesai" }]
      }
    });
    assert.strictEqual(recRes.status, 200);
    assert.strictEqual(recRes.data.settled, 1, "Shopee order should be reconciled to SETTLED");
    console.log("   ✔ Marketplace Settlement Reconciliation OK");

    console.log("4. Testing Multi-Channel Ad Spend Attribution (+11% PPN) & P&L Waterfall...");
    await req("/ad-spends", {
      method: "POST",
      cookie: ownerCookie,
      body: { spend_date: today, platform: "GOOGLE", target_channel: "WHATSAPP", placement_detail: "LPWA", raw_spend: 10000 }
    });
    await req("/ad-spends", {
      method: "POST",
      cookie: ownerCookie,
      body: { spend_date: today, platform: "META", target_channel: "SHOPEE", placement_detail: "CPAS Shopee", raw_spend: 10000 }
    });
    await req("/opex", {
      method: "POST",
      cookie: ownerCookie,
      body: { expense_date: today, category: "INTERNET_SERVER", allocated_channel: "GENERAL", amount: 5000, description: "Uji OPEX" }
    });

    const pnlPerf = await req(`/pnl/summary?since=${today}&until=${today}&mode=order_date`, { cookie: ownerCookie });
    assert.strictEqual(pnlPerf.status, 200);
    const waBucket = pnlPerf.data.buckets.WHATSAPP;
    const shpBucket = pnlPerf.data.buckets.SHOPEE;
    assert.strictEqual(waBucket.adSpendGoogle, 11100, "Google LPWA + 11% PPN = 11100");
    assert.strictEqual(shpBucket.adSpendMeta, 11100, "Meta CPAS Shopee + 11% PPN = 11100");
    assert.strictEqual(shpBucket.netRevenue, 83000, "Shopee Net Revenue uses reconciled actual payout 83000");

    // Cash mode should only include SETTLED Shopee order (not ESTIMATED WA order)
    const pnlCash = await req(`/pnl/summary?since=${today}&until=${today}&mode=settled_date`, { cookie: ownerCookie });
    assert.strictEqual(pnlCash.data.buckets.SHOPEE.ordersCount, 1);
    assert.strictEqual(pnlCash.data.buckets.WHATSAPP.ordersCount, 0);
    console.log("   ✔ P&L Accrual vs Cash Mode & Ad Attribution OK");

    console.log("5. Testing Edit & Delete + Audit Logs + Sheets Mirror Queue...");
    const editRes = await req(`/orders/${waOrder.id}`, {
      method: "PUT",
      cookie: ownerCookie,
      body: { shipping_cost: 12000 }
    });
    assert.strictEqual(editRes.status, 200);
    assert.strictEqual(Number(editRes.data.order.estimated_net_payout), 79000 - 12000 - 2500);

    const delRes = await req(`/orders/${waOrder.id}`, { method: "DELETE", cookie: ownerCookie });
    assert.strictEqual(delRes.status, 200);

    await flushMirrorQueue();
    const auditRes = await req("/audit-logs", { cookie: ownerCookie });
    const actions = auditRes.data.rows.map((a) => a.action_type);
    assert(actions.includes("CREATE") && actions.includes("UPDATE") && actions.includes("DELETE") && actions.includes("SETTLE"), "Audit logs must record CREATE, UPDATE, DELETE, SETTLE");

    const backupStatus = getBackupSyncStatus();
    assert(backupStatus.recentOperations.length >= 5, "Sheets mirror queue must have processed all CRUD operations");
    console.log("   ✔ Edit/Delete, Audit Logs & Google Sheets Mirror Queue OK");

    console.log("6. Testing Order-Edit Data Persistence & Ad-Slot Config Route...");
    // 6a. Editing an unrelated cell must NOT wipe manually-set Fee/Potongan or Finance status
    const persistOrder = await req("/orders", {
      method: "POST",
      cookie: ownerCookie,
      body: {
        external_order_id: "TEST-PERSIST-001",
        order_date: today,
        customer_name: "Persist Uji",
        payment_method: "COD",
        aggregator: "KiriminAja",
        gross_amount: 79000,
        shipping_cost: 14000,
        items: [{ sku_code: "PEDAS_500G", qty: 1, bonus_type: "REGULAR" }]
      }
    });
    assert.strictEqual(persistOrder.status, 201);
    const pid = persistOrder.data.order.id;
    await req(`/orders/${pid}`, { method: "PUT", cookie: ownerCookie, body: { platform_or_cod_fee: 9999, finance_status: "UNVERIFIED_TF" } });
    const afterUnrelated = await req(`/orders/${pid}`, { method: "PUT", cookie: ownerCookie, body: { customer_name: "Persist Revisi" } });
    assert.strictEqual(Number(afterUnrelated.data.order.platform_or_cod_fee), 9999, "Manual Fee must survive editing an unrelated field");
    assert.strictEqual(afterUnrelated.data.order.finance_status, "UNVERIFIED_TF", "Manual Finance status must survive a non-VOID delivery change");
    // Changing a feeding field must still recompute the fee (KiriminAja COD 3% of 100000)
    const afterGross = await req(`/orders/${pid}`, { method: "PUT", cookie: ownerCookie, body: { gross_amount: 100000 } });
    assert.strictEqual(Number(afterGross.data.order.platform_or_cod_fee), 3000, "Fee must recompute when gross_amount changes");
    // 6c. customer_address survives create + inline-table edit, and is mirrored to orders_master
    const addr1 = "Jl. Melati No. 5, RT 02/RW 03, Kel. Sukamaju, Kec. Cilandak, Jakarta Selatan 12430";
    const addrCreated = await req("/orders", {
      method: "POST", cookie: ownerCookie,
      body: { external_order_id: "TEST-ADDR-001", order_date: today, customer_name: "Alamat Uji", customer_address: addr1, payment_method: "COD", gross_amount: 60000, items: [{ sku_code: "PEDAS_500G", qty: 1, bonus_type: "REGULAR" }] }
    });
    assert.strictEqual(addrCreated.data.order.customer_address, addr1, "Address must be saved on create");
    const addr2 = "Jl. Kenanga No. 9, Bandung 40123 (patokan: depan masjid)";
    const addrEdited = await req(`/orders/${addrCreated.data.order.id}`, { method: "PUT", cookie: ownerCookie, body: { customer_address: addr2 } });
    assert.strictEqual(addrEdited.data.order.customer_address, addr2, "Address must be editable (inline cell / modal)");
    assert(require("../server/services/sheetsMirror").TAB_SCHEMAS.orders_master.includes("customer_address"), "orders_master backup tab must include customer_address");
    const addrListed = await req(`/orders?since=${today}&until=${today}`, { cookie: ownerCookie });
    assert.strictEqual(addrListed.data.orders.find((o) => o.id === addrCreated.data.order.id).customer_address, addr2, "Address must come back in the order list the table renders");

    // 6b. /ad-spends/slot-config must not be captured by the "/ad-spends/:id" route
    const slotCfg = await req("/ad-spends/slot-config", { method: "PUT", cookie: ownerCookie, body: { google_enabled: false } });
    assert.strictEqual(slotCfg.status, 200, "slot-config must return 200, not an invalid uuid cast error");
    assert.strictEqual(slotCfg.data.ad_daily_slots.google_enabled, false, "slot-config must persist the toggle");
    console.log("   ✔ Order-Edit Persistence & Ad-Slot Config Route OK");

    console.log("\n✅ ALL AUTOMATED TESTS PASSED!");
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error("\n❌ TEST FAILED:", err);
  process.exit(1);
});
