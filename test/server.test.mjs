import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startServer } from "../lib/server.mjs";
import { startMockRelay, writeMagpieDir } from "./mock-relay.mjs";
import {
  aggregateRecords,
  bucketsFromIcodeDaily,
  dayKeys,
  estimateDailySpend,
  icodeRecord,
  isIcodeUsage,
  isNewApiToken,
  localDateKey,
  magpieRecord,
  modelsFromIcodeStats,
} from "../lib/model.mjs";

async function boot(relay, dir = mkdtempSync(path.join(tmpdir(), "apimon-"))) {
  const srv = await startServer({ port: 0, configDir: dir, options: { port: 0 } });
  const base = `http://127.0.0.1:${srv.port}`;
  const html = await fetch(base + "/").then((r) => r.text());
  const key = /name="api-monitor-key" content="([^"]+)"/.exec(html)?.[1];
  assert.ok(key && key.length > 16, "page carries a per-start key");
  const headers = { "x-api-monitor-key": key };
  const get = (p) => fetch(base + p, { headers }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const post = (p, body) =>
    fetch(base + p, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({
      status: r.status,
      body: await r.json(),
    }));
  const del = (p) => fetch(base + p, { method: "DELETE", headers }).then(async (r) => ({ status: r.status, body: await r.json() }));
  return { ...srv, base, key, headers, get, post, del, dir };
}

// ---- pure model tests ------------------------------------------------------

test("model: iCode records aggregate by local day and model", () => {
  const now = Date.now();
  const recs = [
    icodeRecord({ created_at: new Date(now - 1000).toISOString(), model: "m1", input_tokens: 100, output_tokens: 20, cache_read_tokens: 50, total_cost: 1, actual_cost: 0.2, duration_ms: 1000, first_token_ms: 500 }),
    icodeRecord({ created_at: new Date(now - 2000).toISOString(), model: "m1", input_tokens: 200, output_tokens: 10, cache_read_tokens: 0, total_cost: 2, actual_cost: 0.3, duration_ms: 3000, first_token_ms: 1500 }),
    icodeRecord({ created_at: new Date(now - 3000).toISOString(), model: "m2", input_tokens: 50, output_tokens: 5, cache_read_tokens: 0, total_cost: 0.5, actual_cost: 0.05, duration_ms: 500, first_token_ms: 200 }),
  ];
  const todayKey = localDateKey(new Date());
  const agg = aggregateRecords(recs, { days: 7, todayKey });
  assert.equal(agg.today.requests, 3);
  assert.equal(agg.today.totalTokens, 100 + 20 + 50 + 200 + 10 + 50 + 5);
  assert.equal(Math.round(agg.today.actualCost * 100) / 100, 0.55);
  assert.equal(agg.models[0].model, "m1");
  assert.equal(agg.models.length, 2);
  assert.equal(agg.recent[0].model, "m1", "newest first");
  assert.equal(agg.recent[0].durationMs, 1000);
});

test("model: Magpie usage lines map into the same record shape", () => {
  const now = Date.now();
  const r = magpieRecord({
    t: new Date(now).toISOString(),
    provider: "shihui",
    host: "shihui.fun",
    model: "gpt-6.3-astra",
    in: 100,
    out: 10,
    cache_read: 40,
    ms: 2000,
    ttft_ms: 800,
    status: 200,
    effort: "high",
  });
  assert.equal(r.totalTokens, 150);
  assert.equal(r.failed, false);
  assert.equal(r.durationMs, 2000);
  const bad = magpieRecord({ t: new Date(now).toISOString(), in: 0, out: 0, status: 502 });
  assert.equal(bad.failed, true);
});

test("model: iCode daily_usage buckets fill the 7-day window", () => {
  const todayKey = localDateKey(new Date());
  const keys = dayKeys(todayKey, 7);
  const daily = bucketsFromIcodeDaily([{ date: todayKey, requests: 5, input_tokens: 10, output_tokens: 2, cache_read_tokens: 3, total_tokens: 15, cost: 1.2, actual_cost: 0.3 }], { days: 7, todayKey });
  assert.equal(daily.length, 7);
  assert.equal(daily[6].date, todayKey);
  assert.equal(daily[6].requests, 5);
  assert.equal(daily[6].totalTokens, 15);
  assert.equal(daily[0].date, keys[0]);
  assert.equal(daily[0].requests, 0);
});

