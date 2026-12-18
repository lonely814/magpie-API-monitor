// New-API style relay adapter (实惠AI and other one-api / new-api deployments).
//
// Data sources, in order of preference per configured key:
//   1. GET /api/log/token  — the key's own request log (TokenAuthReadOnly).
//      Returns the newest MaxRecentItems (1000) rows; ignores paging/date
//      filters. Rows carry real quota (cost), prompt/completion/cache tokens,
//      routed model name (`shihui-g95/gpt-6.3-astra`) and timing (`use_time`,
//      `frt`). Fetched rows are merged into a persistent cache so days that
//      fall out of the 1000-row window stay visible.
//   2. Local Magpie usage.jsonl — fallback for a key whose log call failed or
//      is cooling down. Carries token counts and timing but no cost.
//   3. GET /api/usage/token — token/account quota (balance, lifetime usage).
//      Authenticated by the same key. Rate limited (CriticalRateLimit).
//   4. GET /api/status — public, carries quota_per_unit (no key, not charged).
//
// Multiple keys: a New-API provider may hold several keys (实惠AI: main gpt +
// gemini). `/api/log/token` is token-scoped on the relay, so every key is
// queried and the rows merged; otherwise models served by the extra key
// (gemini-4-*) never appear.

import { createHash } from "node:crypto";
import { getJson, rateLimitUntil } from "./http.mjs";
import {
  aggregateNewApiRecords,
  estimateDailySpend,
  isNewApiToken,
  magpieToNewApiRecord,
  newApiLogRecord,
  numberRound,
  quotaToUsd,
} from "./model.mjs";

const PROBE_TIMEOUT_MS = 8_000;
const NEWAPI_LOG_LIMIT = 1000;

async function probeNewApi(origin, key) {
  const doc = await getJson(origin, "/api/usage/token", { key, timeoutMs: PROBE_TIMEOUT_MS, critical: true });
  if (!isNewApiToken(doc)) return null;
  return { kind: "newapi", kindLabel: "New-API" };
}

async function fetchNewApiLog(origin, key) {
  const doc = await getJson(origin, `/api/log/token?p=1&page_size=${NEWAPI_LOG_LIMIT}`, {
    key,
    timeoutMs: 15_000,
    critical: true,
  });
  return Array.isArray(doc?.data) ? doc.data : Array.isArray(doc?.items) ? doc.items : null;
}

/** Safe fingerprint of a key (never the key itself) for local matching. */
function keyFp(key) {
  return createHash("sha256").update(String(key)).digest("hex").slice(0, 10);
}

function rowsSignature(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return "empty";
  let maxId = 0;
  for (const r of list) {
    const id = Number(r?.id);
    if (Number.isFinite(id) && id > maxId) maxId = id;
  }
  return `${list.length}:${maxId}`;
}

