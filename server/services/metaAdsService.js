const crypto = require("crypto");
const { query, recordAudit } = require("../db/pool");
const { getSettingsMap } = require("./profitService");
const { enqueueMirror } = require("./sheetsMirror");

const BILLING_THRESHOLD = 12500000; // Rp 12.500.000

function getMetaToken() {
  return (process.env.META_ACCESS_TOKEN || "").trim();
}

function getApiVersion() {
  return (process.env.META_API_VERSION || "v19.0").trim();
}

function cleanAccountId(raw) {
  return String(raw || "").trim().replace(/^act_/, "");
}

function getCurrencyOffset(currency) {
  const zeroDecimal = ["IDR", "JPY", "KRW", "VND", "HUF", "TWD", "CLP", "COP"];
  return zeroDecimal.includes(String(currency || "").toUpperCase()) ? 1 : 100;
}

function getBillingDateRange() {
  const today = new Date();
  let startYear = today.getFullYear();
  let startMonth = today.getMonth();
  if (today.getDate() < 9) {
    startMonth -= 1;
    if (startMonth < 0) {
      startMonth = 11;
      startYear -= 1;
    }
  }
  const pad = (n) => String(n).padStart(2, "0");
  const since = `${startYear}-${pad(startMonth + 1)}-09`;
  const until = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  return { since, until };
}

function extractAction(actions, keys) {
  if (!Array.isArray(actions)) return 0;
  for (const k of keys) {
    const found = actions.find((a) => a.action_type === k);
    if (found) return Number(found.value) || 0;
  }
  return 0;
}

function extractRoas(purchaseRoas) {
  if (!Array.isArray(purchaseRoas) || purchaseRoas.length === 0) return null;
  return Number(purchaseRoas[0].value) || null;
}

/**
 * Resolves which sales channel (WHATSAPP vs SHOPEE vs TIKTOK) a Meta campaign drives traffic to
 */
function resolveCampaignAttribution(campaign, attrSettings) {
  const rules = attrSettings || {};
  const campOverrides = rules.campaign_overrides || {};
  const accOverrides = rules.account_overrides || {};

  if (campaign.id && campOverrides[campaign.id]) {
    return {
      target_channel: campOverrides[campaign.id],
      placement_detail: `Override (${campOverrides[campaign.id]})`
    };
  }

  const nameUpper = String(campaign.name || "").toUpperCase();
  const keywordRules = Array.isArray(rules.keyword_rules) ? rules.keyword_rules : [];
  for (const r of keywordRules) {
    if (r.keyword && nameUpper.includes(String(r.keyword).toUpperCase())) {
      return {
        target_channel: r.target_channel || "WHATSAPP",
        placement_detail: r.placement || r.keyword
      };
    }
  }

  const cleanAcc = cleanAccountId(campaign.accountId);
  if (cleanAcc && accOverrides[cleanAcc]) {
    return {
      target_channel: accOverrides[cleanAcc],
      placement_detail: `Account Default (${accOverrides[cleanAcc]})`
    };
  }

  return {
    target_channel: rules.default_meta_channel || "WHATSAPP",
    placement_detail: "Default Meta (LPWA)"
  };
}

async function fetchAdAccounts({ since, until } = {}) {
  const token = getMetaToken();
  if (!token) {
    return { configured: false, accounts: [], message: "META_ACCESS_TOKEN belum diisi di .env server." };
  }
  const apiVer = getApiVersion();
  let insightsField = "";
  if (since && until) {
    const tr = JSON.stringify({ since, until });
    insightsField = `,insights.time_range(${tr}).limit(1){spend}`;
  }

  const url = `https://graph.facebook.com/${apiVer}/me/adaccounts?fields=id,name,account_status,currency,business_name${insightsField}&limit=200&access_token=${encodeURIComponent(token)}`;
  const res = await fetch(url);
  const json = await res.json();
  if (json.error) throw new Error(json.error.message);

  const accounts = (json.data || []).map((acc) => {
    const spend =
      acc.insights && acc.insights.data && acc.insights.data.length > 0
        ? Number(acc.insights.data[0].spend) || 0
        : 0;
    return {
      id: acc.id,
      cleanId: cleanAccountId(acc.id),
      name: acc.name || acc.id,
      account_status: acc.account_status,
      currency: acc.currency || "IDR",
      business_name: acc.business_name || "",
      periodSpend: spend
    };
  });

  return { configured: true, accounts };
}

