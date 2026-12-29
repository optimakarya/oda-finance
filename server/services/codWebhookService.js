const crypto = require("crypto");
const { query, recordAudit, todayWib } = require("../db/pool");
const { createRecord } = require("./crud");
const { enqueueMirror } = require("./sheetsMirror");
const { getSettingsMap, getActiveSkus } = require("./profitService");
const orderSvc = require("./orderService");
const mengantar = require("./mengantarService");

const DEFAULT_COD_CONFIG = {
  delivered_settlement_mode: "WAITING_SETTLEMENT", // WAITING_SETTLEMENT | AUTO_SETTLE
  update_shipping_and_fee: true,
  auto_create_rts_loss: true,
  auto_fetch_mengantar_detail: true,
  webhook_auth_mode: "FLEXIBLE", // FLEXIBLE | STRICT
  match_window_days: 45,
  aging_warn_min_days: 8,
  aging_macet_gt_days: 14,
  stale_tracking_gt_days: 5,
  max_log_rows: 1000,
  retention_days: 14,
  skip_duplicate_noop_logs: true
};

let lastCleanupAt = 0;

async function getCodWebhookConfig() {
  const settings = await getSettingsMap();
  return { ...DEFAULT_COD_CONFIG, ...(settings.cod_webhook_config || {}) };
}

function toWibYmd(isoStr) {
  if (!isoStr) return todayWib();
  try {
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return todayWib();
    const wib = new Date(d.getTime() + 7 * 3600 * 1000);
    return wib.toISOString().split("T")[0];
  } catch (_) {
    return todayWib();
  }
}

function mapMengantarStatus(raw) {
  const s = String(raw || "").trim();
  const up = s.toUpperCase().replace(/_/g, " ");
  if (!up) return "ON_GOING";
  if (/\b(RTS|RETURN|RETURNED|RETUR|RETURN TO SHIPPER|GAGAL KIRIM|DIKEMBALIKAN)\b/.test(up)) return "RTS";
  if (/\bDELIVERED\b/.test(up) && !/UNDELIVERED|DELIVERED PENDING|PENDING/.test(up)) return "DELIVERED";
  return "ON_GOING";
}

function slimPayload(item) {
  if (!item || typeof item !== "object") return {};
  const copy = { ...item };
  if (Array.isArray(copy.history) && copy.history.length > 3) {
    copy.history = copy.history.slice(-3);
  }
  if (Array.isArray(copy.proofHistory) && copy.proofHistory.length > 3) {
    copy.proofHistory = copy.proofHistory.slice(-3);
  }
  delete copy.customProductOrderIds;
  delete copy.printedDates;
  delete copy.receiverGl;
  delete copy.receiverScore;
  return copy;
}

function extractPayloads(body) {
  let items = [];
  if (!body) return [];
  if (Array.isArray(body)) items = body;
  else if (Array.isArray(body.data)) items = body.data;
  else if (body.json && typeof body.json === "object") items = [body.json];
  else if (typeof body === "object") items = [body];

  return items
    .map((x) => (x && x.json && typeof x.json === "object" ? x.json : x))
    .filter((x) => x && typeof x === "object");
}

function normalizeIncomingItem(item) {
  const extId = item.ORDER_ID || item.order_id || item.mengantar_order_id || null;
  const resi = item.cnote_no || item.tracking_id || item.resi_number || item.resi || item.awb || null;
  const rawPhone = item.RECEIVER_PHONE || item.receiver_phone || item.whatsapp || item.customer_wa || item.phone || null;
  const normWa = orderSvc.normalizeWa(rawPhone);
  const webhookEventStatus = item._webhook_event?.status_category ? String(item._webhook_event.status_category).trim() : "";
  const rawStatusPrimary = String(item.status || item.delivery_status || "").trim();
  const rawStatusSecondary = String(item.status_category || item.statusCategory || "").trim();
  let mappedStatus = mapMengantarStatus(rawStatusPrimary);
  if (mappedStatus === "ON_GOING" && webhookEventStatus) {
    const evMapped = mapMengantarStatus(webhookEventStatus);
    if (evMapped !== "ON_GOING") mappedStatus = evMapped;
  }
  if (mappedStatus === "ON_GOING" && rawStatusSecondary) {
    const catMapped = mapMengantarStatus(rawStatusSecondary);
    if (catMapped !== "ON_GOING") mappedStatus = catMapped;
  }
  const rawStatus =
    mappedStatus !== "ON_GOING" && webhookEventStatus && mapMengantarStatus(webhookEventStatus) === mappedStatus && mapMengantarStatus(rawStatusPrimary) === "ON_GOING"
      ? webhookEventStatus
      : rawStatusPrimary || rawStatusSecondary || webhookEventStatus;

  const addrParts = [
    item.RECEIVER_ADDR1,
    item.RECEIVER_ADDR2,
    item.RECEIVER_SUBDISTRICT,
    item.RECEIVER_DISTRICT,
    item.RECEIVER_CITY,
    item.RECEIVER_REGION
  ].map((p) => String(p || "").trim()).filter(Boolean);
  if (item.destinationMark) addrParts.push(`Patokan: ${String(item.destinationMark).trim()}`);
  const fullAddress = addrParts.join(", ") || item.customer_address || item.alamat || null;

  const basePrice =
    item.price !== undefined && item.price !== null && item.price !== ""
      ? Math.max(0, Number(item.price))
      : item.apiData?.freight_charge !== undefined && item.apiData?.freight_charge !== null && item.apiData?.freight_charge !== ""
        ? Math.max(0, Number(item.apiData.freight_charge))
        : null;
  const discountTotal = Math.max(0, Number(item.discount || 0)) + Math.max(0, Number(item.discountExtra || 0));
  const isCodOrder =
    String(item.COD_FLAG || "").toUpperCase() === "YES" ||
    Number(item.COD_AMOUNT ?? item.cod_amount ?? 0) > 0;
  const explicitCodFee =
    item.COD_FEE !== undefined && item.COD_FEE !== null && item.COD_FEE !== ""
      ? Math.max(0, Math.round(Number(item.COD_FEE)))
      : null;
  const rawEstPrice =
    item.estimatedPrice !== undefined && item.estimatedPrice !== null && item.estimatedPrice !== ""
      ? Math.max(0, Number(item.estimatedPrice))
      : null;
  const specialEstPrice =
    item.estimatedSpecialPrice !== undefined && item.estimatedSpecialPrice !== null && item.estimatedSpecialPrice !== ""
      ? Math.max(0, Number(item.estimatedSpecialPrice))
      : null;

  let codFee = explicitCodFee;
  if (codFee === null && isCodOrder && basePrice !== null && rawEstPrice !== null && rawEstPrice >= basePrice) {
    codFee = Math.round(rawEstPrice - basePrice);
  }

  // Ongkir bersih sesudah diskon Mengantar (agar cocok persis dengan potongan saldo Mengantar)
  let netShippingPrice = null;
  if (specialEstPrice !== null && codFee !== null && specialEstPrice >= codFee) {
    netShippingPrice = Math.max(0, Math.round(specialEstPrice - codFee));
  } else if (basePrice !== null) {
    netShippingPrice = Math.max(0, Math.round(basePrice - discountTotal));
  }
  const estimatedPrice = specialEstPrice !== null ? specialEstPrice : rawEstPrice;

  return {
    external_order_id: extId ? String(extId).trim() : null,
    resi_number: resi ? String(resi).trim() : null,
    courier: item.courier ? String(item.courier).trim() : null,
    service_code: item.SERVICE_CODE ? String(item.SERVICE_CODE).trim() : null,
    receiver_name: item.RECEIVER_NAME || item.receiver_name || item.nama ? String(item.RECEIVER_NAME || item.receiver_name || item.nama).trim() : null,
    raw_phone: rawPhone ? String(rawPhone).trim() : null,
    normalized_wa: normWa,
    receiver_address: fullAddress,
    goods_desc: item.GOODS_DESC || item.goods_desc ? String(item.GOODS_DESC || item.goods_desc).trim() : null,
    qty: Math.max(0, parseInt(item.QTY ?? item.qty ?? 0, 10) || 0),
    weight_kg: Number(item.WEIGHT || item.weight || 0) || 0,
    cod_amount: Number(item.COD_AMOUNT ?? item.cod_amount ?? item.nominal ?? 0) || 0,
    goods_amount: Number(item.GOODS_AMOUNT ?? item.goods_amount ?? 0) || 0,
    shipping_price: netShippingPrice,
    cod_fee: codFee,
    estimated_price: estimatedPrice,
    raw_status: rawStatus || "UNKNOWN",
    mapped_status: mappedStatus,
    order_created_at: item.createdAt || null,
    last_status_change: item.lastStatusChange || null,
    slim_payload: slimPayload(item)
  };
}

