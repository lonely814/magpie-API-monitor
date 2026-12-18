// Mock relay + Magpie config directory for tests.
// Serves both adapter shapes: an iCode-style `/v1/usage` + `/v1/usage/records`
// relay and a New-API-style `/api/usage/token` + `/api/log/token` relay.

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

function localKey(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function fp(key) {
  return createHash("sha256").update(String(key)).digest("hex").slice(0, 10);
}

export function startMockRelay({
  key = "sk-test-key-123456",
  mode = "icode",
  extraKeys = [],
  logRowsByKey = {},
  rateLimitAfter = 0,
  freeKey = "",
  admin = null,
} = {}) {
  const state = { calls: [], mode, rateLimited: 0 };
  const validKeys = new Set([key, ...extraKeys.map((k) => (typeof k === "string" ? k : k.key))]);
  const a6 = mode === "a6";
  const today = new Date();
  const dayKey = localKey(today.getTime());
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 0, 0).getTime();

  // Two requests today + one yesterday for the iCode records endpoint.
  const records = [
    {
      id: 1,
      created_at: new Date(start + 2 * 3600_000).toISOString(),
      model: "gpt-6.3-astra",
      reasoning_effort: "max",
      inbound_endpoint: "/v1/responses",
      input_tokens: 1000,
      output_tokens: 100,
      cache_read_tokens: 500,
      cache_creation_tokens: 0,
      total_cost: 0.5,
      actual_cost: 0.15,
      duration_ms: 3000,
      first_token_ms: 1200,
    },
    {
      id: 2,
      created_at: new Date(start + 3 * 3600_000).toISOString(),
      model: "gpt-6.2-sol",
      reasoning_effort: "low",
      inbound_endpoint: "/v1/chat/completions",
      input_tokens: 2000,
      output_tokens: 50,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      total_cost: 0.25,
      actual_cost: 0.05,
      duration_ms: 1500,
      first_token_ms: 600,
    },
    {
      id: 3,
      created_at: new Date(start - 2 * 3600_000).toISOString(),
      model: "gpt-6.3-astra",
      reasoning_effort: "",
      inbound_endpoint: "/v1/responses",
      input_tokens: 500,
      output_tokens: 20,
      cache_read_tokens: 100,
      cache_creation_tokens: 0,
      total_cost: 0.1,
      actual_cost: 0.03,
      duration_ms: 1000,
      first_token_ms: 500,
    },
  ];

  function defaultLogItems(k) {
    const nowSec = Math.floor(Date.now() / 1000);
    if (a6) {
      // a6 rows: plain model names (no group prefix), rich `other` JSON.
      return [
        {
          id: 1,
          created_at: nowSec - 5,
          type: 2,
          model_name: "gpt-6.3-astra",
          quota: 11344,
          prompt_tokens: 153596,
          completion_tokens: 188,
          use_time: 8,
          is_stream: true,
          token_name: "20261219931",
          group: "Channel unavailable",
          route_type: "smart",
          other: JSON.stringify({
            cache_tokens: 323999,
            frt: 7900,
            reasoning_effort: "high",
            request_path: "/v1/chat/completions",
          }),
        },
        {
          id: 2,
          created_at: nowSec - 40,
          type: 2,
          model_name: "gpt-6.3-astra",
          quota: 903,
          prompt_tokens: 69258,
          completion_tokens: 2640,
          use_time: 40,
          is_stream: true,
          token_name: "20261219931",
          group: "Channel unavailable",
          route_type: "smart",
          other: JSON.stringify({ cache_tokens: 54341, frt: 4669, reasoning_effort: "medium" }),
        },
      ];
    }
    if (k === key) {
      return [
        {
          id: 1,
          created_at: nowSec - 5,
          model_name: "shihui-g95/gpt-6.3-astra",
          quota: 8971,
          prompt_tokens: 176385,
          completion_tokens: 704,
          use_time: 30,
          other: JSON.stringify({
            cache_tokens: 150028,
            frt: 27345,
            reasoning_effort: "max",
            request_path: "/v1/chat/completions",
            response_model: { requested_model: "gpt-6.3-astra", returned_model: "gpt-6.3-astra" },
          }),
        },
        {
          id: 2,
          created_at: nowSec - 4,
          model_name: "shihui-g108/gpt-6.3-astra",
          quota: 15040,
          prompt_tokens: 9206,
          completion_tokens: 52,
          use_time: 3,
          other: JSON.stringify({
            cache_tokens: 0,
            frt: 1200,
            reasoning_effort: "low",
            request_path: "/v1/responses",
            response_model: { requested_model: "gpt-6.3-astra", returned_model: "gpt-6.3-astra" },
          }),
        },
      ];
    }
    return [
      {
        id: 101,
        created_at: nowSec - 10,
        model_name: "shihui-g100/gemini-4-hydrogen",
        quota: 20000,
        prompt_tokens: 50000,
        completion_tokens: 100,
        use_time: 8,
        other: JSON.stringify({ cache_tokens: 0, frt: 900, reasoning_effort: "high", request_path: "/v1/chat/completions" }),
      },
    ];
  }

  function freeBlocked(res) {
    return json(res, 403, {
      code: "free_token_endpoint_not_supported",
      message: "The free key only supports text chat endpoints (/v1/chat/completions, /v1/completions, /v1/responses, /v1/messages)",
      success: false,
    });
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const p = url.pathname;
    state.calls.push(`${req.method} ${p}${url.search}`);
    const auth = String(req.headers.authorization || "");
    const presented = auth.replace(/^Bearer\s+/i, "");
    const good = validKeys.has(presented);
    const isFree = !!freeKey && presented === freeKey;

    // a6 free-token keys reject every usage/billing endpoint with 403.
    if (isFree) return freeBlocked(res);

    // a6 management endpoints: Authorization: <raw access token> + New-Api-User.
    if (admin && p.startsWith("/api/") && (p === "/api/user/self" || p.startsWith("/api/token/") || p === "/api/subscriptions" || p === "/api/marketplace/pins" || p.startsWith("/api/log/self") || p.startsWith("/api/data/self"))) {
      if (auth !== admin.accessToken || String(req.headers["new-api-user"] || "") !== String(admin.userId)) {
        return json(res, 401, { code: "dashboard_auth_access_token_invalid", message: "Unauthorized, invalid access token", success: false });
      }
      if (p === "/api/user/self") return json(res, 200, { success: true, message: "", data: { id: Number(admin.userId), username: "oocc00", display_name: "oocc00", group: "default", quota: 488656, used_quota: 11344, request_count: 12 } });
      if (p === "/api/token/") return json(res, 200, { success: true, message: "", data: { page: 1, page_size: 100, total: 2, items: [
        { id: 1, name: "20261219931", key: "sk-8M****U4", status: 1, created_time: 1797500000, accessed_time: 1797620000, expired_time: -1, remain_quota: 0, used_quota: 11344, unlimited_quota: true, model_limits_enabled: true, model_limits: "gpt-6.3-astra", group: "" },
        { id: 2, name: "free", key: "sk-do****5N", status: 1, created_time: 1797500000, accessed_time: 1797610000, expired_time: -1, remain_quota: 0, used_quota: 0, unlimited_quota: true, model_limits_enabled: false, model_limits: "", group: "" },
      ] } });
      if (p === "/api/subscriptions") return json(res, 200, { success: true, message: "", data: { total: 1, items: [{ id: 460989, model_name: "gpt-6.3-astra", token_name: "20261219931", token_id: 1, health_status: "ok", health_reason: "multiple_available_members", channels: [{ state: "active" }, { state: "active" }], auto_channels: [], fallback_enabled: false, auto_pool_enabled: false, sort_strategy: "user_priority_desc", created_at: 1797600000 }] } });
      if (p === "/api/marketplace/pins") return json(res, 200, { success: true, message: "", data: [{ token_id: 1, token_name: "20261219931", model_name: "gpt-6.3-astra", channel_id: 7000, channel_name: "Channel ID 7000", status: "active", route_effective: true, created_at: 1797600000 }] });
      if (p === "/api/log/self/stat") return json(res, 200, { success: true, message: "", data: { quota: 11344, rpm: 3, tpm: 4120 } });
      if (p === "/api/log/self") return json(res, 200, { success: true, message: "", data: { page: 1, page_size: 100, total: 2, total_capped: false, items: [
        { id: 1, created_at: 1797619994, type: 2, request_id: "req-1", token_id: 1, token_name: "20261219931", model_name: "gpt-6.3-astra", quota: 4528, prompt_tokens: 153596, completion_tokens: 188, use_time: 8, is_stream: true, group: "Channel unavailable", route_type: "smart", other: "{}" },
        { id: 2, created_at: 1797619105, type: 2, request_id: "req-2", token_id: 1, token_name: "20261219931", model_name: "gpt-6.3-astra", quota: 6816, prompt_tokens: 69258, completion_tokens: 2640, use_time: 40, is_stream: true, group: "Channel unavailable", route_type: "smart", other: "{}" },
      ] } });
      if (p === "/api/data/self") return json(res, 200, { success: true, message: "", data: [{ model_name: "gpt-6.3-astra", created_at: 1797600000, count: 2, quota: 11344, token_used: 225682 }] });
      return json(res, 404, { error: { code: "api_route_not_found" } });
    }

    // CriticalRateLimit simulation: after `rateLimitAfter` critical requests
    // (usage/token or log/token), answer 429 with Retry-After: 1200.
    if (rateLimitAfter > 0 && (p === "/api/log/token" || p === "/api/usage/token")) {
      state.rateLimited += 1;
      if (state.rateLimited > rateLimitAfter) {
        res.writeHead(429, { "content-type": "application/json; charset=utf-8", "retry-after": "1200" });
        res.end(JSON.stringify({ message: "too many requests" }));
        return;
      }
    }

    if (p === "/v1/usage") {
      if (mode === "newapi") return json(res, 404, { error: "not found" });
      if (!good) return json(res, 401, { code: "INVALID_API_KEY", message: "Invalid API key" });
      if (a6) {
        // a6's minimal billing shape: numeric balance but no usage breakdown.
        return json(res, 200, { balance: 0.977312, object: "list", remaining: 0.977312, total_available: 0.977312, total_balance: 0.977312, total_usage: 2.2688, total_used: 0.022688 });
      }
      return json(res, 200, {
        balance: 12.34,
        remaining: 12.34,
        unit: "USD",
        isValid: true,
        planName: "钱包余额",
        daily_usage: [
          {
            date: dayKey,
            requests: 2,
            input_tokens: 3000,
            output_tokens: 150,
            cache_read_tokens: 500,
            cache_write_tokens: 0,
            total_tokens: 3650,
            cost: 0.75,
            actual_cost: 0.2,
          },
        ],
        model_stats: [
          { model: "gpt-6.3-astra", requests: 2, input_tokens: 1500, output_tokens: 120, cache_read_tokens: 600, cache_creation_tokens: 0, total_tokens: 2220, cost: 0.6, actual_cost: 0.18 },
          { model: "gpt-6.2-sol", requests: 1, input_tokens: 2000, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0, total_tokens: 2050, cost: 0.25, actual_cost: 0.05 },
        ],
        usage: {
          rpm: 1,
          tpm: 200,
          average_duration_ms: 2250,
          today: { requests: 2, total_tokens: 3650, actual_cost: 0.2, cost: 0.75, input_tokens: 3000, output_tokens: 150, cache_read_tokens: 500, cache_creation_tokens: 0 },
          total: { requests: 3, total_tokens: 4270, actual_cost: 0.23, cost: 0.85, input_tokens: 3500, output_tokens: 170, cache_read_tokens: 600, cache_creation_tokens: 0 },
        },
      });
    }

    if (p === "/v1/usage/records") {
      if (mode === "newapi" || a6) return json(res, 404, { error: "not found" });
      if (!good) return json(res, 401, { code: "INVALID_API_KEY", message: "Invalid API key" });
      const from = Date.parse(url.searchParams.get("start_time") || "");
      const to = Date.parse(url.searchParams.get("end_time") || "");
      if (Number.isFinite(from) && Number.isFinite(to) && to - from > 7 * 24 * 3600_000) {
        return json(res, 400, { error: { message: "the effective time range must not exceed 7 days" } });
      }
      const filtered = records.filter((r) => {
        const at = Date.parse(r.created_at);
        return (!Number.isFinite(from) || at >= from) && (!Number.isFinite(to) || at <= to);
      });
      return json(res, 200, { data: filtered, has_more: false, next_cursor: null, object: "list" });
    }

    if (p === "/api/usage/token") {
      if (mode === "icode") return json(res, 404, { error: "not found" });
      if (!good) return json(res, 401, { message: "Invalid token", success: false });
      if (a6) {
        return json(res, 200, {
          code: true,
          message: "ok",
          data: {
            object: "token_usage",
            name: "20261219931",
            expires_at: 0,
            model_limits: { "gpt-6.3-astra": true },
            model_limits_enabled: true,
            total_available: 0,
            total_granted: 11344,
            total_used: 11344,
            unlimited_quota: true,
          },
        });
      }
      return json(res, 200, {
        code: true,
        message: "ok",
        data: {
          object: "token_usage",
          name: "test",
          unlimited_quota: true,
          total_granted: 400000,
          total_available: 1000000,
          total_used: 3500000,
          user_quota: { total_available: 1000000, total_used: 3500000 },
        },
      });
    }

    if (p === "/v1/user/balance") {
      if (!a6) return json(res, 404, { error: { message: "Invalid URL (GET /v1/user/balance)" } });
      if (!good) return json(res, 401, { error: { message: "Invalid token" } });
      return json(res, 200, {
        object: "balance",
        balance: 0.977312,
        total_available: 0.977312,
        total_balance: 0.977312,
        total_granted: 1,
        total_used: 0.022688,
        unlimited_quota: true,
      });
    }

    if (p === "/api/status") {
      return json(res, 200, { success: true, data: { quota_per_unit: 500000, usd_exchange_rate: 7.3 } });
    }

    if (p === "/api/log/token") {
      if (mode === "icode") return json(res, 404, { error: "not found" });
      if (!good) return json(res, 401, { code: "AUTH_UNAUTHORIZED", message: "Unauthorized, invalid access token" });
      const items = logRowsByKey[presented] ?? defaultLogItems(presented);
      return json(res, 200, { data: items, message: "ok", success: true });
    }

    if (p === "/v1/dashboard/billing/usage") {
      if (!good) return json(res, 401, { error: { message: "Invalid token" } });
      // a6 reports USD here; classic New-API reports cents.
      return a6
        ? json(res, 200, { object: "list", total_usage: 2.2688 })
        : json(res, 200, { object: "list", total_usage: 320 });
    }

    json(res, 404, { error: "not found" });
  });

  return {
    state,
    key,
    fp,
    start: () =>
      new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const port = server.address().port;
          resolve({ origin: `http://127.0.0.1:${port}`, port });
        });
      }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Write a minimal Magpie config dir with providers.json + usage.jsonl. */
