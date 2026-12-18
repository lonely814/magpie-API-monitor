// Local HTTP service for the Magpie page: serves the UI (with a per-start
// access key) and a JSON view of every relay station's usage.
//
// Boundary: this server only ever sends GET requests upstream, and only to
// the relay's own usage endpoints, with the API key already in Magpie's
// providers.json. Keys never appear in any response the page can read.

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile, chmod, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getJson, normalizeOrigin } from "./http.mjs";
import { detectAdapter, ADAPTERS } from "./adapters.mjs";
import { aggregateRecords, dayKeys, estimateDailySpend, localDateKey, magpieRecord } from "./model.mjs";
import { createUsageLogReader, readMagpieProviders, resolveMagpieDir } from "./usage-log.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const UI_ROOT = path.join(here, "..", "ui");
const DEFAULT_PORT = 37432;
const SERVICE_NAME = "magpie-api-monitor";
const STATION_TTL_MS = 30_000;
// How long a provider that matched no adapter is skipped. Short, because a
// timeout during detection says nothing about whether the relay supports a
// usage endpoint.
const DETECT_FAIL_TTL_MS = 60_000;
const MASKED_KEY = "••••";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function errorInfo(e) {
  return { code: e?.code || "error", message: e?.message ? String(e.message) : String(e) };
}

function normalizeDays(v) {
  const n = Number(v);
  return [7, 14, 30].includes(n) ? n : 7;
}

