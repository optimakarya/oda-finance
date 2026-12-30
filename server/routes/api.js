const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const multer = require("multer");
const { query, getDbStatus, reconfigurePostgres, upsertEnvValues, todayWib } = require("../db/pool");
const { migrateAndSeed } = require("../db/migrate");
const { signSession, requireAuth, requirePermission, hasPermission, ROLE_PERMISSIONS, ALL_PERMISSIONS, resolveUserPermissions, sanitizePermissionsList } = require("../middleware/auth");
const { computePnlReport, computePnlWithComparisonAndTargets, getSettingsMap, getActiveSkus, calculateOrderFinancials } = require("../services/profitService");
const reportExport = require("../services/reportExportService");
const ingredientHpp = require("../services/ingredientHppService");
const orderSvc = require("../services/orderService");
const { createRecord, updateRecord, deleteRecord, pickColumns } = require("../services/crud");
const sheets = require("../services/sheetsMirror");
const meta = require("../services/metaAdsService");
const ext = require("../services/externalServices");
const n8n = require("../services/n8nWebhook");
const codWebhook = require("../services/codWebhookService");
const mengantar = require("../services/mengantarService");
const auditLogSvc = require("../services/auditLogService");
const opexRecurring = require("../services/opexRecurringService");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const otpStore = new Map(); // username -> { code, expires }

// In-memory sliding-window rate limiter for auth endpoints (anti brute-force & OTP spam)
const rateBuckets = new Map(); // key -> { count, resetAt }
function checkRateLimit(bucketKey, maxHits, windowMs) {
  const now = Date.now();
  const entry = rateBuckets.get(bucketKey);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
    return { allowed: true };
  }
  if (entry.count >= maxHits) {
    const mins = Math.max(1, Math.ceil((entry.resetAt - now) / 60000));
    return { allowed: false, retryMinutes: mins };
  }
  entry.count += 1;
  return { allowed: true };
}
function resetRateLimit(bucketKey) {
  rateBuckets.delete(bucketKey);
}
const rateCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets.entries()) {
    if (now > v.resetAt) rateBuckets.delete(k);
  }
}, 5 * 60 * 1000);
rateCleanupTimer.unref();

const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((err) => {
    console.error("[API]", req.method, req.originalUrl, err.message);
    res.status(err.status || 500).json({ error: err.message || "Terjadi kesalahan server." });
  });

const today = todayWib;
function dateRange(req) {
  const since = req.query.since || today();
  const until = req.query.until || today();
  const ymdRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!ymdRe.test(since) || !ymdRe.test(until)) {
    throw Object.assign(new Error("Format tanggal harus YYYY-MM-DD."), { status: 400 });
  }
  const [sy, sm, sd] = since.split("-").map(Number);
  const [uy, um, ud] = until.split("-").map(Number);
  const sDt = new Date(Date.UTC(sy, sm - 1, sd));
  const uDt = new Date(Date.UTC(uy, um - 1, ud));
  if (sDt.getUTCFullYear() !== sy || sDt.getUTCMonth() + 1 !== sm || sDt.getUTCDate() !== sd ||
      uDt.getUTCFullYear() !== uy || uDt.getUTCMonth() + 1 !== um || uDt.getUTCDate() !== ud) {
    throw Object.assign(new Error("Tanggal tidak valid."), { status: 400 });
  }
  if (since > until) {
    throw Object.assign(new Error("Tanggal awal (since) tidak boleh lebih besar dari tanggal akhir (until)."), { status: 400 });
  }
  return { since, until };
}

// Hide financial-sensitive fields from CS role
const SENSITIVE_ORDER_FIELDS = ["total_hpp_product", "total_hpp_bonus", "total_packing_cost", "cs_commission", "items_json"];
function sanitizeOrder(order, user) {
  const o = { ...order };
  if (!hasPermission(user, "orders_financial")) SENSITIVE_ORDER_FIELDS.forEach((f) => delete o[f]);
  // Selalu tampilkan nomor WA dalam format normal (62…) — termasuk baris lama yang belum ternormalisasi.
  const nwa = orderSvc.normalizeWa(o.customer_wa);
  if (nwa) o.customer_wa = nwa;
  return o;
}

// ============ PUBLIC: HEALTH & AUTH ============
router.get("/health", (req, res) => {
  const db = getDbStatus();
  res.json({
    ok: Boolean(db.connected),
    dbMode: db.mode,
    serverTime: new Date().toISOString()
  });
});

router.post("/auth/request-otp", wrap(async (req, res) => {
  const uname = String(req.body?.username || "").toLowerCase().trim();
  const rl = checkRateLimit(`otp:${req.ip}:${uname}`, 5, 15 * 60 * 1000);
  if (!rl.allowed) {
    return res.status(429).json({ error: `Terlalu banyak permintaan OTP. Coba lagi dalam ${rl.retryMinutes} menit.` });
  }
  const u = (await query("SELECT * FROM users_access WHERE username = $1 AND is_active = TRUE", [uname])).rows[0];
  if (!u) return res.status(404).json({ error: "Username tidak ditemukan." });
  const code = String(crypto.randomInt(100000, 999999));
  await ext.sendTelegramOtpMessage(code, u.username);
  otpStore.set(u.username, { code, expires: Date.now() + 5 * 60 * 1000 });
  res.json({ success: true, message: "Kode OTP terkirim ke grup Telegram." });
}));

