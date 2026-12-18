// Relay adapters. Each adapter knows how to read one relay's usage data with
// the API key alone (no dashboard login), and returns a normalized station
// payload that lib/server.mjs decorates with metadata.
//
// Supported relay shapes:
//   icode  — Sub2API-style relays exposing GET /v1/usage (+ /v1/usage/records)
//   newapi — one-api / new-api style relays exposing GET /api/usage/token
//            (+ /api/status, /v1/dashboard/billing/usage)

import { getJson, normalizeOrigin, rateLimitUntil } from "./http.mjs";
import {
  aggregateNewApiLog,
  aggregateRecords,
  bucketsFromIcodeDaily,
  dayKeys,
  estimateDailySpend,
  icodeRecord,
  isIcodeUsage,
  isNewApiToken,
  magpieRecord,
  modelsFromIcodeStats,
  rfc3339Boundary,
} from "./model.mjs";

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const round = (n, d = 6) => Math.round(n * 10 ** d) / 10 ** d;

const PROBE_TIMEOUT_MS = 8_000;

async function probeIcode(origin, key) {
  const usage = await getJson(origin, "/v1/usage", { key, timeoutMs: PROBE_TIMEOUT_MS });
  if (!isIcodeUsage(usage)) return null;
  return { kind: "icode", kindLabel: "iCode" };
}

// The relay rejects a records query whose time range exceeds 7 days
// ("the effective time range must not exceed 7 days"), so windows longer
// than that are split into consecutive 7-day chunks and merged.
const RECORD_WINDOW_DAYS = 7;

function dayKeysInclusive(startKey, endKey) {
  const out = [];
  const d = new Date(`${startKey}T00:00:00`);
  const end = new Date(`${endKey}T00:00:00`);
  while (d.getTime() <= end.getTime() && out.length < 400) {
    const p = (n) => String(n).padStart(2, "0");
    out.push(`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`);
    d.setDate(d.getDate() + 1);
  }
  return out;
}

async function fetchIcodeRecordsChunk(origin, key, startKey, endKey) {
  const start = encodeURIComponent(rfc3339Boundary(startKey, false));
  const end = encodeURIComponent(rfc3339Boundary(endKey, true));
  const base = `/v1/usage/records?start_time=${start}&end_time=${end}&page_size=1000`;
  let path = base;
  const out = [];
  for (let page = 0; page < 6; page++) {
    let doc;
    try {
      doc = await getJson(origin, path, { key });
    } catch (e) {
      if (out.length) break;
      throw e;
    }
    const items = Array.isArray(doc?.data) ? doc.data : Array.isArray(doc?.items) ? doc.items : [];
    out.push(...items);
    const cursor = doc?.next_cursor;
    if (!doc?.has_more || !cursor) break;
    path = `${base}&cursor=${encodeURIComponent(cursor)}`;
  }
  return out;
}

async function fetchIcodeRecords(origin, key, startKey, endKey) {
  const keys = dayKeysInclusive(startKey, endKey);
  const out = [];
  for (let i = 0; i < keys.length; i += RECORD_WINDOW_DAYS) {
    const chunk = keys.slice(i, i + RECORD_WINDOW_DAYS);
    try {
      out.push(...(await fetchIcodeRecordsChunk(origin, key, chunk[0], chunk[chunk.length - 1])));
    } catch (e) {
      if (out.length) break;
      throw e;
    }
  }
  return out;
}

