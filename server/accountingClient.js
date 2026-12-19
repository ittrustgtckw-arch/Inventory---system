/**
 * TRUST Accounting API client (Inventory → Accounting integrations).
 * Auth: Bearer token (ACCOUNTING_API_TOKEN) or username/password login JWT.
 * Never posts GL journals — only integration payloads (closing stock / fixed assets).
 */

const ACCOUNTING_COMPANIES = Object.freeze(["GTC", "FACTORY"]);

const COMPANY_ID_TO_ACCOUNTING = Object.freeze({
  trust_general: "GTC",
  trust_factory: "FACTORY",
});

function trimEnv(name) {
  return String(process.env[name] || "").trim();
}

function getAccountingBaseUrl() {
  return trimEnv("ACCOUNTING_API_BASE_URL").replace(/\/+$/, "");
}

function isAccountingConfigured() {
  const base = getAccountingBaseUrl();
  if (!base) return false;
  if (trimEnv("ACCOUNTING_API_TOKEN")) return true;
  if (trimEnv("ACCOUNTING_API_USERNAME") && trimEnv("ACCOUNTING_API_PASSWORD")) return true;
  return false;
}

function assertAccountingCompany(company) {
  const c = String(company || "").trim().toUpperCase();
  if (!ACCOUNTING_COMPANIES.includes(c)) {
    throw new Error(`Invalid accounting company "${company}". Must be GTC or FACTORY.`);
  }
  return c;
}

function inventoryCompanyToAccounting(companyId) {
  const key = String(companyId || "").trim().toLowerCase();
  const mapped = COMPANY_ID_TO_ACCOUNTING[key];
  if (!mapped) {
    throw new Error(`No accounting company mapping for inventory company "${companyId}".`);
  }
  return mapped;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class AccountingClient {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || getAccountingBaseUrl()).replace(/\/+$/, "");
    this.timeoutMs = Math.max(3000, Number(options.timeoutMs || process.env.ACCOUNTING_API_TIMEOUT_MS || 30000) || 30000);
    this.maxRetries = Math.max(0, Number(options.maxRetries ?? 3) || 0);
    this._token = trimEnv("ACCOUNTING_API_TOKEN") || null;
    this._tokenFetchedAt = 0;
  }

  configured() {
    return Boolean(this.baseUrl) && (Boolean(this._token) || Boolean(trimEnv("ACCOUNTING_API_USERNAME")));
  }

  async getToken() {
    if (this._token && trimEnv("ACCOUNTING_API_TOKEN")) return this._token;
    if (this._token && this._tokenFetchedAt && Date.now() - this._tokenFetchedAt < 50 * 60 * 1000) {
      return this._token;
    }
    const username = trimEnv("ACCOUNTING_API_USERNAME");
    const password = trimEnv("ACCOUNTING_API_PASSWORD");
    if (!username || !password) {
      throw new Error("Accounting auth missing: set ACCOUNTING_API_TOKEN or ACCOUNTING_API_USERNAME/PASSWORD.");
    }
    const data = await this._requestRaw("POST", "/api/auth/login", {
      body: { username, password },
      auth: false,
      retries: 1,
    });
    const token =
      data?.token ||
      data?.accessToken ||
      data?.access_token ||
      data?.jwt ||
      data?.data?.token ||
      null;
    if (!token) {
      throw new Error("Accounting login succeeded but no token was returned.");
    }
    this._token = String(token);
    this._tokenFetchedAt = Date.now();
    return this._token;
  }

  async _requestRaw(method, path, { body, auth = true, retries = this.maxRetries } = {}) {
    if (!this.baseUrl) {
      throw new Error("ACCOUNTING_API_BASE_URL is not set.");
    }
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    let lastErr = null;
    const attempts = Math.max(1, retries + 1);

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const headers = { Accept: "application/json" };
        if (body !== undefined) headers["Content-Type"] = "application/json";
        if (auth) {
          const token = await this.getToken();
          headers.Authorization = `Bearer ${token}`;
        }
        const res = await fetch(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
        const text = await res.text();
        let data = null;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = { raw: text };
          }
        }
        if (!res.ok) {
          // Token may have expired — clear cached login token once and retry.
          if ((res.status === 401 || res.status === 403) && auth && !trimEnv("ACCOUNTING_API_TOKEN") && attempt < attempts) {
            this._token = null;
            this._tokenFetchedAt = 0;
            lastErr = new Error(`Accounting API ${method} ${path} → HTTP ${res.status}`);
            await sleep(Math.min(8000, 400 * 2 ** (attempt - 1)));
            continue;
          }
          const msg =
            (data && (data.message || data.error || data.detail)) ||
            `Accounting API ${method} ${path} → HTTP ${res.status}`;
          const err = new Error(String(msg));
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      } catch (err) {
        lastErr = err;
        const retryable =
          err?.name === "AbortError" ||
          /fetch failed|network|ECONN|ETIMEDOUT|ENOTFOUND|socket/i.test(String(err?.message || err));
        if (!retryable || attempt >= attempts) throw err;
        const backoff = Math.min(8000, 400 * 2 ** (attempt - 1));
        console.warn(
          `[accounting] ${method} ${path} attempt ${attempt}/${attempts} failed (${err.message || err}); retry in ${backoff}ms`
        );
        await sleep(backoff);
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr || new Error("Accounting request failed.");
  }

  async postClosingStock(company, payload) {
    const c = assertAccountingCompany(company);
    return this._requestRaw("POST", `/api/integrations/${c}/inventory/closing-stock`, { body: payload });
  }

  async postFixedAssets(company, payload) {
    const c = assertAccountingCompany(company);
    return this._requestRaw("POST", `/api/integrations/${c}/inventory/fixed-assets`, { body: payload });
  }

  async getStatus(company) {
    const c = assertAccountingCompany(company);
    return this._requestRaw("GET", `/api/integrations/${c}/status`);
  }
}

module.exports = {
  AccountingClient,
  ACCOUNTING_COMPANIES,
  COMPANY_ID_TO_ACCOUNTING,
  getAccountingBaseUrl,
  isAccountingConfigured,
  inventoryCompanyToAccounting,
  assertAccountingCompany,
};
