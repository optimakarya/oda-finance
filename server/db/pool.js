const { Pool, types } = require("pg");
// Pertahankan kolom DATE (OID 1082) sebagai string 'YYYY-MM-DD' agar tidak tergeser oleh konversi TZ lokal <-> UTC
types.setTypeParser(1082, (v) => v);
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

let activePool = null;
let dbMeta = {
  mode: "uninitialized", // "postgresql" | "in_memory_preview"
  connected: false,
  host: "",
  database: "",
  lastError: null
};

function isPlaceholderUrl(url) {
  if (!url) return true;
  return (
    url.includes("host_postgres_anda") ||
    url.includes("password_anda") ||
    url.trim() === ""
  );
}

function buildPgConfigFromEnv() {
  const dbUrl = process.env.DATABASE_URL;
  const sslEnabled = String(process.env.PGSSL || "false").toLowerCase() === "true";
  const sslConfig = sslEnabled ? { rejectUnauthorized: false } : false;

  if (dbUrl && !isPlaceholderUrl(dbUrl)) {
    let parsedHost = "remote";
    let parsedDb = "postgres";
    let hasSslModeParam = false;
    let normalizedUrl = dbUrl;
    try {
      const u = new URL(dbUrl);
      parsedHost = u.hostname;
      parsedDb = (u.pathname || "").replace(/^\//, "") || "postgres";
      const sslMode = (u.searchParams.get("sslmode") || "").toLowerCase();
      hasSslModeParam = Boolean(sslMode);
      // Hilangkan SECURITY WARNING pg-connection-string untuk alias 'require'/'prefer'/'verify-ca'
      if (!sslEnabled && (sslMode === "require" || sslMode === "prefer" || sslMode === "verify-ca")) {
        u.searchParams.set("sslmode", "verify-full");
        normalizedUrl = u.toString();
      }
    } catch (_) {}
    const poolConfig = {
      connectionString: normalizedUrl,
      max: 15,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 8000
    };
    if (sslEnabled) {
      poolConfig.ssl = { rejectUnauthorized: false };
    } else if (!hasSslModeParam) {
      poolConfig.ssl = false;
    }
    return {
      poolConfig,
      host: parsedHost,
      database: parsedDb
    };
  }

  if (process.env.PGHOST && process.env.PGDATABASE && process.env.PGUSER) {
    return {
      poolConfig: {
        host: process.env.PGHOST,
        port: Number(process.env.PGPORT || 5432),
        database: process.env.PGDATABASE,
        user: process.env.PGUSER,
        password: process.env.PGPASSWORD || "",
        ssl: sslConfig,
        max: 15,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 8000
      },
      host: process.env.PGHOST,
      database: process.env.PGDATABASE
    };
  }

  return null;
}

function createInMemoryPool() {
  const { newDb, DataType } = require("pg-mem");
  const mem = newDb();

  mem.public.registerFunction({
    name: "gen_random_uuid",
    returns: DataType.uuid,
    implementation: () => crypto.randomUUID(),
    impure: true
  });

  mem.public.registerFunction({
    name: "current_database",
    returns: DataType.text,
    implementation: () => "oda_in_memory_preview"
  });

  const adapter = mem.adapters.createPg();
  const MemPool = adapter.Pool;
  return new MemPool();
}

async function initPool() {
  const forceMem = String(process.env.USE_IN_MEMORY_PG || "").toLowerCase() === "true";
  const realCfg = !forceMem ? buildPgConfigFromEnv() : null;

  if (realCfg) {
    try {
      const candidatePool = new Pool(realCfg.poolConfig);
      await candidatePool.query("SELECT 1");
      activePool = candidatePool;
      dbMeta = {
        mode: "postgresql",
        connected: true,
        host: realCfg.host,
        database: realCfg.database,
        lastError: null
      };
      console.log(`[DB] Connected directly to PostgreSQL (${realCfg.host}/${realCfg.database})`);
      return activePool;
    } catch (err) {
      console.error("[DB] Failed connecting to PostgreSQL, falling back to in-memory preview:", err.message);
      dbMeta.lastError = err.message;
    }
  }

  activePool = createInMemoryPool();
  dbMeta = {
    mode: "in_memory_preview",
    connected: true,
    host: "in-memory (pg-mem)",
    database: "oda_preview",
    lastError: dbMeta.lastError
  };
  console.log("[DB] Running with In-Memory PostgreSQL engine (isi DATABASE_URL di .env untuk PostgreSQL produksi)");
  return activePool;
}

function getPool() {
  if (!activePool) {
    throw new Error("Database pool belum diinisialisasi. Panggil initPool() terlebih dahulu.");
  }
  return activePool;
}

async function query(text, params = []) {
  return getPool().query(text, params);
}

async function withTransaction(workFn) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await workFn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

async function recordAudit(executor, {
  actorUsername = "system",
  actorRole = "system",
  actionType,
  entityTable,
  entityId,
  changeSummary,
  beforeData = null,
  afterData = null
}) {
  let auditSvc = null;
  try {
    auditSvc = require("../services/auditLogService");
  } catch (_) {}
  const cfg = auditSvc ? await auditSvc.getAuditLogConfig().catch(() => auditSvc.getCachedAuditConfig()) : { store_payload_diff: false };
  const storeDiff = Boolean(cfg.store_payload_diff);
  const storedBefore = storeDiff && beforeData ? beforeData : null;
  const storedAfter = storeDiff && afterData ? afterData : null;

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const db = executor && typeof executor.query === "function" ? executor : getPool();
  await db.query(
    `INSERT INTO audit_logs (
      id, created_at, actor_username, actor_role, action_type,
      entity_table, entity_id, change_summary, before_data, after_data, sheets_synced
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE)`,
    [
      id,
      now,
      actorUsername,
      actorRole,
      actionType,
      entityTable,
      String(entityId),
      changeSummary,
      storedBefore ? JSON.stringify(storedBefore) : null,
      storedAfter ? JSON.stringify(storedAfter) : null
    ]
  );
  if (auditSvc) auditSvc.triggerThrottledAuditCleanup();
  return {
    id,
    created_at: now,
    actor_username: actorUsername,
    actor_role: actorRole,
    action_type: actionType,
    entity_table: entityTable,
    entity_id: String(entityId),
    change_summary: changeSummary,
    before_data: storedBefore,
    after_data: storedAfter
  };
}

function getDbStatus() {
  return { ...dbMeta };
}

function upsertEnvValues(updates) {
  const envPath = path.resolve(process.cwd(), ".env");
  let content = "";
  if (fs.existsSync(envPath)) {
    content = fs.readFileSync(envPath, "utf8");
  } else {
    const examplePath = path.resolve(process.cwd(), ".env.example");
    if (fs.existsSync(examplePath)) {
      content = fs.readFileSync(examplePath, "utf8");
    }
  }

  for (const [key, val] of Object.entries(updates)) {
    if (val === undefined) continue;
    process.env[key] = String(val);
    const escapedVal = String(val).includes("\n") ? `"${String(val).replace(/\n/g, "\\n")}"` : String(val);
    const regex = new RegExp(`^#?\\s*${key}=.*$`, "m");
    if (regex.test(content)) {
      content = content.replace(regex, `${key}=${escapedVal}`);
    } else {
      content += `\n${key}=${escapedVal}`;
    }
  }
  fs.writeFileSync(envPath, content.trim() + "\n", "utf8");
}

async function reconfigurePostgres({ connectionString, host, port, database, user, password, ssl }, runMigrationsFn) {
  const sslConfig = ssl ? { rejectUnauthorized: false } : false;
  const poolConfig = connectionString
    ? { connectionString, ssl: sslConfig, max: 15, connectionTimeoutMillis: 8000 }
    : {
        host,
        port: Number(port || 5432),
        database,
        user,
        password: password || "",
        ssl: sslConfig,
        max: 15,
        connectionTimeoutMillis: 8000
      };

  const testPool = new Pool(poolConfig);
  await testPool.query("SELECT 1");

  const oldPool = activePool;
  activePool = testPool;

  let resolvedHost = host || "remote";
  let resolvedDb = database || "postgres";
  if (connectionString) {
    try {
      const u = new URL(connectionString);
      resolvedHost = u.hostname;
      resolvedDb = (u.pathname || "").replace(/^\//, "") || "postgres";
    } catch (_) {}
  }

  dbMeta = {
    mode: "postgresql",
    connected: true,
    host: resolvedHost,
    database: resolvedDb,
    lastError: null
  };

  if (connectionString) {
    upsertEnvValues({ DATABASE_URL: connectionString, PGSSL: ssl ? "true" : "false" });
  } else {
    upsertEnvValues({
      DATABASE_URL: "",
      PGHOST: host,
      PGPORT: port || 5432,
      PGDATABASE: database,
      PGUSER: user,
      PGPASSWORD: password || "",
      PGSSL: ssl ? "true" : "false"
    });
  }

  if (typeof runMigrationsFn === "function") {
    await runMigrationsFn();
  }

  if (oldPool && oldPool !== testPool && typeof oldPool.end === "function") {
    try { await oldPool.end(); } catch (_) {}
  }

  return getDbStatus();
}

async function closePool() {
  if (activePool && typeof activePool.end === "function") {
    try { await activePool.end(); } catch (_) {}
  }
}

function todayWib() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
}

module.exports = {
  initPool,
  getPool,
  closePool,
  query,
  withTransaction,
  recordAudit,
  getDbStatus,
  reconfigurePostgres,
  upsertEnvValues,
  todayWib
};