export async function loadNewApi(ctx) {
  const { origin, todayKey, days, localRecords, balanceHistory, nowMs } = ctx;
  const keys = (Array.isArray(ctx.keys) && ctx.keys.length ? ctx.keys : [{ name: "key", key: ctx.key }]).filter(
    (k) => k && k.key,
  );
  const errors = [];

  // quota_per_unit comes from the public status endpoint; no auth needed.
  let quotaPerUnit = 500000;
  try {
    const status = await getJson(origin, "/api/status", { key: "" });
    const s = status?.data || {};
    if (Number(s.quota_per_unit) > 0) quotaPerUnit = Number(s.quota_per_unit);
  } catch {
    /* keep default unit */
  }

  // ---- per-key relay log ------------------------------------------------
  const perKey = [];
  const inCooldown = rateLimitUntil(origin) > nowMs;
  for (const k of keys) {
    const keyName = String(k.name || "key");
    const fp = keyFp(k.key);
    const cached = ctx.logCache?.get(origin, fp) || { rows: [], updatedAt: 0 };
    let logRows = null;
    if (inCooldown) {
      errors.push({ section: "log", key: keyName, code: "rate_limited", message: "中转站限流冷却中，暂用缓存/本地用量数据" });
    } else {
      try {
        logRows = await fetchNewApiLog(origin, k.key);
      } catch (e) {
        errors.push({ section: "log", key: keyName, code: e.code || "error", message: e.message || String(e) });
      }
    }
    const fresh = Array.isArray(logRows) && logRows.length > 0;
    const merged = fresh && ctx.logCache ? ctx.logCache.update(origin, fp, logRows) : cached.rows;
    perKey.push({ name: keyName, key: k.key, fp, rows: merged, fresh, updatedAt: cached.updatedAt });
  }

  const freshKeys = perKey.filter((k) => k.fresh).length;

  // Route-group prefix inference: relay rows name models `shihui-g95/gpt-6.3-astra`
  // while local rows only know `gpt-6.3-astra`. When a key has no relay rows
  // yet, reuse the group seen for the same model (from any key's relay rows),
  // falling back to the key name so gemini rows stay distinguishable.
  // Returns the prefix without a trailing slash (e.g. "shihui-g95").
  function inferGroup(keyName, model) {
    if (!model) return keyName && keyName !== "key" ? keyName : "";
    const counts = new Map();
    for (const k of perKey) {
      for (const r of k.rows) {
        const mn = String(r?.model_name || "");
        const slash = mn.indexOf("/");
        if (slash < 0) continue;
        if (mn.slice(slash + 1) !== model) continue;
        const g = mn.slice(0, slash);
        counts.set(g, (counts.get(g) || 0) + 1);
      }
    }
    let best = "";
    let bestCount = 0;
    for (const [g, c] of counts) {
      if (c > bestCount) {
        best = g;
        bestCount = c;
      }
    }
    if (best) return best;
    return keyName && keyName !== "key" ? keyName : "";
  }

  // ---- merge: relay rows per key + local fallback for stale/failed keys ----
  const records = [];
  const seenRelay = new Set();
  const seenLocal = new Set();

  for (const k of perKey) {
    for (const r of k.rows) {
      // `/api/log/token` ids are per-token auto-increment — the main key's
      // row 1 and the gemini key's row 1 are different requests — so the
      // dedupe key must be scoped by the key fingerprint.
      const id = r?.id != null ? `${k.fp}:id:${r.id}` : r?.request_id ? `${k.fp}:rid:${r.request_id}` : null;
      if (id) {
        if (seenRelay.has(id)) continue;
        seenRelay.add(id);
      }
      records.push(newApiLogRecord(r, { quotaPerUnit }));
    }
    if (!k.fresh) {
      // providerKeyId in Magpie's usage.jsonl is sha256(apiKey)[:10] = fp.
      const keyModels = new Set(ctx.accountModels?.[k.fp] || []);
      const mine = localRecords.filter((r) => {
        if (r.providerKeyId) return r.providerKeyId === k.fp;
        return keyModels.has(r.served || r.model || "");
      });
      for (const r of mine) {
        const sig = `${r.route_id ?? ""}|${r.t ?? ""}|${r.model ?? ""}`;
        if (seenLocal.has(sig)) continue;
        seenLocal.add(sig);
        const model = r.served || r.model || "unknown";
        records.push(magpieToNewApiRecord(r, { quotaPerUnit, group: inferGroup(k.name, model) }));
      }
    }
  }

  const agg = aggregateNewApiRecords(records, { days, todayKey, recentLimit: 20 });
  const hasLogRows = perKey.some((k) => k.rows.length > 0);
  const usedLocal = perKey.some((k) => !k.fresh && records.length > 0);
  const usageSource = freshKeys > 0 ? (usedLocal ? "log+local" : "log") : records.length ? "local" : "none";
  const anyEstimated = records.some((r) => r.costEstimated);

  // ---- token/account quota (best effort; 429 is non-fatal) ----------------
  let tokenDoc = null;
  let tokenError = null;
  try {
    tokenDoc = await getJson(origin, "/api/usage/token", { key: keys[0].key, critical: true });
  } catch (e) {
    tokenError = e.code || String(e);
    if (e.code !== "rate_limited") {
      errors.push({ section: "token", key: keys[0].name, code: e.code || "error", message: e.message || String(e) });
    }
  }
  const d = tokenDoc?.data || {};
  const userQuota = d.user_quota && typeof d.user_quota === "object" ? d.user_quota : null;
  const balanceUnits =
    userQuota && userQuota.total_available != null ? Number(userQuota.total_available) : Number(d.total_available);
  const balance = tokenDoc && Number.isFinite(balanceUnits) ? { amount: balanceUnits / quotaPerUnit, currency: "USD" } : null;

  // Lifetime spend: account-level total_used when present, else token-level.
  let lifetimeCost = null;
  if (userQuota && userQuota.total_used != null) lifetimeCost = quotaToUsd(userQuota.total_used, quotaPerUnit);
  else if (d.total_used != null) lifetimeCost = quotaToUsd(d.total_used, quotaPerUnit);
  if (lifetimeCost == null && !inCooldown) {
    try {
      const bill = await getJson(origin, `/v1/dashboard/billing/usage?start_date=${todayKey}&end_date=${todayKey}`, {
        key: keys[0].key,
      });
      if (bill && bill.total_usage != null) lifetimeCost = Number(bill.total_usage) / 100;
    } catch {
      /* optional */
    }
  }

  // ---- daily spend: relay rows are real, local rows are estimated ----------
  let daily = agg.daily.map((row) => ({ ...row, standardCost: null, costEstimated: anyEstimated && row.actualCost != null }));
  // Balance-snapshot estimate only fills days that have no cost at all.
  if (balanceHistory && balanceHistory.length) {
    const estimates = estimateDailySpend(balanceHistory, days, todayKey, nowMs);
    daily = daily.map((row) => {
      if (row.actualCost != null) return row;
      const est = estimates.byDay[row.date];
      return est != null ? { ...row, actualCost: est, costEstimated: true } : row;
    });
  }
  const todayRow = daily.find((x) => x.date === todayKey) || agg.today;
  const periodCost = daily.some((x) => x.actualCost != null)
    ? numberRound(daily.reduce((s, x) => s + (x.actualCost || 0), 0))
    : null;

  const lifetimeRows = records.length
    ? records.reduce(
        (acc, r) => {
          acc.requests += 1;
          acc.totalTokens += r.inputTokens + r.outputTokens;
          return acc;
        },
        { requests: 0, totalTokens: 0 },
      )
    : null;

  // "平均响应" on the relay dashboard averages the most recent 20 calls.
  const recentDur = agg.recent.filter((r) => r.durationMs > 0).slice(0, 20);
  const recentAvgDurationMs = recentDur.length
    ? Math.round(recentDur.reduce((a, r) => a + r.durationMs, 0) / recentDur.length)
    : 0;

  return {
    ok: hasLogRows || !!tokenDoc || records.length > 0,
    balance,
    planName: d.unlimited_quota ? "按量计费 · 无限额度" : "",
    usageSource,
    keySummary: perKey.map((k) => ({
      name: k.name,
      rows: k.rows.length,
      fresh: k.fresh,
      signature: rowsSignature(k.rows),
    })),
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
      costEstimated: anyEstimated,
    },
    daily,
    models: agg.models,
    recent: agg.recent,
    lifetime: {
      requests: lifetimeRows ? lifetimeRows.requests : null,
      totalTokens: lifetimeRows ? lifetimeRows.totalTokens : null,
      actualCost: lifetimeCost == null ? null : numberRound(lifetimeCost),
      standardCost: null,
    },
    live: {
      rpm: 0,
      tpm: 0,
      avgDurationMs: recentAvgDurationMs || agg.today.avgDurationMs || 0,
      avgDurationBasis: "最近 20 次调用",
    },
    errors,
    sourceNote: tokenError ? `用量接口：${tokenError}` : "",
  };
}

export { probeNewApi };