async function fetchLiveMetaBundle({ accountIds, since, until }) {
  const token = getMetaToken();
  if (!token) {
    return {
      configured: false,
      accountsInfo: [],
      campaigns: [],
      billing: [],
      message: "META_ACCESS_TOKEN belum dikonfigurasi di server (.env)."
    };
  }

  const settings = await getSettingsMap();
  const attrRules = settings.ad_tax_and_attribution || {};
  const ppnPct = Number(attrRules.meta_ppn_pct ?? 11);
  const apiVer = getApiVersion();

  let ids = Array.isArray(accountIds) && accountIds.length > 0 ? accountIds : [];
  if (ids.length === 0) {
    const envIds = (process.env.META_DEFAULT_ACCOUNT_IDS || "")
      .split(",")
      .map((s) => cleanAccountId(s))
      .filter(Boolean);
    if (envIds.length > 0) ids = envIds;
    else {
      const disc = await fetchAdAccounts({ since, until });
      const spending = disc.accounts.filter((a) => a.periodSpend > 0).map((a) => a.cleanId);
      ids = spending.length > 0 ? spending : disc.accounts.slice(0, 3).map((a) => a.cleanId);
    }
  }

  const timeRange = JSON.stringify({ since, until });
  const billingDates = getBillingDateRange();
  const billingRange = JSON.stringify(billingDates);

  const bundles = await Promise.all(
    ids.map(async (rawId) => {
      const accId = cleanAccountId(rawId);
      const [accRes, campRes, insRes, billRes] = await Promise.all([
        fetch(`https://graph.facebook.com/${apiVer}/act_${accId}?fields=name,currency,timezone_name&access_token=${encodeURIComponent(token)}`),
        fetch(`https://graph.facebook.com/${apiVer}/act_${accId}/campaigns?fields=id,name,status,effective_status,daily_budget,lifetime_budget,adsets{id,name,status,effective_status,daily_budget,lifetime_budget}&limit=300&access_token=${encodeURIComponent(token)}`),
        fetch(`https://graph.facebook.com/${apiVer}/act_${accId}/insights?level=campaign&time_range=${encodeURIComponent(timeRange)}&limit=300&fields=campaign_id,campaign_name,spend,impressions,reach,clicks,ctr,cpc,cpm,frequency,actions,purchase_roas,date_start,date_stop&access_token=${encodeURIComponent(token)}`),
        fetch(`https://graph.facebook.com/${apiVer}/act_${accId}/insights?level=account&time_range=${encodeURIComponent(billingRange)}&fields=spend&access_token=${encodeURIComponent(token)}`)
      ]);

      const accJson = await accRes.json();
      const campJson = await campRes.json();
      const insJson = await insRes.json();
      const billJson = await billRes.json();
      if (accJson.error) throw new Error(`[act_${accId}] ${accJson.error.message}`);

      const spendSiklus =
        billJson.data && billJson.data.length > 0 ? Number(billJson.data[0].spend) || 0 : 0;
      const estimasiTagihan = spendSiklus % BILLING_THRESHOLD;
      const sudahDibayar = spendSiklus - estimasiTagihan;

      const offset = getCurrencyOffset(accJson.currency);
      const statusMap = {};
      const budgetMap = {};
      const adsetsMap = {};

      (campJson.data || []).forEach((c) => {
        statusMap[c.id] = c.effective_status || c.status;
        let b = 0;
        if (c.daily_budget) b = Number(c.daily_budget) / offset;
        else if (c.lifetime_budget) b = Number(c.lifetime_budget) / offset;
        else if (c.adsets && c.adsets.data) {
          c.adsets.data.forEach((as) => {
            const st = as.effective_status || as.status;
            if (st === "ACTIVE") {
              if (as.daily_budget) b += Number(as.daily_budget) / offset;
              else if (as.lifetime_budget) b += Number(as.lifetime_budget) / offset;
            }
          });
        }
        budgetMap[c.id] = b;
        adsetsMap[c.id] = (c.adsets?.data || []).map((as) => ({
          id: as.id,
          name: as.name,
          status: as.effective_status || as.status
        }));
      });

      const merged = (insJson.data || []).map((row) => {
        const actions = row.actions || [];
        const linkClicks = extractAction(actions, ["link_click"]);
        const landingPageViews = extractAction(actions, ["landing_page_view"]);
        const addPaymentInfo = extractAction(actions, [
          "add_payment_info",
          "offsite_conversion.fb_pixel_add_payment_info",
          "omni_add_payment_info"
        ]);
        const addToCart = extractAction(actions, [
          "add_to_cart",
          "offsite_conversion.fb_pixel_add_to_cart",
          "omni_add_to_cart"
        ]);
        const purchases = extractAction(actions, [
          "purchase",
          "offsite_conversion.fb_pixel_purchase",
          "omni_purchase"
        ]);
        const leads = extractAction(actions, ["lead", "onsite_conversion.lead_grouped"]);
        const spend = Number(row.spend) || 0;
        const attr = resolveCampaignAttribution(
          { id: row.campaign_id, name: row.campaign_name, accountId: accId },
          attrRules
        );

        const primaryResults = addPaymentInfo || purchases || leads || 0;

        return {
          id: row.campaign_id,
          name: row.campaign_name,
          status: statusMap[row.campaign_id] || "UNKNOWN",
          accountId: accId,
          accountName: accJson.name || accId,
          budget: budgetMap[row.campaign_id] || 0,
          spend,
          spendWithTax: Math.round(spend * (1 + ppnPct / 100)),
          ppnPct,
          impressions: Number(row.impressions) || 0,
          reach: Number(row.reach) || 0,
          clicks: Number(row.clicks) || 0,
          ctr: Number(row.ctr) || 0,
          cpc: Number(row.cpc) || 0,
          cpm: Number(row.cpm) || 0,
          frequency: Number(row.frequency) || 0,
          roas: extractRoas(row.purchase_roas),
          linkClicks,
          landingPageViews,
          addPaymentInfo,
          addToCart,
          purchases,
          leads,
          conversions: primaryResults,
          costPerResult: primaryResults > 0 ? spend / primaryResults : null,
          lpvRatio: linkClicks > 0 ? (landingPageViews / linkClicks) * 100 : null,
          convRatio: landingPageViews > 0 ? (primaryResults / landingPageViews) * 100 : null,
          targetChannel: attr.target_channel,
          placementDetail: attr.placement_detail,
          adsets: adsetsMap[row.campaign_id] || [],
          rawActions: actions
        };
      });

      (campJson.data || []).forEach((c) => {
        if (!merged.find((m) => m.id === c.id)) {
          const attr = resolveCampaignAttribution(
            { id: c.id, name: c.name, accountId: accId },
            attrRules
          );
          merged.push({
            id: c.id,
            name: c.name,
            status: c.effective_status || c.status,
            accountId: accId,
            accountName: accJson.name || accId,
            budget: budgetMap[c.id] || 0,
            spend: 0,
            spendWithTax: 0,
            ppnPct,
            impressions: 0,
            reach: 0,
            clicks: 0,
            ctr: 0,
            cpc: 0,
            cpm: 0,
            frequency: 0,
            roas: null,
            linkClicks: 0,
            landingPageViews: 0,
            addPaymentInfo: 0,
            addToCart: 0,
            purchases: 0,
            leads: 0,
            conversions: 0,
            costPerResult: null,
            lpvRatio: null,
            convRatio: null,
            targetChannel: attr.target_channel,
            placementDetail: attr.placement_detail,
            adsets: adsetsMap[c.id] || [],
            rawActions: []
          });
        }
      });

      return {
        accountInfo: {
          id: accId,
          name: accJson.name || accId,
          currency: accJson.currency || "IDR",
          timezone_name: accJson.timezone_name || "Asia/Jakarta"
        },
        billing: {
          id: accId,
          name: accJson.name || accId,
          currency: accJson.currency || "IDR",
          spendSiklus,
          spendSiklusWithTax: Math.round(spendSiklus * (1 + ppnPct / 100)),
          estimasiTagihan,
          sudahDibayar,
          tanggalSiklus: billingDates,
          threshold: BILLING_THRESHOLD
        },
        campaigns: merged
      };
    })
  );

  const allCampaigns = bundles.flatMap((b) => b.campaigns);
  const eventSet = new Set();
  allCampaigns.forEach((c) => (c.rawActions || []).forEach((a) => eventSet.add(a.action_type)));

  return {
    configured: true,
    ppnPct,
    accountsInfo: bundles.map((b) => b.accountInfo),
    billing: bundles.map((b) => b.billing),
    campaigns: allCampaigns,
    availableEvents: Array.from(eventSet).sort()
  };
}

