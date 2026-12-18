// Read Magpie's own local files: providers.json (relay API keys Magpie holds)
// and usage.jsonl (per-request log Magpie writes for every gateway call).
// Both are read-only here; keys never leave this module except to call the
// relay's own usage endpoint.

import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function defaultMagpieConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? path.join(xdg, "magpie") : path.join(os.homedir(), ".config", "magpie");
  return base;
}

export function resolveMagpieDir(configDir) {
  if (configDir) return configDir;
  return defaultMagpieConfigDir();
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function originFromUrl(raw) {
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

function hostOf(origin) {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Relays Magpie is configured with, one per origin that carries an API key.
 * Returns [{ providerId, name, origin, host, key }].
 */
export function readMagpieProviders(providersPath) {
  const doc = readJson(providersPath);
  const list = Array.isArray(doc?.providers) ? doc.providers : [];
  const seen = new Map();
  for (const p of list) {
    if (!p || typeof p !== "object") continue;
    const key = typeof p.key === "string" ? p.key.trim() : "";
    if (!key) continue;
    const origin =
      originFromUrl(p.chat) || originFromUrl(p.responses) || originFromUrl(p.baseUrl) || originFromUrl(p.website);
    if (!origin) continue;
    if (seen.has(origin)) continue;
    seen.set(origin, {
      providerId: String(p.id || origin),
      name: String(p.name || p.id || origin),
      origin,
      host: hostOf(origin),
      key,
    });
  }
  return [...seen.values()];
}

function parseLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Read usage.jsonl entries newer than `sinceMs`.
 * Caches the parsed tail by file mtime/size so a 30s poll does not re-parse a
 * large log every time. Returns raw entry objects.
 */
export function createUsageLogReader(usagePath) {
  let cache = { key: "", entries: [] };

  function signature() {
    try {
      const st = statSync(usagePath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "";
    }
  }

  function readAll() {
    const sig = signature();
    if (!sig) {
      cache = { key: "", entries: [] };
      return cache.entries;
    }
    if (cache.key === sig) return cache.entries;
    let text = "";
    try {
      text = readFileSync(usagePath, "utf8");
    } catch {
      cache = { key: "", entries: [] };
      return cache.entries;
    }
    const entries = [];
    for (const line of text.split(/\r?\n/)) {
      const doc = parseLine(line);
      if (doc && typeof doc === "object") entries.push(doc);
    }
    cache = { key: sig, entries };
    return entries;
  }

  return {
    /** Entries whose local date key is inside `keySet` (and optional host match). */
    entriesFor(keySet, host = "") {
      const h = String(host || "").toLowerCase();
      const out = [];
      for (const e of readAll()) {
        if (h && String(e.host || "").toLowerCase() !== h) continue;
        const t = Date.parse(e.t);
        if (!Number.isFinite(t)) continue;
        out.push({ ...e, _ms: t });
      }
      return out;
    },
  };
}
