/**
 * Inventory → Accounting automatic sync (closing stock + optional fixed assets).
 * Company isolation: trust_general → GTC, trust_factory → FACTORY (never mixed).
 */

const {
  AccountingClient,
  isAccountingConfigured,
  inventoryCompanyToAccounting,
  getAccountingBaseUrl,
} = require("./accountingClient");

const SOURCE_SYSTEM = "inventory_app";

function emptyCompanySyncStatus() {
  return {
    closingStock: {
      status: "idle", // idle | connected | failed | skipped
      lastRunAt: null,
      lastSuccessAt: null,
      periodMonth: null,
      lineCount: 0,
      message: "",
      accountingStatus: null,
    },
    fixedAssets: {
      status: "idle",
      lastRunAt: null,
      lastSuccessAt: null,
      assetCount: 0,
      message: "",
    },
  };
}

function createDefaultAccountingSyncState() {
  return {
    enabled: true,
    GTC: emptyCompanySyncStatus(),
    FACTORY: emptyCompanySyncStatus(),
    lastSchedulerRunAt: null,
  };
}

function normalizeAccountingSyncState(raw) {
  const base = createDefaultAccountingSyncState();
  if (!raw || typeof raw !== "object") return base;
  if (typeof raw.enabled === "boolean") base.enabled = raw.enabled;
  if (typeof raw.lastSchedulerRunAt === "string") base.lastSchedulerRunAt = raw.lastSchedulerRunAt;
  for (const company of ["GTC", "FACTORY"]) {
    const src = raw[company];
    if (!src || typeof src !== "object") continue;
    if (src.closingStock && typeof src.closingStock === "object") {
      base[company].closingStock = { ...base[company].closingStock, ...src.closingStock };
    }
    if (src.fixedAssets && typeof src.fixedAssets === "object") {
      base[company].fixedAssets = { ...base[company].fixedAssets, ...src.fixedAssets };
    }
  }
  return base;
}