async function fetchDailyChartInsights({ accountIds, days = 30, resultActionType = "add_payment_info" }) {
  const token = getMetaToken();
  if (!token) return { configured: false, dates: [], dailyAgg: {} };

  const apiVer = getApiVersion();
  const safeDays = Math.max(1, Math.min(90, parseInt(days, 10) || 30));
  const untilDate = new Date();
  const sinceDate = new Date();
  sinceDate.setDate(untilDate.getDate() - safeDays);
  const fmt = (d) => d.toISOString().split("T")[0];
  const timeRangeStr = JSON.stringify({ since: fmt(sinceDate), until: fmt(untilDate) });

  let ids = Array.isArray(accountIds) && accountIds.length > 0 ? accountIds : [];
  if (ids.length === 0) {
    const envIds = (process.env.META_DEFAULT_ACCOUNT_IDS || "").split(",").map(cleanAccountId).filter(Boolean);
    ids = envIds;
  }

  const dailyAgg = {};
  for (let i = 0; i <= safeDays; i++) {
    const d = new Date();
    d.setDate(untilDate.getDate() - i);
    dailyAgg[fmt(d)] = { spend: 0, conversions: 0, clicks: 0, impressions: 0, linkClicks: 0, landingPageViews: 0, addPaymentInfo: 0 };
  }

  for (const rawId of ids) {
    const accId = cleanAccountId(rawId);
    const url = `https://graph.facebook.com/${apiVer}/act_${accId}/insights?level=account&time_increment=1&time_range=${encodeURIComponent(timeRangeStr)}&fields=spend,actions,clicks,impressions&limit=100&access_token=${encodeURIComponent(token)}`;
    const res = await fetch(url);
    const json = await res.json();
    if (json.error) throw new Error(json.error.message);

    (json.data || []).forEach((row) => {
      const d = row.date_start;
      if (!dailyAgg[d]) return;
      dailyAgg[d].spend += parseFloat(row.spend || 0);
      dailyAgg[d].clicks += parseInt(row.clicks || 0, 10);
      dailyAgg[d].impressions += parseInt(row.impressions || 0, 10);
      const actions = row.actions || [];
      dailyAgg[d].linkClicks += extractAction(actions, ["link_click"]);
      dailyAgg[d].landingPageViews += extractAction(actions, ["landing_page_view"]);
      dailyAgg[d].addPaymentInfo += extractAction(actions, ["add_payment_info", "offsite_conversion.fb_pixel_add_payment_info"]);
      let convs = 0;
      if (resultActionType === "__auto__") {
        const prio = ["add_payment_info", "purchase", "offsite_conversion.fb_pixel_purchase", "lead"];
        for (const k of prio) {
          const found = actions.find((a) => a.action_type === k);
          if (found) { convs = parseInt(found.value, 10) || 0; break; }
        }
      } else {
        const found = actions.find((a) => a.action_type === resultActionType);
        if (found) convs = parseInt(found.value, 10) || 0;
      }
      dailyAgg[d].conversions += convs;
    });
  }

  return { configured: true, dates: Object.keys(dailyAgg).sort(), dailyAgg };
}

