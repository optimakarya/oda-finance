const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { query, getDbStatus, todayWib } = require("./pool");

const DEFAULT_SETTINGS = {
  aggregator_fees: {
    KiriminAja: { cod_fee_pct: 3.0, min_fee: 2500 },
    KomShip: { cod_fee_pct: 2.8, min_fee: 2000 },
    Mengantar: { cod_fee_pct: 3.0, min_fee: 2500 },
    Request: { cod_fee_pct: 3.0, min_fee: 0 },
    Direct: { cod_fee_pct: 0.0, min_fee: 0 }
  },
  marketplace_fees: {
    Shopee: { fee_pct: 15.75, flat_fee: 1250 },
    "Tiktok Shop": { fee_pct: 12.0, flat_fee: 1250 },
    "Marketplace Lainnya": { fee_pct: 10.0, flat_fee: 0 }
  },
  operational_costs: {
    base_packing_per_order: 1500,
    cs_commission_wa_delivered: 2000,
    cs_commission_mode: "on_delivered"
  },
  monthly_targets: {
    gross_omzet_target: 150000000,
    net_profit_target: 35000000,
    total_orders_target: 1500
  },
  recipe_bom: {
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
  },
  ad_tax_and_attribution: {
    meta_ppn_pct: 11,
    google_ppn_pct: 11,
    shopee_ads_ppn_pct: 0,
    tiktok_ads_ppn_pct: 0,
    default_meta_channel: "WHATSAPP",
    keyword_rules: [
      { keyword: "CPAS", target_channel: "SHOPEE", placement: "CPAS Shopee" },
      { keyword: "SHOPEE", target_channel: "SHOPEE", placement: "LP Shopee" },
      { keyword: "SHP", target_channel: "SHOPEE", placement: "LP Shopee" },
      { keyword: "TIKTOK", target_channel: "TIKTOK", placement: "LP TikTok" },
      { keyword: "TTS", target_channel: "TIKTOK", placement: "LP TikTok" },
      { keyword: "LPWA", target_channel: "WHATSAPP", placement: "LPWA" },
      { keyword: "CTWA", target_channel: "WHATSAPP", placement: "CTWA" },
      { keyword: "WA", target_channel: "WHATSAPP", placement: "LPWA" }
    ],
    campaign_overrides: {},
    account_overrides: {}
  },
  ad_daily_slots: {
    google_enabled: true,
    shopee_enabled: true,
    tiktok_enabled: true,
    shopee_cpas_enabled: false
  },
  cod_webhook_config: {
    delivered_settlement_mode: "WAITING_SETTLEMENT",
    update_shipping_and_fee: true,
    auto_create_rts_loss: true,
    auto_fetch_mengantar_detail: true,
    webhook_auth_mode: "FLEXIBLE",
    match_window_days: 45,
    aging_warn_min_days: 8,
    aging_macet_gt_days: 14,
    stale_tracking_gt_days: 5,
    max_log_rows: 1000,
    retention_days: 14,
    skip_duplicate_noop_logs: true
  },
  audit_log_config: {
    max_rows: 1000,
    retention_days: 30,
    store_payload_diff: false,
    mirror_to_sheets: false,
    sheets_max_rows: 200
  },
  wa_manual_presets: {
    images: [
      { label: "Gambar 1", url: "https://drive.google.com/file/d/12rqhQd2gC63DL8ADVnaXoMsRO3mSK6u-/view?usp=drive_link" },
      { label: "Gambar 2", url: "https://drive.google.com/file/d/1UIa7OwxZ_3nwn30arzpxEqgVJfbLQqzO/view?usp=drive_link" },
      { label: "Gambar 3", url: "https://drive.google.com/file/d/1EMbaRYxzxJ7AyjaZOYe-tCm1UnwHPcbc/view?usp=drive_link" },
      { label: "Gambar 4", url: "https://drive.google.com/file/d/1JLA3WFdLXzCnKt5gCUSa9NwXvdBkMH64/view?usp=drive_link" }
    ],
    templates: [
      { label: "Konfirmasi Pesanan", text: "Halo Kak, terima kasih sudah memesan Sambal Pecel Bunda 🙏\nPesanan Kakak sedang kami proses & segera dikirim hari ini ya." },
      { label: "Info Pengiriman COD", text: "Halo Kak, paket Sambal Pecel Bunda sudah dalam perjalanan kurir 🚚\nMohon siapkan pembayaran COD saat kurir tiba ya Kak. Terima kasih!" },
      { label: "Follow-Up Repeat Order", text: "Halo Kak! Stok Sambal Pecel Bunda di rumah masih aman? 🌶️\nHari ini ada promo spesial paket hemat, mau kami bantu kirim lagi Kak?" }
    ]
  }
};

