const jwt = require("jsonwebtoken");
const { query } = require("../db/pool");

const ALL_PERMISSIONS = [
  { key: "pnl", label: "💰 Profit per Channel & Export P&L", desc: "Akses dashboard Profit per Channel, Target Bulanan, dan Export Excel/PDF P&L." },
  { key: "orders", label: "🛒 Operasional Order & Produksi", desc: "Input & riwayat Closing WA, Marketplace, Kirim WA Manual, RTS, & Rekap Produksi." },
  { key: "orders_financial", label: "💵 Lihat/Edit HPP & Dana Cair Order", desc: "Melihat & mengedit kolom sensitif HPP, Biaya Packing, Komisi CS, & Dana Cair Aktual." },
  { key: "finance", label: "🏦 Finance Workspace & OPEX", desc: "Rekonsiliasi Settlement, Verifikasi Transfer WA, Buku Kas OPEX, & Manajemen RTS." },
  { key: "ads", label: "📢 Biaya Iklan (Multi-Platform)", desc: "Input, edit spreadsheet, dan sinkronisasi biaya iklan Meta, Google, Shopee, & TikTok." },
  { key: "meta", label: "📊 Live Meta Ads & Kontrol Kampanye", desc: "Pantau Live Meta Ads, grafik performa, dan ON/OFF kampanye/adset Meta." },
  { key: "settings", label: "⚙️ Master SKU, Fee, Template WA & Target", desc: "Kelola Master SKU & HPP, Tarif Fee, Template WA/Gambar, dan Target Bulanan." },
  { key: "backup", label: "📗 Live Backup Google Sheets", desc: "Menjalankan tombol Full Re-Sync & sinkronisasi backup ke Google Sheets." },
  { key: "audit", label: "📜 Audit Log Perubahan Data", desc: "Melihat riwayat lengkap perubahan data (siapa, kapan, sebelum & sesudah)." },
  { key: "users", label: "👥 Manajemen User, RBAC & Koneksi Server", desc: "Kelola akun user, hak akses spesifik per user, database PostgreSQL, & kredensial API." }
];

const VALID_PERM_SET = new Set(ALL_PERMISSIONS.map((p) => p.key));

const ROLE_PERMISSIONS = {
  owner: ["pnl", "orders", "orders_financial", "finance", "ads", "meta", "settings", "users", "audit", "backup"],
  finance: ["pnl", "orders", "orders_financial", "finance", "ads", "settings", "audit", "backup"],
  advertiser: ["meta", "ads", "orders"],
  cs: ["orders"]
};

function sanitizePermissionsList(list) {
  if (!Array.isArray(list)) return null;
  return Array.from(new Set(list.map((p) => String(p || "").trim()).filter((p) => VALID_PERM_SET.has(p))));
}

function resolveUserPermissions(user) {
  if (!user) return [];
  let custom = user.custom_permissions;
  if (typeof custom === "string") {
    try { custom = JSON.parse(custom); } catch (_) { custom = null; }
  }
  if (Array.isArray(custom)) {
    return sanitizePermissionsList(custom) || [];
  }
  return [...(ROLE_PERMISSIONS[user.role] || [])];
}

function getJwtSecret() {
  return process.env.JWT_SECRET || "oda_dev_secret_change_me_please_2026";
}

function signSession(user) {
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      role: user.role,
      display_name: user.display_name,
      admin_code: user.admin_code,
      permissions: resolveUserPermissions(user)
    },
    getJwtSecret(),
    { expiresIn: "12h" }
  );
}

async function requireAuth(req, res, next) {
  const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const token = req.cookies?.oda_session || bearer;
  if (!token) return res.status(401).json({ error: "Sesi tidak ditemukan. Silakan login." });
  try {
    const decoded = jwt.verify(token, getJwtSecret());
    // Refresh active status & granular permissions from DB so RBAC changes apply immediately
    try {
      const dbRes = await query(
        "SELECT id, username, display_name, role, admin_code, is_active, custom_permissions FROM users_access WHERE id = $1",
        [decoded.id]
      );
      const dbUser = dbRes.rows[0];
      if (!dbUser || !dbUser.is_active) {
        return res.status(401).json({ error: "Akun tidak aktif atau tidak ditemukan. Silakan login ulang." });
      }
      req.user = {
        id: dbUser.id,
        username: dbUser.username,
        display_name: dbUser.display_name,
        role: dbUser.role,
        admin_code: dbUser.admin_code,
        permissions: resolveUserPermissions(dbUser),
        hasCustomPermissions: Array.isArray(dbUser.custom_permissions) || (typeof dbUser.custom_permissions === "string" && dbUser.custom_permissions.startsWith("["))
      };
    } catch (_) {
      req.user = {
        ...decoded,
        permissions: Array.isArray(decoded.permissions) ? decoded.permissions : (ROLE_PERMISSIONS[decoded.role] || [])
      };
    }
    next();
  } catch (_) {
    return res.status(401).json({ error: "Sesi kedaluwarsa. Silakan login ulang." });
  }
}

function hasPermission(userOrRole, perm) {
  if (!userOrRole) return false;
  if (typeof userOrRole === "object") {
    if (Array.isArray(userOrRole.permissions)) {
      return userOrRole.permissions.includes(perm);
    }
    return (ROLE_PERMISSIONS[userOrRole.role] || []).includes(perm);
  }
  return (ROLE_PERMISSIONS[userOrRole] || []).includes(perm);
}

function requirePermission(...perms) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: "Belum login." });
    if (perms.some((p) => hasPermission(req.user, p))) return next();
    return res.status(403).json({ error: `Akses ditolak untuk akun "${req.user.username}" (${req.user.role}).` });
  };
}

module.exports = {
  ALL_PERMISSIONS,
  ROLE_PERMISSIONS,
  sanitizePermissionsList,
  resolveUserPermissions,
  signSession,
  requireAuth,
  requirePermission,
  hasPermission
};
