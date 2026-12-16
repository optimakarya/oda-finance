/**
 * DIRECT EXTERNAL SERVICES (100% Tanpa n8n):
 * 1. Telegram Bot OTP Sender
 * 2. Gemini 2.5 Flash WhatsApp Order Chat Parser (extracts SKUs, Bonus/NG, Ongkir, Nominal, COD/TF)
 * 3. Direct WhatsApp Gateway Sender
 */

async function sendTelegramOtpMessage(code, username) {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || "").trim();
  if (!botToken || !chatId) {
    throw new Error("TELEGRAM_BOT_TOKEN atau TELEGRAM_CHAT_ID belum dikonfigurasi di .env server.");
  }

  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: `🔐 Kode OTP Login Website Finance ODA (${username}): ${code}\n\nBerlaku selama 5 menit.`
    })
  });
  const json = await res.json();
  if (!json.ok) {
    throw new Error(json.description || "Gagal mengirim kode OTP ke Telegram.");
  }
  return true;
}

/**
 * Fallback deterministic regex parser if Gemini API Key is not yet configured in .env
 */
function fallbackRegexParseWaChat(rawText) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let nama = "";
  let whatsapp = "";
  let alamat = "";
  let nominal = 0;
  let ongkir = 0;
  let payment_method = /\btransfer\b|\btf\b|\bbca\b|\bmandiri\b|\bbri\b/i.test(rawText)
    ? "BANK_TRANSFER"
    : "COD";
  let aggregator = "KiriminAja";
  if (/komship/i.test(rawText)) aggregator = "KomShip";
  else if (/mengantar/i.test(rawText)) aggregator = "Mengantar";

  const phoneMatch = rawText.match(/(?:\+62|62|0)8[0-9\-.\s]{7,13}/);
  if (phoneMatch) {
    whatsapp = phoneMatch[0].replace(/[^0-9]/g, "");
    if (whatsapp.startsWith("62")) whatsapp = "0" + whatsapp.slice(2);
  }

  for (const line of lines) {
    const mNama = line.match(/^(?:nama|penerima)\s*[:=-]\s*(.+)$/i);
    if (mNama && !nama) nama = mNama[1].trim();

    const mAlamat = line.match(/^(?:alamat|lokasi|tujuan)\s*[:=-]\s*(.+)$/i);
    if (mAlamat && !alamat) alamat = mAlamat[1].trim();

    const mOngkir = line.match(/ongkir\s*[:=-]?\s*(?:rp\.?\s*)?([\d.,]+)\s*(rb|ribu|k)?/i);
    if (mOngkir) {
      let v = parseInt(mOngkir[1].replace(/[^0-9]/g, ""), 10) || 0;
      if (mOngkir[2] && v < 1000) v *= 1000;
      ongkir = v;
    }

    const mTotal = line.match(/(?:total|nominal|cod|bayar|harga)\s*[:=-]?\s*(?:rp\.?\s*)?([\d.,]+)\s*(rb|ribu|k)?/i);
    if (mTotal) {
      let v = parseInt(mTotal[1].replace(/[^0-9]/g, ""), 10) || 0;
      if (mTotal[2] && v < 1000) v *= 1000;
      if (v > nominal) nominal = v;
    }
  }

  if (!nama && lines.length > 0) nama = lines[0].replace(/^nama\s*[:=-]?\s*/i, "");
  if (!alamat && lines.length > 2) alamat = lines.slice(1, 3).join(", ");

  return {
    source: "regex_fallback",
    nama,
    whatsapp,
    alamat,
    gross_amount: nominal,
    shipping_cost: ongkir,
    payment_method,
    aggregator,
    items: [{ sku_code: "PEDAS_500G", qty: 1, bonus_type: "REGULAR" }]
  };
}

const { getWebhookUrls } = require("./n8nWebhook");

function extractOrderDataFromWebhookResponse(rawBody) {
  if (!rawBody || typeof rawBody !== "string") return null;
  const trimmed = rawBody.trim();
  const hasOrderFields = (obj) =>
    obj && typeof obj === "object" && (obj.nama || obj.name || obj.whatsapp || obj.alamat || obj.nominal !== undefined || obj.gross_amount !== undefined);

  try {
    const direct = JSON.parse(trimmed);
    if (Array.isArray(direct)) {
      for (let i = direct.length - 1; i >= 0; i--) {
        const cand = direct[i]?.data || direct[i];
        if (hasOrderFields(cand)) return cand;
      }
    } else if (direct) {
      const cand = direct.data || direct.output || direct.result || direct;
      if (hasOrderFields(cand)) return cand;
    }
  } catch (_) {}

  // Support n8n NDJSON streaming responses
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (hasOrderFields(obj?.content)) return obj.content;
      if (typeof obj?.content === "string") {
        const s = obj.content.replace(/```json/gi, "").replace(/```/g, "").trim();
        if (s.startsWith("{") && s.endsWith("}")) {
          const inner = JSON.parse(s);
          if (hasOrderFields(inner)) return inner;
        }
      }
      if (hasOrderFields(obj)) return obj;
    } catch (_) {}
  }
  return null;
}

