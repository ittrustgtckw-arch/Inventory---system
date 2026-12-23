import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import alertsHeadingIcon from "../../alert dash.png";
import { useAuth } from "../auth";
import { getAuthToken } from "../utils/authToken";
import { downloadExcel } from "../utils/excel";
import { StatCardDateFilter } from "../components/StatCardDateFilter";
import { useDateFilterCalendar } from "../hooks/useDateFilterCalendar";
import { formatIsoDateForLocale, normalizeDateKey } from "../utils/dateFilter";
import { openFiltersInView, openTableInView } from "../utils/statCardUi";
import { StatCardIconButton } from "../components/StatCardIconButton";

interface AlertItem {
  type: string;
  severity: string;
  entityType: string;
  entityId: string;
  entityName: string;
  dueDate: string;
  message: string;
}

type SeverityFilter = "all" | "high" | "medium";
type SortKey = "dueDate" | "severity" | "type";
type SortDir = "asc" | "desc";

function safeLower(v: unknown) {
  return String(v ?? "").toLowerCase();
}

function dueDateClass(dueDate: string) {
  const d = String(dueDate || "").trim();
  if (!d) return "alert-due-neutral";
  const today = new Date().toISOString().slice(0, 10);
  if (d < today) return "alert-due-overdue";

  const in7 = new Date();
  in7.setDate(in7.getDate() + 7);
  const in7Str = in7.toISOString().slice(0, 10);
  if (d <= in7Str) return "alert-due-soon";

  return "alert-due-upcoming";
}

function translateAlertType(t: (k: string) => string, rawType: string) {
  const v = String(rawType || "").toLowerCase();
  if (v.includes("warranty")) return t("alertsPage.typeWarranty");
  if (v.includes("inspection")) return t("alertsPage.typeInspection");
  if (v.includes("maintenance")) return t("alertsPage.typeMaintenance");
  if (v.includes("delivery")) return t("alertsPage.typeDelivery");
  if (v.includes("stock")) return t("alertsPage.typeStock");
  return rawType;
}

function translateAlertMessage(t: (k: string, o?: any) => string, msg: string) {
  const text = String(msg || "");
  if (!text) return text;
  const patterns: Array<[RegExp, (m: RegExpMatchArray) => string]> = [
    [/^Warranty expires for (.+) \((.+)\)\.?$/i, (m) => t("alertsPage.msgWarrantyExpires", { name: m[1], type: m[2] })],
    [/^Warranty expired for (.+) \((.+)\)\.?$/i, (m) => t("alertsPage.msgWarrantyExpired", { name: m[1], type: m[2] })],
    [/^Inspection due for (.+) \((.+)\)\.?$/i, (m) => t("alertsPage.msgInspectionDue", { name: m[1], type: m[2] })],
    [/^Inspection overdue for (.+) \((.+)\)\.?$/i, (m) => t("alertsPage.msgInspectionOverdue", { name: m[1], type: m[2] })],
    [/^Maintenance due for (.+)\.?$/i, (m) => t("alertsPage.msgMaintenanceDue", { name: m[1] })],
    [/^Maintenance overdue for (.+)\.?$/i, (m) => t("alertsPage.msgMaintenanceOverdue", { name: m[1] })],
    [/^Delivery due for (.+)\.?$/i, (m) => t("alertsPage.msgDeliveryDue", { name: m[1] })],
    [/^Stock level is critical: no items currently in stock\.?$/i, () => t("alertsPage.msgStockCriticalEmpty")],
    [/^Factory stock critical: no items with positive on-hand quantity\.?$/i, () => t("alertsPage.msgFactoryStockCriticalEmpty")],
    [
      /^(\d+) factory item\(s\) at or below minimum stock level\.?$/i,
      (m) => t("alertsPage.msgFactoryReorderSummary", { count: m[1] }),
    ],
    [
      /^Factory stock out for ([A-Z0-9-]+) \((.+)\): on-hand (-?\d+(?:\.\d+)?) (.+)\.?$/i,
      (m) => t("alertsPage.msgFactoryStockOut", { code: m[1], name: m[2], qty: m[3], unit: m[4] }),
    ],
    [/^Stock level is critical for (.+) \(1 item remaining\)\.?$/i, (m) => t("alertsPage.msgStockCriticalOne", { name: m[1] })],
    [/^Stock level is low for (.+) \((\d+) items remaining\)\.?$/i, (m) => t("alertsPage.msgStockLowMany", { name: m[1], count: m[2] })],
  ];
  for (const [rx, mapper] of patterns) {
    const match = text.match(rx);
    if (match) return mapper(match);
  }
  return text;
}