const DEFAULT_CHANNELS = [
  { code: "WA_COD", parent: "WHATSAPP", name: "WhatsApp â€” COD", feePct: 3.0, flatFee: 0, sort: 1 },
  { code: "WA_TF", parent: "WHATSAPP", name: "WhatsApp â€” Bank Transfer", feePct: 0.0, flatFee: 0, sort: 2 },
  { code: "SHOPEE", parent: "SHOPEE", name: "Shopee", feePct: 15.75, flatFee: 1250, sort: 3 },
  { code: "TIKTOK", parent: "TIKTOK", name: "TikTok Shop", feePct: 12.0, flatFee: 1250, sort: 4 },
  { code: "OTHER", parent: "OTHER", name: "Marketplace Lainnya", feePct: 10.0, flatFee: 0, sort: 5 }
];

const DEFAULT_SKUS = [
  { code: "PEDAS_100G", variant: "Pedas Sedang", size: "100g", kg: 0.1, price: 17000, hpp: 6500, pack: 800 },
  { code: "PEDAS_250G", variant: "Pedas Sedang", size: "250g", kg: 0.25, price: 27000, hpp: 14500, pack: 1200 },
  { code: "PEDAS_500G", variant: "Pedas Sedang", size: "500g", kg: 0.5, price: 65000, hpp: 28000, pack: 1800 },
  { code: "ORI_100G", variant: "Tidak Pedas", size: "100g", kg: 0.1, price: 17000, hpp: 6200, pack: 800 },
  { code: "ORI_250G", variant: "Tidak Pedas", size: "250g", kg: 0.25, price: 27000, hpp: 14000, pack: 1200 },
  { code: "ORI_500G", variant: "Tidak Pedas", size: "500g", kg: 0.5, price: 65000, hpp: 27000, pack: 1800 },
  { code: "EKS_100G", variant: "Ekstra Pedas", size: "100g", kg: 0.1, price: 17000, hpp: 6800, pack: 800 },
  { code: "EKS_250G", variant: "Ekstra Pedas", size: "250g", kg: 0.25, price: 27000, hpp: 15000, pack: 1200 },
  { code: "EKS_500G", variant: "Ekstra Pedas", size: "500g", kg: 0.5, price: 65000, hpp: 29000, pack: 1800 }
];

// 5a. Privilege self-heal: ensure the connected role can actually use the tables.
// aaPanel's PostgreSQL Manager often creates the DB/schema as `postgres`, while the app
// connects as a different user -> "permission denied for table users_access".
async function ensureSchemaPrivileges() {
  try {
    const who = (await query("SELECT current_user, session_user, current_database() AS db")).rows[0];
    const { current_user: cu, db } = who || {};
    try {
      await query(`GRANT USAGE, CREATE ON SCHEMA public TO "${cu}"`);
      await query(`GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO "${cu}"`);
      await query(`GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO "${cu}"`);
      await query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO "${cu}"`);
      await query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO "${cu}"`);
      console.log(`[DB] Hak akses skema diverifikasi untuk role "${cu}" di database "${db}".`);
    } catch (grantErr) {
      console.warn(`[DB] Tidak bisa memperbaiki hak akses otomatis (${grantErr.message}).`);
      console.warn("[DB] Jika muncul 'permission denied for table ...', jalankan sebagai superuser (postgres):");
      console.warn(`     GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO "${cu}";`);
      console.warn(`     GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO "${cu}";`);
      console.warn(`     ALTER SCHEMA public OWNER TO "${cu}";   -- atau: ALTER TABLE ... OWNER TO "${cu}";`);
    }
  } catch (probeErr) {
    console.warn(`[DB] Cek hak akses skema dilewati: ${probeErr.message}`);
  }
}