function normalizeExtractedWaOrder(raw, source, webhookResponseText = "") {
  const pil = Array.isArray(raw.pilihan_tambahan) ? raw.pilihan_tambahan : [];
  const is250g = pil.some((p) => String(p).toLowerCase().includes("250"));
  const suffix = is250g ? "250G" : "500G";

  let items = Array.isArray(raw.items) && raw.items.length > 0 ? raw.items : [];
  if (items.length === 0) {
    const vPedas = parseInt(raw.varian_pedas_sedang, 10) || 0;
    const vTidak = parseInt(raw.varian_tidak_pedas, 10) || 0;
    const vEkstra = parseInt(raw.varian_ekstra_pedas, 10) || 0;
    if (vPedas > 0) items.push({ sku_code: `PEDAS_${suffix}`, qty: vPedas, bonus_type: "REGULAR" });
    if (vTidak > 0) items.push({ sku_code: `ORI_${suffix}`, qty: vTidak, bonus_type: "REGULAR" });
    if (vEkstra > 0) items.push({ sku_code: `EKS_${suffix}`, qty: vEkstra, bonus_type: "REGULAR" });

    pil.forEach((p) => {
      const s = String(p).toLowerCase();
      if (s.includes("bonus")) items.push({ sku_code: "PEDAS_100G", qty: 1, bonus_type: "BONUS" });
      else if (/\bng\b/.test(s)) items.push({ sku_code: "PEDAS_100G", qty: 1, bonus_type: "NG" });
    });
  }

  const gross = raw.gross_amount ?? raw.nominal ?? raw.total ?? 0;
  const trx = String(raw.payment_method || raw.transaksi || "COD").toUpperCase();
  const paymentMethod = trx.includes("TRANSFER") || trx.includes("BANK") ? "BANK_TRANSFER" : "COD";
  const aggRaw = String(raw.aggregator || "Mengantar").trim();
  const aggLower = aggRaw.toLowerCase();
  let aggregator = "Mengantar";
  if (aggLower.includes("kirim")) aggregator = "KiriminAja";
  else if (aggLower.includes("komship")) aggregator = "KomShip";
  else if (aggLower.includes("request")) aggregator = "Request";
  else if (aggLower.includes("direct")) aggregator = "Direct";
  else if (aggLower.includes("mengantar")) aggregator = "Mengantar";

  return {
    source,
    nama: String(raw.nama || raw.name || "").trim(),
    whatsapp: String(raw.whatsapp || raw.no_wa || "").trim(),
    alamat: String(raw.alamat || raw.address || "").trim(),
    kilo: Number(raw.kilo || 0),
    gross_amount: Number(String(gross).replace(/[^0-9]/g, "")) || 0,
    shipping_cost: Number(String(raw.shipping_cost ?? raw.ongkir ?? 0).replace(/[^0-9]/g, "")) || 0,
    payment_method: paymentMethod,
    aggregator,
    courier: String(raw.courier || raw.kurir || "").trim(),
    pilihan_tambahan: pil,
    items: items.length > 0 ? items : [{ sku_code: "PEDAS_500G", qty: 1, bonus_type: "REGULAR" }],
    webhookResponse: webhookResponseText
  };
}

async function parseWhatsAppChatWithGemini(rawText, availableSkus = []) {
  const urls = getWebhookUrls();
  let webhookResponseText = "";
  let webhookParsed = null;

  // 1. Kirim ke Webhook n8n terlebih dahulu & baca responsnya
  if (urls.enabled && urls.formUrl) {
    try {
      const wRes = await fetch(urls.formUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          webhookType: "AI_EXTRACT_WA",
          source: "smart_ai_auto_fill",
          timestamp: new Date().toISOString(),
          raw_chat: rawText,
          chat: rawText,
          pesan: rawText,
          text: rawText
        })
      });
      const rawBody = await wRes.text();
      webhookParsed = extractOrderDataFromWebhookResponse(rawBody);
      webhookResponseText = webhookParsed ? JSON.stringify(webhookParsed, null, 2) : (rawBody || `HTTP ${wRes.status}`);
    } catch (err) {
      webhookResponseText = `Gagal menghubungi Webhook n8n: ${err.message}`;
    }
  }

  if (webhookParsed) {
    return normalizeExtractedWaOrder(webhookParsed, "n8n_webhook", webhookResponseText);
  }

  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();

  if (!apiKey) {
    return { ...fallbackRegexParseWaChat(rawText), webhookResponse: webhookResponseText };
  }

  const prompt = `Kamu adalah AI Data Extraction Specialist — Sambal Pecel Bunda.
Ekstrak pesan pesanan WhatsApp berikut menjadi JSON VALID MURNI tanpa markdown backtick.
Aturan paket: 1 bungkus = 500 gram (0,5 kg). Paket A = 1 bungkus (0,5 kg), Paket B = 2 bungkus (1 kg), Paket C = 4 bungkus (2 kg).
Format WAJIB:
{
  "nama": "",
  "whatsapp": "",
  "alamat": "",
  "kilo": 0,
  "nominal": 0,
  "varian_pedas_sedang": 0,
  "varian_tidak_pedas": 0,
  "varian_ekstra_pedas": 0,
  "pilihan_tambahan": [],
  "transaksi": "COD",
  "aggregator": "Mengantar"
}
Chat WhatsApp:
"""
${rawText}
"""`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.1 }
    })
  });
  const json = await res.json();
  if (json.error) {
    throw new Error(`Gemini API Error: ${json.error.message}`);
  }

  let textResp = json.candidates?.[0]?.content?.parts?.[0]?.text || "";
  textResp = textResp.replace(/```json/gi, "").replace(/```/g, "").trim();
  const parsed = JSON.parse(textResp);
  return normalizeExtractedWaOrder(parsed, "gemini_ai", webhookResponseText);
}