/**
 * Multi-tier matching: Resi -> Mengantar/External Order ID -> Normalized WhatsApp (repeat-order safe).
 */
async function findMatchingOrder(norm, matchWindowDays = 45) {
  if (norm.resi_number) {
    const byResi = await query(
      "SELECT * FROM orders WHERE LOWER(COALESCE(resi_number,'')) = LOWER($1) LIMIT 1",
      [norm.resi_number]
    );
    if (byResi.rows.length > 0) return { order: byResi.rows[0], method: "RESI" };
  }

  if (norm.external_order_id) {
    const byId = await query(
      "SELECT * FROM orders WHERE LOWER(COALESCE(mengantar_order_id,'')) = LOWER($1) OR LOWER(external_order_id) = LOWER($1) LIMIT 1",
      [norm.external_order_id]
    );
    if (byId.rows.length > 0) return { order: byId.rows[0], method: "ORDER_ID" };
  }

  if (norm.normalized_wa) {
    // K-COD1: Hanya cocokkan paket baru ke order aktif yang belum SETTLED / VOID / RTS / CANCELLED
    const candidatesRes = await query(
      `SELECT * FROM orders
       WHERE customer_wa = $1
       ORDER BY order_date DESC, created_at DESC LIMIT 25`,
      [norm.normalized_wa]
    );
    const candidates = candidatesRes.rows.filter((o) => {
      if (o.finance_status === "SETTLED" || o.finance_status === "VOID") return false;
      if (o.delivery_status === "RTS" || o.delivery_status === "CANCELLED") return false;
      if (norm.external_order_id && o.mengantar_order_id && String(o.mengantar_order_id).toLowerCase() !== norm.external_order_id.toLowerCase()) {
        return false;
      }
      if (norm.resi_number && o.resi_number && String(o.resi_number).toLowerCase() !== norm.resi_number.toLowerCase()) {
        return false;
      }
      return true;
    });
    if (candidates.length === 0) return { order: null, method: null };

    const targetAmt = norm.cod_amount > 0 ? norm.cod_amount : norm.goods_amount;
    const targetMs = norm.order_created_at ? new Date(norm.order_created_at).getTime() : Date.now();

    let best = null;
    let bestScore = -9999;
    for (const o of candidates) {
      const oDateMs = new Date(`${toWibYmd(o.order_date)}T00:00:00Z`).getTime();
      const daysDiff = Math.abs(targetMs - oDateMs) / 86400000;
      if (daysDiff > matchWindowDays) continue;

      let score = 0;
      if (o.finance_status === "ESTIMATED" || o.finance_status === "UNVERIFIED_TF") score += 100;
      if (o.parent_channel === "WHATSAPP") score += 40;
      if (o.delivery_status === "PROCESSING") score += 30;

      if (targetAmt > 0 && Number(o.gross_amount || 0) > 0) {
        const diff = Math.abs(Number(o.gross_amount) - targetAmt);
        if (diff === 0) score += 35;
        else if (diff <= 5000) score += 20;
        else if (diff > 25000) score -= 30;
      }

      if (daysDiff <= 1.5) score += 25;
      else if (daysDiff <= 4) score += 15;

      if (score > bestScore) {
        bestScore = score;
        best = o;
      }
    }
    if (best && bestScore >= 110) return { order: best, method: "WHATSAPP" };
  }

  return { order: null, method: null };
}