test("model: iCode model_stats map into the model table", () => {
  const models = modelsFromIcodeStats([
    { model: "a", requests: 2, input_tokens: 10, output_tokens: 2, cache_read_tokens: 5, total_tokens: 17, cost: 1, actual_cost: 0.2 },
    { model: "b", requests: 1, input_tokens: 100, output_tokens: 1, cache_read_tokens: 0, total_tokens: 101, cost: 2, actual_cost: 0.4 },
  ]);
  assert.equal(models[0].model, "b");
  assert.equal(models[0].actualCost, 0.4);
});

test("model: payload shape detection", () => {
  assert.equal(isIcodeUsage({ balance: 1, daily_usage: [] }), true);
  assert.equal(isIcodeUsage({ object: "list", total_usage: 1 }), false);
  assert.equal(isNewApiToken({ data: { object: "token_usage" } }), true);
  assert.equal(isNewApiToken({ data: { user_quota: { total_available: 1 } } }), true);
  assert.equal(isNewApiToken({ message: "ok" }), false);
});

test("model: daily spend estimate uses balance snapshots, skips recharges", () => {
  const todayKey = localDateKey(new Date());
  const now = Date.now();
  const dayStart = new Date(`${todayKey}T00:00:00`).getTime();
  const history = [
    { at: dayStart - 3600_000, amount: 10 },
    { at: dayStart + 60_000, amount: 9.5 },
    { at: now, amount: 9.0 },
  ];
  const { byDay } = estimateDailySpend(history, 7, todayKey, now);
  assert.equal(byDay[todayKey], 1);
  const recharged = [
    { at: dayStart - 3600_000, amount: 10 },
    { at: now, amount: 20 },
  ];
  assert.equal(estimateDailySpend(recharged, 7, todayKey, now).byDay[todayKey], undefined);
});

// ---- server tests ----------------------------------------------------------

test("server: discovers iCode relay from Magpie providers and reads usage", async () => {
  const relay = startMockRelay({ key: "sk-icode-abcdef123456" });
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  writeMagpieDir(dir, { origin: addr.origin, key: relay.key, host: `127.0.0.1:${addr.port}`, name: "A · iCode" });
  const srv = await boot(relay, dir);
  try {
    const r = await srv.get("/api/stations?days=7");
    assert.equal(r.status, 200);
    assert.equal(r.body.stations.length, 1);
    const st = r.body.stations[0];
    assert.equal(st.kind, "icode");
    assert.equal(st.name, "A · iCode");
    assert.equal(st.balance.amount, 12.34);
    assert.equal(st.ok, true);
    assert.equal(st.today.requests, 2);
    assert.equal(st.today.totalTokens, 3650);
    assert.equal(st.models.length, 2);
    assert.equal(st.usageSource, "records");
    assert.equal(st.recent.length, 3, "recent list covers the whole 7-day window");
    assert.equal(st.keyMasked, "sk-i••••3456");
    assert.ok(!JSON.stringify(r.body).includes(relay.key), "raw key never leaves the server");
    assert.ok(!relay.state.calls.some((c) => c.startsWith("POST")), "server only sends GET upstream");
  } finally {
    await srv.close();
    await relay.close();
  }
});

test("server: New-API relay reads /api/log/token for exact cost, tokens and model groups", async () => {
  const relay = startMockRelay({ key: "sk-shihui-abcdef1234", mode: "newapi" });
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  writeMagpieDir(dir, { origin: addr.origin, key: relay.key, host: `127.0.0.1:${addr.port}`, name: "实惠AI", providerId: "shihui" });
  const srv = await boot(relay, dir);
  try {
    const r = await srv.get("/api/stations?days=7");
    assert.equal(r.status, 200);
    assert.equal(r.body.stations.length, 1);
    const st = r.body.stations[0];
    assert.equal(st.kind, "newapi");
    assert.equal(st.ok, true);
    // 1,000,000 quota units / 500,000 per USD = $2.00
    assert.equal(st.balance.amount, 2);
    assert.equal(st.usageSource, "log");
    assert.equal(st.today.requests, 2);
    // "Token" = prompt + completion (input + output), not cache-included
    assert.equal(st.today.totalTokens, 176385 + 704 + 9206 + 52);
    assert.equal(st.today.inputTokens, 176385 + 9206);
    assert.equal(st.today.outputTokens, 704 + 52);
    assert.equal(st.today.cacheReadTokens, 150028);
    // real per-request cost from quota: (8971 + 15040) / 500000
    assert.ok(Math.abs(st.today.actualCost - (8971 + 15040) / 500000) < 1e-9);
    assert.equal(st.today.costEstimated, false);
    // lifetime spend: total_used 3,500,000 / 500,000 = $7
    assert.equal(st.lifetime.actualCost, 7);
    // recent rows carry real duration (use_time s), ttft (frt ms) and cost
    const top = st.recent[0];
    assert.equal(top.model, "gpt-6.3-astra");
    assert.equal(top.totalTokens, 9206 + 52);
    assert.equal(top.durationMs, 3000);
    assert.equal(top.firstTokenMs, 1200);
    assert.ok(Math.abs(top.actualCost - 15040 / 500000) < 1e-9);
    // model breakdown keyed by routing group, matching the relay dashboard
    const names = st.models.map((m) => m.model).sort();
    assert.deepEqual(names, ["shihui-g108/gpt-6.3-astra", "shihui-g95/gpt-6.3-astra"]);
    const g95 = st.models.find((m) => m.model === "shihui-g95/gpt-6.3-astra");
    assert.equal(g95.requests, 1);
    assert.equal(g95.totalTokens, 176385 + 704);
    assert.ok(Math.abs(g95.actualCost - 8971 / 500000) < 1e-9);
    assert.deepEqual(st.errors, []);
    // No iCode paths were hit for a New-API relay.
    assert.ok(!relay.state.calls.some((c) => c.startsWith("GET /v1/usage?")));
  } finally {
    await srv.close();
    await relay.close();
  }
});

