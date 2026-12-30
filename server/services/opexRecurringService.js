const crypto = require("crypto");
const { query, recordAudit, todayWib } = require("../db/pool");
const { createRecord, updateRecord } = require("./crud");
const { enqueueMirror } = require("./sheetsMirror");

const VALID_ALLOC_CHANNELS = new Set(["GENERAL", "WHATSAPP", "SHOPEE", "TIKTOK", "OTHER"]);

function toYmdStr(v) {
  if (!v) return null;
  if (v instanceof Date) {
    const p = (n) => String(n).padStart(2, "0");
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return String(v).slice(0, 10);
}

function diffDaysInclusive(a, b) {
  const [ay, am, ad] = String(a).split("-").map(Number);
  const [by, bm, bd] = String(b).split("-").map(Number);
  const ms = Date.UTC(by, (bm || 1) - 1, bd || 1) - Date.UTC(ay, (am || 1) - 1, ad || 1);
  return Math.max(1, Math.round(ms / 86400000) + 1);
}

function computeProratedOpex(ex, since, until) {
  const sd = toYmdStr(ex.expense_date) || since;
  const rawEd = toYmdStr(ex.end_date) || sd;
  const ed = rawEd >= sd ? rawEd : sd;
  const totalDays = diffDaysInclusive(sd, ed);
  const rawAmount = Number(ex.amount || 0);
  const dailyAmount = Math.round(rawAmount / totalDays);

  const effStart = sd > since ? sd : since;
  const effEnd = ed < until ? ed : until;
  if (effEnd < effStart) {
    return { prorated: 0, totalDays, interDays: 0, dailyAmount, startDate: sd, endDate: ed };
  }
  const interDays = diffDaysInclusive(effStart, effEnd);
  const prorated = interDays === totalDays ? rawAmount : Math.round((rawAmount * interDays) / totalDays);
  return { prorated, totalDays, interDays, dailyAmount, startDate: sd, endDate: ed };
}

function getMonthsInRange(since, until) {
  const [sy, sm] = String(since).slice(0, 7).split("-").map(Number);
  const [uy, um] = String(until).slice(0, 7).split("-").map(Number);
  if (!sy || !sm || !uy || !um) return [];
  const out = [];
  let y = sy;
  let m = sm;
  let guard = 0;
  while ((y < uy || (y === uy && m <= um)) && guard < 36) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    guard += 1;
  }
  return out;
}

function monthBounds(ym) {
  const [y, m] = String(ym).split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    start: `${ym}-01`,
    end: `${ym}-${String(lastDay).padStart(2, "0")}`
  };
}

/**
 * Ensures 1 monthly row in `opex_expenses` exists per active recurring rule for every month in [since, until].
 * Idempotent & race-safe via `uq_opex_rule_month`.
 */
async function ensureRecurringOpexForRange(since, until, actor = null) {
  const months = getMonthsInRange(since, until);
  if (months.length === 0) return { created: 0 };

  const rulesRes = await query("SELECT * FROM opex_recurring_rules WHERE is_active = TRUE ORDER BY created_at ASC");
  const rules = rulesRes.rows;
  if (rules.length === 0) return { created: 0 };

  const sysActor = actor || { username: "auto_opex", role: "system" };
  let created = 0;

  for (const ym of months) {
    const { start, end } = monthBounds(ym);
    for (const r of rules) {
      if (r.start_month && ym < r.start_month) continue;
      if (r.end_month && ym > r.end_month) continue;

      const existing = await query(
        "SELECT id FROM opex_expenses WHERE recurring_rule_id = $1 AND recurring_month = $2 LIMIT 1",
        [r.id, ym]
      );
      if (existing.rows.length > 0) continue;

      const desc = r.description ? `${r.title} — ${r.description}` : `${r.title} (Auto-Rutin ${ym})`;
      try {
        await createRecord(
          "opex_expenses",
          {
            expense_date: start,
            end_date: end,
            category: r.category,
            allocated_channel: r.allocated_channel,
            amount: Number(r.monthly_amount || 0),
            payment_account: r.payment_account || null,
            description: desc,
            recurring_rule_id: r.id,
            recurring_month: ym,
            is_auto_recurring: true,
            is_manual_override: false,
            admin_code: sysActor.username || "auto_opex"
          },
          sysActor,
          `OPEX Rutin otomatis ${ym}: ${r.title} Rp${Number(r.monthly_amount || 0).toLocaleString("id-ID")}`
        );
        created += 1;
      } catch (err) {
        if (!String(err.message || "").toLowerCase().includes("unique") && err.code !== "23505") {
          console.warn("[OpexRecurring]", err.message);
        }
      }
    }
  }
  return { created };
}

