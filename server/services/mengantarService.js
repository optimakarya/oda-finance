/**
 * Mengantar Public API Client
 * Endpoint: GET https://api-public.mengantar.com/api/public/{API_KEY}/order
 * Uses cursor pagination (nextCursor), WIB plain dateRange, single-order tracking lookup,
 * and automatic webhook hydration (GET ?order_id=... / ?tracking_id=...).
 */

const BASE_URL = "https://api-public.mengantar.com/api/public";

function getMengantarApiKey() {
  return (process.env.MENGANTAR_API_KEY || "").trim();
}

function assertApiKey() {
  const key = getMengantarApiKey();
  if (!key) {
    throw Object.assign(
      new Error("MENGANTAR_API_KEY belum diisi. Simpan API Key Mengantar di Pengaturan / Koneksi terlebih dahulu."),
      { status: 400 }
    );
  }
  return key;
}

async function fetchMengantarJson(url) {
  const res = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    json = null;
  }
  if (!res.ok || (json && json.success === false)) {
    const msg =
      res.status === 403
        ? "Mengantar API menolak akses (403 Not allowed). Pastikan API Key aktif, memiliki hak akses 'Check order status', dan IP server diizinkan."
        : json?.message || `Mengantar API error HTTP ${res.status}`;
    throw Object.assign(new Error(msg), { status: res.status === 403 ? 403 : 502 });
  }
  return json || { success: true, data: [], nextCursor: "" };
}

/**
 * Fetch orders list from Mengantar Public API using cursor pagination.
 */
async function fetchMengantarOrders({ since, until, courier, cod, status, maxPages = 15 } = {}) {
  const apiKey = assertApiKey();
  const orders = [];
  let cursor = "";
  let pagesFetched = 0;
  let truncated = false;

  for (let i = 0; i < maxPages; i++) {
    const params = new URLSearchParams();
    params.set("size", "100");
    if (cursor) params.set("cursor", cursor);
    if (courier && courier !== "ALL") params.set("courier", courier);
    if (cod && cod !== "ALL") params.set("cod", cod);
    if (status && status !== "ALL") params.set("status", status);
    if (since && until) {
      params.set("dateRange", JSON.stringify({ startDate: since, endDate: until }));
    }

    const url = `${BASE_URL}/${encodeURIComponent(apiKey)}/order?${params.toString()}`;
    const json = await fetchMengantarJson(url);
    const batch = Array.isArray(json.data) ? json.data : [];
    orders.push(...batch);
    pagesFetched += 1;

    cursor = json.nextCursor ? String(json.nextCursor) : "";
    if (!cursor || batch.length === 0) break;
    if (i === maxPages - 1 && cursor) truncated = true;
  }

  return { orders, pagesFetched, truncated };
}

/**
 * Fetch single order with full tracking `history[]` and `proofHistory[]` (when queried by order_id).
 */
async function fetchMengantarOrderDetail({ orderId, trackingId } = {}) {
  const apiKey = assertApiKey();
  const params = new URLSearchParams();
  if (orderId) params.set("order_id", String(orderId).trim());
  else if (trackingId) params.set("tracking_id", String(trackingId).trim());
  else throw Object.assign(new Error("Nomor Order Mengantar (ORDER_ID) atau Nomor Resi wajib diisi."), { status: 400 });

  const url = `${BASE_URL}/${encodeURIComponent(apiKey)}/order?${params.toString()}`;
  const json = await fetchMengantarJson(url);
  const rows = Array.isArray(json.data) ? json.data : [];
  return rows[0] || null;
}

/**
 * Hydrate concise webhook payload ({ cnote_no, order_id, courier, status_category })
 * by fetching full order data from Mengantar Public API (?order_id=... or ?tracking_id=...).
 * Never throws: returns { item, hydrated, warning }.
 */
async function hydrateWebhookItemFromMengantar(rawItem) {
  if (!rawItem || typeof rawItem !== "object") {
    return { item: rawItem, hydrated: false, warning: null };
  }
  const hasDetail = Boolean(
    rawItem.RECEIVER_PHONE || rawItem.receiver_phone || rawItem.whatsapp || rawItem.customer_wa || rawItem.phone
  ) && (rawItem.price !== undefined || rawItem.COD_AMOUNT !== undefined || rawItem.GOODS_AMOUNT !== undefined);
  if (hasDetail) {
    return { item: rawItem, hydrated: false, warning: null };
  }

  const orderId = rawItem.ORDER_ID || rawItem.order_id || rawItem.mengantar_order_id || null;
  const trackingId = rawItem.cnote_no || rawItem.tracking_id || rawItem.resi_number || null;
  if (!orderId && !trackingId) {
    return { item: rawItem, hydrated: false, warning: null };
  }
  if (!getMengantarApiKey()) {
    return {
      item: rawItem,
      hydrated: false,
      warning: "MENGANTAR_API_KEY belum diisi (Auto-GET detail order Mengantar dilewati)."
    };
  }

  try {
    const detail = await fetchMengantarOrderDetail({ orderId, trackingId });
    if (!detail) {
      return {
        item: rawItem,
        hydrated: false,
        warning: `Order ${orderId || trackingId} tidak ditemukan saat GET API Mengantar.`
      };
    }
    // Gabungkan data lengkap `data[0]` dari Mengantar API dengan event webhook terbaru
    const merged = {
      ...detail,
      ...(rawItem.status_category && !detail.status ? { status: rawItem.status_category } : {}),
      ...(rawItem.status_category ? { status_category: rawItem.status_category } : {}),
      ...(rawItem.courier && !detail.courier ? { courier: rawItem.courier } : {}),
      ...(rawItem.cnote_no && !detail.cnote_no ? { cnote_no: rawItem.cnote_no } : {}),
      _webhook_event: {
        order_id: orderId,
        cnote_no: trackingId,
        courier: rawItem.courier || null,
        status_category: rawItem.status_category || rawItem.status || null
      }
    };
    return { item: merged, hydrated: true, warning: null };
  } catch (err) {
    return {
      item: rawItem,
      hydrated: false,
      warning: `Gagal GET API Mengantar (${err.message})`
    };
  }
}

module.exports = {
  getMengantarApiKey,
  fetchMengantarOrders,
  fetchMengantarOrderDetail,
  hydrateWebhookItemFromMengantar
};