test("server: New-API relay falls back to local usage log when /api/log/token is unavailable", async () => {
  const relay = startMockRelay({ key: "sk-shihui-abcdef1234", mode: "newapi" });
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  writeMagpieDir(dir, { origin: addr.origin, key: relay.key, host: `127.0.0.1:${addr.port}`, name: "实惠AI", providerId: "shihui" });
  // A copy of the server config against an origin where only token/status work:
  // the mock's /api/log/token exists, so point it at a path that 404s by using
  // a second mock in icode mode for the log call? Simpler: monkey-patch fetch
  // for this origin's /api/log/token to 404.
  const srv = await boot(relay, dir);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/api/log/token")) {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
    }
    return origFetch(url, init);
  };
  try {
    const r = await srv.get("/api/stations?days=7");
    assert.equal(r.status, 200);
    const st = r.body.stations[0];
    assert.equal(st.usageSource, "local");
    assert.equal(st.today.requests, 2);
    // New-API convention: Token = input + output; cache shown separately.
    assert.equal(st.today.totalTokens, 1000 + 100 + 2000 + 50);
    assert.equal(st.today.cacheReadTokens, 500);
    // balance snapshots ($50 → $49.50) give today's spend estimate
    assert.equal(st.today.costEstimated, true);
    assert.equal(st.today.actualCost, 0.5);
    assert.ok(st.errors.some((e) => e.section === "log"));
  } finally {
    globalThis.fetch = origFetch;
    await srv.close();
    await relay.close();
  }
});

test("server: 30-day window splits iCode records into 7-day chunks", async () => {
  const relay = startMockRelay({ key: "sk-icode-abcdef123456" });
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  writeMagpieDir(dir, { origin: addr.origin, key: relay.key, host: `127.0.0.1:${addr.port}`, name: "A · iCode" });
  const srv = await boot(relay, dir);
  try {
    const r = await srv.get("/api/stations?days=30");
    assert.equal(r.status, 200);
    const st = r.body.stations[0];
    assert.equal(st.ok, true);
    assert.deepEqual(st.errors, []);
    assert.equal(st.daily.length, 30);
    assert.equal(st.today.requests, 2);
    const recordCalls = relay.state.calls.filter((c) => c.startsWith("GET /v1/usage/records"));
    assert.ok(recordCalls.length >= 5, `records split across chunks, got ${recordCalls.length}`);
  } finally {
    await srv.close();
    await relay.close();
  }
});

test("server: rejects requests without the per-start key", async () => {
  const relay = startMockRelay();
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  writeMagpieDir(dir, { origin: addr.origin, key: relay.key, host: `127.0.0.1:${addr.port}` });
  const srv = await boot(relay, dir);
  try {
    const r = await fetch(srv.base + "/api/stations");
    assert.equal(r.status, 401);
    const bad = await fetch(srv.base + "/api/stations", { headers: { "x-api-monitor-key": "wrong" } });
    assert.equal(bad.status, 401);
  } finally {
    await srv.close();
    await relay.close();
  }
});