async function listRecurringRules() {
  return (await query("SELECT * FROM opex_recurring_rules ORDER BY is_active DESC, category ASC, title ASC")).rows;
}

function validateRuleInput(b, existing = null) {
  const title = String(b.title ?? existing?.title ?? "").trim();
  if (!title) throw Object.assign(new Error("Nama pos pengeluaran rutin wajib diisi."), { status: 400 });
  const category = String(b.category ?? existing?.category ?? "GAJI_TETAP").trim().toUpperCase();
  const allocatedChannel = String(b.allocated_channel ?? existing?.allocated_channel ?? "GENERAL").trim().toUpperCase();
  if (!VALID_ALLOC_CHANNELS.has(allocatedChannel)) {
    throw Object.assign(new Error(`Alokasi channel '${allocatedChannel}' tidak valid.`), { status: 400 });
  }
  const monthlyAmount = Math.max(0, Number(b.monthly_amount ?? existing?.monthly_amount ?? 0));
  const startMonth = String(b.start_month ?? existing?.start_month ?? todayWib().slice(0, 7)).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(startMonth)) {
    throw Object.assign(new Error("Format Bulan Mulai harus YYYY-MM."), { status: 400 });
  }
  const rawEnd = b.end_month !== undefined ? b.end_month : existing?.end_month;
  const endMonth = rawEnd && String(rawEnd).trim() ? String(rawEnd).trim().slice(0, 7) : null;
  if (endMonth && !/^\d{4}-\d{2}$/.test(endMonth)) {
    throw Object.assign(new Error("Format Bulan Selesai harus YYYY-MM."), { status: 400 });
  }
  const isActive =
    b.is_active !== undefined
      ? b.is_active === true || b.is_active === "true" || b.is_active === "on"
      : existing
        ? Boolean(existing.is_active)
        : true;

  return {
    title,
    category,
    allocated_channel: allocatedChannel,
    monthly_amount: monthlyAmount,
    payment_account: b.payment_account !== undefined ? (String(b.payment_account || "").trim() || null) : (existing?.payment_account || null),
    description: b.description !== undefined ? (String(b.description || "").trim() || null) : (existing?.description || null),
    start_month: startMonth,
    end_month: endMonth,
    is_active: isActive
  };
}