export const Alerts: React.FC = () => {
  const { t, i18n } = useTranslation();
  const uiLang: "en" | "ar" = String(i18n.resolvedLanguage || i18n.language || "en").startsWith("ar") ? "ar" : "en";
  const { role } = useAuth();
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [stockMailTestLoading, setStockMailTestLoading] = useState(false);
  const [stockMailTestMessage, setStockMailTestMessage] = useState<"" | "ok" | "err" | "forbidden">("");
  const [stockMailTestDetail, setStockMailTestDetail] = useState("");
  const [stockMailEnabled, setStockMailEnabled] = useState(true);
  const [stockMailSettingsLoading, setStockMailSettingsLoading] = useState(false);
  const [stockMailToggleMessage, setStockMailToggleMessage] = useState("");
  const [stockMailToggleState, setStockMailToggleState] = useState<"" | "ok" | "err">("");
  const [accountingStatus, setAccountingStatus] = useState<{
    configured?: boolean;
    enabled?: boolean;
    lastSchedulerRunAt?: string | null;
    companies?: Record<
      string,
      {
        closingStock?: {
          status?: string;
          lastRunAt?: string | null;
          lastSuccessAt?: string | null;
          periodMonth?: string | null;
          lineCount?: number;
          message?: string;
        };
        fixedAssets?: {
          status?: string;
          lastRunAt?: string | null;
          lastSuccessAt?: string | null;
          assetCount?: number;
          message?: string;
        };
      }
    >;
  } | null>(null);
  const [accountingSyncLoading, setAccountingSyncLoading] = useState(false);
  const [accountingSyncMessage, setAccountingSyncMessage] = useState("");
  const [accountingSyncState, setAccountingSyncState] = useState<"" | "ok" | "err">("");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [sortKey, setSortKey] = useState<SortKey>("dueDate");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const {
    dateFilter: dueDateFilter,
    setDateFilter: setDueDateFilter,
    calendarOpen: dueDateCalendarOpen,
    setCalendarOpen: setDueDateCalendarOpen,
    wrapRef: dueDateCalendarWrapRef,
  } = useDateFilterCalendar();
  const pageRef = useRef<HTMLDivElement>(null);

  const nearestDueIso = useMemo(() => {
    const keys = alerts.map((a) => normalizeDateKey(String(a.dueDate || ""))).filter(Boolean);
    if (!keys.length) return "";
    return [...keys].sort((a, b) => a.localeCompare(b))[0];
  }, [alerts]);

  const nearestDueIdle = useMemo(
    () => (nearestDueIso ? formatIsoDateForLocale(nearestDueIso, uiLang) : "—"),
    [nearestDueIso, uiLang]
  );

  useEffect(() => {
    fetch("/api/alerts")
      .then((r) => (r.ok ? r.json() : []))
      .then((data) => setAlerts(Array.isArray(data) ? data : []))
      .catch(() => setAlerts([]))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (role !== "manager") return;
    const token = getAuthToken();
    if (!token) return;
    setStockMailSettingsLoading(true);
    fetch("/api/alerts/stock-email/settings", {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data?.success) return;
        setStockMailEnabled(Boolean(data.enabled));
      })
      .finally(() => setStockMailSettingsLoading(false));

    fetch("/api/accounting/sync/status", {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data?.success) return;
        setAccountingStatus(data);
      })
      .catch(() => setAccountingStatus(null));
  }, [role]);

  const runAccountingSyncNow = async () => {
    if (role !== "manager") return;
    const token = getAuthToken();
    if (!token) return;
    setAccountingSyncLoading(true);
    setAccountingSyncMessage("");
    setAccountingSyncState("");
    try {
      const res = await fetch("/api/accounting/sync/run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ company: "all", includeAssets: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        setAccountingSyncState("err");
        const resultErrors = Array.isArray(data?.results)
          ? data.results
              .flatMap((row: { company?: string; closingStock?: { error?: string; success?: boolean }; fixedAssets?: { error?: string; success?: boolean } | null }) => {
                const parts: string[] = [];
                if (row?.closingStock && row.closingStock.success === false && row.closingStock.error) {
                  parts.push(`${row.company || "Company"} closing stock: ${row.closingStock.error}`);
                }
                if (row?.fixedAssets && row.fixedAssets.success === false && row.fixedAssets.error) {
                  parts.push(`${row.company || "Company"} fixed assets: ${row.fixedAssets.error}`);
                }
                return parts;
              })
              .filter(Boolean)
          : [];
        setAccountingSyncMessage(
          typeof data?.message === "string" && data.message.trim()
            ? data.message
            : resultErrors.length
              ? resultErrors.join(" | ")
              : `Accounting sync failed (HTTP ${res.status}).`
        );
        if (data?.status) setAccountingStatus(data.status);
        return;
      }
      setAccountingSyncState("ok");
      setAccountingSyncMessage("Accounting sync completed for GTC and FACTORY.");
      if (data?.status) setAccountingStatus(data.status);
    } catch {
      setAccountingSyncState("err");
      setAccountingSyncMessage("Network error while syncing to Accounting.");
    } finally {
      setAccountingSyncLoading(false);
    }
  };

  const accountingStatusLabel = (status?: string) => {
    const s = String(status || "idle").toLowerCase();
    if (s === "connected") return "Connected";
    if (s === "failed") return "Failed";
    if (s === "skipped") return "Skipped";
    return "Awaiting sync";
  };

  const accountingStatusClass = (status?: string) => {
    const s = String(status || "idle").toLowerCase();
    if (s === "connected") return "text-success";
    if (s === "failed") return "text-danger";
    if (s === "skipped") return "text-muted";
    return "text-warning";
  };

  const filteredSorted = useMemo(() => {
    const q = safeLower(query).trim();
    const filtered = alerts.filter((a) => {
      const sev = String(a.severity || "").toLowerCase();
      const sevOk = severityFilter === "all" ? true : sev === severityFilter;
      if (!sevOk) return false;
      if (dueDateFilter) {
        const dayKey = normalizeDateKey(String(a.dueDate || ""));
        if (dayKey !== dueDateFilter) return false;
      }
      if (!q) return true;
      const hay = [a.type, a.severity, a.entityType, a.entityName, a.dueDate, a.message].map(safeLower);
      return hay.some((h) => h.includes(q));
    });

    const dirMult = sortDir === "asc" ? 1 : -1;
    const severityRank = (s: string) => (String(s).toLowerCase() === "high" ? 2 : 1);
    const sorted = [...filtered].sort((a, b) => {
      if (sortKey === "dueDate") return String(a.dueDate || "").localeCompare(String(b.dueDate || "")) * dirMult;
      if (sortKey === "type") return safeLower(a.type).localeCompare(safeLower(b.type)) * dirMult;
      return (severityRank(a.severity) - severityRank(b.severity)) * dirMult;
    });

    return sorted;
  }, [alerts, dueDateFilter, query, severityFilter, sortDir, sortKey]);

  const stats = useMemo(() => {
    const total = alerts.length;
    const shown = filteredSorted.length;
    const high = alerts.filter((a) => String(a.severity || "").toLowerCase() === "high").length;
    const medium = alerts.filter((a) => String(a.severity || "").toLowerCase() !== "high").length;
    return { total, shown, high, medium };
  }, [alerts, filteredSorted.length]);

  const toggleSort = (key: SortKey) => {
    if (sortKey !== key) {
      setSortKey(key);
      setSortDir("asc");
      return;
    }
    setSortDir((d) => (d === "asc" ? "desc" : "asc"));
  };

  const sortIcon = (key: SortKey) => {
    if (sortKey !== key) return <i className="bi bi-arrow-down-up ms-1 opacity-50" />;
    return sortDir === "asc" ? <i className="bi bi-sort-down ms-1" /> : <i className="bi bi-sort-up ms-1" />;
  };

  const severityLabel = (value: string) => {
    const v = String(value || "").toLowerCase();
    return v === "high" ? t("alertsPage.high") : t("alertsPage.medium");
  };

  const sendStockMailTest = async () => {
    if (role !== "manager") {
      setStockMailTestMessage("forbidden");
      return;
    }
    const token = getAuthToken();
    if (!token) {
      setStockMailTestMessage("err");
      return;
    }
    setStockMailTestMessage("");
    setStockMailTestDetail("");
    setStockMailTestLoading(true);
    try {
      const res = await fetch("/api/alerts/stock-email/test", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      let data: { message?: string; detail?: string } = {};
      const ct = res.headers.get("content-type");
      if (ct?.includes("application/json")) {
        try {
          data = await res.json();
        } catch {
          /* ignore */
        }
      }
      if (res.status === 403) {
        setStockMailTestMessage("forbidden");
      } else if (res.ok) {
        setStockMailTestMessage("ok");
        if (typeof data.message === "string" && data.message.trim()) setStockMailTestDetail(data.message.trim());
      } else {
        setStockMailTestMessage("err");
        const parts = [data.message, data.detail].filter((s): s is string => typeof s === "string" && s.trim().length > 0);
        setStockMailTestDetail(parts.length ? parts.join(" — ") : t("alertsPage.sendStockMailErrGeneric"));
      }
    } catch {
      setStockMailTestMessage("err");
      setStockMailTestDetail(t("alertsPage.sendStockMailNetworkErr"));
    } finally {
      setStockMailTestLoading(false);
    }
  };

  const toggleStockMailEnabled = async () => {
    if (role !== "manager") return;
    const token = getAuthToken();
    if (!token) return;
    setStockMailToggleMessage("");
    setStockMailToggleState("");
    setStockMailSettingsLoading(true);
    const next = !stockMailEnabled;
    try {
      const res = await fetch("/api/alerts/stock-email/settings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ enabled: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        if (res.status === 404) {
          setStockMailToggleMessage("Server is missing stock alert settings API. Deploy latest backend.");
        } else if (res.status === 401) {
          setStockMailToggleMessage("Session expired. Please log in again.");
        } else if (res.status === 403) {
          setStockMailToggleMessage("Manager access required.");
        } else {
          const apiMsg = typeof data?.message === "string" ? data.message : "";
          setStockMailToggleMessage(apiMsg || `Could not update stock alert auto mail setting (HTTP ${res.status}).`);
        }
        setStockMailToggleState("err");
        return;
      }
      setStockMailEnabled(Boolean(data.enabled));
      setStockMailToggleMessage(Boolean(data.enabled) ? "Stock alert auto mail activated." : "Stock alert auto mail deactivated.");
      setStockMailToggleState("ok");
    } catch {
      setStockMailToggleMessage("Could not update stock alert auto mail setting.");
      setStockMailToggleState("err");
    } finally {
      setStockMailSettingsLoading(false);
    }
  };

  const handleExportExcel = () => {
    if (filteredSorted.length === 0) return;
    const rows = filteredSorted.map((a) => ({
      Severity: a.severity,
      Type: a.type,
      "Entity type": a.entityType,
      "Entity name": a.entityName,
      "Due date": a.dueDate,
      Message: a.message,
    }));
    downloadExcel(`alerts-${new Date().toISOString().slice(0, 10)}`, rows);
  };

  return (
    <div className="page page-alerts" ref={pageRef}>
      <div className="page-header">
        <div>
          <div className="stock-heading">
            <img src={alertsHeadingIcon} alt="" className="stock-heading-icon" aria-hidden="true" />
            <h1>{t("alertsPage.title")}</h1>
          </div>
        </div>
        <div className="stock-header-actions">
          {role === "manager" ? (
            <button
              type="button"
              className={`ghost-button stock-export-btn ${stockMailEnabled ? "btn-outline-success" : "btn-outline-secondary"}`}
              onClick={() => void toggleStockMailEnabled()}
              disabled={stockMailSettingsLoading}
              title={stockMailEnabled ? "Deactivate auto stock alert mail" : "Activate auto stock alert mail"}
            >
              <i className={`bi ${stockMailEnabled ? "bi-toggle-on text-success" : "bi-toggle-off"} me-1`} />
              {stockMailEnabled ? "Auto mail ON" : "Auto mail OFF"}
            </button>
          ) : null}
          {role === "manager" ? (
            <button
              type="button"
              className="ghost-button stock-export-btn"
              onClick={() => void sendStockMailTest()}
              disabled={stockMailTestLoading || !stockMailEnabled}
              title={t("alertsPage.sendStockMailTest")}
            >
              <i className="bi bi-envelope-paper me-1" />
              {stockMailTestLoading ? t("alertsPage.sendStockMailSending") : t("alertsPage.sendStockMailTest")}
            </button>
          ) : null}
          <button
            type="button"
            className="ghost-button stock-export-btn"
            onClick={handleExportExcel}
            disabled={filteredSorted.length === 0}
            title={t("alertsPage.exportExcel")}
          >
            <i className="bi bi-file-earmark-spreadsheet me-1" />
            {t("alertsPage.exportExcel")}
          </button>
        </div>
      </div>
      {stockMailTestMessage === "ok" ? (
        <div className="alert alert-success border-0 shadow-sm rounded-3 py-2 mb-3" role="status">
          <div>{t("alertsPage.sendStockMailOk")}</div>
          {stockMailTestDetail ? <div className="small mt-1 opacity-90">{stockMailTestDetail}</div> : null}
        </div>
      ) : null}
      {stockMailTestMessage === "err" ? (
        <div className="alert alert-danger border-0 shadow-sm rounded-3 py-2 mb-3" role="alert">
          <div>{t("alertsPage.sendStockMailErr")}</div>
          {stockMailTestDetail ? <div className="small mt-1">{stockMailTestDetail}</div> : null}
        </div>
      ) : null}
      {stockMailTestMessage === "forbidden" ? (
        <div className="alert alert-warning border-0 shadow-sm rounded-3 py-2 mb-3" role="alert">
          {t("alertsPage.sendStockMailForbidden")}
        </div>
      ) : null}
      {stockMailToggleMessage ? (
        <div
          className={`alert ${stockMailToggleState === "err" ? "alert-danger" : "alert-success"} border-0 shadow-sm rounded-3 py-2 mb-3`}
          role={stockMailToggleState === "err" ? "alert" : "status"}
        >
          {stockMailToggleMessage}
        </div>
      ) : null}

      {role === "manager" ? (
        <div className="card border-0 shadow-sm mb-3 accounting-sync-panel">
          <div className="card-body py-3">
            <div className="d-flex flex-wrap align-items-start justify-content-between gap-2 mb-2">
              <div>
                <h2 className="h6 mb-1">TRUST Accounting sync</h2>
                <p className="text-muted small mb-0">
                  Automatic nightly push of closing stock (and equipment masters) to Accounting for GTC and FACTORY.
                  Accountants do not need to capture closing stock manually.
                </p>
              </div>
              <button
                type="button"
                className="ghost-button stock-export-btn"
                onClick={() => void runAccountingSyncNow()}
                disabled={accountingSyncLoading || accountingStatus?.configured === false}
                title="Run closing-stock + fixed-assets sync now"
              >
                <i className="bi bi-cloud-upload me-1" />
                {accountingSyncLoading ? "Syncing…" : "Sync now"}
              </button>
            </div>
            {accountingStatus?.configured === false ? (
              <div className="alert alert-warning py-2 small mb-2">
                Not configured. Set <code>ACCOUNTING_API_BASE_URL</code> and <code>ACCOUNTING_API_TOKEN</code> on the API service.
              </div>
            ) : null}
            {accountingSyncMessage ? (
              <div
                className={`alert ${accountingSyncState === "err" ? "alert-danger" : "alert-success"} py-2 small mb-2`}
                role={accountingSyncState === "err" ? "alert" : "status"}
              >
                {accountingSyncMessage}
              </div>
            ) : null}
            <div className="small text-muted mb-2">
              Last scheduler run:{" "}
              {accountingStatus?.lastSchedulerRunAt
                ? String(accountingStatus.lastSchedulerRunAt).replace("T", " ").slice(0, 19)
                : "—"}
            </div>
            <div className="row g-2">
              {(["GTC", "FACTORY"] as const).map((company) => {
                const row = accountingStatus?.companies?.[company];
                const closing = row?.closingStock;
                const assets = row?.fixedAssets;
                return (
                  <div className="col-md-6" key={company}>
                    <div className="border rounded-3 p-2 h-100 bg-light">
                      <div className="fw-semibold mb-1">{company}</div>
                      <div>
                        Closing stock:{" "}
                        <span className={accountingStatusClass(closing?.status)}>{accountingStatusLabel(closing?.status)}</span>
                        {closing?.periodMonth ? ` · ${closing.periodMonth}` : ""}
                        {typeof closing?.lineCount === "number" ? ` · ${closing.lineCount} lines` : ""}
                      </div>
                      <div className="text-muted">
                        Last success:{" "}
                        {closing?.lastSuccessAt
                          ? String(closing.lastSuccessAt).replace("T", " ").slice(0, 19)
                          : "—"}
                      </div>
                      {closing?.message ? <div className="text-muted">{closing.message}</div> : null}
                      <div className="mt-1">
                        Fixed assets:{" "}
                        <span className={accountingStatusClass(assets?.status)}>{accountingStatusLabel(assets?.status)}</span>
                        {typeof assets?.assetCount === "number" ? ` · ${assets.assetCount}` : ""}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {loading && <p className="text-muted">{t("common.loading")}</p>}

      <div className="stock-stats">
        <div className="stock-stat-card stat-total">
          <div className="stock-stat-title">{t("alertsPage.totalAlerts")}</div>
          <div className="stock-stat-value">{stats.total}</div>
          <div className="stock-stat-sub">{t("alertsPage.upcomingOverdue")}</div>
          <StatCardIconButton
            tone="total"
            iconClass="bi bi-bell"
            ariaLabel={t("common.statIconViewResults")}
            onClick={() => openTableInView(pageRef.current)}
          />
        </div>
        <div className="stock-stat-card stat-shown">
          <div className="stock-stat-title">{t("alertsPage.showing")}</div>
          <div className="stock-stat-value">{stats.shown}</div>
          <div className="stock-stat-sub">{t("alertsPage.basedOnFilters")}</div>
          <StatCardIconButton
            tone="shown"
            iconClass="bi bi-funnel"
            ariaLabel={t("common.statIconOpenFilters")}
            onClick={() => openFiltersInView(pageRef.current)}
          />
        </div>
        <div className="stock-stat-card stat-locations">
          <div className="stock-stat-title">{t("alertsPage.high")}</div>
          <div className="stock-stat-value">{stats.high}</div>
          <div className="stock-stat-sub">{t("alertsPage.highStatSub", { medium: stats.medium })}</div>
          <StatCardIconButton
            tone="locations"
            iconClass="bi bi-exclamation-triangle"
            ariaLabel={t("common.statIconFilterHigh")}
            title={t("common.statIconFilterHigh")}
            onClick={() => {
              setSeverityFilter("high");
              openFiltersInView(pageRef.current);
            }}
          />
        </div>
        <StatCardDateFilter
          wrapRef={dueDateCalendarWrapRef}
          calendarOpen={dueDateCalendarOpen}
          setCalendarOpen={setDueDateCalendarOpen}
          dateFilter={dueDateFilter}
          setDateFilter={setDueDateFilter}
          uiLang={uiLang}
          cardTitle={t("alertsPage.dueDate")}
          idleValue={nearestDueIdle}
          labels={{
            pickAria: t("alertsPage.pickDueDateAria"),
            clearChip: t("stockPage.clearDateFilter"),
            popoverClear: t("stockPage.calendarClear"),
            today: t("stockPage.calendarToday"),
            dialogAria: t("alertsPage.dueDateCalendarDialogAria"),
            filteredSub: t("common.dateFilterListActive"),
            defaultSub: t("alertsPage.nearestDueSub"),
          }}
        />
      </div>

      <div className="stock-toolbar">
        <div className="stock-search">
          <i className="bi bi-search" />
          <input
            className="stock-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("alertsPage.searchPlaceholder")}
          />
          {query.trim() ? (
            <button type="button" className="stock-search-clear" onClick={() => setQuery("")} aria-label={t("activities.clearSearch")}>
              <i className="bi bi-x-lg" />
            </button>
          ) : null}
        </div>

        <div className="stock-filters">
          <label className="stock-filter">
            <span>{t("alertsPage.severity")}</span>
            <select value={severityFilter} onChange={(e) => setSeverityFilter(e.target.value as SeverityFilter)}>
              <option value="all">{t("alertsPage.all")}</option>
              <option value="high">{t("alertsPage.high")}</option>
              <option value="medium">{t("alertsPage.medium")}</option>
            </select>
          </label>
          <label className="stock-filter">
            <span>{t("alertsPage.sort")}</span>
            <select value={sortKey} onChange={(e) => setSortKey(e.target.value as SortKey)}>
              <option value="dueDate">{t("alertsPage.dueDate")}</option>
              <option value="severity">{t("alertsPage.severity")}</option>
              <option value="type">{t("alertsPage.type")}</option>
            </select>
          </label>
        </div>
      </div>

      {!loading && filteredSorted.length === 0 && (
        <div className="card">
          <div className="stock-empty">
            <div className="stock-empty-icon">
              <i className="bi bi-bell" />
            </div>
            <div className="stock-empty-title">{t("alertsPage.noAlertsFound")}</div>
            <div className="stock-empty-sub">
              {alerts.length === 0 ? t("alertsPage.noUpcoming") : t("alertsPage.tryAdjusting")}
            </div>
            <div className="stock-empty-actions">
              {query.trim() || severityFilter !== "all" || dueDateFilter ? (
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => {
                    setQuery("");
                    setSeverityFilter("all");
                    setDueDateFilter("");
                  }}
                >
                  {t("alertsPage.clearFilters")}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {!loading && filteredSorted.length > 0 && (
        <div className="table-wrapper">
          <table className="data-table stock-table">
            <thead>
              <tr>
                <th>
                  <button type="button" className="stock-th" onClick={() => toggleSort("severity")}>
                    {t("alertsPage.severity")} {sortIcon("severity")}
                  </button>
                </th>
                <th>{t("alertsPage.message")}</th>
                <th>
                  <button type="button" className="stock-th" onClick={() => toggleSort("dueDate")}>
                    {t("alertsPage.dueDate")} {sortIcon("dueDate")}
                  </button>
                </th>
                <th>{t("alertsPage.entity")}</th>
                <th className="data-table-col-actions" scope="col">
                  {t("common.actions")}
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredSorted.map((a, i) => (
                <tr key={`${a.entityId}-${a.type}-${i}`}>
                  <td>
                    <span className={`status-pill ${String(a.severity).toLowerCase() === "high" ? "status-undermaintenance" : "status-active"}`}>
                      {severityLabel(String(a.severity || "medium"))}
                    </span>
                  </td>
                  <td>{translateAlertMessage(t, a.message)}</td>
                  <td>
                    <span className={`alert-due-date ${dueDateClass(a.dueDate)}`}>{a.dueDate || "—"}</span>
                  </td>
                  <td>
                    <div className="stock-cell-main">{a.entityName === "Inventory" ? t("alertsPage.inventoryEntity") : (a.entityName || "—")}</div>
                    <div className="stock-cell-sub">{translateAlertType(t, a.type)}</div>
                  </td>
                  <td className="data-table-col-actions">
                    {(a.entityType === "crane" || a.entityType === "equipment") ? (
                      <div className="data-table-actions-inner">
                        <Link to={`/equipment/${a.entityId}`} className="btn-sm stock-action-btn stock-view-btn">
                          {t("alertsPage.viewEquipment")}
                        </Link>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
