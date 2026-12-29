const { query } = require("../db/pool");

const DEFAULT_AUDIT_CONFIG = {
  max_rows: 1000,
  retention_days: 30,
  store_payload_diff: false,
  mirror_to_sheets: false,
  sheets_max_rows: 200
};

let cachedConfig = { ...DEFAULT_AUDIT_CONFIG };
let cacheLoadedAt = 0;
let lastCleanupAt = 0;

function normalizeAuditConfig(raw = {}) {
  return {
    max_rows: Math.min(20000, Math.max(50, Number(raw.max_rows ?? DEFAULT_AUDIT_CONFIG.max_rows))),
    retention_days: Math.min(365, Math.max(1, Number(raw.retention_days ?? DEFAULT_AUDIT_CONFIG.retention_days))),
    store_payload_diff: Boolean(raw.store_payload_diff),
    mirror_to_sheets: Boolean(raw.mirror_to_sheets),
    sheets_max_rows: Math.min(2000, Math.max(20, Number(raw.sheets_max_rows ?? DEFAULT_AUDIT_CONFIG.sheets_max_rows)))
  };
}

async function getAuditLogConfig(forceRefresh = false) {
  if (!forceRefresh && cacheLoadedAt > 0 && Date.now() - cacheLoadedAt < 30000) {
    return cachedConfig;
  }
  try {
    const res = await query("SELECT setting_value FROM system_settings WHERE setting_key = 'audit_log_config' LIMIT 1");
    if (res.rows.length > 0 && res.rows[0].setting_value) {
      const val = typeof res.rows[0].setting_value === "string"
        ? JSON.parse(res.rows[0].setting_value)
        : res.rows[0].setting_value;
      cachedConfig = normalizeAuditConfig(val);
    } else {
      cachedConfig = { ...DEFAULT_AUDIT_CONFIG };
    }
    cacheLoadedAt = Date.now();
  } catch (_) {
    // Keep existing cachedConfig if DB not yet initialized
  }
  return cachedConfig;
}

function getCachedAuditConfig() {
  return cachedConfig;
}

function setCachedAuditConfig(next) {
  cachedConfig = normalizeAuditConfig(next);
  cacheLoadedAt = Date.now();
  return cachedConfig;
}

async function cleanupAuditLogs(cfgOverride = null) {
  const cfg = cfgOverride || (await getAuditLogConfig());
  const cutoffIso = new Date(Date.now() - cfg.retention_days * 86400000).toISOString();
  const delAge = await query("DELETE FROM audit_logs WHERE created_at < $1", [cutoffIso]);

  let trimmed = 0;
  const cntRes = await query("SELECT COUNT(*) AS cnt FROM audit_logs");
  const total = Number(cntRes.rows[0]?.cnt || 0);
  if (total > cfg.max_rows) {
    const excess = total - cfg.max_rows;
    const oldIds = await query("SELECT id FROM audit_logs ORDER BY created_at ASC LIMIT $1", [excess]);
    if (oldIds.rows.length > 0) {
      const ids = oldIds.rows.map((r) => r.id);
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const ph = chunk.map((_, idx) => `$${idx + 1}`).join(",");
        await query(`DELETE FROM audit_logs WHERE id IN (${ph})`, chunk);
      }
      trimmed = ids.length;
    }
  }
  return { deletedByAge: delAge.rowCount || 0, trimmedByQuota: trimmed };
}

function triggerThrottledAuditCleanup() {
  if (Date.now() - lastCleanupAt > 60000) {
    lastCleanupAt = Date.now();
    cleanupAuditLogs().catch((e) => console.warn("[AuditCleanup]", e.message));
  }
}

const auditCleanupTimer = setInterval(() => {
  cleanupAuditLogs().catch(() => {});
}, 30 * 60 * 1000);
auditCleanupTimer.unref();

module.exports = {
  DEFAULT_AUDIT_CONFIG,
  normalizeAuditConfig,
  getAuditLogConfig,
  getCachedAuditConfig,
  setCachedAuditConfig,
  cleanupAuditLogs,
  triggerThrottledAuditCleanup
};
