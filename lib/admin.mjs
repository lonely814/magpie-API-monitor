// Read-only "management" view for New-API style relays (a6 / 实惠AI).
//
// a6 documents a "系统访问令牌" (System Access Token) that authenticates
// account management APIs with two headers:
//   Authorization: <access token>        (raw, no "Bearer" prefix)
//   New-Api-User: <numeric user id>
// Endpoints used here are GET only:
//   /api/user/self                    account balance + used quota + request count
//   /api/token/                       forwarding tokens (keys masked by the relay)
//   /api/subscriptions                route pools
//   /api/marketplace/pins             pinned channels
//   /api/log/self/stat                quota/rpm/tpm for a range
//   /api/log/self                     recent consumption log rows
//   /api/data/self                    per-hour / per-model usage summary
//
// Nothing in this module creates, edits or deletes anything upstream: every
// call is a GET. The access token is stored server-side only (0600 file) and
// never leaves this plugin except in the Authorization header to the relay.

import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { getJson, normalizeOrigin } from "./http.mjs";
import { localDayStart } from "./model.mjs";

export const ADMIN_STATUS_LABEL = { 1: "启用", 2: "停用", 3: "已过期", 4: "额度用尽" };
export const LOG_TYPE_LABEL = { 1: "充值", 2: "消费", 3: "管理", 4: "系统", 5: "错误", 6: "退款" };

export function maskToken(token) {
  const s = String(token ?? "");
  if (!s) return "";
  if (s.length <= 10) return "••••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export function normalizeAdminAccount(raw) {
  if (!raw || typeof raw !== "object") return null;
  const origin = normalizeOrigin(raw.origin);
  const accessToken = typeof raw.accessToken === "string" ? raw.accessToken.trim() : "";
  const userId = Number(raw.userId);
  if (!origin || !accessToken || accessToken.length > 1024) return null;
  if (!Number.isInteger(userId) || userId <= 0) return null;
  return {
    origin,
    name: typeof raw.name === "string" ? raw.name.trim().slice(0, 80) : "",
    accessToken,
    userId,
  };
}

/** Load saved admin credentials ({origin → account}). Invalid entries dropped. */
export function loadAdminAccounts(file) {
  const out = new Map();
  try {
    const doc = JSON.parse(readFileSync(file, "utf8"));
    const list = Array.isArray(doc?.accounts) ? doc.accounts : [];
    for (const raw of list) {
      const acc = normalizeAdminAccount(raw);
      if (acc) out.set(acc.origin, acc);
    }
  } catch {
    /* first run or corrupt file */
  }
  return out;
}