async function createRecurringRule(input, actor) {
  const data = validateRuleInput(input);
  const id = crypto.randomUUID();
  const res = await query(
    `INSERT INTO opex_recurring_rules (
      id, title, category, allocated_channel, monthly_amount, payment_account,
      description, start_month, end_month, is_active, admin_code
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [
      id, data.title, data.category, data.allocated_channel, data.monthly_amount,
      data.payment_account, data.description, data.start_month, data.end_month,
      data.is_active, actor?.username || "admin"
    ]
  );
  const saved = res.rows[0];
  const audit = await recordAudit(null, {
    actorUsername: actor?.username,
    actorRole: actor?.role,
    actionType: "CREATE",
    entityTable: "opex_recurring_rules",
    entityId: id,
    changeSummary: `Tambah aturan OPEX rutin ${data.title} Rp${data.monthly_amount.toLocaleString("id-ID")}/bln`,
    afterData: saved
  });
  enqueueMirror({ auditEntry: audit });

  const ym = todayWib().slice(0, 7);
  await ensureRecurringOpexForRange(`${ym}-01`, todayWib(), actor);
  return saved;
}

async function updateRecurringRule(id, input, actor) {
  const existing = (await query("SELECT * FROM opex_recurring_rules WHERE id = $1", [id])).rows[0];
  if (!existing) throw Object.assign(new Error("Aturan OPEX rutin tidak ditemukan."), { status: 404 });
  const data = validateRuleInput(input, existing);
  const res = await query(
    `UPDATE opex_recurring_rules
     SET title = $1, category = $2, allocated_channel = $3, monthly_amount = $4,
         payment_account = $5, description = $6, start_month = $7, end_month = $8,
         is_active = $9, updated_at = NOW()
     WHERE id = $10 RETURNING *`,
    [
      data.title, data.category, data.allocated_channel, data.monthly_amount,
      data.payment_account, data.description, data.start_month, data.end_month,
      data.is_active, id
    ]
  );
  const saved = res.rows[0];

  // Sinkronkan bulan berjalan jika belum di-override manual oleh Finance
  const currMonth = todayWib().slice(0, 7);
  if (data.is_active && input.sync_current_month !== false) {
    const currRow = (await query(
      "SELECT * FROM opex_expenses WHERE recurring_rule_id = $1 AND recurring_month = $2 AND is_manual_override = FALSE LIMIT 1",
      [id, currMonth]
    )).rows[0];
    if (currRow) {
      const desc = data.description ? `${data.title} — ${data.description}` : `${data.title} (Auto-Rutin ${currMonth})`;
      await updateRecord("opex_expenses", currRow.id, {
        category: data.category,
        allocated_channel: data.allocated_channel,
        amount: data.monthly_amount,
        payment_account: data.payment_account,
        description: desc
      }, actor, `Sinkron update aturan OPEX rutin ${data.title} (${currMonth})`);
    } else {
      await ensureRecurringOpexForRange(`${currMonth}-01`, todayWib(), actor);
    }
  }

  const audit = await recordAudit(null, {
    actorUsername: actor?.username,
    actorRole: actor?.role,
    actionType: "UPDATE",
    entityTable: "opex_recurring_rules",
    entityId: id,
    changeSummary: `Ubah aturan OPEX rutin ${data.title} (aktif: ${data.is_active})`,
    beforeData: existing,
    afterData: saved
  });
  enqueueMirror({ auditEntry: audit });
  return saved;
}

async function deleteRecurringRule(id, actor) {
  const existing = (await query("SELECT * FROM opex_recurring_rules WHERE id = $1", [id])).rows[0];
  if (!existing) throw Object.assign(new Error("Aturan OPEX rutin tidak ditemukan."), { status: 404 });
  // Lepas tautan foreign/reference di masa lalu tanpa menghapus catatan historis bulan lalu
  await query("UPDATE opex_expenses SET recurring_rule_id = NULL WHERE recurring_rule_id = $1", [id]);
  await query("DELETE FROM opex_recurring_rules WHERE id = $1", [id]);
  const audit = await recordAudit(null, {
    actorUsername: actor?.username,
    actorRole: actor?.role,
    actionType: "DELETE",
    entityTable: "opex_recurring_rules",
    entityId: id,
    changeSummary: `Hapus aturan OPEX rutin ${existing.title} (historis OPEX tetap dipertahankan)`,
    beforeData: existing
  });
  enqueueMirror({ auditEntry: audit });
  return { success: true };
}

// Background scheduler setiap 6 jam agar bulan baru otomatis terisi
const opexTimer = setInterval(() => {
  const ym = todayWib().slice(0, 7);
  ensureRecurringOpexForRange(`${ym}-01`, todayWib()).catch(() => {});
}, 6 * 60 * 60 * 1000);
opexTimer.unref();

module.exports = {
  computeProratedOpex,
  ensureRecurringOpexForRange,
  listRecurringRules,
  createRecurringRule,
  updateRecurringRule,
  deleteRecurringRule
};