test("server: manual station add, detect, persist and delete", async () => {
  const relay = startMockRelay({ key: "sk-manual-9876543210" });
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  // Empty Magpie providers: the station only exists after manual add.
  writeFileSync(path.join(dir, "providers.json"), JSON.stringify({ providers: [] }));
  const srv = await boot(relay, dir);
  try {
    const empty = await srv.get("/api/stations?days=7");
    assert.equal(empty.body.stations.length, 0);

    const added = await srv.post("/api/stations/manual", { origin: addr.origin, key: relay.key, name: "手动站" });
    assert.equal(added.status, 200);
    const st = added.body.stations.find((s) => s.origin === addr.origin);
    assert.ok(st, "station appears right after add");
    assert.equal(st.source, "manual");
    assert.equal(st.name, "手动站");
    assert.equal(st.kind, "icode");
    assert.ok(!JSON.stringify(added.body).includes(relay.key));

    const list = await srv.get("/api/stations/manual");
    assert.equal(list.body.stations.length, 1);
    assert.equal(list.body.stations[0].keyMasked, "sk-m••••3210");

    const removed = await srv.del(`/api/stations/manual?origin=${encodeURIComponent(addr.origin)}`);
    assert.equal(removed.body.removed, 1);
    const after = await srv.get("/api/stations?days=7");
    assert.equal(after.body.stations.length, 0);
  } finally {
    await srv.close();
    await relay.close();
  }
});

test("server: providers that are not usage-capable relays are skipped", async () => {
  const relay = startMockRelay({ key: "sk-unused-0000000000" });
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  // A provider pointing at an origin that 404s every usage path.
  writeFileSync(
    path.join(dir, "providers.json"),
    JSON.stringify({ providers: [{ id: "gw", name: "10R", key: "sk-gw-123456789", chat: "http://127.0.0.1:1/v1" }] }),
  );
  const srv = await boot(relay, dir);
  try {
    const r = await srv.get("/api/stations?days=7");
    assert.equal(r.status, 200);
    assert.equal(r.body.stations.length, 0);
  } finally {
    await srv.close();
    await relay.close();
  }
});

test("server: config endpoint and bad manual input", async () => {
  const relay = startMockRelay();
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  writeFileSync(path.join(dir, "providers.json"), JSON.stringify({ providers: [] }));
  const srv = await boot(relay, dir);
  try {
    const cfg = await srv.get("/api/config");
    assert.deepEqual(cfg.body.daysOptions, [7, 14, 30]);
    const bad = await srv.post("/api/stations/manual", { origin: "not-a-url", key: "sk-x" });
    assert.equal(bad.status, 400);
    const noKey = await srv.post("/api/stations/manual", { origin: addr.origin, key: "" });
    assert.equal(noKey.status, 400);
  } finally {
    await srv.close();
    await relay.close();
  }
});

// ---- multi-key New-API relay (实惠AI: main gpt key + extra gemini key) -----

test("server: New-API relay reads every configured key's log and merges models", async () => {
  const relay = startMockRelay({
    key: "sk-main-111111",
    mode: "newapi",
    extraKeys: [{ name: "gemini", key: "sk-extra-222222" }],
  });
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  writeMagpieDir(dir, {
    origin: addr.origin,
    key: "sk-main-111111",
    extraKeys: [{ name: "gemini", key: "sk-extra-222222" }],
    host: `127.0.0.1:${addr.port}`,
    name: "实惠AI",
    providerId: "shihui",
  });
  const srv = await boot(relay, dir);
  try {
    const r = await srv.get("/api/stations?days=7");
    assert.equal(r.status, 200);
    const st = r.body.stations[0];
    assert.equal(st.usageSource, "log");
    // Both keys were queried and their rows merged.
    assert.equal(st.today.requests, 3);
    assert.equal(st.today.totalTokens, 176385 + 704 + 9206 + 52 + 50000 + 100);
    assert.equal(st.today.costEstimated, false);
    const names = st.models.map((m) => m.model).sort();
    assert.deepEqual(names, [
      "shihui-g100/gemini-4-hydrogen",
      "shihui-g108/gpt-6.3-astra",
      "shihui-g95/gpt-6.3-astra",
    ]);
    assert.equal(st.keySummary.length, 2);
    assert.ok(st.keySummary.every((k) => k.fresh));
    assert.ok(!JSON.stringify(r.body).includes("sk-main-111111"));
    assert.ok(!JSON.stringify(r.body).includes("sk-extra-222222"));
  } finally {
    await srv.close();
    await relay.close();
  }
});