async function toggleMetaEntityStatus({ entityId, newStatus }) {
  const token = getMetaToken();
  if (!token) throw new Error("META_ACCESS_TOKEN belum dikonfigurasi di server.");
  const status = newStatus === "ACTIVE" ? "ACTIVE" : "PAUSED";
  const apiVer = getApiVersion();

  const res = await fetch(
    `https://graph.facebook.com/${apiVer}/${encodeURIComponent(entityId)}?status=${status}&access_token=${encodeURIComponent(token)}`,
    { method: "POST" }
  );
  const json = await res.json();
  if (json.error) throw new Error(json.error.message);
  return { success: true, entityId, status };
}

/**
 * Persists aggregated daily Meta spend map (1 row per date across all selected accounts)
 * and cleans up any legacy per-campaign API_AUTO rows on those dates.
 */
async function upsertAggregatedDailyMetaMap({ dailyMap, cleanedIds, taxPct, defaultChannel = "WHATSAPP", actor }) {
  let syncedCount = 0;
  const skippedManualDates = [];
  const joinedAccIds = cleanedIds.join(",");
  const sortedDates = Array.from(dailyMap.keys()).sort();

  for (const spendDate of sortedDates) {
    const entry = dailyMap.get(spendDate);
    const rawSpend = Math.round(Number(entry.rawSpend || 0));
    if (rawSpend <= 0) continue;

    // S9: Cegah double-counting bila sudah ada input manual META di tanggal yang sama
    const manualExisting = await query(
      `SELECT id FROM ad_spends
       WHERE platform = 'META'
         AND source_type NOT IN ('API_AUTO', 'BANK_ADJUSTMENT')
         AND spend_date <= $1
         AND COALESCE(end_date, spend_date) >= $1
       LIMIT 1`,
      [spendDate]
    );
    if (manualExisting.rows.length > 0) {
      skippedManualDates.push(spendDate);
      continue;
    }

    const taxAmount = Math.round((rawSpend * taxPct) / 100);
    const totalSpend = Math.round(rawSpend + taxAmount);
    const accCount = cleanedIds.length || entry.accountNames.size || 1;
    const accLabel = entry.accountNames.size > 0
      ? Array.from(entry.accountNames).slice(0, 3).join(", ") + (entry.accountNames.size > 3 ? ` +${entry.accountNames.size - 3}` : "")
      : joinedAccIds;
    const summaryTitle = `Total Harian Meta Ads (${accCount} Akun)`;
    const notesText = `Gabungan otomatis akun: ${accLabel}`;

    // Remove legacy per-campaign API_AUTO rows on this date so there is strictly 1 combined daily row
    const legacyRows = await query(
      `SELECT id FROM ad_spends
       WHERE spend_date = $1 AND platform = 'META' AND source_type = 'API_AUTO' AND campaign_id <> 'ALL_SELECTED_ACCOUNTS'`,
      [spendDate]
    );
    if (legacyRows.rows.length > 0) {
      await query(
        `DELETE FROM ad_spends
         WHERE spend_date = $1 AND platform = 'META' AND source_type = 'API_AUTO' AND campaign_id <> 'ALL_SELECTED_ACCOUNTS'`,
        [spendDate]
      );
      for (const old of legacyRows.rows) {
        enqueueMirror({ tabName: "ad_spends", pgTable: "ad_spends", action: "DELETE", recordId: old.id });
      }
    }

    const existing = await query(
      `SELECT * FROM ad_spends
       WHERE spend_date = $1 AND platform = 'META' AND campaign_id = 'ALL_SELECTED_ACCOUNTS' AND source_type = 'API_AUTO'`,
      [spendDate]
    );

    let savedRecord = null;
    let actionType = "CREATE";
    let beforeData = null;

    if (existing.rows.length > 0) {
      beforeData = existing.rows[0];
      actionType = "UPDATE";
      const keepChannel = beforeData.target_channel || defaultChannel;
      const keepPlacement = beforeData.placement_detail || "Gabungan Akun Meta";
      const upd = await query(
        `UPDATE ad_spends
         SET end_date = $1, target_channel = $2, placement_detail = $3, ad_account_id = $4,
             campaign_name = $5, raw_spend = $6, tax_pct = $7, tax_ppn_amount = $8,
             total_spend = $9, notes = $10, updated_at = NOW()
         WHERE id = $11 RETURNING *`,
        [
          spendDate,
          keepChannel,
          keepPlacement,
          joinedAccIds,
          summaryTitle,
          rawSpend,
          taxPct,
          taxAmount,
          totalSpend,
          notesText,
          beforeData.id
        ]
      );
      savedRecord = upd.rows[0];
    } else {
      const newId = crypto.randomUUID();
      const ins = await query(
        `INSERT INTO ad_spends (
          id, spend_date, end_date, platform, target_channel, placement_detail,
          ad_account_id, campaign_id, campaign_name, raw_spend, tax_pct,
          tax_ppn_amount, total_spend, source_type, notes, admin_code
        ) VALUES ($1,$2,$3,'META',$4,$5,$6,'ALL_SELECTED_ACCOUNTS',$7,$8,$9,$10,$11,'API_AUTO',$12,$13)
        RETURNING *`,
        [
          newId,
          spendDate,
          spendDate,
          defaultChannel,
          "Gabungan Akun Meta",
          joinedAccIds,
          summaryTitle,
          rawSpend,
          taxPct,
          taxAmount,
          totalSpend,
          notesText,
          actor?.username || "system"
        ]
      );
      savedRecord = ins.rows[0];
    }

    const auditEntry = await recordAudit(null, {
      actorUsername: actor?.username || "system",
      actorRole: actor?.role || "system",
      actionType: "META_SYNC",
      entityTable: "ad_spends",
      entityId: savedRecord.id,
      changeSummary: `Sync Harian Meta Ads (${spendDate}, ${accCount} akun): Rp${totalSpend.toLocaleString("id-ID")}`,
      beforeData,
      afterData: savedRecord
    });

    enqueueMirror({
      tabName: "ad_spends",
      pgTable: "ad_spends",
      action: actionType,
      recordId: savedRecord.id,
      record: savedRecord,
      auditEntry
    });

    syncedCount += 1;
  }

  return { syncedCount, skippedManualDates, taxPct };
}