async function applyMatchedOrderUpdate(order, norm, cfg, actor, source, matchMethod) {
  const isLockedSettled = order.finance_status === "SETTLED";
  const patch = {};
  if (norm.external_order_id && order.mengantar_order_id !== norm.external_order_id) {
    patch.mengantar_order_id = norm.external_order_id;
  }
  if (norm.resi_number && order.resi_number !== norm.resi_number) {
    patch.resi_number = norm.resi_number;
  }
  if (norm.courier && order.courier !== norm.courier) {
    patch.courier = norm.courier;
  }
  if (norm.raw_status && order.tracking_status_raw !== norm.raw_status) {
    patch.tracking_status_raw = norm.raw_status;
  }

  // Jangan timpa ongkir/fee pada order yang sudah SETTLED
  if (cfg.update_shipping_and_fee && !isLockedSettled) {
    if (norm.shipping_price !== null && Math.abs(Number(order.shipping_cost || 0) - norm.shipping_price) > 0.01) {
      patch.shipping_cost = norm.shipping_price;
    }
    let resolvedCodFee = norm.cod_fee ?? null;
    if (
      resolvedCodFee === null &&
      norm.shipping_price !== null &&
      norm.estimated_price !== null &&
      norm.estimated_price >= norm.shipping_price
    ) {
      resolvedCodFee = Math.round(norm.estimated_price - norm.shipping_price);
    }
    if (resolvedCodFee !== null && Math.abs(Number(order.platform_or_cod_fee || 0) - resolvedCodFee) > 0.01) {
      patch.platform_or_cod_fee = resolvedCodFee;
    }
  }

  const prevDeliv = String(order.delivery_status || "PROCESSING").toUpperCase();
  let rtsBlockedBySettled = false;
  if (norm.mapped_status === "RTS") {
    // S-COD4: Jangan otomatis me-VOID order yang sudah SETTLED
    if (isLockedSettled) {
      rtsBlockedBySettled = true;
    } else {
      if (prevDeliv !== "RTS") patch.delivery_status = "RTS";
      if (order.finance_status !== "VOID") patch.finance_status = "VOID";
    }
  } else if (norm.mapped_status === "DELIVERED") {
    if (prevDeliv !== "RTS" && prevDeliv !== "DELIVERED") {
      patch.delivery_status = "DELIVERED";
    }
    if (!order.delivered_at) {
      patch.delivered_at = norm.last_status_change || new Date().toISOString();
    }
  }

  // Recompute estimated payout before checking AUTO_SETTLE
  const hasFinancialChanges = Object.keys(patch).length > 0;
  let saved = order;
  if (hasFinancialChanges) {
    patch.tracking_updated_at = new Date().toISOString();
    saved = await orderSvc.updateOrder(
      order.id,
      patch,
      actor,
      "WEBHOOK_SYNC",
      `Sync ${source} (${matchMethod}) ${order.external_order_id}: ${norm.raw_status}`
    );
  }

  // Mode 2: AUTO_SETTLE on DELIVERED (khusus pesanan COD; Transfer Bank tetap menunggu verifikasi mutasi)
  if (
    norm.mapped_status === "DELIVERED" &&
    cfg.delivered_settlement_mode === "AUTO_SETTLE" &&
    String(saved.payment_method || "").toUpperCase() === "COD" &&
    saved.finance_status !== "SETTLED" &&
    saved.finance_status !== "VOID"
  ) {
    const settleAmount = Number(saved.estimated_net_payout || 0);
    saved = await orderSvc.updateOrder(
      saved.id,
      {
        finance_status: "SETTLED",
        actual_net_payout: settleAmount,
        settled_date: toWibYmd(norm.last_status_change),
        settlement_ref: `Auto-Settle (${source})`
      },
      actor,
      "SETTLE",
      `Auto-Settle COD ${saved.external_order_id}: Rp${settleAmount.toLocaleString("id-ID")}`
    );
  }

  // Auto-create RTS real loss record idempotently (skip if order already SETTLED)
  let rtsCreated = false;
  if (norm.mapped_status === "RTS" && cfg.auto_create_rts_loss && !rtsBlockedBySettled) {
    const existsRts = await query("SELECT id FROM returns_rts WHERE order_id = $1 LIMIT 1", [saved.id]);
    if (existsRts.rows.length === 0) {
      const outbound = Number(saved.shipping_cost || 0);
      const retShip = Math.round(outbound * 0.5);
      const packing = Number(saved.total_packing_cost || 0);
      await createRecord(
        "returns_rts",
        {
          order_id: saved.id,
          external_order_id: saved.external_order_id,
          return_date: toWibYmd(norm.last_status_change),
          channel_code: saved.channel_code,
          parent_channel: saved.parent_channel,
          aggregator: saved.aggregator || "Mengantar",
          courier: saved.courier,
          customer_name: saved.customer_name,
          customer_wa: saved.customer_wa,
          weight_kg: saved.total_weight_kg,
          lost_gross_omzet: saved.gross_amount,
          outbound_shipping_loss: outbound,
          return_shipping_loss: retShip,
          damaged_packing_loss: packing,
          damaged_product_hpp_loss: 0,
          is_restocked: true,
          total_real_loss: outbound + retShip + packing,
          notes: `Otomatis dari ${source} (${norm.raw_status})`,
          admin_code: actor?.username || "webhook_system"
        },
        actor,
        `RTS otomatis ${saved.external_order_id} via ${source}`,
        { skipOutgoingWebhook: source === "N8N_WEBHOOK" }
      );
      rtsCreated = true;
    }
  }

  const changedSomething =
    hasFinancialChanges ||
    rtsCreated ||
    (norm.mapped_status === "DELIVERED" &&
      cfg.delivered_settlement_mode === "AUTO_SETTLE" &&
      String(saved.payment_method || "").toUpperCase() === "COD" &&
      order.finance_status !== "SETTLED");

  return {
    saved,
    changed: changedSomething,
    processStatus: changedSomething ? "MATCHED_UPDATED" : "MATCHED_NOOP",
    summary: rtsBlockedBySettled
      ? `⚠️ Order ${saved.external_order_id} sudah SETTLED — webhook RTS (${norm.raw_status}) ditahan untuk cek manual`
      : changedSomething
        ? `Update ${saved.external_order_id} [${norm.raw_status}] via ${matchMethod}`
        : `Tidak ada perubahan (${saved.external_order_id} sudah ${norm.raw_status})`
  };
}