function resolveDirectMediaUrl(url) {
  const s = String(url || "").trim();
  const m = s.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i) || s.match(/[?&]id=([a-zA-Z0-9_-]+)/i);
  if (m) return `https://lh3.googleusercontent.com/d/${m[1]}`;
  return s;
}

async function sendDirectWhatsAppMessage({ whatsapp, message, imageUrl }) {
  const rawUrl = (process.env.WA_GATEWAY_URL || "").trim();
  const apiKey = (process.env.WA_GATEWAY_TOKEN || "").trim();
  const session = (process.env.WAHA_SESSION || "default").trim() || "default";

  let cleanWa = String(whatsapp || "").replace(/[^0-9]/g, "");
  if (cleanWa.startsWith("0")) cleanWa = "62" + cleanWa.slice(1);
  else if (cleanWa.startsWith("8")) cleanWa = "62" + cleanWa;

  if (!rawUrl) {
    // Return deep-link fallback so user can still send via wa.me if WAHA URL is not set yet
    return {
      mode: "wa_deeplink",
      phone: cleanWa,
      waLink: `https://wa.me/${cleanWa}?text=${encodeURIComponent(
        imageUrl ? `${message}\n\nLampiran: ${imageUrl}` : message
      )}`,
      message: "URL Server WAHA belum diisi di Master & Pengaturan; tautan langsung wa.me siap dibuka."
    };
  }

  // Normalize WAHA base URL (supports https://waha.host or https://waha.host/api/sendText)
  const baseUrl = rawUrl.replace(/\/api\/(sendText|sendImage|sendFile)\/?$/i, "").replace(/\/+$/, "");
  const chatId = `${cleanWa}@c.us`;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json"
  };
  if (apiKey) {
    headers["X-Api-Key"] = apiKey;
  }

  if (imageUrl) {
    const directUrl = resolveDirectMediaUrl(imageUrl);
    const mime = /\.png(\?|$)/i.test(directUrl) ? "image/png" : "image/jpeg";
    const imgRes = await fetch(`${baseUrl}/api/sendImage`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        chatId,
        file: {
          mimetype: mime,
          url: directUrl,
          filename: mime === "image/png" ? "image.png" : "image.jpg"
        },
        caption: message,
        session
      })
    });
    const imgText = await imgRes.text();
    if (imgRes.ok) {
      return { mode: "waha_image", phone: cleanWa, session, gatewayResponse: imgText };
    }
    // Fallback for WAHA Core (which may restrict sendImage to WAHA Plus): send text + image link
    if (imgRes.status === 422 || imgRes.status === 402 || /plus|tier|not supported/i.test(imgText)) {
      const fbRes = await fetch(`${baseUrl}/api/sendText`, {
        method: "POST",
        headers,
        body: JSON.stringify({ chatId, text: `${message}\n\n${imageUrl}`, session })
      });
      const fbText = await fbRes.text();
      if (!fbRes.ok) throw new Error(`WAHA sendText merespons ${fbRes.status}: ${fbText}`);
      return { mode: "waha_text_fallback", phone: cleanWa, session, gatewayResponse: fbText };
    }
    throw new Error(`WAHA sendImage merespons ${imgRes.status}: ${imgText}`);
  }

  const res = await fetch(`${baseUrl}/api/sendText`, {
    method: "POST",
    headers,
    body: JSON.stringify({ chatId, text: message, session })
  });
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`WAHA sendText merespons ${res.status}: ${bodyText}`);
  }
  return {
    mode: "waha_api",
    phone: cleanWa,
    session,
    gatewayResponse: bodyText
  };
}

module.exports = {
  sendTelegramOtpMessage,
  parseWhatsAppChatWithGemini,
  sendDirectWhatsAppMessage
};