export function writeMagpieDir(dir, { origin, key, host, name = "A · iCode", providerId = "icode", extraKeys = [], accountModels = {} }) {
  mkdirSync(dir, { recursive: true });
  const providers = {
    providers: [
      {
        id: providerId,
        name,
        key,
        chat: origin + "/v1",
        ...(extraKeys.length ? { keys: extraKeys } : {}),
        ...(Object.keys(accountModels).length ? { accountModels } : {}),
      },
    ],
  };
  writeFileSync(path.join(dir, "providers.json"), JSON.stringify(providers, null, 2));
  const p = (n) => String(n).padStart(2, "0");
  const iso = (ms) => {
    const d = new Date(ms);
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? "+" : "-";
    const abs = Math.abs(off);
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.000${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
  };
  const entries = [];
  // Anchor to "now" so both rows land on the current local day (a fixed -1h
  // offset would fall on yesterday just after local midnight).
  const t0 = Date.now() - 5_000;
  entries.push(JSON.stringify({ t: iso(t0), provider: providerId, providerKeyId: fp(key), host, model: "gpt-6.3-astra", in: 1000, out: 100, cache_read: 500, ms: 3000, ttft_ms: 1200, status: 200, effort: "max" }));
  entries.push(JSON.stringify({ t: iso(t0 + 1000), provider: providerId, providerKeyId: fp(key), host, model: "gpt-6.2-sol", in: 2000, out: 50, cache_read: 0, ms: 1500, ttft_ms: 600, status: 200, effort: "low" }));
  // Extra-key rows: gemini model served by the second key.
  for (const k of extraKeys) {
    entries.push(JSON.stringify({ t: iso(t0 + 2000), provider: providerId, providerKeyId: fp(k.key), host, model: "gemini-4-hydrogen", in: 400, out: 20, cache_read: 0, ms: 900, ttft_ms: 300, status: 200, effort: "high" }));
  }
  writeFileSync(path.join(dir, "usage.jsonl"), entries.join("\n") + "\n");
  writeFileSync(
    path.join(dir, "balance-history.json"),
    JSON.stringify({ [`${providerId}|`]: [{ at: new Date(t0 - 3600_000).toISOString(), amount: 50 }, { at: new Date().toISOString(), amount: 49.5 }] }),
  );
  return { providers, host };
}
