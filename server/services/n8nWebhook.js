/**
 * Outgoing n8n Webhook Dispatcher — 100% Parameter & Flow Parity with Meta Dashboard.html
 * Keeps existing n8n automations (CLOSING_WA, PENJUALAN_MARKETPLACE, KIRIM_WA_MANUAL,
 * PAKET_RETURN, BIAYA_IKLAN, AI_EXTRACT_WA, RELOAD_DATA_API_META) working identically
 * alongside Direct PostgreSQL + Google Sheets Service Account backup.
 */

const webhookState = {
  lastSentAt: null,
  lastType: null,
  lastError: null,
  totalSent: 0
};

function getWebhookUrls() {
  return {
    formUrl: (process.env.N8N_WEBHOOK_FORM_URL || "").trim(),
    metaUrl: (process.env.N8N_WEBHOOK_META_URL || "").trim(),
    enabled: String(process.env.N8N_WEBHOOK_ENABLED || "true").toLowerCase() !== "false"
  };
}

function getWebhookStatus() {
  const urls = getWebhookUrls();
  return {
    enabled: urls.enabled && Boolean(urls.formUrl || urls.metaUrl),
    formUrl: urls.formUrl,
    metaUrl: urls.metaUrl,
    ...webhookState
  };
}

function fmtDateYmd(v) {
  if (!v) return new Date().toISOString().split("T")[0];
  if (v instanceof Date) return v.toISOString().split("T")[0];
  return String(v).slice(0, 10);
}

function resolveDirectDriveUrl(url) {
  const s = String(url || "").trim();
  const m = s.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return `https://lh3.googleusercontent.com/d/${m[1]}`;
  return s;
}

/**
 * Builds the exact flat JSON payload expected by Meta Dashboard.html n8n workflows
 */
function buildMetaDashboardPayload(table, saved, actor, extra = {}) {
  const kodeAdmin = actor?.admin_code || saved.admin_code || actor?.username || "";

  if (table === "orders" && saved.parent_channel === "WHATSAPP") {
    let items = [];
    try {
      items = Array.isArray(saved.items_json)
        ? saved.items_json
        : JSON.parse(saved.items_json || "[]");
    } catch (_) {
      items = [];
    }

    let vPedas = 0;
    let vOri = 0;
    let vEks = 0;
    const pilihanSet = new Set();

    for (const it of items) {
      const qty = Number(it.qty || 0);
      const code = String(it.sku_code || "").toUpperCase();
      const label = String(it.item_label || "").toLowerCase();
      const bonus = String(it.bonus_type || "REGULAR").toUpperCase();

      if (code.startsWith("ORI_") || /tidak pedas|ori/.test(label)) vOri += qty;
      else if (code.startsWith("EKS_") || /ekstra|extra/.test(label)) vEks += qty;
      else vPedas += qty;

      if (bonus === "NG") pilihanSet.add("NG");
      if (bonus === "BONUS") pilihanSet.add("BONUS");
      if (code.endsWith("_250G") || label.includes("250g")) pilihanSet.add("Kemasan 250 Gram");
    }

    const tgl = fmtDateYmd(saved.order_date);
    return {
      webhookType: "CLOSING_WA",
      payload: {
        kode_admin: kodeAdmin,
        tanggal_mulai: tgl,
        tanggal_selesai: tgl,
        nama: saved.customer_name || "",
        whatsapp: saved.customer_wa || "",
        alamat: saved.customer_address || "",
        kilo: Number(saved.total_weight_kg || 0),
        nominal: Number(saved.gross_amount || 0),
        varian_pedas_sedang: String(vPedas),
        varian_tidak_pedas: String(vOri),
        varian_ekstra_pedas: String(vEks),
        pilihan_tambahan: Array.from(pilihanSet),
        transaksi: String(saved.payment_method || "").toUpperCase() === "BANK_TRANSFER" ? "BANK TRANSFER" : "COD",
        aggregator: saved.aggregator || "Mengantar",
        // Non-conflicting tracking metadata
        id: saved.id,
        external_order_id: saved.external_order_id
      }
    };
  }

  if (table === "orders") {
    const tgl = fmtDateYmd(saved.order_date);
    const marketplace = saved.channel_code === "SHOPEE"
      ? "Shopee"
      : saved.channel_code === "TIKTOK"
        ? "Tiktok Shop"
        : (saved.aggregator || "Marketplace Lainnya");
    const transaksi = String(saved.payment_method || "").toUpperCase() === "COD" ? "COD" : "Online Payment";
    const kotor = Number(saved.gross_amount || 0);
    const potongan = Number(saved.platform_or_cod_fee || 0);
    const danaCair = Number(saved.estimated_net_payout ?? (kotor - potongan));
    const pct = kotor > 0 ? Number(((potongan / kotor) * 100).toFixed(1)) : 0;
    const packKg = Number(saved.total_weight_kg || 0);

    return {
      webhookType: "PENJUALAN_MARKETPLACE",
      payload: {
        kode_admin: kodeAdmin,
        tanggal_mulai: tgl,
        tanggal_selesai: tgl,
        marketplace,
        transaksi,
        metode_pembayaran: transaksi,
        id_pemesanan: saved.external_order_id || "",
        kemasan_varian: extra.kemasan_varian || "auto",
        pemasukan_kotor: kotor,
        pack: packKg,
        kuantitas_kg: packKg,
        potongan_Marketplace: potongan,
        potongan_aplikasi: potongan,
        estimasi_dana_cair: danaCair,
        estimasi_dana_cair_format: "Rp" + Math.round(danaCair).toLocaleString("id-ID"),
        persen_potongan_aplikasi: pct,
        id: saved.id
      }
    };
  }

  if (table === "returns_rts") {
    const tgl = fmtDateYmd(saved.return_date);
    return {
      webhookType: "PAKET_RETURN",
      payload: {
        kode_admin: kodeAdmin,
        tanggal_mulai: tgl,
        tanggal_selesai: tgl,
        penyedia_pengiriman: saved.aggregator || "Lainnya",
        kurir: saved.courier || "",
        nama_pelanggan: saved.customer_name || "",
        whatsapp: saved.customer_wa || "",
        berat: Number(saved.weight_kg || 0),
        lost_omzet: Number(saved.lost_gross_omzet || 0),
        keterangan: saved.notes || "",
        id_pemesanan: saved.external_order_id || "",
        channel_code: saved.channel_code || "",
        id: saved.id,
        order_id: saved.order_id || null
      }
    };
  }

  if (table === "ad_spends") {
    const platMap = {
      META: "Meta",
      GOOGLE: "Google",
      SHOPEE_ADS: "Shopee",
      TIKTOK_ADS: "Tiktok Shop"
    };
    return {
      webhookType: "BIAYA_IKLAN",
      payload: {
        kode_admin: kodeAdmin,
        tanggal_mulai: fmtDateYmd(saved.spend_date),
        tanggal_selesai: fmtDateYmd(saved.end_date || saved.spend_date),
        penempatan_iklan: platMap[String(saved.platform || "").toUpperCase()] || "Lainnya",
        biaya_iklan: Number(saved.total_spend || saved.raw_spend || 0),
        id: saved.id
      }
    };
  }

  return null;
}

