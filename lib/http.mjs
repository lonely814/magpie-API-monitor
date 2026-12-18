// Read-only HTTP helpers for relay usage endpoints.
// Every upstream call this plugin makes is a GET with a Bearer API key.

const DEFAULT_TIMEOUT_MS = 12_000;

// Per-origin 429 cooldown. Relays like 实惠AI answer a burst of requests with
// 429 + Retry-After (often 1200s); while the window is open no request goes
// out, so the plugin stops digging the hole deeper and the cached station data
// is served instead.
const cooldowns = new Map(); // origin → untilMs

// New-API enforces CriticalRateLimit on /api/usage/token and /api/log/token:
// 20 requests per 20 minutes per IP (common.CriticalRateLimitNum/Duration).
// We keep a safety margin so Magpie's own probes still fit in the same bucket.
const BUDGET_WINDOW_MS = 20 * 60_000;
const BUDGET_MAX = Number(process.env.MAGPIE_API_MONITOR_CRITICAL_BUDGET) || 14;
const budget = new Map(); // origin → number[] timestamps

export function criticalBudgetLeft(origin, nowMs = Date.now()) {
  const base = normalizeOrigin(origin);
  if (!base) return 0;
  const list = (budget.get(base) || []).filter((t) => nowMs - t < BUDGET_WINDOW_MS);
  budget.set(base, list);
  return Math.max(0, BUDGET_MAX - list.length);
}

function takeCriticalBudget(origin, nowMs = Date.now()) {
  const base = normalizeOrigin(origin);
  if (!base) return false;
  const list = (budget.get(base) || []).filter((t) => nowMs - t < BUDGET_WINDOW_MS);
  if (list.length >= BUDGET_MAX) {
    budget.set(base, list);
    return false;
  }
  list.push(nowMs);
  budget.set(base, list);
  return true;
}

export function resetRateLimits() {
  cooldowns.clear();
  budget.clear();
}

export function rateLimitUntil(origin) {
  const base = normalizeOrigin(origin);
  return cooldowns.get(base) || 0;
}

export function noteRateLimit(origin, retryAfterMs) {
  const base = normalizeOrigin(origin);
  const ms = Math.max(1_000, Number(retryAfterMs) || 10_000);
  const until = Date.now() + ms;
  if (until > (cooldowns.get(base) || 0)) cooldowns.set(base, until);
}

export function clearRateLimit(origin) {
  cooldowns.delete(normalizeOrigin(origin));
}

export class UpstreamError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "UpstreamError";
    this.code = code;
    this.status = Number.isFinite(extra.status) ? extra.status : 0;
    this.retryAfterMs = Number.isFinite(extra.retryAfterMs) ? Math.max(0, extra.retryAfterMs) : 0;
    this.upstreamCode = String(extra.upstreamCode || "");
  }
}

/** Trim and validate an http(s) origin; "" when unusable. */
export function normalizeOrigin(raw) {
  const s = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!s) return "";
  let u;
  try {
    u = new URL(s);
  } catch {
    return "";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  return u.origin;
}

/** Turn a provider's chat/responses/website URL into its origin. */
export function originFromUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.origin;
  } catch {
    return "";
  }
}

export function hostOfOrigin(origin) {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return "";
  }
}

function timeoutError(path) {
  return new UpstreamError("timeout", `请求 ${path} 超时`);
}

/**
 * GET a JSON document from `origin + path`.
 * Returns parsed JSON; throws UpstreamError on network, HTTP or parse failures.
 */
export async function getJson(
  origin,
  path,
  { key = "", timeoutMs = DEFAULT_TIMEOUT_MS, headers = {}, critical = false, auth = "bearer", rawAuth = false } = {},
) {
  const base = normalizeOrigin(origin);
  if (!base) throw new UpstreamError("bad_config", "中转站地址必须是 http:// 或 https:// 开头的 URL");
  const until = cooldowns.get(base) || 0;
  if (until > Date.now()) {
    throw new UpstreamError("rate_limited", `中转站限流冷却中（约 ${Math.ceil((until - Date.now()) / 1000)} 秒后重试）`, {
      status: 429,
      retryAfterMs: until - Date.now(),
    });
  }
  if (critical && !takeCriticalBudget(base)) {
    throw new UpstreamError("rate_limited", "中转站限流保护：20 分钟内查询预算已用完，稍后自动恢复", {
      status: 429,
      retryAfterMs: BUDGET_WINDOW_MS,
    });
  }
  const h = { accept: "application/json", "user-agent": "magpie-api-monitor", ...headers };
  if (key) h.authorization = auth === "raw" ? key : `Bearer ${key}`;
  let res;
  try {
    res = await fetch(base + path, {
      method: "GET",
      headers: h,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const name = String(e?.name || "");
    if (name === "TimeoutError" || name === "AbortError") throw timeoutError(path);
    throw new UpstreamError("unreachable", `无法连接 ${base}：${e?.message || e}`);
  }
  const text = await res.text().catch(() => "");
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const detail =
      (data && typeof data === "object" && (data.message || data.error?.message || data.error)) || "";
    const msg = typeof detail === "string" && detail ? detail : `HTTP ${res.status}`;
    const upstreamCode = data && typeof data === "object" ? String(data.code || data.error?.code || "") : "";
    if (res.status === 401 || res.status === 403) {
      // a6's free-token keys cannot call usage/billing endpoints at all. Treat
      // that as "this key does not support usage queries", not as a dead key.
      if (upstreamCode === "free_token_endpoint_not_supported") {
        throw new UpstreamError("unsupported_key", `该 Key 是免费令牌，不支持用量查询接口`, {
          status: res.status,
          upstreamCode,
        });
      }
      throw new UpstreamError("auth-failed", `中转站拒绝了 API Key：${msg}`, { status: res.status, upstreamCode });
    }
    if (res.status === 404) throw new UpstreamError("not_found", `${path} 不存在（HTTP 404）`, { status: 404 });
    if (res.status === 429) {
      const sec = Number(res.headers.get("retry-after"));
      const wait = Number.isFinite(sec) && sec > 0 ? sec * 1000 : 10_000;
      noteRateLimit(base, wait);
      throw new UpstreamError("rate_limited", `中转站限流：${msg}`, {
        status: 429,
        retryAfterMs: wait,
        upstreamCode,
      });
    }
    throw new UpstreamError("http", `${path} 返回 HTTP ${res.status}：${msg}`, { status: res.status, upstreamCode });
  }
  if (data === null) {
    throw new UpstreamError("bad_response", `${path} 返回了非 JSON 内容（HTTP ${res.status}）`, { status: res.status });
  }
  clearRateLimit(base);
  return data;
}

export function isAbortLike(e) {
  const n = String(e?.name || "");
  return n === "AbortError" || n === "TimeoutError";
}