/**
 * Syncs combined daily Meta Ads spend (+ PPN 11%) across ALL selected accounts
 * as 1 row per day (instead of per campaign) into PostgreSQL `ad_spends` & Google Sheets.
 */
async function syncMetaSpendToDatabase({ accountIds, since, until, actor }) {
  const token = getMetaToken();
  if (!token) {
    throw new Error("META_ACCESS_TOKEN belum diisi di .env server.");
  }

  const settings = await getSettingsMap();
  const attrRules = settings.ad_tax_and_attribution || {};
  const taxPct = Number(attrRules.meta_ppn_pct ?? 11);
  const defaultChannel = attrRules.default_meta_channel || "WHATSAPP";
  const apiVer = getApiVersion();

  let ids = Array.isArray(accountIds) && accountIds.length > 0 ? accountIds : [];
  if (ids.length === 0) {
    const disc = await fetchAdAccounts({ since, until });
    ids = disc.accounts.filter((a) => a.periodSpend > 0).map((a) => a.cleanId);
  }
  const cleanedIds = Array.from(new Set(ids.map(cleanAccountId).filter(Boolean)));
  const timeRange = JSON.stringify({ since, until });
  const dailyMap = new Map(); // YYYY-MM-DD -> { rawSpend, accountNames: Set }

  await Promise.all(
    cleanedIds.map(async (accId) => {
      const url = `https://graph.facebook.com/${apiVer}/act_${accId}/insights?level=account&time_increment=1&time_range=${encodeURIComponent(timeRange)}&fields=account_id,account_name,spend,date_start,date_stop&limit=500&access_token=${encodeURIComponent(token)}`;
      const res = await fetch(url);
      const json = await res.json();
      if (json.error) throw new Error(`[act_${accId}] ${json.error.message}`);

      for (const row of json.data || []) {
        const spendVal = Number(row.spend) || 0;
        if (spendVal <= 0 || !row.date_start) continue;
        if (!dailyMap.has(row.date_start)) {
          dailyMap.set(row.date_start, { rawSpend: 0, accountNames: new Set() });
        }
        const bucket = dailyMap.get(row.date_start);
        bucket.rawSpend += spendVal;
        bucket.accountNames.add(row.account_name || `act_${accId}`);
      }
    })
  );

  const out = await upsertAggregatedDailyMetaMap({
    dailyMap,
    cleanedIds,
    taxPct,
    defaultChannel,
    actor
  });

  return { syncedCount: out.syncedCount, since, until, taxPct, accountsCount: cleanedIds.length };
}

module.exports = {
  fetchAdAccounts,
  fetchLiveMetaBundle,
  fetchDailyChartInsights,
  toggleMetaEntityStatus,
  syncMetaSpendToDatabase,
  upsertAggregatedDailyMetaMap,
  resolveCampaignAttribution
};
