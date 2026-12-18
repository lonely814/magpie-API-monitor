// Pure normalizers and aggregators for relay usage payloads and Magpie's own
// usage.jsonl. No I/O here so the functions stay easy to unit-test.

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const round = (n, digits = 6) => {
  if (!Number.isFinite(n)) return 0;
  const p = 10 ** digits;
  return Math.round(n * p) / p;
};

export function localDateKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Local midnight Date for a YYYY-MM-DD key. */
export function localDayStart(key) {
  const [y, m, d] = String(key).split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0);
}

export function addDaysKey(key, delta) {
  const d = localDayStart(key);
  d.setDate(d.getDate() + delta);
  return localDateKey(d);
}

/** Oldest → newest list of `days` local date keys ending at `endKey`. */
export function dayKeys(endKey, days) {
  const list = [];
  for (let i = days - 1; i >= 0; i--) list.push(addDaysKey(endKey, -i));
  return list;
}

export function offsetOf(date) {
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

export function rfc3339Boundary(key, endOfDay = false) {
  const d = localDayStart(key);
  if (endOfDay) d.setHours(23, 59, 59, 0);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${key}T${hh}:${mm}:${ss}${offsetOf(d)}`;
}

export function emptyBucket(date) {
  return {
    date,
    requests: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    actualCost: 0,
    standardCost: 0,
    durationMs: 0,
    durationCount: 0,
    firstTokenMs: 0,
    firstTokenCount: 0,
    costKnown: true,
    standardKnown: true,
    costRecords: 0,
  };
}

function addRecord(bucket, r) {
  bucket.requests += 1;
  if (r.failed) bucket.failed += 1;
  bucket.inputTokens += r.inputTokens;
  bucket.outputTokens += r.outputTokens;
  bucket.cacheReadTokens += r.cacheReadTokens;
  bucket.cacheWriteTokens += r.cacheWriteTokens;
  bucket.totalTokens += r.totalTokens;
  // Cost is known when actualCost is known: standardCost is optional (some
  // relays only expose actual cost), and a missing standard cost must not
  // hide the actual one.
  if (r.actualCost == null) {
    bucket.costKnown = false;
  } else {
    bucket.actualCost += r.actualCost;
    bucket.costRecords += 1;
    if (r.standardCost == null) bucket.standardKnown = false;
    else bucket.standardCost += r.standardCost;
  }
  if (r.durationMs > 0) {
    bucket.durationMs += r.durationMs;
    bucket.durationCount += 1;
  }
  if (r.firstTokenMs > 0) {
    bucket.firstTokenMs += r.firstTokenMs;
    bucket.firstTokenCount += 1;
  }
}

function finalizeBucket(b) {
  const hasCost = b.costKnown && b.costRecords > 0;
  return {
    date: b.date,
    requests: b.requests,
    failed: b.failed,
    inputTokens: b.inputTokens,
    outputTokens: b.outputTokens,
    cacheReadTokens: b.cacheReadTokens,
    cacheWriteTokens: b.cacheWriteTokens,
    totalTokens: b.totalTokens,
    actualCost: hasCost ? round(b.actualCost) : null,
    standardCost: hasCost && b.standardKnown ? round(b.standardCost) : null,
    avgDurationMs: b.durationCount ? Math.round(b.durationMs / b.durationCount) : null,
    avgFirstTokenMs: b.firstTokenCount ? Math.round(b.firstTokenMs / b.firstTokenCount) : null,
  };
}

/** Convert one iCode /v1/usage/records item into the normalized record shape. */
export function icodeRecord(raw) {
  const atMs = Date.parse(raw?.created_at);
  const inputTokens = num(raw?.input_tokens);
  const outputTokens = num(raw?.output_tokens);
  const cacheReadTokens = num(raw?.cache_read_tokens);
  const cacheWriteTokens = num(raw?.cache_creation_tokens ?? raw?.cache_write_tokens);
  return {
    atMs: Number.isFinite(atMs) ? atMs : 0,
    dateKey: Number.isFinite(atMs) ? localDateKey(new Date(atMs)) : "",
    model: String(raw?.model || "unknown"),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    actualCost: raw?.actual_cost == null ? null : num(raw.actual_cost),
    standardCost: raw?.total_cost == null ? null : num(raw.total_cost),
    durationMs: num(raw?.duration_ms),
    firstTokenMs: num(raw?.first_token_ms),
    failed: false,
    effort: raw?.reasoning_effort ? String(raw.reasoning_effort) : "",
    endpoint: raw?.inbound_endpoint ? String(raw.inbound_endpoint) : "",
  };
}

/** Convert one Magpie usage.jsonl line into the normalized record shape. */
export function magpieRecord(raw) {
  const atMs = Date.parse(raw?.t);
  const status = Number(raw?.status);
  const inputTokens = num(raw?.in);
  const outputTokens = num(raw?.out);
  const cacheReadTokens = num(raw?.cache_read);
  const cacheWriteTokens = num(raw?.cache_write);
  const reqTail = raw?.req ? String(raw.req).split("/").slice(1).join("/") : "";
  return {
    atMs: Number.isFinite(atMs) ? atMs : 0,
    dateKey: Number.isFinite(atMs) ? localDateKey(new Date(atMs)) : "",
    model: String(raw?.served || raw?.model || reqTail || "unknown"),
    host: String(raw?.host || "").toLowerCase(),
    provider: String(raw?.provider || ""),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    actualCost: null,
    standardCost: null,
    durationMs: num(raw?.ms),
    firstTokenMs: num(raw?.ttft_ms),
    failed: Number.isFinite(status) && status !== 0 ? !(status >= 200 && status < 300) : false,
    effort: raw?.effort ? String(raw.effort) : "",
    endpoint: raw?.ep ? String(raw.ep) : "",
  };
}

/**
 * Aggregate normalized records into daily buckets, a model breakdown, period
 * totals and the most recent rows.
 */
export function aggregateRecords(records, { days, todayKey, recentLimit = 20 }) {
  const keys = dayKeys(todayKey, days);
  const keySet = new Set(keys);
  const dailyMap = new Map(keys.map((k) => [k, emptyBucket(k)]));
  const modelsMap = new Map();
  const totals = emptyBucket(null);
  const recent = [];

  for (const r of records) {
    if (!r.dateKey || !keySet.has(r.dateKey)) continue;
    addRecord(dailyMap.get(r.dateKey), r);
    addRecord(totals, r);
    // Failed calls that never produced tokens (e.g. a 401 key probe) still
    // count as requests, but are not a model's usage.
    if (r.totalTokens > 0 || !r.failed) {
      let m = modelsMap.get(r.model);
      if (!m) {
        m = emptyBucket(null);
        m.model = r.model;
        modelsMap.set(r.model, m);
      }
      addRecord(m, r);
    }
    recent.push(r);
  }

  const models = [...modelsMap.values()]
    .map((m) => ({
      model: m.model,
      requests: m.requests,
      failed: m.failed,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cacheReadTokens: m.cacheReadTokens,
      cacheWriteTokens: m.cacheWriteTokens,
      totalTokens: m.totalTokens,
      actualCost: m.costKnown ? round(m.actualCost) : null,
      standardCost: m.costKnown ? round(m.standardCost) : null,
      avgDurationMs: m.durationCount ? Math.round(m.durationMs / m.durationCount) : null,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);

  recent.sort((a, b) => b.atMs - a.atMs);

  return {
    daily: keys.map((k) => finalizeBucket(dailyMap.get(k))),
    period: finalizeBucket(totals),
    today: finalizeBucket(dailyMap.get(todayKey) || emptyBucket(todayKey)),
    models,
    recent: recent.slice(0, recentLimit).map((r) => ({
      at: r.atMs ? new Date(r.atMs).toISOString() : null,
      model: r.model,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
      cacheWriteTokens: r.cacheWriteTokens,
      totalTokens: r.totalTokens,
      actualCost: r.actualCost == null ? null : round(r.actualCost),
      standardCost: r.standardCost == null ? null : round(r.standardCost),
      durationMs: r.durationMs || null,
      firstTokenMs: r.firstTokenMs || null,
      failed: !!r.failed,
      effort: r.effort || "",
      endpoint: r.endpoint || "",
    })),
  };
}

/** Convert iCode `daily_usage` entries into daily buckets for the given window. */
export function bucketsFromIcodeDaily(dailyUsage, { days, todayKey }) {
  const keys = dayKeys(todayKey, days);
  const keySet = new Set(keys);
  const map = new Map(keys.map((k) => [k, emptyBucket(k)]));
  for (const row of Array.isArray(dailyUsage) ? dailyUsage : []) {
    const key = String(row?.date || "");
    if (!keySet.has(key)) continue;
    const b = map.get(key);
    const inputTokens = num(row.input_tokens);
    const outputTokens = num(row.output_tokens);
    const cacheReadTokens = num(row.cache_read_tokens);
    const cacheWriteTokens = num(row.cache_write_tokens ?? row.cache_creation_tokens);
    b.requests = num(row.requests);
    b.inputTokens = inputTokens;
    b.outputTokens = outputTokens;
    b.cacheReadTokens = cacheReadTokens;
    b.cacheWriteTokens = cacheWriteTokens;
    b.totalTokens = num(row.total_tokens) || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    b.actualCost = num(row.actual_cost);
    b.standardCost = num(row.cost);
    b.costRecords = b.requests;
    b.costKnown = true;
  }
  return keys.map((k) => finalizeBucket(map.get(k)));
}

/** Convert iCode `model_stats` entries into the model table shape. */
export function modelsFromIcodeStats(modelStats) {
  return (Array.isArray(modelStats) ? modelStats : [])
    .map((m) => {
      const inputTokens = num(m.input_tokens);
      const outputTokens = num(m.output_tokens);
      const cacheReadTokens = num(m.cache_read_tokens);
      const cacheWriteTokens = num(m.cache_creation_tokens ?? m.cache_write_tokens);
      return {
        model: String(m.model || "unknown"),
        requests: num(m.requests),
        failed: 0,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens: num(m.total_tokens) || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
        actualCost: round(num(m.actual_cost)),
        standardCost: round(num(m.cost)),
        avgDurationMs: null,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);
}

export function isIcodeUsage(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  // iCode's /v1/usage is a usage breakdown. a6 / New-API relays also expose a
  // minimal `/v1/usage` (`balance`, `remaining`, `total_available`, `total_usage`)
  // but no breakdown, so require an iCode-only field — a bare numeric balance
  // must not classify the relay as iCode.
  const hasBreakdown =
    Array.isArray(payload.daily_usage) ||
    Array.isArray(payload.model_stats) ||
    (payload.usage && typeof payload.usage === "object" && payload.usage.today && typeof payload.usage.today === "object") ||
    typeof payload.planName === "string" ||
    payload.isValid === true;
  return Boolean(
    hasBreakdown &&
      (typeof payload.balance === "number" ||
        typeof payload.remaining === "number" ||
        Array.isArray(payload.daily_usage) ||
        payload.isValid === true),
  );
}

export function isNewApiToken(payload) {
  if (!payload || typeof payload !== "object") return false;
  const d = payload.data;
  if (!d || typeof d !== "object") return false;
  if (d.object === "token_usage") return true;
  return (
    "total_available" in d ||
    "total_used" in d ||
    (d.user_quota && typeof d.user_quota === "object" && "total_available" in d.user_quota)
  );
}

/**
 * Convert one New-API `/api/log/token` row into the normalized record shape.
 * Fields: prompt_tokens, completion_tokens, quota (quota units), use_time (s),
 * model_name (may carry a `shihui-gNN/` routing prefix), other (JSON string:
 * cache_tokens, frt, reasoning_effort, response_model.requested_model).
 */
export function newApiLogRecord(raw, { quotaPerUnit = 500000 } = {}) {
  const atMs = Number(raw?.created_at) * 1000;
  let other = {};
  if (typeof raw?.other === "string" && raw.other) {
    try {
      other = JSON.parse(raw.other);
    } catch {
      other = {};
    }
  } else if (raw?.other && typeof raw.other === "object") {
    other = raw.other;
  }
  // Some relays store cache tokens separately from prompt_tokens (prompt
  // excludes them). The relay dashboard reports "Token" as 输入+输出
  // (prompt + completion) and shows cache in its own column, so totalTokens
  // follows that definition; cacheReadTokens stays available separately.
  const promptTokens = num(raw?.prompt_tokens);
  const completionTokens = num(raw?.completion_tokens);
  const cacheTokens = num(other?.cache_tokens);
  const quota = num(raw?.quota);
  const routed = String(raw?.model_name || "");
  const requested = other?.response_model?.requested_model ? String(other.response_model.requested_model) : "";
  const model = requested || routed.replace(/^[^/]*\//, "") || "unknown";
  return {
    atMs: Number.isFinite(atMs) ? atMs : 0,
    dateKey: Number.isFinite(atMs) ? localDateKey(new Date(atMs)) : "",
    model,
    routedModel: routed || model,
    inputTokens: promptTokens,
    outputTokens: completionTokens,
    cacheReadTokens: cacheTokens,
    cacheWriteTokens: 0,
    totalTokens: promptTokens + completionTokens,
    actualCost: quota / quotaPerUnit,
    standardCost: null,
    durationMs: num(raw?.use_time) * 1000,
    firstTokenMs: num(other?.frt),
    failed: false,
    effort: other?.reasoning_effort ? String(other.reasoning_effort) : "",
    endpoint: other?.request_path ? String(other.request_path) : "",
  };
}

/**
 * Convert one Magpie usage.jsonl line into the New-API log record shape so a
 * relay's own `/api/log/token` rows and the local gateway log can be merged.
 * `group` (routing group, e.g. `shihui-g95/`) is attached by the caller from
 * the relay log or providerKeyName; cost is estimated from the relay's
 * pricing ratio when known, otherwise null.
 */
export function magpieToNewApiRecord(raw, { quotaPerUnit = 500000, priceRatio = null, group = "" } = {}) {
  const atMs = Date.parse(raw?.t);
  const status = Number(raw?.status);
  const promptTokens = num(raw?.in);
  const completionTokens = num(raw?.out);
  const cacheTokens = num(raw?.cache_read);
  const model = String(raw?.served || raw?.model || "unknown");
  const modelName = group ? `${group}/${model}` : model;
  const failed = Number.isFinite(status) && status !== 0 ? !(status >= 200 && status < 300) : false;
  let actualCost = null;
  if (priceRatio != null && Number.isFinite(Number(priceRatio))) {
    // New-API: quota = prompt * model_ratio * group_ratio / 2 + completion * ...
    // We only have the blended price ratio (USD per 1M prompt tokens); use it
    // as an estimate for local rows so they carry a comparable cost.
    actualCost = ((promptTokens + completionTokens) / 1e6) * Number(priceRatio);
  }
  return {
    atMs: Number.isFinite(atMs) ? atMs : 0,
    dateKey: Number.isFinite(atMs) ? localDateKey(new Date(atMs)) : "",
    model,
    routedModel: modelName,
    inputTokens: promptTokens,
    outputTokens: completionTokens,
    cacheReadTokens: cacheTokens,
    cacheWriteTokens: num(raw?.cache_write),
    totalTokens: promptTokens + completionTokens,
    actualCost,
    standardCost: null,
    costEstimated: actualCost != null,
    durationMs: num(raw?.ms),
    firstTokenMs: num(raw?.ttft_ms),
    failed,
    effort: raw?.effort ? String(raw.effort) : "",
    endpoint: raw?.ep ? String(raw.ep) : "",
  };
}

/** Aggregate already-normalized New-API records (relay log + local fallback). */
export function aggregateNewApiRecords(records, { days, todayKey, recentLimit = 20 }) {
  const keys = dayKeys(todayKey, days);
  const keySet = new Set(keys);
  const dailyMap = new Map(keys.map((k) => [k, emptyBucket(k)]));
  const modelsMap = new Map();
  const totals = emptyBucket(null);
  const recent = [];

  for (const r of Array.isArray(records) ? records : []) {
    if (!r || !r.dateKey || !keySet.has(r.dateKey)) continue;
    addRecord(dailyMap.get(r.dateKey), r);
    addRecord(totals, r);
    if (r.totalTokens > 0 || !r.failed) {
      let m = modelsMap.get(r.routedModel);
      if (!m) {
        m = emptyBucket(null);
        m.model = r.routedModel;
        modelsMap.set(r.routedModel, m);
      }
      addRecord(m, r);
    }
    recent.push(r);
  }

  const models = [...modelsMap.values()]
    .map((m) => ({
      model: m.model,
      requests: m.requests,
      failed: m.failed,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cacheReadTokens: m.cacheReadTokens,
      cacheWriteTokens: m.cacheWriteTokens,
      totalTokens: m.totalTokens,
      actualCost: m.costKnown && m.costRecords > 0 ? round(m.actualCost) : null,
      standardCost: null,
      avgDurationMs: m.durationCount ? Math.round(m.durationMs / m.durationCount) : null,
    }))
    .sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) || b.requests - a.requests);

  recent.sort((a, b) => b.atMs - a.atMs);

  return {
    daily: keys.map((k) => finalizeBucket(dailyMap.get(k))),
    period: finalizeBucket(totals),
    today: finalizeBucket(dailyMap.get(todayKey) || emptyBucket(todayKey)),
    models,
    recent: recent.slice(0, recentLimit).map((r) => ({
      at: r.atMs ? new Date(r.atMs).toISOString() : null,
      model: r.model,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
      cacheWriteTokens: r.cacheWriteTokens,
      totalTokens: r.totalTokens,
      actualCost: r.actualCost == null ? null : round(r.actualCost),
      standardCost: null,
      durationMs: r.durationMs || null,
      firstTokenMs: r.firstTokenMs || null,
      failed: !!r.failed,
      effort: r.effort || "",
      endpoint: r.endpoint || "",
    })),
  };
}

/**
 * Aggregate the relay's own `/api/log/token` rows the same way the relay's
 * dashboard does: token counts are prompt + completion (cache reported
 * separately), cost is quota / quota_per_unit, requests count every row.
 */
export function aggregateNewApiLog(rows, { days, todayKey, quotaPerUnit = 500000, recentLimit = 20 }) {
  return aggregateNewApiRecords(
    (Array.isArray(rows) ? rows : []).map((raw) => newApiLogRecord(raw, { quotaPerUnit })),
    { days, todayKey, recentLimit },
  );
}

/** Map relay quota units to USD; keeps null when unknown. */
export function quotaToUsd(quota, quotaPerUnit) {
  const q = Number(quota);
  const u = Number(quotaPerUnit);
  if (!Number.isFinite(q) || !Number.isFinite(u) || u <= 0) return null;
  return round(q / u);
}

export const numberRound = round;

export function maskKey(key) {
  const s = String(key ?? "");
  if (!s) return "";
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

/**
 * Estimate each day's spend as (opening balance − closing balance).
 * Opening = last snapshot before the day, or the first snapshot of the day
 * when history starts mid-day. Days where the balance rose (recharge) or
 * history is missing are omitted.
 */
export function estimateDailySpend(history, days, todayKey, nowMs) {
  const byDay = {};
  const list = (Array.isArray(history) ? history : [])
    .filter((h) => h && Number.isFinite(Number(h.at)) && Number.isFinite(Number(h.amount)))
    .map((h) => ({ at: Number(h.at), amount: Number(h.amount) }))
    .sort((a, b) => a.at - b.at);
  if (!list.length) return { byDay };

  for (const key of dayKeys(todayKey, days)) {
    const start = new Date(`${key}T00:00:00`).getTime();
    const end = start + 24 * 3600 * 1000;
    const open = [...list].reverse().find((h) => h.at < start);
    const inDay = list.filter((h) => h.at >= start && h.at < Math.min(end, nowMs + 60_000));
    const opening = open ? open.amount : inDay.length ? inDay[0].amount : null;
    if (opening == null) continue;
    const closing = inDay.length ? inDay[inDay.length - 1].amount : open ? open.amount : null;
    if (closing == null) continue;
    const diff = opening - closing;
    if (diff < -1e-6) continue;
    byDay[key] = round(Math.max(0, diff), 6);
  }
  return { byDay };
}