async function loadIcode({ origin, key, todayKey, days }) {
  const errors = [];
  let usage = null;
  try {
    usage = await getJson(origin, "/v1/usage", { key });
    if (!isIcodeUsage(usage)) {
      errors.push({ section: "usage", code: "bad_response", message: "/v1/usage 返回格式无法识别" });
      usage = null;
    }
  } catch (e) {
    errors.push({ section: "usage", code: e.code || "error", message: e.message || String(e) });
  }

  let rawRecords = [];
  try {
    rawRecords = await fetchIcodeRecords(origin, key, dayKeys(todayKey, days)[0], todayKey);
  } catch (e) {
    errors.push({ section: "records", code: e.code || "error", message: e.message || String(e) });
  }

  const records = rawRecords.map(icodeRecord);
  const agg = aggregateRecords(records, { days, todayKey, recentLimit: 20 });

  const usageDaily = usage ? bucketsFromIcodeDaily(usage.daily_usage, { days, todayKey }) : [];
  const daily = agg.daily.some((d) => d.requests > 0) ? agg.daily : usageDaily;
  const models = agg.models.length ? agg.models : modelsFromIcodeStats(usage?.model_stats);

  const todayRow = daily.find((d) => d.date === todayKey) || agg.today;
  const periodFromDaily = daily.reduce(
    (acc, d) => {
      acc.requests += d.requests;
      acc.totalTokens += d.totalTokens;
      acc.actualCost += d.actualCost || 0;
      return acc;
    },
    { requests: 0, totalTokens: 0, actualCost: 0 },
  );

  const balanceAmount = usage ? num(usage.balance ?? usage.remaining) : null;
  const unit = usage && typeof usage.unit === "string" && usage.unit ? usage.unit : "USD";
  const total = usage?.usage?.total || null;

  return {
    ok: !!usage,
    balance: balanceAmount == null ? null : { amount: balanceAmount, currency: unit },
    planName: usage && typeof usage.planName === "string" ? usage.planName : "",
    usageSource: records.length ? "records" : usage ? "usage" : "none",
    today: {
      requests: todayRow.requests,
      totalTokens: todayRow.totalTokens,
      inputTokens: todayRow.inputTokens,
      outputTokens: todayRow.outputTokens,
      cacheReadTokens: todayRow.cacheReadTokens,
      cacheWriteTokens: todayRow.cacheWriteTokens,
      actualCost: todayRow.actualCost,
      standardCost: todayRow.standardCost,
      avgDurationMs: todayRow.avgDurationMs,
      avgFirstTokenMs: todayRow.avgFirstTokenMs,
      costEstimated: false,
    },
    period: {
      days,
      requests: periodFromDaily.requests,
      totalTokens: periodFromDaily.totalTokens,
      actualCost: daily.some((d) => d.actualCost != null) ? round(periodFromDaily.actualCost) : null,
      costEstimated: false,
    },
    daily,
    models,
    recent: agg.recent,
    lifetime: total
      ? {
          requests: num(total.requests),
          totalTokens: num(total.total_tokens),
          actualCost: num(total.actual_cost),
          standardCost: num(total.cost),
        }
      : null,
    live: {
      rpm: num(usage?.usage?.rpm),
      tpm: num(usage?.usage?.tpm),
      avgDurationMs: Math.round(num(usage?.usage?.average_duration_ms)),
    },
    errors,
  };
}

// ---- New-API style (实惠AI and other one-api / new-api deployments) -------

async function probeNewApi(origin, key) {
  const doc = await getJson(origin, "/api/usage/token", { key, timeoutMs: PROBE_TIMEOUT_MS });
  if (!isNewApiToken(doc)) return null;
  return { kind: "newapi", kindLabel: "New-API" };
}

// New-API relays expose the token's own request log at /api/log/token
// (no dashboard session needed — the API key itself authenticates it). The
// endpoint returns the most recent rows and ignores paging/date filters, so
// we read one page and filter client-side by local day.
const NEWAPI_LOG_LIMIT = 1000;

async function fetchNewApiLog(origin, key) {
  const doc = await getJson(origin, `/api/log/token?p=1&page_size=${NEWAPI_LOG_LIMIT}`, { key, timeoutMs: 15_000 });
  const items = Array.isArray(doc?.data) ? doc.data : Array.isArray(doc?.items) ? doc.items : null;
  return items;
}