/**
 * Upsert into permanent `cod_unmatched_shipments` table (never touched by webhook_logs cleanup).
 */
async function upsertUnmatchedShipment(norm, source) {
  let existing = null;
  if (norm.external_order_id) {
    const r = await query(
      "SELECT * FROM cod_unmatched_shipments WHERE LOWER(COALESCE(external_order_id,'')) = LOWER($1) LIMIT 1",
      [norm.external_order_id]
    );
    existing = r.rows[0] || null;
  }
  if (!existing && norm.resi_number) {
    const r = await query(
      "SELECT * FROM cod_unmatched_shipments WHERE LOWER(COALESCE(resi_number,'')) = LOWER($1) LIMIT 1",
      [norm.resi_number]
    );
    existing = r.rows[0] || null;
  }

  if (existing) {
    const res = await query(
      `UPDATE cod_unmatched_shipments
       SET source = $1,
           external_order_id = COALESCE($2, external_order_id),
           resi_number = COALESCE($3, resi_number),
           courier = COALESCE($4, courier),
           service_code = COALESCE($5, service_code),
           receiver_name = COALESCE($6, receiver_name),
           raw_phone = COALESCE($7, raw_phone),
           normalized_wa = COALESCE($8, normalized_wa),
           receiver_address = COALESCE($9, receiver_address),
           goods_desc = COALESCE($10, goods_desc),
           weight_kg = CASE WHEN $11 > 0 THEN $11 ELSE weight_kg END,
           cod_amount = CASE WHEN $12 > 0 THEN $12 ELSE cod_amount END,
           goods_amount = CASE WHEN $13 > 0 THEN $13 ELSE goods_amount END,
           shipping_price = COALESCE($14, shipping_price),
           estimated_price = COALESCE($15, estimated_price),
           raw_status = $16,
           mapped_status = $17,
           last_status_change = COALESCE($18, last_status_change),
           hit_count = hit_count + 1,
           raw_payload = $19,
           last_seen_at = NOW(),
           updated_at = NOW()
       WHERE id = $20
       RETURNING *`,
      [
        source, norm.external_order_id, norm.resi_number, norm.courier, norm.service_code,
        norm.receiver_name, norm.raw_phone, norm.normalized_wa, norm.receiver_address, norm.goods_desc,
        norm.weight_kg, norm.cod_amount, norm.goods_amount, norm.shipping_price, norm.estimated_price,
        norm.raw_status, norm.mapped_status, norm.last_status_change, JSON.stringify(norm.slim_payload), existing.id
      ]
    );
    const saved = res.rows[0];
    enqueueMirror({ tabName: "cod_unmatched_shipments", pgTable: "cod_unmatched_shipments", action: "UPDATE", recordId: saved.id, record: saved });
    return saved;
  }

  const id = crypto.randomUUID();
  const res = await query(
    `INSERT INTO cod_unmatched_shipments (
      id, source, external_order_id, resi_number, courier, service_code,
      receiver_name, raw_phone, normalized_wa, receiver_address, goods_desc,
      weight_kg, cod_amount, goods_amount, shipping_price, estimated_price,
      raw_status, mapped_status, order_created_at, last_status_change,
      resolution_status, hit_count, raw_payload
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'OPEN',1,$21
    ) RETURNING *`,
    [
      id, source, norm.external_order_id, norm.resi_number, norm.courier, norm.service_code,
      norm.receiver_name, norm.raw_phone, norm.normalized_wa, norm.receiver_address, norm.goods_desc,
      norm.weight_kg, norm.cod_amount, norm.goods_amount, norm.shipping_price ?? 0, norm.estimated_price ?? 0,
      norm.raw_status, norm.mapped_status, norm.order_created_at, norm.last_status_change,
      JSON.stringify(norm.slim_payload)
    ]
  );
  const saved = res.rows[0];
  enqueueMirror({ tabName: "cod_unmatched_shipments", pgTable: "cod_unmatched_shipments", action: "CREATE", recordId: saved.id, record: saved });
  return saved;
}

/**
 * 4-Layer Disk Guard for webhook_logs.
 */
async function writeWebhookLogWithGuard(entry, cfg) {
  if (cfg.skip_duplicate_noop_logs && (entry.process_status === "MATCHED_NOOP" || entry.process_status === "UNMATCHED")) {
    const dup = await query(
      `SELECT id FROM webhook_logs
       WHERE process_status = $1
         AND COALESCE(external_order_id,'') = COALESCE($2,'')
         AND COALESCE(resi_number,'') = COALESCE($3,'')
         AND COALESCE(normalized_wa,'') = COALESCE($4,'')
         AND COALESCE(raw_status,'') = COALESCE($5,'')
       ORDER BY received_at DESC LIMIT 1`,
      [entry.process_status, entry.external_order_id, entry.resi_number, entry.normalized_wa, entry.raw_status]
    );
    if (dup.rows.length > 0) {
      await query(
        "UPDATE webhook_logs SET repeat_count = repeat_count + 1, received_at = NOW(), summary = $1 WHERE id = $2",
        [entry.summary, dup.rows[0].id]
      );
      return;
    }
  }

  await query(
    `INSERT INTO webhook_logs (
      id, source, external_order_id, resi_number, courier, receiver_name,
      raw_phone, normalized_wa, raw_status, mapped_status,
      cod_amount, shipping_price, estimated_price,
      matched_order_id, matched_order_ext_id, match_method,
      process_status, repeat_count, summary, raw_payload
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,1,$18,$19
    )`,
    [
      crypto.randomUUID(), entry.source, entry.external_order_id, entry.resi_number, entry.courier, entry.receiver_name,
      entry.raw_phone, entry.normalized_wa, entry.raw_status, entry.mapped_status,
      entry.cod_amount, entry.shipping_price ?? 0, entry.estimated_price ?? 0,
      entry.matched_order_id || null, entry.matched_order_ext_id || null, entry.match_method || null,
      entry.process_status, entry.summary, JSON.stringify(entry.raw_payload || {})
    ]
  );

  // Throttled auto-cleanup (at most once per 60s on incoming traffic)
  if (Date.now() - lastCleanupAt > 60000) {
    lastCleanupAt = Date.now();
    cleanupWebhookLogs(cfg).catch((e) => console.warn("[WebhookCleanup]", e.message));
  }
}