test("server: New-API fallback per key — stale keys use local rows with inferred group", async () => {
  const relay = startMockRelay({
    key: "sk-main-111111",
    mode: "newapi",
    extraKeys: [{ name: "gemini", key: "sk-extra-222222" }],
  });
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  writeMagpieDir(dir, {
    origin: addr.origin,
    key: "sk-main-111111",
    extraKeys: [{ name: "gemini", key: "sk-extra-222222" }],
    host: `127.0.0.1:${addr.port}`,
    name: "实惠AI",
    providerId: "shihui",
    accountModels: {
      [relay.fp("sk-main-111111")]: ["gpt-6.3-astra", "gpt-6.2-sol"],
    },
  });
  const srv = await boot(relay, dir);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    // Fail only the extra key's log call; main key still works.
    if (String(url).includes("/api/log/token") && init?.headers?.authorization === "Bearer sk-extra-222222") {
      return new Response(JSON.stringify({ error: "down" }), { status: 503, headers: { "content-type": "application/json" } });
    }
    return origFetch(url, init);
  };
  try {
    const r = await srv.get("/api/stations?days=7");
    const st = r.body.stations[0];
    assert.equal(st.usageSource, "log+local");
    assert.equal(st.today.requests, 3);
    // gemini local row (400 in + 20 out) has no relay cost -> estimated flag
    assert.equal(st.today.costEstimated, true);
    // Main key relay rows are real; gemini local row is attached under the
    // gemini key's name (no relay rows to infer a shihui-gNN group from).
    assert.ok(st.models.some((m) => m.model === "gemini-4-hydrogen" || m.model.startsWith("gemini/")));
  } finally {
    globalThis.fetch = origFetch;
    await srv.close();
    await relay.close();
  }
});

test("server: 429 on a key triggers cooldown and keeps cached data instead of hammering", async () => {
  const relay = startMockRelay({ key: "sk-main-111111", mode: "newapi", rateLimitAfter: 3 });
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  writeMagpieDir(dir, {
    origin: addr.origin,
    key: "sk-main-111111",
    host: `127.0.0.1:${addr.port}`,
    name: "实惠AI",
    providerId: "shihui",
  });
  const srv = await boot(relay, dir);
  try {
    const first = await srv.get("/api/stations?days=7");
    assert.equal(first.status, 200);
    const st1 = first.body.stations[0];
    assert.equal(st1.ok, true);
    const callsAfterFirst = relay.state.calls.length;
    // Second forced refresh hits the rate limit on the relay.
    const second = await srv.get("/api/stations?days=7&refresh=1");
    assert.equal(second.status, 200);
    const st2 = second.body.stations[0];
    assert.equal(st2.ok, true, "station keeps serving data");
    assert.ok(st2.errors.some((e) => e.code === "rate_limited"), "rate limit is surfaced");
    // Third forced refresh must NOT hit the relay while cooling down.
    const before = relay.state.calls.length;
    await srv.get("/api/stations?days=7&refresh=1");
    assert.equal(relay.state.calls.length, before, "no upstream calls during cooldown");
  } finally {
    await srv.close();
    await relay.close();
  }
});

test("server: log cache keeps rows that fall out of the relay's 1000-row window", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const day = (offset) => nowSec - offset * 86400;
  const rowsOld = [
    { id: 1, created_at: day(2), model_name: "shihui-g95/gpt-6.3-astra", quota: 5000, prompt_tokens: 10000, completion_tokens: 100, use_time: 2, other: "{}" },
  ];
  const rowsNew = [
    { id: 2, created_at: day(0), model_name: "shihui-g95/gpt-6.3-astra", quota: 7000, prompt_tokens: 20000, completion_tokens: 200, use_time: 3, other: "{}" },
  ];
  const key = "sk-main-111111";
  // The mock captures this object by reference, so mutating it simulates the
  // relay's sliding 1000-row window moving forward.
  const logRowsByKey = { [key]: rowsOld };
  const relay = startMockRelay({ key, mode: "newapi", logRowsByKey });
  const addr = await relay.start();
  const dir = mkdtempSync(path.join(tmpdir(), "apimon-"));
  writeMagpieDir(dir, { origin: addr.origin, key, host: `127.0.0.1:${addr.port}`, name: "实惠AI", providerId: "shihui" });
  const srv = await boot(relay, dir);
  try {
    const first = await srv.get("/api/stations?days=7");
    assert.equal(first.body.stations[0].period.requests, 1);

    // Relay window slides: the older row is no longer returned.
    logRowsByKey[key] = rowsNew;
    const second = await srv.get("/api/stations?days=7&refresh=1");
    const st = second.body.stations[0];
    assert.equal(st.period.requests, 2, "cached older row + fresh row are both counted");
    assert.equal(st.period.totalTokens, 10000 + 100 + 20000 + 200);
    assert.equal(st.today.requests, 1);
  } finally {
    await srv.close();
    await relay.close();
  }
});
