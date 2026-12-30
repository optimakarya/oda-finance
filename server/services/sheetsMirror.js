const { google } = require("googleapis");
const fs = require("fs");
const path = require("path");
const { query } = require("../db/pool");

/**
 * GOOGLE SHEETS 1-WAY LIVE BACKUP MIRROR ENGINE (Google Service Account API - No n8n)
 * Whenever Website creates, edits, settles, or deletes records in PostgreSQL,
 * this background queue mirrors the exact row by UUID (`id` in Column A) to Google Sheets
 * and appends a row to the `audit_logs` tab.
 */

const TAB_SCHEMAS = {
  orders_master: [
    "id", "external_order_id", "order_date", "source_order_date", "parent_channel", "channel_code",
    "customer_name", "customer_wa", "customer_address", "payment_method", "aggregator", "courier",
    "items_summary", "total_weight_kg", "gross_amount", "shipping_cost",
    "platform_or_cod_fee", "other_deductions", "estimated_net_payout",
    "actual_net_payout", "total_hpp_product", "total_hpp_bonus", "total_packing_cost",
    "cs_commission", "delivery_status", "finance_status", "settled_date",
    "settlement_ref", "admin_code", "notes", "updated_at",
    "resi_number", "mengantar_order_id", "tracking_status_raw", "delivered_at", "tracking_updated_at"
  ],
  ad_spends: [
    "id", "spend_date", "end_date", "platform", "target_channel", "placement_detail",
    "ad_account_id", "campaign_id", "campaign_name", "raw_spend", "tax_pct",
    "tax_ppn_amount", "total_spend", "source_type", "notes", "admin_code", "updated_at"
  ],
  returns_rts: [
    "id", "return_date", "external_order_id", "parent_channel", "channel_code",
    "aggregator", "courier", "customer_name", "customer_wa", "weight_kg",
    "lost_gross_omzet", "outbound_shipping_loss", "return_shipping_loss",
    "damaged_packing_loss", "damaged_product_hpp_loss", "is_restocked",
    "total_real_loss", "notes", "admin_code", "updated_at"
  ],
  opex_ledger: [
    "id", "expense_date", "category", "allocated_channel", "amount",
    "payment_account", "description", "admin_code", "updated_at",
    "end_date", "is_auto_recurring"
  ],
  products_sku: [
    "id", "sku_code", "variant_name", "pack_size", "weight_kg",
    "default_price", "hpp_product", "hpp_packaging", "effective_from",
    "is_active", "updated_at"
  ],
  ingredient_hpp_logs: [
    "id", "effective_date", "changed_fields", "hpp_per_kg", "hpp_500g",
    "hpp_250g", "hpp_100g", "total_batch_cost", "yield_kg", "processing_cost",
    "resolved_prices", "notes", "admin_code", "updated_at"
  ],
  cod_unmatched_shipments: [
    "id", "source", "external_order_id", "resi_number", "courier", "receiver_name",
    "normalized_wa", "cod_amount", "shipping_price", "estimated_price",
    "raw_status", "mapped_status", "resolution_status", "resolved_order_ext_id",
    "hit_count", "last_seen_at", "updated_at"
  ],
  pnl_summary_backup: [
    "generated_at", "period_label", "accounting_mode", "channel",
    "orders_count", "rts_count", "gross_omzet", "deductions_shipping_and_fees",
    "net_revenue", "hpp_and_packing", "gross_profit", "ad_spend_inc_tax",
    "rts_real_loss", "variable_commission", "channel_net_profit", "net_margin_pct"
  ],
  audit_logs: [
    "id", "created_at_wib", "actor_username", "actor_role", "action_type",
    "entity_table", "entity_id", "change_summary", "before_json", "after_json"
  ]
};

let sheetsClientCache = null;
let tabSheetIdMap = {}; // tabName -> numeric sheetId (needed for deleteDimension)
let tabsInitializedForSheetId = null;

const syncState = {
  configured: false,
  lastSyncedAt: null,
  lastError: null,
  pendingJobs: 0,
  totalMirroredOps: 0,
  recentOperations: [] // keeps last 25 ops for diagnostics/testing
};

let queuePromise = Promise.resolve();