async function cleanupWebhookLogs(cfgOverride = null) {
  const cfg = cfgOverride || (await getCodWebhookConfig());
  const retentionDays = Math.max(1, Number(cfg.retention_days || 14));
  const maxRows = Math.max(50, Number(cfg.max_log_rows || 1000));
  const cutoffIso = new Date(Date.now() - retentionDays * 86400000).toISOString();

  const delAge = await query("DELETE FROM webhook_logs WHERE received_at < $1", [cutoffIso]);
  let trimmed = 0;
  const cntRes = await query("SELECT COUNT(*) AS cnt FROM webhook_logs");
  const total = Number(cntRes.rows[0]?.cnt || 0);
  if (total > maxRows) {
    const excess = total - maxRows;
    const oldIds = await query(
      "SELECT id FROM webhook_logs ORDER BY received_at ASC LIMIT $1",
      [excess]
    );
    if (oldIds.rows.length > 0) {
      const ids = oldIds.rows.map((r) => r.id);
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const ph = chunk.map((_, idx) => `$${idx + 1}`).join(",");
        await query(`DELETE FROM webhook_logs WHERE id IN (${ph})`, chunk);
      }
      trimmed = ids.length;
    }
  }
  return { deletedByAge: delAge.rowCount || 0, trimmedByQuota: trimmed };
}

/**
 * Main entry: process one or many incoming payloads (from Mengantar direct webhook, n8n webhook, or direct Mengantar API sync).
 */
async function processIncomingPayloads(body, { source = "N8N_WEBHOOK", actor = null, hydrateFn = null } = {}) {
  const items = extractPayloads(body);
  if (items.length === 0) {
    throw Object.assign(new Error("Payload kosong atau format JSON tidak dikenali."), { status: 400 });
  }
  const cfg = await getCodWebhookConfig();
  const sysActor = actor || { username: "webhook_system", role: "system" };
  const stats = { total: items.length, hydrated: 0, matchedUpdated: 0, matchedNoop: 0, unmatched: 0, errors: 0, details: [] };
  const doHydrate = hydrateFn || mengantar.hydrateWebhookItemFromMengantar;

  for (const rawItem of items) {
    let effectiveItem = rawItem;
    let hydrated = false;
    let hydrateWarning = null;
    if (cfg.auto_fetch_mengantar_detail !== false && source !== "MENGANTAR_API") {
      const hyd = await doHydrate(rawItem);
      effectiveItem = hyd.item || rawItem;
      hydrated = Boolean(hyd.hydrated);
      hydrateWarning = hyd.warning || null;
      if (hydrated) stats.hydrated += 1;
    }

    const norm = normalizeIncomingItem(effectiveItem);
    try {
      const { order, method } = await findMatchingOrder(norm, Number(cfg.match_window_days || 45));
      if (!order) {
        await upsertUnmatchedShipment(norm, source);
        const hydNote = hydrated ? " [Auto-GET Mengantar]" : hydrateWarning ? ` [${hydrateWarning}]` : "";
        const summary = `Belum ada order cocok untuk WA ${norm.normalized_wa || norm.raw_phone || "—"} (${norm.receiver_name || norm.resi_number || norm.external_order_id || "—"})${hydNote}`;
        await writeWebhookLogWithGuard({
          ...norm,
          source,
          process_status: "UNMATCHED",
          summary,
          raw_payload: norm.slim_payload
        }, cfg);
        stats.unmatched += 1;
        stats.details.push({ status: "UNMATCHED", hydrated, wa: norm.normalized_wa, resi: norm.resi_number, summary });
        continue;
      }

      const applied = await applyMatchedOrderUpdate(order, norm, cfg, sysActor, source, method);
      if (applied.processStatus === "MATCHED_UPDATED") stats.matchedUpdated += 1;
      else stats.matchedNoop += 1;

      const finalSummary = hydrated ? `${applied.summary} [Auto-GET Mengantar]` : applied.summary;
      await writeWebhookLogWithGuard({
        ...norm,
        source,
        matched_order_id: order.id,
        matched_order_ext_id: order.external_order_id,
        match_method: method,
        process_status: applied.processStatus,
        summary: finalSummary,
        raw_payload: norm.slim_payload
      }, cfg);
      stats.details.push({ status: applied.processStatus, hydrated, orderId: order.external_order_id, method, summary: finalSummary });
    } catch (err) {
      stats.errors += 1;
      await writeWebhookLogWithGuard({
        ...norm,
        source,
        process_status: "ERROR",
        summary: err.message,
        raw_payload: norm.slim_payload
      }, cfg).catch(() => {});
      stats.details.push({ status: "ERROR", hydrated, wa: norm.normalized_wa, summary: err.message });
    }
  }

  return stats;
}

/**
 * Auto-Catchup: when a new order is created in website, check if an OPEN unmatched shipment matches its WA/Resi.
 */