/**
 * Builds the exact KIRIM_WA_MANUAL payload from Meta Dashboard.html
 */
function buildWaManualPayload({ whatsapp, message, imageUrl }) {
  const cleanWa = String(whatsapp || "").replace(/[^0-9]/g, "");
  let intlWa = cleanWa;
  if (cleanWa.startsWith("0")) intlWa = "62" + cleanWa.slice(1);
  else if (!cleanWa.startsWith("62") && cleanWa.startsWith("8")) intlWa = "62" + cleanWa;

  const rawMsg = String(message || "").trim();
  const payload = {
    source: "kirim_wa_manual",
    nomor_whatsapp: cleanWa,
    whatsapp: cleanWa,
    whatsapp_intl: intlWa,
    no_wa: cleanWa,
    nomor: cleanWa,
    phone: intlWa,
    pesan: rawMsg,
    text_pesan: rawMsg,
    message: rawMsg,
    text: rawMsg
  };

  const driveLink = String(imageUrl || "").trim();
  if (driveLink) {
    const directUrl = resolveDirectDriveUrl(driveLink);
    payload.link_image = driveLink;
    payload.image_url = driveLink;
    payload.url_gambar = driveLink;
    payload.image_link = driveLink;
    payload.image = driveLink;
    payload.direct_image_url = directUrl;
    payload.media_url = directUrl;
  }

  return { cleanWa, intlWa, payload };
}

/**
 * Fires JSON payload asynchronously to n8n without blocking API response
 */
function dispatchN8nWebhook(kind, webhookType, payload) {
  const urls = getWebhookUrls();
  if (!urls.enabled) return;
  const targetUrl = kind === "meta" ? urls.metaUrl : urls.formUrl;
  if (!targetUrl) return;

  const body = {
    ...payload,
    webhookType,
    timestamp: new Date().toISOString()
  };

  fetch(targetUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  })
    .then((res) => {
      webhookState.lastSentAt = new Date().toISOString();
      webhookState.lastType = webhookType;
      webhookState.totalSent += 1;
      webhookState.lastError = res.ok ? null : `HTTP ${res.status}`;
    })
    .catch((err) => {
      webhookState.lastError = err.message;
      console.warn(`[n8nWebhook] Failed (${webhookType}):`, err.message);
    });
}

/**
 * Fires JSON payload and awaits response (used by KIRIM_WA_MANUAL to mirror Meta Dashboard.html)
 */
async function dispatchN8nWebhookSync(kind, webhookType, payload) {
  const urls = getWebhookUrls();
  if (!urls.enabled) return { sent: false };
  const targetUrl = kind === "meta" ? urls.metaUrl : urls.formUrl;
  if (!targetUrl) return { sent: false };

  const body = {
    ...payload,
    webhookType,
    timestamp: new Date().toISOString()
  };

  try {
    const res = await fetch(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const rawResp = await res.text();
    let summary = "";
    try {
      const parsed = JSON.parse(rawResp);
      summary = parsed.message || parsed.status || JSON.stringify(parsed);
    } catch (_) {
      summary = rawResp || `Status: ${res.status} ${res.statusText}`;
    }
    webhookState.lastSentAt = new Date().toISOString();
    webhookState.lastType = webhookType;
    webhookState.totalSent += 1;
    webhookState.lastError = res.ok ? null : `HTTP ${res.status}`;
    return { sent: true, ok: res.ok, status: res.status, summary };
  } catch (err) {
    webhookState.lastError = err.message;
    console.warn(`[n8nWebhookSync] Failed (${webhookType}):`, err.message);
    return { sent: true, ok: false, status: 0, summary: err.message };
  }
}

module.exports = {
  dispatchN8nWebhook,
  dispatchN8nWebhookSync,
  buildMetaDashboardPayload,
  buildWaManualPayload,
  getWebhookStatus,
  getWebhookUrls
};
