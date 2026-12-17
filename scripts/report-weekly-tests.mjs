// Offline regression tests for the sanitized fixed-range weekly report.
// Uses synthetic aggregates only (no real DBs/session logs, no network/IPC).
import assert from "node:assert/strict";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { desktopSsrServerConfig } from "./desktop-ssr-loader.mjs";

const server = await createServer(desktopSsrServerConfig);
try {
  const weekly = await server.ssrLoadModule("/src/dashboard/reportWeekly.ts");
  const periodPure = await server.ssrLoadModule("/src/dashboard/reportCacheComparison.ts");
  const outcomePure = await server.ssrLoadModule("/src/dashboard/reportRequestOutcomes.ts");
  const { ReportWeeklyReport, WeeklyReportPreviewDialog } = await server.ssrLoadModule(
    "/src/dashboard/ReportWeeklyReport.tsx"
  );
  const { I18nProvider } = await server.ssrLoadModule("/src/i18n/index.tsx");
  const { zh } = await server.ssrLoadModule("/src/i18n/zh.ts");
  const { en } = await server.ssrLoadModule("/src/i18n/en.ts");
  const dicts = { zh, en };
  const makeT = (locale) => (key, vars) => {
    const template = dicts[locale][key];
    assert.ok(typeof template === "string", `missing ${locale} key ${key}`);
    return vars
      ? template.replace(/\{(\w+)\}/g, (raw, name) =>
          name in vars ? String(vars[name]) : raw
        )
      : template;
  };
  const tZh = makeT("zh");
  const tEn = makeT("en");

  function withTz(zone, fn) {
    const saved = process.env.TZ;
    process.env.TZ = zone;
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  }

  // ===== Fixed local-calendar period, DST and previous seven days =====
  withTz("America/New_York", () => {
    const now = new Date(2026, 2, 10, 12).getTime();
    const p = weekly.reportWeeklyPeriod(now);
    assert.ok(p);
    assert.equal(p.days, 7);
    assert.equal(p.includesToday, true);
    assert.equal(
      periodPure.comparisonDateRange(p.currentFromMs, p.currentToMs),
      "2026-03-04 ~ 2026-03-10"
    );
    assert.equal(
      periodPure.comparisonDateRange(p.previousFromMs, p.previousToMs),
      "2026-02-25 ~ 2026-03-03"
    );
    // Mar 8 2026 springs forward: 7 local days are 167h, not fixed 168h.
    assert.equal(p.currentToMs - p.currentFromMs, 7 * 3_600_000 * 24 - 3_600_000);
    assert.equal(p.previousToMs - p.previousFromMs, 7 * 3_600_000 * 24);
    assert.equal(p.previousToMs, p.currentFromMs);
    assert.equal(weekly.reportWeeklyPeriod(Number.NaN), null);
  });

  const now = new Date(2026, 2, 5, 12).getTime();
  const period = weekly.reportWeeklyPeriod(now);
  assert.ok(period);
  assert.equal(period.days, 7);
  assert.equal(period.includesToday, true);
  const currentRange = periodPure.comparisonDateRange(period.currentFromMs, period.currentToMs);
  const previousRange = periodPure.comparisonDateRange(period.previousFromMs, period.previousToMs);

  // ===== Safe filename: date range + saving milliseconds, no path pieces =====
  const filename = weekly.weeklyReportFilename(period, 1770000000123);
  assert.match(filename, /^agenthud-weekly-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}-1770000000123\.md$/);
  assert.equal(filename.includes("/"), false);
  assert.equal(filename.includes("\\"), false);
  assert.equal(filename.includes(".."), false);
  assert.notEqual(
    weekly.weeklyReportFilename(period, 1770000000124),
    filename,
    "same-day saves must include distinct millisecond stamps"
  );
  assert.match(
    weekly.weeklyReportFilename(null, Number.NaN),
    /^agenthud-weekly-date-to-date-0\.md$/
  );

  // ===== Synthetic aggregate (backend-shaped) =====
  const allVisible = {
    zai: true,
    codex: true,
    claude: true,
    kimi: true,
    dsh: true,
    opencodego: true,
    minimax: true,
    cursor: true,
  };
  const hit = (rate, opts = {}) => ({
    requests: opts.requests ?? 20,
    known_samples: opts.known_samples ?? opts.known ?? opts.requests ?? 20,
    cache_read_tokens:
      opts.read !== undefined ? opts.read : rate === null ? null : Math.round((rate ?? 0) * 100),
    denominator_tokens:
      opts.denom !== undefined ? opts.denom : rate === null ? null : 100,
    cache_hit_rate: rate,
    status: opts.status ?? "ok",
    missing_fields: opts.missing ?? [],
    invalid_rows: opts.invalid ?? 0,
  });
  const source = (name, basis, status, current, previous, delta = null, extra = {}) => ({
    source: name,
    basis,
    current,
    previous,
    delta_percentage_points: delta,
    status,
    earliest_ms: new Date(2026, 1, 20).getTime(),
    history_insufficient: false,
    ...extra,
  });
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
  const codex = outcome({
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
  const claude = outcome({
    requests: 4,
    failed_requests: 1,
    related_requests: 1,
    related_priced_requests: 1,
  });
  const kimi = outcome({
    requests: 3,
    failed_requests: 1,
    related_requests: 1,
    related_cost_usd: null,
    related_cost_cny: null,
    related_unpriced_requests: 1,
  });
  const dsh = outcome({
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
  const opencode = outcome({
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
    from_ms: period.currentFromMs,
    to_ms: period.currentToMs,
    prev_from_ms: period.previousFromMs,
    prev_to_ms: period.previousToMs,
    failed_sources: [],
    sources: [
      source(
        "zcode",
        "included_input",
        "comparable",
        hit(0.4, { requests: 20, known: 20, read: 40, denom: 100 }),
        hit(0.55, { requests: 25, known: 25, read: 55, denom: 100 }),
        -15,
        { request_outcomes: zcode }
      ),
      source(
        "codex",
        "included_input",
        "comparable",
        hit(0.25, { requests: 8, known: 8, read: 25, denom: 100 }),
        hit(0.3, { requests: 9, known: 9, read: 30, denom: 100 }),
        -5,
        { request_outcomes: codex }
      ),
      source(
        "claude",
        "separate_input_cache_read_cache_write",
        "comparable",
        hit(0.2, { requests: 4, known: 4, read: 20, denom: 100 }),
        hit(0.15, { requests: 4, known: 4, read: 15, denom: 100 }),
        5,
        { request_outcomes: claude }
      ),
      source(
        "kimi",
        "separate_input_cache_read_cache_write",
        "missing_fields",
        { ...hit(null, { requests: 3, known: 2, status: "missing_fields", missing: ["cache_creation_input_tokens"] }), cache_read_tokens: null, denominator_tokens: null, cache_hit_rate: null },
        hit(0.2, { requests: 4, known: 4, read: 20, denom: 100 }),
        null,
        { request_outcomes: kimi }
      ),
      source(
        "dsh",
        "included_input",
        "comparable",
        hit(0.5, { requests: 7, known: 7, read: 35, denom: 70 }),
        hit(0.45, { requests: 7, known: 7, read: 32, denom: 71 }),
        5,
        { request_outcomes: dsh }
      ),
      source(
        "opencode",
        "included_input",
        "comparable",
        hit(0.3, { requests: 2, known: 2, read: 3, denom: 10 }),
        hit(0.25, { requests: 2, known: 2, read: 3, denom: 12 }),
        5,
        { request_outcomes: opencode }
      ),
      source(
        "minimaxcode",
        "included_input",
        "comparable",
        hit(0.6, { requests: 3, known: 3, read: 18, denom: 30 }),
        hit(0.5, { requests: 3, known: 3, read: 15, denom: 30 }),
        10,
        // Missing request_outcomes simulates an old IPC response.
      ),
    ],
  };

  const build = (overrides = {}) =>
    weekly.buildWeeklyReportMarkdown({
      period,
      data,
      agentVisibility: allVisible,
      agentScope: "all",
      currency: "usd",
      locale: "zh",
      t: tZh,
      ...overrides,
    });

  const md = build();
  assert.match(md, /^# 脱敏周报\n/);
  assert.ok(md.includes(`仅本机范围，不含其他设备`));
  assert.ok(md.includes(`本期（近 7 个本地自然日，含今天，尚未结束）：${currentRange}`));
  assert.ok(md.includes(`此前 7 天：${previousRange}`));
  assert.ok(md.includes(`当前可见 Agent：Z.ai, Codex, Claude, Kimi Code, DeepSeek Harness, OpenCode, MiniMax Code, Cursor`));
  assert.ok(md.includes(tZh("report.weekly.cursorExcluded")));
  assert.equal(md.includes(tZh("report.weekly.independent")), false);
  assert.equal(md.includes("不会自动发送"), false);
  assert.equal(md.split(tZh("report.weekly.privacy")).length - 1, 1);
  assert.ok(md.includes("## 缓存命中率对比"));
  assert.ok(md.includes("40.00%"));
  assert.ok(md.includes("55.00%"));
  assert.ok(md.includes("有效请求 20/20"));
  assert.ok(md.includes("有效请求 25/25"));
  assert.ok(md.includes("缓存读取 40 Token"));
  assert.ok(md.includes("输入总量 100 Token"));
  assert.ok(md.includes("变化: 下降 15.00 个百分点"));
  assert.ok(md.includes("口径: 输入总量含缓存读取"));
  assert.ok(md.includes("口径: 输入总量含普通输入、缓存读取和写入"));
  assert.ok(md.includes("旧数据缺少缓存信息，未计算命中率"));
  assert.ok(md.includes("## 失败与重试（仅本期）"));
  assert.ok(md.includes("失败与重试只覆盖本期（近 7 天）；此前 7 天仅有缓存对比。"));
  assert.ok(md.includes(tZh("report.requestOutcomes.footnote")));
  assert.ok(md.includes(tZh("report.weekly.md.readComparisonOmitted")));
  assert.ok(md.includes("重复读取对比目前仅在“会话 → 任务时间线”按单个会话提供"));
  assert.ok(md.includes("没有可靠的周范围聚合"));
  assert.ok(md.includes("未纳入本周报，也未扫描会话日志"));
  assert.ok(md.includes("_由 AgentHUD 在本地生成 · "));

  const segment = (markdown, label) => {
    const token = `- **${label}**`;
    const index = markdown.lastIndexOf(token);
    if (index < 0) return "";
    const rest = markdown.slice(index + token.length);
    const cuts = [rest.indexOf("\n- **"), rest.indexOf("\n\n")].filter((n) => n >= 0);
    return rest.slice(0, cuts.length ? Math.min(...cuts) : rest.length);
  };
  const zline = segment(md, "Z.ai");
  assert.ok(zline.includes("总请求数: 20"));
  assert.ok(zline.includes("失败: 2"));
  assert.ok(zline.includes("取消: 1"));
  assert.ok(zline.includes("含重试请求数: 3"));
  assert.ok(zline.includes("记录的重试次数: 4"));
  assert.ok(zline.includes("相关请求（去重）: 5"));
  assert.ok(zline.includes("相关请求估算费用: $1.23 (已计价 5/5 条)"));

  const cline = segment(md, "Codex");
  assert.ok(cline.includes("失败: 1*"));
  assert.ok(cline.includes("相关请求（去重）: 3*"));
  assert.ok(cline.includes("相关请求估算费用: $0.50* (已计价 2/3 条)"));
  assert.ok(cline.includes("状态未知 1 行，未计入失败或取消。"));
  assert.ok(cline.includes("只要确认失败、取消或发生过重试，就计入相关请求。* 表示统计不完整。"));
  assert.ok(cline.includes("部分相关请求缺价或 Token 数据不完整，费用仅含已计价部分。"));

  const zeroLine = segment(md, "Claude");
  assert.ok(zeroLine.includes("相关请求估算费用: $0.00 (已计价 1/1 条)"));
  assert.equal(/缺价|无法估算/.test(zeroLine), false);

  const missingLine = segment(md, "Kimi Code");
  assert.ok(missingLine.includes("相关请求估算费用: — (已计价 0/1 条)"));
  assert.ok(missingLine.includes("相关请求缺价或 Token 数据不完整，无法估算费用。"));

  const dshLine = segment(md, "DeepSeek Harness");
  assert.ok(dshLine.includes("总请求数 7"));
  assert.ok(dshLine.includes("该来源未提供状态和重试记录。"));
  assert.equal(dshLine.includes("失败:"), false);
  assert.equal((dshLine.match(/该来源未提供/g) ?? []).length, 1);

  const costErrorLine = segment(md, "OpenCode");
  assert.ok(costErrorLine.includes("相关请求估算费用: —"));
  assert.ok(costErrorLine.includes("费用暂时无法计价（计价查询失败）；状态与重试统计仍可参考。"));
  assert.equal(/已计价|缺价/.test(costErrorLine), false);

  const oldIpcline = segment(md, "MiniMax Code");
  assert.ok(oldIpcline.includes("当前数据未包含失败与重试汇总，无法判断状态或重试情况。"));

  // ===== No confirmed related rows + uncertainty never shows fake zero =====
  const noConfirmed = outcome({
    status: "partial",
    requests: 4,
    failed_requests: null,
    cancelled_requests: null,
    retry_requests: null,
    retry_attempts: null,
    related_requests: null,
    related_cost_usd: null,
    related_cost_cny: null,
    related_partial: true,
    status_unknown_rows: 4,
    retry_unknown_rows: 4,
  });
  const noConfirmedMd = build({
    data: {
      ...data,
      sources: [
        source(
          "zcode",
          "included_input",
          "comparable",
          hit(0.4, { requests: 4, known: 4, read: 40, denom: 100 }),
          hit(0.55, { requests: 4, known: 4, read: 55, denom: 100 }),
          -15,
          { request_outcomes: noConfirmed }
        ),
      ],
    },
  });
  const noConfirmedLine = segment(noConfirmedMd, "Z.ai");
  assert.ok(noConfirmedLine.includes("相关请求（去重）: —"));
  assert.ok(noConfirmedLine.includes("相关请求估算费用: —"));
  assert.equal(noConfirmedLine.includes("已计价"), false);
  assert.ok(noConfirmedLine.includes("没有任何记录确认失败、取消或重试，且部分记录无法确认，因此不显示为 0。"));

  // ===== English copy and CNY currency =====
  const enMd = build({ locale: "en", t: tEn });
  assert.ok(enMd.includes("# Sanitized weekly report"));
  assert.ok(enMd.includes("Local sources only; other devices excluded"));
  assert.ok(enMd.includes("Current period (last 7 local days, includes today, still in progress): " + currentRange));
  assert.ok(enMd.includes("Previous 7 days: " + previousRange));
  assert.ok(enMd.includes("Currently visible agents: Z.ai, Codex, Claude, Kimi Code, DeepSeek Harness, OpenCode, MiniMax Code, Cursor"));
  assert.ok(enMd.includes("A request may both retry and fail or be cancelled. Cost uses current prices and exchange rate, counting each request once; it cannot isolate how much retries cost extra."));
  assert.ok(enMd.includes("Repeated-read comparison is currently available only per session in “Sessions → Task timeline”."));
  assert.equal(enMd.includes("脱敏周报"), false);
  const cnyMd = build({ currency: "cny" });
  assert.ok(segment(cnyMd, "Z.ai").includes("¥8.64"));
  assert.ok(segment(cnyMd, "Codex").includes("¥3.50"));

  // ===== Source visibility and agent scope =====
  const hiddenMd = build({ agentVisibility: { ...allVisible, dsh: false, minimax: false } });
  assert.equal(hiddenMd.includes("DeepSeek Harness"), false);
  assert.equal(hiddenMd.includes("MiniMax Code"), false);
  assert.ok(hiddenMd.includes("Z.ai"));
  const scopedMd = build({ agentScope: "codex" });
  assert.ok(scopedMd.includes("**Codex**"));
  assert.equal(scopedMd.includes("**Z.ai**"), false);
  assert.equal(scopedMd.includes("**Claude**"), false);
  assert.ok(scopedMd.includes("当前可见 Agent：Codex"));
  const cursorOnly = build({ agentScope: "cursor" });
  assert.ok(cursorOnly.includes("当前可见 Agent：Cursor"));
  assert.ok(cursorOnly.includes(tZh("report.weekly.cursorExcluded")));
  assert.equal(cursorOnly.includes("**Z.ai**"), false);
  assert.equal(cursorOnly.includes("**Codex**"), false);
  assert.ok(cursorOnly.includes("当前来源与区间没有可用的缓存数据"));
  assert.ok(cursorOnly.includes("当前来源与区间没有可用的失败或重试记录"));
  const noneVisible = build({
    agentVisibility: { ...allVisible, zai: false, codex: false, claude: false, kimi: false, dsh: false, opencodego: false, minimax: false, cursor: false },
  });
  assert.ok(noneVisible.includes("当前可见 Agent：无可用的本机来源"));

  // ===== Terminals only from fixed whitelist names/numbers/dates/fixed copy =====
  const dirtyData = {
    ...data,
    failed_sources: ["ACCOUNT_SECRET_DEVICE"],
    sources: [
      source(
        "account-secret-model",
        "SECRET_BASIS",
        "SECRET_STATUS",
        hit(0.4, { requests: 9, known: 9, read: 40, denom: 100 }),
        hit(0.5, { requests: 9, known: 9, read: 50, denom: 100 }),
        1,
        { request_outcomes: outcome({ requests: 9, failed_requests: 1, related_requests: 1, related_priced_requests: 1 }), raw_error: "SECRET_RAW" }
      ),
      source(
        "zcode",
        "SECRET_BASIS",
        "SECRET_STATUS",
        hit(0.4, { requests: 2, known: 2, read: 4, denom: 10 }),
        hit(0.5, { requests: 2, known: 2, read: 5, denom: 10 }),
        1,
        { request_outcomes: outcome({ requests: 2, failed_requests: 1, related_requests: 1, related_priced_requests: 1 }) }
      ),
    ],
  };
  const dirtyMd = build({ data: dirtyData });
  assert.equal(/SECRET|account-secret|ACCOUNT_SECRET|SECRET_RAW|SECRET_BASIS|SECRET_STATUS/.test(dirtyMd), false);
  assert.ok(dirtyMd.includes("**Z.ai**"));

  // ===== Copy/save use the same Markdown string; failures never leak errors =====
  let copied = null;
  assert.equal(
    await weekly.copyWeeklyReportMarkdown(md, async (text) => {
      copied = text;
    }),
    true
  );
  assert.equal(copied, md);
  let savedContent = null;
  let savedName = null;
  assert.equal(
    await weekly.saveWeeklyReportMarkdown(md, period, 1770000000123, async (content, name) => {
      savedContent = content;
      savedName = name;
    }),
    true
  );
  assert.equal(savedContent, md);
  assert.equal(savedName, filename);
  assert.equal(
    await weekly.copyWeeklyReportMarkdown(md, async () => {
      throw new Error("/home/private/path");
    }),
    false
  );
  assert.equal(
    await weekly.saveWeeklyReportMarkdown(md, period, 1770000000124, async () => {
      throw new Error("private path");
    }),
    false
  );

  assert.equal(weekly.weeklyReportActionIsCurrent(4, 4, "preview-a", "preview-a"), true);
  assert.equal(weekly.weeklyReportActionIsCurrent(4, 5, "preview-a", "preview-a"), false);
  assert.equal(weekly.weeklyReportActionIsCurrent(4, 4, "preview-a", "preview-b"), false);

  // ===== SSR preview exactly renders the same Markdown; entry is manual only =====
  const renderWithLocale = (locale, component, props) => {
    const previous = globalThis.localStorage;
    const values = new Map([["zbar-locale", locale]]);
    globalThis.localStorage = {
      getItem: (key) => values.get(String(key)) ?? null,
      setItem: (key, value) => values.set(String(key), String(value)),
      removeItem: (key) => values.delete(String(key)),
    };
    try {
      return renderToStaticMarkup(
        createElement(I18nProvider, null, createElement(component, props))
      );
    } finally {
      if (previous === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = previous;
    }
  };
  const decodeHtml = (text) =>
    text
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&amp;/g, "&");
  const scope = weekly.weeklyReportScope(allVisible, "all");
  const dialogProps = {
    period,
    scope,
    markdown: md,
    waiting: false,
    loading: false,
    failed: false,
    statusText: "",
    actionsDisabled: false,
    onCopy: () => {},
    onSave: () => {},
    onClose: () => {},
    dialogRef: createRef(),
    closeRef: createRef(),
  };
  const dialogHtml = renderWithLocale("zh", WeeklyReportPreviewDialog, dialogProps);
  assert.match(dialogHtml, /role="dialog"/);
  assert.match(dialogHtml, /aria-modal="true"/);
  assert.match(dialogHtml, /aria-labelledby="weekly-report-title"/);
  const preMatch = dialogHtml.match(/<pre[^>]*>([\s\S]*?)<\/pre>/);
  assert.ok(preMatch, "weekly preview must render a pre block");
  assert.equal(decodeHtml(preMatch[1]), md, "preview text must equal the copied/saved Markdown");
  assert.ok(dialogHtml.includes("脱敏周报预览"));
  assert.ok(dialogHtml.includes("Markdown 预览"));
  assert.ok(dialogHtml.includes("固定区间，独立于上方报告范围与设备筛选。"));
  assert.ok(!dialogHtml.includes("不会自动发送、复制或保存"));

  const entryProps = {
    agentVisibility: allVisible,
    agentScope: "all",
    currency: "usd",
    ready: true,
    refreshToken: 0,
    pricingKey: "test",
  };
  const zhEntry = renderWithLocale("zh", ReportWeeklyReport, entryProps);
  assert.match(zhEntry, /class="weekly-report-entry"/);
  assert.ok(zhEntry.includes("脱敏周报"));
  assert.equal(zhEntry.includes("weekly-report__dialog"), false, "preview must not auto-open");
  const enEntry = renderWithLocale("en", ReportWeeklyReport, entryProps);
  assert.ok(enEntry.includes("Sanitized weekly"));
  assert.equal(enEntry.includes("weekly-report__dialog"), false);
  const waitingHtml = renderWithLocale("zh", WeeklyReportPreviewDialog, {
    ...dialogProps,
    markdown: null,
    waiting: true,
  });
  assert.ok(waitingHtml.includes("正在等待本机报告刷新完成…"));
  const errorHtml = renderWithLocale("zh", WeeklyReportPreviewDialog, {
    ...dialogProps,
    markdown: null,
    failed: true,
  });
  assert.ok(errorHtml.includes("脱敏周报加载失败，未生成预览。"));
  assert.equal(errorHtml.includes("<pre"), false);

  console.log("report-weekly-tests: all assertions passed");
} finally {
  await server.close();
}