async function migrateAndSeed() {
  const status = getDbStatus();

  if (status.mode === "postgresql") {
    try {
      await query(`CREATE EXTENSION IF NOT EXISTS "pgcrypto";`);
    } catch (_) {}
  }

  const schemaPath = path.resolve(__dirname, "../../database/schema.sql");
  const rawSql = fs.readFileSync(schemaPath, "utf8");

  // Split statements cleanly
  const statements = rawSql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.replace(/--.*$/gm, "").trim())
    .filter(Boolean);

  for (const stmt of statements) {
    await query(stmt);
  }

  // Safe incremental schema migrations for existing PostgreSQL databases
  const incrementalMigrations = [
    `ALTER TABLE users_access ADD COLUMN IF NOT EXISTS custom_permissions JSONB`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS source_order_date DATE`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS mengantar_order_id VARCHAR(100)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_status_raw VARCHAR(80)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_updated_at TIMESTAMPTZ`,
    `CREATE INDEX IF NOT EXISTS idx_orders_wa ON orders(customer_wa)`,
    `CREATE INDEX IF NOT EXISTS idx_orders_resi ON orders(resi_number)`,
    `CREATE INDEX IF NOT EXISTS idx_orders_mengantar_id ON orders(mengantar_order_id)`,
    `ALTER TABLE opex_expenses ADD COLUMN IF NOT EXISTS end_date DATE`,
    `ALTER TABLE opex_expenses ADD COLUMN IF NOT EXISTS recurring_rule_id UUID`,
    `ALTER TABLE opex_expenses ADD COLUMN IF NOT EXISTS recurring_month VARCHAR(7)`,
    `ALTER TABLE opex_expenses ADD COLUMN IF NOT EXISTS is_auto_recurring BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE opex_expenses ADD COLUMN IF NOT EXISTS is_manual_override BOOLEAN NOT NULL DEFAULT FALSE`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_opex_rule_month ON opex_expenses(recurring_rule_id, recurring_month) WHERE recurring_rule_id IS NOT NULL`
  ];
  for (const migSql of incrementalMigrations) {
    try {
      await query(migSql);
    } catch (e) {
      console.warn(`[DB] Migrasi inkremental dilewati (${e.message}): ${migSql}`);
    }
  }
  // Pastikan 1 order maksimal memiliki 1 baris returns_rts (K3: cegah double-counting loss RTS)
  try {
    await query(
      `DELETE FROM returns_rts a
       USING returns_rts b
       WHERE a.order_id IS NOT NULL
         AND a.order_id = b.order_id
         AND (a.created_at > b.created_at OR (a.created_at = b.created_at AND a.id::text > b.id::text))`
    );
  } catch (_) {}
  try {
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_returns_order ON returns_rts(order_id) WHERE order_id IS NOT NULL`);
  } catch (_) {}

  // 4b. Ensure the app's DB role has full privileges on the schema/tables it just used.
  if (status.mode === "postgresql") {
    await ensureSchemaPrivileges();
  }

  // 1. Seed Channels
  for (const ch of DEFAULT_CHANNELS) {
    await query(
      `INSERT INTO sales_channels (code, parent_channel, name, default_fee_pct, default_flat_fee, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (code) DO NOTHING`,
      [ch.code, ch.parent, ch.name, ch.feePct, ch.flatFee, ch.sort]
    );
  }

  // 2. Seed System Settings
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    await query(
      `INSERT INTO system_settings (setting_key, setting_value)
       VALUES ($1, $2)
       ON CONFLICT (setting_key) DO NOTHING`,
      [k, JSON.stringify(v)]
    );
  }

  // 3. Seed Master SKUs (only if empty)
  const existingSkus = await query("SELECT COUNT(*) AS cnt FROM products_sku");
  if (Number(existingSkus.rows[0].cnt) === 0) {
    const today = todayWib();
    for (const s of DEFAULT_SKUS) {
      await query(
        `INSERT INTO products_sku (
          id, sku_code, variant_name, pack_size, weight_kg, default_price,
          hpp_product, hpp_packaging, effective_from, is_active
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE)
        ON CONFLICT (sku_code) DO NOTHING`,
        [crypto.randomUUID(), s.code, s.variant, s.size, s.kg, s.price, s.hpp, s.pack, today]
      );
    }
  }

  // 4. Seed Default Users (only if empty)
  const existingUsers = await query("SELECT COUNT(*) AS cnt FROM users_access");
  if (Number(existingUsers.rows[0].cnt) === 0) {
    const defaultAccounts = [
      {
        username: "owner",
        displayName: "Owner ODA",
        role: "owner",
        adminCode: "oda",
        pwd: process.env.DEFAULT_OWNER_PASSWORD || "oda_owner_2026"
      },
      {
        username: "finance",
        displayName: "Finance ODA",
        role: "finance",
        adminCode: "fin",
        pwd: process.env.DEFAULT_FINANCE_PASSWORD || "oda_finance_2026"
      },
      {
        username: "advertiser",
        displayName: "Advertiser ODA",
        role: "advertiser",
        adminCode: "adv",
        pwd: process.env.DEFAULT_ADVERTISER_PASSWORD || "oda_ads_2026"
      },
      {
        username: "ndy",
        displayName: "CS Admin (NDY)",
        role: "cs",
        adminCode: "ndy",
        pwd: process.env.DEFAULT_CS_PASSWORD || "oda_cs_2026"
      }
    ];

    for (const u of defaultAccounts) {
      const hash = await bcrypt.hash(u.pwd, 10);
      await query(
        `INSERT INTO users_access (id, username, display_name, role, password_hash, admin_code, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE)
         ON CONFLICT (username) DO NOTHING`,
        [crypto.randomUUID(), u.username, u.displayName, u.role, hash, u.adminCode]
      );
    }
  }

  // 5. Seed realistic sample transactions ONLY in in_memory_preview (unless SKIP_PREVIEW_SEED=true)
  if (
    status.mode === "in_memory_preview" &&
    String(process.env.SKIP_PREVIEW_SEED || "").toLowerCase() !== "true"
  ) {
    await seedPreviewSampleData();
  }
}