function getSheetCredentials() {
  const spreadsheetId = (process.env.GOOGLE_SHEET_ID || "").trim();
  if (!spreadsheetId) return null;

  const keyFile = (process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || "").trim();
  if (keyFile) {
    const resolved = path.resolve(process.cwd(), keyFile);
    if (fs.existsSync(resolved)) {
      const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
      return {
        spreadsheetId,
        clientEmail: parsed.client_email,
        privateKey: parsed.private_key
      };
    }
  }

  const clientEmail = (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "").trim();
  let privateKey = (process.env.GOOGLE_PRIVATE_KEY || "").trim();
  if (privateKey.startsWith('"') && privateKey.endsWith('"')) {
    privateKey = privateKey.slice(1, -1);
  }
  privateKey = privateKey.replace(/\\n/g, "\n");

  if (clientEmail && privateKey) {
    return { spreadsheetId, clientEmail, privateKey };
  }

  return null;
}

function invalidateSheetsCache() {
  sheetsClientCache = null;
  tabSheetIdMap = {};
  tabsInitializedForSheetId = null;
}

async function getSheetsClient() {
  const creds = getSheetCredentials();
  if (!creds) {
    syncState.configured = false;
    return null;
  }
  syncState.configured = true;

  if (!sheetsClientCache) {
    const auth = new google.auth.JWT({
      email: creds.clientEmail,
      key: creds.privateKey,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"]
    });
    await auth.authorize();
    sheetsClientCache = google.sheets({ version: "v4", auth });
  }
  return { sheets: sheetsClientCache, spreadsheetId: creds.spreadsheetId, clientEmail: creds.clientEmail };
}

function formatDateCell(val) {
  if (val === null || val === undefined) return "";
  if (val instanceof Date) return val.toISOString().split("T")[0];
  const s = String(val);
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.slice(0, 10);
  return s;
}

function formatTimestampWib(val) {
  try {
    const d = val ? new Date(val) : new Date();
    return d.toLocaleString("id-ID", { timeZone: "Asia/Jakarta", hour12: false });
  } catch (_) {
    return String(val || new Date().toISOString());
  }
}

function serializeRecordForTab(tabName, rec) {
  const cols = TAB_SCHEMAS[tabName];
  if (!cols || !rec) return [];

  if (tabName === "audit_logs") {
    return [
      rec.id || "",
      formatTimestampWib(rec.created_at),
      rec.actor_username || "",
      rec.actor_role || "",
      rec.action_type || "",
      rec.entity_table || "",
      rec.entity_id || "",
      rec.change_summary || "",
      rec.before_data ? JSON.stringify(rec.before_data) : "",
      rec.after_data ? JSON.stringify(rec.after_data) : ""
    ];
  }

  return cols.map((col) => {
    const v = rec[col];
    if (v === null || v === undefined) return "";
    if (col.endsWith("_date") || col === "effective_from") return formatDateCell(v);
    if (col === "updated_at") return formatTimestampWib(v);
    if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
    if (typeof v === "object") return JSON.stringify(v);
    return v;
  });
}

async function ensureTabsExist(sheets, spreadsheetId) {
  if (tabsInitializedForSheetId === spreadsheetId && Object.keys(tabSheetIdMap).length > 0) {
    return;
  }

  const meta = await sheets.spreadsheets.get({ spreadsheetId });
  const existingSheets = meta.data.sheets || [];
  tabSheetIdMap = {};
  existingSheets.forEach((s) => {
    if (s.properties && s.properties.title) {
      tabSheetIdMap[s.properties.title] = s.properties.sheetId;
    }
  });

  const missingTabs = Object.keys(TAB_SCHEMAS).filter((t) => !(t in tabSheetIdMap));
  if (missingTabs.length > 0) {
    const requests = missingTabs.map((title) => ({
      addSheet: { properties: { title } }
    }));
    const batchRes = await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests }
    });
    (batchRes.data.replies || []).forEach((rep) => {
      if (rep.addSheet && rep.addSheet.properties) {
        tabSheetIdMap[rep.addSheet.properties.title] = rep.addSheet.properties.sheetId;
      }
    });
  }

  // Ensure Row 1 headers exist on every tab
  for (const [tabName, headers] of Object.entries(TAB_SCHEMAS)) {
    const check = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${tabName}!A1:A1`
    });
    const hasHeader = check.data.values && check.data.values.length > 0 && check.data.values[0][0];
    if (!hasHeader) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${tabName}!A1`,
        valueInputOption: "RAW",
        requestBody: { values: [headers] }
      });
    }
  }

  tabsInitializedForSheetId = spreadsheetId;
}