async function loadNewApi({ origin, key, todayKey, days, localRecords, balanceHistory, nowMs }) {
  const errors = [];

  let tokenDoc = null;
  try {
    tokenDoc = await getJson(origin, "/api/usage/token", { key });
  } catch (e) {
    errors.push({ section: "token", code: e.code || "error", message: e.message || String(e) });
  }
  const d = tokenDoc?.data || {};
  const userQuota = d.user_quota && typeof d.user_quota === "object" ? d.user_quota : null;

  // Public status carries quota_per_unit; fall back to the one-api default.
  let quotaPerUnit = 500000;
  try {
    const status = await getJson(origin, "/api/status", { key: "" });
    const s = status?.data || {};
    if (num(s.quota_per_unit) > 0) quotaPerUnit = num(s.quota_per_unit);
  } catch {
    /* keep default unit */
  }

  // The relay's own request log is the authoritative source: real per-request
  // cost (quota / quota_per_unit), model routing names, cache tokens, timing
  // and request count — matching the relay dashboard exactly. Skip it while
  // the origin is in a 429 cooldown; fall back to Magpie's local usage log.
  let logRows = null;
  if (rateLimitUntil(origin) <= nowMs) {
    try {
      logRows = await fetchNewApiLog(origin, key);
    } catch (e) {
      errors.push({ section: "log", code: e.code || "error", message: e.message || String(e) });
    }
  } else {
    errors.push({ section: "log", code: "rate_limited", message: "中转站限流冷却中，暂用本地用量数据" });
  }
  const hasLog = Array.isArray(logRows) && logRows.length > 0;
  const agg = hasLog
    ? aggregateNewApiLog(logRows, { days, todayKey, quotaPerUnit, recentLimit: 20 })
    : aggregateRecords(localRecords.map(magpieRecord), { days, todayKey, recentLimit: 20 });

  // Lifetime spend from the relay's own counters; billing endpoint as backup.
  let lifetimeCost = null;
  if (userQuota && userQuota.total_used != null) lifetimeCost = num(userQuota.total_used) / quotaPerUnit;
  else if (d.total_used != null) lifetimeCost = num(d.total_used) / quotaPerUnit;
  if (lifetimeCost == null) {
    try {
      const bill = await getJson(origin, `/v1/dashboard/billing/usage?start_date=${todayKey}&end_date=${todayKey}`, { key });
      if (bill && bill.total_usage != null) lifetimeCost = num(bill.total_usage) / 100;
    } catch {
      /* optional */
    }
  }

  const balanceUnits = userQuota && userQuota.total_available != null ? num(userQuota.total_available) : num(d.total_available);
  const balance = tokenDoc ? { amount: balanceUnits / quotaPerUnit, currency: "USD" } : null;

  let daily;
  if (hasLog) {
    // Every bucket's cost comes from real per-request quota; no estimates.
    daily = agg.daily.map((row) => ({
      ...row,
      standardCost: null,
      costEstimated: false,
    }));
  } else {
    // Daily spend estimate from balance snapshots (opening balance minus close).
    const estimates = estimateDailySpend(balanceHistory, days, todayKey, nowMs);
    daily = agg.daily.map((row) => ({
      ...row,
      actualCost: estimates.byDay[row.date] != null ? estimates.byDay[row.date] : null,
      standardCost: null,
      costEstimated: estimates.byDay[row.date] != null,
    }));
  }
  const todayRow = daily.find((x) => x.date === todayKey) || agg.today;
  const periodCost = daily.some((x) => x.actualCost != null)
    ? round(daily.reduce((s, x) => s + (x.actualCost || 0), 0))
    : null;

  const lifetimeRows = hasLog
    ? logRows.reduce(
        (acc, raw) => {
          acc.requests += 1;
          acc.totalTokens += num(raw.prompt_tokens) + num(raw.completion_tokens);
          return acc;
        },
        { requests: 0, totalTokens: 0 },
      )
    : null;

  // "平均响应" on the relay dashboard is the average over the most recent
  // 20 calls (use_time), not the whole day.
  const recentDur = agg.recent.filter((r) => r.durationMs > 0).slice(0, 20);
  const recentAvgDurationMs = recentDur.length
    ? Math.round(recentDur.reduce((a, r) => a + r.durationMs, 0) / recentDur.length)
    : 0;

  return {
    ok: !!tokenDoc || hasLog,
    balance,
    planName: d.unlimited_quota ? "按量计费 · 无限额度" : "",
    usageSource: hasLog ? "log" : "local",
    today: {
      requests: agg.today.requests,
      totalTokens: agg.today.totalTokens,
      inputTokens: agg.today.inputTokens,
      outputTokens: agg.today.outputTokens,
      cacheReadTokens: agg.today.cacheReadTokens,
      cacheWriteTokens: agg.today.cacheWriteTokens,
      actualCost: todayRow.actualCost,
      standardCost: null,
      avgDurationMs: agg.today.avgDurationMs,
      avgFirstTokenMs: agg.today.avgFirstTokenMs,
      costEstimated: !!todayRow.costEstimated,
    },
    period: {
      days,
      requests: agg.period.requests,
      totalTokens: agg.period.totalTokens,
      actualCost: periodCost,
      costEstimated: !hasLog && periodCost != null,
    },
    daily,
    models: agg.models,
    recent: agg.recent,
    lifetime: {
      requests: lifetimeRows ? lifetimeRows.requests : null,
      totalTokens: lifetimeRows ? lifetimeRows.totalTokens : null,
      actualCost: lifetimeCost == null ? null : round(lifetimeCost),
      standardCost: null,
    },
    live: {
      rpm: 0,
      tpm: 0,
      avgDurationMs: recentAvgDurationMs || agg.today.avgDurationMs || 0,
      avgDurationBasis: "最近 20 次调用",
    },
    errors,
  };
}

/**
 * Estimate each day's spend as (opening balance − closing balance).
 * Opening = last snapshot before the day, or the first snapshot of the day
 * when history starts mid-day. Returns { byDay: { "YYYY-MM-DD": cost } } and
 * omits days where the balance rose (recharge) or history is missing.
 */

const ADAPTERS = {
  icode: { probe: probeIcode, load: loadIcode },
  newapi: { probe: probeNewApi, load: loadNewApi },
};

export { ADAPTERS };

/**
 * Try each adapter's probe against an origin, in parallel; the first match in
 * ADAPTERS order wins. Returns the matching adapter's { kind, kindLabel } or
 * null. Errors mean "not this adapter": a provider that is not a usage-capable
 * relay (e.g. a 10Router gateway) must simply be skipped.
 */
export async function detectAdapter(origin, key) {
  const base = normalizeOrigin(origin);
  if (!base || !key) return null;
  const entries = Object.entries(ADAPTERS);
  const results = await Promise.all(
    entries.map(async ([, adapter]) => {
      try {
        return await adapter.probe(base, key);
      } catch {
        return null;
      }
    }),
  );
  for (const r of results) {
    if (r) return r;
  }
  return null;
}