async function autoCatchupOrderFromUnmatched(order, actor) {
  if (!order) return null;
  if (order.finance_status === "SETTLED" || order.finance_status === "VOID" || ["RTS", "CANCELLED"].includes(order.delivery_status)) {
    return null;
  }
  const wa = orderSvc.normalizeWa(order.customer_wa);
  const resi = order.resi_number ? String(order.resi_number).trim() : null;
  if (!wa && !resi) return null;

  const cfg = await getCodWebhookConfig();
  const winDays = Number(cfg.match_window_days || 45);
  let foundRows = [];
  if (resi) {
    foundRows = (await query(
      "SELECT * FROM cod_unmatched_shipments WHERE resolution_status = 'OPEN' AND LOWER(resi_number) = LOWER($1) ORDER BY last_seen_at DESC LIMIT 1",
      [resi]
    )).rows;
  }
  if (foundRows.length === 0 && wa) {
    foundRows = (await query(
      "SELECT * FROM cod_unmatched_shipments WHERE resolution_status = 'OPEN' AND normalized_wa = $1 ORDER BY last_seen_at DESC LIMIT 5",
      [wa]
    )).rows;
  }
  if (foundRows.length === 0) return null;

  const oDateMs = new Date(`${toWibYmd(order.order_date)}T00:00:00Z`).getTime();
  const isOrderCod = String(order.payment_method || "").toUpperCase() === "COD";
  const u = foundRows.find((cand) => {
    if (order.resi_number && cand.resi_number && String(order.resi_number).toLowerCase() !== String(cand.resi_number).toLowerCase()) {
      return false;
    }
    const candPayCod = Number(cand.cod_amount || 0) > 0;
    if (isOrderCod !== candPayCod) return false;
    const candMs = cand.order_created_at ? new Date(cand.order_created_at).getTime() : new Date(cand.first_seen_at).getTime();
    if (Math.abs(candMs - oDateMs) / 86400000 > winDays) return false;
    return true;
  });
  if (!u) return null;

  const rawPayload = typeof u.raw_payload === "string" ? JSON.parse(u.raw_payload) : (u.raw_payload || {});
  const reNorm = normalizeIncomingItem(rawPayload);
  const norm = {
    external_order_id: u.external_order_id,
    resi_number: u.resi_number,
    courier: u.courier,
    raw_status: u.raw_status,
    mapped_status: u.mapped_status,
    shipping_price: reNorm.shipping_price ?? (Number(u.shipping_price || 0) > 0 ? Number(u.shipping_price) : null),
    cod_fee: reNorm.cod_fee ?? null,
    estimated_price: reNorm.estimated_price ?? (Number(u.estimated_price || 0) > 0 ? Number(u.estimated_price) : null),
    last_status_change: u.last_status_change
  };
  const applied = await applyMatchedOrderUpdate(order, norm, cfg, actor || { username: "auto_catchup", role: "system" }, "AUTO_CATCHUP", "WHATSAPP");
  await markUnmatchedResolved(u.id, applied.saved, actor?.username || "auto_catchup");
  return { unmatchedId: u.id, updatedOrder: applied.saved };
}

async function markUnmatchedResolved(unmatchedId, order, actorUsername) {
  const res = await query(
    `UPDATE cod_unmatched_shipments
     SET resolution_status = 'RESOLVED',
         resolved_order_id = $1,
         resolved_order_ext_id = $2,
         resolved_at = NOW(),
         resolved_by = $3,
         updated_at = NOW()
     WHERE id = $4 RETURNING *`,
    [order.id, order.external_order_id, actorUsername || "system", unmatchedId]
  );
  if (res.rows[0]) {
    enqueueMirror({ tabName: "cod_unmatched_shipments", pgTable: "cod_unmatched_shipments", action: "UPDATE", recordId: res.rows[0].id, record: res.rows[0] });
  }
  return res.rows[0];
}