/** Data dir for this plugin's own small files (manual stations only). */
function defaultDataDir(configDir) {
  if (process.env.MAGPIE_API_MONITOR_DIR) return process.env.MAGPIE_API_MONITOR_DIR;
  const base = resolveMagpieDir(configDir);
  return path.join(base, "api-monitor");
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function startServer({
  port = DEFAULT_PORT,
  configDir,
  options = {},
  now = () => Date.now(),
} = {}) {
  const magpieDir = resolveMagpieDir(configDir);
  const providersPath = path.join(magpieDir, "providers.json");
  const usagePath = path.join(magpieDir, "usage.jsonl");
  const balanceHistoryPath = path.join(magpieDir, "balance-history.json");
  const dataDir = defaultDataDir(configDir);
  const manualPath = path.join(dataDir, "stations.json");
  await mkdir(dataDir, { recursive: true, mode: 0o700 }).catch(() => {});

  const usageReader = createUsageLogReader(usagePath);

  // ---- manual stations (not in Magpie's providers.json) --------------------
  let manualStations = [];
  const savedManual = readJsonFile(manualPath, null);
  if (Array.isArray(savedManual?.stations)) {
    manualStations = savedManual.stations
      .filter((s) => s && typeof s === "object" && typeof s.origin === "string")
      .map((s) => ({
        id: String(s.id || ""),
        name: String(s.name || ""),
        origin: normalizeOrigin(s.origin),
        key: typeof s.key === "string" ? s.key : "",
      }))
      .filter((s) => s.origin);
  }

  async function saveManualStations() {
    await mkdir(dataDir, { recursive: true, mode: 0o700 }).catch(() => {});
    const tmp = `${manualPath}.tmp`;
    await writeFile(tmp, JSON.stringify({ v: 1, stations: manualStations }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await rename(tmp, manualPath);
    await chmod(manualPath, 0o600).catch(() => {});
  }

  // ---- per-start secrets / allow lists -------------------------------------
  const KEY = randomBytes(24).toString("base64url");
  let actualPort = 0;
  let OWN_ORIGINS = new Set();
  let ALLOWED_HOSTS = new Set();

  function bindPort(p) {
    actualPort = p;
    OWN_ORIGINS = new Set([`http://127.0.0.1:${p}`, `http://localhost:${p}`]);
    ALLOWED_HOSTS = new Set([`127.0.0.1:${p}`, `localhost:${p}`]);
  }

  const hostAllowed = (req) => ALLOWED_HOSTS.has(String(req.headers.host || "").toLowerCase());
  const originAllowed = (req) => {
    const o = req.headers.origin;
    return o === undefined || o === "null" || OWN_ORIGINS.has(o);
  };
  const corsHeaders = (req) => {
    const o = req.headers.origin;
    const h = { vary: "Origin" };
    if (o === "null") h["access-control-allow-origin"] = "null";
    else if (o && OWN_ORIGINS.has(o)) h["access-control-allow-origin"] = o;
    return h;
  };
  const keyOk = (req) => {
    const got = Buffer.from(String(req.headers["x-api-monitor-key"] || ""));
    const want = Buffer.from(KEY);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  const send = (req, res, status, body, type = "application/json; charset=utf-8", { cors = false } = {}) => {
    const payload = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
    const headers = {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    };
    if (cors) Object.assign(headers, corsHeaders(req));
    res.writeHead(status, headers);
    res.end(payload);
  };

  // ---- station discovery ----------------------------------------------------
  // Magpie's providers.json is the source of truth for "which relays does
  // Magpie have a key for". A provider counts as a relay when one of the
  // adapters answers its usage endpoint. The probe result is cached so the
  // 30s poll does not re-detect every provider each time.

  /** @type {Map<string, {kind:string, kindLabel:string}>} */
  const detected = new Map(); // `${origin}#${keyFingerprint}` → adapter meta
  const failedDetect = new Map(); // same key → { at, error }
  let stationCache = new Map(); // station id → { at, data }
  const stationFlights = new Map();

  function detectKey(origin, key) {
    return `${origin}#${String(key).slice(-8)}`;
  }

  async function resolveKind(origin, key) {
    const dk = detectKey(origin, key);
    let meta = detected.get(dk);
    if (meta) return meta;
    const fail = failedDetect.get(dk);
    if (fail && now() - fail.at < DETECT_FAIL_TTL_MS) return null;
    meta = await detectAdapter(origin, key);
    if (meta) {
      detected.set(dk, meta);
      failedDetect.delete(dk);
    } else {
      failedDetect.set(dk, { at: now() });
    }
    return meta;
  }

  async function discoverStations() {
    const providers = readMagpieProviders(providersPath);
    const seenOrigins = new Set();
    const jobs = [];
    for (const p of providers) {
      seenOrigins.add(p.origin);
      jobs.push({ source: "magpie", providerId: p.providerId, name: p.name, origin: p.origin, host: p.host, key: p.key });
    }
    for (const m of manualStations) {
      if (seenOrigins.has(m.origin)) continue;
      seenOrigins.add(m.origin);
      jobs.push({
        source: "manual",
        providerId: "",
        name: m.name || hostLabel(m.origin),
        origin: m.origin,
        host: hostLabel(m.origin),
        key: m.key,
        id: m.id || `manual:${m.origin}`,
      });
    }
    // Detection runs concurrently so one slow relay does not hold up others.
    const metas = await Promise.all(jobs.map((j) => resolveKind(j.origin, j.key)));
    const out = [];
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i];
      const meta = metas[i];
      if (j.source === "magpie" && !meta) continue;
      out.push({
        id: j.source === "magpie" ? `magpie:${j.providerId}` : j.id,
        source: j.source,
        providerId: j.providerId,
        name: j.name,
        origin: j.origin,
        host: j.host,
        key: j.key,
        kind: meta?.kind || "",
        kindLabel: meta?.kindLabel || "",
      });
    }
    return out;
  }

  function hostLabel(origin) {
    try {
      return new URL(origin).host;
    } catch {
      return origin;
    }
  }

  /**
   * Balance snapshots Magpie recorded for the provider(s) served by this
   * origin. balance-history.json keys are `${providerId}|…`; several
   * provider entries can point at the same relay origin, so every matching
   * provider id is merged and deduped by timestamp.
   */
  function readBalanceHistory(station) {
    const all = readJsonFile(balanceHistoryPath, null);
    if (!all || typeof all !== "object") return [];
    const ids = new Set();
    if (station.providerId) ids.add(station.providerId);
    for (const p of readMagpieProviders(providersPath)) {
      if (p.origin === station.origin) ids.add(p.providerId);
    }
    if (!ids.size) return [];
    const byAt = new Map();
    for (const [k, arr] of Object.entries(all)) {
      const pid = String(k).split("|")[0];
      if (!ids.has(pid) || !Array.isArray(arr)) continue;
      for (const h of arr) {
        const at = Date.parse(h?.at);
        const amount = Number(h?.amount);
        if (Number.isFinite(at) && Number.isFinite(amount)) byAt.set(at, { at, amount });
      }
    }
    return [...byAt.values()].sort((a, b) => a.at - b.at);
  }

  async function loadOne(station, days) {
    const todayKey = localDateKey(new Date(now()));
    const keys = new Set(dayKeys(todayKey, days));
    const localRecords = usageReader.entriesFor(keys, station.host);
    const balanceHistory = station.kind === "newapi" ? readBalanceHistory(station) : [];

    const adapter = ADAPTERS[station.kind];
    let data;
    if (!adapter) {
      data = {
        ok: false,
        balance: null,
        planName: "",
        usageSource: "none",
        today: emptyToday(),
        period: { days, requests: 0, totalTokens: 0, actualCost: null, costEstimated: false },
        daily: [],
        models: [],
        recent: [],
        lifetime: null,
        live: { rpm: 0, tpm: 0, avgDurationMs: 0 },
        errors: [{ section: "detect", code: "unknown_kind", message: "未识别该中转站的用量接口" }],
      };
    } else {
      data = await adapter.load({
        origin: station.origin,
        key: station.key,
        todayKey,
        days,
        localRecords,
        balanceHistory,
        nowMs: now(),
      });
    }
    // New-API relays keep their request data in Magpie's local usage log, so
    // even when the relay rate-limits the quota call (429) or is briefly down,
    // the station still has real numbers to show. Merge them in and demote
    // the rate-limit to a note instead of dropping the card's data.
    if (station.kind === "newapi" && data.errors?.some((e) => e.code === "rate_limited")) {
      const agg = aggregateRecords(localRecords.map(magpieRecord), { days, todayKey, recentLimit: 20 });
      const estimates = estimateDailySpend(balanceHistory, days, todayKey, now());
      const daily = agg.daily.map((row) => ({
        ...row,
        actualCost: estimates.byDay[row.date] != null ? estimates.byDay[row.date] : null,
        standardCost: null,
        costEstimated: estimates.byDay[row.date] != null,
      }));
      const todayRow = daily.find((x) => x.date === todayKey) || agg.today;
      data = {
        ...data,
        ok: true,
        usageSource: "local",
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
          actualCost: daily.some((x) => x.actualCost != null)
            ? Math.round(daily.reduce((s, x) => s + (x.actualCost || 0), 0) * 1e6) / 1e6
            : null,
          costEstimated: true,
        },
        daily,
        models: agg.models,
        recent: agg.recent,
        stale: false,
      };
    }
    return {
      id: station.id,
      source: station.source,
      providerId: station.providerId || undefined,
      name: station.name,
      origin: station.origin,
      host: station.host,
      kind: station.kind,
      kindLabel: station.kindLabel,
      keyMasked: station.key ? `${station.key.slice(0, 4)}••••${station.key.slice(-4)}` : "",
      hasKey: !!station.key,
      fetchedAt: new Date(now()).toISOString(),
      ...data,
    };
  }

  function emptyToday() {
    return {
      requests: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      actualCost: null,
      standardCost: null,
      avgDurationMs: null,
      avgFirstTokenMs: null,
      costEstimated: false,
    };
  }

  async function getStations({ days = 7, force = false } = {}) {
    const stations = await discoverStations();
    const t = now();
    const out = await Promise.all(
      stations.map(async (st) => {
        const cacheKey = `${st.id}#${days}`;
        const hit = stationCache.get(cacheKey);
        if (!force && hit && t - hit.at < STATION_TTL_MS) {
          return { ...hit.data, stale: false };
        }
        let flight = stationFlights.get(cacheKey);
        if (!flight) {
          flight = loadOne(st, days)
            .then((data) => {
              // A rate-limited (429) response keeps the last good payload so
              // the page shows stale numbers with a note instead of blanks.
              const prev = stationCache.get(cacheKey)?.data;
              const rateLimited = Array.isArray(data.errors) && data.errors.some((e) => e.code === "rate_limited");
              if (rateLimited && prev && prev.ok) {
                const merged = {
                  ...prev,
                  balance: prev.balance,
                  today: prev.today,
                  period: prev.period,
                  daily: prev.daily,
                  models: prev.models,
                  recent: prev.recent,
                  lifetime: prev.lifetime,
                  live: prev.live,
                  stale: true,
                  fetchedAt: new Date(now()).toISOString(),
                  errors: data.errors,
                };
                stationCache.set(cacheKey, { at: now(), data: merged });
                return merged;
              }
              stationCache.set(cacheKey, { at: now(), data });
              return data;
            })
            .finally(() => stationFlights.delete(cacheKey));
          stationFlights.set(cacheKey, flight);
        }
        return flight;
      }),
    );
    return {
      ok: true,
      service: SERVICE_NAME,
      days,
      fetchedAt: new Date(now()).toISOString(),
      magpieDir,
      stations: out,
    };
  }

  // ---- HTTP handler ---------------------------------------------------------
  const server = createServer(async (req, res) => {
    try {
      if (!hostAllowed(req)) {
        send(req, res, 403, { error: "forbidden host" });
        return;
      }
      const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort || port}`);
      const pathname = url.pathname;

      if (pathname.startsWith("/api/")) {
        if (!originAllowed(req)) {
          send(req, res, 403, { error: "forbidden origin" });
          return;
        }
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            vary: "Origin",
            "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
            "access-control-allow-headers": "content-type, x-api-monitor-key",
            "access-control-max-age": "600",
            ...corsHeaders(req),
          });
          res.end();
          return;
        }
        if (pathname === "/api/ping") {
          send(req, res, 200, { ok: true, service: SERVICE_NAME, version: "0.1.0" }, "application/json; charset=utf-8", { cors: true });
          return;
        }
        if (!keyOk(req)) {
          send(req, res, 401, { error: "unauthorized" }, "application/json; charset=utf-8", { cors: true });
          return;
        }

        if (req.method === "GET" && pathname === "/api/stations") {
          const days = normalizeDays(url.searchParams.get("days"));
          const force = url.searchParams.get("refresh") === "1";
          const out = await getStations({ days, force });
          send(req, res, 200, out, "application/json; charset=utf-8", { cors: true });
          return;
        }

        if (req.method === "GET" && pathname === "/api/config") {
          send(
            req,
            res,
            200,
            {
              service: SERVICE_NAME,
              version: "0.1.0",
              daysOptions: [7, 14, 30],
              dataDir,
              magpieDir,
            },
            "application/json; charset=utf-8",
            { cors: true },
          );
          return;
        }

        // Manual stations: add, remove. Keys stay server-side (0600 file).
        if (req.method === "GET" && pathname === "/api/stations/manual") {
          send(
            req,
            res,
            200,
            {
              stations: manualStations.map((s) => ({
                id: s.id,
                name: s.name,
                origin: s.origin,
                keyMasked: s.key ? `${s.key.slice(0, 4)}••••${s.key.slice(-4)}` : "",
              })),
            },
            "application/json; charset=utf-8",
            { cors: true },
          );
          return;
        }

        if (req.method === "POST" && pathname === "/api/stations/manual") {
          const body = await readBody(req);
          let patch;
          try {
            patch = JSON.parse(body || "{}");
          } catch {
            send(req, res, 400, { error: "请求体不是合法 JSON" }, "application/json; charset=utf-8", { cors: true });
            return;
          }
          const origin = normalizeOrigin(patch?.origin);
          const key = typeof patch?.key === "string" ? patch.key.trim() : "";
          const name = typeof patch?.name === "string" ? patch.name.trim() : "";
          if (!origin) {
            send(req, res, 400, { error: "地址必须是 http:// 或 https:// 开头的 URL" }, "application/json; charset=utf-8", { cors: true });
            return;
          }
          if (!key) {
            send(req, res, 400, { error: "请填写 API Key" }, "application/json; charset=utf-8", { cors: true });
            return;
          }
          if (key.length > 512) {
            send(req, res, 400, { error: "API Key 过长" }, "application/json; charset=utf-8", { cors: true });
            return;
          }
          const id = `manual:${origin}`;
          manualStations = manualStations.filter((s) => s.origin !== origin && s.id !== id);
          manualStations.push({ id, name: name || hostLabel(origin), origin, key });
          failedDetect.delete(detectKey(origin, key));
          detected.delete(detectKey(origin, key));
          stationCache = new Map();
          await saveManualStations();
          send(req, res, 200, await getStations({ days: 7, force: true }), "application/json; charset=utf-8", { cors: true });
          return;
        }

        if (req.method === "DELETE" && pathname === "/api/stations/manual") {
          const origin = normalizeOrigin(url.searchParams.get("origin"));
          if (!origin) {
            send(req, res, 400, { error: "缺少 origin 参数" }, "application/json; charset=utf-8", { cors: true });
            return;
          }
          const before = manualStations.length;
          manualStations = manualStations.filter((s) => s.origin !== origin);
          await saveManualStations();
          stationCache = new Map();
          send(req, res, 200, { ok: true, removed: before - manualStations.length }, "application/json; charset=utf-8", { cors: true });
          return;
        }

        send(req, res, 404, { error: "not found" }, "application/json; charset=utf-8", { cors: true });
        return;
      }

      // ---- static UI ----
      if (req.method !== "GET" && req.method !== "HEAD") {
        send(req, res, 405, { error: "method not allowed" });
        return;
      }
      if (pathname === "/" || pathname === "/index.html") {
        // Document navigation only: the page carries the per-start key, so a
        // cross-site fetch must not be able to read it.
        if (req.headers.origin !== undefined) {
          send(req, res, 403, "navigation only", "text/plain; charset=utf-8");
          return;
        }
        const dest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
        if (dest && dest !== "document" && dest !== "iframe") {
          send(req, res, 403, "navigation only", "text/plain; charset=utf-8");
          return;
        }
        const html = (await readFile(path.join(UI_ROOT, "index.html"), "utf8")).replace("__MONITOR_KEY__", KEY);
        send(req, res, 200, html, "text/html; charset=utf-8");
        return;
      }
      const rel = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
      const target = path.resolve(UI_ROOT, rel);
      if (!target.startsWith(UI_ROOT + path.sep) || !existsSync(target) || !statSync(target).isFile()) {
        send(req, res, 404, "Not Found", "text/plain; charset=utf-8");
        return;
      }
      const data = await readFile(target);
      send(req, res, 200, data, MIME[path.extname(target).toLowerCase()] || "application/octet-stream");
    } catch (e) {
      try {
        send(req, res, 500, { error: e?.message ? String(e.message) : String(e) }, "application/json; charset=utf-8", { cors: true });
      } catch {
        /* socket already gone */
      }
    }
  });

  // ---- bind (tolerate a previous instance still shutting down) ------------
  async function bindOnce(p) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        server.removeListener("listening", onOk);
        server.removeListener("error", onErr);
      };
      const onOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const addr = server.address();
        bindPort(typeof addr === "object" && addr ? addr.port : p);
        resolve(true);
      };
      const onErr = (e) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (e?.code === "EADDRINUSE" || e?.code === "EACCES") resolve(false);
        else reject(e);
      };
      server.once("listening", onOk);
      server.once("error", onErr);
      try {
        server.listen(p, "127.0.0.1");
      } catch (e) {
        onErr(e);
      }
    });
  }

  const deadline = Date.now() + 15_000;
  for (;;) {
    if (await bindOnce(port)) break;
    if (Date.now() >= deadline) {
      throw new Error(`端口 ${port} 被其他程序占用，请在插件选项或配置中修改 port`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  return {
    server,
    port: actualPort,
    close: () =>
      new Promise((r) => {
        if (server.listening) server.close(() => r());
        else r();
      }),
  };
}