function formatPeriodMonth(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function formatAsOfDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function lastDayOfMonth(year, monthIndex0) {
  return new Date(year, monthIndex0 + 1, 0);
}

function periodMonthToAsOfDate(periodMonth, today = new Date()) {
  const m = String(periodMonth || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return formatAsOfDate(today);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const last = lastDayOfMonth(year, month - 1);
  const todayStr = formatAsOfDate(today);
  const lastStr = formatAsOfDate(last);
  // Within the open month, snapshot as of today; for closed months use month-end.
  const currentPeriod = formatPeriodMonth(today);
  if (periodMonth === currentPeriod && todayStr < lastStr) return todayStr;
  return lastStr;
}

function roundMoney(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  return Math.round(x * 1000) / 1000;
}

/**
 * Build closing-stock lines for one inventory company (already bound).
 */
function buildClosingStockLines({ companyId, factoryItems, factoryStockIns, factoryStockOuts, stockAvailability, computeFactoryCurrentStock }) {
  if (companyId === "trust_factory") {
    return (factoryItems || []).map((item) => {
      const qty = Math.max(0, Number(computeFactoryCurrentStock(item.itemCode) || 0));
      const unitCost = roundMoney(item.unitCost || 0);
      const value = roundMoney(qty * unitCost);
      return {
        externalItemKey: String(item.itemCode || item.id || "").trim(),
        itemName: String(item.description || item.itemCode || "").trim(),
        qty,
        unitCost,
        value,
        warehouse: String(item.storageLocation || "").trim() || undefined,
      };
    }).filter((l) => l.externalItemKey);
  }

  // GTC (trust_general): aggregate physical unit rows by part number (qty only; no unit cost in inventory).
  const byKey = new Map();
  for (const row of stockAvailability || []) {
    const key = String(row.partNumber || "").trim() || String(row.id || "").trim();
    if (!key) continue;
    const name = String(row.partDescription || row.partNumber || key).trim();
    const warehouse = String(row.storageLocation || "").trim();
    const prev = byKey.get(key) || {
      externalItemKey: key,
      itemName: name,
      qty: 0,
      unitCost: 0,
      value: 0,
      warehouse: warehouse || undefined,
      _warehouses: new Set(),
    };
    prev.qty += 1;
    if (!prev.itemName && name) prev.itemName = name;
    if (warehouse) prev._warehouses.add(warehouse);
    byKey.set(key, prev);
  }
  return [...byKey.values()].map((l) => {
    const warehouses = l._warehouses ? [...l._warehouses] : [];
    delete l._warehouses;
    return {
      externalItemKey: l.externalItemKey,
      itemName: l.itemName,
      qty: roundMoney(l.qty),
      unitCost: 0,
      value: 0,
      warehouse: warehouses.length === 1 ? warehouses[0] : warehouses.length > 1 ? "MULTI" : undefined,
    };
  });
}

function buildFixedAssetLines(equipment) {
  return (equipment || [])
    .filter((e) => e && e.id)
    .map((e) => {
      const status = String(e.status || "").toLowerCase();
      const active = status !== "decommissioned";
      const acquisitionCost = roundMoney(e.acquisitionCost != null ? e.acquisitionCost : e.purchaseCost || 0);
      const salvageValue = roundMoney(e.salvageValue || 0);
      const usefulLifeMonths = Number(e.usefulLifeMonths || 60) || 60;
      const startDate = String(e.commissionDate || e.startDate || "").trim() || formatAsOfDate();
      return {
        externalAssetKey: String(e.serialNumber || e.id).trim(),
        name: String(e.name || e.type || e.id).trim(),
        category: String(e.type || "").trim(),
        acquisitionCost,
        salvageValue,
        usefulLifeMonths,
        depreciationRateAnnual: e.depreciationRateAnnual != null ? Number(e.depreciationRateAnnual) : null,
        startDate,
        active,
        assetHorizon: String(e.assetHorizon || "").trim(),
      };
    })
    .filter((a) => a.externalAssetKey && a.name);
}

function createAccountingSyncController(deps) {
  const {
    bindCompanyData,
    getActiveCompanyId,
    getFactoryItems,
    getFactoryStockIns,
    getFactoryStockOuts,
    getStockAvailability,
    getEquipment,
    computeFactoryCurrentStock,
    getSyncState,
    setSyncState,
    persistData,
  } = deps;

  const client = new AccountingClient();

  function patchCompanyStatus(accountingCompany, section, patch) {
    const state = normalizeAccountingSyncState(getSyncState());
    state[accountingCompany] = state[accountingCompany] || emptyCompanySyncStatus();
    state[accountingCompany][section] = {
      ...state[accountingCompany][section],
      ...patch,
    };
    setSyncState(state);
    if (typeof persistData === "function") persistData();
    return state;
  }

  async function syncClosingStockToAccounting(inventoryCompanyId, periodMonth, options = {}) {
    const accountingCompany = inventoryCompanyToAccounting(inventoryCompanyId);
    const period = String(periodMonth || formatPeriodMonth()).trim();
    if (!/^\d{4}-\d{2}$/.test(period)) {
      throw new Error(`periodMonth must be YYYY-MM (got "${periodMonth}").`);
    }
    const asOfDate = options.asOfDate || periodMonthToAsOfDate(period);
    const nowIso = new Date().toISOString();

    if (!isAccountingConfigured()) {
      patchCompanyStatus(accountingCompany, "closingStock", {
        status: "skipped",
        lastRunAt: nowIso,
        periodMonth: period,
        message: "Accounting sync not configured (set ACCOUNTING_API_BASE_URL + token/login).",
      });
      return { success: false, skipped: true, company: accountingCompany, periodMonth: period };
    }

    const prev = getActiveCompanyId();
    try {
      bindCompanyData(inventoryCompanyId);
      const lines = buildClosingStockLines({
        companyId: inventoryCompanyId,
        factoryItems: getFactoryItems(),
        factoryStockIns: getFactoryStockIns(),
        factoryStockOuts: getFactoryStockOuts(),
        stockAvailability: getStockAvailability(),
        computeFactoryCurrentStock,
      }).map((l) => {
        const out = { ...l };
        if (!out.warehouse) delete out.warehouse;
        return out;
      });

      const payload = {
        periodMonth: period,
        asOfDate,
        sourceSystem: SOURCE_SYSTEM,
        notes: options.notes || "Auto sync from Inventory App",
        lines,
      };

      console.log(
        `[accounting] Pushing closing stock ${accountingCompany} period=${period} asOf=${asOfDate} lines=${lines.length}`
      );
      await client.postClosingStock(accountingCompany, payload);

      let accountingStatus = null;
      try {
        accountingStatus = await client.getStatus(accountingCompany);
      } catch (statusErr) {
        console.warn(`[accounting] status check failed for ${accountingCompany}:`, statusErr.message || statusErr);
      }

      patchCompanyStatus(accountingCompany, "closingStock", {
        status: "connected",
        lastRunAt: nowIso,
        lastSuccessAt: nowIso,
        periodMonth: period,
        lineCount: lines.length,
        message: `Synced ${lines.length} line(s) for ${period}.`,
        accountingStatus,
      });

      console.log(`[accounting] Closing stock OK ${accountingCompany} ${period} (${lines.length} lines)`);
      return {
        success: true,
        company: accountingCompany,
        periodMonth: period,
        asOfDate,
        lineCount: lines.length,
        accountingStatus,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      patchCompanyStatus(accountingCompany, "closingStock", {
        status: "failed",
        lastRunAt: nowIso,
        periodMonth: period,
        message,
      });
      console.error(`[accounting] Closing stock FAILED ${accountingCompany} ${period}:`, message);
      return { success: false, company: accountingCompany, periodMonth: period, error: message };
    } finally {
      bindCompanyData(prev);
    }
  }

  async function syncFixedAssetsToAccounting(inventoryCompanyId) {
    const accountingCompany = inventoryCompanyToAccounting(inventoryCompanyId);
    const nowIso = new Date().toISOString();
    const syncAssets =
      String(process.env.ACCOUNTING_SYNC_FIXED_ASSETS || "true").trim().toLowerCase() !== "false";

    if (!syncAssets) {
      patchCompanyStatus(accountingCompany, "fixedAssets", {
        status: "skipped",
        lastRunAt: nowIso,
        message: "Fixed-asset sync disabled (ACCOUNTING_SYNC_FIXED_ASSETS=false).",
      });
      return { success: false, skipped: true, company: accountingCompany };
    }

    if (!isAccountingConfigured()) {
      patchCompanyStatus(accountingCompany, "fixedAssets", {
        status: "skipped",
        lastRunAt: nowIso,
        message: "Accounting sync not configured.",
      });
      return { success: false, skipped: true, company: accountingCompany };
    }

    const prev = getActiveCompanyId();
    try {
      bindCompanyData(inventoryCompanyId);
      const assets = buildFixedAssetLines(getEquipment());
      const payload = { assets };
      console.log(`[accounting] Pushing fixed assets ${accountingCompany} count=${assets.length}`);
      await client.postFixedAssets(accountingCompany, payload);
      patchCompanyStatus(accountingCompany, "fixedAssets", {
        status: "connected",
        lastRunAt: nowIso,
        lastSuccessAt: nowIso,
        assetCount: assets.length,
        message: `Synced ${assets.length} asset(s).`,
      });
      console.log(`[accounting] Fixed assets OK ${accountingCompany} (${assets.length})`);
      return { success: true, company: accountingCompany, assetCount: assets.length };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      patchCompanyStatus(accountingCompany, "fixedAssets", {
        status: "failed",
        lastRunAt: nowIso,
        message,
      });
      console.error(`[accounting] Fixed assets FAILED ${accountingCompany}:`, message);
      return { success: false, company: accountingCompany, error: message };
    } finally {
      bindCompanyData(prev);
    }
  }

  function periodsToSync(today = new Date()) {
    const current = formatPeriodMonth(today);
    const periods = [current];
    // Early in the month, also finalize previous month closing stock.
    if (today.getDate() <= 3) {
      const prev = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      periods.push(formatPeriodMonth(prev));
    }
    return [...new Set(periods)];
  }

  async function runScheduledAccountingSync() {
    const state = normalizeAccountingSyncState(getSyncState());
    state.lastSchedulerRunAt = new Date().toISOString();
    setSyncState(state);
    if (typeof persistData === "function") persistData();

    if (!isAccountingConfigured()) {
      console.log("[accounting] Scheduler skipped — ACCOUNTING_API_BASE_URL / auth not configured.");
      return { skipped: true, reason: "not_configured" };
    }
    if (state.enabled === false) {
      console.log("[accounting] Scheduler skipped — sync disabled in app state.");
      return { skipped: true, reason: "disabled" };
    }

    const results = { closingStock: [], fixedAssets: [] };
    const pairs = [
      { inventoryCompanyId: "trust_general", accounting: "GTC" },
      { inventoryCompanyId: "trust_factory", accounting: "FACTORY" },
    ];

    for (const { inventoryCompanyId } of pairs) {
      for (const period of periodsToSync()) {
        // eslint-disable-next-line no-await-in-loop
        results.closingStock.push(await syncClosingStockToAccounting(inventoryCompanyId, period));
      }
      // eslint-disable-next-line no-await-in-loop
      results.fixedAssets.push(await syncFixedAssetsToAccounting(inventoryCompanyId));
    }

    return { skipped: false, results };
  }

  function getPublicStatus() {
    const state = normalizeAccountingSyncState(getSyncState());
    return {
      configured: isAccountingConfigured(),
      baseUrlConfigured: Boolean(getAccountingBaseUrl()),
      enabled: state.enabled !== false,
      lastSchedulerRunAt: state.lastSchedulerRunAt,
      companies: {
        GTC: state.GTC,
        FACTORY: state.FACTORY,
      },
    };
  }

  return {
    client,
    syncClosingStockToAccounting,
    syncFixedAssetsToAccounting,
    runScheduledAccountingSync,
    getPublicStatus,
    periodsToSync,
    formatPeriodMonth,
    normalizeAccountingSyncState,
    createDefaultAccountingSyncState,
  };
}

module.exports = {
  createAccountingSyncController,
  createDefaultAccountingSyncState,
  normalizeAccountingSyncState,
  buildClosingStockLines,
  buildFixedAssetLines,
  formatPeriodMonth,
  formatAsOfDate,
  SOURCE_SYSTEM,
};
