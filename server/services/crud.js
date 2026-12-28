const crypto = require("crypto");
const { query, recordAudit } = require("../db/pool");
const { enqueueMirror } = require("./sheetsMirror");
const { dispatchN8nWebhook, buildMetaDashboardPayload } = require("./n8nWebhook");

/**
 * Generic CRUD helper: writes to PostgreSQL, records audit log, mirrors to Google Sheets (async),
 * and dispatches non-blocking webhook to n8n if configured.
 */
const ENTITY_CONFIG = {
  ad_spends: { tab: "ad_spends", label: "Biaya Iklan", n8nType: "BIAYA_IKLAN" },
  returns_rts: { tab: "returns_rts", label: "Paket Return", n8nType: "PAKET_RETURN" },
  opex_expenses: { tab: "opex_ledger", label: "OPEX", n8nType: "OPEX_EXPENSE" },
  products_sku: { tab: "products_sku", label: "Master SKU", n8nType: "MASTER_SKU" },
  orders: { tab: "orders_master", label: "Pesanan", n8nType: "ORDER_DATA" }
};

function pickColumns(data, allowed) {
  const out = {};
  for (const k of allowed) if (data[k] !== undefined) out[k] = data[k] === "" ? null : data[k];
  return out;
}

function serializeParam(v) {
  if (v instanceof Date) {
    const p = (n) => String(n).padStart(2, "0");
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  if (v !== null && typeof v === "object") return JSON.stringify(v);
  return v;
}

async function createRecord(table, data, actor, summary, webhookMeta = {}) {
  const id = data.id || crypto.randomUUID();
  const row = { ...data, id };
  const cols = Object.keys(row);
  const placeholders = cols.map((_, i) => `$${i + 1}`);
  const values = cols.map((c) => serializeParam(row[c]));
  const res = await query(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${placeholders.join(",")}) RETURNING *`, values);
  const saved = res.rows[0];
  const audit = await recordAudit(null, {
    actorUsername: actor?.username, actorRole: actor?.role, actionType: "CREATE",
    entityTable: table, entityId: id, changeSummary: summary || `Tambah ${ENTITY_CONFIG[table]?.label || table}`,
    afterData: saved
  });
  enqueueMirror({ tabName: ENTITY_CONFIG[table]?.tab, pgTable: table, action: "CREATE", recordId: id, record: saved, auditEntry: audit });
  const mapped = webhookMeta?.skipOutgoingWebhook ? null : buildMetaDashboardPayload(table, saved, actor, webhookMeta);
  if (mapped) {
    dispatchN8nWebhook("form", mapped.webhookType, mapped.payload);
  }
  return saved;
}

async function updateRecord(table, id, data, actor, summary, actionType = "UPDATE") {
  const before = (await query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0];
  if (!before) throw Object.assign(new Error("Data tidak ditemukan."), { status: 404 });
  const cols = Object.keys(data).filter((c) => c !== "id");
  if (cols.length === 0) return before;
  const sets = cols.map((c, i) => `${c} = $${i + 1}`);
  const values = cols.map((c) => serializeParam(data[c]));
  values.push(id);
  const res = await query(`UPDATE ${table} SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $${values.length} RETURNING *`, values);
  const saved = res.rows[0];
  const changed = cols.filter((c) => String(before[c] ?? "") !== String(saved[c] ?? "")).join(", ");
  const audit = await recordAudit(null, {
    actorUsername: actor?.username, actorRole: actor?.role, actionType,
    entityTable: table, entityId: id,
    changeSummary: summary || `Ubah ${ENTITY_CONFIG[table]?.label || table}${changed ? ` (${changed})` : ""}`,
    beforeData: before, afterData: saved
  });
  enqueueMirror({ tabName: ENTITY_CONFIG[table]?.tab, pgTable: table, action: "UPDATE", recordId: id, record: saved, auditEntry: audit });
  return saved;
}

async function deleteRecord(table, id, actor, summary) {
  const before = (await query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0];
  if (!before) throw Object.assign(new Error("Data tidak ditemukan."), { status: 404 });
  await query(`DELETE FROM ${table} WHERE id = $1`, [id]);
  const audit = await recordAudit(null, {
    actorUsername: actor?.username, actorRole: actor?.role, actionType: "DELETE",
    entityTable: table, entityId: id, changeSummary: summary || `Hapus ${ENTITY_CONFIG[table]?.label || table}`,
    beforeData: before
  });
  enqueueMirror({ tabName: ENTITY_CONFIG[table]?.tab, pgTable: table, action: "DELETE", recordId: id, record: null, auditEntry: audit });
  return before;
}

module.exports = { createRecord, updateRecord, deleteRecord, pickColumns, serializeParam, ENTITY_CONFIG };
