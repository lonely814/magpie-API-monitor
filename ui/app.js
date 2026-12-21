// API 中转站看板 page script. Talks only to this plugin's local service on
// 127.0.0.1 (same origin), which in turn only GETs relay usage endpoints.

(() => {
  "use strict";

  const KEY = document.querySelector('meta[name="api-monitor-key"]')?.getAttribute("content") || "";
  const params = new URLSearchParams(location.search);

  // theme tokens handed over by page/boot.js
  const initTheme = params.get("theme");
  if (initTheme === "dark" || initTheme === "light") {
    document.documentElement.dataset.theme = initTheme;
  }
  const encodedTokens = params.get("tokens");
  if (encodedTokens) {
    try {
      const bin = atob(encodedTokens);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const tokens = JSON.parse(new TextDecoder().decode(bytes));
      for (const [k, v] of Object.entries(tokens)) {
        if (typeof v !== "string" || !v.trim()) continue;
        document.documentElement.style.setProperty(k.startsWith("--") ? k : `--${k}`, v);
      }
    } catch {
      /* tokens are optional */
    }
  }

  const $ = (id) => document.getElementById(id);
  const state = {
    days: 7,
    range: 7,
    metric: "tokens",
    data: null,
    selectedId: "",
    selectedDate: "",
    detailOpen: false,
    recentOpen: false,
    busy: false,
    pollTimer: 0,
    focusDay: "",
    manual: [],
    adminAccounts: [],
  };

  // formatting
  const escapeHtml = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function fmtMoney(n, digits = 2) {
    if (n == null || !Number.isFinite(Number(n))) return "暂无";
    const v = Number(n);
    const d = Math.abs(v) >= 1 ? 2 : 4;
    return "$" + v.toFixed(Math.max(digits, d));
  }

  // Dashboard-style money: keep 4 decimals for small values (iCode shows 4.9932).
  function fmtCost(n) {
    if (n == null || !Number.isFinite(Number(n))) return "暂无";
    const v = Number(n);
    if (v === 0) return "$0";
    if (Math.abs(v) < 0.01) return "$" + v.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
    if (Math.abs(v) < 1) return "$" + v.toFixed(4);
    return "$" + v.toFixed(2);
  }

  // Hero big number: no currency symbol, keep 4 decimals like the relay's card.
  function fmtBig(n, digits = 4) {
    if (n == null || !Number.isFinite(Number(n))) return "暂无";
    const v = Number(n);
    if (Math.abs(v) >= 100) return v.toFixed(2);
    if (Math.abs(v) >= 1) return v.toFixed(digits);
    return v.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  }

  function fmtTokens(n) {
    if (n == null || !Number.isFinite(Number(n))) return "暂无";
    const v = Number(n);
    if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
    if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
    if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
    return String(Math.round(v));
  }

  function fmtInt(n) {
    if (n == null || !Number.isFinite(Number(n))) return "暂无";
    return Number(n).toLocaleString("en-US");
  }

  function fmtMs(ms) {
    if (!ms || !Number.isFinite(Number(ms))) return "暂无";
    const v = Number(ms);
    if (v >= 1000) return (v / 1000).toFixed(2) + "s";
    return Math.round(v) + "ms";
  }

  function fmtClock(iso) {
    if (!iso) return "暂无";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "暂无";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function fmtDateTime(iso) {
    if (!iso) return "暂无";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "暂无";
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function fmtShortDate(key) {
    return key ? key.slice(5) : "";
  }

  // API
  // The local service mints a fresh x-api-monitor-key on every start. If
  // Magpie restarted its plugin host, the already-open page still carries the
  // old key and every call answers 401. Reload once to pick up the new page
  // (which embeds the current key); the sessionStorage guard stops a loop if
  // the service itself is refusing everything.
  const KEY_RETRY_KEY = "api-monitor.key-retry-at";
  function canRetryKey() {
    try {
      const at = Number(sessionStorage.getItem(KEY_RETRY_KEY) || 0);
      return !at || Date.now() - at > 10_000;
    } catch {
      return false;
    }
  }
  function markKeyRetry() {
    try {
      sessionStorage.setItem(KEY_RETRY_KEY, String(Date.now()));
    } catch {
      /* storage unavailable */
    }
  }

  async function api(path, { method = "GET", body, timeoutMs = 0 } = {}) {
    const headers = { "x-api-monitor-key": KEY };
    if (body !== undefined) headers["content-type"] = "application/json";
    let signal;
    if (timeoutMs > 0) signal = AbortSignal.timeout(timeoutMs);
    let res;
    try {
      res = await fetch(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (e) {
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      const err = new Error(timedOut ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）` : `无法连接本地服务：${e?.message || e}`);
      err.status = 0;
      throw err;
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const msg =
        res.status === 401
          ? "页面访问凭据已过期（本地服务已重启）"
          : data?.error || `请求失败（HTTP ${res.status}）`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // On a 401 from a restarted service, reload the page once (it re-reads the
  // injected key). Returns true when a reload was started.
  function recoverKeyIfPossible(err) {
    if (err?.status !== 401 || !canRetryKey()) return false;
    markKeyRetry();
    hideBanner();
    // Replace the page with the fresh document that carries the new key.
    location.reload();
    return true;
  }

  // load
  // The first load can take a few seconds (relay probes + rate limits), so the
  // page says what it is doing instead of showing "暂无" everywhere.
  function setLoading(on) {
    const el = $("loading");
    if (el) el.hidden = !on;
    document.body.classList.toggle("is-loading", on);
  }

  async function load({ force = false } = {}) {
    if (state.busy) return;
    state.busy = true;
    const btn = $("btnRefresh");
    btn?.classList.add("is-busy");
    if (btn) btn.disabled = true;
    if (!state.data) setLoading(true);
    try {
      const qs = new URLSearchParams();
      qs.set("days", String(state.days));
      if (force) qs.set("refresh", "1");
      const data = await api("/api/stations?" + qs.toString());
      state.data = data;
      if (!state.selectedId || !data.stations.some((s) => s.id === state.selectedId)) {
        state.selectedId = pickDefaultStation(data.stations)?.id || "";
        state.selectedDate = "";
      }
      renderAll();
      hideBanner();
      clearKeyRetryGuard();
    } catch (e) {
      if (recoverKeyIfPossible(e)) return;
      showBanner("无法读取看板数据", e?.message || String(e), "重试", () => load({ force: true }));
    } finally {
      state.busy = false;
      setLoading(false);
      btn?.classList.remove("is-busy");
      if (btn) btn.disabled = false;
      schedulePoll();
    }
  }

  function pickDefaultStation(stations) {
    if (!stations?.length) return null;
    const ok = stations.find((s) => s.ok);
    return ok || stations[0];
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(() => {
      if (document.visibilityState === "visible") load();
    }, 30_000);
  }

  // Server restarts mint a new x-api-monitor-key; the already-rendered page
  // still holds the old one. A successful reload clears the guard so the next
  // restart can recover again.
  function clearKeyRetryGuard() {
    try {
      sessionStorage.removeItem(KEY_RETRY_KEY);
    } catch {
      /* storage unavailable */
    }
  }

  function showBanner(title, text, actionLabel, onAction) {
    $("bannerTitle").textContent = title;
    $("bannerText").textContent = text || "";
    const btn = $("bannerAction");
    if (actionLabel) {
      btn.hidden = false;
      btn.textContent = actionLabel;
      btn.onclick = () => {
        hideBanner();
        onAction?.();
      };
    } else {
      btn.hidden = true;
    }
    $("banner").hidden = false;
  }

  function hideBanner() {
    $("banner").hidden = true;
  }

  function selectedStation() {
    return (state.data?.stations || []).find((s) => s.id === state.selectedId) || null;
  }

  // shared derived values
  function stationVisibleDays(st) {
    const daily = Array.isArray(st?.daily) ? st.daily : [];
    if (state.range === 1) return daily.slice(-1);
    return daily;
  }

  function costOf(st) {
    return st.today?.actualCost ?? null;
  }

  /**
   * "Today" bucket for display: st.today when it has rows, otherwise the most
   * recent day in the window that does (e.g. right after local midnight).
   * Returns { row, isToday } where isToday=false means the numbers are the
   * latest active day, not today.
   */
  function todayView(st) {
    const today = st.today || {};
    if ((today.requests || 0) > 0 || (today.totalTokens || 0) > 0) return { row: today, isToday: true };
    const daily = Array.isArray(st.daily) ? st.daily : [];
    for (let i = daily.length - 1; i >= 0; i--) {
      if (daily[i].date === today.date) continue;
      if ((daily[i].requests || 0) > 0 || (daily[i].totalTokens || 0) > 0) return { row: daily[i], isToday: false };
    }
    return { row: today, isToday: true };
  }

  function lifetimeOf(st) {
    return st.lifetime || {};
  }

  function visibleTotals(st) {
    const rows = stationVisibleDays(st);
    const acc = { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, actualCost: 0, hasCost: false, standardCost: 0, hasStd: false };
    for (const r of rows) {
      acc.requests += Number(r.requests || 0);
      acc.totalTokens += Number(r.totalTokens || 0);
      acc.inputTokens += Number(r.inputTokens || 0);
      acc.outputTokens += Number(r.outputTokens || 0);
      acc.cacheReadTokens += Number(r.cacheReadTokens || 0);
      if (r.actualCost != null) {
        acc.actualCost += Number(r.actualCost);
        acc.hasCost = true;
      }
      if (r.standardCost != null) {
        acc.standardCost += Number(r.standardCost);
        acc.hasStd = true;
      }
    }
    return acc;
  }

  // render: whole page
  function renderAll() {
    const data = state.data;
    if (!data) return;
    $("stamp").textContent = fmtClock(data.fetchedAt);
    const metaDir = $("metaDir");
    if (metaDir) metaDir.textContent = data.magpieDir || "暂无";
    renderHeader(data.stations || []);
    renderLead();
    renderTrend();
    renderHero();
    renderStats();
    renderBreakdown(data.stations || []);
    renderModels();
    renderRecent();
    renderAdmin();
  }

  function renderHeader(stations) {
    let balance = 0;
    let hasBalance = false;
    for (const s of stations) {
      if (s.balance && Number.isFinite(Number(s.balance.amount))) {
        balance += Number(s.balance.amount);
        hasBalance = true;
      }
    }
    $("headerBalance").textContent = hasBalance ? fmtCost(balance) : "暂无";

    const sel = $("stationSelect");
    const prev = state.selectedId;
    sel.innerHTML = stations
      .map((s) => `<option value="${escapeHtml(s.id)}"${s.id === prev ? " selected" : ""}>${escapeHtml(s.name)}${s.ok ? "" : "（异常）"}</option>`)
      .join("");
    sel.disabled = stations.length === 0;
  }

  function renderLead() {
    const st = selectedStation();
    const stations = state.data?.stations || [];
    if (!st) {
      $("leadTitle").textContent = "你好，还没有可监控的中转站";
      $("leadRpm").textContent = "0 RPM";
      $("pillTodayCost").textContent = "暂无";
      $("pillTotalCost").textContent = "暂无";
      $("pillTpm").textContent = "0 TPM";
      return;
    }
    $("leadTitle").textContent = `你好，${st.name}`;
    $("leadRpm").textContent = `${fmtInt(st.live?.rpm || 0)} RPM`;
    const view = todayView(st);
    const cost = view.row?.actualCost ?? null;
    $("pillTodayCost").textContent = cost != null ? fmtCost(cost) + (view.row?.costEstimated ? "*" : "") : "暂无";
    const lt = lifetimeOf(st);
    $("pillTotalCost").textContent = lt.actualCost != null ? fmtCost(lt.actualCost) : "暂无";
    $("pillTpm").textContent = `${fmtTokens(st.live?.tpm || 0)} TPM`;
    const src =
      st.usageSource === "log+local"
        ? "中转站用量日志 + 本地日志"
        : st.usageSource === "local"
          ? "本地用量日志"
          : st.usageSource === "records"
            ? "中转站请求明细"
            : st.usageSource === "log"
              ? "中转站用量日志"
              : st.usageSource === "usage"
                ? "中转站用量接口"
                : "无数据";
    $("metaSource").textContent = `${st.kindLabel || st.kind || "暂无"} · ${src}`;
    void stations;
  }

  // render: trend card
  function metricValue(row) {
    if (state.metric === "cost") return row.actualCost == null ? 0 : Number(row.actualCost);
    if (state.metric === "requests") return Number(row.requests || 0);
    return Number(row.totalTokens || 0);
  }

  function metricLabel(v) {
    if (state.metric === "cost") return fmtCost(v);
    if (state.metric === "requests") return fmtInt(v);
    return fmtTokens(v);
  }

  function renderTrend() {
    const st = selectedStation();
    const host = $("chart");
    const detail = $("chartDetail");
    if (!st) {
      host.innerHTML = `<div class="empty-note">选择上方一个中转站查看明细</div>`;
      $("sumTotal").textContent = "暂无";
      $("sumAvg").textContent = "暂无";
      $("sumPeak").textContent = "暂无";
      $("sumPeakDate").textContent = "";
      $("selDate").textContent = "暂无";
      detail.hidden = true;
      return;
    }

    const rows = stationVisibleDays(st);
    const activeRows = rows.filter((r) => metricValue(r) > 0 || r.requests > 0);
    const vals = rows.map(metricValue);

    // Keep the selected date inside the visible window; default to the latest
    // day that actually has data (or the last day).
    if (!state.selectedDate || !rows.some((r) => r.date === state.selectedDate)) {
      const withData = [...rows].reverse().find((r) => r.requests > 0);
      state.selectedDate = (withData || rows[rows.length - 1])?.date || "";
    }
    let selIdx = rows.findIndex((r) => r.date === state.selectedDate);
    if (selIdx < 0) selIdx = rows.length - 1;

    const total = vals.reduce((a, b) => a + b, 0);
    let peakIdx = 0;
    for (let i = 1; i < vals.length; i++) if (vals[i] > vals[peakIdx]) peakIdx = i;
    const peak = vals[peakIdx] || 0;
    const avg = rows.length ? total / rows.length : 0;

    $("sumTotal").textContent = rows.length ? metricLabel(total) : "暂无";
    $("sumAvg").textContent = rows.length ? metricLabel(avg) : "暂无";
    $("sumPeak").textContent = peak > 0 ? metricLabel(peak) : "暂无";
    $("sumPeakDate").textContent = peak > 0 && rows[peakIdx] ? rows[peakIdx].date : "";
    const selRow = rows[selIdx];
    $("selDate").textContent = selRow ? `${selRow.date} · ${metricLabel(metricValue(selRow))}` : "暂无";
    $("btnPrevDay").disabled = selIdx <= 0;
    $("btnNextDay").disabled = selIdx >= rows.length - 1;

    if (!rows.length || rows.every((r) => r.requests === 0 && metricValue(r) === 0)) {
      host.innerHTML = `<div class="empty-note">该周期内没有可展示的数据</div>`;
      renderChartDetail(null);
      return;
    }

    const W = 900;
    const H = 200;
    const padL = 52;
    const padR = 10;
    const padT = 16;
    const padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const n = rows.length;
    const max = Math.max(1, ...vals) * 1.15;
    const gap = n > 16 ? 4 : 10;
    const bw = Math.max(6, Math.min(64, (plotW - gap * (n - 1)) / n));

    const gridLines = [0, 0.5, 1]
      .map((f) => {
        const y = padT + plotH - (f * max / max) * plotH;
        const dash = f === 0 ? "" : ` stroke-dasharray="3 5"`;
        return `<line${f === 0 ? ` class="grid-line"` : ` class="grid-dash"`} x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"${dash}>
          <title></title></line>
          <text class="axis-text" x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${escapeHtml(metricLabel(max * f))}</text>`;
      })
      .join("");

    const step = n > 14 ? Math.ceil(n / 8) : 1;
    const bars = rows
      .map((row, i) => {
        const v = vals[i];
        const h = v <= 0 ? 0 : Math.max(2, (v / max) * plotH);
        const x = padL + padR + i * (bw + gap);
        const y = padT + plotH - h;
        const showLabel = i % step === 0 || i === n - 1;
        const active = i === selIdx;
        const isToday = i === n - 1;
        const tip = `${row.date} · ${metricLabel(v)} · 请求 ${fmtInt(row.requests)} · Token ${fmtTokens(row.totalTokens)}${row.actualCost != null ? " · 消费 " + fmtCost(row.actualCost) : ""}`;
        return `
          <g>
            <rect class="bar-hit" data-day="${escapeHtml(row.date)}" x="${(x - gap / 2).toFixed(1)}" y="${padT}" width="${(bw + gap).toFixed(1)}" height="${plotH}" tabindex="0" role="button" aria-pressed="${active ? "true" : "false"}" aria-label="${escapeHtml(tip)}"><title>${escapeHtml(tip)}</title></rect>
            <rect class="bar${isToday ? " is-today" : ""}${active ? " is-active" : ""}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(5, bw / 2).toFixed(1)}"></rect>
            ${showLabel ? `<text class="axis-text" x="${(x + bw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${escapeHtml(fmtShortDate(row.date))}</text>` : ""}
          </g>`;
      })
      .join("");

    host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="group" aria-label="近期用量趋势图">${gridLines}${bars}</svg>`;
    const selectDay = (hit) => {
      state.selectedDate = hit.getAttribute("data-day") || "";
      // Re-rendering drops focus, so the bar has to take it back or a keyboard
      // user lands back on <body> after every selection.
      state.focusDay = state.selectedDate;
      renderTrend();
    };
    for (const hit of host.querySelectorAll(".bar-hit")) {
      hit.addEventListener("click", () => selectDay(hit));
      hit.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          selectDay(hit);
        }
      });
    }
    if (state.focusDay) {
      const target = host.querySelector(`.bar-hit[data-day="${CSS.escape(state.focusDay)}"]`);
      state.focusDay = "";
      if (target) target.focus();
    }
    renderChartDetail(selRow || null);
    void activeRows;
  }

  function renderChartDetail(row) {
    const host = $("chartDetail");
    host.hidden = !state.detailOpen;
    if (!row) {
      host.innerHTML = "";
      return;
    }
    const items = [
      ["请求", fmtInt(row.requests)],
      ["输入 Token", fmtTokens(row.inputTokens)],
      ["输出 Token", fmtTokens(row.outputTokens)],
      ["缓存 Token", fmtTokens(row.cacheReadTokens)],
      ["实际消费", row.actualCost == null ? "暂无" : fmtCost(row.actualCost)],
      ["标准价", row.standardCost == null ? "暂无" : fmtCost(row.standardCost)],
      ["平均响应", row.avgDurationMs ? fmtMs(row.avgDurationMs) : "暂无"],
      ["失败请求", fmtInt(row.failed || 0)],
    ];
    host.innerHTML = items
      .map(([label, value]) => `<div class="cd-item"><div class="cd-label">${escapeHtml(label)}</div><div class="cd-value">${escapeHtml(value)}</div></div>`)
      .join("");
  }

  // render: highlight cards (iCode DotNumber parity)
  // Glyph bitmaps copied from iCode's dashboard DotNumber component: 5×7 dot
  // matrix per character, pitch 1, advance 6.5 (3 for '.' and ',').
  const DOT_GLYPHS = {
    0: [14, 17, 19, 21, 25, 17, 14],
    1: [4, 12, 4, 4, 4, 4, 14],
    2: [14, 17, 1, 2, 4, 8, 31],
    3: [30, 1, 1, 14, 1, 1, 30],
    4: [2, 6, 10, 18, 31, 2, 2],
    5: [31, 16, 16, 30, 1, 1, 30],
    6: [14, 16, 16, 30, 17, 17, 14],
    7: [31, 1, 2, 4, 8, 8, 8],
    8: [14, 17, 17, 14, 17, 17, 14],
    9: [14, 17, 17, 15, 1, 1, 14],
    K: [17, 18, 20, 24, 20, 18, 17],
    M: [17, 27, 21, 21, 17, 17, 17],
    B: [30, 17, 17, 30, 17, 17, 30],
    $: [4, 15, 20, 14, 5, 30, 4],
    "-": [0, 0, 0, 14, 0, 0, 0],
    ".": [0, 0, 0, 0, 0, 0, 1],
    ",": [0, 0, 0, 0, 0, 1, 1, 2],
  };

  function dotNumberGeometry(value) {
    const points = [];
    let width = 1;
    for (const ch of String(value ?? "")) {
      const glyph = DOT_GLYPHS[ch];
      if (!glyph) return null;
      const narrow = ch === "." || ch === ",";
      glyph.forEach((bits, row) => {
        for (let col = 0; col < 5; col++) {
          if (bits & (16 >> col)) points.push([width + col - (narrow ? 3 : 0), row + 0.5]);
        }
      });
      width += narrow ? 3 : 6.5;
    }
    return { width, points };
  }

  /** Render `value` as a dot-matrix SVG inside `host`, with sr-only fallback. */
  function renderDotNumber(host, value) {
    const text = String(value ?? "暂无");
    host.title = text;
    const geo = dotNumberGeometry(text);
    // Chinese has no dot glyph: render it as plain text so it stays readable.
    if (!geo) {
      host.innerHTML = `<span class="numeric-fallback">${escapeHtml(text)}</span>`;
      return;
    }
    const circles = geo.points.map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r=".375"></circle>`).join("");
    host.innerHTML = `<span class="sr-only">${escapeHtml(text)}</span><svg viewBox="0 0 ${geo.width} 8" aria-hidden="true" style="width:${(geo.width * 0.185).toFixed(4)}em">${circles}</svg>`;
  }

  function compact(n) {
    if (n == null || !Number.isFinite(Number(n))) return "0";
    return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(Number(n) || 0);
  }

  function localeInt(n) {
    if (n == null || !Number.isFinite(Number(n))) return "0";
    return Number(n).toLocaleString("en-US");
  }

  function money2(n) {
    if (n == null || !Number.isFinite(Number(n))) return "暂无";
    return Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function hpill(label, value) {
    return `<span>${escapeHtml(label)} ${escapeHtml(value)}</span>`;
  }

  function renderHero() {
    const st = selectedStation();
    if (!st) {
      renderDotNumber($("heroBalance"), "暂无");
      renderDotNumber($("heroTokens"), "暂无");
      renderDotNumber($("heroRequests"), "暂无");
      $("heroBalancePills").innerHTML = "";
      $("heroTokenPills").innerHTML = "";
      $("heroRequestPills").innerHTML = "";
      $("heroRpm").textContent = "0 RPM";
      $("heroTpm").textContent = "0 TPM";
      $("heroBalBadge").textContent = "暂无";
      $("heroTokBadge").textContent = "总计 暂无";
      $("heroReqBadge").textContent = "平均响应 暂无";
      return;
    }
    const bal = st.balance?.amount;
    const low = bal != null && Number(bal) < 1;
    renderDotNumber($("heroBalance"), bal == null ? "暂无" : money2(bal));
    $("heroBalBadge").textContent = bal == null ? "未知" : low ? "余额偏低" : "可用";
    const view = todayView(st);
    const day = view.row || {};
    const dayLabel = view.isToday ? "今日消费" : `最近一天 ${String(day.date || "").slice(5)} 消费`;
    const lt = lifetimeOf(st);
    $("heroBalancePills").innerHTML = [
      hpill(dayLabel, day.actualCost != null ? "$" + fmtBig(day.actualCost) : "暂无"),
      hpill(view.isToday ? "标准价" : "标准价", day.standardCost != null ? "$" + fmtBig(day.standardCost) : "暂无"),
      st.planName ? hpill("套餐", st.planName) : "",
    ].join("");

    renderDotNumber($("heroTokens"), compact(day.totalTokens ?? 0));
    const totalTokens = lt.totalTokens != null ? lt.totalTokens : st.period?.totalTokens;
    $("heroTokBadge").textContent = view.isToday
      ? `总计 ${compact(totalTokens ?? day.totalTokens ?? 0)}`
      : `最近一天 ${String(day.date || "").slice(5)} · 总计 ${compact(totalTokens ?? day.totalTokens ?? 0)}`;
    $("heroTokenPills").innerHTML = [
      hpill("输入", compact(day.inputTokens ?? 0)),
      hpill("输出", compact(day.outputTokens ?? 0)),
      hpill("缓存", compact(day.cacheReadTokens ?? 0)),
    ].join("");

    renderDotNumber($("heroRequests"), localeInt(day.requests ?? 0));
    const avgMs = st.live?.avgDurationMs || day.avgDurationMs;
    $("heroReqBadge").textContent = `平均响应 ${avgMs ? fmtMs(avgMs) : "暂无"}`;
    const ltReq = lt.requests;
    $("heroRequestPills").innerHTML = ltReq != null ? hpill("累计请求", localeInt(ltReq)) : hpill("平均首字", day.avgFirstTokenMs ? fmtMs(day.avgFirstTokenMs) : "暂无");
    $("heroRpm").textContent = `${compact(st.live?.rpm || 0)} RPM`;
    $("heroTpm").textContent = `${compact(st.live?.tpm || 0)} TPM`;
  }

  // render: stat cards
  function renderStats() {
    const st = selectedStation();
    const stations = state.data?.stations || [];
    if (!st) {
      $("statKeys").textContent = "暂无";
      $("statCost").textContent = "暂无";
      $("statTokens").textContent = "暂无";
      $("statPerf").textContent = "暂无";
      return;
    }
    const view = todayView(st);
    const today = view.row || {};
    const lt = lifetimeOf(st);

    // API keys: count stations whose key we read; availability = reachable.
    const keyed = stations.filter((s) => s.hasKey);
    const usable = keyed.filter((s) => s.ok).length;
    const rate = keyed.length ? Math.round((usable / keyed.length) * 1000) / 10 : 0;
    $("statKeys").textContent = String(keyed.length);
    $("statKeyBadge").textContent = `${usable} 可用`;
    $("statKeySub").innerHTML = `启用率 <b>${rate.toFixed(1)}%</b> · 来自 Magpie 服务商与手动添加`;
    $("statKeyBar").style.width = `${Math.max(4, Math.min(100, rate))}%`;

    $("statCostBadge").textContent = view.isToday ? (today.costEstimated ? "估算" : "实际") : `最近一天 ${String(today.date || "").slice(5)}`;
    $("statCost").textContent = today.actualCost != null ? fmtCost(today.actualCost) : "暂无";
    $("statCostSub").innerHTML = `累计消费 <b>${lt.actualCost != null ? fmtCost(lt.actualCost) : "暂无"}</b>`;
    $("statCostSub2").innerHTML = `标准价 <b>${today.standardCost != null ? fmtCost(today.standardCost) : "暂无"}</b>`;
    void keyed;
    const totalTok = lt.totalTokens != null ? lt.totalTokens : st.period?.totalTokens ?? today.totalTokens ?? 0;
    $("statTokens").textContent = fmtTokens(totalTok);
    $("statTokensSub").innerHTML = `输入 <b>${fmtTokens(today.inputTokens ?? 0)}</b> · 输出 <b>${fmtTokens(today.outputTokens ?? 0)}</b> · 缓存 <b>${fmtTokens(today.cacheReadTokens ?? 0)}</b>`;

    const perfs = st.live?.avgDurationMs || today.avgDurationMs;
    $("statPerf").textContent = perfs ? fmtMs(perfs) : "暂无";
    $("statPerfSub").textContent = st.live?.avgDurationBasis
      ? `${fmtInt(st.live?.rpm || 0)} RPM · ${fmtTokens(st.live?.tpm || 0)} TPM · ${st.live.avgDurationBasis}`
      : `${fmtInt(st.live?.rpm || 0)} RPM · ${fmtTokens(st.live?.tpm || 0)} TPM`;
  }

  // render: breakdown by station
  function renderBreakdown(stations) {
    const host = $("breakdownList");
    $("breakdownNote").textContent = `${stations.length} 个中转站`;
    if (!stations.length) {
      host.innerHTML = `<div class="empty-text">还没有可监控的中转站。看板会读取 Magpie「服务商」里已配置 API Key 且支持用量接口的中转站；也可以点「+ 中转站」手动添加。</div>`;
      return;
    }
    host.innerHTML = stations
      .map((s) => {
        const view = todayView(s);
        const today = view.row || {};
        const cost = today.actualCost;
        const bal = s.balance?.amount;
        const costLabel = view.isToday ? "今日消费" : `最近一天 ${String(today.date || "").slice(5)} 消费`;
        return `
          <button type="button" class="bd-card" data-station="${escapeHtml(s.id)}" aria-pressed="${s.id === state.selectedId}">
            <div class="bd-head">
              <span class="bd-name">${escapeHtml(s.name)}</span>
              <span class="bd-tag">${escapeHtml(s.kindLabel || s.kind || "未知")}</span>
            </div>
            <div class="bd-cost">${cost != null ? escapeHtml(fmtCost(cost)) + (today.costEstimated ? "*" : "") : "暂无"} <span style="font-size:11px;font-weight:500;color:var(--muted)">${costLabel}</span></div>
            <div class="bd-rows">
              <span>余额 <b>${bal != null ? escapeHtml(fmtCost(bal)) : "暂无"}</b></span>
              <span>请求 <b>${escapeHtml(fmtInt(today.requests ?? 0))}</b></span>
              <span>Token <b>${escapeHtml(fmtTokens(today.totalTokens ?? 0))}</b></span>
              <span>周期 <b>${s.period?.actualCost != null ? escapeHtml(fmtCost(s.period.actualCost)) : "暂无"}</b></span>
            </div>
            ${s.errors?.[0]?.message ? `<div class="bd-err">${escapeHtml(s.errors[0].message)}${s.stale ? " · 显示上次数据" : ""}</div>` : ""}
          </button>`;
      })
      .join("");
    for (const el of host.querySelectorAll("[data-station]")) {
      el.addEventListener("click", () => selectStation(el.getAttribute("data-station") || ""));
    }
  }

  function selectStation(id) {
    if (!id || id === state.selectedId) return;
    state.selectedId = id;
    state.selectedDate = "";
    state.recentOpen = false;
    const sel = $("stationSelect");
    if (sel) sel.value = id;
    renderLead();
    renderTrend();
    renderHero();
    renderStats();
    renderBreakdown(state.data?.stations || []);
    renderModels();
    renderRecent();
    renderAdmin();
  }

  // render: models
  function renderModels() {
    const st = selectedStation();
    const body = $("modelBody");
    const models = Array.isArray(st?.models) ? st.models : [];
    $("modelsNote").textContent = st
      ? st.kind === "icode" && st.usageSource === "records"
        ? "按周期内请求明细统计"
        : st.usageSource === "log"
          ? "来自中转站请求日志（含分组路由名）"
          : st.usageSource === "log+local"
            ? "中转站请求日志为主，部分密钥回退到本地日志（无费用明细）"
            : st.usageSource === "local"
              ? "来自本地用量日志（无费用明细）"
              : ""
      : "";
    if (!models.length) {
      body.innerHTML = `<tr><td colspan="5" class="empty-row">暂无模型分布数据</td></tr>`;
      return;
    }
    body.innerHTML = models
      .slice(0, 12)
      .map(
        (m) => `
        <tr>
          <td class="model">${escapeHtml(m.model)}</td>
          <td class="num">${fmtInt(m.requests)}</td>
          <td class="num">${fmtTokens(m.totalTokens)}</td>
          <td class="num actual">${m.actualCost != null ? fmtCost(m.actualCost) : "暂无"}</td>
          <td class="num standard">${m.standardCost != null ? fmtCost(m.standardCost) : "暂无"}</td>
        </tr>`,
      )
      .join("");
  }

  // render: recent
  function renderRecent() {
    const st = selectedStation();
    const host = $("recentList");
    const recent = Array.isArray(st?.recent) ? st.recent : [];
    const shown = state.recentOpen ? recent : recent.slice(0, 6);
    $("recentNote").textContent = recent.length ? `近 7 天 · ${recent.length} 条` : "";
    if (!shown.length) {
      host.innerHTML = `<li class="empty-row">暂无最近请求</li>`;
      return;
    }
    const items = shown
      .map((r) => {
        const std = r.standardCost != null ? ` / 标准价 ${fmtCost(r.standardCost)}` : "";
        const cost = r.actualCost != null ? `${fmtCost(r.actualCost)}${std}` : r.failed ? "失败" : "暂无";
        const tokens = r.totalTokens != null ? `${fmtInt(r.totalTokens)} tokens` : "";
        return `
          <li class="recent-item${r.failed ? " is-failed" : ""}">
            <div class="rc-main">
              <div class="rc-model">${escapeHtml(r.model)}${r.effort ? ` <span class="rc-time">· ${escapeHtml(r.effort)}</span>` : ""}</div>
              <div class="rc-time">${escapeHtml(fmtDateTime(r.at))}${r.durationMs ? ` · ${escapeHtml(fmtMs(r.durationMs))}` : ""}${r.failed ? " · 失败" : ""}</div>
            </div>
            <div class="rc-side">
              <div class="rc-cost">${escapeHtml(cost)}</div>
              <div class="rc-tokens">${escapeHtml(tokens)}</div>
            </div>
          </li>`;
      })
      .join("");
    host.innerHTML =
      items +
      (recent.length > 6
        ? `<li><button type="button" class="recent-more" id="btnRecentMore">${state.recentOpen ? "收起" : "查看全部"}</button></li>`
        : "");
    $("btnRecentMore")?.addEventListener("click", () => {
      state.recentOpen = !state.recentOpen;
      renderRecent();
    });
  }

  // controls
  function bindMetric() {
    for (const btn of document.querySelectorAll("[data-metric]")) {
      btn.addEventListener("click", () => {
        const v = btn.getAttribute("data-metric");
        if (!["tokens", "cost", "requests"].includes(v) || v === state.metric) return;
        state.metric = v;
        for (const b of document.querySelectorAll("[data-metric]")) {
          b.setAttribute("aria-selected", b === btn ? "true" : "false");
        }
        renderTrend();
      });
    }
  }

  function bindRange() {
    for (const btn of document.querySelectorAll("[data-range]")) {
      btn.addEventListener("click", () => {
        const r = Number(btn.getAttribute("data-range"));
        if (![1, 7, 30].includes(r) || r === state.range) return;
        state.range = r;
        for (const b of document.querySelectorAll("[data-range]")) {
          b.setAttribute("aria-checked", b === btn ? "true" : "false");
        }
        state.selectedDate = "";
        const days = r === 1 ? 7 : r;
        if (days !== state.days) {
          state.days = days;
          load({ force: true });
        } else {
          renderTrend();
        }
      });
    }
  }

  function bindDayStepper() {
    const move = (delta) => {
      const st = selectedStation();
      if (!st) return;
      const rows = stationVisibleDays(st);
      let idx = rows.findIndex((r) => r.date === state.selectedDate);
      if (idx < 0) idx = rows.length - 1;
      const next = idx + delta;
      if (next < 0 || next >= rows.length) return;
      state.selectedDate = rows[next].date;
      renderTrend();
    };
    $("btnPrevDay")?.addEventListener("click", () => move(-1));
    $("btnNextDay")?.addEventListener("click", () => move(1));
    $("btnDetail")?.addEventListener("click", () => {
      state.detailOpen = !state.detailOpen;
      const btn = $("btnDetail");
      btn.setAttribute("aria-expanded", state.detailOpen ? "true" : "false");
      btn.textContent = `${state.detailOpen ? "▾" : "▸"} Token 明细`;
      renderTrend();
    });
  }

  function bindHeader() {
    $("stationSelect")?.addEventListener("change", (e) => selectStation(e.target.value));
    $("btnRefresh")?.addEventListener("click", () => load({ force: true }));
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") load();
    });
  }

  function bindQuick() {
    $("quickRefresh")?.addEventListener("click", () => load({ force: true }));
    $("quickAdd")?.addEventListener("click", () => openStations());
    $("quickAbout")?.addEventListener("click", () => {
      const about = $("about");
      if (!about) return;
      about.hidden = false;
      about.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  // manual stations dialog
  function renderManualList() {
    const host = $("manualList");
    if (!state.manual.length) {
      host.innerHTML = `<div class="manual-empty">还没有手动添加的中转站。</div>`;
      return;
    }
    host.innerHTML = state.manual
      .map(
        (s) => `
        <div class="manual-item">
          <div class="mi-name">${escapeHtml(s.name || s.origin)}</div>
          <div class="mi-origin">${escapeHtml(s.origin)}</div>
          <div class="mi-key">${escapeHtml(s.keyMasked || "")}</div>
          <button type="button" class="btn icon mi-del" data-del-origin="${escapeHtml(s.origin)}" aria-label="删除 ${escapeHtml(s.name || s.origin)}" title="删除">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15"/></svg>
          </button>
        </div>`,
      )
      .join("");
    for (const el of host.querySelectorAll("[data-del-origin]")) {
      el.addEventListener("click", async () => {
        const origin = el.getAttribute("data-del-origin");
        el.disabled = true;
        try {
          await api(`/api/stations/manual?origin=${encodeURIComponent(origin)}`, { method: "DELETE" });
          await loadManual();
          await load({ force: true });
        } catch (e) {
          $("manualStatus").textContent = e.message || String(e);
          $("manualStatus").classList.add("is-error");
        }
      });
    }
  }

  async function loadManual() {
    try {
      const doc = await api("/api/stations/manual");
      state.manual = Array.isArray(doc?.stations) ? doc.stations : [];
    } catch {
      state.manual = [];
    }
    renderManualList();
  }

  async function openStations() {
    const dlg = $("stationsDialog");
    $("manualStatus").textContent = "";
    $("manualStatus").classList.remove("is-error");
    await loadManual();
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
  }

  function bindStationsDialog() {
    const dlg = $("stationsDialog");
    $("btnStations")?.addEventListener("click", () => openStations());
    $("btnStationsClose")?.addEventListener("click", () => (typeof dlg.close === "function" ? dlg.close() : dlg.removeAttribute("open")));
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) typeof dlg.close === "function" ? dlg.close() : dlg.removeAttribute("open");
    });
    $("manualForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const origin = $("inpOrigin").value.trim();
      const key = $("inpKey").value.trim();
      const name = $("inpName").value.trim();
      const status = $("manualStatus");
      if (!origin || !key) {
        status.textContent = "请填写中转站地址与 API Key";
        status.classList.add("is-error");
        return;
      }
      status.classList.remove("is-error");
      status.textContent = "正在检测…";
      $("btnManualSave").disabled = true;
      try {
        // The POST returns the freshly loaded station list, so no second
        // full reload is needed here.
        const data = await api(`/api/stations/manual?days=${state.days}`, {
          method: "POST",
          body: { origin, key, name },
          timeoutMs: 45_000,
        });
        $("inpOrigin").value = "";
        $("inpKey").value = "";
        $("inpName").value = "";
        status.textContent = "已添加";
        if (data?.stations) {
          state.data = data;
          if (!state.selectedId || !data.stations.some((s) => s.id === state.selectedId)) {
            state.selectedId = pickDefaultStation(data.stations)?.id || "";
            state.selectedDate = "";
          }
          renderAll();
          hideBanner();
        }
        await loadManual();
      } catch (err) {
        status.textContent = err.message || String(err);
        status.classList.add("is-error");
        if (!recoverKeyIfPossible(err)) {
          /* keep the dialog open so the fields stay filled */
        }
      } finally {
        $("btnManualSave").disabled = false;
      }
    });
  }

  // management panel (read-only)
  function renderAdmin() {
    const st = selectedStation();
    const card = $("adminCard");
    const body = $("adminBody");
    if (!card || !body) return;
    const admin = st?.admin;
    if (!admin) {
      card.hidden = true;
      body.innerHTML = "";
      return;
    }
    card.hidden = false;
    // A saved credential whose fetch failed: show the error and offer config.
    if (!admin.ok && (!admin.account || admin.ok === false)) {
      $("adminNote").textContent = admin.origin || st.origin;
      const errs = Array.isArray(admin.errors) ? admin.errors : [];
      body.innerHTML = `<div class="empty-text">${escapeHtml(errs[0]?.message || "无法读取管理数据，请检查系统访问令牌与用户 ID")}</div>`;
      return;
    }
    $("adminNote").textContent = `${admin.account?.displayName || admin.account?.username || "账户"}${admin.account?.group ? " · " + admin.account.group : ""} · 只读`;
    const acc = admin.account || {};
    const tokenRows = (admin.tokens || []).slice(0, 20);
    const poolRows = (admin.pools || []).slice(0, 12);
    const pinRows = (admin.pins || []).slice(0, 12);
    const logRows = (admin.logs || []).slice(0, 12);
    const modelRows = (admin.usage || []).slice(0, 10);
    const empty = (t) => `<div class="admin-empty">${escapeHtml(t)}</div>`;
    const errNote = admin.errors?.length ? `<div class="bd-err">${escapeHtml(admin.errors[0].message)}</div>` : "";

    body.innerHTML = `
      <div class="admin-summary">
        <span class="pill">账户余额 <b>${escapeHtml(fmtCost(acc.quotaUsd))}</b></span>
        <span class="pill">已用额度 <b>${escapeHtml(fmtCost(acc.usedQuotaUsd))}</b></span>
        <span class="pill">累计请求 <b>${escapeHtml(fmtInt(acc.requestCount))}</b></span>
        <span class="pill">区间消费 <b>${escapeHtml(fmtCost(admin.period?.quotaUsd))}</b></span>
        <span class="pill">RPM <b>${escapeHtml(fmtInt(admin.period?.rpm))}</b></span>
        <span class="pill">TPM <b>${escapeHtml(fmtTokens(admin.period?.tpm))}</b></span>
      </div>
      ${errNote}
      <div class="admin-grid">
        <div class="admin-block">
          <h4>转发令牌 <span>${escapeHtml(String(admin.tokenTotal ?? (admin.tokens || []).length))}</span></h4>
          ${
            tokenRows.length
              ? `<div class="table-wrap"><table class="data admin-table">
                  <thead><tr><th>名称</th><th>密钥</th><th>状态</th><th class="num">剩余</th><th class="num">已用</th></tr></thead>
                  <tbody>${tokenRows
                    .map(
                      (t) => `<tr>
                        <td>${escapeHtml(t.name)}</td>
                        <td class="model">${escapeHtml(t.keyMasked)}</td>
                        <td>${escapeHtml(t.statusLabel)}</td>
                        <td class="num">${t.unlimited ? "不限" : escapeHtml(fmtCost(t.remainUsd))}</td>
                        <td class="num">${escapeHtml(fmtCost(t.usedUsd))}</td>
                      </tr>`,
                    )
                    .join("")}</tbody></table></div>`
              : empty("暂无令牌数据")
          }
        </div>
        <div class="admin-block">
          <h4>路由池 <span>${escapeHtml(String(admin.poolTotal ?? (admin.pools || []).length))}</span></h4>
          ${
            poolRows.length
              ? `<ul class="admin-list">${poolRows
                  .map(
                    (p) => `<li><span class="al-main">${escapeHtml(p.model)} <em>${escapeHtml(p.tokenName)}</em></span><span class="al-side">${escapeHtml(p.health || "暂无")} · ${escapeHtml(String(p.activeChannels))}/${escapeHtml(String(p.channels))} 渠道</span></li>`,
                  )
                  .join("")}</ul>`
              : empty("暂无路由池")
          }
        </div>
        <div class="admin-block">
          <h4>固定渠道 <span>${escapeHtml(String((admin.pins || []).length))}</span></h4>
          ${
            pinRows.length
              ? `<ul class="admin-list">${pinRows
                  .map(
                    (p) => `<li><span class="al-main">${escapeHtml(p.model)} <em>${escapeHtml(p.tokenName)}</em></span><span class="al-side">${escapeHtml(p.channelName || "渠道 " + p.channelId)} · ${escapeHtml(p.effective ? "生效" : "未生效")}</span></li>`,
                  )
                  .join("")}</ul>`
              : empty("暂无固定渠道")
          }
        </div>
        <div class="admin-block">
          <h4>用量汇总（按模型） <span>${escapeHtml(String(modelRows.length))}</span></h4>
          ${
            modelRows.length
              ? `<ul class="admin-list">${modelRows
                  .map(
                    (m) => `<li><span class="al-main">${escapeHtml(m.model)}</span><span class="al-side">${escapeHtml(fmtInt(m.requests))} 次 · ${escapeHtml(fmtTokens(m.totalTokens))} · ${escapeHtml(fmtCost(m.quotaUsd))}</span></li>`,
                  )
                  .join("")}</ul>`
              : empty("暂无用量汇总")
          }
        </div>
        <div class="admin-block admin-block-wide">
          <h4>近期消费日志 <span>${escapeHtml(String(admin.logTotal ?? (admin.logs || []).length))}</span></h4>
          ${
            logRows.length
              ? `<div class="table-wrap"><table class="data admin-table">
                  <thead><tr><th>时间</th><th>模型</th><th>令牌</th><th class="num">Token</th><th class="num">扣费</th></tr></thead>
                  <tbody>${logRows
                    .map(
                      (l) => `<tr>
                        <td>${escapeHtml(fmtDateTime(l.at))}</td>
                        <td class="model">${escapeHtml(l.model)}</td>
                        <td>${escapeHtml(l.tokenName)}</td>
                        <td class="num">${escapeHtml(fmtInt(l.totalTokens))}</td>
                        <td class="num actual">${escapeHtml(fmtCost(l.quotaUsd))}</td>
                      </tr>`,
                    )
                    .join("")}</tbody></table></div>`
              : empty("暂无消费日志")
          }
        </div>
      </div>`;
  }

  async function loadAdminAccounts() {
    try {
      const doc = await api("/api/admin/accounts");
      state.adminAccounts = Array.isArray(doc?.accounts) ? doc.accounts : [];
    } catch {
      state.adminAccounts = [];
    }
    renderAdminList();
  }

  function renderAdminList() {
    const host = $("adminList");
    if (!host) return;
    if (!state.adminAccounts.length) {
      host.innerHTML = `<div class="manual-empty">还没有配置管理凭据。</div>`;
      return;
    }
    host.innerHTML = state.adminAccounts
      .map(
        (a) => `
        <div class="manual-item">
          <div class="mi-name">${escapeHtml(a.name || a.origin)}</div>
          <div class="mi-origin">${escapeHtml(a.origin)} · 用户 ${escapeHtml(String(a.userId))}</div>
          <div class="mi-key">${escapeHtml(a.tokenMasked || "")}</div>
          <button type="button" class="btn icon mi-del" data-del-admin="${escapeHtml(a.origin)}" aria-label="删除 ${escapeHtml(a.name || a.origin)}" title="删除">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15"/></svg>
          </button>
        </div>`,
      )
      .join("");
    for (const el of host.querySelectorAll("[data-del-admin]")) {
      el.addEventListener("click", async () => {
        const origin = el.getAttribute("data-del-admin");
        el.disabled = true;
        try {
          await api(`/api/admin/accounts?origin=${encodeURIComponent(origin)}`, { method: "DELETE" });
          await loadAdminAccounts();
          await load({ force: true });
        } catch (e) {
          $("adminStatus").textContent = e.message || String(e);
          $("adminStatus").classList.add("is-error");
        }
      });
    }
  }

  async function openAdminDialog() {
    const dlg = $("adminDialog");
    $("adminStatus").textContent = "";
    $("adminStatus").classList.remove("is-error");
    // Prefill the origin of the currently selected station, if any.
    const st = selectedStation();
    if (st && $("inpAdminOrigin") && !$("inpAdminOrigin").value) $("inpAdminOrigin").value = st.origin;
    await loadAdminAccounts();
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
  }

  function bindAdminDialog() {
    const dlg = $("adminDialog");
    $("btnAdminConfig")?.addEventListener("click", () => openAdminDialog());
    $("quickAdmin")?.addEventListener("click", () => openAdminDialog());
    $("btnAdminClose")?.addEventListener("click", () => (typeof dlg.close === "function" ? dlg.close() : dlg.removeAttribute("open")));
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) typeof dlg.close === "function" ? dlg.close() : dlg.removeAttribute("open");
    });
    $("adminForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const origin = $("inpAdminOrigin").value.trim();
      const accessToken = $("inpAdminToken").value.trim();
      const userId = Number($("inpAdminUser").value.trim());
      const name = $("inpAdminName").value.trim();
      const status = $("adminStatus");
      if (!origin || !accessToken || !Number.isInteger(userId) || userId <= 0) {
        status.textContent = "请填写中转站地址、系统访问令牌和数字用户 ID";
        status.classList.add("is-error");
        return;
      }
      status.classList.remove("is-error");
      status.textContent = "正在验证…";
      $("btnAdminSave").disabled = true;
      try {
        await api("/api/admin/accounts", {
          method: "POST",
          body: { origin, accessToken, userId, name },
          timeoutMs: 20_000,
        });
        $("inpAdminToken").value = "";
        $("inpAdminUser").value = "";
        $("inpAdminName").value = "";
        status.textContent = "已验证并保存";
        await loadAdminAccounts();
        await load({ force: true });
      } catch (err) {
        status.textContent = err.message || String(err);
        status.classList.add("is-error");
        recoverKeyIfPossible(err);
      } finally {
        $("btnAdminSave").disabled = false;
      }
    });
  }

  // boot
  bindMetric();
  bindRange();
  bindDayStepper();
  bindHeader();
  bindQuick();
  bindStationsDialog();
  bindAdminDialog();
  load();
})();