async function seedPreviewSampleData() {
  const existingOrders = await query("SELECT COUNT(*) AS cnt FROM orders");
  if (Number(existingOrders.rows[0].cnt) > 0) return;

  const today = todayWib();
  const yesterdayDate = new Date();
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(yesterdayDate);

  const sampleOrders = [
    {
      extId: "WA-261214-001",
      ch: "WA_COD",
      parent: "WHATSAPP",
      dt: today,
      name: "Suhartanto",
      wa: "6281337461756",
      addr: "Jl. Soekarno Hatta, Sukodono, Lumajang",
      pay: "COD",
      agg: "KiriminAja",
      courier: "J&T",
      itemsSummary: "1x Pedas Sedang 500g + 1x Bonus 100g",
      itemsJson: [
        { sku_code: "PEDAS_500G", qty: 1, bonus_type: "REGULAR" },
        { sku_code: "PEDAS_100G", qty: 1, bonus_type: "BONUS" }
      ],
      kg: 0.6,
      gross: 85000,
      ship: 14000,
      fee: 2550,
      est: 68450,
      act: 68450,
      hppProd: 28000,
      hppBonus: 6500,
      pack: 4100,
      comm: 2000,
      deliv: "DELIVERED",
      fin: "SETTLED",
      settledDate: today,
      admin: "ndy"
    },
    {
      extId: "WA-261214-002",
      ch: "WA_COD",
      parent: "WHATSAPP",
      dt: today,
      name: "Budi Santoso",
      wa: "6281298765432",
      addr: "Jl. Ahmad Yani No. 18, Sidoarjo",
      pay: "COD",
      agg: "KomShip",
      courier: "IDEXPRESS",
      itemsSummary: "2x Ekstra Pedas 250g",
      itemsJson: [{ sku_code: "EKS_250G", qty: 2, bonus_type: "REGULAR" }],
      kg: 0.5,
      gross: 79000,
      ship: 12000,
      fee: 2212,
      est: 64788,
      act: null,
      hppProd: 30000,
      hppBonus: 0,
      pack: 3900,
      comm: 2000,
      deliv: "PROCESSING",
      fin: "ESTIMATED",
      settledDate: null,
      admin: "ndy"
    },
    {
      extId: "WA-261213-003",
      ch: "WA_TF",
      parent: "WHATSAPP",
      dt: yesterday,
      name: "Rina Wulandari",
      wa: "6285711223344",
      addr: "Perum Griya Asri Blok C4, Malang",
      pay: "BANK_TRANSFER",
      agg: "Direct",
      courier: "JNE",
      itemsSummary: "2x Pedas Sedang 500g",
      itemsJson: [{ sku_code: "PEDAS_500G", qty: 2, bonus_type: "REGULAR" }],
      kg: 1.0,
      gross: 142000,
      ship: 12000,
      fee: 0,
      est: 130000,
      act: 130000,
      hppProd: 56000,
      hppBonus: 0,
      pack: 5100,
      comm: 2000,
      deliv: "DELIVERED",
      fin: "SETTLED",
      settledDate: yesterday,
      admin: "oda"
    },
    {
      extId: "261214TBGUQ4Q2",
      ch: "SHOPEE",
      parent: "SHOPEE",
      dt: today,
      name: "Pembeli Shopee #TBGUQ4Q2",
      wa: "",
      addr: "Shopee Order",
      pay: "COD",
      agg: "Shopee",
      courier: "SPX",
      itemsSummary: "3x Pedas Sedang 250g",
      itemsJson: [{ sku_code: "PEDAS_250G", qty: 3, bonus_type: "REGULAR" }],
      kg: 0.75,
      gross: 81000,
      ship: 0,
      fee: 14008,
      est: 66992,
      act: 67200,
      hppProd: 43500,
      hppBonus: 0,
      pack: 5100,
      comm: 0,
      deliv: "DELIVERED",
      fin: "SETTLED",
      settledDate: today,
      admin: "oda"
    },
    {
      extId: "577890123456789012",
      ch: "TIKTOK",
      parent: "TIKTOK",
      dt: today,
      name: "Pembeli TikTok #9012",
      wa: "",
      addr: "TikTok Shop Order",
      pay: "ONLINE_PAYMENT",
      agg: "Tiktok Shop",
      courier: "J&T",
      itemsSummary: "4x Tidak Pedas 250g",
      itemsJson: [{ sku_code: "ORI_250G", qty: 4, bonus_type: "REGULAR" }],
      kg: 1.0,
      gross: 108000,
      ship: 0,
      fee: 14210,
      est: 93790,
      act: 93790,
      hppProd: 56000,
      hppBonus: 0,
      pack: 6300,
      comm: 0,
      deliv: "DELIVERED",
      fin: "SETTLED",
      settledDate: today,
      admin: "oda"
    }
  ];

  for (const o of sampleOrders) {
    await query(
      `INSERT INTO orders (
        id, external_order_id, channel_code, parent_channel, order_date,
        customer_name, customer_wa, customer_address, payment_method, aggregator, courier,
        items_summary, items_json, total_weight_kg, gross_amount, shipping_cost,
        platform_or_cod_fee, estimated_net_payout, actual_net_payout,
        total_hpp_product, total_hpp_bonus, total_packing_cost, cs_commission,
        delivery_status, finance_status, settled_date, admin_code
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27
      )`,
      [
        crypto.randomUUID(), o.extId, o.ch, o.parent, o.dt,
        o.name, o.wa, o.addr, o.pay, o.agg, o.courier,
        o.itemsSummary, JSON.stringify(o.itemsJson), o.kg, o.gross, o.ship,
        o.fee, o.est, o.act,
        o.hppProd, o.hppBonus, o.pack, o.comm,
        o.deliv, o.fin, o.settledDate, o.admin
      ]
    );
  }

  // Sample Ad Spends (Meta LPWA, Meta CPAS Shopee, Google LPWA, TikTok Ads)
  const sampleAds = [
    { dt: today, plat: "META", ch: "WHATSAPP", place: "LPWA", camp: "SCALE - LPWA Pedas 500g", raw: 35000, taxPct: 11 },
    { dt: today, plat: "META", ch: "SHOPEE", place: "CPAS Shopee", camp: "CPAS - Shopee Promo 250g", raw: 12000, taxPct: 11 },
    { dt: today, plat: "GOOGLE", ch: "WHATSAPP", place: "Search LPWA", camp: "Google Search - LPWA", raw: 10000, taxPct: 11 },
    { dt: today, plat: "TIKTOK_ADS", ch: "TIKTOK", place: "GMV Max", camp: "TikTok GMV Max Harian", raw: 15000, taxPct: 0 }
  ];

  for (const a of sampleAds) {
    const tax = Math.round((a.raw * a.taxPct) / 100);
    await query(
      `INSERT INTO ad_spends (
        id, spend_date, end_date, platform, target_channel, placement_detail,
        campaign_name, raw_spend, tax_pct, tax_ppn_amount, total_spend, source_type, admin_code
      ) VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,'MANUAL','adv')`,
      [crypto.randomUUID(), a.dt, a.plat, a.ch, a.place, a.camp, a.raw, a.taxPct, tax, a.raw + tax]
    );
  }

  // Sample RTS
  await query(
    `INSERT INTO returns_rts (
      id, external_order_id, return_date, channel_code, parent_channel,
      aggregator, courier, customer_name, customer_wa, weight_kg,
      lost_gross_omzet, outbound_shipping_loss, return_shipping_loss,
      damaged_packing_loss, damaged_product_hpp_loss, is_restocked, total_real_loss, notes, admin_code
    ) VALUES ($1,'WA-261210-099',$2,'WA_COD','WHATSAPP','KiriminAja','IDEXPRESS','Doni Pratama','6281900112233',0.5,79000,14000,7000,1500,0,TRUE,22500,'Pembeli tidak di rumah saat kurir datang, produk masih bagus masuk stok ulang','ndy')`,
    [crypto.randomUUID(), today]
  );

  // Sample OPEX
  await query(
    `INSERT INTO opex_expenses (
      id, expense_date, category, allocated_channel, amount, payment_account, description, admin_code
    ) VALUES ($1,$2,'INTERNET_SERVER','GENERAL',15000,'BCA Bisnis','Biaya kuota operasional CS & server harian','fin')`,
    [crypto.randomUUID(), today]
  );
}

module.exports = {
  migrateAndSeed,
  DEFAULT_SETTINGS,
  DEFAULT_CHANNELS,
  DEFAULT_SKUS
};