async function linkUnmatchedToOrder(unmatchedId, orderId, actor) {
  const u = (await query("SELECT * FROM cod_unmatched_shipments WHERE id = $1", [unmatchedId])).rows[0];
  if (!u) throw Object.assign(new Error("Data paket tidak ditemukan."), { status: 404 });
  const order = (await query("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
  if (!order) throw Object.assign(new Error("Pesanan tujuan tidak ditemukan."), { status: 404 });

  const cfg = await getCodWebhookConfig();
  const norm = {
    external_order_id: u.external_order_id,
    resi_number: u.resi_number,
    courier: u.courier,
    raw_status: u.raw_status,
    mapped_status: u.mapped_status,
    shipping_price: Number(u.shipping_price || 0) > 0 ? Number(u.shipping_price) : null,
    estimated_price: Number(u.estimated_price || 0) > 0 ? Number(u.estimated_price) : null,
    last_status_change: u.last_status_change
  };
  const applied = await applyMatchedOrderUpdate(order, norm, cfg, actor, "MANUAL_LINK", "MANUAL");
  const resolved = await markUnmatchedResolved(u.id, applied.saved, actor?.username);
  return { unmatched: resolved, order: applied.saved };
}

function inferItemsFromMengantarDesc(goodsDesc, qtyHint, weightKg, grossAmount, skus) {
  if (!Array.isArray(skus) || skus.length === 0) return [];
  const desc = String(goodsDesc || "").trim();
  const descLow = desc.toLowerCase();

  let qty = Number(qtyHint) > 0 ? parseInt(qtyHint, 10) : 0;
  if (!qty) {
    const mParen = desc.match(/\((\d+)\)/);
    const mPrefix = desc.match(/\b(\d+)\s*x\b/i);
    if (mParen) qty = parseInt(mParen[1], 10);
    else if (mPrefix) qty = parseInt(mPrefix[1], 10);
  }
  qty = Math.max(1, qty || 1);

  const flavor = /tidak\s*pedas|non\s*pedas|\bori\b|original/i.test(descLow)
    ? "ORI"
    : /ekstra|extra|\bxp\b/i.test(descLow)
      ? "EKS"
      : "PEDAS";

  let size = null;
  if (/500\s*g|0[.,]5\s*kg/i.test(descLow)) size = "500G";
  else if (/250\s*g/i.test(descLow)) size = "250G";
  else if (/100\s*g/i.test(descLow)) size = "100G";
  else if (Number(weightKg) > 0) {
    const unitKg = Number(weightKg) / qty;
    if (unitKg >= 0.4) size = "500G";
    else if (unitKg >= 0.18) size = "250G";
    else size = "100G";
  } else if (Number(grossAmount) > 0) {
    const unitPrice = Number(grossAmount) / qty;
    if (unitPrice >= 45000) size = "500G";
    else if (unitPrice >= 20000) size = "250G";
    else size = "100G";
  } else {
    size = "250G";
  }

  const targetCode = `${flavor}_${size}`;
  const sku =
    skus.find((s) => s.sku_code === targetCode) ||
    skus.find((s) => s.sku_code === `PEDAS_${size}`) ||
    skus.find((s) => String(s.pack_size || "").toUpperCase() === size) ||
    skus[0];

  return sku ? [{ sku_code: sku.sku_code, qty, bonus_type: "REGULAR" }] : [];
}

async function createOrderFromUnmatched(unmatchedId, actor) {
  const u = (await query("SELECT * FROM cod_unmatched_shipments WHERE id = $1", [unmatchedId])).rows[0];
  if (!u) throw Object.assign(new Error("Data paket tidak ditemukan."), { status: 404 });
  if (u.resolution_status === "RESOLVED" && u.resolved_order_id) {
    throw Object.assign(new Error(`Paket ini sudah dihubungkan ke pesanan ${u.resolved_order_ext_id}.`), { status: 409 });
  }

  const rawPayload = typeof u.raw_payload === "string" ? JSON.parse(u.raw_payload) : (u.raw_payload || {});
  const reNorm = normalizeIncomingItem(rawPayload);
  const shippingCost = reNorm.shipping_price ?? Number(u.shipping_price || 0);
  const estPrice = reNorm.estimated_price ?? Number(u.estimated_price || 0);
  const codFee =
    reNorm.cod_fee !== null && reNorm.cod_fee !== undefined
      ? reNorm.cod_fee
      : estPrice > shippingCost
        ? Math.round(estPrice - shippingCost)
        : undefined;
  const gross = Number(u.cod_amount || 0) > 0 ? Number(u.cod_amount) : Number(u.goods_amount || 0);
  const payMethod = Number(u.cod_amount || 0) > 0 ? "COD" : "BANK_TRANSFER";
  const orderDate = toWibYmd(u.order_created_at || u.first_seen_at);

  const skus = await getActiveSkus();
  const detectedItems = inferItemsFromMengantarDesc(
    u.goods_desc,
    reNorm.qty || rawPayload.QTY,
    u.weight_kg,
    gross,
    skus
  );

  const created = await orderSvc.createOrder({
    channel_code: payMethod === "COD" ? "WA_COD" : "WA_TF",
    parent_channel: "WHATSAPP",
    order_date: orderDate,
    customer_name: u.receiver_name || `Pelanggan ${u.normalized_wa || ""}`.trim(),
    customer_wa: u.normalized_wa || u.raw_phone || "",
    customer_address: u.receiver_address || "",
    payment_method: payMethod,
    aggregator: "Mengantar",
    courier: u.courier || "",
    resi_number: u.resi_number || "",
    mengantar_order_id: u.external_order_id || null,
    tracking_status_raw: u.raw_status || null,
    ...(detectedItems.length > 0 ? { items: detectedItems } : { items_summary: u.goods_desc || `${Number(u.weight_kg || 0)} Kg` }),
    total_weight_kg: Number(u.weight_kg || 0),
    gross_amount: gross,
    shipping_cost: shippingCost,
    ...(codFee !== undefined ? { platform_or_cod_fee: codFee } : {}),
    _skipAutoCatchup: true,
    notes: `Dibuat 1-klik dari paket Mengantar (${u.external_order_id || u.resi_number || "—"})`
  }, actor);

  // Re-apply status transitions (DELIVERED / RTS / AUTO_SETTLE)
  const cfg = await getCodWebhookConfig();
  const norm = {
    external_order_id: u.external_order_id,
    resi_number: u.resi_number,
    courier: u.courier,
    raw_status: u.raw_status,
    mapped_status: u.mapped_status,
    shipping_price: shippingCost > 0 ? shippingCost : null,
    cod_fee: codFee ?? null,
    estimated_price: estPrice > 0 ? estPrice : null,
    last_status_change: u.last_status_change
  };
  const applied = await applyMatchedOrderUpdate(created, norm, cfg, actor, "UNMATCHED_CREATE", "DIRECT");
  const resolved = await markUnmatchedResolved(u.id, applied.saved, actor?.username);
  return { unmatched: resolved, order: applied.saved };
}

async function rematchAllOpenUnmatched(actor) {
  const openRows = (await query("SELECT * FROM cod_unmatched_shipments WHERE resolution_status = 'OPEN' ORDER BY last_seen_at DESC")).rows;
  const cfg = await getCodWebhookConfig();
  let matched = 0;
  for (const u of openRows) {
    const norm = {
      external_order_id: u.external_order_id,
      resi_number: u.resi_number,
      courier: u.courier,
      raw_phone: u.raw_phone,
      normalized_wa: u.normalized_wa,
      cod_amount: Number(u.cod_amount || 0),
      goods_amount: Number(u.goods_amount || 0),
      shipping_price: Number(u.shipping_price || 0) > 0 ? Number(u.shipping_price) : null,
      estimated_price: Number(u.estimated_price || 0) > 0 ? Number(u.estimated_price) : null,
      raw_status: u.raw_status,
      mapped_status: u.mapped_status,
      order_created_at: u.order_created_at,
      last_status_change: u.last_status_change
    };
    const { order, method } = await findMatchingOrder(norm, Number(cfg.match_window_days || 45));
    if (order) {
      const applied = await applyMatchedOrderUpdate(order, norm, cfg, actor, "REMATCH", method);
      await markUnmatchedResolved(u.id, applied.saved, actor?.username);
      matched += 1;
    }
  }
  return { scanned: openRows.length, matched };
}

async function getCodReceivablesReport({ statusFilter = "UNSETTLED", courierFilter = "ALL", search = "" } = {}) {
  const cfg = await getCodWebhookConfig();
  // K-COD3: Isolasi khusus WA COD (tidak mencampur Shopee/TikTok COD) dan pisahkan UNSETTLED agar tidak terpotong LIMIT
  const needSettled = statusFilter === "SETTLED" || statusFilter === "ALL";
  const [unsettledRes, settledRes] = await Promise.all([
    query(
      `SELECT * FROM orders
       WHERE payment_method = 'COD'
         AND parent_channel = 'WHATSAPP'
         AND finance_status <> 'SETTLED'
         AND finance_status <> 'VOID'
         AND delivery_status <> 'RTS'
         AND delivery_status <> 'CANCELLED'
       ORDER BY order_date DESC, created_at DESC`
    ),
    needSettled
      ? query(
          `SELECT * FROM orders
           WHERE payment_method = 'COD'
             AND parent_channel = 'WHATSAPP'
             AND finance_status = 'SETTLED'
             AND delivery_status <> 'RTS'
             AND delivery_status <> 'CANCELLED'
           ORDER BY order_date DESC, created_at DESC
           LIMIT 500`
        )
      : Promise.resolve({ rows: [] })
  ]);
  const rows = [...unsettledRes.rows, ...settledRes.rows];

  const warnMin = Math.max(1, Number(cfg.aging_warn_min_days ?? 8));
  const macetGt = Math.max(warnMin, Number(cfg.aging_macet_gt_days ?? 14));
  const staleGt = Math.max(1, Number(cfg.stale_tracking_gt_days ?? 5));

  const todayWibMs = new Date(`${todayWib()}T00:00:00Z`).getTime();
  const enriched = rows.map((o) => {
    const refDateStr = o.delivered_at ? toWibYmd(o.delivered_at) : toWibYmd(o.order_date);
    const refMs = new Date(`${refDateStr}T00:00:00Z`).getTime();
    const agingDays = Math.max(0, Math.round((todayWibMs - refMs) / 86400000));

    const lastTrackStr = o.tracking_updated_at ? toWibYmd(o.tracking_updated_at) : toWibYmd(o.order_date);
    const lastTrackMs = new Date(`${lastTrackStr}T00:00:00Z`).getTime();
    const staleDays = Math.max(0, Math.round((todayWibMs - lastTrackMs) / 86400000));
    const isStale = o.finance_status !== "SETTLED" && o.delivery_status !== "DELIVERED" && staleDays > staleGt;

    let agingBucket = "NORMAL";
    if (agingDays > macetGt) agingBucket = "MACET";
    else if (agingDays >= warnMin) agingBucket = "WARN";
    return { ...o, aging_days: agingDays, aging_bucket: agingBucket, stale_days: staleDays, is_stale: isStale };
  });

  const unsettled = enriched.filter((o) => o.finance_status !== "SETTLED");
  const kpi = {
    totalUnsettledAmount: unsettled.reduce((s, o) => s + Number(o.estimated_net_payout || 0), 0),
    totalUnsettledCount: unsettled.length,
    onGoingAmount: unsettled.filter((o) => o.delivery_status !== "DELIVERED").reduce((s, o) => s + Number(o.estimated_net_payout || 0), 0),
    onGoingCount: unsettled.filter((o) => o.delivery_status !== "DELIVERED").length,
    staleTrackingCount: unsettled.filter((o) => o.is_stale).length,
    staleTrackingAmount: unsettled.filter((o) => o.is_stale).reduce((s, o) => s + Number(o.estimated_net_payout || 0), 0),
    deliveredUnsettledAmount: unsettled.filter((o) => o.delivery_status === "DELIVERED").reduce((s, o) => s + Number(o.estimated_net_payout || 0), 0),
    deliveredUnsettledCount: unsettled.filter((o) => o.delivery_status === "DELIVERED").length,
    agingWarnCount: unsettled.filter((o) => o.delivery_status === "DELIVERED" && o.aging_days >= warnMin && o.aging_days <= macetGt).length,
    agingOverdueCount: unsettled.filter((o) => o.delivery_status === "DELIVERED" && o.aging_days > macetGt).length,
    agingOverdueAmount: unsettled.filter((o) => o.delivery_status === "DELIVERED" && o.aging_days > macetGt).reduce((s, o) => s + Number(o.estimated_net_payout || 0), 0)
  };

  let filtered = enriched;
  if (statusFilter === "UNSETTLED") filtered = filtered.filter((o) => o.finance_status !== "SETTLED");
  else if (statusFilter === "DELIVERED_UNSETTLED") filtered = filtered.filter((o) => o.finance_status !== "SETTLED" && o.delivery_status === "DELIVERED");
  else if (statusFilter === "ON_GOING") filtered = filtered.filter((o) => o.finance_status !== "SETTLED" && o.delivery_status !== "DELIVERED");
  else if (statusFilter === "STALE_TRACKING") filtered = filtered.filter((o) => o.is_stale);
  else if (statusFilter === "AGING_WARN" || statusFilter === "AGING_8_14") filtered = filtered.filter((o) => o.finance_status !== "SETTLED" && o.delivery_status === "DELIVERED" && o.aging_days >= warnMin && o.aging_days <= macetGt);
  else if (statusFilter === "AGING_OVERDUE" || statusFilter === "AGING_15_PLUS") filtered = filtered.filter((o) => o.finance_status !== "SETTLED" && o.delivery_status === "DELIVERED" && o.aging_days > macetGt);
  else if (statusFilter === "SETTLED") filtered = filtered.filter((o) => o.finance_status === "SETTLED");

  if (courierFilter && courierFilter !== "ALL") {
    filtered = filtered.filter((o) => String(o.courier || "").toLowerCase() === courierFilter.toLowerCase());
  }
  if (search) {
    const q = search.toLowerCase();
    filtered = filtered.filter((o) =>
      String(o.customer_name || "").toLowerCase().includes(q) ||
      String(o.customer_wa || "").toLowerCase().includes(q) ||
      String(o.external_order_id || "").toLowerCase().includes(q) ||
      String(o.resi_number || "").toLowerCase().includes(q)
    );
  }

  const unmatchedOpenCount = Number((await query("SELECT COUNT(*) AS cnt FROM cod_unmatched_shipments WHERE resolution_status = 'OPEN'")).rows[0]?.cnt || 0);
  const logStatsRow = (await query("SELECT COUNT(*) AS cnt FROM webhook_logs")).rows[0];
  const logCount = Number(logStatsRow?.cnt || 0);

  return {
    kpi,
    rows: filtered,
    unmatchedOpenCount,
    logStats: { count: logCount, maxRows: Number(cfg.max_log_rows || 1000), retentionDays: Number(cfg.retention_days || 14) },
    config: cfg
  };
}

// Background log retention timer every 30 minutes
const cleanupTimer = setInterval(() => {
  cleanupWebhookLogs().catch(() => {});
}, 30 * 60 * 1000);
cleanupTimer.unref();

module.exports = {
  DEFAULT_COD_CONFIG,
  getCodWebhookConfig,
  processIncomingPayloads,
  autoCatchupOrderFromUnmatched,
  linkUnmatchedToOrder,
  createOrderFromUnmatched,
  rematchAllOpenUnmatched,
  cleanupWebhookLogs,
  getCodReceivablesReport
};
