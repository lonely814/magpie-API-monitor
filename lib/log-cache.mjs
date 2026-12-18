// Persistent roll-up cache for relay request logs.
//
// New-API's `/api/log/token` returns at most the newest `MaxRecentItems`
// (1000) rows per token and ignores paging/date filters. By keeping every row
// we have ever seen per origin+key and merging on each successful fetch, days
// that fall out of the relay's window stay visible locally.

import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_AGE_DAYS = 31;
const MAX_ROWS_PER_KEY = 20_000;
const MAX_KEYS = 64;
const FLUSH_DEBOUNCE_MS = 2_000;

function rowKey(raw) {
  if (raw && raw.id != null) return `id:${raw.id}`;
  if (raw && raw.request_id) return `rid:${raw.request_id}`;
  return `t:${raw?.created_at ?? ""}:${raw?.model_name ?? ""}:${raw?.quota ?? ""}:${raw?.prompt_tokens ?? ""}`;
}

export function createLogCache(dataDir, { now = () => Date.now() } = {}) {
  const file = path.join(dataDir, "log-cache.json");
  /** @type {Record<string, {updatedAt:number, rows: any[]}>} */
  const store = {};
  try {
    const doc = JSON.parse(readFileSync(file, "utf8"));
    if (doc && typeof doc === "object" && doc.keys && typeof doc.keys === "object") {
      for (const [k, entry] of Object.entries(doc.keys)) {
        if (entry && Array.isArray(entry.rows)) {
          store[k] = { updatedAt: Number(entry.updatedAt) || 0, rows: entry.rows };
        }
      }
    }
  } catch {
    /* first run or corrupt cache: start empty */
  }

  let timer = null;
  let flushing = null;

  function prune(rows, nowMs) {
    const cutoff = nowMs - MAX_AGE_DAYS * 24 * 3600 * 1000;
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      const at = Number(r?.created_at) * 1000;
      if (!Number.isFinite(at) || at < cutoff) continue;
      const key = rowKey(r);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
    }
    if (out.length > MAX_ROWS_PER_KEY) {
      out.sort((a, b) => Number(b.created_at) - Number(a.created_at));
      out.length = MAX_ROWS_PER_KEY;
    }
    return out;
  }

  function snapshot() {
    const keys = {};
    for (const [k, entry] of Object.entries(store)) keys[k] = entry;
    return { v: 1, savedAt: new Date(now()).toISOString(), keys };
  }

  async function flush() {
    try {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(snapshot()) + "\n", { encoding: "utf8", mode: 0o600 });
      await rename(tmp, file);
    } catch {
      /* best effort */
    }
  }

  function scheduleFlush() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flushing = flush().finally(() => {
        flushing = null;
      });
    }, FLUSH_DEBOUNCE_MS);
    timer.unref?.();
  }

  return {
    /** Cached rows for an origin+key fingerprint (newest first). */
    get(origin, fp) {
      const entry = store[`${origin}|${fp}`];
      if (!entry) return { rows: [], updatedAt: 0 };
      return { rows: entry.rows.slice(), updatedAt: entry.updatedAt };
    },

    /**
     * Merge freshly fetched rows into the cache. Returns the merged list
     * (newest first) so the caller can aggregate over the full retained history.
     */
    update(origin, fp, rows) {
      if (!Array.isArray(rows) || !rows.length) return store[`${origin}|${fp}`]?.rows.slice() || [];
      const k = `${origin}|${fp}`;
      const prev = store[k]?.rows || [];
      if (!store[k] && Object.keys(store).length >= MAX_KEYS) {
        // Drop the least recently updated key to bound the file size.
        let oldest = "";
        for (const [name, entry] of Object.entries(store)) {
          if (!oldest || entry.updatedAt < store[oldest].updatedAt) oldest = name;
        }
        if (oldest) delete store[oldest];
      }
      const merged = prune([...rows, ...prev], now());
      merged.sort((a, b) => Number(b.created_at) - Number(a.created_at));
      store[k] = { updatedAt: now(), rows: merged };
      scheduleFlush();
      return merged.slice();
    },

    flush: async () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (flushing) await flushing;
      await flush();
    },
  };
}