router.post("/auth/login", wrap(async (req, res) => {
  const { username, password, otp } = req.body || {};
  const uname = String(username || "").toLowerCase().trim();
  const rlKey = `login:${req.ip}:${uname}`;
  const rl = checkRateLimit(rlKey, 10, 15 * 60 * 1000);
  if (!rl.allowed) {
    return res.status(429).json({ error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${rl.retryMinutes} menit.` });
  }

  const u = (await query("SELECT * FROM users_access WHERE username = $1 AND is_active = TRUE", [uname])).rows[0];
  if (!u) return res.status(401).json({ error: "Username atau password salah." });

  let ok = false;
  if (password) ok = await bcrypt.compare(String(password), u.password_hash);
  if (!ok && otp) {
    const rec = otpStore.get(uname);
    ok = rec && rec.code === String(otp).trim() && Date.now() < rec.expires;
    if (ok) otpStore.delete(uname);
  }
  if (!ok) return res.status(401).json({ error: "Username / password / OTP salah." });

  resetRateLimit(rlKey);
  const token = signSession(u);
  res.cookie("oda_session", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && req.secure,
    maxAge: 12 * 3600 * 1000
  });
  res.json({ user: { username: u.username, display_name: u.display_name, role: u.role, admin_code: u.admin_code, permissions: resolveUserPermissions(u) } });
}));

router.post("/auth/logout", (req, res) => {
  res.clearCookie("oda_session");
  res.json({ success: true });
});

// ============ PUBLIC: INBOUND WEBHOOK RECEIVER (24/7, TANPA COOKIE LOGIN) ============
function safeEqualStr(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function verifyMengantarSignature(req, secret) {
  const sig = String(req.headers["x-signature"] || "").trim().toLowerCase();
  if (!sig || !secret) return { provided: Boolean(sig), valid: false };
  const ts = String(req.headers["x-timestamp"] || "").trim();
  const rawBody = typeof req.rawBody === "string" ? req.rawBody : JSON.stringify(req.body || {});
  const candidates = ts
    ? [`${ts}.${rawBody}`, `${ts}${rawBody}`, `${ts}:${rawBody}`, rawBody]
    : [rawBody];
  for (const msg of candidates) {
    const expected = crypto.createHmac("sha256", secret).update(msg).digest("hex").toLowerCase();
    if (safeEqualStr(sig, expected)) return { provided: true, valid: true };
  }
  return { provided: true, valid: false };
}

async function verifyInboundWebhookAuth(req) {
  const mengantarSecret = (process.env.MENGANTAR_WEBHOOK_SECRET || "").trim();
  const n8nSecret = (process.env.WEBHOOK_INBOUND_SECRET || "").trim();
  const cfg = await codWebhook.getCodWebhookConfig();
  const strict = cfg.webhook_auth_mode === "STRICT";

  const headerSecret = String(req.headers["x-webhook-secret"] || "").trim();
  const authHeader = String(req.headers.authorization || "").trim();
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const querySecret = String(req.query.secret || req.query.token || "").trim();
  const providedToken = headerSecret || bearer || querySecret;

  const tokenValid = Boolean(n8nSecret && providedToken && safeEqualStr(providedToken, n8nSecret));
  const sigCheck = verifyMengantarSignature(req, mengantarSecret);

  if (tokenValid) return { ok: true, method: "N8N_TOKEN" };
  if (sigCheck.valid) return { ok: true, method: "MENGANTAR_SIGNATURE" };

  if (sigCheck.provided && mengantarSecret && !sigCheck.valid) {
    return { ok: false, error: "Header x-signature Mengantar tidak valid." };
  }
  if (providedToken && n8nSecret && !tokenValid) {
    return { ok: false, error: "Secret token webhook tidak valid." };
  }
  if (strict && (mengantarSecret || n8nSecret)) {
    return { ok: false, error: "Autentikasi webhook ditolak (Mode Ketat: butuh x-signature Mengantar atau token secret n8n)." };
  }
  return { ok: true, method: "FLEXIBLE_OPEN" };
}

const handleInboundCodWebhook = wrap(async (req, res) => {
  const auth = await verifyInboundWebhookAuth(req);
  if (!auth.ok) {
    return res.status(401).json({ success: false, error: auth.error || "Autentikasi webhook gagal." });
  }
  const hasMengantarSig = Boolean(req.headers["x-signature"]) || req.path.includes("mengantar") || req.originalUrl === "/webhook";
  const source = hasMengantarSig ? "MENGANTAR_WEBHOOK" : "N8N_WEBHOOK";
  const result = await codWebhook.processIncomingPayloads(req.body, { source });
  res.json({ success: true, authMethod: auth.method, ...result });
});

router.post("/webhooks/cod-status", handleInboundCodWebhook);
router.post("/webhooks/mengantar", handleInboundCodWebhook);

router.use(requireAuth);

router.get("/status", wrap(async (req, res) => {
  const isOwner = hasPermission(req.user, "users");
  const db = getDbStatus();
  const backup = sheets.getBackupSyncStatus();
  const n8nStatus = n8n.getWebhookStatus();

  res.json({
    db: isOwner ? db : { mode: db.mode, connected: db.connected, database: db.database },
    backup: isOwner
      ? backup
      : { configured: backup.configured, pendingJobs: backup.pendingJobs, lastSyncedAt: backup.lastSyncedAt, lastError: backup.lastError },
    n8n: isOwner
      ? n8nStatus
      : { enabled: n8nStatus.enabled, totalSent: n8nStatus.totalSent, lastError: n8nStatus.lastError },
    metaConfigured: Boolean(process.env.META_ACCESS_TOKEN),
    ...(isOwner ? {
      integrations: {
        metaConfigured: Boolean((process.env.META_ACCESS_TOKEN || "").trim()),
        metaApiVersion: process.env.META_API_VERSION || "v19.0",
        metaDefaultAccountIds: process.env.META_DEFAULT_ACCOUNT_IDS || "",
        telegramConfigured: Boolean((process.env.TELEGRAM_BOT_TOKEN || "").trim()),
        telegramChatId: process.env.TELEGRAM_CHAT_ID || "",
        geminiConfigured: Boolean((process.env.GEMINI_API_KEY || "").trim()),
        geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
        waGatewayConfigured: Boolean((process.env.WA_GATEWAY_URL || "").trim()),
        waGatewayUrl: process.env.WA_GATEWAY_URL || "",
        waGatewayTokenConfigured: Boolean((process.env.WA_GATEWAY_TOKEN || "").trim()),
        wahaSession: process.env.WAHA_SESSION || "default",
        mengantarConfigured: Boolean((process.env.MENGANTAR_API_KEY || "").trim()),
        mengantarWebhookSecretConfigured: Boolean((process.env.MENGANTAR_WEBHOOK_SECRET || "").trim()),
        inboundWebhookSecretConfigured: Boolean((process.env.WEBHOOK_INBOUND_SECRET || "").trim())
      }
    } : {}),
    serverTime: new Date().toISOString()
  });
}));

router.get("/auth/me", (req, res) => {
  res.json({ user: { ...req.user, permissions: req.user.permissions || ROLE_PERMISSIONS[req.user.role] || [] } });
});

// ============ MASTER DATA (read for all) ============
router.get("/bootstrap", wrap(async (req, res) => {
  const [skus, settings, channels] = await Promise.all([
    getActiveSkus(), getSettingsMap(), query("SELECT * FROM sales_channels ORDER BY sort_order")
  ]);
  const showHpp = hasPermission(req.user, "orders_financial");
  const showAds = hasPermission(req.user, "ads");
  res.json({
    skus: skus.map((s) => (showHpp ? s : { ...s, hpp_product: undefined, hpp_packaging: undefined })),
    settings: showHpp
      ? settings
      : {
          aggregator_fees: settings.aggregator_fees,
          marketplace_fees: settings.marketplace_fees,
          wa_manual_presets: settings.wa_manual_presets,
          ...(showAds ? { ad_daily_slots: settings.ad_daily_slots, ad_tax_and_attribution: settings.ad_tax_and_attribution } : {})
        },
    channels: channels.rows
  });
}));

// ============ P&L & EXPORTS ============
router.get("/pnl/summary", requirePermission("pnl"), wrap(async (req, res) => {
  const { since, until } = dateRange(req);
  res.json(await computePnlWithComparisonAndTargets({ since, until, mode: req.query.mode === "settled_date" ? "settled_date" : "order_date" }));
}));

router.get("/reports/production-summary", requirePermission("orders"), wrap(async (req, res) => {
  const { since, until } = dateRange(req);
  res.json(await reportExport.computeProductionSummary({
    since,
    until,
    channel: req.query.channel || "ALL",
    status: req.query.status || "ACTIVE"
  }));
}));

router.get("/reports/export/pnl.xlsx", requirePermission("pnl"), wrap(async (req, res) => {
  const { since, until } = dateRange(req);
  const mode = req.query.mode === "settled_date" ? "settled_date" : "order_date";
  const buf = await reportExport.buildPnlExcelBuffer({ since, until, mode });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="ODA_Profit_Per_Channel_${since}_sd_${until}.xlsx"`);
  res.send(buf);
}));

router.get("/reports/export/production.xlsx", requirePermission("orders"), wrap(async (req, res) => {
  const { since, until } = dateRange(req);
  const buf = await reportExport.buildProductionExcelBuffer({
    since,
    until,
    channel: req.query.channel || "ALL",
    status: req.query.status || "ACTIVE"
  });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="ODA_Rekap_Produksi_${since}_sd_${until}.xlsx"`);
  res.send(buf);
}));

// ============ ORDERS ============
router.post("/orders/preview", requirePermission("orders"), wrap(async (req, res) => {
  const [baseSkus, settings] = await Promise.all([getActiveSkus(), getSettingsMap()]);
  const skus = await ingredientHpp.getEffectiveSkusForDate(req.body?.order_date || today(), baseSkus);
  const fin = calculateOrderFinancials(req.body || {}, skus, settings);
  if (!hasPermission(req.user, "orders_financial")) {
    delete fin.total_hpp_product; delete fin.total_hpp_bonus; delete fin.total_packing_cost; delete fin.resolved_items;
  }
  res.json(fin);
}));

router.get("/orders", requirePermission("orders"), wrap(async (req, res) => {
  const { since, until } = dateRange(req);
  const params = [since, until];
  let sql = "SELECT * FROM orders WHERE order_date >= $1 AND order_date <= $2";
  if (req.query.channel === "MARKETPLACE") {
    sql += " AND parent_channel IN ('SHOPEE', 'TIKTOK', 'OTHER')";
  } else if (req.query.channel && req.query.channel !== "ALL") {
    params.push(req.query.channel);
    sql += ` AND (parent_channel = $${params.length} OR channel_code = $${params.length})`;
  }
  if (req.query.finance_status && req.query.finance_status !== "ALL") { params.push(req.query.finance_status); sql += ` AND finance_status = $${params.length}`; }
  if (req.query.search) {
    params.push(`%${String(req.query.search).toLowerCase()}%`);
    sql += ` AND (LOWER(external_order_id) LIKE $${params.length} OR LOWER(customer_name) LIKE $${params.length} OR LOWER(COALESCE(customer_wa,'')) LIKE $${params.length} OR LOWER(COALESCE(resi_number,'')) LIKE $${params.length})`;
  }
  sql += " ORDER BY order_date DESC, created_at DESC LIMIT 1000";
  const rows = (await query(sql, params)).rows;
  res.json({ orders: rows.map((o) => sanitizeOrder(o, req.user)) });
}));

router.post("/orders", requirePermission("orders"), wrap(async (req, res) => {
  const saved = await orderSvc.createOrder(req.body || {}, req.user);
  res.status(201).json({ order: sanitizeOrder(saved, req.user) });
}));

router.put("/orders/:id", requirePermission("orders"), wrap(async (req, res) => {
  const body = { ...(req.body || {}) };
  if (!hasPermission(req.user, "orders_financial")) {
    ["actual_net_payout", "finance_status", "settled_date", "total_hpp_product_override", "total_hpp_bonus_override", "total_packing_cost_override", "cs_commission"].forEach((f) => delete body[f]);
  }
  const saved = await orderSvc.updateOrder(req.params.id, body, req.user);
  res.json({ order: sanitizeOrder(saved, req.user) });
}));

router.delete("/orders/:id", requirePermission("orders"), wrap(async (req, res) => {
  if (req.user.role === "cs") {
    const o = (await query("SELECT finance_status FROM orders WHERE id = $1", [req.params.id])).rows[0];
    if (o && o.finance_status === "SETTLED") return res.status(403).json({ error: "Pesanan yang sudah SETTLED hanya bisa dihapus oleh Finance/Owner." });
  }
  await orderSvc.deleteOrder(req.params.id, req.user);
  res.json({ success: true });
}));

router.post("/orders/:id/verify-transfer", requirePermission("finance"), wrap(async (req, res) => {
  const o = (await query("SELECT * FROM orders WHERE id = $1", [req.params.id])).rows[0];
  if (!o) return res.status(404).json({ error: "Pesanan tidak ditemukan." });
  const amount = req.body?.actual_net_payout !== undefined && req.body.actual_net_payout !== "" ? Number(req.body.actual_net_payout) : Number(o.estimated_net_payout);
  const saved = await orderSvc.updateOrder(o.id, {
    actual_net_payout: amount, finance_status: "SETTLED", settled_date: req.body?.settled_date || today(),
    settlement_ref: req.body?.settlement_ref || "Mutasi Bank"
  }, req.user, "VERIFY_TF", `Verifikasi transfer WA ${o.external_order_id}: Rp${amount.toLocaleString("id-ID")}`);
  res.json({ order: saved });
}));

router.post("/orders/:id/mark-rts", requirePermission("orders"), wrap(async (req, res) => {
  const o = (await query("SELECT * FROM orders WHERE id = $1", [req.params.id])).rows[0];
  if (!o) return res.status(404).json({ error: "Pesanan tidak ditemukan." });
  const existingRts = await query("SELECT id FROM returns_rts WHERE order_id = $1", [o.id]);
  if (existingRts.rows.length > 0) {
    return res.status(409).json({ error: "Data RTS untuk pesanan ini sudah tercatat." });
  }
  const b = req.body || {};
  const saved = await orderSvc.updateOrder(o.id, { delivery_status: "RTS", finance_status: "VOID" }, req.user, "UPDATE", `Tandai RTS ${o.external_order_id}`);
  const outbound = b.outbound_shipping_loss !== undefined && b.outbound_shipping_loss !== "" ? Number(b.outbound_shipping_loss) : Number(o.shipping_cost || 0);
  const retShip = b.return_shipping_loss !== undefined && b.return_shipping_loss !== "" ? Number(b.return_shipping_loss) : Math.round(Number(o.shipping_cost || 0) * 0.5);
  const packing = b.damaged_packing_loss !== undefined && b.damaged_packing_loss !== "" ? Number(b.damaged_packing_loss) : Number(o.total_packing_cost || 0);
  const restocked = b.is_restocked !== false && b.is_restocked !== "false";
  const defaultOrderHpp = Number(o.total_hpp_product || 0) + Number(o.total_hpp_bonus || 0);
  const hppLoss = restocked
    ? 0
    : (b.damaged_product_hpp_loss !== undefined && b.damaged_product_hpp_loss !== "" ? Number(b.damaged_product_hpp_loss) : defaultOrderHpp);
  const weightKg = b.weight_kg !== undefined && b.weight_kg !== "" ? Number(b.weight_kg) : Number(o.total_weight_kg || 0);
  const lostOmzet = b.lost_gross_omzet !== undefined && b.lost_gross_omzet !== "" ? Number(b.lost_gross_omzet) : Number(o.gross_amount || 0);
  const rts = await createRecord("returns_rts", {
    order_id: o.id, external_order_id: o.external_order_id, return_date: b.return_date || today(),
    channel_code: o.channel_code, parent_channel: o.parent_channel, aggregator: b.aggregator || o.aggregator, courier: b.courier || o.courier,
    customer_name: o.customer_name, customer_wa: orderSvc.normalizeWa(o.customer_wa), weight_kg: weightKg, lost_gross_omzet: lostOmzet,
    outbound_shipping_loss: outbound, return_shipping_loss: retShip, damaged_packing_loss: packing,
    damaged_product_hpp_loss: hppLoss, is_restocked: restocked, total_real_loss: outbound + retShip + packing + hppLoss,
    notes: b.notes || "Ditandai RTS dari tabel pesanan", admin_code: req.user.username
  }, req.user, `RTS ${o.external_order_id}`);
  res.json({ order: sanitizeOrder(saved, req.user), rts });
}));

router.post("/orders/import-marketplace", requirePermission("orders"), upload.single("file"), wrap(async (req, res) => {
  const marketplace = String(req.body.marketplace || "").trim();
  if (!marketplace) return res.status(400).json({ error: "Pilih Marketplace terlebih dahulu sebelum import." });
  const rows = req.file ? orderSvc.readSheetRows(req.file.buffer) : (req.body.rows || []);
  const dryRun = String(req.body.dryRun || req.query.dryRun || "false") === "true";
  res.json(await orderSvc.importMarketplaceRows(rows, { marketplace, actor: req.user, dryRun }));
}));

// ============ FINANCE: SETTLEMENT ============
router.post("/finance/reconcile-settlement", requirePermission("finance"), upload.single("file"), wrap(async (req, res) => {
  const rows = req.file ? orderSvc.readSheetRows(req.file.buffer) : (req.body.rows || []);
  const dryRun = String(req.body.dryRun || req.query.dryRun || "false") === "true";
  res.json(await orderSvc.reconcileSettlementRows(rows, {
    actor: req.user, dryRun, settledDate: req.body.settled_date, sourceLabel: req.body.source_label || (req.file ? req.file.originalname : "Manual")
  }));
}));

// ============ FINANCE: PIUTANG COD, MENGANTAR API, UNMATCHED & WEBHOOK LOGS ============
router.get("/finance/cod-receivables", requirePermission("finance"), wrap(async (req, res) => {
  const report = await codWebhook.getCodReceivablesReport({
    statusFilter: req.query.status || "UNSETTLED",
    courierFilter: req.query.courier || "ALL",
    search: req.query.search || ""
  });
  const isOwner = hasPermission(req.user, "users");
  res.json({
    ...report,
    mengantarConfigured: Boolean((process.env.MENGANTAR_API_KEY || "").trim()),
    mengantarWebhookSecretConfigured: Boolean((process.env.MENGANTAR_WEBHOOK_SECRET || "").trim()),
    webhookSecretConfigured: Boolean((process.env.WEBHOOK_INBOUND_SECRET || "").trim()),
    webhookSecretValue: isOwner ? (process.env.WEBHOOK_INBOUND_SECRET || "").trim() : ""
  });
}));

router.put("/finance/cod-config", requirePermission("finance"), wrap(async (req, res) => {
  const b = req.body || {};
  const current = await codWebhook.getCodWebhookConfig();
  const warnMin = Math.min(90, Math.max(1, Number(b.aging_warn_min_days ?? current.aging_warn_min_days ?? 8)));
  const macetGt = Math.min(180, Math.max(warnMin, Number(b.aging_macet_gt_days ?? current.aging_macet_gt_days ?? 14)));
  const staleGt = Math.min(90, Math.max(1, Number(b.stale_tracking_gt_days ?? current.stale_tracking_gt_days ?? 5)));
  const next = {
    delivered_settlement_mode: b.delivered_settlement_mode === "AUTO_SETTLE" ? "AUTO_SETTLE" : "WAITING_SETTLEMENT",
    update_shipping_and_fee: b.update_shipping_and_fee !== false && b.update_shipping_and_fee !== "false",
    auto_create_rts_loss: b.auto_create_rts_loss !== false && b.auto_create_rts_loss !== "false",
    auto_fetch_mengantar_detail: b.auto_fetch_mengantar_detail !== false && b.auto_fetch_mengantar_detail !== "false",
    webhook_auth_mode: b.webhook_auth_mode === "STRICT" ? "STRICT" : "FLEXIBLE",
    match_window_days: Math.min(180, Math.max(7, Number(b.match_window_days || current.match_window_days || 45))),
    aging_warn_min_days: warnMin,
    aging_macet_gt_days: macetGt,
    stale_tracking_gt_days: staleGt,
    max_log_rows: Math.min(10000, Math.max(100, Number(b.max_log_rows || current.max_log_rows || 1000))),
    retention_days: Math.min(90, Math.max(1, Number(b.retention_days || current.retention_days || 14))),
    skip_duplicate_noop_logs: b.skip_duplicate_noop_logs !== false && b.skip_duplicate_noop_logs !== "false"
  };
  await query(
    `INSERT INTO system_settings (setting_key, setting_value, updated_at) VALUES ('cod_webhook_config', $1, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    [JSON.stringify(next)]
  );
  const isOwner = hasPermission(req.user, "users");
  const envUpdates = {};
  if (isOwner) {
    if (b.mengantarApiKey && String(b.mengantarApiKey).trim()) envUpdates.MENGANTAR_API_KEY = String(b.mengantarApiKey).trim();
    if (b.mengantarWebhookSecret && String(b.mengantarWebhookSecret).trim()) envUpdates.MENGANTAR_WEBHOOK_SECRET = String(b.mengantarWebhookSecret).trim();
    if (b.webhookInboundSecret !== undefined && String(b.webhookInboundSecret).trim() !== "__KEEP__") {
      envUpdates.WEBHOOK_INBOUND_SECRET = String(b.webhookInboundSecret).trim();
    }
    if (Object.keys(envUpdates).length > 0) upsertEnvValues(envUpdates);
  }
  res.json({
    success: true,
    config: next,
    mengantarConfigured: Boolean((process.env.MENGANTAR_API_KEY || "").trim()),
    mengantarWebhookSecretConfigured: Boolean((process.env.MENGANTAR_WEBHOOK_SECRET || "").trim()),
    webhookSecretConfigured: Boolean((process.env.WEBHOOK_INBOUND_SECRET || "").trim()),
    webhookSecretValue: isOwner ? (process.env.WEBHOOK_INBOUND_SECRET || "").trim() : ""
  });
}));

router.post("/finance/cod-settle", requirePermission("finance"), wrap(async (req, res) => {
  const b = req.body || {};
  const ids = Array.isArray(b.orderIds) ? b.orderIds : (b.orderId ? [b.orderId] : []);
  if (ids.length === 0) return res.status(400).json({ error: "Pilih minimal 1 pesanan COD untuk dicairkan." });
  const settledDate = b.settled_date || today();
  const ref = String(b.settlement_ref || "Pencairan COD").trim();
  let settledCount = 0;
  for (const id of ids) {
    const o = (await query("SELECT * FROM orders WHERE id = $1", [id])).rows[0];
    if (!o || o.finance_status === "VOID" || o.parent_channel !== "WHATSAPP" || String(o.payment_method || "").toUpperCase() !== "COD") continue;
    const payout = ids.length === 1 && b.actual_net_payout !== undefined && b.actual_net_payout !== ""
      ? Number(b.actual_net_payout)
      : Number(o.estimated_net_payout || 0);
    await orderSvc.updateOrder(o.id, {
      actual_net_payout: payout,
      finance_status: "SETTLED",
      delivery_status: "DELIVERED",
      settled_date: settledDate,
      settlement_ref: ref
    }, req.user, "SETTLE", `Cairkan COD ${o.external_order_id}: Rp${payout.toLocaleString("id-ID")}`);
    settledCount += 1;
  }
  res.json({ success: true, settledCount });
}));

router.post("/finance/mengantar/sync", requirePermission("finance"), wrap(async (req, res) => {
  const b = req.body || {};
  const since = b.since || today();
  const until = b.until || today();
  const fetched = await mengantar.fetchMengantarOrders({
    since,
    until,
    courier: b.courier || "ALL",
    cod: b.cod || "COD",
    status: b.status || "ALL"
  });
  if (fetched.orders.length === 0) {
    return res.json({ success: true, pagesFetched: fetched.pagesFetched, truncated: fetched.truncated, total: 0, matchedUpdated: 0, matchedNoop: 0, unmatched: 0, errors: 0 });
  }
  const result = await codWebhook.processIncomingPayloads(fetched.orders, { source: "MENGANTAR_API", actor: req.user });
  res.json({ success: true, pagesFetched: fetched.pagesFetched, truncated: fetched.truncated, ...result });
}));

router.get("/finance/mengantar/track", requirePermission("finance", "orders"), wrap(async (req, res) => {
  const detail = await mengantar.fetchMengantarOrderDetail({
    orderId: req.query.order_id,
    trackingId: req.query.tracking_id
  });
  res.json({ order: detail });
}));

router.get("/finance/unmatched-shipments", requirePermission("finance"), wrap(async (req, res) => {
  const st = String(req.query.status || "OPEN").toUpperCase();
  const params = [];
  let sql = "SELECT * FROM cod_unmatched_shipments";
  if (st !== "ALL") {
    params.push(st);
    sql += " WHERE resolution_status = $1";
  }
  sql += " ORDER BY last_seen_at DESC LIMIT 300";
  const rows = (await query(sql, params)).rows;
  res.json({ rows });
}));

router.post("/finance/unmatched-shipments/rematch", requirePermission("finance"), wrap(async (req, res) => {
  res.json(await codWebhook.rematchAllOpenUnmatched(req.user));
}));

router.post("/finance/unmatched-shipments/:id/create-order", requirePermission("finance"), wrap(async (req, res) => {
  res.status(201).json(await codWebhook.createOrderFromUnmatched(req.params.id, req.user));
}));

router.post("/finance/unmatched-shipments/:id/link-order", requirePermission("finance"), wrap(async (req, res) => {
  if (!req.body?.order_id) return res.status(400).json({ error: "Pilih order tujuan terlebih dahulu." });
  res.json(await codWebhook.linkUnmatchedToOrder(req.params.id, req.body.order_id, req.user));
}));

router.post("/finance/unmatched-shipments/:id/ignore", requirePermission("finance"), wrap(async (req, res) => {
  const r = await query(
    "UPDATE cod_unmatched_shipments SET resolution_status = 'IGNORED', resolved_by = $1, resolved_at = NOW(), updated_at = NOW() WHERE id = $2 RETURNING *",
    [req.user.username, req.params.id]
  );
  if (r.rows.length === 0) return res.status(404).json({ error: "Data paket tidak ditemukan." });
  sheets.enqueueMirror({ tabName: "cod_unmatched_shipments", pgTable: "cod_unmatched_shipments", action: "UPDATE", recordId: r.rows[0].id, record: r.rows[0] });
  res.json({ row: r.rows[0] });
}));

router.get("/finance/webhook-logs", requirePermission("finance"), wrap(async (req, res) => {
  const st = String(req.query.status || "ALL").toUpperCase();
  const params = [];
  let sql = "SELECT * FROM webhook_logs";
  if (st !== "ALL") {
    params.push(st);
    sql += " WHERE process_status = $1";
  }
  sql += " ORDER BY received_at DESC LIMIT 200";
  const [rowsRes, cntRes, cfg] = await Promise.all([
    query(sql, params),
    query("SELECT COUNT(*) AS cnt FROM webhook_logs"),
    codWebhook.getCodWebhookConfig()
  ]);
  const rows = rowsRes.rows;
  const approxKb = Math.round(rows.reduce((s, r) => s + JSON.stringify(r.raw_payload || {}).length + 220, 0) / 1024);
  res.json({
    rows,
    stats: {
      count: Number(cntRes.rows[0]?.cnt || 0),
      maxRows: Number(cfg.max_log_rows || 1000),
      retentionDays: Number(cfg.retention_days || 14),
      approxKb
    }
  });
}));

router.post("/finance/webhook-logs/simulate", requirePermission("finance"), wrap(async (req, res) => {
  const result = await codWebhook.processIncomingPayloads(req.body, { source: "SIMULASI_TEST", actor: req.user });
  res.json({ success: true, ...result });
}));

router.post("/finance/webhook-logs/cleanup", requirePermission("finance"), wrap(async (req, res) => {
  if (req.body?.clearAll) {
    const del = await query("DELETE FROM webhook_logs");
    return res.json({ success: true, deletedAll: del.rowCount || 0 });
  }
  const resClean = await codWebhook.cleanupWebhookLogs();
  res.json({ success: true, ...resClean });
}));

// ============ GENERIC CRUD: AD SPENDS / RTS / OPEX / SKU ============
const VALID_AD_TARGETS = new Set(["WHATSAPP", "WA_COD", "WA_TF", "SHOPEE", "TIKTOK", "OTHER"]);
const VALID_OPEX_CHANNELS = new Set(["GENERAL", "WHATSAPP", "WA_COD", "WA_TF", "SHOPEE", "TIKTOK", "OTHER"]);

async function computeAdSpendRow(body) {
  const settings = await getSettingsMap();
  const attr = settings.ad_tax_and_attribution || {};
  const plat = String(body.platform || "OTHER").toUpperCase();
  let target = body.target_channel ? String(body.target_channel).toUpperCase() : "OTHER";
  if (plat === "SHOPEE_ADS") target = "SHOPEE";
  if (plat === "TIKTOK_ADS") target = "TIKTOK";
  if (!VALID_AD_TARGETS.has(target)) {
    throw Object.assign(new Error(`Channel tujuan iklan '${target}' tidak valid.`), { status: 400 });
  }
  const defaultTax = plat === "META" ? attr.meta_ppn_pct : plat === "GOOGLE" ? attr.google_ppn_pct : plat === "SHOPEE_ADS" ? attr.shopee_ads_ppn_pct : plat === "TIKTOK_ADS" ? attr.tiktok_ads_ppn_pct : 0;
  const taxPct = body.tax_pct !== undefined && body.tax_pct !== "" ? Number(body.tax_pct) : Number(defaultTax || 0);
  const raw = Number(body.raw_spend || 0);
  const tax = Math.round((raw * taxPct) / 100);
  return {
    spend_date: body.spend_date || today(), end_date: body.end_date || body.spend_date || today(), platform: plat,
    target_channel: target, placement_detail: body.placement_detail || null, ad_account_id: body.ad_account_id || "",
    campaign_id: body.campaign_id || "", campaign_name: body.campaign_name || "", raw_spend: raw, tax_pct: taxPct,
    tax_ppn_amount: tax, total_spend: raw + tax, source_type: body.source_type || "MANUAL", notes: body.notes || null
  };
}

async function guardMetaDouble(row, excludeId) {
  if (row.platform !== "META" || row.source_type === "BANK_ADJUSTMENT") return;
  if (excludeId && Number(row.raw_spend || 0) === 0) return;
  const r = await query(
    `SELECT COUNT(*) AS cnt FROM ad_spends
     WHERE platform = 'META'
       AND source_type = 'API_AUTO'
       AND spend_date <= $2
       AND COALESCE(end_date, spend_date) >= $1
       AND id <> $3`,
    [row.spend_date, row.end_date, excludeId || "00000000-0000-0000-0000-000000000000"]
  );
  if (Number(r.rows[0].cnt) > 0) {
    throw Object.assign(new Error("Biaya Meta untuk tanggal ini sudah tersinkron otomatis dari API. Gunakan tipe 'Penyesuaian Tagihan Bank' agar tidak terhitung ganda."), { status: 409 });
  }
}

router.get("/ad-spends", requirePermission("ads"), wrap(async (req, res) => {
  const { since, until } = dateRange(req);
  res.json({ rows: (await query("SELECT * FROM ad_spends WHERE spend_date >= $1 AND spend_date <= $2 ORDER BY spend_date DESC, created_at DESC", [since, until])).rows });
}));
router.post("/ad-spends", requirePermission("ads"), wrap(async (req, res) => {
  const row = await computeAdSpendRow(req.body || {});
  await guardMetaDouble(row);
  row.admin_code = req.user.username;
  res.status(201).json({ row: await createRecord("ad_spends", row, req.user, `Tambah biaya iklan ${row.platform} → ${row.target_channel} Rp${row.total_spend.toLocaleString("id-ID")}`) });
}));
// NOTE: must be registered BEFORE the "/ad-spends/:id" routes below,
// otherwise Express matches "slot-config" as an :id param (invalid uuid error).
router.put("/ad-spends/slot-config", requirePermission("ads"), wrap(async (req, res) => {
  const settings = await getSettingsMap();
  const nextCfg = {
    google_enabled: true,
    shopee_enabled: true,
    tiktok_enabled: true,
    shopee_cpas_enabled: false,
    ...(settings.ad_daily_slots || {}),
    ...(req.body || {})
  };
  nextCfg.google_enabled = Boolean(nextCfg.google_enabled);
  nextCfg.shopee_enabled = Boolean(nextCfg.shopee_enabled);
  nextCfg.tiktok_enabled = Boolean(nextCfg.tiktok_enabled);
  nextCfg.shopee_cpas_enabled = Boolean(nextCfg.shopee_cpas_enabled);
  await query(
    `INSERT INTO system_settings (setting_key, setting_value, updated_at) VALUES ('ad_daily_slots', $1, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    [JSON.stringify(nextCfg)]
  );
  res.json({ success: true, ad_daily_slots: nextCfg });
}));

router.put("/ad-spends/:id", requirePermission("ads"), wrap(async (req, res) => {
  const existing = (await query("SELECT * FROM ad_spends WHERE id = $1", [req.params.id])).rows[0];
  if (!existing) return res.status(404).json({ error: "Data biaya iklan tidak ditemukan." });
  const row = await computeAdSpendRow(req.body || {});
  // Jika baris hasil sinkronisasi otomatis (API_AUTO) diedit oleh user, ubah ke MANUAL
  // agar auto-sync Meta saat reload halaman tidak menimpa perubahan user.
  if (existing.source_type === "API_AUTO" && row.source_type === "API_AUTO") {
    row.source_type = "MANUAL";
  }
  await guardMetaDouble(row, req.params.id);
  res.json({ row: await updateRecord("ad_spends", req.params.id, row, req.user) });
}));
router.delete("/ad-spends/:id", requirePermission("ads"), wrap(async (req, res) => {
  await deleteRecord("ad_spends", req.params.id, req.user);
  res.json({ success: true });
}));

function computeRtsRow(b) {
  const parentMap = { WA_COD: "WHATSAPP", WA_TF: "WHATSAPP", SHOPEE: "SHOPEE", TIKTOK: "TIKTOK", OTHER: "OTHER" };
  const outbound = Math.max(0, Number(b.outbound_shipping_loss || 0));
  const ret = Math.max(0, Number(b.return_shipping_loss || 0));
  const pack = Math.max(0, Number(b.damaged_packing_loss || 0));
  const restocked = b.is_restocked === true || b.is_restocked === "true" || b.is_restocked === "on";
  const hpp = restocked ? 0 : Math.max(0, Number(b.damaged_product_hpp_loss || 0));
  const ch = b.channel_code || "WA_COD";
  const extId = b.external_order_id ? String(b.external_order_id).trim() : null;
  let agg = b.aggregator ? String(b.aggregator).trim() : "";
  if (!agg) {
    if (ch === "SHOPEE") agg = "Shopee";
    else if (ch === "TIKTOK") agg = "Tiktok";
  }
  let custName = b.customer_name ? String(b.customer_name).trim() : "";
  if (!custName) {
    const labelMap = { SHOPEE: "Shopee", TIKTOK: "TikTok Shop", WA_COD: "WA COD", WA_TF: "WA Transfer", OTHER: "Lainnya" };
    custName = extId ? `Pembeli ${labelMap[ch] || ch} #${extId.slice(-6)}` : `Pembeli ${labelMap[ch] || ch}`;
  }
  return {
    ...pickColumns(b, ["order_id", "courier", "notes"]),
    external_order_id: extId,
    aggregator: agg || null,
    customer_name: custName,
    customer_wa: orderSvc.normalizeWa(b.customer_wa),
    return_date: b.return_date || today(), channel_code: ch, parent_channel: parentMap[ch] || "OTHER",
    weight_kg: Number(b.weight_kg || 0), lost_gross_omzet: Number(b.lost_gross_omzet || 0),
    outbound_shipping_loss: outbound, return_shipping_loss: ret, damaged_packing_loss: pack,
    damaged_product_hpp_loss: hpp, is_restocked: restocked, total_real_loss: outbound + ret + pack + hpp
  };
}
router.get("/returns", requirePermission("orders"), wrap(async (req, res) => {
  const { since, until } = dateRange(req);
  res.json({ rows: (await query("SELECT * FROM returns_rts WHERE return_date >= $1 AND return_date <= $2 ORDER BY return_date DESC, created_at DESC", [since, until])).rows });
}));
router.post("/returns", requirePermission("orders"), wrap(async (req, res) => {
  const b = req.body || {};
  const row = computeRtsRow(b);
  let autoLinked = false;

  if (row.external_order_id) {
    const dupRts = await query(
      "SELECT id, return_date FROM returns_rts WHERE LOWER(COALESCE(external_order_id,'')) = LOWER($1) LIMIT 1",
      [row.external_order_id]
    );
    if (dupRts.rows.length > 0) {
      const dStr = dupRts.rows[0].return_date instanceof Date ? dupRts.rows[0].return_date.toISOString().split("T")[0] : String(dupRts.rows[0].return_date).slice(0, 10);
      return res.status(409).json({ error: `Paket return untuk ID Pesanan "${row.external_order_id}" sudah tercatat pada tanggal ${dStr}.` });
    }

    // Smart Auto-Link: if order exists in orders table, link order_id & mark it RTS/VOID so revenue isn't double counted
    if (!row.order_id) {
      const matchedOrder = await query(
        "SELECT * FROM orders WHERE LOWER(external_order_id) = LOWER($1) OR LOWER(COALESCE(resi_number,'')) = LOWER($1) LIMIT 1",
        [row.external_order_id]
      );
      if (matchedOrder.rows.length > 0) {
        const mo = matchedOrder.rows[0];
        const existingByOrder = await query("SELECT id FROM returns_rts WHERE order_id = $1 LIMIT 1", [mo.id]);
        if (existingByOrder.rows.length > 0) {
          return res.status(409).json({ error: `Pesanan ${mo.external_order_id} sudah tercatat sebagai RTS.` });
        }
        row.order_id = mo.id;
        row.external_order_id = mo.external_order_id;
        if (!b.channel_code) {
          row.channel_code = mo.channel_code;
          row.parent_channel = mo.parent_channel;
        }
        if (!b.customer_name) row.customer_name = mo.customer_name;
        if (!b.customer_wa) row.customer_wa = orderSvc.normalizeWa(mo.customer_wa);
        if (!row.lost_gross_omzet && mo.gross_amount) row.lost_gross_omzet = Number(mo.gross_amount);
        if (!row.weight_kg && mo.total_weight_kg) row.weight_kg = Number(mo.total_weight_kg);
        await orderSvc.updateOrder(mo.id, { delivery_status: "RTS", finance_status: "VOID" }, req.user, "UPDATE", `Auto-link RTS ${mo.external_order_id}`);
        autoLinked = true;
      }
    }
  }

  row.admin_code = req.user.username;
  const saved = await createRecord("returns_rts", row, req.user, `Tambah RTS ${row.external_order_id || row.customer_name || ""} [${row.channel_code}] kerugian Rp${row.total_real_loss.toLocaleString("id-ID")}`);
  res.status(201).json({ row: saved, autoLinked });
}));
router.put("/returns/:id", requirePermission("finance", "orders"), wrap(async (req, res) => {
  const existing = (await query("SELECT * FROM returns_rts WHERE id = $1", [req.params.id])).rows[0];
  if (!existing) return res.status(404).json({ error: "Data RTS tidak ditemukan." });
  const merged = { ...existing, ...(req.body || {}) };
  res.json({ row: await updateRecord("returns_rts", req.params.id, computeRtsRow(merged), req.user) });
}));
router.delete("/returns/:id", requirePermission("finance"), wrap(async (req, res) => {
  await deleteRecord("returns_rts", req.params.id, req.user);
  res.json({ success: true });
}));

const OPEX_COLS = ["expense_date", "end_date", "category", "allocated_channel", "amount", "payment_account", "description"];
router.get("/opex", requirePermission("finance"), wrap(async (req, res) => {
  const { since, until } = dateRange(req);
  await opexRecurring.ensureRecurringOpexForRange(since, until, req.user);
  const [expRes, recurringRules, settings] = await Promise.all([
    query(
      `SELECT * FROM opex_expenses
       WHERE expense_date <= $2 AND COALESCE(end_date, expense_date) >= $1
       ORDER BY is_auto_recurring DESC, expense_date DESC, created_at DESC`,
      [since, until]
    ),
    opexRecurring.listRecurringRules(),
    getSettingsMap()
  ]);
  const rows = expRes.rows.map((r) => {
    const pr = opexRecurring.computeProratedOpex(r, since, until);
    return {
      ...r,
      daily_amount: pr.dailyAmount,
      prorated_amount: pr.prorated,
      total_days: pr.totalDays,
      inter_days: pr.interDays
    };
  });
  res.json({
    rows,
    recurringRules,
    csCommissionPerOrder: Number(settings.operational_costs?.cs_commission_wa_delivered || 0)
  });
}));
router.post("/opex", requirePermission("finance"), wrap(async (req, res) => {
  const row = pickColumns(req.body || {}, OPEX_COLS);
  row.expense_date = row.expense_date || today();
  if (row.end_date && row.end_date < row.expense_date) row.end_date = row.expense_date;
  row.amount = Number(row.amount || 0);
  row.allocated_channel = String(row.allocated_channel || "GENERAL").toUpperCase();
  if (!VALID_OPEX_CHANNELS.has(row.allocated_channel)) {
    return res.status(400).json({ error: `Alokasi channel OPEX '${row.allocated_channel}' tidak valid.` });
  }
  row.admin_code = req.user.username;
  res.status(201).json({ row: await createRecord("opex_expenses", row, req.user, `Tambah OPEX ${row.category} Rp${row.amount.toLocaleString("id-ID")}`) });
}));
router.put("/opex/:id", requirePermission("finance"), wrap(async (req, res) => {
  const existing = (await query("SELECT * FROM opex_expenses WHERE id = $1", [req.params.id])).rows[0];
  if (!existing) return res.status(404).json({ error: "Catatan OPEX tidak ditemukan." });
  const row = pickColumns(req.body || {}, OPEX_COLS);
  if (row.amount !== undefined) row.amount = Number(row.amount || 0);
  if (row.end_date && (row.expense_date || existing.expense_date)) {
    const startRef = row.expense_date || String(existing.expense_date).slice(0, 10);
    if (row.end_date < startRef) row.end_date = startRef;
  }
  if (row.allocated_channel !== undefined) {
    row.allocated_channel = String(row.allocated_channel || "GENERAL").toUpperCase();
    if (!VALID_OPEX_CHANNELS.has(row.allocated_channel)) {
      return res.status(400).json({ error: `Alokasi channel OPEX '${row.allocated_channel}' tidak valid.` });
    }
  }
  if (existing.is_auto_recurring) row.is_manual_override = true;
  res.json({ row: await updateRecord("opex_expenses", req.params.id, row, req.user) });
}));
router.delete("/opex/:id", requirePermission("finance"), wrap(async (req, res) => {
  await deleteRecord("opex_expenses", req.params.id, req.user);
  res.json({ success: true });
}));

router.get("/opex/recurring", requirePermission("finance"), wrap(async (req, res) => {
  res.json({ rows: await opexRecurring.listRecurringRules() });
}));
router.post("/opex/recurring", requirePermission("finance"), wrap(async (req, res) => {
  res.status(201).json({ row: await opexRecurring.createRecurringRule(req.body || {}, req.user) });
}));
router.put("/opex/recurring/:id", requirePermission("finance"), wrap(async (req, res) => {
  res.json({ row: await opexRecurring.updateRecurringRule(req.params.id, req.body || {}, req.user) });
}));
router.delete("/opex/recurring/:id", requirePermission("finance"), wrap(async (req, res) => {
  res.json(await opexRecurring.deleteRecurringRule(req.params.id, req.user));
}));
router.post("/opex/recurring/sync", requirePermission("finance"), wrap(async (req, res) => {
  const since = req.body?.since || `${today().slice(0, 7)}-01`;
  const until = req.body?.until || today();
  res.json({ success: true, ...(await opexRecurring.ensureRecurringOpexForRange(since, until, req.user)) });
}));

const SKU_COLS = ["sku_code", "variant_name", "pack_size", "weight_kg", "default_price", "hpp_product", "hpp_packaging", "effective_from", "is_active"];
router.get("/skus", requirePermission("finance", "settings"), wrap(async (req, res) => res.json({ rows: await getActiveSkus() })));
router.post("/skus", requirePermission("finance", "settings"), wrap(async (req, res) => {
  const row = pickColumns(req.body || {}, SKU_COLS);
  row.sku_code = String(row.sku_code || "").toUpperCase().replace(/\s+/g, "_");
  row.effective_from = row.effective_from || today();
  row.is_active = row.is_active !== false && row.is_active !== "false";
  res.status(201).json({ row: await createRecord("products_sku", row, req.user, `Tambah SKU ${row.sku_code}`) });
}));
router.put("/skus/:id", requirePermission("finance", "settings"), wrap(async (req, res) => {
  const row = pickColumns(req.body || {}, SKU_COLS);
  if (row.is_active !== undefined) row.is_active = row.is_active !== false && row.is_active !== "false";
  res.json({ row: await updateRecord("products_sku", req.params.id, row, req.user) });
}));
router.delete("/skus/:id", requirePermission("finance", "settings"), wrap(async (req, res) => {
  await deleteRecord("products_sku", req.params.id, req.user);
  res.json({ success: true });
}));

// ============ INGREDIENT PRICES & AUTO-HPP ============
router.get("/ingredients/hpp-logs", requirePermission("finance", "settings"), wrap(async (req, res) => {
  res.json(await ingredientHpp.getIngredientHppDashboardData());
}));

router.post("/ingredients/hpp-logs", requirePermission("finance", "settings"), wrap(async (req, res) => {
  const result = await ingredientHpp.upsertIngredientPriceLog(req.body || {}, req.user);
  res.status(201).json(result);
}));

router.delete("/ingredients/hpp-logs/:id", requirePermission("finance", "settings"), wrap(async (req, res) => {
  res.json(await ingredientHpp.deleteIngredientPriceLog(req.params.id, req.user));
}));

// ============ SETTINGS, USERS, CONNECTIONS ============
router.get("/settings", requirePermission("settings"), wrap(async (req, res) => res.json(await getSettingsMap())));
router.put("/settings/:key", requirePermission("finance", "settings"), wrap(async (req, res) => {
  const key = req.params.key;
  if (!hasPermission(req.user, "settings") && key !== "recipe_bom") {
    return res.status(403).json({ error: "Anda tidak memiliki izin mengubah pengaturan ini." });
  }
  const allowed = ["aggregator_fees", "marketplace_fees", "operational_costs", "ad_tax_and_attribution", "wa_manual_presets", "monthly_targets", "recipe_bom", "ad_daily_slots", "cod_webhook_config"];
  if (!allowed.includes(key)) return res.status(400).json({ error: "Kunci pengaturan tidak valid." });
  const before = (await getSettingsMap())[key];
  await query(
    `INSERT INTO system_settings (setting_key, setting_value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    [key, JSON.stringify(req.body)]
  );
  let syncStats = null;
  if (key === "recipe_bom") {
    syncStats = await ingredientHpp.recomputeTimelineAndSyncOrders(req.user);
  }
  const { recordAudit } = require("../db/pool");
  const audit = await recordAudit(null, { actorUsername: req.user.username, actorRole: req.user.role, actionType: "UPDATE", entityTable: "system_settings", entityId: key, changeSummary: `Ubah pengaturan ${key}`, beforeData: before, afterData: req.body });
  sheets.enqueueMirror({ auditEntry: audit });
  res.json({ success: true, ...(syncStats ? { syncStats } : {}) });
}));

router.get("/users", requirePermission("users"), wrap(async (req, res) => {
  const rawRows = (await query("SELECT id, username, display_name, role, admin_code, is_active, custom_permissions, created_at FROM users_access ORDER BY role, username")).rows;
  const rows = rawRows.map((u) => {
    let custom = u.custom_permissions;
    if (typeof custom === "string") {
      try { custom = JSON.parse(custom); } catch (_) { custom = null; }
    }
    return {
      ...u,
      custom_permissions: Array.isArray(custom) ? custom : null,
      effective_permissions: resolveUserPermissions(u),
      default_role_permissions: ROLE_PERMISSIONS[u.role] || []
    };
  });
  res.json({ rows, all_permissions: ALL_PERMISSIONS, role_permissions: ROLE_PERMISSIONS });
}));

router.post("/users", requirePermission("users"), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.username || !b.password || !ROLE_PERMISSIONS[b.role]) return res.status(400).json({ error: "Username, password, dan role wajib valid." });
  const hash = await bcrypt.hash(String(b.password), 10);
  const customPerms = Array.isArray(b.custom_permissions) ? sanitizePermissionsList(b.custom_permissions) : null;
  const newId = crypto.randomUUID();
  await query(
    "INSERT INTO users_access (id, username, display_name, role, password_hash, admin_code, is_active, custom_permissions) VALUES ($1,$2,$3,$4,$5,$6,TRUE,$7)",
    [newId, String(b.username).toLowerCase().trim(), b.display_name || b.username, b.role, hash, b.admin_code || null, customPerms ? JSON.stringify(customPerms) : null]
  );
  res.status(201).json({ success: true, id: newId });
}));

router.put("/users/:id", requirePermission("users"), wrap(async (req, res) => {
  const b = req.body || {};
  const existing = (await query("SELECT id, username, display_name, role, admin_code, is_active, custom_permissions FROM users_access WHERE id = $1", [req.params.id])).rows[0];
  if (!existing) return res.status(404).json({ error: "User tidak ditemukan." });

  const nextRole = ROLE_PERMISSIONS[b.role] ? b.role : existing.role;
  const nextActive = typeof b.is_active === "boolean" ? b.is_active : existing.is_active;

  let nextCustomPerms = existing.custom_permissions;
  let customPermsProvided = false;
  if (b.custom_permissions === null) {
    nextCustomPerms = null;
    customPermsProvided = true;
  } else if (Array.isArray(b.custom_permissions)) {
    nextCustomPerms = sanitizePermissionsList(b.custom_permissions);
    customPermsProvided = true;
  }

  // Prevent admin from locking themselves out of user management or deactivating self
  if (req.params.id === req.user.id) {
    if (!nextActive) return res.status(400).json({ error: "Tidak dapat menonaktifkan akun yang sedang Anda gunakan." });
    const effectiveAfter = Array.isArray(nextCustomPerms) ? nextCustomPerms : (ROLE_PERMISSIONS[nextRole] || []);
    if (!effectiveAfter.includes("users")) {
      return res.status(400).json({ error: "Tidak dapat mencabut hak akses Manajemen User dari akun Anda sendiri." });
    }
  }

  if (b.password && String(b.password).trim().length > 0) {
    if (String(b.password).length < 6) return res.status(400).json({ error: "Password baru minimal 6 karakter." });
    await query("UPDATE users_access SET password_hash = $1, updated_at = NOW() WHERE id = $2", [await bcrypt.hash(String(b.password), 10), req.params.id]);
  }

  if (customPermsProvided) {
    await query(
      "UPDATE users_access SET display_name = COALESCE($1, display_name), role = $2, admin_code = $3, is_active = $4, custom_permissions = $5, updated_at = NOW() WHERE id = $6",
      [b.display_name || existing.display_name, nextRole, b.admin_code !== undefined ? (b.admin_code || null) : existing.admin_code, nextActive, nextCustomPerms ? JSON.stringify(nextCustomPerms) : null, req.params.id]
    );
  } else {
    await query(
      "UPDATE users_access SET display_name = COALESCE($1, display_name), role = $2, admin_code = $3, is_active = $4, updated_at = NOW() WHERE id = $5",
      [b.display_name || existing.display_name, nextRole, b.admin_code !== undefined ? (b.admin_code || null) : existing.admin_code, nextActive, req.params.id]
    );
  }

  const { recordAudit } = require("../db/pool");
  const audit = await recordAudit(null, {
    actorUsername: req.user.username,
    actorRole: req.user.role,
    actionType: "UPDATE",
    entityTable: "users_access",
    entityId: req.params.id,
    changeSummary: `Ubah hak akses user ${existing.username} (role: ${nextRole}, mode: ${Array.isArray(nextCustomPerms) ? `custom ${nextCustomPerms.length} fitur` : "default role"})`,
    beforeData: { role: existing.role, is_active: existing.is_active, custom_permissions: existing.custom_permissions },
    afterData: { role: nextRole, is_active: nextActive, custom_permissions: nextCustomPerms }
  });
  sheets.enqueueMirror({ auditEntry: audit });
  res.json({ success: true });
}));
router.post("/users/change-password", wrap(async (req, res) => {
  const { old_password, new_password } = req.body || {};
  const u = (await query("SELECT * FROM users_access WHERE id = $1", [req.user.id])).rows[0];
  if (!u || !(await bcrypt.compare(String(old_password || ""), u.password_hash))) return res.status(400).json({ error: "Password lama salah." });
  if (!new_password || String(new_password).length < 6) return res.status(400).json({ error: "Password baru minimal 6 karakter." });
  await query("UPDATE users_access SET password_hash = $1, updated_at = NOW() WHERE id = $2", [await bcrypt.hash(String(new_password), 10), u.id]);
  res.json({ success: true });
}));

router.post("/connections/postgres", requirePermission("users"), wrap(async (req, res) => {
  const b = req.body || {};
  const status = await reconfigurePostgres({
    connectionString: b.connectionString, host: b.host, port: b.port, database: b.database, user: b.user, password: b.password, ssl: Boolean(b.ssl)
  }, migrateAndSeed);
  res.json({ success: true, db: status, message: "Terhubung ke PostgreSQL. Silakan login ulang (user default dibuat jika database kosong)." });
}));

router.post("/connections/google-sheets", requirePermission("users"), wrap(async (req, res) => {
  const b = req.body || {};
  const updates = {};
  if (b.spreadsheetId) updates.GOOGLE_SHEET_ID = String(b.spreadsheetId).trim();
  if (b.serviceAccountJson) {
    const parsed = typeof b.serviceAccountJson === "string" ? JSON.parse(b.serviceAccountJson) : b.serviceAccountJson;
    updates.GOOGLE_SERVICE_ACCOUNT_EMAIL = parsed.client_email;
    updates.GOOGLE_PRIVATE_KEY = parsed.private_key;
    updates.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = "";
  }
  upsertEnvValues(updates);
  sheets.invalidateSheetsCache();
  res.json({ success: true, backup: sheets.getBackupSyncStatus() });
}));

router.post("/connections/n8n-webhook", requirePermission("users"), wrap(async (req, res) => {
  const b = req.body || {};
  upsertEnvValues({
    N8N_WEBHOOK_ENABLED: b.enabled === false || b.enabled === "false" ? "false" : "true",
    N8N_WEBHOOK_FORM_URL: String(b.formUrl || "").trim(),
    N8N_WEBHOOK_META_URL: String(b.metaUrl || "").trim()
  });
  res.json({ success: true, n8n: n8n.getWebhookStatus() });
}));

router.post("/connections/integrations", requirePermission("users"), wrap(async (req, res) => {
  const b = req.body || {};
  const updates = {};
  if (b.metaAccessToken && String(b.metaAccessToken).trim()) updates.META_ACCESS_TOKEN = String(b.metaAccessToken).trim();
  if (b.metaApiVersion !== undefined) updates.META_API_VERSION = String(b.metaApiVersion || "v19.0").trim();
  if (b.metaDefaultAccountIds !== undefined) updates.META_DEFAULT_ACCOUNT_IDS = String(b.metaDefaultAccountIds || "").trim();
  if (b.telegramBotToken && String(b.telegramBotToken).trim()) updates.TELEGRAM_BOT_TOKEN = String(b.telegramBotToken).trim();
  if (b.telegramChatId !== undefined) updates.TELEGRAM_CHAT_ID = String(b.telegramChatId || "").trim();
  if (b.geminiApiKey && String(b.geminiApiKey).trim()) updates.GEMINI_API_KEY = String(b.geminiApiKey).trim();
  if (b.geminiModel !== undefined) updates.GEMINI_MODEL = String(b.geminiModel || "gemini-2.5-flash").trim();
  if (b.waGatewayUrl !== undefined) updates.WA_GATEWAY_URL = String(b.waGatewayUrl || "").trim();
  if (b.waGatewayToken && String(b.waGatewayToken).trim()) updates.WA_GATEWAY_TOKEN = String(b.waGatewayToken).trim();
  if (b.wahaSession !== undefined) updates.WAHA_SESSION = String(b.wahaSession || "default").trim();
  if (b.mengantarApiKey && String(b.mengantarApiKey).trim()) updates.MENGANTAR_API_KEY = String(b.mengantarApiKey).trim();
  if (b.mengantarWebhookSecret && String(b.mengantarWebhookSecret).trim()) updates.MENGANTAR_WEBHOOK_SECRET = String(b.mengantarWebhookSecret).trim();
  if (b.webhookInboundSecret !== undefined) updates.WEBHOOK_INBOUND_SECRET = String(b.webhookInboundSecret || "").trim();
  upsertEnvValues(updates);
  res.json({ success: true, message: "Kredensial integrasi berhasil disimpan ke .env server." });
}));

// ============ BACKUP & AUDIT ============
router.get("/backup/status", requirePermission("backup"), (req, res) => res.json(sheets.getBackupSyncStatus()));
router.post("/backup/full-resync", requirePermission("backup"), wrap(async (req, res) => {
  const since = req.body?.since || `${today().slice(0, 7)}-01`;
  const until = req.body?.until || today();
  const pnl = await computePnlReport({ since, until, mode: "order_date" });
  const counts = await sheets.fullResyncAllToSheets(pnl);
  res.json({ success: true, counts });
}));
router.get("/audit-logs", requirePermission("audit"), wrap(async (req, res) => {
  const [rowsRes, cntRes, cfg] = await Promise.all([
    query("SELECT id, created_at, actor_username, actor_role, action_type, entity_table, entity_id, change_summary, sheets_synced, (before_data IS NOT NULL OR after_data IS NOT NULL) AS has_diff FROM audit_logs ORDER BY created_at DESC LIMIT 300"),
    query("SELECT COUNT(*) AS cnt FROM audit_logs"),
    auditLogSvc.getAuditLogConfig(true)
  ]);
  const rows = rowsRes.rows;
  const approxKb = Math.round(rows.reduce((s, r) => s + String(r.change_summary || "").length + 180, 0) / 1024);
  res.json({
    rows,
    stats: {
      count: Number(cntRes.rows[0]?.cnt || 0),
      maxRows: cfg.max_rows,
      retentionDays: cfg.retention_days,
      approxKb
    },
    config: cfg
  });
}));

router.put("/audit-logs/config", requirePermission("audit"), wrap(async (req, res) => {
  const current = await auditLogSvc.getAuditLogConfig(true);
  const b = req.body || {};
  const next = auditLogSvc.normalizeAuditConfig({
    max_rows: b.max_rows ?? current.max_rows,
    retention_days: b.retention_days ?? current.retention_days,
    store_payload_diff: b.store_payload_diff !== undefined ? Boolean(b.store_payload_diff && b.store_payload_diff !== "false") : current.store_payload_diff,
    mirror_to_sheets: b.mirror_to_sheets !== undefined ? Boolean(b.mirror_to_sheets && b.mirror_to_sheets !== "false") : current.mirror_to_sheets,
    sheets_max_rows: b.sheets_max_rows ?? current.sheets_max_rows
  });
  await query(
    `INSERT INTO system_settings (setting_key, setting_value, updated_at) VALUES ('audit_log_config', $1, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    [JSON.stringify(next)]
  );
  auditLogSvc.setCachedAuditConfig(next);
  res.json({ success: true, config: next });
}));

router.post("/audit-logs/cleanup", requirePermission("audit"), wrap(async (req, res) => {
  if (req.body?.clearAll) {
    const del = await query("DELETE FROM audit_logs");
    return res.json({ success: true, deletedAll: del.rowCount || 0 });
  }
  const result = await auditLogSvc.cleanupAuditLogs();
  res.json({ success: true, ...result });
}));

// ============ META ADS ============
router.get("/meta/accounts", requirePermission("meta"), wrap(async (req, res) => res.json(await meta.fetchAdAccounts(dateRange(req)))));
router.get("/meta/live", requirePermission("meta"), wrap(async (req, res) => {
  const { since, until } = dateRange(req);
  const accountIds = req.query.accounts ? String(req.query.accounts).split(",").filter(Boolean) : [];
  const bundle = await meta.fetchLiveMetaBundle({ accountIds, since, until });
  if (bundle.configured) n8n.dispatchN8nWebhook("meta", "RELOAD_DATA_API_META", { since, until, accounts: bundle.accountsInfo, campaignsCount: bundle.campaigns.length });
  res.json(bundle);
}));
router.get("/meta/daily-chart", requirePermission("meta"), wrap(async (req, res) => {
  const accountIds = req.query.accounts ? String(req.query.accounts).split(",").filter(Boolean) : [];
  res.json(await meta.fetchDailyChartInsights({ accountIds, days: req.query.days, resultActionType: req.query.resultActionType || "add_payment_info" }));
}));
router.post("/meta/toggle", requirePermission("meta"), wrap(async (req, res) => res.json(await meta.toggleMetaEntityStatus(req.body || {}))));
router.post("/meta/sync-spend", requirePermission("meta", "finance"), wrap(async (req, res) => {
  const b = req.body || {};
  res.json(await meta.syncMetaSpendToDatabase({ accountIds: b.accountIds, since: b.since || today(), until: b.until || today(), actor: req.user }));
}));
router.put("/meta/campaign-channel", requirePermission("meta"), wrap(async (req, res) => {
  const { campaignId, targetChannel } = req.body || {};
  const settings = await getSettingsMap();
  const attr = settings.ad_tax_and_attribution;
  attr.campaign_overrides = attr.campaign_overrides || {};
  if (!targetChannel || targetChannel === "AUTO") delete attr.campaign_overrides[campaignId];
  else attr.campaign_overrides[campaignId] = targetChannel;
  await query(
    `INSERT INTO system_settings (setting_key, setting_value, updated_at) VALUES ('ad_tax_and_attribution', $1, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    [JSON.stringify(attr)]
  );
  res.json({ success: true });
}));

// ============ AI & WHATSAPP ============
router.post("/ai/parse-wa", requirePermission("orders"), wrap(async (req, res) => {
  const skus = await getActiveSkus();
  res.json(await ext.parseWhatsAppChatWithGemini(String(req.body?.text || ""), skus));
}));
router.post("/wa/send-manual", requirePermission("orders"), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.whatsapp || !b.message) return res.status(400).json({ error: "Nomor WhatsApp dan pesan wajib diisi." });

  const { cleanWa, intlWa, payload: waWebhookPayload } = n8n.buildWaManualPayload({
    whatsapp: b.whatsapp,
    message: b.message,
    imageUrl: b.imageUrl || ""
  });

  // 1. Kirim ke Webhook n8n dengan parameter identik Meta Dashboard.html
  const whResult = await n8n.dispatchN8nWebhookSync("form", "KIRIM_WA_MANUAL", waWebhookPayload);

  // 2. Jika WAHA juga dikonfigurasi, kirim langsung via WAHA; jika tidak & webhook sukses, pakai respons webhook
  let result;
  if ((process.env.WA_GATEWAY_URL || "").trim()) {
    result = await ext.sendDirectWhatsAppMessage({ whatsapp: b.whatsapp, message: b.message, imageUrl: b.imageUrl });
    if (whResult.sent) result.webhookResponse = whResult.summary;
  } else if (whResult.sent && whResult.ok) {
    result = {
      mode: "n8n_webhook",
      phone: cleanWa,
      phoneIntl: intlWa,
      webhookResponse: whResult.summary
    };
  } else {
    result = await ext.sendDirectWhatsAppMessage({ whatsapp: b.whatsapp, message: b.message, imageUrl: b.imageUrl });
    if (whResult.sent) result.webhookResponse = whResult.summary;
  }

  const { recordAudit } = require("../db/pool");
  await recordAudit(null, {
    actorUsername: req.user.username, actorRole: req.user.role, actionType: "WA_MANUAL",
    entityTable: "wa_manual", entityId: result.phone || cleanWa,
    changeSummary: String(b.message).slice(0, 140),
    afterData: { whatsapp: result.phone || cleanWa, message: b.message, imageUrl: b.imageUrl || "", mode: result.mode, webhookResponse: result.webhookResponse || "" }
  });
  res.json(result);
}));

router.get("/wa/history", requirePermission("orders"), wrap(async (req, res) => {
  const rows = (await query(
    "SELECT id, created_at, actor_username, entity_id AS whatsapp, change_summary, after_data FROM audit_logs WHERE action_type = 'WA_MANUAL' ORDER BY created_at DESC LIMIT 100"
  )).rows;
  res.json({ rows });
}));

router.handleInboundCodWebhook = handleInboundCodWebhook;
module.exports = router;