export async function saveAdminAccounts(file, map) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 }).catch(() => {});
  const tmp = `${file}.tmp`;
  const accounts = [...map.values()].map((a) => ({
    origin: a.origin,
    name: a.name || "",
    accessToken: a.accessToken,
    userId: a.userId,
  }));
  await writeFile(tmp, JSON.stringify({ v: 1, accounts }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await rename(tmp, file);
  await chmod(file, 0o600).catch(() => {});
}

function envelope(doc, label) {
  if (doc && typeof doc === "object" && doc.success === false) {
    const msg = doc.message || doc.code || "请求失败";
    const err = new Error(`${label}：${msg}`);
    err.code = doc.code || "admin_error";
    throw err;
  }
  if (doc && typeof doc === "object" && "data" in doc) return doc.data;
  return doc;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function unixToIso(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

/**
 * Read the management overview for one account. Every sub-request is
 * independent: failures are collected in `errors` and the rest still renders.
 */
export async function fetchAdminOverview({ origin, accessToken, userId, days = 7, nowMs = Date.now(), todayKey }) {
  const base = normalizeOrigin(origin);
  if (!base) throw Object.assign(new Error("中转站地址无效"), { code: "bad_config" });
  const headers = { "New-Api-User": String(userId) };
  const auth = { key: accessToken, auth: "raw", headers };

  const apiGet = async (path, { label = path } = {}) => {
    const doc = await getJson(base, path, { ...auth, timeoutMs: 12_000 });
    return envelope(doc, label);
  };

  const endSec = Math.floor(nowMs / 1000);
  const spanDays = Math.max(1, Math.min(31, Number(days) || 7));
  const startMs = localDayStart(todayKey || new Date(nowMs).toISOString().slice(0, 10)).getTime() - (spanDays - 1) * 86400_000;
  const startSec = Math.floor(startMs / 1000);
  const logSpanDays = Math.min(spanDays, 15);
  const logStartSec = endSec - logSpanDays * 86400;
  const dataSpanDays = Math.min(spanDays, 30);
  const dataStartSec = endSec - dataSpanDays * 86400;

  const errors = [];
  const safe = async (label, fn) => {
    try {
      return await fn();
    } catch (e) {
      errors.push({ section: label, code: e.code || "error", message: e.message || String(e) });
      return null;
    }
  };

  const [statusDoc, selfDoc, tokensDoc, poolsDoc, pinsDoc, statDoc, logsDoc, dataDoc] = await Promise.all([
    safe("status", () => getJson(base, "/api/status", { key: "", timeoutMs: 8_000 })),
    safe("account", () => apiGet("/api/user/self", { label: "账户信息" })),
    safe("tokens", () => apiGet("/api/token/?p=1&page_size=100", { label: "令牌列表" })),
    safe("pools", () => apiGet("/api/subscriptions?p=1&page_size=100", { label: "路由池" })),
    safe("pins", () => apiGet("/api/marketplace/pins", { label: "固定渠道" })),
    safe("stat", () =>
      apiGet(`/api/log/self/stat?start_timestamp=${startSec}&end_timestamp=${endSec}`, { label: "消费统计" }),
    ),
    safe("logs", () =>
      apiGet(`/api/log/self?type=2&start_timestamp=${logStartSec}&end_timestamp=${endSec}&p=1&page_size=100`, {
        label: "消费日志",
      }),
    ),
    safe("usage", () =>
      apiGet(`/api/data/self?start_timestamp=${dataStartSec}&end_timestamp=${endSec}`, { label: "用量汇总" }),
    ),
  ]);

  const quotaPerUnit = Number(statusDoc?.data?.quota_per_unit) > 0 ? Number(statusDoc.data.quota_per_unit) : 500000;
  const usdOf = (quota) => Math.round((num(quota) / quotaPerUnit) * 1e6) / 1e6;

  const self = selfDoc && typeof selfDoc === "object" ? selfDoc : {};
  const account = {
    id: num(self.id) || Number(userId),
    username: String(self.username || ""),
    displayName: String(self.display_name || self.username || ""),
    group: String(self.group || ""),
    quotaUsd: usdOf(self.quota),
    usedQuotaUsd: usdOf(self.used_quota),
    requestCount: num(self.request_count),
    hasQuota: "quota" in self,
  };

  const tokenItems = Array.isArray(tokensDoc?.items) ? tokensDoc.items : [];
  const tokens = tokenItems.map((t) => ({
    id: num(t.id),
    name: String(t.name || ""),
    keyMasked: String(t.key || ""),
    status: num(t.status),
    statusLabel: ADMIN_STATUS_LABEL[num(t.status)] || `状态 ${num(t.status)}`,
    unlimited: t.unlimited_quota === true,
    remainUsd: t.unlimited_quota === true ? null : usdOf(t.remain_quota),
    usedUsd: usdOf(t.used_quota),
    modelLimitsEnabled: t.model_limits_enabled === true,
    modelLimits: String(t.model_limits || ""),
    group: String(t.group || ""),
    accessedAt: unixToIso(t.accessed_time),
    createdAt: unixToIso(t.created_time),
    expiredAt: num(t.expired_time) > 0 ? unixToIso(t.expired_time) : null,
    routingPreference: String(t.routing_preference || ""),
  }));

  const poolItems = Array.isArray(poolsDoc?.items) ? poolsDoc.items : [];
  const pools = poolItems.map((p) => ({
    id: num(p.id),
    model: String(p.model_name || ""),
    tokenName: String(p.token_name || ""),
    tokenId: num(p.token_id),
    health: String(p.health_status || ""),
    healthReason: String(p.health_reason || ""),
    channels: Array.isArray(p.channels) ? p.channels.length : 0,
    activeChannels: Array.isArray(p.channels) ? p.channels.filter((c) => c && c.state === "active").length : 0,
    autoChannels: Array.isArray(p.auto_channels) ? p.auto_channels.length : 0,
    fallback: p.fallback_enabled === true,
    autoPool: p.auto_pool_enabled === true,
    strategy: String(p.sort_strategy || ""),
    createdAt: unixToIso(p.created_at),
  }));

  const pinItems = Array.isArray(pinsDoc) ? pinsDoc : Array.isArray(pinsDoc?.items) ? pinsDoc.items : [];
  const pins = pinItems.map((p) => ({
    model: String(p.model_name || ""),
    tokenName: String(p.token_name || ""),
    channelName: String(p.channel_name || ""),
    channelId: num(p.channel_id),
    status: String(p.status || ""),
    effective: p.route_effective !== false,
    createdAt: unixToIso(p.created_at),
  }));

  const stat = statDoc && typeof statDoc === "object" ? statDoc : {};
  const logItems = Array.isArray(logsDoc?.items) ? logsDoc.items : [];
  const logs = logItems.map((l) => {
    let other = {};
    if (typeof l.other === "string" && l.other) {
      try {
        other = JSON.parse(l.other);
      } catch {
        other = {};
      }
    } else if (l.other && typeof l.other === "object") {
      other = l.other;
    }
    const prompt = num(l.prompt_tokens);
    const completion = num(l.completion_tokens);
    return {
      id: num(l.id),
      at: unixToIso(l.created_at),
      model: String(l.model_name || ""),
      tokenName: String(l.token_name || ""),
      quotaUsd: usdOf(l.quota),
      inputTokens: prompt,
      outputTokens: completion,
      cacheTokens: num(other.cache_tokens),
      totalTokens: prompt + completion,
      durationMs: num(l.use_time) * 1000,
      stream: l.is_stream === true,
      type: num(l.type),
      typeLabel: LOG_TYPE_LABEL[num(l.type)] || "记录",
      group: String(l.group || ""),
      routeType: String(l.route_type || ""),
    };
  });

  const dataItems = Array.isArray(dataDoc) ? dataDoc : Array.isArray(dataDoc?.items) ? dataDoc.items : [];
  const modelMap = new Map();
  for (const row of dataItems) {
    if (!row || typeof row !== "object") continue;
    const model = String(row.model_name || "unknown");
    const cur = modelMap.get(model) || { model, requests: 0, quota: 0, totalTokens: 0 };
    cur.requests += num(row.count);
    cur.quota += num(row.quota);
    cur.totalTokens += num(row.token_used);
    modelMap.set(model, cur);
  }
  const usage = [...modelMap.values()]
    .map((u) => ({ model: u.model, requests: u.requests, totalTokens: u.totalTokens, quotaUsd: usdOf(u.quota) }))
    .sort((a, b) => b.quotaUsd - a.quotaUsd || b.requests - a.requests);

  return {
    ok: errors.length < 8 || !!selfDoc,
    origin: base,
    days: spanDays,
    fetchedAt: new Date(nowMs).toISOString(),
    quotaPerUnit,
    account,
    period: {
      days: spanDays,
      quotaUsd: usdOf(stat.quota),
      rpm: num(stat.rpm),
      tpm: num(stat.tpm),
      tokens: logs.reduce((s, l) => s + l.totalTokens, 0),
    },
    tokens,
    tokenTotal: num(tokensDoc?.total) || tokens.length,
    pools,
    poolTotal: num(poolsDoc?.total) || pools.length,
    pins,
    logs,
    logTotal: num(logsDoc?.total) || logs.length,
    usage,
    errors,
  };
}

/** Validate credentials with one lightweight GET /api/user/self call. */
export async function verifyAdminAccount(account, { nowMs = Date.now() } = {}) {
  const acc = normalizeAdminAccount(account);
  if (!acc) {
    const e = new Error("请填写中转站地址、系统访问令牌与数字用户 ID");
    e.code = "bad_config";
    throw e;
  }
  const doc = await getJson(acc.origin, "/api/user/self", {
    key: acc.accessToken,
    auth: "raw",
    headers: { "New-Api-User": String(acc.userId) },
    timeoutMs: 10_000,
  });
  const self = envelope(doc, "账户信息");
  if (!self || typeof self !== "object" || (self.id != null && Number(self.id) !== acc.userId)) {
    const e = new Error("访问令牌与用户 ID 不匹配，或上游返回格式异常");
    e.code = "admin_verify_failed";
    throw e;
  }
  return {
    id: Number(self.id) || acc.userId,
    username: String(self.username || ""),
    displayName: String(self.display_name || self.username || ""),
    group: String(self.group || ""),
    verifiedAt: new Date(nowMs).toISOString(),
  };
}

/** Read every token key? Never — this module is read-only and never fetches raw keys. */
export function adminCredFor(accounts, origin) {
  const o = normalizeOrigin(origin);
  return o ? accounts.get(o) || null : null;
}