async function findRowIndexById(sheets, spreadsheetId, tabName, recordId) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${tabName}!A:A`
  });
  const rows = res.data.values || [];
  const target = String(recordId);
  for (let i = 1; i < rows.length; i++) {
    if (rows[i] && String(rows[i][0]) === target) {
      return i; // 0-based index (row i+1 in A1 notation)
    }
  }
  return -1;
}

async function executeMirrorJob(job) {
  const opRecord = {
    timestamp: new Date().toISOString(),
    tabName: job.tabName,
    action: job.action,
    recordId: job.recordId,
    status: "queued"
  };

  const clientInfo = await getSheetsClient();
  if (!clientInfo) {
    opRecord.status = "skipped_unconfigured";
    pushRecentOp(opRecord);
    return;
  }

  const { sheets, spreadsheetId } = clientInfo;
  await ensureTabsExist(sheets, spreadsheetId);

  if (job.tabName && job.recordId) {
    const rowIdx = await findRowIndexById(sheets, spreadsheetId, job.tabName, job.recordId);

    if (job.action === "DELETE") {
      if (rowIdx >= 1) {
        const sheetId = tabSheetIdMap[job.tabName];
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: {
            requests: [
              {
                deleteDimension: {
                  range: {
                    sheetId,
                    dimension: "ROWS",
                    startIndex: rowIdx,
                    endIndex: rowIdx + 1
                  }
                }
              }
            ]
          }
        });
      }
    } else {
      const rowValues = serializeRecordForTab(job.tabName, job.record);
      if (rowIdx >= 1) {
        await sheets.spreadsheets.values.update({
          spreadsheetId,
          range: `${job.tabName}!A${rowIdx + 1}`,
          valueInputOption: "USER_ENTERED",
          requestBody: { values: [rowValues] }
        });
      } else {
        await sheets.spreadsheets.values.append({
          spreadsheetId,
          range: `${job.tabName}!A:A`,
          valueInputOption: "USER_ENTERED",
          insertDataOption: "INSERT_ROWS",
          requestBody: { values: [rowValues] }
        });
      }

      if (job.pgTable && job.action !== "DELETE") {
        try {
          await query(`UPDATE ${job.pgTable} SET sheets_synced_at = NOW() WHERE id = $1`, [job.recordId]);
        } catch (_) {}
      }
    }
  }

  const auditCfg = await require("./auditLogService").getAuditLogConfig().catch(() => ({ mirror_to_sheets: false }));
  if (job.auditEntry && auditCfg.mirror_to_sheets) {
    const auditRow = serializeRecordForTab("audit_logs", job.auditEntry);
    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: "audit_logs!A:A",
      valueInputOption: "USER_ENTERED",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: [auditRow] }
    });
    try {
      await query(`UPDATE audit_logs SET sheets_synced = TRUE WHERE id = $1`, [job.auditEntry.id]);
    } catch (_) {}
  }

  syncState.lastSyncedAt = new Date().toISOString();
  syncState.lastError = null;
  syncState.totalMirroredOps += 1;
  opRecord.status = "synced";
  pushRecentOp(opRecord);
}

function pushRecentOp(op) {
  syncState.recentOperations.unshift(op);
  if (syncState.recentOperations.length > 25) {
    syncState.recentOperations.pop();
  }
}

function enqueueMirror({ tabName, pgTable, action, recordId, record, auditEntry }) {
  const auditCfg = require("./auditLogService").getCachedAuditConfig();
  const effectiveAudit = auditCfg.mirror_to_sheets ? auditEntry : null;
  if (!tabName && !effectiveAudit) return queuePromise;

  syncState.pendingJobs += 1;
  queuePromise = queuePromise
    .then(() => executeMirrorJob({ tabName, pgTable, action, recordId, record, auditEntry: effectiveAudit }))
    .catch((err) => {
      console.error("[SheetsMirror] Sync error:", err.message);
      syncState.lastError = err.message;
      pushRecentOp({
        timestamp: new Date().toISOString(),
        tabName,
        action,
        recordId,
        status: "error",
        error: err.message
      });
    })
    .finally(() => {
      syncState.pendingJobs = Math.max(0, syncState.pendingJobs - 1);
    });
  return queuePromise;
}

async function fullResyncAllToSheets(pnlSummaryData = null) {
  const clientInfo = await getSheetsClient();
  if (!clientInfo) {
    throw new Error("Google Sheets Service Account belum dikonfigurasi di .env / Pengaturan Backup.");
  }
  const { sheets, spreadsheetId } = clientInfo;
  await ensureTabsExist(sheets, spreadsheetId);

  const auditCfg = await require("./auditLogService").getAuditLogConfig().catch(() => ({ mirror_to_sheets: false, sheets_max_rows: 200 }));
  const tableMappings = [
    { tab: "orders_master", sql: "SELECT * FROM orders ORDER BY order_date DESC, created_at DESC" },
    { tab: "ad_spends", sql: "SELECT * FROM ad_spends ORDER BY spend_date DESC, created_at DESC" },
    { tab: "returns_rts", sql: "SELECT * FROM returns_rts ORDER BY return_date DESC, created_at DESC" },
    { tab: "opex_ledger", sql: "SELECT * FROM opex_expenses ORDER BY expense_date DESC, created_at DESC" },
    { tab: "products_sku", sql: "SELECT * FROM products_sku ORDER BY sku_code ASC" },
    { tab: "ingredient_hpp_logs", sql: "SELECT * FROM ingredient_hpp_logs ORDER BY effective_date DESC" },
    { tab: "cod_unmatched_shipments", sql: "SELECT * FROM cod_unmatched_shipments ORDER BY last_seen_at DESC" },
    ...(auditCfg.mirror_to_sheets
      ? [{ tab: "audit_logs", sql: `SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ${Math.max(20, Number(auditCfg.sheets_max_rows || 200))}` }]
      : [])
  ];

  const summaryCounts = {};

  for (const m of tableMappings) {
    const dbRes = await query(m.sql);
    const headers = TAB_SCHEMAS[m.tab];
    const rows = dbRes.rows.map((r) => serializeRecordForTab(m.tab, r));

    await sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: `${m.tab}!A:AZ`
    });

    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${m.tab}!A1`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [headers, ...rows] }
    });

    summaryCounts[m.tab] = rows.length;
  }

  if (pnlSummaryData && Array.isArray(pnlSummaryData.channels)) {
    const nowStr = formatTimestampWib(new Date());
    const headers = TAB_SCHEMAS.pnl_summary_backup;
    const pnlRows = pnlSummaryData.channels.map((ch) => [
      nowStr,
      `${pnlSummaryData.since} s/d ${pnlSummaryData.until}`,
      pnlSummaryData.mode,
      ch.label,
      ch.ordersCount,
      ch.rtsCount,
      ch.grossOmzet,
      ch.totalDeductions,
      ch.netRevenue,
      ch.totalHppAndPacking,
      ch.grossProfit,
      ch.adSpend,
      ch.rtsLoss,
      ch.commission,
      ch.channelNetProfit,
      `${ch.netMarginPct.toFixed(2)}%`
    ]);

    await sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: "pnl_summary_backup!A:AZ"
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: "pnl_summary_backup!A1",
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [headers, ...pnlRows] }
    });
    summaryCounts.pnl_summary_backup = pnlRows.length;
  }

  syncState.lastSyncedAt = new Date().toISOString();
  syncState.lastError = null;
  syncState.totalMirroredOps += 1;
  return summaryCounts;
}

function getBackupSyncStatus() {
  const creds = getSheetCredentials();
  return {
    configured: Boolean(creds),
    spreadsheetId: creds ? creds.spreadsheetId : "",
    serviceAccountEmail: creds ? creds.clientEmail : "",
    lastSyncedAt: syncState.lastSyncedAt,
    lastError: syncState.lastError,
    pendingJobs: syncState.pendingJobs,
    totalMirroredOps: syncState.totalMirroredOps,
    recentOperations: syncState.recentOperations
  };
}

function flushMirrorQueue() {
  return queuePromise;
}

module.exports = {
  TAB_SCHEMAS,
  enqueueMirror,
  fullResyncAllToSheets,
  getBackupSyncStatus,
  invalidateSheetsCache,
  flushMirrorQueue
};
