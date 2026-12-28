/**
 * Mengantar Public API Client
 * Endpoint: GET https://api-public.mengantar.com/api/public/{API_KEY}/order
 * Uses cursor pagination (nextCursor), WIB plain dateRange, and single-order tracking lookup.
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
    headers: { Accept: "application/json" }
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

module.exports = {
  getMengantarApiKey,
  fetchMengantarOrders,
  fetchMengantarOrderDetail
};
