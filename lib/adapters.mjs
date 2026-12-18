// Relay adapters. Each adapter knows how to read one relay's usage data with
// the API key alone (no dashboard login), and returns a normalized station
// payload that lib/server.mjs decorates with metadata.
//
// Supported relay shapes:
//   icode  — Sub2API-style relays exposing GET /v1/usage (+ /v1/usage/records)
//   newapi — one-api / new-api style relays exposing GET /api/usage/token
//            (+ /api/status, /v1/dashboard/billing/usage)

import { getJson, normalizeOrigin } from "./http.mjs";
import {
  aggregateRecords,
  bucketsFromIcodeDaily,
  dayKeys,
  estimateDailySpend,
  icodeRecord,
  isIcodeUsage,
  magpieRecord,
  modelsFromIcodeStats,
  rfc3339Boundary,
} from "./model.mjs";
import { loadNewApi, probeNewApi } from "./newapi.mjs";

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

const ADAPTERS = {
  icode: { probe: probeIcode, load: loadIcode },
  newapi: { probe: probeNewApi, load: loadNewApi },
};

export { ADAPTERS };

/**
 * Try each adapter's probe against an origin with one key; the first match in
 * ADAPTERS order wins. Returns { kind, kindLabel } or null.
 */
async function detectAdapterWithKey(base, key) {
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

/**
 * Detect which adapter (if any) serves this origin. A provider may hold
 * several keys and some of them may not support usage endpoints (a6: the main
 * key is a free token that answers 403 to every usage/billing route, while
 * the extra key works), so try every configured key.
 */
export async function detectAdapter(origin, keyOrKeys) {
  const base = normalizeOrigin(origin);
  if (!base) return null;
  const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
  for (const entry of keys) {
    const k = typeof entry === "string" ? entry : entry?.key;
    if (!k) continue;
    const found = await detectAdapterWithKey(base, k);
    if (found) return found;
  }
  return null;
}
