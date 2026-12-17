// Offline regression tests for the main-window failure/retry analysis.
// Uses synthetic aggregates only (no user DBs, no network/IPC server).
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { desktopSsrServerConfig } from "./desktop-ssr-loader.mjs";

const server = await createServer(desktopSsrServerConfig);
try {
  const periodPure = await server.ssrLoadModule("/src/dashboard/reportCacheComparison.ts");
  const pure = await server.ssrLoadModule("/src/dashboard/reportRequestOutcomes.ts");
  const { ReportRequestOutcomes } = await server.ssrLoadModule(
    "/src/dashboard/ReportRequestOutcomesCard.tsx"
  );
  const { I18nProvider } = await server.ssrLoadModule("/src/i18n/index.tsx");

  const fromMs = new Date(2026, 2, 1).getTime();
  const toMs = new Date(2026, 2, 8).getTime();
  const period = periodPure.reportComparisonPeriod(
    fromMs,
    toMs,
    new Date(2026, 2, 5, 12).getTime()
  );
  assert.ok(period);

  const allVisible = {
    zai: true,
    codex: true,
    claude: true,
    kimi: true,
    dsh: true,
    opencodego: true,
    minimax: true,
    cursor: false,
  };
  const meta = {
    zai: { label: "Z.ai", brand: "zai", color: "#0ea5e9" },
    codex: { label: "Codex", brand: "codex", color: "#10a37f" },
    claude: { label: "Claude", brand: "claude", color: "#d97757" },
    cursor: { label: "Cursor", brand: "cursor", color: "#8b5cf6" },
    kimi: { label: "Kimi Code", brand: "kimi", color: "#4338ca" },
    dsh: { label: "DeepSeek Harness", brand: "dsh", color: "#4c63f5" },
    opencodego: { label: "OpenCode", brand: "opencodego", color: "#f97316" },
    minimax: { label: "MiniMax Code", brand: "minimax", color: "#6d3ee4" },
  };

  const outcome = (overrides = {}) => ({
    status: "ok",
    requests: 0,
    failed_requests: 0,
    cancelled_requests: 0,
    retry_requests: 0,
    retry_attempts: 0,
    related_requests: 0,
    related_cost_usd: 0,
    related_cost_cny: 0,
    related_priced_requests: 0,
    related_unpriced_requests: 0,
    related_invalid_token_rows: 0,
    cost_error: false,
    related_partial: false,
    status_missing: false,
    retry_missing: false,
    status_unknown_rows: 0,
    retry_unknown_rows: 0,
    ...overrides,
  });
  const source = (name, outcomeData, rowStatus = "comparable") => ({
    source: name,
    basis: "included_input",
    current: {
      requests: 1,
      known_samples: 1,
      cache_read_tokens: 0,
      denominator_tokens: 1,
      cache_hit_rate: 0,
      status: "ok",
      missing_fields: [],
      invalid_rows: 0,
    },
    previous: {
      requests: 1,
      known_samples: 1,
      cache_read_tokens: 0,
      denominator_tokens: 1,
      cache_hit_rate: 0,
      status: "ok",
      missing_fields: [],
      invalid_rows: 0,
    },
    delta_percentage_points: 0,
    status: rowStatus,
    earliest_ms: null,
    history_insufficient: false,
    ...(outcomeData === undefined ? {} : { request_outcomes: outcomeData }),
  });

  const zcode = outcome({
    requests: 20,
    failed_requests: 2,
    cancelled_requests: 1,
    retry_requests: 3,
    retry_attempts: 4,
    related_requests: 5,
    related_cost_usd: 1.234,
    related_cost_cny: 8.638,
    related_priced_requests: 5,
  });
  const partial = outcome({
    status: "partial",
    requests: 8,
    failed_requests: 1,
    retry_requests: 2,
    retry_attempts: 3,
    related_requests: 3,
    related_cost_usd: 0.5,
    related_cost_cny: 3.5,
    related_priced_requests: 2,
    related_unpriced_requests: 1,
    related_partial: true,
    status_unknown_rows: 1,
  });
  const zeroPrice = outcome({
    requests: 4,
    failed_requests: 1,
    related_requests: 1,
    related_priced_requests: 1,
  });
  const missingPrice = outcome({
    requests: 3,
    failed_requests: 1,
    related_requests: 1,
    related_cost_usd: null,
    related_cost_cny: null,
    related_unpriced_requests: 1,
  });
  const noFields = outcome({
    status: "missing_fields",
    requests: 7,
    failed_requests: null,
    cancelled_requests: null,
    retry_requests: null,
    retry_attempts: null,
    related_requests: null,
    related_cost_usd: null,
    related_cost_cny: null,
    related_partial: true,
    status_missing: true,
    retry_missing: true,
    status_unknown_rows: 7,
    retry_unknown_rows: 7,
  });
  const costError = outcome({
    status: "partial",
    requests: 2,
    failed_requests: 1,
    related_requests: 1,
    related_cost_usd: null,
    related_cost_cny: null,
    related_unpriced_requests: 1,
    cost_error: true,
  });

  const data = {
    from_ms: fromMs,
    to_ms: toMs,
    prev_from_ms: period.previousFromMs,
    prev_to_ms: period.previousToMs,
    failed_sources: [],
    sources: [
      source("zcode", zcode),
      source("codex", partial, "comparable"),
      source("claude", zeroPrice, "comparable"),
      source("kimi", missingPrice, "comparable"),
      source("dsh", noFields, "missing_fields"),
      source("opencode", costError, "comparable"),
      // Missing request_outcomes simulates an old IPC response: rows must stay
      // honest rather than showing zeros or disappearing.
      source("minimaxcode", undefined, "comparable"),
    ],
  };

  // ===== Pure cost-state semantics =====
  assert.equal(pure.requestOutcomeCostState(zcode), "complete");
  assert.equal(pure.requestOutcomeCostState(zeroPrice), "complete");
  assert.equal(pure.requestOutcomeCostState(partial), "partial");
  assert.equal(pure.requestOutcomeCostState(missingPrice), "none");
  assert.equal(pure.requestOutcomeCostState(costError), "unavailable");
  assert.equal(
    pure.requestOutcomeCostState(outcome({ related_requests: null, status: "partial" })),
    "unavailable"
  );
  assert.equal(pure.requestOutcomeCostState(outcome()), "empty");
  assert.equal(pure.requestOutcomeCostText(zeroPrice, "usd"), "$0.00");
  assert.equal(pure.requestOutcomeCostText(missingPrice, "usd"), "—");
  assert.equal(
    pure.requestOutcomeCostText(
      outcome({
        related_requests: 1,
        related_priced_requests: 1,
        related_cost_usd: 0.00001,
        related_cost_cny: 0.00007,
      }),
      "usd"
    ),
    "<$0.0001",
    "tiny positive costs must not round to $0.0000"
  );
  assert.equal(
    pure.requestOutcomeCostText(
      outcome({
        related_requests: 1,
        related_priced_requests: 1,
        related_cost_usd: 0.00001,
        related_cost_cny: 0.00002,
      }),
      "cny"
    ),
    "<¥0.0001"
  );
  assert.equal(pure.requestOutcomeCostIsPartial(partial), true);
  assert.equal(pure.requestOutcomeCostIsPartial(zeroPrice), false);
  assert.equal(pure.requestOutcomeCostIsPartial(costError), false);

  // ===== Same visibility/agent/Cursor filter as cache comparison =====
  const selected = pure.selectRequestOutcomeRows(data, {
    agentVisibility: allVisible,
    agentScope: "all",
    cursorInReport: false,
  });
  assert.deepEqual(
    selected.rows.map((row) => row.source),
    ["zcode", "codex", "claude", "kimi", "dsh", "opencode", "minimaxcode"]
  );
  assert.equal(selected.cursorUnavailable, false);
  assert.deepEqual(
    pure.selectRequestOutcomeRows(data, {
      agentVisibility: { ...allVisible, minimax: false },
      agentScope: "all",
      cursorInReport: false,
    }).rows.map((row) => row.source),
    ["zcode", "codex", "claude", "kimi", "dsh", "opencode"]
  );
  assert.deepEqual(
    pure.selectRequestOutcomeRows(data, {
      agentVisibility: allVisible,
      agentScope: "codex",
      cursorInReport: false,
    }).rows.map((row) => row.source),
    ["codex"]
  );
  const cursorOnly = pure.selectRequestOutcomeRows(null, {
    agentVisibility: { ...allVisible, cursor: true },
    agentScope: "cursor",
    cursorInReport: true,
  });
  assert.equal(cursorOnly.cursorUnavailable, true);
  assert.deepEqual(cursorOnly.rows, []);

  // ===== Bilingual SSR rendering =====
  const renderWithLocale = (locale, props) => {
    const previous = globalThis.localStorage;
    const values = new Map([["zbar-locale", locale]]);
    globalThis.localStorage = {
      getItem: (key) => values.get(String(key)) ?? null,
      setItem: (key, value) => values.set(String(key), String(value)),
      removeItem: (key) => values.delete(String(key)),
    };
    try {
      return renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(ReportRequestOutcomes, props)
        )
      );
    } finally {
      if (previous === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = previous;
    }
  };
  const htmlText = (html) =>
    html
      .replace(/<[^>]*>/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim();
  const rowFor = (html, agent) => {
    const after = html.split(`data-source="${agent}"`)[1];
    return after ? after.split('data-source="')[0] : "";
  };
  const baseProps = {
    data,
    loading: false,
    error: false,
    agentVisibility: allVisible,
    agentScope: "all",
    reportAgentIds: ["zai", "codex", "claude", "kimi", "dsh", "opencodego", "minimax"],
    agentMeta: meta,
    deviceUnavailable: false,
    scopeNote: "仅本机来源，不含其他设备",
    period,
    currency: "usd",
  };

  const zh = renderWithLocale("zh", baseProps);
  const zhText = htmlText(zh);
  assert.match(zhText, /失败与重试/);
  assert.match(zhText, /仅本机来源，不含其他设备/);
  assert.match(zhText, /本期 2026-03-01 ~ 2026-03-07/);
  assert.match(zhText, /含今天，本期尚未结束/);
  assert.match(zhText, /相关请求估算费用/);
  assert.match(zhText, /同一请求可能既重试又失败或取消。费用按当前价格和汇率估算，每条请求只算一次，无法单独算出重试多花了多少。/);
  assert.doesNotMatch(zhText, /维度|三类并集|独立且可能重叠/);

  const zrow = rowFor(zh, "zai");
  for (const value of ["20", "2", "1", "3", "4", "5"]) assert.ok(zrow.includes(value));
  assert.match(zrow, /总请求数/);
  assert.match(zrow, /含重试请求数/);
  assert.match(zrow, /记录的重试次数/);
  assert.match(zrow, /相关请求（去重）/);
  assert.match(zrow, /\$1\.23/);

  const codexRow = rowFor(zh, "codex");
  assert.match(htmlText(codexRow), /只要确认失败、取消或发生过重试，就计入相关请求。\* 表示统计不完整。/);
  assert.match(htmlText(codexRow), /已计价 2\/3 条/);
  assert.match(htmlText(codexRow), /部分相关请求缺价或 Token 数据不完整，费用仅含已计价部分。/);
  assert.match(codexRow, /\$0\.50/);
  assert.doesNotMatch(htmlText(codexRow), /缺价 1 行/);

  const claudeRow = rowFor(zh, "claude");
  assert.match(claudeRow, /\$0\.00/);
  assert.doesNotMatch(claudeRow, /已计价|缺价|无法估算/);

  const kimiRow = rowFor(zh, "kimi");
  assert.match(kimiRow, /—/);
  assert.match(htmlText(kimiRow), /已计价 0\/1 条/);
  assert.match(htmlText(kimiRow), /相关请求缺价或 Token 数据不完整，无法估算费用。/);

  const dshRow = rowFor(zh, "dsh");
  assert.match(htmlText(dshRow), /DeepSeek Harness/);
  assert.match(htmlText(dshRow), /总请求数 7/);
  assert.match(htmlText(dshRow), /该来源未提供状态和重试记录。/);
  assert.doesNotMatch(dshRow, /data-outcome-metric="failed"/);
  assert.doesNotMatch(htmlText(dshRow), /旧数据/);
  assert.equal((dshRow.match(/该来源未提供/g) ?? []).length, 1);

  const opencodeRow = rowFor(zh, "opencodego");
  assert.match(htmlText(opencodeRow), /费用暂时无法计价（计价查询失败）；状态与重试统计仍可参考。/);
  assert.doesNotMatch(htmlText(opencodeRow), /缺价|已计价/);

  const oldIpcRow = rowFor(zh, "minimax");
  assert.match(htmlText(oldIpcRow), /当前数据未包含失败与重试汇总/);
  assert.doesNotMatch(oldIpcRow, /\$0\.00|data-outcome-metric="related"/);

  const en = renderWithLocale("en", {
    ...baseProps,
    scopeNote: "Local sources only — other devices excluded",
  });
  const enText = htmlText(en);
  assert.match(enText, /Failures and retries/);
  assert.match(enText, /Current 2026-03-01 ~ 2026-03-07/);
  assert.match(enText, /A request is included when failure, cancellation or any retry is confirmed\. \* marks incomplete statistics\./);
  assert.match(enText, /Priced 2\/3 requests/);
  assert.match(enText, /This source does not provide status or retry records\./);
  assert.match(enText, /Cost is temporarily unavailable because the pricing query failed; status and retry counts are still usable\./);
  assert.match(enText, /A request may both retry and fail or be cancelled\. Cost uses current prices and exchange rate, counting each request once; it cannot isolate how much retries cost extra\./);
  assert.doesNotMatch(enText, /dimensions|union|independent and may overlap/);

  const cny = renderWithLocale("zh", { ...baseProps, currency: "cny" });
  assert.match(htmlText(rowFor(cny, "zai")), /¥8\.64/);
  assert.match(htmlText(rowFor(cny, "codex")), /¥3\.50/);

  // Tiny positive cost stays visible in actual SSR output.
  const tinyData = {
    ...data,
    sources: [
      source(
        "zcode",
        outcome({
          requests: 1,
          failed_requests: 1,
          related_requests: 1,
          related_priced_requests: 1,
          related_cost_usd: 0.00001,
          related_cost_cny: 0.00007,
        })
      ),
    ],
  };
  const tiny = renderWithLocale("zh", { ...baseProps, data: tinyData });
  assert.match(tiny, /&lt;\$0\.0001/);
  assert.doesNotMatch(tiny, /\$0\.0000/);

  // ===== Filters, unavailable modes, stale protection and branch states =====
  const hidden = renderWithLocale("zh", {
    ...baseProps,
    agentVisibility: { ...allVisible, minimax: false, dsh: false },
  });
  assert.doesNotMatch(hidden, /data-source="minimax"/);
  assert.doesNotMatch(hidden, /data-source="dsh"/);
  assert.match(hidden, /data-source="zai"/);

  const scoped = renderWithLocale("zh", { ...baseProps, agentScope: "codex" });
  assert.match(scoped, /data-source="codex"/);
  assert.doesNotMatch(scoped, /data-source="zai"/);
  assert.doesNotMatch(scoped, /data-source="claude"/);

  const remote = renderWithLocale("zh", { ...baseProps, deviceUnavailable: true });
  assert.match(htmlText(remote), /当前选择了其他设备：无法按来源取得可靠的状态与重试记录，暂不分析/);
  assert.doesNotMatch(remote, /data-source="zai"|\$1\.23/);

  const cursorMarkup = renderWithLocale("zh", {
    ...baseProps,
    data: null,
    agentScope: "cursor",
    reportAgentIds: ["cursor"],
    agentVisibility: { ...allVisible, cursor: true },
  });
  assert.match(cursorMarkup, /data-source="cursor" data-status="unavailable"/);
  assert.match(htmlText(cursorMarkup), /Cursor 仅提供远端事件汇总，无法核对失败、取消与重试记录/);
  assert.doesNotMatch(htmlText(cursorMarkup), /当前来源与区间没有可用的失败或重试记录/);

  const nextPeriod = periodPure.reportComparisonPeriod(
    new Date(2026, 2, 20).getTime(),
    new Date(2026, 2, 27).getTime(),
    new Date(2026, 2, 25).getTime()
  );
  assert.ok(nextPeriod);
  const stale = renderWithLocale("zh", {
    ...baseProps,
    period: nextPeriod,
    loading: false,
  });
  assert.doesNotMatch(stale, /data-source="zai"|\$1\.23/);
  assert.match(htmlText(stale), /正在核对该本机来源的状态与重试记录/);

  const loading = renderWithLocale("zh", { ...baseProps, data: null, loading: true });
  assert.match(htmlText(loading), /正在核对该本机来源的状态与重试记录/);
  assert.doesNotMatch(loading, /data-source="zai"/);
  const loadError = renderWithLocale("zh", {
    ...baseProps,
    data: null,
    loading: false,
    error: true,
  });
  assert.match(htmlText(loadError), /失败与重试分析加载失败，不影响报告其他内容/);
  assert.doesNotMatch(loadError, /data-source="zai"/);
  const noRows = renderWithLocale("zh", {
    ...baseProps,
    data: { ...data, sources: [] },
    reportAgentIds: [],
  });
  assert.match(htmlText(noRows), /当前来源与区间没有可用的失败或重试记录/);

  console.log("report-request-outcomes-tests: all assertions passed");
} finally {
  await server.close();
}
