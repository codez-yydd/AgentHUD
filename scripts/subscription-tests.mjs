// Exercise the real desktop registries and dashboard projection with offline samples.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { desktopSsrServerConfig } from "./desktop-ssr-loader.mjs";

const server = await createServer(desktopSsrServerConfig);
try {
  const [agents, model, { zh }, { en }, { isCredResettableError }] = await Promise.all(
    ["agentVisibility", "dashboard/quota/model", "i18n/zh", "i18n/en", "api"].map(
      (name) => server.ssrLoadModule(`/src/${name}.ts`)
    )
  );
  const [logs, overview, compare] = await Promise.all(
    ["logs", "overview", "compare"].map((page) =>
      server.ssrLoadModule(`/src/dashboard/${page}/model.ts`)
    )
  );
  const { hasRemoteUsage } = await server.ssrLoadModule("/src/merge.ts");
  assert.equal(hasRemoteUsage({ overall: { requests: 0, total_tokens: 0 } }), false);
  assert.equal(hasRemoteUsage({ overall: { requests: 1, total_tokens: 0 } }), true);
  assert.equal(hasRemoteUsage({ overall: { requests: 0, total_tokens: 100 } }), true);
  const {
    cursorTotalOnly, claudeModelWindows, claudeSpending, isExpiredProviderQuotaWindow,
    preferredPlanEntry, opencodeGoCredentialSource, opencodeGoQuotaBadge,
    hasValidPercentageQuota, MINIMAX_WEEKLY_UNLIMITED_KEY, MINIMAX_UNAVAILABLE_KEY,
  } = await server.ssrLoadModule("/src/agentQuota.ts");
  const {
    mergeAgentQuotaSnapshots, calculateAgentQuotaDeltas, currentLoginDeltas,
    todayStartMs, agentQuotaRequestBounds, isAgentQuotaDayCurrent, nextLocalDayStartMs,
  } = await server.ssrLoadModule("/src/agentQuota.ts");
  const {
    acceptAccountQuotasForDay, clearAccountTodayDeltas,
    datedTodayDeltaPayload, parseDatedTodayDelta,
  } = await server.ssrLoadModule("/src/todayDeltaCache.ts");
  const { dateStr } = await server.ssrLoadModule("/src/format.ts");
  const {
    percentageQuotaWindows, summaryCredentialGroup, summaryQuotaHasContent, summaryQuotaShowsEmpty,
  } = await server.ssrLoadModule("/src/dashboard/summaryQuota.ts");
  const {
    isExpiredQuotaWindow, isResetOnlyQuotaAgent, nextQuotaExpiryAt,
    nextQuotaExpiryDelay, pruneExpiredQuotaUsage, syncQuotaExpiry,
    QUOTA_TIMER_MAX_MS,
  } = await server.ssrLoadModule("/src/quotaExpiry.ts");
  const {
    findHudAgent, hasMultipleHudAccounts, hudAgentKey, orderHudAgents,
    hudAgentRowKeys, moveHudAgentInOrder,
  } = await server.ssrLoadModule("/src/hudAgentIdentity.ts");
  const {
    hudAccountDisplay, hudOpencodeGoOrigin,
  } = await server.ssrLoadModule("/src/hudOpencodeOrigin.ts");
  const {
    islandOpencodeGoBadge,
  } = await server.ssrLoadModule("/src/island/opencodeGoBadge.ts");
  const {
    syncAgentUsageState,
    acceptAgentUsageSnapshot,
    advanceAgentUsageState,
    agentUsageTimerDelay,
  } = await server.ssrLoadModule("/src/dashboard/islandSettings/agentUsageSync.ts");
  const {
    mergeSavedDraft,
  } = await server.ssrLoadModule("/src/dashboard/islandSettings/wset/saveMerge.ts");
  const {
    isCompleteIslandConfigSnapshot,
    resolveInitialIslandSnapshot,
  } = await server.ssrLoadModule("/src/island/startupState.ts");
  const { mergeTodayUsage } = await server.ssrLoadModule("/src/island/todayUsage.ts");
  const {
    buildTokenCardModel, TokenRequestGate, tokenFailureAction,
  } = await server.ssrLoadModule("/src/hudToken.ts");
  const [
    { agentQuotasFrom, overviewLedger, codexQuotaFromRate, overviewQuotaSources, loadOverview },
    { providerQuotaFrom, zaiQuotaFrom, nextProviderQuotaResetAt }, { changedLoginSources }, { buildAgentRows, scopeView, summarize },
    { reusableLocalTotals, loadLocalTokenTotals }, { matchingCodexAnalysis, providerRefreshFailed, providerRefreshTargets, localizeCockpitSeries }, { codexSampleInfo },
  ] = await Promise.all([
    "/src/dashboard/overview/useOverviewData.ts", "/src/dashboard/overview/useAccountQuota.ts",
    "/src/dashboard/useLoginChange.ts", "/src/dashboard/overview/derive.ts", "/src/dashboard/compare/useCompareData.ts",
    "/src/dashboard/quota/useQuotaData.ts", "/src/agentQuota.ts",
  ].map(path => server.ssrLoadModule(path)));

  // HUD Token 卡：汇总和小时趋势各自判断，Cache 换新数据后不保留旧桶。
  const tokenBucket = (label, tokens, requests = 0) => ({
    label, tokens, requests, inputTokens: tokens, outputTokens: 0, cacheTokens: 0,
  });
  const tokenCard = (overrides = {}) => buildTokenCardModel({
    todayTokens: 0, todayRequests: 0, dayTokens: 0, dayRequests: 0,
    totalTokens: 0, totalRequests: 0, buckets: [],
    ...overrides,
  });
  const cursorToken = tokenCard({
    todayTokens: 1200, todayRequests: 2, dayTokens: 1200, dayRequests: 3,
  });
  assert.deepEqual(cursorToken.header, {
    visible: true, parts: [{ kind: "day", tokens: 1200 }], fallbackZeroDay: false,
  }, "Cursor summary lost or fabricated a cumulative token total");
  assert.deepEqual(cursorToken.summary, {
    visible: true, todayTokens: 1200, dayTokens: 1200, dayRequests: 3, totalTokens: 0,
  });
  assert.deepEqual(cursorToken.hourly, {
    hasBuckets: false, hasData: false, buckets: [], sums: null, peak: null,
  }, "Cursor summary fabricated an hourly chart, peak, or legend");
  assert.equal(cursorToken.emptyState, "hourlyUnavailable",
    "Cursor summary without hourly buckets was reported as no data");

  const normalToken = tokenCard({
    todayTokens: 250, todayRequests: 4, dayTokens: 400, dayRequests: 3,
    totalTokens: 1000, totalRequests: 10,
    buckets: [tokenBucket("09", 100, 1), tokenBucket("10", 300, 2)],
  });
  assert.deepEqual(normalToken.header.parts, [
    { kind: "day", tokens: 400 }, { kind: "total", tokens: 1000 },
  ]);
  assert.equal(normalToken.summary.todayTokens, 250);
  assert.equal(normalToken.summary.dayRequests, 3);
  assert.equal(normalToken.hourly.hasBuckets, true);
  assert.equal(normalToken.hourly.hasData, true);
  assert.deepEqual(normalToken.hourly.sums, { input: 400, output: 0, cache: 0 });
  assert.equal(normalToken.hourly.peak.label, "10");
  assert.equal(normalToken.emptyState, null);

  const trendOnly = buildTokenCardModel({ buckets: [tokenBucket("11", 50, 1)] });
  assert.equal(trendOnly.summary.visible, false);
  assert.equal(trendOnly.header.visible, false);
  assert.equal(trendOnly.summary.todayTokens, null,
    "missing summary fields were filled as zero");
  assert.equal(trendOnly.hourly.hasBuckets, true);
  assert.equal(trendOnly.hourly.hasData, true,
    "a valid hourly trend was hidden because summary fields were absent");

  const trendOnlyZero = buildTokenCardModel({ buckets: [tokenBucket("09", 0)] });
  assert.equal(trendOnlyZero.summary.visible, false);
  assert.equal(trendOnlyZero.summary.todayTokens, null);
  assert.equal(trendOnlyZero.hourly.hasBuckets, true);
  assert.equal(trendOnlyZero.hourly.hasData, false);
  assert.equal(trendOnlyZero.emptyState, "noRecent");

  const summaryOnly = tokenCard({
    todayTokens: 300, todayRequests: 4, dayTokens: 300, dayRequests: 4,
    totalTokens: 5000, totalRequests: 20,
  });
  assert.deepEqual(summaryOnly.header.parts, [
    { kind: "day", tokens: 300 }, { kind: "total", tokens: 5000 },
  ]);
  assert.equal(summaryOnly.hourly.hasBuckets, false);
  assert.equal(summaryOnly.emptyState, "hourlyUnavailable",
    "missing hourly query was reported as no calls");

  const blankTrend = tokenCard({
    todayTokens: 1200, todayRequests: 2, dayTokens: 1200, dayRequests: 3,
    buckets: [tokenBucket("09", 0), tokenBucket("10", 0)],
  });
  assert.equal(blankTrend.hourly.hasBuckets, true);
  assert.equal(blankTrend.hourly.hasData, false);
  assert.equal(blankTrend.hourly.buckets.length, 2);
  assert.equal(blankTrend.hourly.sums, null);
  assert.equal(blankTrend.hourly.peak, null);
  assert.equal(blankTrend.emptyState, "hourlyUnavailable");
  assert.equal(blankTrend.summary.todayTokens, 1200);

  const noToken = tokenCard({});
  assert.equal(noToken.header.visible, false);
  assert.equal(noToken.summary.visible, false);
  assert.equal(noToken.summary.todayTokens, null);
  assert.equal(noToken.hourly.hasBuckets, false);
  assert.equal(noToken.emptyState, "unknown",
    "all-zero summary without buckets stopped using the unknown placeholder");

  const historical = tokenCard({
    totalTokens: 5000, totalRequests: 20,
  });
  assert.deepEqual(historical.header.parts, [{ kind: "total", tokens: 5000 }]);
  assert.equal(historical.hourly.hasBuckets, false);
  assert.deepEqual(
    [historical.summary.todayTokens, historical.summary.dayRequests],
    [0, 0],
    "known zero-day values were hidden for a historical-only source"
  );
  assert.equal(historical.emptyState, "noRecent");

  const zeroWithTrend = tokenCard({
    buckets: [tokenBucket("12", 10, 1)],
  });
  assert.equal(zeroWithTrend.summary.visible, true);
  assert.equal(zeroWithTrend.header.fallbackZeroDay, true);
  assert.equal(zeroWithTrend.summary.todayTokens, 0);
  assert.equal(zeroWithTrend.hourly.hasBuckets, true);
  assert.equal(zeroWithTrend.hourly.hasData, true);

  const zeroBlank = tokenCard({
    buckets: [tokenBucket("09", 0), tokenBucket("10", 0)],
  });
  assert.equal(zeroBlank.summary.visible, true);
  assert.deepEqual(zeroBlank.header, {
    visible: true, parts: [], fallbackZeroDay: true,
  });
  assert.equal(zeroBlank.summary.todayTokens, 0);
  assert.equal(zeroBlank.summary.dayRequests, 0);
  assert.equal(zeroBlank.hourly.hasBuckets, true);
  assert.equal(zeroBlank.hourly.hasData, false);
  assert.equal(zeroBlank.emptyState, "noRecent");

  const boundaryTrend = tokenCard({
    buckets: [
      tokenBucket("old", 900),
      ...Array.from({ length: 23 }, (_, index) => tokenBucket(String(index), 0)),
      null,
    ],
  });
  assert.equal(boundaryTrend.hourly.hasBuckets, true);
  assert.equal(boundaryTrend.hourly.hasData, false,
    "the out-of-window 900-token bucket leaked into the 24h chart");
  assert.equal(boundaryTrend.hourly.buckets.length, 23);
  assert.equal(
    boundaryTrend.hourly.buckets.some((bucket) => bucket.tokens === 900),
    false
  );
  assert.equal(boundaryTrend.hourly.peak, null);
  assert.equal(boundaryTrend.emptyState, "noRecent");

  const hourLabel = (index) => `${String(index % 24).padStart(2, "0")}:00`;

  // 非整点滚动 24h 的 25 桶轴：首段唯一用量也必须保留，峰值/图例/空态同步。
  const firstOnlyBuckets = Array.from({ length: 25 }, (_, index) =>
    tokenBucket(
      index === 0 ? "00:00" : index === 24 ? "01:00" : hourLabel(index),
      index === 0 ? 10 : 0,
      index === 0 ? 1 : 0
    )
  );
  const firstOnlyAxis = tokenCard({
    todayTokens: 10,
    todayRequests: 1,
    dayTokens: 10,
    dayRequests: 1,
    buckets: firstOnlyBuckets,
  });
  assert.equal(firstOnlyAxis.hourly.buckets.length, 25);
  assert.equal(firstOnlyAxis.hourly.buckets[0].tokens, 10);
  assert.equal(firstOnlyAxis.hourly.hasData, true);
  assert.equal(firstOnlyAxis.hourly.peak.label, "00:00");
  assert.equal(firstOnlyAxis.hourly.peak.tokens, 10);
  assert.deepEqual(firstOnlyAxis.hourly.sums, {
    input: 10,
    output: 0,
    cache: 0,
  });
  assert.equal(firstOnlyAxis.emptyState, null);

  // 首尾同标签不拒绝；首尾都计入总数与峰值。
  const sameEdgeBuckets = Array.from({ length: 25 }, (_, index) =>
    tokenBucket(
      hourLabel(index),
      index === 0 ? 6 : index === 24 ? 4 : 0,
      index === 0 || index === 24 ? 1 : 0
    )
  );
  const sameEdgeAxis = tokenCard({
    dayTokens: 10,
    dayRequests: 2,
    buckets: sameEdgeBuckets,
  });
  assert.equal(sameEdgeAxis.hourly.buckets.length, 25);
  assert.equal(sameEdgeAxis.hourly.buckets[0].label, "00:00");
  assert.equal(sameEdgeAxis.hourly.buckets[24].label, "00:00");
  assert.equal(sameEdgeAxis.hourly.buckets[24].tokens, 4);
  assert.equal(sameEdgeAxis.hourly.peak.tokens, 6);
  assert.equal(sameEdgeAxis.hourly.sums.input, 10);
  assert.equal(sameEdgeAxis.emptyState, null);

  // DST 异标签同样只按 25 个有效 HH:00 与总数吻合判定。
  const dstLabels = [
    ...Array.from({ length: 24 }, (_, index) => hourLabel(index + 1)),
    "00:00",
  ];
  const dstAxis = tokenCard({
    dayTokens: 10,
    dayRequests: 2,
    buckets: dstLabels.map((label, index) =>
      tokenBucket(
        label,
        index === 0 || index === 24 ? 5 : 0,
        index === 0 || index === 24 ? 1 : 0
      )
    ),
  });
  assert.equal(dstAxis.hourly.buckets.length, 25);
  assert.notEqual(dstAxis.hourly.buckets[0].label, dstAxis.hourly.buckets[24].label);
  assert.equal(dstAxis.hourly.peak.tokens, 5);
  assert.equal(dstAxis.hourly.sums.input, 10);

  const regular24 = tokenCard({
    dayTokens: 10,
    dayRequests: 1,
    buckets: Array.from({ length: 24 }, (_, index) =>
      tokenBucket(hourLabel(index), index === 0 ? 10 : 0, index === 0 ? 1 : 0)
    ),
  });
  assert.equal(regular24.hourly.buckets.length, 24);
  assert.equal(regular24.hourly.hasData, true);

  const mismatchTokens = tokenCard({
    dayTokens: 11,
    dayRequests: 1,
    buckets: firstOnlyBuckets,
  });
  assert.equal(mismatchTokens.hourly.buckets.length, 24);
  assert.equal(mismatchTokens.hourly.hasData, false);
  assert.equal(
    mismatchTokens.hourly.buckets.some((bucket) => bucket.tokens === 10),
    false,
    "Token 总数不符时不得保留首段 10 token"
  );
  const mismatchRequests = tokenCard({
    dayTokens: 10,
    dayRequests: 2,
    buckets: firstOnlyBuckets,
  });
  assert.equal(mismatchRequests.hourly.buckets.length, 24);
  assert.equal(mismatchRequests.hourly.hasData, false);

  for (const overrides of [
    { dayTokens: null, dayRequests: 1 },
    { dayTokens: 10, dayRequests: null },
  ]) {
    const missingSummary = tokenCard({
      ...overrides,
      buckets: firstOnlyBuckets,
    });
    assert.equal(missingSummary.hourly.buckets.length, 24);
    assert.equal(missingSummary.hourly.hasData, false);
  }

  const invalidBucketAxis = [...firstOnlyBuckets];
  invalidBucketAxis[1] = null;
  const invalidEntry = tokenCard({
    dayTokens: 10,
    dayRequests: 1,
    buckets: invalidBucketAxis,
  });
  assert.equal(invalidEntry.hourly.buckets.length, 23);
  assert.equal(invalidEntry.hourly.hasData, false);

  const invalidLabelAxis = [...firstOnlyBuckets];
  invalidLabelAxis[2] = { ...invalidLabelAxis[2], label: "bad" };
  const invalidLabel = tokenCard({
    dayTokens: 10,
    dayRequests: 1,
    buckets: invalidLabelAxis,
  });
  assert.equal(invalidLabel.hourly.buckets.length, 24);
  assert.equal(invalidLabel.hourly.hasData, false);

  const over25Axis = tokenCard({
    dayTokens: 10,
    dayRequests: 1,
    buckets: [
      tokenBucket("00:00", 10, 1),
      ...Array.from({ length: 25 }, (_, index) =>
        tokenBucket(hourLabel(index + 1), 0, 0)
      ),
    ],
  });
  assert.equal(over25Axis.hourly.buckets.length, 24);
  assert.equal(over25Axis.hourly.hasData, false);

  // paintChart 只消费模型已收口的桶，绘制层不得再次截掉 25 桶轴。
  const hudMainSource = readFileSync(
    new URL("../src/hud-main.ts", import.meta.url),
    "utf8"
  ).replace(/\r\n/g, "\n");
  const paintStart = hudMainSource.indexOf("function paintChart(");
  const paintEnd = hudMainSource.indexOf("\n}\n", paintStart);
  assert.ok(paintStart >= 0 && paintEnd > paintStart);
  assert.equal(
    hudMainSource.slice(paintStart, paintEnd).includes(".slice(-CHART_BARS)"),
    false,
    "paintChart 不得二次裁掉 25 桶轴"
  );

  const blankLabelToken = tokenCard({
    todayTokens: 70,
    buckets: [tokenBucket("   ", 70, 1)],
  });
  assert.equal(blankLabelToken.hourly.hasBuckets, false);
  assert.equal(blankLabelToken.hourly.peak, null,
    "a whitespace-only hour label was kept as a peak");
  assert.equal(blankLabelToken.emptyState, "hourlyUnavailable");

  const invalidSummaryCounts = buildTokenCardModel({
    todayTokens: 0.3, todayRequests: -1, dayTokens: -1, dayRequests: 1.5,
    totalTokens: Number.MAX_SAFE_INTEGER + 1, totalRequests: 2, buckets: [],
  });
  assert.equal(invalidSummaryCounts.summary.todayTokens, null);
  assert.equal(invalidSummaryCounts.summary.dayTokens, null);
  assert.equal(invalidSummaryCounts.summary.dayRequests, null);
  assert.equal(invalidSummaryCounts.summary.totalTokens, null,
    "fractional, negative, or unsafe counts were displayed as integers");
  assert.deepEqual(invalidSummaryCounts.header, {
    visible: true, parts: [], fallbackZeroDay: false,
  });

  const invalidBucketCounts = tokenCard({
    todayTokens: 70,
    buckets: [{
      label: "09", tokens: 0.3, requests: 1.5,
      inputTokens: 0, outputTokens: 0, cacheTokens: 0,
    }],
  });
  assert.equal(invalidBucketCounts.hourly.hasBuckets, false);
  assert.equal(invalidBucketCounts.hourly.peak, null);
  assert.equal(invalidBucketCounts.emptyState, "hourlyUnavailable");

  const requestOnly = tokenCard({ todayRequests: 2, dayRequests: 3, totalRequests: 3 });
  assert.equal(requestOnly.summary.visible, true);
  assert.deepEqual(requestOnly.header, {
    visible: true, parts: [], fallbackZeroDay: true,
  });
  assert.equal(requestOnly.summary.dayRequests, 3);
  assert.equal(requestOnly.hourly.hasBuckets, false);
  assert.equal(requestOnly.emptyState, "hourlyUnavailable");

  const partialSummary = buildTokenCardModel({
    todayTokens: 100, dayRequests: 2, buckets: [],
  });
  assert.equal(partialSummary.summary.todayTokens, 100);
  assert.equal(partialSummary.summary.dayTokens, null);
  assert.equal(partialSummary.summary.totalTokens, null);
  assert.deepEqual(partialSummary.header.parts, []);
  assert.equal(partialSummary.hourly.hasBuckets, false);
  assert.equal(partialSummary.emptyState, "hourlyUnavailable");

  const chartThenSummary = tokenCard({
    todayTokens: 100, dayTokens: 100, dayRequests: 2,
    totalTokens: 1000, buckets: [tokenBucket("09", 100, 2)],
  });
  const summaryAfterCache = tokenCard({
    todayTokens: 100, dayTokens: 100, dayRequests: 2, totalTokens: 1000,
  });
  const chartRestored = tokenCard({
    todayTokens: 100, dayTokens: 100, dayRequests: 2,
    totalTokens: 1000, buckets: [tokenBucket("09", 100, 2)],
  });
  assert.equal(chartThenSummary.hourly.hasBuckets, true);
  assert.equal(chartThenSummary.hourly.hasData, true);
  assert.equal(summaryAfterCache.hourly.hasBuckets, false);
  assert.equal(summaryAfterCache.hourly.hasData, false);
  assert.deepEqual(summaryAfterCache.hourly.buckets, []);
  assert.equal(summaryAfterCache.hourly.peak, null);
  assert.equal(summaryAfterCache.hourly.sums, null);
  assert.equal(summaryAfterCache.emptyState, "hourlyUnavailable");
  assert.equal(summaryAfterCache.summary.todayTokens, 100);
  assert.equal(chartRestored.hourly.hasData, true);
  assert.equal(chartRestored.hourly.peak.label, "09");
  assert.deepEqual(chartRestored.hourly.sums, { input: 100, output: 0, cache: 0 });

  // HUD Token 请求：同源乱序不覆盖新值，异源互不干扰，跨本地日失效。
  const tokenDay = "2026-01-02";
  const tokenOrderGate = new TokenRequestGate();
  const tokenOrderA = tokenOrderGate.begin("cursor", tokenDay);
  const tokenOrderB = tokenOrderGate.begin("cursor", tokenDay);
  const tokenOrderCache = new Map();
  if (tokenOrderGate.settle(tokenOrderB, tokenDay) === "accept") {
    tokenOrderCache.set("cursor", 3400);
  }
  if (tokenOrderGate.settle(tokenOrderA, tokenDay) === "accept") {
    tokenOrderCache.set("cursor", 1200);
  }
  assert.equal(tokenOrderCache.get("cursor"), 3400,
    "a delayed same-source response overwrote the newer cached value");
  assert.equal(tokenOrderGate.settle(tokenOrderA, tokenDay), "stale");

  const tokenSourceGate = new TokenRequestGate();
  const tokenCursorRequest = tokenSourceGate.begin("cursor", tokenDay);
  const tokenCodexRequest = tokenSourceGate.begin("codex", tokenDay);
  assert.equal(tokenSourceGate.settle(tokenCodexRequest, tokenDay), "accept");
  assert.equal(tokenSourceGate.settle(tokenCursorRequest, tokenDay), "accept",
    "a different source's request was treated as stale");

  const tokenUpdateGate = new TokenRequestGate();
  const tokenUpdateCache = new Map();
  const writeTokenUpdate = (source, value) => {
    const request = tokenUpdateGate.begin(source, tokenDay);
    if (tokenUpdateGate.settle(request, tokenDay) === "accept") {
      tokenUpdateCache.set(source, value);
    }
  };
  writeTokenUpdate("codex", 1200);
  writeTokenUpdate("codex", 3400);
  writeTokenUpdate("codex", 0);
  assert.equal(tokenUpdateCache.get("codex"), 0,
    "a legal zero update was rejected by the request gate");
  writeTokenUpdate("codex", 100);
  assert.equal(tokenUpdateCache.get("codex"), 100,
    "a legal lower update was rejected by the request gate");

  const tokenDayGate = new TokenRequestGate();
  const tokenBeforeMidnight = tokenDayGate.begin("cursor", "2026-01-01");
  assert.equal(tokenDayGate.settle(tokenBeforeMidnight, "2026-01-02"), "expired",
    "a response from yesterday was accepted as today");
  const tokenAfterMidnight = tokenDayGate.begin("cursor", "2026-01-02");
  assert.equal(tokenDayGate.settle(tokenAfterMidnight, "2026-01-02"), "accept",
    "today's request was blocked by yesterday's request");

  const tokenFailureGate = new TokenRequestGate();
  const tokenOlderRequest = tokenFailureGate.begin("claude", tokenDay);
  const tokenNewerRequest = tokenFailureGate.begin("claude", tokenDay);
  assert.equal(tokenFailureGate.settle(tokenNewerRequest, tokenDay), "accept");
  assert.equal(tokenFailureGate.settle(tokenOlderRequest, tokenDay), "stale",
    "a failed newer request let an older response rewrite the cache");
  const tokenRetryRequest = tokenFailureGate.begin("claude", tokenDay);
  assert.equal(tokenFailureGate.settle(tokenRetryRequest, tokenDay), "accept",
    "a failed request locked later reads");
  assert.equal(tokenFailureAction("accept", true), "keep");
  assert.equal(tokenFailureAction("accept", false), "clear");
  assert.equal(tokenFailureAction("expired", true), "clear");
  assert.equal(tokenFailureAction("stale", true), "ignore");

  const tokenHangGate = new TokenRequestGate();
  const tokenHangingRequest = tokenHangGate.begin("kimi", tokenDay);
  const tokenAfterHang = tokenHangGate.begin("kimi", tokenDay);
  assert.equal(tokenHangGate.settle(tokenAfterHang, tokenDay), "accept",
    "a hanging request locked later reads");
  assert.equal(tokenHangGate.settle(tokenHangingRequest, tokenDay), "stale");

  // A cached dashboard may contain Cursor tokens in three different places.
  const day = (total) => new Map([["12-14", { ...overview.emptyDay(), total }]]);
  const original = {
    perAgent: [{ id: "codex", days: day(5) }, { id: "cursor", days: day(91) }],
    remotePerAgent: [{ id: "codex", days: day(10) }], merged: day(96),
    remoteDegraded: true, cursorByModelByDay: new Map([["12-14", "previous"]]),
    quotas: new Map([["codex", { remainingPct: 99 }], ["cursor", { remainingPct: 66 }]]),
    failures: [],
  };
  const ledger = overviewLedger(original);
  assert.equal(ledger.merged.get("12-14").total, 5);
  assert.deepEqual(ledger.remotePerAgent, []);
  assert.equal(ledger.remoteDegraded, false);
  assert.equal(original.remotePerAgent.length, 1);
  assert.equal(original.remoteDegraded, true);
  assert.equal(ledger.cursorByModelByDay.size, 0);
  assert.equal(ledger.quotas.size, 0);
  assert.equal(original.quotas.size, 2);
  assert.equal(original.merged.get("12-14").total, 96);
  assert.deepEqual(ledger.perAgent.map(row => row.id), ["codex"]);
  const local = new Map([["cursor", day(91)], ["codex", day(5)]]);
  assert.deepEqual([...reusableLocalTotals(local).keys()], ["codex"]);
  assert.equal(local.size, 2);
  // Cold-start cache projection: old all-device merged entries must never be
  // restored as local/known-device cache, while local and explicit device
  // entries stay available.
  const {
    withoutAllScopedCacheEntries,
    waitForSyncConfig,
    normalizeDeviceFilterForConfig,
    SYNC_CONFIG_TIMEOUT_MS,
  } = await server.ssrLoadModule("/src/DataCache.tsx");
  const persistedCaches = {
    "all|today": { ts: 1 },
    "all|custom:2026-01-01~2026-01-02": { ts: 2 },
    "local|today": { ts: 3 },
    "dev-2|today": { ts: 4 },
  };
  const localCaches = withoutAllScopedCacheEntries(persistedCaches);
  assert.deepEqual(Object.keys(localCaches).sort(), ["dev-2|today", "local|today"]);
  assert.equal(Object.keys(persistedCaches).length, 4);
  assert.equal(withoutAllScopedCacheEntries(localCaches), localCaches);
  assert.equal(SYNC_CONFIG_TIMEOUT_MS, 5_000);
  const validSync = {
    enabled: true, device_token: "token", device_id: "self-device",
  };
  assert.equal(normalizeDeviceFilterForConfig(null, "dev2"), "local");
  assert.equal(
    normalizeDeviceFilterForConfig({ ...validSync, enabled: false }, "dev2"),
    "local"
  );
  assert.equal(
    normalizeDeviceFilterForConfig({ ...validSync, device_id: "" }, "dev2"),
    "dev2",
    "an explicit remote device must work even when the local device ID is missing"
  );
  assert.equal(
    normalizeDeviceFilterForConfig({ ...validSync, device_id: "   " }, "all"),
    "all"
  );
  assert.equal(normalizeDeviceFilterForConfig(validSync, "dev2"), "dev2");
  assert.equal(normalizeDeviceFilterForConfig(validSync, "local"), "local");
  // Pending sync config must fall back to local after the timeout and ignore
  // late resolution; unmount cancellation must stop the callback.
  let timeoutCalls = 0;
  let timeoutResult = "unset";
  let resolveLateConfig;
  const lateConfigPromise = new Promise((resolve) => {
    resolveLateConfig = resolve;
  });
  waitForSyncConfig(
    () => lateConfigPromise,
    (config) => {
      timeoutCalls += 1;
      timeoutResult = config;
    },
    10
  );
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(timeoutCalls, 1);
  assert.equal(timeoutResult, null);
  resolveLateConfig(validSync);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(timeoutCalls, 1, "late sync config must be ignored after timeout");
  assert.equal(timeoutResult, null);
  let cancelledCalls = 0;
  const cancelPending = waitForSyncConfig(
    () => new Promise(() => {}),
    () => {
      cancelledCalls += 1;
    },
    10
  );
  cancelPending();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(cancelledCalls, 0, "unmounted sync config wait must not call back");
  let failureResult = "unset";
  const cancelFailed = waitForSyncConfig(
    () => Promise.reject(new Error("sync config unavailable")),
    (config) => {
      failureResult = config;
    },
    1000
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(failureResult, null);
  cancelFailed();

  // Sync config cache concurrency with controlled IPC and timeout timers.
  {
    const {
      clearSyncConfigCache,
      peekSyncConfigCached,
      readSyncConfigCached,
      subscribeSyncConfigCache,
      getSyncConfigClearGeneration,
      isSyncConfigReadInFlight,
    } = await server.ssrLoadModule("/src/dashboard/syncConfig.ts");
    const previousWindow = globalThis.window;
    const requests = [];
    const timers = new Map();
    let nextTimerId = 1;
    globalThis.window = {
      __TAURI_INTERNALS__: {
        invoke: (command) => {
          assert.equal(command, "get_sync_config");
          return new Promise((resolve, reject) => {
            requests.push({ resolve, reject });
          });
        },
      },
      setTimeout: (fn, delay) => {
        const id = nextTimerId++;
        timers.set(id, { fn, delay });
        return id;
      },
      clearTimeout: (id) => {
        timers.delete(id);
      },
    };
    const flush = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };
    const lastRequest = () => requests[requests.length - 1];
    const fireLastTimer = () => {
      const entry = [...timers.entries()].at(-1);
      assert.ok(entry, "real read should schedule a timeout");
      const [id, timer] = entry;
      assert.equal(timer.delay, 5000);
      timer.fn();
      assert.equal(timers.has(id), false);
    };
    const cfgA = { ...validSync, device_id: "dev-A" };
    const cfgB = { ...validSync, device_id: "dev-B" };
    const cfgC = { ...validSync, device_id: "dev-C" };
    try {
      clearSyncConfigCache();

      // 并发强刷：旧响应不覆盖最新缓存，但两个调用方都拿到自己的正常结果。
      const pFirst = readSyncConfigCached({ refresh: true });
      const reqFirst = lastRequest();
      const pSecond = readSyncConfigCached({ refresh: true });
      const reqSecond = lastRequest();
      reqSecond.resolve(cfgB);
      await flush();
      assert.deepEqual(await pSecond, cfgB);
      assert.deepEqual(peekSyncConfigCached(), cfgB);
      reqFirst.resolve(cfgA);
      await flush();
      assert.deepEqual(await pFirst, cfgA);
      assert.deepEqual(peekSyncConfigCached(), cfgB);

      // 压力顺序反转：旧读取先成功也不能写入（最新启动才有写资格）。
      clearSyncConfigCache();
      const pOld = readSyncConfigCached({ refresh: true });
      const reqOld = lastRequest();
      const pLatest = readSyncConfigCached({ refresh: true });
      const reqLatest = lastRequest();
      reqOld.resolve(cfgA);
      await flush();
      assert.deepEqual(await pOld, cfgA);
      assert.equal(peekSyncConfigCached(), null);
      reqLatest.resolve(cfgB);
      await flush();
      assert.deepEqual(await pLatest, cfgB);
      assert.deepEqual(peekSyncConfigCached(), cfgB);

      // 缓存命中正常返回，且不影响在途刷新的写入资格。
      clearSyncConfigCache();
      const pSeed = readSyncConfigCached({ refresh: true });
      lastRequest().resolve(cfgA);
      await pSeed;
      assert.deepEqual(peekSyncConfigCached(), cfgA);
      const pRefresh = readSyncConfigCached({ refresh: true });
      const reqRefresh = lastRequest();
      const requestCount = requests.length;
      assert.deepEqual(await readSyncConfigCached(), cfgA);
      assert.equal(requests.length, requestCount, "cache hit must not issue IPC");
      reqRefresh.resolve(cfgB);
      await flush();
      assert.deepEqual(await pRefresh, cfgB);
      assert.deepEqual(peekSyncConfigCached(), cfgB);

      // clear 立即失效清空前在途读取：调用方得到 null，迟到结果不复活缓存。
      clearSyncConfigCache();
      const pBeforeClear = readSyncConfigCached({ refresh: true });
      const reqBeforeClear = lastRequest();
      assert.equal(timers.size, 1);
      clearSyncConfigCache();
      assert.equal(peekSyncConfigCached(), null);
      assert.equal(timers.size, 0, "clear should cancel pending timeout");
      assert.equal(await pBeforeClear, null);
      reqBeforeClear.resolve(cfgA);
      await flush();
      assert.equal(peekSyncConfigCached(), null);
      const pAfterClear = readSyncConfigCached({ refresh: true });
      const reqAfterClear = lastRequest();
      reqAfterClear.resolve(cfgB);
      await flush();
      assert.deepEqual(await pAfterClear, cfgB);
      assert.deepEqual(peekSyncConfigCached(), cfgB);

      // 5 秒超时后旧响应迟到：不覆盖后来写入的新配置，也不写入清空后的缓存。
      clearSyncConfigCache();
      const pSeedTimeout = readSyncConfigCached({ refresh: true });
      lastRequest().resolve(cfgA);
      await pSeedTimeout;
      const pSlow = readSyncConfigCached({ refresh: true });
      const reqSlow = lastRequest();
      fireLastTimer();
      assert.equal(await pSlow, null);
      assert.deepEqual(peekSyncConfigCached(), cfgA, "timeout keeps valid cache");
      const pNew = readSyncConfigCached({ refresh: true });
      const reqNew = lastRequest();
      reqNew.resolve(cfgB);
      await pNew;
      assert.deepEqual(peekSyncConfigCached(), cfgB);
      reqSlow.resolve(cfgC);
      await flush();
      assert.deepEqual(peekSyncConfigCached(), cfgB, "late response cannot overwrite newer cache");

      clearSyncConfigCache();
      const pLateOnly = readSyncConfigCached({ refresh: true });
      const reqLateOnly = lastRequest();
      fireLastTimer();
      assert.equal(await pLateOnly, null);
      reqLateOnly.resolve(cfgC);
      await flush();
      assert.equal(peekSyncConfigCached(), null);

      // 失败不清有效缓存；后续刷新/缓存未命中读取继续重试。
      clearSyncConfigCache();
      const pSeedFailure = readSyncConfigCached({ refresh: true });
      lastRequest().resolve(cfgA);
      await pSeedFailure;
      const pFailure = readSyncConfigCached({ refresh: true });
      lastRequest().reject(new Error("sync config unavailable"));
      await flush();
      assert.equal(await pFailure, null);
      assert.deepEqual(peekSyncConfigCached(), cfgA);
      const retryCount = requests.length;
      const pRetry = readSyncConfigCached({ refresh: true });
      assert.equal(requests.length, retryCount + 1);
      lastRequest().resolve(cfgB);
      await flush();
      assert.deepEqual(await pRetry, cfgB);
      assert.deepEqual(peekSyncConfigCached(), cfgB);

      clearSyncConfigCache();
      const pMissFailure = readSyncConfigCached();
      lastRequest().reject(new Error("sync config unavailable"));
      await flush();
      assert.equal(await pMissFailure, null);
      assert.equal(peekSyncConfigCached(), null);
      const missRetryCount = requests.length;
      const pMissRetry = readSyncConfigCached();
      assert.equal(requests.length, missRetryCount + 1);
      lastRequest().resolve(cfgC);
      await flush();
      assert.deepEqual(await pMissRetry, cfgC);
      assert.deepEqual(peekSyncConfigCached(), cfgC);

      // 订阅事件：clear 立即通知 pending 且递增清空代数；成功/无缓存失败
      // 分别通知 ready/failed；已有有效缓存时的刷新失败不降级通知。
      const events = [];
      const unsubscribe = subscribeSyncConfigCache((event) => {
        events.push({ status: event.status, device: event.config?.device_id ?? null });
      });
      const generationBefore = getSyncConfigClearGeneration();
      events.length = 0;
      clearSyncConfigCache();
      assert.equal(getSyncConfigClearGeneration(), generationBefore + 1);
      assert.deepEqual(events, [{ status: "pending", device: null }]);
      const pEventReady = readSyncConfigCached({ refresh: true });
      lastRequest().resolve(cfgA);
      await flush();
      assert.deepEqual(await pEventReady, cfgA);
      assert.deepEqual(events.at(-1), { status: "ready", device: "dev-A" });

      clearSyncConfigCache();
      events.length = 0;
      const pEventFailed = readSyncConfigCached({ refresh: true });
      lastRequest().reject(new Error("offline"));
      await flush();
      assert.equal(await pEventFailed, null);
      assert.deepEqual(events, [{ status: "failed", device: null }]);

      const pEventSeed = readSyncConfigCached({ refresh: true });
      lastRequest().resolve(cfgA);
      await pEventSeed;
      events.length = 0;
      const pEventFailureKeepsCache = readSyncConfigCached({ refresh: true });
      lastRequest().reject(new Error("offline"));
      await flush();
      assert.equal(await pEventFailureKeepsCache, null);
      assert.deepEqual(events, []);
      assert.deepEqual(peekSyncConfigCached(), cfgA);
      unsubscribe();
      clearSyncConfigCache();
      assert.deepEqual(events, []);

      // clear 先结清清空前在途，再通知订阅方；pending 回调里立即发起的新读取
      // 不能被这次 clear 末尾的 invalidators 误取消。
      clearSyncConfigCache();
      const pPreClear = readSyncConfigCached({ refresh: true });
      const reqPreClear = lastRequest();
      let pendingNotified = 0;
      let pReplacement = null;
      let reqReplacement = null;
      const unsubscribeReplacement = subscribeSyncConfigCache((event) => {
        if (event.status !== "pending") return;
        pendingNotified++;
        assert.equal(
          isSyncConfigReadInFlight(),
          false,
          "pre-clear reads must be settled before pending listeners run"
        );
        pReplacement = readSyncConfigCached({ refresh: true });
        assert.equal(isSyncConfigReadInFlight(), true);
        reqReplacement = lastRequest();
      });
      clearSyncConfigCache();
      assert.equal(pendingNotified, 1);
      assert.equal(await pPreClear, null);
      assert.ok(pReplacement && reqReplacement);
      reqPreClear.resolve(cfgA);
      await flush();
      assert.equal(peekSyncConfigCached(), null);
      reqReplacement.resolve(cfgB);
      await flush();
      assert.deepEqual(await pReplacement, cfgB);
      assert.deepEqual(peekSyncConfigCached(), cfgB);
      unsubscribeReplacement();
    } finally {
      clearSyncConfigCache();
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    }
  }
  {
    const { isCurrentConfigRead } = await server.ssrLoadModule(
      "/src/dashboard/SyncPage.tsx"
    );
    assert.equal(isCurrentConfigRead(2, 2, 3, 3), true);
    assert.equal(isCurrentConfigRead(1, 2, 3, 3), false, "older refresh must be ignored");
    assert.equal(
      isCurrentConfigRead(2, 2, 2, 3),
      false,
      "a successful config write must retire the earlier refresh read"
    );
    assert.equal(isCurrentConfigRead(1, 2, 2, 3), false);
  }
  {
    const {
      LOGS_DEVICE_LIST_FRESH_MS,
      LOGS_DEVICE_LIST_TIMEOUT_MS,
      clearLogsDeviceListCache,
      logsDeviceListIdentity,
      cachedLogsDeviceList,
      storeLogsDeviceList,
      resolveLogsDeviceScope,
    } = await server.ssrLoadModule("/src/dashboard/logs/deviceList.ts");
    assert.equal(LOGS_DEVICE_LIST_FRESH_MS, 60_000);
    assert.equal(LOGS_DEVICE_LIST_TIMEOUT_MS, 5_000);
    const cfg = {
      ...validSync,
      server_url: "https://sync.example",
      device_token: "token-account-a",
      device_id: "self-device",
    };
    const identity = logsDeviceListIdentity(cfg);
    assert.ok(identity);
    assert.equal(identity.includes("token-account-a"), false, "token must not be stored raw");
    assert.notEqual(
      logsDeviceListIdentity({ ...cfg, device_token: "token-account-b" }),
      identity
    );
    assert.notEqual(
      logsDeviceListIdentity({ ...cfg, server_url: "https://other.example" }),
      identity
    );
    assert.notEqual(
      logsDeviceListIdentity({ ...cfg, device_id: "other-self" }),
      identity
    );
    assert.equal(logsDeviceListIdentity({ ...cfg, enabled: false }), null);
    assert.equal(logsDeviceListIdentity({ ...cfg, device_token: "" }), null);
    assert.ok(
      logsDeviceListIdentity({ ...cfg, device_id: "" }),
      "missing local device id still supports explicit remote devices"
    );

    clearLogsDeviceListCache();
    const listA = [
      { device_id: "previous", device_name: "PreviousLaptop", created_at: 1, record_count: 3 },
    ];
    storeLogsDeviceList(identity, listA, 1000);
    assert.equal(cachedLogsDeviceList(identity, 1000), listA);
    assert.equal(
      cachedLogsDeviceList(
        logsDeviceListIdentity({ ...cfg, device_token: "token-account-b" }),
        1000
      ),
      null,
      "another account identity must not reuse the cached device list"
    );
    assert.equal(cachedLogsDeviceList(identity, 1000 + 59_999), listA);
    assert.equal(cachedLogsDeviceList(identity, 1000 + 60_000), null);

    const devices = [
      { device_id: "self-device", device_name: "Self", created_at: 1, record_count: 5 },
      { device_id: "previous", device_name: "PreviousLaptop", created_at: 1, record_count: 2 },
      { device_id: "empty-device", device_name: "Empty", created_at: 1, record_count: 0 },
    ];
    const scope = (config, preference, status, list = devices) =>
      resolveLogsDeviceScope(config, preference, status, list);
    assert.deepEqual(
      [scope({ ...cfg, enabled: false }, "previous", "ready").effectiveDevice,
        scope({ ...cfg, enabled: false }, "previous", "ready").waitingForDeviceList],
      ["local", false]
    );
    for (const preference of ["all", "local"]) {
      const plan = scope(cfg, preference, "loading");
      assert.equal(plan.effectiveDevice, preference);
      assert.equal(plan.waitingForDeviceList, false, "all/local must not wait for device list");
    }
    const waiting = scope(cfg, "previous", "loading");
    assert.deepEqual(
      [waiting.effectiveDevice, waiting.selectedDevice, waiting.waitingForDeviceList],
      ["local", null, true]
    );
    const failed = scope(cfg, "previous", "failed");
    assert.deepEqual(
      [failed.effectiveDevice, failed.selectedDevice, failed.scope, failed.waitingForDeviceList, failed.fallbackToAll],
      ["local", null, "local", false, false]
    );
    const validPlan = scope(cfg, "previous", "ready");
    assert.deepEqual(
      [validPlan.effectiveDevice, validPlan.selectedDevice, validPlan.scope, validPlan.waitingForDeviceList, validPlan.validatedDevice, validPlan.fallbackToAll],
      ["previous", "previous", "all", false, true, false]
    );
    const missingPlan = scope(cfg, "deleted-device", "ready");
    assert.deepEqual(
      [missingPlan.effectiveDevice, missingPlan.selectedDevice, missingPlan.fallbackToAll],
      ["all", null, true]
    );
    for (const invalid of ["self-device", "empty-device"]) {
      const plan = scope(cfg, invalid, "ready");
      assert.deepEqual(
        [plan.effectiveDevice, plan.selectedDevice, plan.fallbackToAll],
        ["all", null, true],
        `${invalid} is not selectable and must fall back`
      );
    }
    const missingLocalIdPlan = scope(
      { ...cfg, device_id: "" },
      "previous",
      "ready",
      [{ device_id: "previous", device_name: "PreviousLaptop", created_at: 1, record_count: 2 }]
    );
    assert.deepEqual(
      [missingLocalIdPlan.effectiveDevice, missingLocalIdPlan.selectedDevice, missingLocalIdPlan.validatedDevice],
      ["previous", "previous", true]
    );
  }

  // Cursor events are daily. They must work without a plan or any other agent,
  // and must never be restored from an old account's persisted report.
  const {
    assembleReport,
    rangeModelRows,
    reportModelRows,
    resolveReportRange,
    reportRangeForPreset,
    reportRangeBounds,
    reportCacheScope,
    reportRangeText,
    computeStreaks,
    REPORT_CACHE_KEY,
    reportCacheWritable,
    remoteDeviceOptionAvailable,
    getOrStartDeviceListRequest,
  } = await server.ssrLoadModule("/src/ReportPanel.tsx");
  assert.equal(REPORT_CACHE_KEY, "zbar-report-cache-v8");
  assert.equal(reportCacheWritable("all"), true);
  assert.equal(reportCacheWritable("local"), true);
  assert.equal(reportCacheWritable("dev-2"), false);
  const remoteList = [
    { device_id: "self", device_name: "Self", record_count: 5 },
    { device_id: "dev-2", device_name: "Other", record_count: 3 },
    { device_id: "empty-device", device_name: "Empty", record_count: 0 },
  ];
  assert.equal(remoteDeviceOptionAvailable(remoteList, "self", "dev-2"), true);
  assert.equal(remoteDeviceOptionAvailable(remoteList, "self", "self"), false);
  assert.equal(remoteDeviceOptionAvailable(remoteList, "self", "empty-device"), false);
  assert.equal(remoteDeviceOptionAvailable(remoteList, "self", "missing"), false);
  assert.equal(remoteDeviceOptionAvailable([], "self", "dev-2"), false);
  assert.equal(remoteDeviceOptionAvailable(null, "self", "dev-2"), false);
  {
    const deviceListRequests = new Map();
    let starts = 0;
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const start = () => { starts++; return pending; };
    const first = getOrStartDeviceListRequest(deviceListRequests, "sync-a", start);
    const second = getOrStartDeviceListRequest(deviceListRequests, "sync-a", start);
    assert.equal(first, second);
    assert.equal(starts, 1);
    const other = getOrStartDeviceListRequest(
      deviceListRequests,
      "sync-b",
      () => { starts++; return Promise.resolve([]); }
    );
    assert.notEqual(first, other);
    assert.equal(starts, 2);
    deviceListRequests.delete("sync-a");
    const retried = getOrStartDeviceListRequest(
      deviceListRequests,
      "sync-a",
      () => { starts++; return Promise.resolve([]); }
    );
    assert.notEqual(first, retried);
    assert.equal(starts, 3);
    release([]);
  }
  const cursorModel = {
    model: "test-model", requests: 1, total_tokens: 42, input_tokens: 30, output_tokens: 10,
    cache_read_tokens: 2, cost_usd: 1.25,
  };
  const cursorUsage = {
    events_incomplete: false,
    events: { requests: 2, total_tokens: 84, total_cost_usd: 2.5 },
    daily: ["12-31", "01-01"].map(date => ({ date, requests: 1, total_tokens: 42, cost_usd: 1.25 })),
    by_model: [{ ...cursorModel, requests: 2, total_tokens: 84, cost_usd: 2.5 }],
    by_model_daily: ["2025-12-31", "2026-01-01"].map(date => ({ ...cursorModel, date })),
  };
  const cursorReport = (cursor) => assembleReport({
    fromMs: new Date(2025, 11, 31).getTime(), toMs: new Date(2026, 0, 1, 23).getTime(),
    bucket: "day", pricing: { usd: {} }, t: k => zh[k],
    local: { cursor, fxRate: 7 }, remote: null,
  });
  const report = cursorReport(cursorUsage);
  assert.deepEqual(report.cache, { sources: {} });
  const partial = { ...cursorUsage, events_incomplete: true };
  assert.deepEqual(report.data.warnings, []);
  assert.ok(zh["cursor.eventsIncomplete"] && en["cursor.eventsIncomplete"]);
  assert.deepEqual(cursorReport(partial).data.warnings, [zh["cursor.eventsIncomplete"]]);
  assert.equal(cursorReport(partial).data.agents[0].total_tokens, 84);
  assert.deepEqual(cursorReport(partial).cache, { sources: {} });
  assert.deepEqual(cursorReport({ ...partial, daily: [] }).data.warnings, [zh["cursor.eventsIncomplete"]]);
  assert.equal(report.data.agents.length, 1);
  const cursorRow = report.data.agents[0];
  assert.deepEqual([cursorRow.id, cursorRow.total_tokens, cursorRow.requests, cursorRow.cost_cny],
    ["cursor", 84, 2, 17.5]);
  assert.deepEqual(cursorRow.trend.map(p => [p.label, p.by_model[0].total_tokens]),
    [["12-31", 42], ["01-01", 42]]);
  for (const [currency, cost] of [["usd", 2.5], ["cny", 17.5]]) {
    const share = {
      fromMs: report.data.from_ms, toMs: report.data.to_ms, bucket: report.data.bucket,
      fxRate: report.data.fxRate, agents: report.data.agents, currency, daily: [],
    };
    const top = rangeModelRows(share, { usd: {} }, currency, 5);
    const lastDay = rangeModelRows({ ...share, fromMs: new Date(2026, 0, 1).getTime() }, { usd: {} }, currency, 5);
    assert.deepEqual([lastDay[0].tokens, lastDay[0].cost], [42, cost / 2]);
    assert.equal(top.length, 1);
    assert.deepEqual([top[0].agentId, top[0].tokens, top[0].cost], ["cursor", 84, cost]);
  }
  assert.equal(cursorReport(null).data.agents.length, 0);
  assert.equal(cursorReport({ ...cursorUsage, daily: [] }).data.agents.length, 0);
  assert.equal(cursorReport({ ...cursorUsage, daily: [{ ...cursorUsage.daily[0], date: "11-01" }] }).data.agents.length, 0);
  {
    // Remote merged usage is display-only: cache payload must stay local-stage.
    const fromMs = new Date(2026, 0, 1).getTime();
    const toMs = new Date(2026, 0, 2).getTime();
    const overall = {
      requests: 1, input_tokens: 11, output_tokens: 0,
      cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0,
      total_tokens: 11,
    };
    const localZai = {
      stats: { from_ms: fromMs, to_ms: toMs, overall, by_model: [], earliest_ms: null, latest_ms: null },
      trend: [{ label: "01-01", total_tokens: 11, requests: 1, cost_usd: 0, cost_cny: 0, by_model: [] }],
    };
    const remoteZai = {
      from_ms: fromMs, to_ms: toMs,
      overall: { requests: 1, total_tokens: 42 },
      by_model: [],
      trend: [{
        label: "01-01", total_tokens: 42, requests: 1,
        by_model: [{
          provider_id: "zcode", model_id: "glm", requests: 1,
          input_tokens: 42, output_tokens: 0, cache_read_tokens: 0,
          cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 42,
          source: "zcode",
        }],
      }],
    };
    const assembled = assembleReport({
      fromMs, toMs, bucket: "day",
      agentVisibility: { zai: true },
      pricing: { usd: {} },
      t: k => zh[k],
      local: {
        zai: localZai, codex: null, claude: null, kimi: null, dsh: null,
        opencodego: null, minimax: null, cursor: null, fxRate: 7,
      },
      remote: {
        zai: remoteZai, codex: null, claude: null, kimi: null,
        dsh: null, opencodego: null, minimax: null,
      },
    });
    const zaiAgent = assembled.data.agents.find((agent) => agent.id === "zai");
    assert.equal(zaiAgent.total_tokens, 53);
    assert.equal(assembled.cache.sources.zai.stats.overall.total_tokens, 11);
    assert.equal(assembled.cache.sources.zai.trend[0].total_tokens, 11);
    const remoteOnly = assembleReport({
      fromMs, toMs, bucket: "day",
      agentVisibility: { zai: true },
      pricing: { usd: {} },
      t: k => zh[k],
      local: {
        zai: null, codex: null, claude: null, kimi: null, dsh: null,
        opencodego: null, minimax: null, cursor: null, fxRate: 7,
      },
      remote: {
        zai: remoteZai, codex: null, claude: null, kimi: null,
        dsh: null, opencodego: null, minimax: null,
      },
    });
    assert.deepEqual(remoteOnly.cache.sources, {});
  }

  // Report range is a local natural-day, half-open interval [from, to):
  // presets include today; custom is clipped to the last 365 local days.
  {
    const day = (y, m, d, h = 0) => new Date(y, m, d, h).getTime();
    const now = day(2026, 2, 15, 12);
    const default90 = resolveReportRange("90d", null, now);
    assert.equal(default90.fromMs, day(2025, 11, 16));
    assert.equal(default90.toMs, day(2026, 2, 16));
    assert.equal(default90.bucket, "day");
    assert.equal(reportRangeText(default90.fromMs, default90.toMs), "2025-12-16~2026-03-15");
    assert.deepEqual(resolveReportRange("today", null, now), {
      fromMs: day(2026, 2, 15),
      toMs: day(2026, 2, 16),
      bucket: "day",
    });
    assert.deepEqual(resolveReportRange("7d", null, now), {
      fromMs: day(2026, 2, 9),
      toMs: day(2026, 2, 16),
      bucket: "day",
    });
    assert.deepEqual(resolveReportRange("30d", null, now), {
      fromMs: day(2026, 1, 14),
      toMs: day(2026, 2, 16),
      bucket: "day",
    });

    // Leap year: 7 local days ending Mar 1 includes Feb 29.
    assert.deepEqual(reportRangeForPreset("7d", day(2024, 2, 1, 12)), {
      fromMs: day(2024, 1, 24),
      toMs: day(2024, 2, 2),
      bucket: "day",
    });
    // Cross-year display: exclusive endpoint maps back to the inclusive end day.
    assert.equal(reportRangeText(day(2025, 11, 31), day(2026, 0, 2)), "2025-12-31~2026-01-01");
    assert.equal(reportRangeText(day(2024, 1, 28), day(2024, 2, 1)), "2024-02-28~2024-02-29");

    const bounds = reportRangeBounds(now);
    assert.equal(bounds.minMs, day(2025, 2, 16));
    assert.equal(bounds.maxMs, day(2026, 2, 15));
    const clamped = resolveReportRange(
      "90d",
      { fromMs: day(2024, 0, 1), toMs: day(2027, 0, 2) },
      now
    );
    assert.equal(clamped.fromMs, bounds.minMs);
    assert.equal(clamped.toMs, day(2026, 2, 16));
    assert.deepEqual(
      resolveReportRange(
        "90d",
        { fromMs: day(2026, 2, 10), toMs: day(2026, 2, 10) },
        now
      ),
      default90
    );
    // Custom dates equal to a preset resolve to the exact same interval.
    const preset30 = resolveReportRange("30d", null, now);
    assert.deepEqual(
      resolveReportRange("90d", { fromMs: preset30.fromMs, toMs: preset30.toMs }, now),
      preset30
    );
    // Range-specific cache scopes do not alias different intervals.
    assert.notEqual(
      reportCacheScope(default90.fromMs, default90.toMs, default90.bucket),
      reportCacheScope(preset30.fromMs, preset30.toMs, preset30.bucket)
    );
    assert.equal(
      reportCacheScope(preset30.fromMs, preset30.toMs, preset30.bucket),
      reportCacheScope(preset30.fromMs, preset30.toMs, "day")
    );
  }

  // Half-open ranges must not subtract one day twice: today's only active day
  // is both current and longest streak (and active days / range days agree).
  {
    const day = (y, m, d, h = 0) => new Date(y, m, d, h).getTime();
    const keyOf = (ms) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const totals = (tokens) => ({ tokens, requests: 1, costCny: 0, costUsd: 0 });
    const daily = new Map([[keyOf(day(2026, 2, 15)), totals(100)]]);
    assert.deepEqual(computeStreaks(daily, day(2026, 2, 15), day(2026, 2, 16)), {
      current: 1,
      longest: 1,
    });
    const daily2 = new Map([
      [keyOf(day(2026, 2, 14)), totals(10)],
      [keyOf(day(2026, 2, 15)), totals(100)],
    ]);
    assert.deepEqual(computeStreaks(daily2, day(2026, 2, 14), day(2026, 2, 16)), {
      current: 2,
      longest: 2,
    });
    assert.deepEqual(computeStreaks(daily2, day(2026, 2, 13), day(2026, 2, 17)), {
      current: 2,
      longest: 2,
    });
  }

  // Report model table reuses the loaded report trend and overview aggregation,
  // including folding, Cursor backend cost, unpriced rows and unsplit fallback.
  {
    const day = (y, m, d) => new Date(y, m, d).getTime();
    const pricing = {
      usd: {
        "model-a": { input: 2_000_000, output: 4_000_000, cache_read: 1_000_000 },
      },
    };
    const reportData = {
      from_ms: day(2026, 2, 1),
      to_ms: day(2026, 2, 3),
      bucket: "day",
      fxRate: 7,
      warnings: [],
      notes: [],
      agents: [
        {
          id: "zai", label: "Z.ai", trend: [
            {
              label: "03-01", total_tokens: 100, requests: 1, cost_usd: 1, cost_cny: 7,
              by_model: [{
                provider_id: "zcode", model_id: "model-a", requests: 1,
                input_tokens: 80, output_tokens: 20, cache_read_tokens: 40, total_tokens: 100,
              }],
            },
            {
              label: "03-02", total_tokens: 200, requests: 1, cost_usd: 2, cost_cny: 14,
              by_model: [{
                provider_id: "zcode", model_id: "model-a", requests: 1,
                input_tokens: 150, output_tokens: 50, cache_read_tokens: 50, total_tokens: 200,
              }],
            },
            // Outside [from, to): must not leak into the table.
            {
              label: "02-28", total_tokens: 999, requests: 9, cost_usd: 9, cost_cny: 63,
              by_model: [{
                provider_id: "zcode", model_id: "model-a", requests: 9,
                input_tokens: 999, output_tokens: 0, cache_read_tokens: 0, total_tokens: 999,
              }],
            },
          ],
        },
        {
          id: "cursor", label: "Cursor", trend: [{
            label: "2026-03-01", total_tokens: 42, requests: 1, cost_usd: 0.42, cost_cny: 2.94,
            by_model: [{
              provider_id: "cursor", model_id: "model-b", requests: 1,
              input_tokens: 30, output_tokens: 12, cache_read_tokens: 0,
              total_tokens: 42, cost_usd: 0.42,
            }],
          }],
        },
        {
          id: "claude", label: "Claude", trend: [{
            label: "03-02", total_tokens: 10, requests: 1, cost_usd: 0, cost_cny: 0,
          }],
        },
      ],
    };
    const rows = reportModelRows(reportData, reportData.agents, pricing);
    const rowA = rows.find((r) => r.modelId === "model-a");
    const rowCursor = rows.find((r) => r.modelId === "model-b");
    const rowUnsplit = rows.find((r) => r.unsplit);
    assert.ok(rowA && rowCursor && rowUnsplit);
    assert.equal(rowA.requests, 2);
    assert.equal(rowA.total, 300);
    assert.equal(rowA.input, 230);
    assert.equal(rowA.output, 70);
    assert.ok(Math.abs(rowA.cacheRate - 90 / 230) < 1e-12);
    assert.ok(Math.abs(rowA.costUsd - 650) < 1e-9, `model-a cost ${rowA.costUsd}`);
    assert.ok(Math.abs(rowA.costCny - 4550) < 1e-9, `model-a cny ${rowA.costCny}`);
    assert.equal(rowCursor.total, 42);
    assert.equal(rowCursor.costUsd, 0.42);
    assert.equal(rowCursor.requests, 1);
    assert.equal(rowUnsplit.total, 10);
    assert.equal(rowUnsplit.requests, 1);
    assert.ok(!rows.some((r) => r.total === 999));
    const cursorOnly = reportModelRows(
      reportData,
      reportData.agents.filter((a) => a.id === "cursor"),
      pricing
    );
    assert.deepEqual(cursorOnly.map((r) => r.modelId), ["model-b"]);

    // Existing share/export model slicer uses the same exclusive endpoint.
    const share = {
      fromMs: day(2026, 0, 1),
      toMs: day(2026, 0, 2),
      bucket: "day",
      fxRate: 7,
      currency: "usd",
      agents: [{
        id: "cursor", trend: [{
          label: "2026-01-01", total_tokens: 42, requests: 1, cost_usd: 0.42, cost_cny: 2.94,
          by_model: [{
            provider_id: "cursor", model_id: "model-b", requests: 1,
            input_tokens: 30, output_tokens: 12, cache_read_tokens: 0,
            total_tokens: 42, cost_usd: 0.42,
          }],
        }, {
          label: "2026-01-02", total_tokens: 58, requests: 1, cost_usd: 0.58, cost_cny: 4.06,
          by_model: [{
            provider_id: "cursor", model_id: "model-b", requests: 1,
            input_tokens: 40, output_tokens: 18, cache_read_tokens: 0,
            total_tokens: 58, cost_usd: 0.58,
          }],
        }],
      }],
      daily: [],
    };
    const onlyJan1 = rangeModelRows(share, { usd: {} }, "usd", 5);
    assert.equal(onlyJan1.length, 1);
    assert.deepEqual([onlyJan1[0].tokens, onlyJan1[0].cost], [42, 0.42]);
  }

  // Exercise the real overview and IPC wrappers. Cursor events still require its online API.
  const previousWindow = globalThis.window;
  const api = await server.ssrLoadModule("/src/api.ts");
  const requests = new Map();
  const remoteCalls = [];
  let delayedCloud;
  let incompleteCloud = false;
  let delayedClaude;
  let auditDevice;
  const cli = ["codex", "claude", "kimi"];
  try {
    globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, args) => {
      requests.set(command, args?.req);
      if (command === "get_claude_usage" && delayedClaude) return delayedClaude;
      if (command === "get_compare_tokens_for_agent") {
        if (args.source === "codex") {
          assert.deepEqual(args.periods, [[90, 130]]);
        } else {
          assert.equal(args.source, "cursor");
          assert.deepEqual(args.periods, [[100, 120], [90, 120], [90, 110]]);
        }
        return args.periods.map(([reset_at, end_at]) => ({
          reset_at, end_at, total_tokens: (end_at - reset_at) / 2, requests: (end_at - reset_at) / 10,
        })).reverse();
      }
      if (command === "refresh_cli_quota") {
        assert.deepEqual(Object.keys(args), ["source"]);
        assert(cli.includes(args.source));
        return args.source !== "kimi";
      }
      if (command === "refresh_cursor_quota") {
        assert.equal(args?.req, undefined);
        return true;
      }
      if (command === "load_fx_rate") return 7;
      if (auditDevice) {
        const april = new Date(2026, 3, 8, 12).getTime();
        const october = new Date(2026, 9, 1, 12).getTime();
        const counts = { mac: [80, 5], windows: [20, 40] };
        if (command === "get_codex_usage") return {
          trend: counts[auditDevice].map((total_tokens, index) => ({
            label: index === 0 ? "04-08" : "10-01",
            total_tokens, requests: 1, cost_usd: 0, cost_cny: 0,
          })),
        };
        if (command === "get_combined_usage") {
          remoteCalls.push(args);
          return {
            pending_incomplete: false,
            cloud_chunk_count: args.windows.length - 1,
            chunks: args.windows.map(([from_ms, to_ms]) => {
              const trend = args.source === "codex"
                ? [april, october].filter(ts => ts >= from_ms && ts < to_ms)
                  .map(ts => ({ label: String(ts), requests: 2, total_tokens: ts === april ? 100 : 45, by_model: [] }))
                : [];
              return { from_ms, to_ms, by_model: [], trend, overall: {
                requests: trend.reduce((n, point) => n + point.requests, 0),
                total_tokens: trend.reduce((n, point) => n + point.total_tokens, 0),
              } };
            }),
          };
        }
        if (command === "get_cursor_usage_events") return { daily: [], by_model_daily: [] };
        if (command.endsWith("_usage")) return { trend: [] };
      }
      if (command === "get_trend") return [];
      if (command === "get_cursor_usage" || command === "get_cursor_usage_events") return partial;
      if (command === "get_combined_usage") {
        remoteCalls.push(args);
        if (args.source === "claude" && delayedCloud) await delayedCloud;
        return {
          pending_incomplete: incompleteCloud && args.source === "claude",
          chunks: args.windows.map(([from_ms, to_ms]) => ({
            from_ms, to_ms, overall: { requests: 0, total_tokens: 0 }, by_model: [], trend: [],
          })),
        };
      }
      if (command === "get_agent_quota_history") return cli.map(source => ({
        source, login_period: "current", ts: 10, windows: [{ key: "weekly", used_pct: 25 }],
      }));
      if (command.endsWith("_usage")) return {
        trend: [{ label: "12-14", total_tokens: 15, requests: 1, cost_usd: 1, cost_cny: 7 }],
        rate_limits: { origin: "live", login_period: "current", secondary_pct: 25 },
      };
      return {};
    } } };
    assert.equal(await api.refreshCursorQuota(), true);
    assert.deepEqual([...requests.keys()], ["refresh_cursor_quota"]);
    requests.clear();
    for (const source of cli) {
      assert.equal(await api.refreshCliQuota(source), source !== "kimi");
    }
    assert.deepEqual([...requests.keys()], ["refresh_cli_quota"]);
    const windows = [[100, 120], [90, 120], [90, 110], [100, 120]].map(([fromMs, toMs]) => ({ fromMs, toMs }));
    const totals = await loadLocalTokenTotals("cursor", windows);
    assert.equal(totals.size, 3);
    assert.deepEqual(totals.get("100|120"), { tokens: 10, requests: 2 });
    assert.deepEqual(totals.get("90|120"), { tokens: 15, requests: 3 });
    assert.deepEqual(totals.get("90|110"), { tokens: 10, requests: 2 });
    const extended = await loadLocalTokenTotals("codex", [
      ...windows, { fromMs: 90, toMs: 130 },
    ], totals);
    assert.deepEqual(extended.get("90|130"), { tokens: 20, requests: 4 });
    assert.equal(totals.size, 3);
    requests.clear();
    assert.deepEqual(await loadLocalTokenTotals("codex", windows, extended), totals);
    assert.equal(requests.size, 0);
    for (const [show, enabled] of [[false, [...cli, "cursor"]], [true, []], [true, ["claude"]], [true, [...cli, "cursor"]]]) {
      requests.clear();
      const selection = overviewQuotaSources(Object.fromEntries(enabled.map(id => [id, true])), show);
      let result;
      await loadOverview(Promise.resolve(null), payload => { result = payload.data; }, false, selection);
      for (const id of cli) {
        const visible = show && enabled.includes(id);
        const req = requests.get("get_" + id + "_usage");
        assert.equal(req.usage_only, !visible);
        assert.equal(result.quotas.has(id), visible);
        const day = result.perAgent.find(row => row.id === id).days.get("12-14");
        assert.deepEqual([day.total, day.requests, day.costUsd], [15, 1, 1]);
      }
      assert.equal(requests.get("get_codex_usage").with_modes, true);
      assert.equal(requests.has("get_agent_quota_history"), selection.size > 0);
      assert.equal(requests.has("get_cursor_config"), false);
      assert.equal(result.fxRate, 7);
      assert.equal(result.cursorIncomplete, true);
      assert.equal(overviewLedger(result).cursorIncomplete, false);
      const cursorQuota = show && enabled.includes("cursor");
      assert.equal(requests.has("get_cursor_usage"), cursorQuota);
      assert.equal(requests.has("get_cursor_usage_events"), !cursorQuota);
      assert.equal(result.cursorByModelByDay.get("12-31").get("test-model").total, 42);
      assert.equal(result.perAgent.find(row => row.id === "cursor").days.get("01-01").total, 42);
    }
    for (const [id, fetch] of [["codex", api.fetchCodexUsage], ["claude", api.fetchClaudeUsage], ["kimi", api.fetchKimiUsage]]) {
      await fetch(1, 2, "hour");
      assert.equal(requests.get("get_" + id + "_usage").usage_only, false);
      await fetch(1, 2, "day", { usageOnly: true });
      assert.equal(requests.get("get_" + id + "_usage").usage_only, true);
    }

    // All-device reconciliation requires a confirmed local device identity.
    const syncConfig = {
      enabled: true,
      device_token: "token",
      device_id: "dev-1",
      server_url: "",
      device_name: "This Mac",
    };
    // A slow import may delay reconciliation, but not a fresh local preview.
    for (const scenario of ["ok", "failed", "cancel", "refresh"]) {
      remoteCalls.length = 0;
      let finish, fail;
      delayedClaude = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      let current = true, histories = 0;
      const frames = [];
      const loaded = loadOverview(Promise.resolve(syncConfig), frame => frames.push(frame),
        scenario !== "refresh", new Set(["codex"]), undefined,
        async () => { histories++; return []; }, undefined, () => current);
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(remoteCalls.length, 0);
      assert.equal(histories, 0);
      assert.equal(frames.length, scenario === "refresh" ? 0 : 1);
      const preview = frames[0]?.data;
      const initial = preview?.merged.get("12-14")?.total;
      if (preview) {
        assert.ok(frames[0].partial && initial > 0);
        assert.deepEqual(preview.pendingLocal, ["claude"]);
        assert.ok(!preview.failures.length);
      }
      current = scenario !== "cancel";
      if (scenario === "failed") fail(Error("query failed"));
      else finish({ trend: [{ label: "12-14", total_tokens: 73, requests: 1, cost_usd: 1, cost_cny: 7 }] });
      await loaded;
      delayedClaude = undefined;
      if (preview) assert.equal(preview.merged.get("12-14").total, initial);
      if (!current) {
        assert.equal(frames.length, 1);
        assert.equal(histories + remoteCalls.length, 0);
        continue;
      }
      assert.equal(histories, 1);
      assert.equal(remoteCalls.length, 7);
      assert.equal(frames.filter(f => !f.partial).length, 1);
      const final = frames.at(-1).data;
      assert.equal(final.pendingLocal, undefined);
      if (scenario === "ok") assert.equal(final.merged.get("12-14").total, initial + 73);
      if (scenario === "failed") assert.ok(final.failures.includes("Claude"));
      if (scenario === "refresh") assert.equal(frames.length, 1);
    }
    // Pending cloud sources remain distinct from failures and complete empty days.
    for (const mode of ["slow", "fail", "cancel", "refresh", "recover"]) {
      let finish, fail;
      delayedCloud = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      const retries = [];
      const frames = [];
      let current = true;
      remoteCalls.length = 0;
      const done = loadOverview(Promise.resolve(syncConfig), frame => frames.push(frame),
        mode !== "refresh", new Set(), undefined, undefined, undefined, () => current, ids => retries.push(ids));
      await new Promise(resolve => setImmediate(resolve));
      if (mode === "cancel") current = false;
      await new Promise(resolve => setTimeout(resolve, 190));
      assert.equal(remoteCalls.length, 7);
      const partial = frames.find(frame => frame.data.pendingRemote);
      if (mode === "cancel" || mode === "refresh") {
        assert.equal(partial, undefined);
      } else {
        assert.ok(partial.partial);
        assert.deepEqual(partial.data.pendingRemote, ["claude"]);
        assert.equal(partial.data.remoteDegraded, false);
        assert.ok(partial.data.remotePerAgent.some(row => row.id === "codex"));
        assert.ok(!partial.data.remotePerAgent.some(row => row.id === "claude"));
        assert.equal(overviewLedger(partial.data).pendingRemote, undefined);
      }
      if (mode === "recover") {
        delayedCloud = undefined;
        fail(Error("查询远端数据失败: Io: connection reset"));
      } else if (mode === "fail") fail(Error("查询远端数据失败: HTTP 429: secret"));
      else finish();
      await done;
      assert.deepEqual(retries, mode === "recover" ? [["claude"], []] : []);
      if (mode === "recover") {
        assert.equal(remoteCalls.length, 8);
        assert.equal(remoteCalls.at(-1).source, "claude");
        assert.equal(frames.at(-1).data.remotePerAgent.filter(row => row.id === "claude").length, 1);
      }
      delayedCloud = undefined;
      const final = frames.filter(frame => !frame.partial);
      assert.equal(final.length, current ? 1 : 0);
      if (!current) continue;
      assert.equal(final[0].data.pendingRemote, undefined);
      assert.equal(final[0].data.remoteDegraded, mode === "fail");
      assert.deepEqual(final[0].data.failedRemoteAgents, mode === "fail" ? ["claude"] : []);
      const recovered = { recovered: ["claude"], incomplete: [], failed: [] };
      assert.deepEqual(final[0].retryResults, mode === "recover" ? recovered : undefined);
      if (mode === "fail") {
        const retry = final[0].retryFailed;
        assert.deepEqual(final[0].data.remoteFailureReasons, { claude: "common.usageLimited" });
        assert.equal(overviewLedger(final[0].data).remoteFailureReasons, undefined);
        await retry("codex");
        await retry("all");
        assert.equal(remoteCalls.length, 7);
        const refreshed = [];
        await loadOverview(Promise.resolve(syncConfig), frame => refreshed.push(frame), false, new Set());
        assert.deepEqual(refreshed.at(-1).data.remoteFailureReasons, { claude: "common.usageLimited" });
        assert.equal(remoteCalls.length, 13);
        assert.equal(remoteCalls.filter(row => row.source === "claude").length, 1);
        const realNow = Date.now;
        try {
          Date.now = () => realNow() + 30001;
          await Promise.all([retry("all"), retry("all")]);
        } finally {
          Date.now = realNow;
        }
        assert.equal(remoteCalls.length, 14);
        assert.deepEqual(remoteCalls.at(-1), remoteCalls.find(row => row.source === "claude"));
        assert.equal(frames.at(-1).manualRetry, true);
        assert.deepEqual(frames.at(-1).retryResults, recovered);
        assert.equal("retryResults" in overviewLedger(frames.at(-1).data), false);
        assert.deepEqual(frames.at(-1).data.remoteFailureReasons, {});
        assert.equal(frames.at(-1).retryFailed, undefined);
        assert.equal(frames.at(-1).data.remoteDegraded, false);
        assert.equal(frames.at(-1).data.merged, final[0].data.merged);
        assert.deepEqual(final[0].data.failedRemoteAgents, ["claude"]);
      }
      if (partial) assert.deepEqual(partial.data.pendingRemote, ["claude"]);
      if (mode === "refresh") assert.equal(frames.length, 1);
    }
    {
      const frames = [];
      remoteCalls.length = 0;
      incompleteCloud = true;
      await loadOverview(Promise.resolve(syncConfig), frame => frames.push(frame), false, new Set());
      const retry = frames.at(-1).retryFailed;
      const cloud = () => frames.at(-1).data.remotePerAgent.find(row => row.id === "claude");
      assert.equal(cloud().pendingIncomplete, true);
      const confirmedDays = cloud().days;
      delayedCloud = Promise.reject(Error("查询远端数据失败: HTTP 401: private"));
      await retry("all");
      delayedCloud = undefined;
      assert.equal(cloud().days, confirmedDays);
      assert.equal(frames.at(-1).data.remoteFailureReasons.claude, "common.usageAuth");
      assert.deepEqual(frames.at(-1).retryResults.incomplete, ["claude"]);
      assert.deepEqual(frames.at(-1).data.failedRemoteAgents, []);
      incompleteCloud = false;
      await retry("claude");
      assert.equal(cloud().pendingIncomplete, false);
      assert.equal(frames.at(-1).retryFailed, undefined);
      assert.deepEqual(frames.at(-1).retryResults.recovered, ["claude"]);
      assert.deepEqual(remoteCalls.slice(7).map(row => row.source), ["claude", "claude"]);
    }
    // Completed cloud totals should not wait for a slow quota history query.
    for (const mode of ["cold", "cancel", "refresh"]) {
      let current = true, release;
      const frames = [];
      const history = new Promise(resolve => { release = resolve; });
      const loaded = loadOverview(Promise.resolve(syncConfig), frame => frames.push(frame),
        mode !== "refresh", new Set(["codex"]), undefined, () => history, undefined, () => current);
      await new Promise(resolve => setImmediate(resolve));
      if (mode === "cancel") current = false;
      await new Promise(resolve => setTimeout(resolve, 160));
      assert.equal(frames.length, mode === "cold" ? 2 : mode === "cancel" ? 1 : 0);
      if (mode === "cold") {
        assert.equal(frames[0].data.remotePerAgent.length, 0);
        assert.ok(frames[1].partial && frames[1].data.remotePerAgent.length);
        assert.equal(frames[1].data.quotas.size, 0);
        assert.equal(frames[1].data.pendingRemote, undefined);
      }
      release([]);
      await loaded;
      assert.equal(frames.filter(frame => !frame.partial).length, mode === "cancel" ? 0 : 1);
      if (mode === "cold") assert.equal(frames[1].data.remotePerAgent, frames[2].data.remotePerAgent);
    }
    // A slow quota scan must not gate the first local numbers or cloud requests.
    for (const cancel of [false, true]) {
      remoteCalls.length = 0;
      const frames = [];
      let current = true;
      let release;
      const history = new Promise(resolve => { release = resolve; });
      const load = loadOverview(Promise.resolve(syncConfig), frame => frames.push(frame), true,
        new Set(["codex"]), undefined, () => history, undefined, () => current);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(frames.length, 1);
      assert.equal(frames[0].partial, true);
      assert.equal(frames[0].data.perAgent.find(row => row.id === "codex").days.get("12-14").total, 15);
      assert.ok(remoteCalls.length > 0);
      current = !cancel;
      release([{ source: "codex", login_period: "current", ts: 10, windows: [] }]);
      await load;
      assert.equal(frames[0].data.quotas.size, 0);
      assert.equal(frames[0].data.remotePerAgent.length, 0);
      assert.equal(frames.length, cancel ? 1 : 2);
      if (!cancel) {
        assert.equal(frames[1].partial, false);
        assert.ok(frames[1].data.quotas.has("codex"));
      }
    }
    const runOverview = async (config, requestedFromMs) => {
      let result;
      await loadOverview(Promise.resolve(config), (payload) => {
        result = payload.data;
      }, false, new Set(), undefined, undefined, requestedFromMs);
      return result;
    };
    remoteCalls.length = 0;
    const missingLocalId = await runOverview({ ...syncConfig, device_id: "   " });
    assert.equal(remoteCalls.length, 0);
    assert.equal(missingLocalId.remoteDegraded, true);
    assert.deepEqual(missingLocalId.remotePerAgent, []);
    assert.ok(missingLocalId.perAgent.length > 0);
    remoteCalls.length = 0;
    const disabledOverview = await runOverview({ ...syncConfig, enabled: false });
    assert.equal(remoteCalls.length, 0);
    assert.equal(disabledOverview.remoteDegraded, false);
    remoteCalls.length = 0;
    const usableOverview = await runOverview(syncConfig);
    assert.equal(remoteCalls.length, 7);
    assert.equal(
      remoteCalls.every((req) => req.deviceId === "dev-1"),
      true
    );
    assert.equal(usableOverview.remoteDegraded, false);

    const now = Date.now;
    try {
      Date.now = () => new Date(2026, 11, 18, 13).getTime();
      const custom = { fromMs: new Date(2026, 3, 1).getTime(), toMs: new Date(2026, 11, 19).getTime() };
      for (const device_id of ["mac", "windows"]) {
        auditDevice = device_id;
        remoteCalls.length = 0;
        const overview = await runOverview({ ...syncConfig, device_id }, custom.fromMs);
        const { deviceId, windows: shards } = remoteCalls.find(req => req.source === "codex");
        assert.equal(deviceId, device_id);
        assert.equal(shards.length, 3);
        assert.equal(shards[0][0], custom.fromMs);
        assert.equal(shards.at(-1)[1], Date.now());
        assert.ok(shards.every(([from], i) => i === 0 || from === shards[i - 1][1]));
        assert.equal(summarize(scopeView(overview, "all"), "today", custom).rangeTokens, 145);
        const evidence = overview.remotePerAgent.find(row => row.id === "codex");
        assert.equal(evidence.pendingDays.get("10-01").total, 45);
        assert.equal(evidence.pendingDays.has("04-08"), false);
        assert.deepEqual(overviewLedger(overview).remotePerAgent, []);
        assert.equal(summarize(scopeView(overview, "local"), "today", custom).rangeTokens,
          device_id === "mac" ? 85 : 60);
      }
    } finally {
      auditDevice = undefined;
      Date.now = now;
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }

  // Cockpit opened before first refresh. Logout must still retire the visible reading.
  const emptyPeriod = { cursor: null };
  const shown = { cursor: "signed-in" };
  assert.deepEqual([...changedLoginSources(emptyPeriod, emptyPeriod, shown)], ["cursor"]);
  assert.deepEqual([...changedLoginSources(emptyPeriod, shown, shown)], []);
  assert.deepEqual([...changedLoginSources(emptyPeriod, { cursor: "other" }, shown)], ["cursor"]);
  for (const source of cli) {
    const current = { [source]: "first" };
    assert.deepEqual([...changedLoginSources({}, {}, current)], [source]);
    assert.deepEqual([...changedLoginSources({}, current, current)], []);
    assert.deepEqual([...changedLoginSources({}, { [source]: "second" }, current)], [source]);
  }
  const activeForecast = { codex: "A", codex_forecast_suspended: false };
  const suspendedForecast = { codex: "A", codex_forecast_suspended: true };
  const displayed = { codex: "A" };
  assert.deepEqual([...changedLoginSources(activeForecast, suspendedForecast, displayed)], ["codex"]);
  assert.deepEqual([...changedLoginSources(suspendedForecast, suspendedForecast, displayed)], []);
  assert.deepEqual([...changedLoginSources(suspendedForecast, activeForecast, displayed)], ["codex"]);
  assert.deepEqual([...changedLoginSources(suspendedForecast, { codex: null }, displayed)], ["codex"]);
  const marker = { codex: "A", claude: null, providers: { minimax: "M", opencodego: "G" } };
  assert.deepEqual([...changedLoginSources({ cursor_usage: "old" }, { cursor_usage: "new" })], ["cursor_usage"]);
  assert.deepEqual([...changedLoginSources({ cursor_usage: "old" }, { cursor_usage: null })], ["cursor_usage"]);
  assert.equal(changedLoginSources(marker, null), undefined);
  assert.equal(changedLoginSources(null, marker), undefined);
  assert.deepEqual([...changedLoginSources(marker, {
    ...marker, providers: { opencodego: "G", minimax: "M" },
  })], []);
  assert.deepEqual([...changedLoginSources(marker, {
    ...marker, providers: { minimax: "N", opencodego: "G" },
  })], ["minimax"]);
  assert.deepEqual([...changedLoginSources(marker, {
    codex: "B", claude: null, providers: { minimax: "M" },
  })], ["codex", "opencodego"]);

  const owned = { account: "current", ts: 1000, weekly_pct: 45, hour5_pct: 100 };
  const unscoped = { ts: 2000, weekly_pct: 10 };
  assert.equal(zaiQuotaFrom([unscoped]), null);
  assert.equal(zaiQuotaFrom([owned, unscoped]).remainingPct, 55);
  assert.equal(zaiQuotaFrom([unscoped, owned]).hour5.remainingPct, 0);
  assert.equal(zaiQuotaFrom([owned, { ...owned, ts: 1100, weekly_pct: 101 }]), null);
  assert.equal(zaiQuotaFrom([{ ...owned, hour5_pct: -1 }]).hour5, null);
  assert.equal(zaiQuotaFrom([{ ...owned, weekly_pct: 0 }]).remainingPct, 100);

  const forecast = { login_period: "first", plan: "pro" };
  assert.equal(matchingCodexAnalysis(forecast, { login_period: "first", plan_type: "pro" }), forecast);
  assert.equal(matchingCodexAnalysis(forecast, { login_period: "second", plan_type: "pro" }), null);
  assert.equal(matchingCodexAnalysis(forecast, { login_period: "first", plan_type: "plus" }), null);
  assert.equal(matchingCodexAnalysis(forecast), null);
  assert.equal(matchingCodexAnalysis({ plan: "pro" }, { plan_type: "pro" }), null);

  const observed_at = new Date(2026, 11, 14, 9, 7).getTime();
  const offline = { origin: "rollout", observed_at, thirty_day_pct: 0, thirty_day_reset_at: observed_at + 5000 };
  const info = codexQuotaFromRate(offline);
  assert.equal(info.window, "codex_30d");
  assert.equal(info.remainingPct, 100);
  assert.equal(info.codexSample.observed_at, observed_at);
  assert.equal(codexQuotaFromRate({ ...offline, secondary_pct: 80 }).fixed30.remainingPct, 100);
  const shortLog = codexQuotaFromRate({ origin: "rollout", observed_at, primary_pct: 55 });
  assert.equal(shortLog.window, "hour5");
  assert.equal(shortLog.hour5.remainingPct, 45);
  assert.equal(shortLog.codexSample.observed_at, observed_at);
  assert.equal(codexQuotaFromRate({ primary_pct: NaN }), null);
  for (const lang of [zh, en]) {
    const translate = (key, values) => lang[key].replace("{time}", values?.time ?? "");
    const log = codexSampleInfo(info.codexSample, translate);
    assert(log.warning.includes("12-14 09:07"));
    assert(log.label.includes("12-14 09:07"));
    const live = codexSampleInfo({ origin: "live", observed_at }, translate);
    assert(live.label.includes("12-14 09:07"));
    assert.equal(live.warning, null);
    assert.equal(codexSampleInfo({}, translate), null);
    assert.equal(codexSampleInfo({ origin: "live" }, translate), null);
    assert.equal(codexSampleInfo({ origin: "rollout", observed_at: NaN }, translate).warning,
      lang["stats.codexFallbackUnknown"]);
  }
  const { quotaPercentText } = await server.ssrLoadModule("/src/format.ts");
  assert.deepEqual([0, 0.01, 0.5, 1, 32.3, 99.5, 99.99, 100].map(quotaPercentText),
    ["0", "<0.1", "0.5", "1", "32", "99.5", ">99.9", "100"]);
  const { windowLabel } = await server.ssrLoadModule("/src/dashboard/quota/format.ts");
  const snapshot = (source, ts, key, used_pct) => ({
    source, ts, plan_type: null, windows: [{ key, used_pct, reset_at: 90000 }],
  });
  for (const source of ["codex", "kimi", "claude"]) {
    const rows = [
      { ...snapshot(source, 1000, "weekly", 95), login_period: "same" },
      { ...snapshot(source, 3000, "hour5", 0), login_period: "same" },
    ];
    const short = agentQuotasFrom(rows).get(source);
    assert.equal(short.window, "hour5");
    assert.equal(short.hour5.remainingPct, 100);
    const timeline = compare.buildQuotaTimelines([], rows, [source], null);
    assert.equal(timeline[0].windowKey, "hour5");
    assert.deepEqual(timeline[0].samples.map(s => s.usedPct), [0]);
    assert.equal(timeline[0].samples[0].hour5UsedPct, null);
    assert.equal(compare.buildQuotaMatrix(timeline)[0].cells[0].windowKind, "hour5");
  }
  const plan = (credentialId, values, status = "ok") => ({
    credentialId, status, windows: Object.entries(values).map(([key, usedPercent]) => ({ key, usedPercent })),
  });
  const estimate = plan("local", { hour5: 45, weekly: 40, monthly: 15 });
  const official = plan("official", { monthly: 25 });
  const expired = plan("expired", { weekly: 40 }, "expired");
  const monthlyGo = providerQuotaFrom("opencodego", [estimate, expired, official]);
  assert.equal(monthlyGo.window, "monthly");
  assert.equal(monthlyGo.remainingPct, 75);
  assert.equal(monthlyGo.localEstimate, false);
  assert.equal(monthlyGo.opencodeOrigin, "official");
  assert.equal(monthlyGo.monthly, null);
  assert.equal(monthlyGo.hour5, null);
  const localGo = providerQuotaFrom("opencodego", [estimate, expired]);
  assert(localGo.localEstimate);
  assert.equal(localGo.opencodeOrigin, "local");
  assert.equal(localGo.monthly.remainingPct, 85);
  assert.equal(providerQuotaFrom("opencodego", [plan("a", { hour5: 0.5 })]).hour5.remainingPct, 99.5);
  assert.equal(providerQuotaFrom("opencodego", [plan("a", { weekly: 40 }, "pending")]), null);
  assert.equal(providerQuotaFrom("minimax", [expired, plan("b", { weekly: NaN })]), null);
  const mini = providerQuotaFrom("minimax", [expired, plan("local", { interval: 0 })]);
  // Quota-only accounts remain visible even when local session import fails.
  // Adding a row must not add usage, create a duplicate or populate the cache.
  const planOnly = {
    ...ledger, perAgent: [], dayKeys: ["12-14"], merged: new Map(),
    quotas: new Map([["minimax", mini]]),
    remotePerAgent: [{ id: "minimax", days: new Map() }],
  };
  for (const scope of ["local", "all"]) {
    const view = scopeView(planOnly, scope);
    const rows = buildAgentRows(view, "today");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].quota.remainingPct, 100);
    assert.equal(rows[0].rangeTokens, 0);
    assert.equal(rows[0].rangeRequests, 0);
    assert.equal(view.merged.size, 0);
    assert.equal(view.perAgent.length, scope === "all" ? 1 : 0);
  }
  assert.equal(overviewLedger(planOnly).quotas.size, 0);
  assert.equal(planOnly.perAgent.length, 0);
  assert.equal(mini.window, "hour5");
  assert.equal(mini.localEstimate, false);
  assert.equal(mini.opencodeOrigin, null);
  assert.equal(mini.hour5.remainingPct, 100);
  assert(providerRefreshFailed([estimate, expired], true));
  assert(providerRefreshFailed([plan("b", {}, "error")], false));
  assert(providerRefreshFailed([], true));

  // OpenCode Go provenance is exact: only "local" or a clean non-empty manual
  // ID is trusted. Missing, non-string, whitespace-only and edge-padded IDs
  // stay unknown; never infer from labels, messages or ID shape.
  for (const [id, origin] of [
    ["local", "local"], ["key", "official"], ["key name", "official"], ["LOCAL", "official"],
    ["", null], ["   ", null], [" local", null], ["local ", null], [" key ", null],
    [undefined, null], [null, null], [42, null],
  ]) {
    assert.equal(opencodeGoCredentialSource(id), origin,
      `OpenCode Go source misclassified ${JSON.stringify(id)}`);
  }
  for (const [lang, expected] of [
    [zh, ["本地估算", "本机 OpenCode Go 会话的估算可能包含其他账号的用量"]],
    [en, ["Local estimate", "Estimates from OpenCode Go sessions on this device may include usage from other accounts."]],
  ]) {
    const t = key => lang[key];
    const local = opencodeGoQuotaBadge("local", t);
    assert.deepEqual([local.label, local.title], expected);
    const official = opencodeGoQuotaBadge("official", t);
    assert.equal(official.label, lang["summary.opencodeOfficial"]);
    assert.equal(official.title, null);
    assert.equal(opencodeGoQuotaBadge("alien", t), null);
  }

  // HUD provenance uses only the raw Rust id prefix/suffix plus a live quota
  // window. Account text cannot promote an official entry to local or local to
  // official; other services, placeholders, expired windows and balance-only
  // records stay neutral.
  const originNow = 1_700_000_000_000;
  const originQuota = (resetAt = null, usedPct = 44) => ({ resetAt, usedPct });
  const originAgent = (overrides = {}) => ({
    id: "opencodego:local",
    source: "opencodego",
    account: "本地估算",
    quotas: [originQuota()],
    ...overrides,
  });
  assert.equal(hudOpencodeGoOrigin(originAgent(), originNow), "local");
  assert.equal(hudOpencodeGoOrigin(originAgent({
    id: "opencodego:manual-a", account: "本地估算",
  }), originNow), "official");
  assert.equal(hudOpencodeGoOrigin(originAgent({
    id: "opencodego:local", account: "官方",
  }), originNow), "local");
  assert.equal(hudOpencodeGoOrigin(originAgent({
    id: "opencodego:mystery-credential", account: "mystery",
  }), originNow), "official");
  assert.equal(hudOpencodeGoOrigin(originAgent({
    id: "opencodego:local:extra",
  }), originNow), "official");
  for (const id of [
    "opencodego", "opencodego:", "opencodego:   ", undefined, null, "",
    "   ", " opencodego:local", "opencodego:local ",
    "opencodego: local", 42,
  ]) {
    assert.equal(hudOpencodeGoOrigin(originAgent({ id }), originNow), null,
      `HUD OpenCode Go origin accepted malformed id ${JSON.stringify(id)}`);
  }
  assert.equal(hudOpencodeGoOrigin(originAgent({
    source: "minimax", id: "opencodego:local",
  }), originNow), null);
  assert.equal(hudOpencodeGoOrigin(originAgent({
    source: "minimax", id: "minimax:local",
  }), originNow), null);
  assert.equal(hudOpencodeGoOrigin(originAgent({
    source: "opencodego", id: "minimax:local",
  }), originNow), null);
  assert.equal(hudOpencodeGoOrigin(originAgent({
    source: "unknown", id: "opencodego:local",
  }), originNow), null);
  assert.equal(hudOpencodeGoOrigin(originAgent({
    quotas: [originQuota(originNow - 1)],
  }), originNow), null);
  assert.equal(hudOpencodeGoOrigin(originAgent({
    quotas: [originQuota(originNow)],
  }), originNow), null);
  assert.equal(hudOpencodeGoOrigin(originAgent({
    status: "usage",
  }), originNow), null);
  assert.equal(hudOpencodeGoOrigin(originAgent({
    status: "unavailable",
  }), originNow), null);
  assert.equal(hudOpencodeGoOrigin(originAgent({
    quotas: [], balance: { available: 10 },
  }), originNow), null);
  assert.deepEqual([
    hudOpencodeGoOrigin(originAgent(), originNow),
    hudOpencodeGoOrigin(originAgent({
      id: "opencodego:manual-a", account: "官方",
    }), originNow),
    hudOpencodeGoOrigin(originAgent({
      id: "opencodego:expired", quotas: [originQuota(originNow - 1)],
    }), originNow),
  ], ["local", "official", null]);
  assert.equal(hudAccountDisplay(originAgent({
    account: "本地估算",
  })), null, "local fixed note was not removed");
  assert.equal(hudAccountDisplay(originAgent({
    account: "本地估算", status: "usage",
  })), null, "expired/placeholder local fixed note was not removed");
  assert.equal(hudAccountDisplay(originAgent({
    account: "本地估算", quotas: [originQuota(originNow - 1)],
  })), null, "expired local fixed note was not removed");
  assert.deepEqual(hudAccountDisplay(originAgent({
    id: "opencodego:manual-a", account: "本地估算",
  })), { text: "本地估算", named: true },
  "official custom local-looking name was not marked as an account name");
  assert.deepEqual(hudAccountDisplay(originAgent({
    id: "opencodego:manual-a", account: "Official",
  })), { text: "Official", named: true },
  "official custom source-like name was not marked as an account name");
  assert.deepEqual(hudAccountDisplay(originAgent({
    id: "opencodego:local", account: "官方",
  })), { text: "官方", named: true },
  "local custom source-like name was not marked as an account name");
  assert.deepEqual(hudAccountDisplay(originAgent({
    id: "opencodego:manual-a", account: "工作账号",
  })), { text: "工作账号", named: false });
  assert.deepEqual(hudAccountDisplay({
    source: "minimax", id: "minimax:local", account: "本地估算",
  }), { text: "本地估算", named: false },
  "other services had their account notes rewritten");
  assert.equal(hudAccountDisplay(originAgent({
    account: 42,
  })), null, "non-string account note was accepted");
  const localIsland = islandOpencodeGoBadge(originAgent(), originNow);
  assert.deepEqual(localIsland, {
    origin: "local",
    sourceLabel: "本地估算",
    accountText: null,
    localRisk: "本机估算可能包含其他账号的用量",
  }, "island local source/account/risk mismatch");
  const officialIsland = islandOpencodeGoBadge(originAgent({
    id: "opencodego:manual-a", account: "本地估算",
  }), originNow);
  assert.deepEqual(officialIsland, {
    origin: "official",
    sourceLabel: "官方",
    accountText: "备注「本地估算」",
    localRisk: null,
  }, "island official same-name note lost its account label");
  assert.deepEqual(islandOpencodeGoBadge(originAgent({
    id: "opencodego:manual-b", account: "工作账号",
  }), originNow), {
    origin: "official",
    sourceLabel: "官方",
    accountText: "工作账号",
    localRisk: null,
  });
  assert.deepEqual(islandOpencodeGoBadge(originAgent({
    account: "本地估算", quotas: [originQuota(originNow - 1)],
  }), originNow), {
    origin: null,
    sourceLabel: null,
    accountText: null,
    localRisk: null,
  }, "expired local entry kept its source or fixed note");
  assert.deepEqual(islandOpencodeGoBadge(originAgent({
    id: "opencodego:manual-a", account: "本地估算",
    quotas: [originQuota(originNow - 1)],
  }), originNow), {
    origin: null,
    sourceLabel: null,
    accountText: "备注「本地估算」",
    localRisk: null,
  }, "expired official same-name note was dropped or labeled as source");
  assert.deepEqual(islandOpencodeGoBadge(originAgent({
    status: "usage", account: "本地估算",
  }), originNow), {
    origin: null,
    sourceLabel: null,
    accountText: null,
    localRisk: null,
  }, "usage placeholder kept a source label");
  assert.equal(islandOpencodeGoBadge({
    source: "minimax", id: "minimax:local", account: "本地估算",
    quotas: [originQuota()],
  }, originNow).sourceLabel, null,
  "minimax:local was labeled as OpenCode Go provenance");
  assert.equal(islandOpencodeGoBadge(originAgent({
    id: "opencodego", account: "本地估算",
  }), originNow).sourceLabel, null,
  "invalid OpenCode Go id produced a source label");
  assert.equal(islandOpencodeGoBadge(originAgent({
    quotas: [], balance: { amount: 10, currency: "USD" },
  }), originNow).sourceLabel, null,
  "balance-only OpenCode Go entry produced a source label");

  // Order page state: prune and schedule with one now, never let a late first
  // frame overwrite a push, and keep row identity after all windows expire.
  const partialUsage = {
    ts: 100,
    agents: [originAgent({
      id: "opencodego:local", plan: "Go",
      quotas: [
        originQuota(originNow + 100, 44),
        originQuota(originNow - 1, 10),
      ],
    })],
  };
  const partialState = syncAgentUsageState(partialUsage, originNow);
  assert.equal(partialState.delay, 100);
  assert.equal(partialState.now, originNow);
  assert.equal(partialState.usage.agents[0].quotas.length, 1,
    "partial expiry did not keep the still-valid window");
  assert.equal(partialState.usage.agents[0].plan, "Go");
  assert.equal(partialState.usage.agents[0].account, "本地估算",
    "partial expiry dropped the row account");
  assert.equal(islandOpencodeGoBadge(partialState.usage.agents[0], partialState.now).sourceLabel,
    "本地估算", "partial expiry dropped the still-current source");

  const expiredOrderAgent = originAgent({
    id: "opencodego:manual-a", account: "本地估算", plan: "Pro",
    quotas: [originQuota(originNow - 1, 81)],
  });
  const allExpired = syncAgentUsageState({
    ts: 101, agents: [expiredOrderAgent],
  }, originNow);
  assert.equal(allExpired.usage.agents.length, 1,
    "all windows expired removed the order row");
  assert.equal(allExpired.usage.agents[0].id, "opencodego:manual-a",
    "expiry changed the stable order identity");
  assert.equal(allExpired.usage.agents[0].plan, "Pro");
  assert.deepEqual(allExpired.usage.agents[0].quotas, []);
  assert.equal(allExpired.delay, null);
  assert.equal(
    islandOpencodeGoBadge(allExpired.usage.agents[0], allExpired.now).sourceLabel,
    null,
    "all-expired row kept a current source label"
  );
  assert.equal(
    islandOpencodeGoBadge(allExpired.usage.agents[0], allExpired.now).accountText,
    "备注「本地估算」",
    "all-expired official same-name note was lost"
  );
  assert.equal(
    orderHudAgents(allExpired.usage.agents, ["opencodego"])[0].id,
    "opencodego:manual-a",
    "legacy source order lost the expired row's stable id"
  );

  assert.equal(syncAgentUsageState({
    ts: 102,
    agents: [originAgent({
      quotas: [originQuota(originNow + QUOTA_TIMER_MAX_MS + 1000)],
    })],
  }, originNow).delay, QUOTA_TIMER_MAX_MS,
  "long expiry was not capped for the one-shot timer");
  assert.equal(syncAgentUsageState({
    ts: 103,
    agents: [originAgent({ quotas: [originQuota(originNow)] })],
  }, originNow).usage.agents[0].quotas.length, 0,
  "same-now boundary window was not expired");
  const beforeOrderBoundary = syncAgentUsageState({
    ts: 104,
    agents: [originAgent({ quotas: [originQuota(originNow + 100)] })],
  }, originNow);
  assert.equal(
    advanceAgentUsageState(beforeOrderBoundary, originNow + 100).usage.agents[0].quotas.length,
    0,
    "timer/visibility advance missed the reset boundary"
  );

  const emptyOrderState = syncAgentUsageState(null, originNow);
  const snapshotUsage = {
    ts: 200, agents: [originAgent({ id: "opencodego:local" })],
  };
  const firstFrame = acceptAgentUsageSnapshot(emptyOrderState, snapshotUsage, originNow);
  assert.equal(firstFrame.usage.agents[0].id, "opencodego:local");
  const pushedUsage = {
    ts: 201,
    agents: [originAgent({ id: "opencodego:manual-a", account: "推送账号" })],
  };
  const pushedState = syncAgentUsageState(pushedUsage, originNow + 5);
  const lateSnapshot = acceptAgentUsageSnapshot(pushedState, snapshotUsage, originNow + 10);
  assert.equal(lateSnapshot.usage, pushedState.usage,
    "late first frame overwrote an already-arrived push");
  assert.equal(lateSnapshot.now, pushedState.now);
  assert.equal(lateSnapshot.usage.agents[0].id, "opencodego:manual-a");
  const fastForwardState = syncAgentUsageState({
    ts: 202,
    agents: [originAgent({
      quotas: [originQuota(originNow + 18_000)],
    })],
  }, originNow);
  assert.equal(
    agentUsageTimerDelay(fastForwardState, originNow + 20_000),
    0,
    "effect scheduling did not rebase an already-expired timer deadline"
  );
  assert.equal(agentUsageTimerDelay(fastForwardState, originNow), 18_000);
  assert.equal(agentUsageTimerDelay({
    now: originNow, delay: QUOTA_TIMER_MAX_MS,
  }, originNow - 1), QUOTA_TIMER_MAX_MS,
  "rebase lost the long-delay cap");
  assert.equal(agentUsageTimerDelay({ now: originNow, delay: null }, originNow), null);

  // Save receipt merge: edits made after send win, including a reversion to
  // the pre-send value; untouched fields accept backend normalization.
  assert.deepEqual(mergeSavedDraft(
    { order: ["B", "A"], theme: "normalized", serverOnly: 1 },
    { order: ["B", "MM", "A"], theme: "sent-old", draftOnly: "x" },
    new Set(["order"])
  ), {
    order: ["B", "MM", "A"],
    theme: "normalized",
    serverOnly: 1,
    draftOnly: "x",
  }, "save receipt merge lost an after-send edit or blocked backend normalization");
  assert.deepEqual(mergeSavedDraft(
    { order: ["B", "A"] },
    { order: ["A", "B"] },
    new Set(["order"])
  ).order, ["A", "B"],
  "after-send reversion was overwritten by the save receipt");
  assert.deepEqual(mergeSavedDraft(
    { a: "server-a", b: "server-b" },
    { a: "sent-a", b: "latest-b" },
    new Set(["b"])
  ), { a: "server-a", b: "latest-b" },
  "different-key merge mixed sent and latest values");

  // Local 25% must beat a 79% entry whose manual credential ID is missing/invalid.
  const invalidManual = {
    ...plan(undefined, { hour5: 79 }),
    label: "本地估算",
    message: "本地估算",
  };
  const localFallback = providerQuotaFrom("opencodego", [invalidManual, plan("local", { hour5: 25 })]);
  assert.equal(localFallback.opencodeOrigin, "local");
  assert.equal(localFallback.localEstimate, true);
  assert.equal(localFallback.remainingPct, 75);
  assert.equal(providerQuotaFrom("opencodego", [invalidManual]), null);
  assert.equal(preferredPlanEntry("opencodego", [invalidManual]), undefined);
  for (const invalidId of ["", "   ", " local", "local ", " key ", 7, null, undefined]) {
    const bad = { ...plan(invalidId, { hour5: 79 }), label: "本地估算" };
    const selected = providerQuotaFrom("opencodego", [bad, plan("local", { hour5: 25 })]);
    assert.equal(selected.opencodeOrigin, "local");
    assert.equal(selected.remainingPct, 75);
    assert.equal(preferredPlanEntry("opencodego", [bad]), undefined);
  }

  // First valid manual account wins; local is only a fallback and windows
  // can never be combined across accounts.
  const officialFirst = providerQuotaFrom("opencodego", [
    plan("local", { hour5: 25 }),
    plan("manual-a", { hour5: 79 }),
  ]);
  assert.equal(officialFirst.opencodeOrigin, "official");
  assert.equal(officialFirst.remainingPct, 21);
  const manualA = plan("account-a", { hour5: 10 });
  const manualB = plan("account-b", { weekly: 20, monthly: 30 });
  const selectedManual = preferredPlanEntry("opencodego", [manualA, manualB]);
  assert.equal(selectedManual.credentialId, "account-a");
  assert.deepEqual(selectedManual.windows.map(w => w.key), ["hour5"]);
  const selectedManualQuota = providerQuotaFrom("opencodego", [manualA, manualB]);
  assert.equal(selectedManualQuota.window, "hour5");
  assert.equal(selectedManualQuota.monthly, null);
  const skippedManual = preferredPlanEntry("opencodego", [
    plan(" bad ", { hour5: 79 }),
    plan("manual-b", { weekly: 50 }),
    plan("local", { hour5: 25 }),
  ]);
  assert.equal(skippedManual.credentialId, "manual-b");

  // No qualified reading, invalid percentages and pending/error rows do not
  // produce a quota; valid 0/100 readings remain usable.
  assert.equal(providerQuotaFrom("opencodego", [
    plan("local", { hour5: NaN, weekly: 101, monthly: -1 }),
    plan("", { hour5: 79 }),
  ]), null);
  const edge = providerQuotaFrom("opencodego", [
    plan("manual-edge", { hour5: 0, weekly: 100, monthly: 0 }),
  ]);
  assert.equal(edge.opencodeOrigin, "official");
  assert.equal(edge.window, "weekly");
  assert.equal(edge.remainingPct, 0);
  assert.equal(edge.hour5.remainingPct, 100);
  assert.equal(edge.monthly.remainingPct, 100);
  assert.equal(providerQuotaFrom("opencodego", [
    plan("local", { hour5: 25 }, "pending"),
  ]), null);
  assert.equal(providerQuotaFrom("opencodego", [
    plan("manual", { hour5: 25 }, "error"),
  ]), null);

  // The 5.5s startup dedupe must not treat an OpenCode cache with untrusted
  // provenance as complete; MiniMax keeps its existing source-agnostic rule.
  assert.equal(hasValidPercentageQuota("opencodego", [
    plan("local", { hour5: 0 }),
    plan("manual", { weekly: 100 }),
  ]), true);
  assert.equal(hasValidPercentageQuota("opencodego", [
    plan("", { hour5: 79 }),
  ]), false);
  assert.equal(hasValidPercentageQuota("opencodego", [
    plan("local", { hour5: 25 }),
    plan(undefined, { hour5: 79 }),
  ]), false);
  assert.equal(hasValidPercentageQuota("opencodego", [
    plan("local", { hour5: 101 }),
  ]), false);
  assert.equal(hasValidPercentageQuota("opencodego", [
    plan("local", { hour5: 25 }, "pending"),
  ]), false);
  assert.equal(hasValidPercentageQuota("opencodego", []), false);
  assert.equal(hasValidPercentageQuota("minimax", [
    plan(undefined, { interval: 0 }),
  ]), true);
  assert.equal(hasValidPercentageQuota("minimax", [
    plan("anything", { interval: 100 }),
  ]), true);
  const minimaxCompat = providerQuotaFrom("minimax", [
    plan("local", { interval: 10 }),
    plan("manual-mini", { weekly: 20 }),
  ]);
  assert.equal(minimaxCompat.window, "weekly");
  assert.equal(minimaxCompat.remainingPct, 80);
  assert.equal(minimaxCompat.localEstimate, false);

  const quotaNow = 1_000_000;
  const quotaWindow = (key, usedPercent, resetsAt) => ({
    key, usedPercent,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  });
  const quotaEntry = (credentialId, windows, status = "ok") => ({
    credentialId, status, windows,
  });
  assert.equal(isExpiredProviderQuotaWindow("opencodego", quotaNow - 1, quotaNow), true);
  assert.equal(isExpiredProviderQuotaWindow("opencodego", quotaNow, quotaNow), true);
  assert.equal(isExpiredProviderQuotaWindow("opencodego", quotaNow + 1, quotaNow), false);
  for (const resetAt of [null, undefined, NaN, Infinity]) {
    assert.equal(isExpiredProviderQuotaWindow("opencodego", resetAt, quotaNow), false,
      "Undated or non-finite OpenCode Go reset expired");
  }
  const expiredOfficial = quotaEntry("manual-a", [
    quotaWindow("weekly", 98, quotaNow - 1),
  ]);
  const nextOfficial = quotaEntry("manual-b", [
    quotaWindow("weekly", 50, quotaNow + 2),
  ]);
  const currentLocal = quotaEntry("local", [
    quotaWindow("hour5", 25, quotaNow + 1),
  ]);
  const expiredLocal = quotaEntry("local", [
    quotaWindow("hour5", 25, quotaNow),
  ]);

  // Expired official weekly (2% left) must not outrank the valid local 75%.
  const expiredToLocal = providerQuotaFrom(
    "opencodego", [expiredOfficial, currentLocal], quotaNow
  );
  assert.equal(expiredToLocal.opencodeOrigin, "local");
  assert.equal(expiredToLocal.remainingPct, 75);
  // Official -> next official -> local -> empty.
  assert.equal(preferredPlanEntry(
    "opencodego", [expiredOfficial, nextOfficial, currentLocal], quotaNow
  ).credentialId, "manual-b");
  assert.equal(providerQuotaFrom(
    "opencodego", [expiredOfficial, currentLocal], quotaNow
  ).opencodeOrigin, "local");
  assert.equal(providerQuotaFrom(
    "opencodego", [expiredOfficial, expiredLocal], quotaNow
  ), null);
  // One current official window keeps the official source and never borrows
  // a local/other account window; expired windows are removed per window.
  const mixedOfficial = providerQuotaFrom("opencodego", [
    quotaEntry("manual-a", [
      quotaWindow("weekly", 98, quotaNow - 1),
      quotaWindow("hour5", 90, quotaNow + 1),
    ]),
    currentLocal,
  ], quotaNow);
  assert.equal(mixedOfficial.opencodeOrigin, "official");
  assert.equal(mixedOfficial.window, "hour5");
  assert.equal(mixedOfficial.remainingPct, 10);
  assert.equal(mixedOfficial.monthly, null);
  assert.equal(providerQuotaFrom(
    "opencodego", [quotaEntry("local", [quotaWindow("monthly", 80, quotaNow - 1)])], quotaNow
  ), null);
  // Missing/non-finite reset times remain usable.
  assert.equal(providerQuotaFrom(
    "opencodego", [quotaEntry("local", [quotaWindow("hour5", 25)])], quotaNow
  ).remainingPct, 75);
  // MiniMax now expires stale interval/weekly windows; missing reset time
  // still stays usable and account priority is unchanged.
  assert.equal(providerQuotaFrom(
    "minimax", [quotaEntry("local", [quotaWindow("interval", 25, quotaNow - 1)])], quotaNow
  ), null);
  assert.equal(providerQuotaFrom(
    "minimax", [quotaEntry("local", [quotaWindow("interval", 25)])], quotaNow
  ).remainingPct, 75);
  const minimaxPartial = providerQuotaFrom("minimax", [
    quotaEntry("local", [
      quotaWindow("interval", 94, quotaNow - 1),
      quotaWindow("weekly", 12, quotaNow + 1),
    ]),
  ], quotaNow);
  assert.equal(minimaxPartial.window, "weekly");
  assert.equal(minimaxPartial.remainingPct, 88);
  assert.equal(minimaxPartial.hour5, null);
  assert.equal(providerQuotaFrom("minimax", [
    quotaEntry("local", [
      quotaWindow("interval", 25, quotaNow + 1),
      quotaWindow("weekly", 50, quotaNow - 1),
    ]),
  ], quotaNow).remainingPct, 75);
  assert.equal(preferredPlanEntry("minimax", [
    quotaEntry("local", [quotaWindow("interval", 10, quotaNow + 1)]),
    quotaEntry("manual-mini", [quotaWindow("weekly", 20, quotaNow + 1)]),
  ], quotaNow).credentialId, "manual-mini");
  const minimaxNextManual = preferredPlanEntry("minimax", [
    quotaEntry("manual-a", [quotaWindow("interval", 94, quotaNow - 1)]),
    quotaEntry("manual-b", [quotaWindow("weekly", 12, quotaNow + 1)]),
  ], quotaNow);
  assert.equal(minimaxNextManual.credentialId, "manual-b");
  assert.deepEqual(minimaxNextManual.windows.map(w => w.key), ["weekly"]);
  const minimaxManualA = providerQuotaFrom("minimax", [
    quotaEntry("manual-a", [quotaWindow("interval", 10, quotaNow + 1)]),
    quotaEntry("manual-b", [quotaWindow("weekly", 20, quotaNow + 1)]),
  ], quotaNow);
  assert.equal(minimaxManualA.window, "hour5");
  assert.equal(minimaxManualA.monthly, null);
  assert.equal(nextProviderQuotaResetAt("minimax", [
    quotaEntry("local", [
      quotaWindow("interval", 94, quotaNow - 1),
      quotaWindow("weekly", 12, quotaNow + 1),
    ]),
  ], quotaNow), quotaNow + 1);
  const unlimitedWindow = {
    key: MINIMAX_WEEKLY_UNLIMITED_KEY, title: "本周",
  };
  const unavailableWindow = {
    key: MINIMAX_UNAVAILABLE_KEY, title: "MiniMax",
  };
  const miniUnlimitedManual = quotaEntry("manual-mini", [unlimitedWindow]);
  const miniUnavailableManual = quotaEntry("manual-placeholder", [unavailableWindow]);
  const miniNumericLocal = quotaEntry("local", [
    quotaWindow("interval", 30, quotaNow + 5),
  ]);
  const miniNumericWithUnlimited = quotaEntry("local", [
    quotaWindow("interval", 30, quotaNow + 5),
    unlimitedWindow,
  ]);
  assert.equal(preferredPlanEntry(
    "minimax", [miniUnlimitedManual, miniNumericLocal], quotaNow
  ).credentialId, "local");
  assert.equal(preferredPlanEntry(
    "minimax", [
      quotaEntry("manual-numeric", [quotaWindow("weekly", 20, quotaNow + 5)]),
      quotaEntry("local", [unlimitedWindow]),
    ], quotaNow
  ).credentialId, "manual-numeric");
  assert.equal(preferredPlanEntry(
    "minimax", [miniUnavailableManual, quotaEntry("local", [unlimitedWindow])], quotaNow
  ).credentialId, "local");
  assert.equal(preferredPlanEntry(
    "minimax", [miniUnlimitedManual, quotaEntry("local", [unlimitedWindow])], quotaNow
  ).credentialId, "manual-mini");
  assert.deepEqual(
    preferredPlanEntry("minimax", [miniNumericWithUnlimited], quotaNow).windows.map(w => w.key),
    ["interval", MINIMAX_WEEKLY_UNLIMITED_KEY]
  );
  assert.equal(preferredPlanEntry(
    "minimax", [miniUnavailableManual], quotaNow
  ), undefined);

  const unlimitedOnly = providerQuotaFrom("minimax", [miniUnlimitedManual], quotaNow);
  assert.equal(unlimitedOnly.remainingPct, null);
  assert.equal(unlimitedOnly.window, "weekly");
  assert.equal(unlimitedOnly.weeklyUnlimited, true);
  assert.equal(unlimitedOnly.hour5, null);
  const numericAndUnlimited = providerQuotaFrom("minimax", [miniNumericWithUnlimited], quotaNow);
  assert.equal(numericAndUnlimited.remainingPct, 70);
  assert.equal(numericAndUnlimited.window, "hour5");
  assert.equal(numericAndUnlimited.weeklyUnlimited, true);
  assert.equal(numericAndUnlimited.hour5.remainingPct, 70);
  assert.equal(providerQuotaFrom("minimax", [miniUnavailableManual], quotaNow), null);
  assert.equal(nextProviderQuotaResetAt(
    "minimax", [miniNumericWithUnlimited], quotaNow
  ), quotaNow + 5);
  assert.equal(nextProviderQuotaResetAt("minimax", [miniUnlimitedManual], quotaNow), null);

  // Synthetic non-numeric results are current successful readings, not query
  // failures, and do not let expired numeric windows skip startup dedupe.
  assert.equal(hasValidPercentageQuota("minimax", [miniUnlimitedManual], quotaNow), true);
  assert.equal(hasValidPercentageQuota("minimax", [miniUnavailableManual], quotaNow), true);
  assert.equal(hasValidPercentageQuota("minimax", [miniNumericWithUnlimited], quotaNow), true);
  assert.equal(hasValidPercentageQuota("minimax", [
    quotaEntry("local", [
      quotaWindow("interval", 30, quotaNow - 1),
      unlimitedWindow,
    ]),
  ], quotaNow), false);
  assert(!providerRefreshFailed(
    [miniUnlimitedManual], true, "minimax", quotaNow
  ));
  assert(!providerRefreshFailed(
    [miniUnavailableManual], true, "minimax", quotaNow
  ));
  assert(!providerRefreshFailed(
    [miniNumericWithUnlimited], true, "minimax", quotaNow
  ));
  assert(providerRefreshFailed(
    [quotaEntry("local", [quotaWindow("interval", 30, quotaNow - 1)])],
    true, "minimax", quotaNow
  ));
  assert.equal(summaryQuotaHasContent({
    metrics: [], empty: "暂无额度数据", weeklyUnlimited: true,
  }), true);
  assert.equal(summaryQuotaShowsEmpty({
    metrics: [], empty: "暂无额度数据", weeklyUnlimited: true,
  }), false);
  assert.equal(summaryQuotaShowsEmpty({
    metrics: [], empty: "暂无额度数据",
  }), true);
  const metricWindows = percentageQuotaWindows(quotaEntry("local", [
    quotaWindow("interval", 30, quotaNow + 5),
    { key: MINIMAX_WEEKLY_UNLIMITED_KEY, title: "本周", usedPercent: 0 },
    { key: MINIMAX_UNAVAILABLE_KEY, title: "MiniMax", usedPercent: 100 },
    quotaWindow("weekly", 20, quotaNow + 5),
  ]));
  assert.deepEqual(metricWindows.map(w => w.key), ["interval", "weekly"]);
  assert.deepEqual(metricWindows.map(w => w.usedPercent), [30, 20]);
  const expiryQuota = (key, resetAt) => ({
    key, labelZh: key, labelEn: key, usedPct: 6, resetAt,
  });
  const expiryAgent = (id, source, quotas) => ({
    id, source, account: `${id}-account`, plan: "Plan",
    status: undefined, quotas,
  });
  const expiryUsage = {
    ts: 1,
    agents: [
      expiryAgent("opencodego", "opencodego", [
        expiryQuota("hour5", 999),
        expiryQuota("weekly", 2000),
        expiryQuota("hour5", null),
      ]),
      expiryAgent("minimax:c2", "minimax", [
        expiryQuota("weekly", 999),
        expiryQuota("interval", 1000),
      ]),
      expiryAgent("codex", "codex", [expiryQuota("hour5", 999)]),
      expiryAgent("minimax:c3", "minimax", [expiryQuota("weekly", null)]),
    ],
  };
  const expiryBefore = JSON.stringify(expiryUsage);
  const expiryPruned = pruneExpiredQuotaUsage(expiryUsage, 1000);
  assert.equal(JSON.stringify(expiryUsage), expiryBefore,
    "quota expiry mutated its input snapshot");
  assert.notEqual(expiryPruned, expiryUsage);
  assert.equal(expiryPruned.agents.length, 4);
  assert.deepEqual(
    expiryPruned.agents[0].quotas.map(q => q.key),
    ["weekly", "hour5"]
  );
  assert.deepEqual(expiryPruned.agents[1].quotas, []);
  assert.equal(expiryPruned.agents[1].source, "minimax");
  assert.equal(expiryPruned.agents[1].account, "minimax:c2-account");
  assert.equal(expiryPruned.agents[1].plan, "Plan");
  assert.deepEqual(
    expiryPruned.agents[2].quotas.map(q => q.key),
    ["hour5"],
    "non-target source lost its expired window"
  );
  assert.deepEqual(
    expiryPruned.agents[3].quotas.map(q => q.key),
    ["weekly"],
    "undated valid window was removed"
  );
  assert.equal(isExpiredQuotaWindow(999, 1000), true);
  assert.equal(isExpiredQuotaWindow(1000, 1000), true,
    "reset boundary was not treated as expired");
  assert.equal(isExpiredQuotaWindow(1001, 1000), false);
  for (const undated of [null, undefined, NaN, Infinity]) {
    assert.equal(isExpiredQuotaWindow(undated, 1000), false,
      "undated/invalid reset was treated as expired");
  }
  assert.equal(nextQuotaExpiryAt(expiryPruned, 1000), 2000);
  assert.equal(nextQuotaExpiryDelay(expiryPruned, 1000), 1000);
  const replayUsage = pruneExpiredQuotaUsage(expiryPruned, 2000);
  assert.deepEqual(replayUsage.agents[0].quotas.map(q => q.key), ["hour5"]);
  assert.equal(replayUsage.agents.length, 4);
  const recoveredUsage = pruneExpiredQuotaUsage({
    ts: 2,
    agents: [expiryAgent("minimax", "minimax", [
      expiryQuota("weekly", 3000),
    ])],
  }, 2500);
  assert.deepEqual(recoveredUsage.agents[0].quotas.map(q => q.key), ["weekly"]);
  const longDelay = nextQuotaExpiryDelay({
    ts: 3,
    agents: [expiryAgent("opencodego", "opencodego", [
      expiryQuota("weekly", 1000 + QUOTA_TIMER_MAX_MS + 1000),
    ])],
  }, 1000);
  assert.equal(longDelay, QUOTA_TIMER_MAX_MS);
  const boundaryUsage = {
    ts: 4,
    agents: [expiryAgent("minimax", "minimax", [
      expiryQuota("interval", 1001),
    ])],
  };
  const beforeBoundary = syncQuotaExpiry(boundaryUsage, 1000);
  assert.equal(beforeBoundary.changed, false);
  assert.equal(beforeBoundary.delay, 1);
  const atBoundary = syncQuotaExpiry(boundaryUsage, 1001);
  assert.equal(atBoundary.changed, true,
    "same-now cleanup missed the reset boundary");
  assert.deepEqual(atBoundary.usage.agents[0].quotas, []);
  assert.equal(atBoundary.delay, null);
  assert.equal(isResetOnlyQuotaAgent({
    source: "minimax", status: undefined, quotas: [],
  }), true);
  assert.equal(isResetOnlyQuotaAgent({
    source: "minimax", status: "unavailable", quotas: [],
  }), false);
  assert.equal(isResetOnlyQuotaAgent({
    source: "minimax", status: "usage", quotas: [],
  }), false);
  assert.equal(isResetOnlyQuotaAgent({
    source: "codex", status: undefined, quotas: [],
  }), false);
  assert.equal(isResetOnlyQuotaAgent({
    source: "opencodego", status: undefined, quotas: [],
    balance: { amount: 1, currency: "USD" },
  }), false);
  const hudA = { id: "minimax:a", source: "minimax", account: "账号甲" };
  const hudB = { id: "minimax:b", source: "minimax", account: "账号乙" };
  assert.equal(findHudAgent([hudA, hudB], "minimax:a", "minimax").account, "账号甲");
  assert.equal(findHudAgent([hudA, hudB], "minimax:b", "minimax").account, "账号乙");
  assert.equal(findHudAgent([hudB, hudA], "minimax:b", "minimax").account, "账号乙",
    "reorder changed the selected HUD account");
  assert.equal(findHudAgent([hudA, hudB], "minimax:a", "opencodego"), null,
    "id was selected across the wrong source");
  assert.equal(findHudAgent([hudA], "minimax:b", "minimax"), null,
    "removed HUD account still resolved");
  assert.equal(findHudAgent([
    { source: "minimax", account: "旧甲" },
    { source: "minimax", account: "旧乙" },
  ], "minimax", "minimax"), null,
  "legacy multi-account data guessed the first row");
  assert.equal(findHudAgent([
    { source: "minimax", account: "旧单条" },
  ], "minimax", "minimax").account, "旧单条");
  assert.equal(findHudAgent([
    { source: "minimax", account: "旧单条" },
  ], undefined, "minimax").account, "旧单条",
  "legacy single-card event without id did not fall back to source");
  assert.equal(findHudAgent([hudA, hudB], undefined, "minimax"), null,
    "legacy event without id guessed among multiple accounts");
  assert.equal(hudAgentKey({ source: "minimax" }), "minimax");
  assert.equal(hudAgentKey(hudB), "minimax:b");
  assert.equal(hudAgentKey({ id: 123, source: "minimax" }), "minimax",
    "non-string id did not fall back to the legacy source key");
  const nonStringSingle = { id: 123, source: "minimax", account: "旧单条" };
  assert.equal(
    findHudAgent([nonStringSingle], undefined, "minimax"),
    nonStringSingle,
    "non-string id was not treated as legacy single-account data"
  );
  assert.equal(
    findHudAgent([
      { id: 123, source: "minimax" },
      { id: 456, source: "minimax" },
    ], undefined, "minimax"),
    null,
    "non-string ids guessed among multiple same-source accounts"
  );
  assert.equal(
    findHudAgent([{ source: "minimax", id: "minimax:a" }], 123, "minimax"),
    null,
    "non-string lookup id silently opened another account"
  );
  assert.equal(
    findHudAgent([{ source: "minimax" }], 123, "minimax"),
    null,
    "non-string lookup id fell back to the only source account"
  );
  assert.equal(
    findHudAgent([{ source: "minimax" }], "   ", "minimax"),
    null,
    "blank lookup id fell back to the only source account"
  );
  assert.doesNotThrow(
    () => orderHudAgents(
      [{ id: 123, source: "minimax" }, { id: "minimax:b", source: "minimax" }],
      ["minimax"]
    ),
    "ordering crashed on a non-string agent id"
  );
  assert.equal(hasMultipleHudAccounts([hudA, hudB], "minimax"), true);
  assert.equal(hasMultipleHudAccounts([hudA], "minimax"), false);
  const legacyOrder = ["minimax", "codex", "opencodego", "minimax:c2"];
  const orderData = [
    { id: "codex", source: "codex" },
    { id: "opencodego:local", source: "opencodego" },
    { id: "minimax:c2", source: "minimax" },
    { id: "minimax:c1", source: "minimax" },
  ];
  assert.deepEqual(
    orderHudAgents(orderData, legacyOrder).map(a => a.id),
    ["minimax:c1", "codex", "opencodego:local", "minimax:c2"],
    "legacy bare source order did not migrate to the first account"
  );
  assert.deepEqual(
    orderHudAgents(orderData, ["minimax", "minimax:c2"]).map(a => a.id),
    ["minimax:c1", "minimax:c2", "codex", "opencodego:local"],
    "exact id did not outrank the legacy bare source"
  );
  assert.deepEqual(
    orderHudAgents(orderData, ["minimax"]).map(a => a.id),
    ["minimax:c2", "codex", "opencodego:local", "minimax:c1"],
    "legacy bare source ranked more than one account"
  );
  assert.deepEqual(
    orderHudAgents(orderData, []).map(a => a.id),
    orderData.map(a => a.id),
    "empty order did not preserve data order"
  );
  assert.deepEqual(
    orderHudAgents(orderData, ["zai"]).map(a => a.id),
    orderData.map(a => a.id),
    "unknown source key changed other sources"
  );
  const moveIds = (items) => items.map((item) => item.id);

  // 缺席账号仍在原槽：移动可见账号不能把 MiniMax 从第二位抹掉。
  const moveFullAgents = [
    { id: "opencodego:manual", source: "opencodego", account: "Manual" },
    { id: "minimax:local", source: "minimax", account: "Local" },
    { id: "opencodego:local", source: "opencodego", account: "Local" },
    { id: "dsh", source: "dsh", account: "DSH" },
  ];
  const moveInitialOrder = moveIds(moveFullAgents);
  const moveVisible = orderHudAgents(
    moveFullAgents.filter((agent) => agent.id !== "minimax:local"),
    moveInitialOrder
  );
  assert.deepEqual(moveIds(moveVisible), [
    "opencodego:manual", "opencodego:local", "dsh",
  ]);
  const movedAbsent = moveHudAgentInOrder(moveVisible, moveInitialOrder, 0, 1);
  assert.equal(movedAbsent.ok, true, "move refused while MiniMax was absent");
  assert.deepEqual(movedAbsent.order, [
    "opencodego:local", "minimax:local", "opencodego:manual", "dsh",
  ]);
  assert.deepEqual(
    moveIds(orderHudAgents(moveFullAgents, movedAbsent.order)),
    ["opencodego:local", "minimax:local", "opencodego:manual", "dsh"],
    "restored MiniMax did not stay in the second slot"
  );

  // 头、中、尾多个未匹配项都留在原位，只交换可见账号的槽位。
  const moveGapAgents = [
    { id: "gap:a", source: "gap" },
    { id: "gap:b", source: "gap" },
  ];
  const moveGapOrder = [
    "unknown:head", "gap:a", "unknown:middle", "gap:b", "unknown:tail",
  ];
  const movedGap = moveHudAgentInOrder(moveGapAgents, moveGapOrder, 0, 1);
  assert.equal(movedGap.ok, true);
  assert.deepEqual(movedGap.order, [
    "unknown:head", "gap:b", "unknown:middle", "gap:a", "unknown:tail",
  ]);
  assert.deepEqual(moveIds(orderHudAgents(moveGapAgents, movedGap.order)), [
    "gap:b", "gap:a",
  ]);
  const moveAbsentFull = [
    { id: "absent:head", source: "absent" },
    { id: "visible:a", source: "visible" },
    { id: "absent:middle", source: "absent" },
    { id: "visible:b", source: "visible" },
    { id: "absent:tail", source: "absent" },
  ];
  const movedAbsentMulti = moveHudAgentInOrder(
    [moveAbsentFull[1], moveAbsentFull[3]],
    moveIds(moveAbsentFull),
    0,
    1
  );
  assert.deepEqual(movedAbsentMulti.order, [
    "absent:head", "visible:b", "absent:middle", "visible:a", "absent:tail",
  ]);
  assert.deepEqual(
    moveIds(orderHudAgents(moveAbsentFull, movedAbsentMulti.order)),
    ["absent:head", "visible:b", "absent:middle", "visible:a", "absent:tail"],
    "multiple restored absent accounts did not stay in their slots"
  );

  // 旧裸键命中后写成精确 id；无法匹配的旧裸键继续保留。
  const moveLegacyAgents = [
    { id: "minimax:c1", source: "minimax" },
    { id: "minimax:c2", source: "minimax" },
    { id: "opencodego:local", source: "opencodego" },
  ];
  const movedLegacyMatch = moveHudAgentInOrder(
    moveLegacyAgents,
    ["minimax", "minimax:c2", "opencodego:local"],
    0,
    1
  );
  assert.deepEqual(movedLegacyMatch.order, [
    "minimax:c2", "minimax:c1", "opencodego:local",
  ], "matched legacy bare slot was not rewritten as an exact id");
  const movedLegacyUnmatched = moveHudAgentInOrder(
    moveLegacyAgents.slice(0, 2),
    ["minimax", "minimax:c2", "minimax:c1"],
    1,
    -1
  );
  assert.deepEqual(movedLegacyUnmatched.order, [
    "minimax", "minimax:c1", "minimax:c2",
  ], "unmatched legacy bare slot was dropped or moved");
  const movedLegacyWhileAbsent = moveHudAgentInOrder(
    [{ id: "legacy:a", source: "legacy" }, { id: "legacy:b", source: "legacy" }],
    ["minimax", "legacy:a", "legacy:b"],
    0,
    1
  );
  assert.deepEqual(movedLegacyWhileAbsent.order, [
    "minimax", "legacy:b", "legacy:a",
  ], "temporarily unmatched legacy bare source was dropped");

  // 新账号按当前显示顺序追加；它也能越过旧槽。
  const moveNewAgents = [
    { id: "new:a", source: "new" },
    { id: "new:b", source: "new" },
    { id: "new:c", source: "new" },
    { id: "new:d", source: "new" },
  ];
  const movedNewDown = moveHudAgentInOrder(moveNewAgents, ["new:a", "new:b"], 0, 1);
  assert.deepEqual(movedNewDown.order, [
    "new:b", "new:a", "new:c", "new:d",
  ], "new accounts were not appended in display order");
  const movedNewUp = moveHudAgentInOrder(moveNewAgents, ["new:a", "new:b"], 2, -1);
  assert.deepEqual(movedNewUp.order, [
    "new:a", "new:c", "new:b", "new:d",
  ], "new account could not move past an old slot");
  assert.deepEqual(moveIds(orderHudAgents(moveNewAgents, movedNewUp.order)), [
    "new:a", "new:c", "new:b", "new:d",
  ]);

  // trim / 去空 / 去重后按 Rust 口径写入。
  const moveDirtyAgents = [
    { id: "dirty:a", source: "dirty" },
    { id: "dirty:b", source: "dirty" },
    { id: "dirty:c", source: "dirty" },
  ];
  const movedDirty = moveHudAgentInOrder(
    moveDirtyAgents,
    ["", " ", "dirty:a", " dirty:a ", "dirty:b", "dirty:a"],
    2,
    -1
  );
  assert.deepEqual(movedDirty.order, [
    "dirty:a", "dirty:c", "dirty:b",
  ], "empty/duplicate order entries were not normalized");

  // 64 项已有项完整保留；多余的新增尾部可省略时只省略它。
  const moveLimitOld = [
    ...Array.from({ length: 62 }, (_, i) => `unknown:${i}`),
    "limit:a", "limit:b",
  ];
  const moveLimitAgents = [
    { id: "limit:a", source: "limit" },
    { id: "limit:b", source: "limit" },
    { id: "limit:c", source: "limit" },
  ];
  const movedLimitDrop = moveHudAgentInOrder(moveLimitAgents, moveLimitOld, 0, 1);
  assert.equal(movedLimitDrop.ok, true);
  assert.equal(movedLimitDrop.order.length, 64);
  assert.ok(moveLimitOld.every((id) => movedLimitDrop.order.includes(id)),
    "64 existing order items were not preserved");
  assert.ok(!movedLimitDrop.order.includes("limit:c"),
    "unneeded appended tail was kept past the 64-item limit");
  assert.deepEqual(moveIds(orderHudAgents(moveLimitAgents, movedLimitDrop.order)), [
    "limit:b", "limit:a", "limit:c",
  ]);

  // 移动新账号越过旧槽后已经无法只省略尾部：必须提示而不是截断原项。
  const movedLimitUp = moveHudAgentInOrder(moveLimitAgents, moveLimitOld, 2, -1);
  assert.equal(movedLimitUp.ok, false,
    "lossy move past the 64-item limit was silently truncated");
  assert.ok(movedLimitUp.reason.includes("64"));
  assert.ok(movedLimitUp.reason.includes("恢复默认顺序"));
  assert.ok(!/重放|槽位|新增尾部/.test(movedLimitUp.reason),
    "limit prompt exposed internal sorting jargon");
  assert.equal("order" in movedLimitUp, false);

  // 原始配置本身超过 64 个不同项时也不静默截断。
  const movedOverflowOrder = moveHudAgentInOrder(
    [{ id: "overflow:0", source: "overflow" }, { id: "overflow:1", source: "overflow" }],
    Array.from({ length: 65 }, (_, i) => `overflow:${i}`),
    0,
    1
  );
  assert.equal(movedOverflowOrder.ok, false);
  assert.ok(movedOverflowOrder.reason.includes("64"));

  // 可见账号缺少或重复 id 时不能安全写回。
  const movedMissingId = moveHudAgentInOrder(
    [{ id: "", source: "missing" }, { id: "missing:ok", source: "missing" }],
    ["missing:ok"],
    0,
    1
  );
  assert.equal(movedMissingId.ok, false);
  assert.equal("order" in movedMissingId, false);
  const movedDuplicateId = moveHudAgentInOrder(
    [{ id: "dup", source: "dup:a" }, { id: "dup", source: "dup:b" }],
    ["dup"],
    0,
    1
  );
  assert.equal(movedDuplicateId.ok, false);
  assert.equal("order" in movedDuplicateId, false);
  assert.ok(!movedDuplicateId.reason.includes("ID"),
    "duplicate prompt used internal ID jargon");

  // 重复/缺失 ID 的行不能与正常行共用 React key；后续合法推送能换回稳定 ID key。
  const duplicateRowKeys = hudAgentRowKeys([
    { id: "opencodego:local", source: "opencodego" },
    { id: "opencodego:local", source: "opencodego" },
    { id: "minimax:local", source: "minimax" },
  ]);
  assert.deepEqual(
    duplicateRowKeys.map((row) => row.issue),
    ["duplicate", "duplicate", null]
  );
  assert.equal(new Set(duplicateRowKeys.map((row) => row.key)).size, 3,
    "duplicate rows shared one React key");
  assert.notEqual(duplicateRowKeys[0].key, duplicateRowKeys[1].key);
  const resolvedRowKeys = hudAgentRowKeys([
    { id: "opencodego:manual", source: "opencodego" },
    { id: "opencodego:local", source: "opencodego" },
    { id: "minimax:local", source: "minimax" },
  ]);
  assert.deepEqual(resolvedRowKeys.map((row) => row.issue), [null, null, null]);
  assert.notEqual(resolvedRowKeys[1].key, duplicateRowKeys[0].key,
    "normal local row reused the old duplicate row key");
  assert.notEqual(resolvedRowKeys[1].key, duplicateRowKeys[1].key);
  const reorderedRowKeys = hudAgentRowKeys([
    { id: "opencodego:local", source: "opencodego" },
    { id: "opencodego:manual", source: "opencodego" },
    { id: "minimax:local", source: "minimax" },
  ]);
  assert.equal(reorderedRowKeys[0].key, resolvedRowKeys[1].key,
    "normal row key was tied to its page index");
  assert.equal(reorderedRowKeys[1].key, resolvedRowKeys[0].key);
  const missingRowKeys = hudAgentRowKeys([
    { source: "opencodego" },
    { id: "opencodego:local", source: "opencodego" },
  ]);
  assert.equal(missingRowKeys[0].issue, "missing");
  assert.notEqual(missingRowKeys[0].key, missingRowKeys[1].key);
  const missingOnlyRowKeys = hudAgentRowKeys([
    { source: "opencodego" },
    { source: "minimax" },
  ]);
  assert.equal(new Set(missingOnlyRowKeys.map((row) => row.key)).size, 2,
    "two missing-ID rows shared one React key");

  // 账号备注不参与排序身份。
  const movedByNotes = moveHudAgentInOrder(
    [{ id: "note:a", source: "note", account: "note:b" },
      { id: "note:b", source: "note", account: "note:a" }],
    ["note:a", "note:b"],
    0,
    1
  );
  assert.deepEqual(movedByNotes.order, ["note:b", "note:a"]);
  assert.equal(moveHudAgentInOrder([], ["note:a"], 0, 1).ok, false);

  assert.equal(nextProviderQuotaResetAt("opencodego", [
    quotaEntry("manual-a", [
      quotaWindow("hour5", 10, quotaNow + 50),
      quotaWindow("weekly", 20, quotaNow + 10),
    ]),
  ], quotaNow), quotaNow + 10);
  assert.equal(nextProviderQuotaResetAt(
    "opencodego", [expiredOfficial, currentLocal], quotaNow
  ), quotaNow + 1);
  assert.equal(nextProviderQuotaResetAt("opencodego", [
    quotaEntry("local", [quotaWindow("hour5", 25)]),
  ], quotaNow), null);
  assert.equal(nextProviderQuotaResetAt(
    "opencodego", [expiredOfficial, expiredLocal], quotaNow
  ), null);

  // A stale/expired cache must not skip the existing 5.5s startup retry.
  assert.equal(hasValidPercentageQuota("opencodego", [
    quotaEntry("local", [quotaWindow("hour5", 25, quotaNow + 1)]),
  ], quotaNow), true);
  assert.equal(hasValidPercentageQuota("opencodego", [
    quotaEntry("local", [quotaWindow("hour5", 25, quotaNow)]),
  ], quotaNow), false);
  assert.equal(hasValidPercentageQuota("opencodego", [
    quotaEntry("local", [
      quotaWindow("hour5", 25, quotaNow + 1),
      quotaWindow("weekly", 50, quotaNow - 1),
    ]),
  ], quotaNow), false);
  assert.equal(hasValidPercentageQuota("opencodego", [
    quotaEntry("local", [quotaWindow("hour5", 25)]),
  ], quotaNow), true);
  assert.equal(hasValidPercentageQuota("minimax", [
    quotaEntry("local", [quotaWindow("interval", 25, quotaNow - 1)]),
  ], quotaNow), false);
  assert.equal(hasValidPercentageQuota("minimax", [
    quotaEntry("local", [quotaWindow("interval", 25, quotaNow + 1)]),
  ], quotaNow), true);
  assert.equal(hasValidPercentageQuota("minimax", [
    quotaEntry("local", [
      quotaWindow("interval", 25, quotaNow + 1),
      quotaWindow("weekly", 50, quotaNow - 1),
    ]),
  ], quotaNow), false);
  assert(!providerRefreshFailed([], false));
  assert(!providerRefreshFailed([official], true));
  assert(providerRefreshFailed([plan("fuel", { fuel: 50 })], true, "longcat"));
  assert(!providerRefreshFailed([plan("both", { quota: 0, fuel: 50 })], true, "longcat"));
  assert(!providerRefreshFailed([plan("topup", { topup_credits: 0 })], true, "stepfun"));
  assert(providerRefreshFailed([official, plan("b", {}, "pending")], true));
  assert(providerRefreshFailed([official, plan("b", { credits: undefined })], true));
  assert(!providerRefreshFailed([plan("a", { credits: 0 })], true));
  assert(!providerRefreshFailed([{ ...plan("a", {}), balance: { amount: 0 } }], true));
  assert(!providerRefreshFailed([
    { ...plan("a", {}), balance: { amount: -2.5, currency: "CNY" } },
  ], true));
  const deepseekLive = (balance, windows = []) => ({
    ...plan("local", {}), windows, balance,
  });
  assert(!providerRefreshFailed(
    [deepseekLive({ amount: 0, currency: " CNY " })], true, "deepseek"
  ));
  assert(!providerRefreshFailed(
    [deepseekLive({ amount: -13.75, currency: "USD" })], true, "deepseek"
  ));
  assert(!providerRefreshFailed(
    [deepseekLive({ amount: 13.75, currency: "CNY", apiUnavailable: true })],
    true, "deepseek"
  ));
  for (const invalid of [
    deepseekLive({ amount: 13.75, currency: " " }),
    deepseekLive({ amount: 13.75, currency: "" }),
    deepseekLive({ amount: 13.75 }),
    deepseekLive({ amount: Number.NaN, currency: "CNY" }),
    deepseekLive({ amount: Number.POSITIVE_INFINITY, currency: "CNY" }),
  ]) {
    assert(providerRefreshFailed([invalid], true, "deepseek"),
      "Invalid DeepSeek live balance confirmed a refresh");
  }
  assert(providerRefreshFailed(
    [deepseekLive({ amount: 13.75, currency: " " })], false, "deepseek"
  ));
  assert(providerRefreshFailed(
    [deepseekLive(undefined, [{ key: "weekly", usedPercent: 20 }])],
    true, "deepseek"
  ));
  // Other providers keep the existing finite-balance shortcut.
  assert(!providerRefreshFailed(
    [deepseekLive({ amount: 13.75 })], true, "minimax"
  ));
  const grokNow = 10_000;
  const grokRefreshEntry = (windows, extras = {}) => ({
    credentialId: "grok", label: "Grok", status: "ok", updatedAt: 1, windows, ...extras,
  });
  const grokRefreshWindow = (usedPercent, resetsAt) => ({
    key: "weekly", title: "Weekly", usedPercent,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  });
  assert(providerRefreshFailed(
    [grokRefreshEntry([grokRefreshWindow(37, grokNow - 1)])], true, "grok", grokNow
  ));
  assert(providerRefreshFailed(
    [grokRefreshEntry([grokRefreshWindow(37, grokNow)])], true, "grok", grokNow
  ));
  assert(!providerRefreshFailed(
    [grokRefreshEntry([grokRefreshWindow(37, grokNow + 1)])], true, "grok", grokNow
  ));
  assert(!providerRefreshFailed(
    [grokRefreshEntry([grokRefreshWindow(37)])], true, "grok", grokNow
  ));
  assert(!providerRefreshFailed(
    [grokRefreshEntry([
      grokRefreshWindow(37, grokNow - 1),
      grokRefreshWindow(20, grokNow + 1),
    ])], true, "grok", grokNow
  ));
  assert(!providerRefreshFailed(
    [grokRefreshEntry([grokRefreshWindow(37, grokNow - 1)], {
      balance: { amount: 0, currency: "USD" },
    })], true, "grok", grokNow
  ));
  assert(!providerRefreshFailed(
    [grokRefreshEntry([grokRefreshWindow(37, grokNow - 1)])], true, "gemini", grokNow
  ));
  const grokAmountWindow = (used, resetsAt, extras = {}) => ({
    key: "monthly", title: "Monthly", used, unit: "$",
    ...(resetsAt === undefined ? {} : { resetsAt }), ...extras,
  });
  // Grok's legacy monthly bill has only a used-dollar reading: it confirms a
  // successful refresh without inventing a total or a percentage.
  assert(!providerRefreshFailed(
    [grokRefreshEntry([grokAmountWindow(3.25, grokNow + 1)])], true, "grok", grokNow
  ));
  assert(!providerRefreshFailed(
    [grokRefreshEntry([grokAmountWindow(0, undefined)])], true, "grok", grokNow
  ));
  assert(providerRefreshFailed(
    [grokRefreshEntry([grokAmountWindow(3.25, grokNow)])], true, "grok", grokNow
  ));
  assert(providerRefreshFailed(
    [grokRefreshEntry([grokAmountWindow(3.25, grokNow - 1)])], true, "grok", grokNow
  ));
  for (const invalid of [
    grokAmountWindow(3.25, grokNow + 1, { unit: "€" }),
    // A present-but-invalid percentage must not fall back to the amount path.
    grokAmountWindow(3.25, grokNow + 1, { usedPercent: 120 }),
    grokAmountWindow(3.25, grokNow + 1, { total: 0 }),
    grokAmountWindow(-0.01, grokNow + 1),
    grokAmountWindow(Number.NaN, grokNow + 1),
    grokAmountWindow(Number.POSITIVE_INFINITY, grokNow + 1),
    grokAmountWindow(undefined, grokNow + 1),
  ]) {
    assert(providerRefreshFailed(
      [grokRefreshEntry([invalid])], true, "grok", grokNow
    ), "Invalid Grok monthly amount confirmed a refresh");
  }
  assert(providerRefreshFailed(
    [grokRefreshEntry([grokAmountWindow(3.25, grokNow + 1)])], true, "gemini", grokNow
  ));
  const opencodeRefreshEntry = (windows) => ({
    credentialId: "manual", label: "OpenCode", status: "ok", updatedAt: 1, windows,
  });
  assert(providerRefreshFailed(
    [opencodeRefreshEntry([grokRefreshWindow(37, grokNow - 1)])],
    true, "opencodego", grokNow
  ));
  assert(providerRefreshFailed(
    [opencodeRefreshEntry([grokRefreshWindow(37, grokNow)])],
    true, "opencodego", grokNow
  ));
  assert(!providerRefreshFailed(
    [opencodeRefreshEntry([grokRefreshWindow(37, grokNow + 1)])],
    true, "opencodego", grokNow
  ));
  assert(!providerRefreshFailed(
    [opencodeRefreshEntry([grokRefreshWindow(37)])],
    true, "opencodego", grokNow
  ));
  assert(!providerRefreshFailed(
    [opencodeRefreshEntry([
      grokRefreshWindow(37, grokNow - 1),
      grokRefreshWindow(20, grokNow + 1),
    ])],
    true, "opencodego", grokNow
  ));
  const minimaxRefreshEntry = (windows) => ({
    credentialId: "local", label: "MiniMax", status: "ok", updatedAt: 1, windows,
  });
  const minimaxRefreshWindow = (usedPercent, resetsAt) => ({
    key: "interval", title: "5h", usedPercent,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  });
  assert(providerRefreshFailed(
    [minimaxRefreshEntry([minimaxRefreshWindow(94, grokNow - 1)])],
    true, "minimax", grokNow
  ));
  assert(providerRefreshFailed(
    [minimaxRefreshEntry([minimaxRefreshWindow(94, grokNow)])],
    true, "minimax", grokNow
  ));
  assert(!providerRefreshFailed(
    [minimaxRefreshEntry([minimaxRefreshWindow(94, grokNow + 1)])],
    true, "minimax", grokNow
  ));
  assert(!providerRefreshFailed(
    [minimaxRefreshEntry([minimaxRefreshWindow(94)])],
    true, "minimax", grokNow
  ));
  assert(!providerRefreshFailed(
    [minimaxRefreshEntry([
      minimaxRefreshWindow(94, grokNow - 1),
      minimaxRefreshWindow(12, grokNow + 1),
    ])],
    true, "minimax", grokNow
  ));
  const mixed = mergeAgentQuotaSnapshots([
    { ...snapshot("codex", 1000, "weekly", 98), login_period: "x" },
    { ...snapshot("codex", 2000, "codex_30d", 0), login_period: "x" },
    { ...snapshot("codex", 3000, "codex_30d", 10), login_period: "x" },
    { ...snapshot("cursor", 1000, "cursor_auto", 99), login_period: "c" },
    { ...snapshot("cursor", 2000, "cursor_total", 20), login_period: "c" },
    { ...snapshot("cursor", 3000, "cursor_total", 25), login_period: "c" },
    { ...snapshot("codex", 3100, "codex_30d", 15), login_period: "x" },
    { ...snapshot("codex", 3200, "codex_30d", 99), device_id: "remote", login_period: "x" },
    { ...snapshot("cursor", 3100, "cursor_total", 100), device_id: "remote" },
    snapshot("claude", 4000, "codex_30d", 75),
    snapshot("codex", 4000, "cursor_total", 60),
  ]);
  assert.equal(mixed.length, 6);
  const delta = calculateAgentQuotaDeltas(mixed, 0, 5000);
  assert.equal(delta.codex.codex_30d.pct, 15);
  assert.equal(currentLoginDeltas(delta, { codex: "other" }).codex, undefined);
  assert.equal(currentLoginDeltas(delta, { codex: "x" }).codex.codex_30d.pct, 15);
  const codexSwitch = [
    { ...snapshot("codex", 900, "weekly", 1), login_period: "previous" },
    { ...snapshot("codex", 1100, "weekly", 95), login_period: "previous" },
    { ...snapshot("codex", 1200, "weekly", 0), login_period: "new" },
    { ...snapshot("codex", 2300, "weekly", 4), login_period: "new" },
    { ...snapshot("codex", 3200, "weekly", 90), login_period: "new", device_id: "remote" },
    snapshot("codex", 4000, "weekly", 99),
  ];
  assert.equal(calculateAgentQuotaDeltas(codexSwitch, 1000, 5000).codex.weekly.pct, 4);
  assert.deepEqual(mergeAgentQuotaSnapshots(codexSwitch).map(row => row.ts), [1200, 2300]);
  assert.equal(model.buildCockpitSeries({ zai: [], provider: [], agent: codexSwitch, accounts: null })[0].windows[0].samples.length, 2);
  for (const lang of [zh, en]) {
    for (const key of ["codexRange", "codexPeriod", "codexPeriodHint"]) assert(lang[`dashboard.quota.${key}`]);
  }
  assert.equal(delta.cursor.cursor_total.pct, 5);
  const overviewQuotas = agentQuotasFrom(mixed);
  assert.equal(overviewQuotas.get("codex").remainingPct, 85);
  assert.equal(overviewQuotas.get("codex").window, "codex_30d");
  assert.equal(overviewQuotas.get("cursor").remainingPct, 75);
  const both = snapshot("codex", 5000, "weekly", 20);
  both.windows.push({ key: "codex_30d", used_pct: 70, reset_at: null });
  assert.equal(agentQuotasFrom([both]).get("codex").fixed30.remainingPct, 30);
  const cockpit = model.buildCockpitSeries({ agent: mixed, zai: [], provider: [], accounts: null });
  assert.deepEqual(cockpit.map((s) => s.windows.map((w) => w.key)), [["codex_30d"], ["cursor_total"]]);
  const timelines = compare.buildQuotaTimelines([], mixed, ["codex", "cursor"], null);
  assert.deepEqual(timelines.map((s) => s.samples.map((v) => v.usedPct)), [[0, 15], [20, 25]]);
  const samples = [10, 20, 20, 30].map(ts => ({ ts }));
  assert.equal(compare.quotaUpperBound([], 0), 0);
  assert.deepEqual([9, 10, 19, 20, 30, 31].map(ts => compare.quotaUpperBound(samples, ts)),
    [0, 1, 1, 3, 4, 4]);
  const matrix = compare.buildQuotaMatrix(timelines);
  assert.deepEqual(matrix.map((r) => r.cells[0].windowKind), ["codex_30d", "billing"]);
  for (const lang of [zh, en]) {
    assert(windowLabel((key) => lang[key], "codex_30d").includes("30"));
    assert.equal(windowLabel((key) => lang[key], "cursor_total"), lang["cursor.planTotal"]);
  }
  assert.equal(cursorTotalOnly({ total_pct: 0 }), 0);
  assert.equal(cursorTotalOnly({ total_pct: 12.5 }), 12.5);
  assert.equal(cursorTotalOnly({ auto_pct: 0, total_pct: 80 }), null);
  assert.equal(cursorTotalOnly({ api_pct: 10, total_pct: 80 }), null);
  assert.equal(cursorTotalOnly({ enabled: false, total_pct: 100 }), null);
  assert.equal(cursorTotalOnly({ total_pct: NaN }), null);
  const claudeReading = (login_period, ts, pct, key = "weekly") => ({
    ...snapshot("claude", ts, key, pct), login_period, plan_type: "pro",
  });
  // Same plan, reset and second. An earlier login and a remote device
  // claiming the local period must not raise the baseline.
  const previous = claudeReading("one", 2100, 92);
  const first = claudeReading("two", 2200, 10);
  const second = claudeReading("two", 3800, 14);
  const otherDevice = { ...claudeReading("two", 2250, 99), device_id: "demo" };
  const localOnly = mergeAgentQuotaSnapshots([second, previous, first, otherDevice]);
  assert.deepEqual(localOnly, [first, second]);
  assert.deepEqual(mergeAgentQuotaSnapshots([otherDevice]), []);
  assert.deepEqual(mergeAgentQuotaSnapshots([snapshot("claude", 100, "weekly", 55)]), []);
  const yesterday = claudeReading("one", 900, 2);
  const measured = calculateAgentQuotaDeltas([yesterday, first, second], 1000, 4000);
  assert.deepEqual(measured.claude.weekly, { pct: 4, samples: 2, login_period: "two" });
  assert.deepEqual(currentLoginDeltas(measured, { claude: "one" }), {});
  assert.deepEqual(currentLoginDeltas(measured, {}), {});
  assert.deepEqual(currentLoginDeltas(measured, { claude: "two" }), measured);
  assert.deepEqual(calculateAgentQuotaDeltas([yesterday, first], 1000, 4000), {});
  assert.equal(calculateAgentQuotaDeltas([
    { ...yesterday, login_period: "two" }, first, claudeReading("future", 5000, 90),
  ], 1000, 4000).claude.weekly.pct, 8);
  assert.deepEqual(calculateAgentQuotaDeltas([
    first, { ...second, plan_type: "max" },
  ], 1000, 4000), {});
  assert.deepEqual(calculateAgentQuotaDeltas([
    first, { ...second, windows: [{ ...second.windows[0], reset_at: 100000 }] },
  ], 1000, 4000), {});
  // The loader's bounds and completion-day check share one local day; a request
  // issued just before midnight must not publish after the next day starts.
  const agentDayNow = new Date(2025, 11, 31, 23, 59, 59, 500).getTime();
  const agentBounds = agentQuotaRequestBounds(agentDayNow);
  assert.equal(agentBounds.from, todayStartMs(agentDayNow));
  assert.equal(agentBounds.to, agentDayNow + 1);
  const agentNextDay = nextLocalDayStartMs(agentDayNow);
  assert.equal(isAgentQuotaDayCurrent(agentBounds.from, agentDayNow), true);
  assert.equal(isAgentQuotaDayCurrent(agentBounds.from, agentNextDay + 300), false);
  assert.equal(isAgentQuotaDayCurrent(agentNextDay, agentNextDay + 300), true);
  const agentMidday = new Date(2026, 0, 15, 12, 0, 0, 0).getTime();
  assert.equal(
    nextLocalDayStartMs(agentMidday),
    todayStartMs(new Date(2026, 0, 16, 12, 0, 0, 0).getTime()),
  );
  const savedTz = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    const agentSpringDay = new Date(2026, 2, 8, 0, 0, 0, 0).getTime();
    assert.equal(nextLocalDayStartMs(agentSpringDay) - agentSpringDay, 23 * 3_600_000);
    const agentFallDay = new Date(2026, 10, 1, 0, 0, 0, 0).getTime();
    assert.equal(nextLocalDayStartMs(agentFallDay) - agentFallDay, 25 * 3_600_000);
  } finally {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  }
  // Z.ai 今日增量缓存沿用 {date, delta}；旧归属日/裸数组不能恢复，落盘日期
  // 必须取数据归属日，延迟写盘也不能重贴成当天。跨日只清账号增量回退。
  const deltaCacheNow = new Date(2025, 11, 31, 23, 59, 59, 500).getTime();
  const parsedTodayDelta = parseDatedTodayDelta(
    { date: dateStr(deltaCacheNow), delta: [9, 2] },
    deltaCacheNow,
  );
  assert.deepEqual(parsedTodayDelta, {
    delta: [9, 2],
    dayStart: todayStartMs(deltaCacheNow),
  });
  const deltaCacheNext = nextLocalDayStartMs(deltaCacheNow) + 300;
  assert.equal(parseDatedTodayDelta(
    { date: dateStr(deltaCacheNow), delta: [9, 2] },
    deltaCacheNext,
  ), null);
  assert.equal(parseDatedTodayDelta([9, 2], deltaCacheNow), null);
  assert.deepEqual(datedTodayDeltaPayload(parsedTodayDelta), {
    date: dateStr(deltaCacheNow),
    delta: [9, 2],
  });
  const accountWithDelta = {
    id: "acc-a", display_name: "A", email: "a@example.com", fingerprint: "fp-a",
    is_current: true, quota: { hour5: { percentage: 33 } }, today_delta: [9, 2], error: null,
  };
  const clearedAccounts = clearAccountTodayDeltas([accountWithDelta]);
  assert.equal(clearedAccounts[0].today_delta, null);
  assert.equal(clearedAccounts[0].quota, accountWithDelta.quota);
  assert.equal(clearedAccounts[0].display_name, "A");
  assert.equal(clearAccountTodayDeltas(clearedAccounts), clearedAccounts);
  const sameDayAccounts = acceptAccountQuotasForDay(
    [accountWithDelta], todayStartMs(deltaCacheNow), deltaCacheNow,
  );
  assert.equal(sameDayAccounts.current, true);
  assert.equal(sameDayAccounts.entries[0], accountWithDelta);
  const oldDayAccounts = acceptAccountQuotasForDay(
    [accountWithDelta], todayStartMs(deltaCacheNow), deltaCacheNext,
  );
  assert.equal(oldDayAccounts.current, false);
  assert.equal(oldDayAccounts.entries[0].today_delta, null);
  assert.equal(oldDayAccounts.entries[0].quota, accountWithDelta.quota);
  const budgetHistory = [claudeReading("two", 4000, 10, "claude_budget"), claudeReading("two", 6000, 20, "claude_budget")];
  assert.deepEqual(calculateAgentQuotaDeltas(budgetHistory, 1000, 7000), {});
  const modelOnly = claudeReading("two", 4400, 0, "opus_weekly");
  const claudeSeries = agent => model.buildCockpitSeries({ zai: [], agent, provider: [], accounts: null });
  assert.deepEqual(claudeSeries([previous, first, modelOnly])[0].windows.map(w => w.key), ["opus_weekly"]);
  assert.deepEqual(claudeSeries([previous, ...budgetHistory])[0].windows.map(w => w.key), ["claude_budget"]);
  assert.equal(claudeSeries([previous, first, second])[0].windows[0].samples.length, 2);
  const cursorApi = { ...snapshot("cursor", 5500, "cursor_api", 12), login_period: "new" };
  const switched = mergeAgentQuotaSnapshots([...mixed, cursorApi,
    { ...cursorApi, device_id: "remote", windows: snapshot("cursor", 5500, "cursor_api", 99).windows },
  ]);
  assert.equal(switched.filter(s => s.source === "cursor").length, 1);
  assert.equal(agentQuotasFrom(switched).get("cursor").remainingPct, 88);
  assert.equal(currentLoginDeltas(delta, { cursor: "new" }).cursor, undefined);
  assert.equal(currentLoginDeltas(delta, { cursor: "c" }).cursor.cursor_total.pct, 5);
  assert.deepEqual(mergeAgentQuotaSnapshots([snapshot("cursor", 1, "cursor_auto", 99)]), []);

  const cursorHistoryWindow = (key, used_pct, reset_at) => ({ key, used_pct, reset_at });
  const cursorHistoryRow = (ts, windows, login_period = "same") => ({
    source: "cursor", ts, plan_type: "pro", login_period, windows,
  });
  const cursorMidnight = 100_000;
  const cursorNoon = cursorMidnight + 12 * 3_600_000;
  const cursorResetOld = cursorMidnight + 11 * 3_600_000;
  const cursorResetNew = cursorMidnight + 10 * 86_400_000;
  const cursorOld = cursorHistoryRow(cursorMidnight, [
    cursorHistoryWindow("cursor_auto", 48, cursorResetOld),
    cursorHistoryWindow("cursor_api", 92, cursorResetOld),
    cursorHistoryWindow("cursor_total", 70, cursorResetNew),
  ]);
  const cursorBaseline = cursorHistoryRow(cursorMidnight, [
    cursorHistoryWindow("cursor_auto", 48, cursorResetNew),
    cursorHistoryWindow("cursor_api", 48, cursorResetNew),
    cursorHistoryWindow("cursor_total", 65, cursorResetNew),
  ]);
  const cursorNoonRow = cursorHistoryRow(cursorNoon, [
    cursorHistoryWindow("cursor_auto", 49, cursorResetNew),
    cursorHistoryWindow("cursor_api", 50, cursorResetNew),
    cursorHistoryWindow("cursor_total", 75, cursorResetNew),
  ]);
  for (const rows of [
    [cursorOld, cursorBaseline, cursorNoonRow],
    [cursorBaseline, cursorOld, cursorNoonRow],
  ]) {
    const merged = mergeAgentQuotaSnapshots(rows);
    assert.deepEqual(merged.map(row => row.ts), [cursorMidnight, cursorNoon]);
    assert.deepEqual(merged[0].windows, [
      cursorHistoryWindow("cursor_auto", 48, cursorResetNew),
      cursorHistoryWindow("cursor_api", 48, cursorResetNew),
      cursorHistoryWindow("cursor_total", 70, cursorResetNew),
    ]);
    const cursorDelta = calculateAgentQuotaDeltas(merged, cursorMidnight, cursorNoon + 1).cursor;
    assert.equal(cursorDelta.cursor_auto.pct, 1);
    assert.equal(cursorDelta.cursor_api.pct, 2);
    assert.equal(cursorDelta.cursor_total.pct, 5);
  }
  const cursorSameResetLow = cursorHistoryRow(cursorMidnight, [
    cursorHistoryWindow("cursor_auto", 40, cursorResetNew),
    cursorHistoryWindow("cursor_api", 60, cursorResetNew),
  ]);
  const cursorSameResetHigh = cursorHistoryRow(cursorMidnight, [
    cursorHistoryWindow("cursor_auto", 45, cursorResetNew),
    cursorHistoryWindow("cursor_api", 55, cursorResetNew),
  ]);
  for (const rows of [
    [cursorSameResetLow, cursorSameResetHigh],
    [cursorSameResetHigh, cursorSameResetLow],
  ]) {
    const merged = mergeAgentQuotaSnapshots(rows);
    assert.deepEqual(merged[0].windows, [
      cursorHistoryWindow("cursor_auto", 45, cursorResetNew),
      cursorHistoryWindow("cursor_api", 60, cursorResetNew),
    ]);
  }
  const cursorUnknownHigh = cursorHistoryRow(cursorMidnight, [
    cursorHistoryWindow("cursor_auto", 92, null),
    cursorHistoryWindow("cursor_api", 92, null),
  ]);
  const cursorUnknownLow = cursorHistoryRow(cursorMidnight, [
    cursorHistoryWindow("cursor_auto", 48, null),
    cursorHistoryWindow("cursor_api", 48, null),
  ]);
  for (const rows of [
    [cursorUnknownHigh, cursorUnknownLow],
    [cursorUnknownLow, cursorUnknownHigh],
  ]) {
    const merged = mergeAgentQuotaSnapshots(rows);
    assert.deepEqual(merged[0].windows, cursorUnknownHigh.windows);
  }
  const cursorKnown = cursorHistoryRow(cursorMidnight, [
    cursorHistoryWindow("cursor_auto", 48, cursorResetNew),
    cursorHistoryWindow("cursor_api", 48, cursorResetNew),
  ]);
  for (const rows of [
    [cursorKnown, cursorUnknownHigh],
    [cursorUnknownHigh, cursorKnown],
  ]) {
    const merged = mergeAgentQuotaSnapshots(rows);
    assert.deepEqual(merged[0].windows, cursorKnown.windows);
  }

  const cursorAnchorDay = 1_000_000_000;
  const cursorAnchorNoon = cursorAnchorDay + 12 * 3_600_000;
  const cursorAnchorReset = cursorAnchorDay + 10 * 86_400_000;
  const cursorAnchorOldReset = cursorAnchorDay + 11 * 3_600_000;
  const cursorMergedDeltas = (rows, dayStartMs = cursorAnchorDay, nowMs = cursorAnchorNoon + 1) =>
    calculateAgentQuotaDeltas(mergeAgentQuotaSnapshots(rows), dayStartMs, nowMs);
  const cursorPrev = cursorHistoryRow(cursorAnchorDay - 6 * 3_600_000, [
    cursorHistoryWindow("cursor_auto", 40, cursorAnchorReset),
    cursorHistoryWindow("cursor_api", 40, cursorAnchorReset),
  ]);
  const cursorBase = cursorHistoryRow(cursorAnchorDay, [
    cursorHistoryWindow("cursor_auto", 49, cursorAnchorReset),
    cursorHistoryWindow("cursor_api", 48, cursorAnchorReset),
  ]);
  const cursorNow = cursorHistoryRow(cursorAnchorNoon, [
    cursorHistoryWindow("cursor_auto", 50, cursorAnchorReset),
    cursorHistoryWindow("cursor_api", 50, cursorAnchorReset),
  ]);
  const cursorFuture = cursorHistoryRow(cursorAnchorNoon + 2000, [
    cursorHistoryWindow("cursor_auto", 90, cursorAnchorReset),
    cursorHistoryWindow("cursor_api", 90, cursorAnchorReset),
  ]);
  const cursorBoth = cursorMergedDeltas([cursorNow, cursorFuture, cursorPrev, cursorBase]).cursor;
  assert.equal(cursorBoth.cursor_auto.pct, 1);
  assert.equal(cursorBoth.cursor_auto.samples, 2);
  assert.equal(cursorBoth.cursor_api.pct, 2);
  assert.equal(cursorBoth.cursor_api.samples, 2);

  const cursorPartialBase = cursorHistoryRow(cursorAnchorDay, [
    cursorHistoryWindow("cursor_auto", 49, cursorAnchorReset),
  ]);
  const cursorPartialNow = cursorHistoryRow(cursorAnchorNoon, [
    cursorHistoryWindow("cursor_auto", 50, cursorAnchorReset),
    cursorHistoryWindow("cursor_api", 50, cursorAnchorReset),
  ]);
  const cursorPartial = cursorMergedDeltas([cursorPartialNow, cursorPrev, cursorPartialBase]).cursor;
  assert.equal(cursorPartial.cursor_auto.pct, 1);
  assert.equal(cursorPartial.cursor_auto.samples, 2);
  assert.equal(cursorPartial.cursor_api.pct, 10);
  assert.equal(cursorPartial.cursor_api.samples, 2);

  const cursorEdgeAuto = cursorHistoryRow(cursorAnchorDay + 999, [
    cursorHistoryWindow("cursor_auto", 49, cursorAnchorReset),
  ]);
  const cursorEdgeApi = cursorHistoryRow(cursorAnchorDay + 1000, [
    cursorHistoryWindow("cursor_api", 48, cursorAnchorReset),
  ]);
  const cursorEdge = cursorMergedDeltas([cursorEdgeApi, cursorNow, cursorEdgeAuto, cursorPrev]).cursor;
  assert.equal(cursorEdge.cursor_auto.pct, 1);
  assert.equal(cursorEdge.cursor_auto.samples, 2);
  assert.equal(cursorEdge.cursor_api.pct, 10);
  assert.equal(cursorEdge.cursor_api.samples, 3);

  const cursorNoBaseline = cursorMergedDeltas([
    cursorHistoryRow(cursorAnchorDay + 2 * 3_600_000, [
      cursorHistoryWindow("cursor_auto", 50, cursorAnchorReset),
      cursorHistoryWindow("cursor_api", 50, cursorAnchorReset),
    ]),
    cursorPrev,
  ]).cursor;
  assert.equal(cursorNoBaseline.cursor_auto.pct, 10);
  assert.equal(cursorNoBaseline.cursor_auto.samples, 2);
  assert.equal(cursorNoBaseline.cursor_api.pct, 10);
  assert.equal(cursorNoBaseline.cursor_api.samples, 2);

  const cursorOldLogin = cursorHistoryRow(cursorAnchorDay - 6 * 3_600_000, [
    cursorHistoryWindow("cursor_auto", 40, cursorAnchorReset),
    cursorHistoryWindow("cursor_api", 40, cursorAnchorReset),
  ], "old");
  const cursorOldPlan = {
    ...cursorHistoryRow(cursorAnchorDay - 5 * 3_600_000, [
      cursorHistoryWindow("cursor_auto", 40, cursorAnchorReset),
      cursorHistoryWindow("cursor_api", 40, cursorAnchorReset),
    ]),
    plan_type: "max",
  };
  const cursorIsolated = cursorMergedDeltas([cursorNow, cursorOldLogin, cursorOldPlan, cursorBase]).cursor;
  assert.equal(cursorIsolated.cursor_auto.pct, 1);
  assert.equal(cursorIsolated.cursor_auto.samples, 2);
  assert.equal(cursorIsolated.cursor_api.pct, 2);
  assert.equal(cursorIsolated.cursor_api.samples, 2);

  const cursorTotalPrev = cursorHistoryRow(cursorAnchorDay - 6 * 3_600_000, [
    cursorHistoryWindow("cursor_total", 40, cursorAnchorReset),
  ]);
  const cursorTotalBase = cursorHistoryRow(cursorAnchorDay, [
    cursorHistoryWindow("cursor_total", 49, cursorAnchorReset),
  ]);
  const cursorTotalNow = cursorHistoryRow(cursorAnchorNoon, [
    cursorHistoryWindow("cursor_total", 50, cursorAnchorReset),
  ]);
  const cursorTotal = cursorMergedDeltas([cursorTotalNow, cursorTotalPrev, cursorTotalBase]).cursor.cursor_total;
  assert.equal(cursorTotal.pct, 10);
  assert.equal(cursorTotal.samples, 3);

  const cursorAutoResetPrev = cursorHistoryRow(cursorAnchorDay - 6 * 3_600_000, [
    cursorHistoryWindow("cursor_auto", 40, cursorAnchorOldReset),
  ]);
  const cursorAutoResetBase = cursorHistoryRow(cursorAnchorDay, [
    cursorHistoryWindow("cursor_auto", 49, cursorAnchorReset),
  ]);
  const cursorAutoResetNow = cursorHistoryRow(cursorAnchorNoon, [
    cursorHistoryWindow("cursor_auto", 50, cursorAnchorReset),
  ]);
  const cursorAutoReset = cursorMergedDeltas([
    cursorAutoResetNow, cursorAutoResetPrev, cursorAutoResetBase,
  ]).cursor.cursor_auto;
  assert.equal(cursorAutoReset.pct, 1);
  assert.equal(cursorAutoReset.samples, 2);

  const cursorResetPrev = cursorHistoryRow(cursorAnchorDay - 6 * 3_600_000, [
    cursorHistoryWindow("cursor_total", 40, cursorAnchorOldReset),
  ]);
  const cursorReset = cursorMergedDeltas([
    cursorTotalNow, cursorResetPrev, cursorTotalBase,
  ]).cursor.cursor_total;
  assert.equal(cursorReset.pct, 1);
  assert.equal(cursorReset.samples, 3);

  const gemini = (ts, login_period, values) => ({
    source: "gemini", ts, login_period, plan_type: "Workspace",
    windows: Object.entries(values).map(([key, used_pct]) => ({ key, used_pct, reset_at: null })),
  });
  const models = mergeAgentQuotaSnapshots([
    gemini(1000, "old", { pro: 93 }), gemini(2100, "active", { pro: 5, flash_lite: 80 }),
    gemini(3200, "active", { pro: 12, flash: 0, flash_lite: 100 }),
    { ...gemini(4400, "active", { pro: 99 }), device_id: "remote" },
  ]);
  assert.equal(models.length, 2);
  const geminiSeries = claudeSeries(models)[0];
  assert.equal(geminiSeries.label, "Gemini CLI");
  assert.deepEqual(geminiSeries.windows.map(w => w.key), ["pro", "flash", "flash_lite"]);
  assert.equal(agentQuotasFrom(models).get("gemini").window, "flash_lite");
  assert.equal(agentQuotasFrom(models).get("gemini").remainingPct, 0);
  assert.equal(agentQuotasFrom([gemini(1, "a", { flash: 0 })]).get("gemini").remainingPct, 100);
  const modelTimeline = compare.buildQuotaTimelines([], models, ["gemini"], null);
  assert.equal(compare.buildQuotaMatrix(modelTimeline)[0].cells[0].windowKind, "flash_lite");
  assert.deepEqual(modelTimeline[0].samples.map(s => s.usedPct), [80, 100]);
  for (const lang of [zh, en]) {
    for (const key of ["pro", "flash", "flash_lite"]) {
      assert(windowLabel(k => lang[k], key));
      assert.equal(windowLabel(k => lang[k], key), lang[`credentials.windowTitle.${key}`]);
    }
  }
  const kimiMonth = (ts, pct, login_period = "kimi-a") => ({
    ...snapshot("kimi", ts, "monthly", pct), login_period,
  });
  const kimiRows = [kimiMonth(2100, 93, "kimi-old"), kimiMonth(2200, 0), kimiMonth(3400, 25)];
  const combined = mergeAgentQuotaSnapshots([...kimiRows, first, second,
    { ...kimiMonth(3499, 100), device_id: "remote" },
  ]);
  assert.equal(combined.length, 4);
  const byLogin = calculateAgentQuotaDeltas(combined, 1000, 4000);
  assert.equal(byLogin.kimi.monthly.pct, 25);
  assert.equal(byLogin.claude.weekly.pct, 4);
  assert.deepEqual(currentLoginDeltas(byLogin, { claude: "two", kimi: "kimi-b" }), measured);
  const monthOnly = agentQuotasFrom(combined).get("kimi");
  assert.equal(monthOnly.window, "monthly");
  assert.equal(monthOnly.remainingPct, 75);
  assert.equal(monthOnly.monthly, null);
  const withWeek = kimiMonth(4500, 80);
  withWeek.windows.push({ key: "weekly", used_pct: 40, reset_at: 120000 });
  const monthAndWeek = agentQuotasFrom([...combined, withWeek]).get("kimi");
  assert.equal(monthAndWeek.window, "weekly");
  assert.equal(monthAndWeek.monthly.remainingPct, 20);
  const monthlyTimeline = compare.buildQuotaTimelines([], combined, ["kimi"], null);
  assert.equal(compare.buildQuotaMatrix(monthlyTimeline)[0].cells[0].windowKind, "monthly");
  assert.deepEqual(monthlyTimeline[0].samples.map(row => row.usedPct), [0, 25]);
  assert.equal(model.buildCockpitSeries({ agent: kimiRows, zai: [], provider: [], accounts: null })[0].windows[0].samples.length, 2);
  for (const lang of [zh, en]) {
    for (const key of ["opus_weekly", "sonnet_weekly", "claude_budget"]) {
      assert.notEqual(windowLabel(k => lang[k], key), key);
    }
  }
  const scoped = claudeModelWindows({ opus_weekly_pct: 0, sonnet_weekly_pct: 25 });
  assert.deepEqual(scoped.map((w) => w.pct), [0, 25]);
  for (const lang of [zh, en]) {
    assert(lang["cursor.planTotal"]);
    for (const row of scoped) assert(lang[row.title]);
    const translate = (key, vars) => lang[key].replace(/\{(\w+)\}/g, (_, name) => vars[name]);
    const budget = claudeSpending({ extra_used: 25, extra_limit: 100 }, translate);
    assert.equal(budget.pct, 25);
    assert.match(budget.text, /\$25\.00/);
    assert.match(budget.text, /\$100\.00/);
    assert.equal(claudeSpending({ extra_used: 0, extra_limit: 100 }, translate).pct, 0);
    assert.equal(claudeSpending({ extra_used: 7, extra_limit: 0 }, translate).pct, null);
    assert.equal(claudeSpending({ extra_used: 25, extra_limit: 100, extra_pct: 20 }, translate).pct, 20);
    assert.equal(claudeSpending({ extra_pct: 10 }, translate).text, null);
    const limit = claudeSpending({ extra_limit: 50 }, translate);
    assert.equal(limit.pct, null);
    assert.doesNotMatch(limit.text, /\$0\.00/);
    assert.equal(claudeSpending({}, translate), null);
  }
  const [
    { I18nProvider }, { QuotaEntryCard }, { CursorPanelContent }, { cursorSummaryQuota, SummaryCredentialGroup },
    { InstrumentCard }, { AgentTable },
  ] = await Promise.all([
    server.ssrLoadModule("/src/i18n/index.tsx"),
    server.ssrLoadModule("/src/QuotaEntryCard.tsx"),
    server.ssrLoadModule("/src/CursorPanel.tsx"),
    server.ssrLoadModule("/src/SummaryTab.tsx"),
    server.ssrLoadModule("/src/dashboard/quota/InstrumentCard.tsx"),
    server.ssrLoadModule("/src/dashboard/overview/AgentTable.tsx"),
  ]);
  const { formatResetStamp } = await server.ssrLoadModule("/src/format.ts");
  const [{ CopilotQuotaSection, CopilotQuotaReading }, { copilotErrorCode, copilotQuotaNote }, { CopilotQuotaCard, CopilotQuotaMeters }] = await Promise.all([
    server.ssrLoadModule("/src/CopilotQuotaSection.tsx"),
    server.ssrLoadModule("/src/copilotQuota.ts"),
    server.ssrLoadModule("/src/dashboard/quota/CopilotQuotaCard.tsx"),
  ]);
  const renderCopilot = (meters) => renderToStaticMarkup(
    createElement(I18nProvider, null, meters
      ? createElement(CopilotQuotaReading, { snapshot: { sampledAt: 1000, meters } })
      : createElement(CopilotQuotaSection))
  );
  assert.match(renderCopilot(), /查询额度|Check quota/);
  assert.equal(copilotErrorCode("signIn"), "signIn");
  assert.equal(copilotErrorCode("private CLI output"), "unavailable");
  const cpQuota = renderCopilot([
    { key: "premium_interactions", remainingPct: 99.5, used: 1, total: 200, resetsAt: 1893456000000 },
    { key: "completions", remainingPct: 0, overage: 2 },
  ]);
  assert.match(cpQuota, /99\.5%/);
  assert.match(cpQuota, />0%/);
  assert.match(cpQuota, /1 \/ 200/);
  assert.match(cpQuota, /超额 2|Overage 2/);
  assert.doesNotMatch(cpQuota, /仍可使用|Usage can continue|暂停使用|Usage paused/);
  const exhausted = renderCopilot([{
    key: "chat", remainingPct: 0, usageAfterLimit: true, overageAllowed: false, resetDate: "2030-01-01",
  }]);
  assert.match(exhausted, /仍可使用|Usage can continue/);
  assert.match(exhausted, /不允许超额请求|Overage disabled/);
  assert.match(exhausted, /2030-01-01/);
  const cpQuiet = renderCopilot([
    { key: "chat", remainingPct: 100, unlimited: true },
    { key: "premium_interactions", remainingPct: null, used: 20 },
  ]);
  assert.match(cpQuiet, /不限量|Unlimited/);
  assert.match(cpQuiet, /已用 20|Used 20/);
  assert.doesNotMatch(cpQuiet, /p-qbar|100%|stats\.copilotQuota/);
  // Only the Copilot button is live. It has no series in the historical dashboard.
  assert(!model.QUOTA_COCKPIT_SOURCES.includes("copilot"));
  const renderWithLocale = (component, props, locale = "zh", extraStorage = {}) => {
    const storage = new Map([["zbar-locale", locale], ...Object.entries(extraStorage)]);
    const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: key => storage.get(key) ?? null,
        setItem: (key, value) => { storage.set(String(key), String(value)); },
        removeItem: key => { storage.delete(key); },
        clear: () => { storage.clear(); },
        key: index => [...storage.keys()][index] ?? null,
        get length() { return storage.size; },
      },
    });
    try {
      return renderToStaticMarkup(
        createElement(I18nProvider, null, createElement(component, props))
      );
    } finally {
      if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
      else delete globalThis.localStorage;
    }
  };
  assert.match(renderWithLocale(CopilotQuotaCard), /查询额度|Check quota/);
  const copilotChrome = {
    zh: { title: "Copilot 订阅额度", query: "查询额度" },
    en: { title: "Copilot quota", query: "Check quota" },
  };
  for (const [locale, chrome] of Object.entries(copilotChrome)) {
    for (const component of [CopilotQuotaSection, CopilotQuotaCard]) {
      const html = renderWithLocale(component, {}, locale);
      assert.ok(html.includes(chrome.title), `${locale} Copilot title missing for ${component.name}`);
      assert.ok(html.includes(chrome.query), `${locale} Copilot query button missing for ${component.name}`);
    }
  }
  const seat = {
    sampledAt: 1000, plan: "enterprise", usageBased: true,
    meters: [
      { key: "premium_interactions", remainingPct: 0, used: 20, total: 20, usageAfterLimit: false },
      { key: "chat", unlimited: true, remainingPct: 100 },
      { key: "completions", remainingPct: 99.5, resetsAt: 1893456000000 },
    ],
  };
  const copilotPlans = {
    free: { zh: "免费版", en: "Free" },
    individual: { zh: "个人版", en: "Individual" },
    pro: { zh: "Pro", en: "Pro" },
    proPlus: { zh: "Pro+", en: "Pro+" },
    max: { zh: "Max", en: "Max" },
    student: { zh: "学生版", en: "Student" },
    business: { zh: "Business", en: "Business" },
    enterprise: { zh: "Enterprise", en: "Enterprise" },
  };
  for (const [plan, labels] of Object.entries(copilotPlans)) {
    assert.equal(zh[`stats.copilotQuota.${plan}`], labels.zh);
    assert.equal(en[`stats.copilotQuota.${plan}`], labels.en);
  }
  for (const locale of ["zh", "en"]) {
    const lang = locale === "zh" ? zh : en;
    for (const [plan, labels] of Object.entries(copilotPlans)) {
      const snapshot = { ...seat, plan };
      const reading = renderWithLocale(CopilotQuotaReading, { snapshot }, locale);
      assert.ok(
        reading.includes(`<span class="p-chip">${labels[locale]}</span>`),
        `Floating Copilot card missed the ${locale} label for ${plan}`
      );
      const isOrg = plan === "business" || plan === "enterprise";
      assert.equal(
        /组织共享预算|shared budgets/.test(copilotQuotaNote(snapshot, key => lang[key])),
        isOrg,
        `Shared-budget note mismatch for ${locale} ${plan}`
      );
      for (const component of [CopilotQuotaReading, CopilotQuotaMeters]) {
        const html = renderWithLocale(component, { snapshot }, locale);
        assert.equal(
          /组织共享预算|shared budgets/.test(html),
          isOrg,
          `Shared-budget hint leaked for ${locale} ${plan} in ${component.name}`
        );
      }
    }
  }
  assert.match(renderWithLocale(CopilotQuotaMeters, { snapshot: seat }, "zh"), /高级请求/);
  assert.match(renderWithLocale(CopilotQuotaMeters, { snapshot: seat }, "en"), /Premium requests/);
  for (const component of [CopilotQuotaReading, CopilotQuotaMeters]) {
    const html = renderWithLocale(component, { snapshot: seat });
    assert.match(html, /AI 积分|AI credit/);
    assert.match(html, /组织共享预算|shared budgets/);
    assert.match(html, /99\.5%/);
    assert.match(html, /暂停使用|Usage paused/);
    assert.doesNotMatch(html, /100%|stats\.copilotQuota/);
    const personal = renderWithLocale(component, {
      snapshot: { ...seat, plan: "individual", usageBased: false },
    });
    assert.doesNotMatch(personal, /组织共享预算|shared budgets|AI 积分|AI credit/);
  }
  for (const component of [CopilotQuotaReading, CopilotQuotaMeters]) {
    for (const creditsUsed of [0, 37.25]) {
      const html = renderWithLocale(component, { snapshot: { ...seat, creditsUsed, meters: [] } });
      assert.match(html, /本期 AI 积分|AI credits this cycle/);
      assert.ok(html.includes("已用 " + creditsUsed) || html.includes("Used " + creditsUsed));
      assert.doesNotMatch(html, /%|p-qbar|db-copilot-meter__track|stats\.copilotQuota/);
    }
    const html = renderWithLocale(component, { snapshot: {
      ...seat, creditsUsed: 37.25, meters: [
        { key: "premium_interactions", unlimited: true, remainingPct: null },
        { key: "chat", used: 3, total: 4, remainingPct: 25 },
      ],
    } });
    assert.equal(html.split("37.25").length, 2);
    assert.match(html, /未设个人请求上限|No individual request cap/);
    assert.match(html, /3 \/ 4/);
    assert.match(html, /25%/);
    assert.doesNotMatch(html, /37\.25%|37\.25 \/|100%/);
  }
  assert.match(renderWithLocale(CopilotQuotaReading, { snapshot: seat }), /Enterprise/);
  assert.equal(renderWithLocale(CopilotQuotaMeters, { snapshot: seat })
    .match(/db-copilot-meter__track/g)?.length, 2);

  const cursorSnapshot = (overrides = {}) => ({
    login_period: "sample", logged_in: true, error: null, events_error: null,
    events_incomplete: false, account_email: "dev@example.com", account_name: "Dev",
    membership_type: null, billing_cycle_start: null, billing_cycle_end: null,
    plan: null, on_demand: null, personal_budget: null, team_pool: null,
    events: null, today_quota: null, daily: [], by_model: [], by_model_daily: [],
    current_model: null,
    ...overrides,
  });
  const cursorPlan = (overrides = {}) => ({
    enabled: true, used_cents: null, limit_cents: null, remaining_cents: null,
    total_pct: null, auto_pct: null, api_pct: null, ...overrides,
  });
  const renderCursor = (
    overrides = {},
    { locale = "zh", currency = "usd", fxRate = 7, resetDisplay, ...props } = {}
  ) =>
    renderWithLocale(CursorPanelContent, {
      snapshot: cursorSnapshot(overrides),
      loading: false,
      error: null,
      currency,
      fxRate,
      ...props,
    }, locale, resetDisplay
      ? { "zbar-reset-display": JSON.stringify(resetDisplay) }
      : {});
  const assertMoneyOnly = (html) => assert.doesNotMatch(html, /%|p-qbar|p-qcard__ring/);

  // Personal budget renders without a plan in both languages and CNY.
  const personalBudget = { used_cents: 125, limit_cents: 1000, remaining_cents: 875 };
  for (const [locale, currency, expected] of [
    ["zh", "usd", [/消费预算与共享额度/, /个人消费限额/, /已用 \$1\.25 · 上限 \$10\.00 · 剩余 \$8\.75/]],
    ["en", "usd", [/Spending budgets and shared pools/, /Personal spending cap/, /Used \$1\.25 · Limit \$10\.00 · Remaining \$8\.75/]],
    ["zh", "cny", [/已用 ¥8\.75 · 上限 ¥70\.00 · 剩余 ¥61\.25/]],
  ]) {
    const html = renderCursor({ personal_budget: personalBudget }, { locale, currency });
    for (const pattern of expected) assert.match(html, pattern);
    assert.doesNotMatch(html, /团队共享额度|Shared team pool|套餐额度|Plan quotas/);
    if (currency === "cny") assert.doesNotMatch(html, /\$/);
    assertMoneyOnly(html);
  }

  // Separate personal and team amounts stay separate; missing or partial
  // readings never gain fabricated zeros or percentage bars.
  const bothBudgets = renderCursor({
    personal_budget: { used_cents: 100, limit_cents: 1000, remaining_cents: 900 },
    team_pool: { used_cents: 200, limit_cents: 2000, remaining_cents: 1800 },
  }, { locale: "en" });
  assert.match(bothBudgets, /Personal spending cap/);
  assert.match(bothBudgets, /Shared team pool/);
  assert.match(bothBudgets, /Used \$1\.00 · Limit \$10\.00 · Remaining \$9\.00/);
  assert.match(bothBudgets, /Used \$2\.00 · Limit \$20\.00 · Remaining \$18\.00/);
  assert.match(bothBudgets, /used across your team/);
  assert.doesNotMatch(bothBudgets, /\$3\.00|\$30\.00|\$27\.00/);
  assertMoneyOnly(bothBudgets);

  const partialBudgets = renderCursor({
    personal_budget: { remaining_cents: 450 },
    team_pool: { limit_cents: 3000 },
  });
  assert.match(partialBudgets, /个人消费限额/);
  assert.match(partialBudgets, /剩余 \$4\.50/);
  assert.match(partialBudgets, /团队共享额度由团队成员共同使用/);
  assert.match(partialBudgets, /上限 \$30\.00/);
  assert.doesNotMatch(partialBudgets, /\$0\.00/);
  assertMoneyOnly(partialBudgets);

  // True zero readings survive with positive evidence; zero caps, empty
  // blocks, missing budgets and malformed cents do not render defaults.
  const zeros = renderCursor({
    personal_budget: { used_cents: 0, limit_cents: 1000, remaining_cents: 1000 },
    team_pool: { used_cents: 1000, limit_cents: 1000, remaining_cents: 0 },
  }, { locale: "en" });
  assert.match(zeros, /Used \$0\.00 · Limit \$10\.00 · Remaining \$10\.00/);
  assert.match(zeros, /Used \$10\.00 · Limit \$10\.00 · Remaining \$0\.00/);
  assertMoneyOnly(zeros);

  const zeroLimit = renderCursor({
    personal_budget: { used_cents: 0, limit_cents: 0, remaining_cents: 100 },
    team_pool: {},
  }, { locale: "en" });
  assert.match(zeroLimit, /Used \$0\.00 · Remaining \$1\.00/);
  assert.doesNotMatch(zeroLimit, /Limit \$0\.00|Shared team pool/);
  assertMoneyOnly(zeroLimit);

  const placeholder = renderCursor({
    personal_budget: { used_cents: 0, limit_cents: 0, remaining_cents: 0 },
    team_pool: { used_cents: 0, remaining_cents: 0 },
  }, { locale: "en" });
  assert.doesNotMatch(
    placeholder,
    /Spending budgets and shared pools|Personal spending cap|Shared team pool|\$0\.00/
  );
  assert.doesNotMatch(renderCursor(), /消费预算与共享额度|个人消费限额|团队共享额度/);

  const invalid = renderCursor({
    personal_budget: { used_cents: "125", limit_cents: 1000.5, remaining_cents: -1 },
    team_pool: { used_cents: "200", limit_cents: 2000, remaining_cents: 1800 },
  }, { locale: "en" });
  assert.match(invalid, /Limit \$20\.00 · Remaining \$18\.00/);
  assert.doesNotMatch(invalid, /Personal spending cap|\$2\.00|Used \$0\.00|\$0\.00/);
  assertMoneyOnly(invalid);

  // Disabled plans never render stale percentages, but on-demand and team
  // budgets remain available independently.
  const disabledZh = renderCursor({
    plan: cursorPlan({
      enabled: false, used_cents: 0, limit_cents: 2000, remaining_cents: 0,
      total_pct: 0, auto_pct: 0, api_pct: 0,
    }),
    on_demand: { enabled: true, used_cents: 100, limit_cents: 1000, remaining_cents: 900 },
    team_pool: { used_cents: 250, limit_cents: 1500, remaining_cents: 1250 },
  });
  assert.match(disabledZh, /个人套餐额度已停用/);
  assert.match(disabledZh, /按需用量/);
  assert.match(disabledZh, /90%/);
  assert.match(disabledZh, /已用 \$2\.50 · 上限 \$15\.00 · 剩余 \$12\.50/);
  assert.doesNotMatch(disabledZh, /100%|套餐总额度|Auto 剩余|API 剩余/);

  const disabledEn = renderCursor({
    plan: cursorPlan({ enabled: false, total_pct: 0 }),
  }, { locale: "en" });
  assert.match(disabledEn, /Personal plan quota is disabled/);
  assert.doesNotMatch(disabledEn, /No quota data|Plan total|100%|p-qbar/);

  const enabledPlan = renderCursor({
    plan: cursorPlan({ total_pct: 25 }),
  }, { locale: "en" });
  assert.match(enabledPlan, /75%/);
  assert.doesNotMatch(enabledPlan, /disabled/);

  const dayMs = 86_400_000;
  const weeklyResetAt = Date.now() + 3 * dayMs + 7 * 3_600_000 + 30 * 60_000;
  const weeklyResetStamp = formatResetStamp(weeklyResetAt);
  const sharedWeeklyCopy = {
    zh: {
      label: "共享周额度",
      remaining: "共享周额度剩余",
      withGrok: "与 Grok 共用",
      note: "此周额度与 Grok 共用。",
      delta: "↑今日 12%",
      unavailable: "已过期或暂不可用",
    },
    en: {
      label: "Shared weekly",
      remaining: "Shared weekly left",
      withGrok: "with Grok",
      note: "This weekly allowance is shared with Grok.",
      delta: "+12% today",
      unavailable: "expired or is unavailable",
    },
  };
  const translate = (lang) => (key, vars = {}) =>
    lang[key].replace(/\{(\w+)\}/g, (_, name) => vars[name]);

  for (const locale of ["zh", "en"]) {
    const copy = sharedWeeklyCopy[locale];
    for (const [usedPct, remainingPct] of [[0, 100], [100, 0]]) {
      const html = renderCursor({
        billing_cycle_start: "2025-01-01",
        billing_cycle_end: "2025-02-01",
        plan: cursorPlan({
          used_cents: 100, limit_cents: 1000, remaining_cents: 900,
          total_pct: 55, auto_pct: 33, api_pct: 44,
          weekly: { used_pct: usedPct, reset_at: weeklyResetAt },
        }),
      }, {
        locale,
        resetDisplay: { countdown: false, datetime: true },
        weeklyQuotaDelta: { pct: 12, samples: 2 },
      });
      assert.ok(html.includes(copy.label));
      assert.ok(html.includes(copy.remaining));
      assert.ok(html.includes(copy.note));
      assert.ok(html.includes(copy.delta));
      assert.ok(html.includes(`>${remainingPct}%<`));
      assert.ok(html.includes(weeklyResetStamp));
      assert.doesNotMatch(html, /2025-01-01|2025-02-01/);
      assert.doesNotMatch(html, /67%|56%|45%/);
      assert.doesNotMatch(html, /Auto 剩余|Auto left|API 剩余|API left|套餐总额度|Plan total/);
    }
  }

  // A unified weekly reading replaces even a legacy total-only plan, while
  // on-demand usage and independent budgets stay visible.
  const weeklyWithBudgets = renderCursor({
    billing_cycle_start: "2025-01-01",
    billing_cycle_end: "2025-02-01",
    plan: cursorPlan({
      total_pct: 55, auto_pct: 33, api_pct: 44,
      weekly: { used_pct: 25, reset_at: weeklyResetAt },
    }),
    on_demand: { enabled: true, used_cents: 500, limit_cents: 1000, remaining_cents: 500 },
    personal_budget: { used_cents: 100, limit_cents: 1000, remaining_cents: 900 },
    team_pool: { used_cents: 200, limit_cents: 2000, remaining_cents: 1800 },
  }, { locale: "en", resetDisplay: { countdown: false, datetime: true } });
  assert.ok(weeklyWithBudgets.includes(sharedWeeklyCopy.en.label));
  assert.ok(weeklyWithBudgets.includes(sharedWeeklyCopy.en.withGrok));
  assert.ok(weeklyWithBudgets.includes(weeklyResetStamp));
  assert.ok(weeklyWithBudgets.includes(">75%<"));
  assert.match(weeklyWithBudgets, /On-demand/);
  assert.match(weeklyWithBudgets, /Personal spending cap/);
  assert.match(weeklyWithBudgets, /Shared team pool/);
  assert.doesNotMatch(weeklyWithBudgets, /67%|56%|45%|2025-02-01|Auto left|API left|Plan total/);

  const weeklyWithTotal = renderCursor({
    billing_cycle_end: "2025-02-01",
    plan: cursorPlan({
      total_pct: 55,
      weekly: { used_pct: 25, reset_at: weeklyResetAt },
    }),
  }, { locale: "en" });
  assert.ok(weeklyWithTotal.includes(">75%<"));
  assert.doesNotMatch(weeklyWithTotal, /45%|Plan total|2025-02-01/);

  // Expired cached weekly readings are unavailable, never converted to 100%.
  // Legacy monthly values and cycle dates stay suppressed for that mode.
  for (const locale of ["zh", "en"]) {
    const copy = sharedWeeklyCopy[locale];
    const expired = renderCursor({
      billing_cycle_start: "2025-01-01",
      billing_cycle_end: "2025-02-01",
      plan: cursorPlan({
        total_pct: 55, auto_pct: 33, api_pct: 44,
        weekly: { used_pct: 0, reset_at: Date.now() - 60_000 },
      }),
      on_demand: { enabled: true, used_cents: 500, limit_cents: 1000, remaining_cents: 500 },
      personal_budget: { used_cents: 100, limit_cents: 1000, remaining_cents: 900 },
      team_pool: { used_cents: 200, limit_cents: 2000, remaining_cents: 1800 },
    }, { locale });
    assert.ok(expired.includes(copy.unavailable));
    assert.ok(expired.includes("50%"));
    assert.doesNotMatch(expired, />100%</);
    assert.doesNotMatch(expired, /67%|56%|45%|2025-01-01|2025-02-01/);
    assert.doesNotMatch(expired, /Auto 剩余|Auto left|API 剩余|API left|套餐总额度|Plan total/);
    assert.match(expired, locale === "zh" ? /按需用量/ : /On-demand/);
    assert.match(expired, locale === "zh" ? /个人消费限额/ : /Personal spending cap/);
    assert.match(expired, locale === "zh" ? /团队共享额度/ : /Shared team pool/);
  }

  // Without a unified weekly field, legacy Auto/API readings and billing
  // dates remain available.
  const legacyAutoApi = renderCursor({
    billing_cycle_start: "2025-01-01",
    billing_cycle_end: "2025-02-01",
    plan: cursorPlan({ auto_pct: 20, api_pct: 40, total_pct: 10 }),
  }, { locale: "en" });
  assert.match(legacyAutoApi, /API left/);
  assert.ok(legacyAutoApi.includes(">Auto<"));
  assert.match(legacyAutoApi, /2025-02-01/);
  assert.doesNotMatch(legacyAutoApi, /Plan total|Shared weekly/);

  const monthlyResetAt = Date.now() + 12 * dayMs + 5 * 3_600_000 + 15 * 60_000;
  const monthlyResetStamp = formatResetStamp(monthlyResetAt);
  const monthlyOnDemand = (overrides = {}) => ({
    enabled: true, used_cents: 93, limit_cents: 1000, remaining_cents: 907,
    period_start: Date.now() - dayMs, resets_at: monthlyResetAt, ...overrides,
  });
  assert.notEqual(monthlyResetStamp, weeklyResetStamp);

  // Validated monthly on-demand data replaces stale summary values, converts
  // currency, and keeps its reset separate from the shared weekly reset.
  for (const [locale, currency, expected] of [
    ["en", "usd", /\$0\.93 of \$10\.00 used/],
    ["zh", "usd", /已用 \$0\.93 \/ \$10\.00/],
    ["zh", "cny", /已用 ¥6\.51 \/ ¥70\.00/],
  ]) {
    const html = renderCursor({
      billing_cycle_start: "2025-01-01",
      billing_cycle_end: "2025-02-01",
      plan: cursorPlan({ weekly: { used_pct: 25, reset_at: weeklyResetAt } }),
      on_demand: monthlyOnDemand(),
    }, { locale, currency, resetDisplay: { countdown: false, datetime: true } });
    assert.match(html, expected);
    assert.ok(html.includes(weeklyResetStamp));
    assert.ok(html.includes(monthlyResetStamp));
    assert.doesNotMatch(html, /2025-01-01|2025-02-01/);
    if (currency === "cny") assert.doesNotMatch(html, /\$/);
  }

  const monthlyAndBilling = renderCursor({
    billing_cycle_start: "2025-01-01",
    billing_cycle_end: "2025-02-01",
    plan: cursorPlan({ auto_pct: 20 }),
    on_demand: monthlyOnDemand(),
  }, { locale: "en", resetDisplay: { countdown: false, datetime: true } });
  assert.ok(monthlyAndBilling.includes(monthlyResetStamp));
  assert.match(monthlyAndBilling, /2025-01-01/);
  assert.match(monthlyAndBilling, /2025-02-01/);
  assert.match(monthlyAndBilling, /\$0\.93 of \$10\.00 used/);

  const monthlyPrimary = renderCursor({
    plan: cursorPlan({ weekly: { used_pct: 5, reset_at: weeklyResetAt } }),
    on_demand: monthlyOnDemand(),
  }, { locale: "en", resetDisplay: { countdown: false, datetime: true } });
  assert.match(monthlyPrimary, /On-demand left · \$0\.93 of \$10\.00 used/);
  assert.ok(monthlyPrimary.includes(monthlyResetStamp));
  const legacyPrimary = renderCursor({
    plan: cursorPlan({ weekly: { used_pct: 5, reset_at: weeklyResetAt } }),
    on_demand: { enabled: true, used_cents: 93, limit_cents: 1000, remaining_cents: 907 },
  }, { locale: "en" });
  assert.match(legacyPrimary, /On-demand left/);
  assert.doesNotMatch(legacyPrimary, /On-demand left ·|\$0\.93/);

  const disabledMonthly = renderCursor({
    on_demand: monthlyOnDemand({ enabled: false }),
  }, { locale: "en", resetDisplay: { countdown: false, datetime: true } });
  assert.match(disabledMonthly, /\$0\.93 of \$10\.00 used/);
  assert.ok(disabledMonthly.includes(monthlyResetStamp));
  assertMoneyOnly(disabledMonthly);
  assert.doesNotMatch(disabledMonthly, /\$9\.07|enabled/i);
  const disabledLegacy = renderCursor({
    on_demand: { enabled: false, used_cents: 93, limit_cents: 1000, remaining_cents: 907 },
  }, { locale: "en" });
  assert.doesNotMatch(disabledLegacy, /On-demand|\$0\.93/);

  // Cached monthly values disappear once their own period ends or before it
  // starts, while legacy readings without bounds still render.
  const expiredMonthly = renderCursor({
    plan: cursorPlan({ weekly: { used_pct: 25, reset_at: weeklyResetAt } }),
    on_demand: monthlyOnDemand({ resets_at: Date.now() - 60_000 }),
  }, { locale: "en" });
  assert.ok(expiredMonthly.includes(sharedWeeklyCopy.en.label));
  assert.doesNotMatch(expiredMonthly, /On-demand|\$0\.93/);
  const futureMonthly = renderCursor({
    on_demand: monthlyOnDemand({ period_start: Date.now() + dayMs }),
  }, { locale: "en" });
  assert.doesNotMatch(futureMonthly, /On-demand|\$0\.93/);

  // A zero cap never becomes a percentage and overage stays visible without
  // a negative remaining amount. A true zero spend remains a valid reading.
  const zeroCap = renderCursor({
    on_demand: monthlyOnDemand({ used_cents: 500, limit_cents: 0, remaining_cents: 0 }),
  }, { locale: "en", resetDisplay: { countdown: false, datetime: true } });
  assert.match(zeroCap, /On-demand · \$5\.00 of \$0\.00 used/);
  assert.ok(zeroCap.includes(monthlyResetStamp));
  assertMoneyOnly(zeroCap);
  const legacyZeroCap = renderCursor({
    on_demand: { enabled: true, used_cents: 500, limit_cents: 0, remaining_cents: 0 },
  }, { locale: "en" });
  assert.match(legacyZeroCap, /\$5\.00 used/);
  assert.doesNotMatch(legacyZeroCap, /\$0\.00|%/);
  const zeroUsed = renderCursor({
    plan: cursorPlan({ weekly: { used_pct: 25, reset_at: weeklyResetAt } }),
    on_demand: monthlyOnDemand({ used_cents: 0, limit_cents: 1000, remaining_cents: 1000 }),
  }, { locale: "en", resetDisplay: { countdown: false, datetime: true } });
  assert.match(zeroUsed, />100%</);
  assert.match(zeroUsed, /\$0\.00 of \$10\.00 used/);
  assert.ok(zeroUsed.includes(monthlyResetStamp));
  const overage = renderCursor({
    plan: cursorPlan({ weekly: { used_pct: 25, reset_at: weeklyResetAt } }),
    on_demand: monthlyOnDemand({ used_cents: 1200, limit_cents: 1000, remaining_cents: 0 }),
  }, { locale: "en", resetDisplay: { countdown: false, datetime: true } });
  assert.match(overage, />0%</);
  assert.match(overage, /\$12\.00 of \$10\.00 used/);
  assert.ok(overage.includes(monthlyResetStamp));
  assert.doesNotMatch(overage, /-20%/);

  // Summary projection follows the same single-mode rule and weekly delta.
  const summaryNow = 1_000_000_000;
  const summaryResetAt = summaryNow + 3 * dayMs;
  for (const lang of [zh, en]) {
    const summary = cursorSummaryQuota(
      cursorSnapshot({
        billing_cycle_start: "2025-01-01",
        billing_cycle_end: "2025-02-01",
        plan: cursorPlan({
          total_pct: 55, auto_pct: 33, api_pct: 44,
          weekly: { used_pct: 25, reset_at: summaryResetAt },
        }),
      }),
      { cursor: {
        weekly: { pct: 12, samples: 2 },
        cursor_auto: { pct: 70, samples: 2 },
        cursor_api: { pct: 80, samples: 2 },
        cursor_total: { pct: 90, samples: 2 },
      } },
      translate(lang),
      summaryNow,
    );
    assert.equal(summary.metrics.length, 1);
    assert.equal(summary.metrics[0].label, lang["cursor.sharedWeekly"]);
    assert.equal(summary.metrics[0].title, lang["cursor.sharedWeeklyNote"]);
    assert.equal(summary.metrics[0].note, lang["cursor.sharedWeeklyWithGrok"]);
    assert.equal(summary.metrics[0].usedPct, 25);
    assert.equal(summary.metrics[0].resetAt, summaryResetAt);
    assert.deepEqual(summary.metrics[0].delta, { pct: 12, samples: 2 });
    assert.equal(summary.empty, null);
    assert.equal(summary.cycleResetAt, null);
    assert.equal(summary.cycleResetDate, null);
  }
  const expiredSummary = cursorSummaryQuota(
    cursorSnapshot({
      billing_cycle_end: "2025-02-01",
      plan: cursorPlan({
        auto_pct: 33,
        weekly: { used_pct: 0, reset_at: summaryNow },
      }),
    }),
    { cursor: { weekly: { pct: 12, samples: 2 } } },
    translate(zh),
    summaryNow,
  );
  assert.deepEqual(expiredSummary.metrics, []);
  assert.equal(expiredSummary.empty, zh["cursor.sharedWeeklyUnavailable"]);
  assert.equal(expiredSummary.cycleResetAt, null);
  assert.equal(expiredSummary.cycleResetDate, null);

  const legacySummary = cursorSummaryQuota(
    cursorSnapshot({
      billing_cycle_start: "2025-01-01",
      billing_cycle_end: "2025-02-01",
      plan: cursorPlan({ auto_pct: 20, api_pct: 30 }),
    }),
    { cursor: { cursor_auto: { pct: 10, samples: 2 } } },
    translate(en),
    summaryNow,
  );
  assert.deepEqual(legacySummary.metrics.map((m) => m.label), ["Auto", "API"]);
  assert.equal(legacySummary.metrics[0].delta.pct, 10);
  assert.equal(legacySummary.cycleResetDate, "2025-02-01");
  assert.equal(legacySummary.cycleResetAt, Date.parse("2025-02-01"));

  const renderClaude = (used, total, other = []) => renderToStaticMarkup(
    createElement(I18nProvider, null, createElement(QuotaEntryCard, {
      accent: "#d97948",
      entry: {
        label: "demo", status: "ok", updatedAt: 1000,
        windows: [...other, { key: "extra_usage", used, total, unit: "$" }],
      },
    }))
  );
  const renderPlan = (provider, values, extras = {}) => renderToStaticMarkup(
    createElement(I18nProvider, null, createElement(QuotaEntryCard, {
      provider, accent: "#ff6900",
      entry: { ...plan("sample", values), updatedAt: 1000, label: "sample", ...extras },
    }))
  );
  const longcat = renderPlan("longcat", {}, { windows: [
    { key: "quota", usedPercent: 20, used: 20, total: 100 },
    { key: "fuel", usedPercent: 75, used: 150, total: 200, resetsAt: 1893456000000 },
  ] });
  assert.match(longcat, /50 \/ 200/);
  assert.match(longcat, /最早到期时间|First fuel pack expiry/);
  assert.match(longcat, /25%/);
  const fuelOnly = renderPlan("longcat", {}, { message: "partial",
    windows: [{ key: "fuel", used: 75, resetsAt: 1893456000000 }],
  });
  assert.match(fuelOnly, /主配额暂不可用|Main quota unavailable/);
  assert.match(fuelOnly, /剩余 75|75 tokens left/);
  assert.doesNotMatch(fuelOnly, /p-qcard__ringnum/);
  const stepTotal = renderPlan("stepfun", { credits: 10 });
  assert.match(stepTotal, /积分合计|Combined credits/);
  assert.match(stepTotal, /90%/);
  const monthlyBailian = renderPlan("alibabatoken", { monthly: 25 });
  assert.match(monthlyBailian, /75%/);
  assert.match(monthlyBailian, /订阅月额度|Billing month/);
  const mimoCredits = renderPlan("mimo", { credits: 0 }, { message: "partial" });
  assert.match(mimoCredits, /100%/);
  assert.match(mimoCredits, /余额暂不可用|Balance unavailable/);
  assert.doesNotMatch(mimoCredits, /p-qbal__num/);
  const mimoBalance = renderPlan("mimo", {}, {
    message: "partial", planName: "Plan", balance: { amount: 0, currency: "CNY" },
  });
  assert.match(mimoBalance, /套餐用量暂不可用|Plan usage unavailable/);
  assert.match(mimoBalance, /0\.00/);
  assert.doesNotMatch(mimoBalance, /p-qcard__ringnum/);
  const renderCredits = used => renderToStaticMarkup(
    createElement(I18nProvider, null, createElement(QuotaEntryCard, {
      accent: "#1d9bf0",
      entry: {
        label: "Grok", status: "ok", updatedAt: 1000,
        windows: [{ key: "credits", used, total: 50 }],
      },
    }))
  );
  assert.doesNotMatch(renderCredits(null), /100%|p-qcard__ringnum/);
  assert.match(renderCredits(0), /100%/);
  // Grok 的本地 CLI 登录与手动 Token 是两条并列来源：卡头要标明来源，
  // 登录失效、登录过期、查询失败与额度周期重置必须各自可辨。
  const grokEntry = (credentialId, status = "ok", extras = {}) => ({
    credentialId, label: credentialId === "local" ? "Grok CLI 账号" : "Grok manual",
    status, updatedAt: 1000, windows: [], ...extras,
  });
  // Summary must keep separate plan windows and avoid counting the local estimate twice.
  const goAccounts = [estimate, { ...manualA, label: "Go Alpha", updatedAt: Date.now() },
    { ...manualB, label: "Go Beta", updatedAt: Date.now() }];
  const goGroup = summaryCredentialGroup("opencodego", goAccounts);
  assert.deepEqual(goGroup.entries.map(e => e.credentialId), ["account-a", "account-b"]);
  assert.equal(summaryCredentialGroup("opencodego", [estimate, manualA]), undefined);
  assert.deepEqual(summaryCredentialGroup("opencodego", [estimate, expired]).entries, [estimate, expired]);
  assert.deepEqual(summaryCredentialGroup("opencodego", [manualA, expired]).entries, [manualA, expired]);
  for (const provider of ["gemini", "minimax", "deepseek"]) {
    assert.equal(summaryCredentialGroup(provider, [manualA]), undefined);
    assert.deepEqual(summaryCredentialGroup(provider, [manualA, manualB]).entries, [manualA, manualB]);
  }
  const groupHtml = renderWithLocale(SummaryCredentialGroup, { ...goGroup, accent: "#f80" }, "zh");
  assert.equal(groupHtml.split('data-quota-source="official"').length - 1, 2);
  assert.match(groupHtml, /Go Alpha.*90%.*Go Beta.*80%.*70%/s);
  const miniGroup = summaryCredentialGroup("minimax", [
    { ...miniUnlimitedManual, label: "Mini Alpha", updatedAt: Date.now() },
    { ...plan("local", { weekly: 25 }), label: "Mini Beta", updatedAt: Date.now() },
  ]);
  const miniHtml = renderWithLocale(SummaryCredentialGroup, { ...miniGroup, accent: "#0b7" }, "zh");
  assert.match(miniHtml, /Mini Alpha.*data-minimax-weekly-unlimited.*Mini Beta.*75%/s);
  assert.equal(miniHtml.split("data-minimax-weekly-unlimited").length - 1, 1);

  const renderGrokCard = (entry, locale) => renderWithLocale(QuotaEntryCard, {
    provider: "grok", accent: "#1d9bf0", entry,
  }, locale);
  const grokCopy = {
    zh: {
      local: "本地登录", manual: "手动 Token", loginExpired: "登录已过期",
      loginInvalid: "登录失效", queryFailed: "查询失败",
      reset: "额度周期已重置", pending: "待接入",
      noCurrent: /暂无当前额度/,
    },
    en: {
      local: "Local login", manual: "Manual Token", loginExpired: "Login expired",
      loginInvalid: "Login invalid", queryFailed: "Query failed",
      reset: "Quota period reset", pending: "Pending",
      noCurrent: /No current quota/,
    },
  };
  for (const [locale, copy] of Object.entries(grokCopy)) {
    const local = renderGrokCard(grokEntry("local"), locale);
    assert.ok(local.includes('data-quota-source="local"') && local.includes(copy.local),
      `Missing ${locale} Grok local source badge`);
    const manual = renderGrokCard(grokEntry("manual"), locale);
    assert.ok(manual.includes('data-quota-source="manual"') &&
      manual.includes(copy.manual) && !manual.includes(copy.local),
    `Grok manual source badge wrong in ${locale}`);
    const pending = renderGrokCard(grokEntry("local", "pending", {
      message: "Grok 登录态不可用",
    }), locale);
    assert.ok(pending.includes(copy.loginInvalid) && !pending.includes(copy.pending),
      `Grok invalid login was not distinguished in ${locale}`);
    const expired = renderGrokCard(grokEntry("local", "expired", {
      message: "Token 已过期，请重新运行 grok login",
    }), locale);
    assert.ok(expired.includes(copy.loginExpired),
      `Grok expired login was not distinguished in ${locale}`);
    const failed = renderGrokCard(grokEntry("local", "error", {
      message: "Grok 额度网络错误",
    }), locale);
    assert.ok(failed.includes(copy.queryFailed),
      `Grok query failure was not distinguished in ${locale}`);
    const reset = renderGrokCard(grokEntry("local", "ok", {
      windows: [{ key: "weekly", usedPercent: 20, resetsAt: 1000 }],
    }), locale);
    assert.ok(reset.includes(copy.reset) && !copy.noCurrent.test(reset),
      `Grok quota reset was not distinguished in ${locale}`);
  }
  for (const key of [
    "credentials.grokLoginExpired", "credentials.grokLoginInvalid",
    "credentials.grokQuotaResetHint", "credentials.grokNoAccount",
    "credentials.sourceLocalLogin", "credentials.sourceManualToken",
    "credentials.localEmptyTitleDualGrok", "credentials.localEmptyHintDualGrok",
  ]) {
    for (const lang of [zh, en]) assert(lang[key], `Missing ${key}`);
  }
  const creditOnly = renderClaude(25, 100);
  assert.match(creditOnly, /75%/);
  assert.match(creditOnly, /\$25\.00/);
  assert.match(creditOnly, /\$100\.00/);
  const unknown = renderClaude(null, 50);
  assert.match(unknown, /\$50\.00/);
  assert.doesNotMatch(unknown, /\$0\.00|p-qcard__ringnum/);
  const subscription = renderClaude(100, 100, [{ key: "weekly", usedPercent: 33 }]);
  assert.match(subscription, /67%/);
  assert.match(subscription, /\$100\.00/);
  assert(agents.PRESENCE_PROVIDERS.includes("gemini"));
  assert(agents.CREDENTIAL_AGENTS.includes("gemini"));
  assert(!agents.canAddCredential("gemini"));
  // Grok: local CLI login and manual Tokens are parallel sources.
  assert(agents.isLocalAgent("grok"));
  assert(agents.isDualModeAgent("grok"));
  assert(agents.canAddCredential("grok"));
  assert.equal(agents.localOnlyMode("grok", false), true);
  assert.equal(agents.localOnlyMode("grok", true), false);
  assert(agents.isLocalCollectAgent("gemini"));
  assert(overview.USAGE_AGENT_IDS.includes("gemini"));
  assert(logs.LOG_SOURCES.includes("gemini"));
  assert.equal(logs.sourceLabel("gemini"), "Gemini CLI");
  assert.equal(compare.LOCAL_COMPARE_SOURCE.gemini, "gemini");
  assert.equal(compare.remoteSourceOf("gemini"), undefined);
  const syncCfg = (overrides = {}) => ({
    enabled: true, device_token: "token", device_id: "dev-1", ...overrides,
  });
  assert.equal(compare.isRemoteSyncUsable(syncCfg()), true);
  assert.equal(compare.isRemoteSyncUsable(syncCfg({ enabled: false })), false);
  assert.equal(compare.isRemoteSyncUsable(syncCfg({ device_token: "" })), false);
  assert.equal(compare.isRemoteSyncUsable(syncCfg({ device_id: "" })), true);
  assert.equal(compare.canExcludeLocalDevice(syncCfg()), true);
  assert.equal(compare.canExcludeLocalDevice(syncCfg({ device_id: " dev-1 " })), true);
  assert.deepEqual(compare.compareRemotePlan(syncCfg(), "all"), {
    resetToLocal: false, useRemote: true, degraded: false,
  });
  assert.deepEqual(compare.compareRemotePlan(syncCfg(), "dev-2"), {
    resetToLocal: false, useRemote: true, degraded: false,
  });
  for (const invalidLocal of [
    syncCfg({ device_id: "" }),
    syncCfg({ device_id: " \t\n " }),
    syncCfg({ device_id: undefined }),
    { enabled: true, device_token: "token" },
  ]) {
    assert.equal(compare.canExcludeLocalDevice(invalidLocal), false);
    assert.deepEqual(compare.compareRemotePlan(invalidLocal, "all"), {
      resetToLocal: false, useRemote: false, degraded: true,
    });
    assert.deepEqual(compare.compareRemotePlan(invalidLocal, "dev-2"), {
      resetToLocal: false, useRemote: true, degraded: false,
    });
  }
  for (const unavailable of [
    null,
    syncCfg({ enabled: false }),
    syncCfg({ device_token: "" }),
  ]) {
    assert.deepEqual(compare.compareRemotePlan(unavailable, "all"), {
      resetToLocal: false, useRemote: false, degraded: false,
    });
    assert.deepEqual(compare.compareRemotePlan(unavailable, "local"), {
      resetToLocal: false, useRemote: false, degraded: false,
    });
    assert.deepEqual(compare.compareRemotePlan(unavailable, "dev-2"), {
      resetToLocal: true, useRemote: false, degraded: false,
    });
  }
  for (const lang of [zh, en]) {
    assert(lang["settings.agentGeminiDesc"]);
    assert(lang["stats.geminiHint"]);
    assert(lang["stats.geminiQuota"]);
  }
  assert(agents.PRESENCE_PROVIDERS.includes("copilot"));
  assert(!agents.CREDENTIAL_AGENTS.includes("copilot"));
  assert(agents.isLocalCollectAgent("copilot"));
  assert(overview.USAGE_AGENT_IDS.includes("copilot"));
  assert.equal(overview.agentLabel("copilot"), "GitHub Copilot CLI");
  assert(logs.LOG_SOURCES.includes("copilot"));
  assert.equal(logs.sourceLabel("copilot"), "GitHub Copilot CLI");
  assert.equal(compare.LOCAL_COMPARE_SOURCE.copilot, "copilot");
  assert.equal(compare.remoteSourceOf("copilot"), undefined);
  for (const lang of [zh, en]) {
    assert(lang["settings.agentCopilotDesc"]);
    assert(lang["stats.copilotHint"]);
  }
  assert(isCredResettableError("读取凭证失败：凭证文件解析失败（kilo）"));
  for (const message of ["系统凭据库不可用", "无法验证加密凭证", "凭证文件版本不受支持", "无法访问凭证文件"]) {
    assert(!isCredResettableError(message));
  }
  for (const id of ["kilo", "synthetic"]) {
    assert(agents.CREDENTIAL_AGENTS.includes(id));
    assert(agents.PRESENCE_PROVIDERS.includes(id));
    assert(agents.canAddCredential(id));
    assert.equal(agents.CREDENTIAL_AGENT_KIND[id], "apiKey");
    const option = agents.AGENT_VISIBILITY_OPTIONS.find((item) => item.id === id);
    assert.equal(option.label, model.sourceLabelOf(id));
    for (const lang of [zh, en]) {
      assert(lang[option.descriptionKey]);
      assert(lang[`credentials.guide.${id}`]);
      assert(lang[`credentials.guideBrief.${id}`]);
    }
  }
  for (const key of ["flash_lite", "subscription", "search_hourly"]) {
    for (const lang of [zh, en]) assert(lang[`credentials.windowTitle.${key}`]);
  }
  const sample = (source, ts, key, pct, label = "A") => ({
    source, ts, label, login_period: "sample-" + label, windows: key ? [{ key, used_pct: pct, reset_at: null }] : [],
  });
  for (const [source, key] of [["minimax", "interval"], ["opencodego", "monthly"], ["grok", "credits"], ["grok", "weekly"], ["qoder", "qoder_org"], ["alibaba", "monthly"]]) {
    const provider = [
      sample(source, 2, key, 0), sample(source, 1, "weekly", 90),
      sample(source, 1, "weekly", 30, "B"),
      { ...sample(source, 2, null, null, "B"), message: "expired" },
    ];
    const active = model.buildCockpitSeries({ zai: [], agent: [], accounts: null, provider });
    assert.equal(active.length, 1);
    assert.deepEqual(active[0].windows.map(w => w.key), [key]);
    assert.equal(model.worstRemainingOf(active[0]), 100);
    for (const lang of [zh, en]) assert.notEqual(windowLabel(k => lang[k], key), key);
  }
  // A visibility switch applies to history, hints, local probes and live refreshes.
  const hidden = Object.fromEntries(Object.keys(agents.loadAgentVisibility()).map(id => [id, false]));
  const visible = (...ids) => model.quotaScope({
    ...hidden, ...Object.fromEntries(ids.map(id => [id, true])),
  });
  assert.deepEqual(visible("copilot", "moonshot", "deepseek").sources, []);
  assert.deepEqual(visible("dsh"), {
    sources: ["deepseek"], cli: [], providers: ["deepseek"], zai: false,
  });
  assert.deepEqual(visible("dsh", "deepseek", "moonshot"), visible("dsh"));
  assert.equal(model.sourceLabelOf("deepseek"), "DeepSeek");
  assert.deepEqual(visible("zai", "gemini", "longcat"), {
    sources: ["zai", "gemini", "longcat"], cli: ["gemini"], providers: ["longcat"], zai: true,
  });
  for (const id of model.QUOTA_COCKPIT_SOURCES.filter(id => id !== "deepseek")) {
    const only = visible(id);
    assert.deepEqual(only.sources, [id]);
    assert.equal(Number(only.zai) + only.cli.length + only.providers.length, 1);
  }
  const probed = [];
  const refresh = await providerRefreshTargets(
    visible("grok", "minimax", "opencodego", "stepfun", "longcat", "mimo", "copilot", "gemini"),
    new Set(["qoder", "longcat", "opencodego"]),
    async source => {
      probed.push(source);
      if (source === "mimo") throw new Error("private");
      return source !== "longcat"; // Removed after the most recent local sample.
    }
  );
  assert.deepEqual(probed, ["minimax", "opencodego", "longcat", "mimo", "stepfun", "grok"]);
  assert.deepEqual(refresh, {
    targets: [
      { source: "minimax", expected: false },
      { source: "opencodego", expected: true },
      { source: "stepfun", expected: true },
      { source: "grok", expected: true },
    ],
    failed: ["mimo"],
  });
  const deepseekScope = visible("dsh");
  const deepseekRefresh = (keyProbe, grantProbe) => providerRefreshTargets(
    deepseekScope, new Set(["deepseek"]), keyProbe, grantProbe
  );
  assert.deepEqual(await deepseekRefresh(async () => false, async () => true), {
    targets: [{ source: "deepseek", expected: true }], failed: [],
  });
  assert.deepEqual(await deepseekRefresh(async () => true, async () => false), {
    targets: [{ source: "deepseek", expected: true }], failed: [],
  });
  assert.deepEqual(await deepseekRefresh(async () => true, async () => true), {
    targets: [{ source: "deepseek", expected: true }], failed: [],
  });
  let deepseekKeyProbes = 0;
  let deepseekGrantProbes = 0;
  assert.deepEqual(await deepseekRefresh(
    async () => { deepseekKeyProbes++; throw new Error("private-deepseek-key"); },
    async () => { deepseekGrantProbes++; return true; }
  ), {
    targets: [{ source: "deepseek", expected: true }], failed: [],
  });
  assert.equal(deepseekKeyProbes, 1);
  assert.equal(deepseekGrantProbes, 1);
  assert.deepEqual(await deepseekRefresh(
    async () => true,
    async () => { throw new Error("private-deepseek-grant"); }
  ), {
    targets: [{ source: "deepseek", expected: true }], failed: [],
  });
  assert.deepEqual(await deepseekRefresh(async () => false, async () => false), {
    targets: [], failed: [],
  });
  assert.deepEqual(await deepseekRefresh(
    async () => { throw new Error("private-deepseek-key"); },
    async () => false
  ), {
    targets: [], failed: ["deepseek"],
  });
  assert.deepEqual(await deepseekRefresh(
    async () => { throw new Error("private-deepseek-key"); },
    async () => { throw new Error("private-deepseek-grant"); }
  ), {
    targets: [], failed: ["deepseek"],
  });
  let oldDeepseekProbes = 0;
  assert.deepEqual(await providerRefreshTargets(
    visible("deepseek"), new Set(["deepseek"]),
    async () => { oldDeepseekProbes++; return true; },
    async () => { oldDeepseekProbes++; return true; }
  ), { targets: [], failed: [] });
  assert.equal(oldDeepseekProbes, 0);
  assert(!providerRefreshFailed([plan("local", {}, "pending")], false));
  assert(providerRefreshFailed([plan("local", {}, "pending")], true));
  const oldAccount = {
    ts: 1, account: "account-a", level: "max", weekly_pct: 25, hour5_pct: 10, mcp_pct: 0,
  };
  const singleZai = (currentFingerprint, zai = [oldAccount]) => model.buildCockpitSeries({
    zai, agent: [], provider: [], currentFingerprint,
    accounts: [{ fingerprint: "account-a", display_name: "Team A" }],
  });
  assert.equal(singleZai("account-a")[0].label, "Z.ai");
  assert.equal(singleZai("account-b")[0].label, "Z.ai·Team A");
  assert.equal(singleZai(null)[0].label, "Z.ai·Team A");
  const legacy = [{ ...oldAccount, account: null }];
  assert.equal(singleZai("account-b", legacy).length, 0);
  assert.equal(singleZai(null, legacy).length, 1);

  const providerSeries = provider => model.buildCockpitSeries({ zai: [], agent: [], accounts: null, provider });
  const step = providerSeries([
    sample("stepfun", 1, "weekly", 100),
    sample("stepfun", 2, "sub_credits", 25),
    sample("stepfun", 3, "topup_credits", 0),
  ]);
  assert.deepEqual(step[0].windows.map(w => w.key), ["topup_credits"]);
  assert.equal(model.worstRemainingOf(step[0]), 100);
  for (const lang of [zh, en]) {
    for (const key of ["quota", "fuel", "sub_credits", "topup_credits"]) {
      assert.equal(windowLabel(k => lang[k], key), lang["credentials.windowTitle." + key]);
    }
    assert.equal(windowLabel(k => lang[k], "credits", "stepfun"), lang["credentials.stepfun.combined"]);
    assert.equal(windowLabel(k => lang[k], "credits", "grok"), lang["dashboard.quota.win.credits"]);
  }
  const personal = providerSeries([
    sample("alibabatoken", 1, "credits", 90),
    sample("alibabatoken", 2, "monthly", 0),
  ]);
  assert.equal(model.worstRemainingOf(personal[0]), 100);
  assert.deepEqual(personal[0].windows.map(w => w.key), ["monthly"]);
  for (const lang of [zh, en]) {
    for (const [key, label] of [["credits", "team"], ["weekly", "weekly"], ["monthly", "monthly"]]) {
      assert.equal(windowLabel(k => lang[k], key, "alibabatoken"), lang["credentials.tokenPlan." + label]);
    }
    assert.equal(windowLabel(k => lang[k], "monthly", "alibaba"), lang["dashboard.quota.win.monthly"]);
  }
  const teamOnly = providerSeries([
    sample("qoder", 1, "credits", 98), sample("qoder", 2, "qoder_org", 25),
  ]);
  assert.deepEqual(teamOnly[0].windows.map(w => w.key), ["qoder_org"]);
  assert.equal(model.worstRemainingOf(teamOnly[0]), 75);
  assert.equal(model.latestSampleAtOf(teamOnly[0]), 2);
  const mixedAge = model.summarizeCockpit(providerSeries([
    sample("qoder", 1000, "credits", 40), sample("qoder", 2000, "credits", 30),
    sample("alibaba", 91000, "weekly", 90), { ...sample("alibaba", 95000, null, null, "B"), message: "error" },
  ]), 100000);
  assert.equal(mixedAge.earliestSampleAt, 2000);
  assert.equal(mixedAge.latestSampleAt, 91000);
  const grokMonthlyRow = (
    login_period, ts, used, resetAt, message = "本次未取得额度百分比"
  ) => ({
    source: "grok", ts, login_period, plan_type: null, label: "Grok amount",
    plan_name: null, balance: null, message, windows: [],
    ...(used == null ? {} : {
      grok_monthly: {
        used_usd: used,
        ...(resetAt === undefined ? {} : { reset_at: resetAt }),
      },
    }),
  });
  const amountOnly = providerSeries([grokMonthlyRow("grok-amount", 1000, 3.25, 5000)]);
  assert.equal(amountOnly.length, 1);
  assert.deepEqual(amountOnly[0].windows, []);
  assert.equal(amountOnly[0].grokMonthly?.usedUsd, 3.25);
  assert.equal(amountOnly[0].grokMonthly?.sampledAt, 1000);
  assert.equal(model.latestSampleAtOf(amountOnly[0]), 1000);
  assert.equal(model.currentGrokMonthlyOf(amountOnly[0], 1000)?.usedUsd, 3.25);
  assert.equal(model.currentGrokMonthlyOf(amountOnly[0], 5000), null);
  const amountSummary = model.summarizeCockpit(amountOnly, 1000);
  assert.equal(amountSummary.seriesCount, 1);
  assert.equal(amountSummary.windowCount, 0);
  assert.equal(amountSummary.averageRemaining, null);
  assert.equal(amountSummary.latestSampleAt, 1000);
  assert.equal(amountSummary.riskCounts.healthy + amountSummary.riskCounts.warning +
    amountSummary.riskCounts.critical, 0);
  assert.equal(model.latestSampleAtOf(providerSeries([
    grokMonthlyRow("grok-undated", 1200, 0, undefined),
  ])[0]), 1200);

  const amountLatest = providerSeries([
    grokMonthlyRow("grok-latest", 1000, 9.99, 5000),
    grokMonthlyRow("grok-latest", 2000, 3.25, 6000),
  ]);
  assert.equal(amountLatest.length, 1);
  assert.equal(amountLatest[0].grokMonthly?.usedUsd, 3.25);
  assert.equal(providerSeries([
    grokMonthlyRow("grok-latest", 1000, 9.99, 5000),
    grokMonthlyRow("grok-latest", 2000, null, undefined),
  ]).length, 0);
  assert.equal(providerSeries([
    grokMonthlyRow("grok-latest", 1000, 9.99, 5000),
    grokMonthlyRow("grok-latest", 2000, null, undefined, "Grok quota unavailable"),
  ]).length, 0);
  const amountExpired = providerSeries([
    grokMonthlyRow("grok-latest", 1000, 9.99, 9000),
    grokMonthlyRow("grok-latest", 2000, 3.25, 3000),
  ]);
  assert.equal(amountExpired[0].grokMonthly?.usedUsd, 3.25);
  assert.equal(model.currentGrokMonthlyOf(amountExpired[0], 3000), null);
  const amountReplaced = providerSeries([
    grokMonthlyRow("grok-latest", 1000, 9.99, 9000),
    {
      ...sample("grok", 2000, "weekly", 40, "Grok replaced"),
      login_period: "grok-latest",
    },
  ]);
  assert.equal(amountReplaced.length, 1);
  assert.equal(amountReplaced[0].grokMonthly, null);
  assert.equal(model.worstRemainingOf(amountReplaced[0]), 60);

  const mixedAmount = providerSeries([
    grokMonthlyRow("grok-amount-mixed", 1000, 3.25, 5000),
    sample("minimax", 900, "weekly", 20),
  ]);
  assert.equal(mixedAmount.length, 2);
  const mixedAmountSummary = model.summarizeCockpit(mixedAmount, 1000);
  assert.equal(mixedAmountSummary.seriesCount, 2);
  assert.equal(mixedAmountSummary.windowCount, 1);
  assert.equal(mixedAmountSummary.averageRemaining, 80);
  assert.equal(mixedAmountSummary.riskCounts.healthy, 1);
  assert.equal(mixedAmountSummary.earliestSampleAt, 900);
  assert.equal(mixedAmountSummary.latestSampleAt, 1000);

  const translateLang = lang => (key, vars = {}) =>
    String(lang[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? "");
  const amountCardSeries = amountOnly[0];
  for (const [locale, lang, expected] of [
    ["zh", zh, "本月已用 $3.25"], ["en", en, "Used this month $3.25"],
  ]) {
    const html = renderWithLocale(InstrumentCard, {
      series: amountCardSeries, nowMs: 1000, t: translateLang(lang),
    }, locale);
    assert.ok(html.includes(expected), `Missing ${locale} Grok monthly amount`);
    assert.ok(!html.includes(lang["dashboard.quota.noCurrentQuota"]),
      `${locale} amount-only card rendered the empty gauge`);
    assert.ok(!html.includes("db-qc-instrument__foot"),
      `${locale} amount-only card rendered an empty percentage sparkline`);
  }
  const expiredAmountCard = renderWithLocale(InstrumentCard, {
    series: amountCardSeries, nowMs: 5000, t: translateLang(zh),
  });
  assert.ok(!expiredAmountCard.includes("$3.25"),
    "Expired Grok monthly amount stayed visible");
  assert.ok(expiredAmountCard.includes(zh["dashboard.quota.noCurrentQuota"]),
    "Expired amount-only card lost its current-quota state");

  const deepseekRow = (login_period, label, amount, currency, extras = {}) => ({
    source: "deepseek", ts: 1000, login_period, plan_type: null, label,
    plan_name: null, message: null, windows: [],
    balance: amount == null ? null : { amount, currency },
    ...extras,
  });
  const deepseekLocal = providerSeries([
    deepseekRow("ds-local", "DSH 登录", 13.75, "CNY"),
  ]);
  assert.equal(deepseekLocal.length, 1);
  assert.equal(deepseekLocal[0].source, "deepseek");
  assert.equal(deepseekLocal[0].accountName, "DSH 登录");
  assert.deepEqual(deepseekLocal[0].windows, []);
  assert.equal(deepseekLocal[0].grokMonthly, null);
  assert.deepEqual(deepseekLocal[0].platformBalance, {
    amount: 13.75, currency: "CNY", sampledAt: 1000, apiUnavailable: false,
  });
  assert.deepEqual(model.validDeepSeekPlatformBalance({
    amount: 0, currency: " CNY ",
  }), { amount: 0, currency: "CNY" });
  const deepseekTrimmed = providerSeries([
    deepseekRow("ds-trimmed", "Trimmed", 0, " CNY "),
  ]);
  assert.equal(deepseekTrimmed[0].platformBalance?.currency, "CNY");
  assert.equal(model.latestSampleAtOf(deepseekLocal[0]), 1000);
  const deepseekSummary = model.summarizeCockpit(deepseekLocal, 1000);
  assert.equal(deepseekSummary.seriesCount, 1);
  assert.equal(deepseekSummary.windowCount, 0);
  assert.equal(deepseekSummary.averageRemaining, null);
  assert.equal(deepseekSummary.latestSampleAt, 1000);
  assert.equal(
    deepseekSummary.riskCounts.healthy + deepseekSummary.riskCounts.warning +
      deepseekSummary.riskCounts.critical,
    0
  );

  const deepseekAccounts = providerSeries([
    deepseekRow("ds-zero", "Key zero", 0, "USD", {
      ts: 2000,
      balance: {
        amount: 0, currency: "USD", granted: 99, toppedUp: 88, totalCost: 77,
      },
    }),
    deepseekRow("ds-neg", "Key negative", -2.5, "CNY", { ts: 3000 }),
  ]);
  assert.equal(deepseekAccounts.length, 2);
  const deepseekZero = deepseekAccounts.find(s => s.id === "deepseek:ds-zero");
  const deepseekNegative = deepseekAccounts.find(s => s.id === "deepseek:ds-neg");
  assert.deepEqual(deepseekZero?.platformBalance, {
    amount: 0, currency: "USD", sampledAt: 2000, apiUnavailable: false,
  });
  assert.deepEqual(deepseekNegative?.platformBalance, {
    amount: -2.5, currency: "CNY", sampledAt: 3000, apiUnavailable: false,
  });

  for (const invalid of [
    deepseekRow("ds-invalid", "Bad", Number.NaN, "CNY"),
    deepseekRow("ds-invalid", "Bad", Number.POSITIVE_INFINITY, "USD"),
    deepseekRow("ds-invalid", "Bad", 13.75, ""),
    deepseekRow("ds-invalid", "Bad", 13.75, " "),
    deepseekRow("ds-invalid", "Bad", null, "CNY"),
    deepseekRow("ds-invalid", "Bad", 13.75, "CNY", {
      balance: { amount: 13.75 },
    }),
    deepseekRow("ds-invalid", "Bad", 13.75, "CNY", {
      balance: {
        amount: Number.NaN, currency: "CNY", granted: 50, toppedUp: 40,
      },
    }),
  ]) {
    assert.equal(providerSeries([invalid]).length, 0,
      "Invalid DeepSeek platform balance produced a series");
  }
  assert.equal(providerSeries([
    deepseekRow("ds-stale", "DSH 登录", 9.99, "CNY", { ts: 1000 }),
    deepseekRow("ds-stale", "DSH 登录", null, "CNY", {
      ts: 2000, message: "API Key 无效或已过期",
    }),
  ]).length, 0);
  assert.equal(providerSeries([
    deepseekRow("ds-stale", "DSH 登录", 9.99, "CNY", { ts: 1000 }),
    deepseekRow("ds-stale", "DSH 登录", Number.NaN, "CNY", { ts: 2000 }),
  ]).length, 0);
  assert.equal(providerSeries([
    deepseekRow("ds-marker", "Marker", 13.75, "CNY", {
      message: "本次未取得额度百分比",
    }),
  ]).length, 0);
  assert.equal(providerSeries([{
    ...deepseekRow("ds-pct", "Percent only", null, "CNY"),
    windows: [{ key: "weekly", used_pct: 20, reset_at: null }],
  }]).length, 0);
  const deepseekLatest = providerSeries([
    deepseekRow("ds-latest", "DSH 登录", 13.75, "CNY", { ts: 1000 }),
    deepseekRow("ds-latest", "DSH 登录", 5.5, "CNY", { ts: 2000 }),
  ]);
  assert.equal(deepseekLatest.length, 1);
  assert.equal(deepseekLatest[0].platformBalance?.amount, 5.5);

  const deepseekWarned = providerSeries([
    deepseekRow("ds-warn", "Warned", 13.75, "CNY", {
      ts: 1000,
      balance: { amount: 13.75, currency: "CNY", apiUnavailable: true },
    }),
    deepseekRow("ds-normal", "Normal", 0, "USD", { ts: 1000 }),
  ]);
  const deepseekWarnedCard = deepseekWarned.find(s => s.accountName === "Warned");
  const deepseekNormalCard = deepseekWarned.find(s => s.accountName === "Normal");
  assert.equal(deepseekWarnedCard?.platformBalance?.apiUnavailable, true);
  assert.deepEqual(deepseekWarnedCard?.windows, []);
  assert.equal(deepseekNormalCard?.platformBalance?.apiUnavailable, false);
  const deepseekRecovered = providerSeries([
    deepseekRow("ds-recover", "Recovered", 13.75, "CNY", {
      ts: 1000,
      balance: { amount: 13.75, currency: "CNY", apiUnavailable: true },
    }),
    deepseekRow("ds-recover", "Recovered", 13.75, "CNY", { ts: 1010 }),
  ]);
  assert.equal(deepseekRecovered[0]?.platformBalance?.apiUnavailable, false);
  assert.equal(providerSeries([
    { ...deepseekRow(undefined, "No owner", 13.75, "CNY") },
  ]).length, 0);
  assert.equal(providerSeries([
    { ...deepseekRow("ds-remote", "Remote", 13.75, "CNY"), device_id: "device" },
  ]).length, 0);

  const deepseekMixed = model.buildCockpitSeries({
    zai: [],
    agent: [{
      source: "cursor", ts: 700, login_period: "cursor-ds", plan_type: "pro",
      windows: [{ key: "weekly", used_pct: 30, reset_at: 9000 }],
    }],
    provider: [
      deepseekRow("ds-local", "DSH 登录", 13.75, "CNY", { ts: 1000 }),
      grokMonthlyRow("grok-ds", 1000, 3.25, 5000),
    ],
    accounts: null,
  });
  assert.equal(deepseekMixed.length, 3);
  assert(deepseekMixed.some(
    s => s.source === "deepseek" && s.platformBalance?.amount === 13.75
  ));
  assert(deepseekMixed.some(
    s => s.source === "grok" && s.grokMonthly?.usedUsd === 3.25
  ));
  assert(deepseekMixed.some(
    s => s.source === "cursor" && s.windows.length === 1
  ));
  const deepseekMixedSummary = model.summarizeCockpit(deepseekMixed, 1000);
  assert.equal(deepseekMixedSummary.seriesCount, 3);
  assert.equal(deepseekMixedSummary.windowCount, 1);
  assert.equal(deepseekMixedSummary.averageRemaining, 70);
  assert.equal(deepseekMixedSummary.riskCounts.healthy, 1);

  const deepseekCardSeries = deepseekLocal[0];
  for (const [locale, lang, expected] of [
    ["zh", zh, "平台余额 13.75 CNY"],
    ["en", en, "Platform balance 13.75 CNY"],
  ]) {
    const html = renderWithLocale(InstrumentCard, {
      series: deepseekCardSeries, nowMs: 1000, t: translateLang(lang),
    }, locale);
    assert.ok(html.includes(expected),
      `Missing ${locale} DeepSeek platform balance label or currency`);
    assert.ok(!html.includes(lang["dashboard.quota.noCurrentQuota"]),
      `${locale} DeepSeek balance card rendered the empty gauge`);
    assert.ok(!html.includes("db-qc-instrument__foot") &&
      !html.includes("db-qc-gauge") && !html.includes("db-qc-risk"),
      `${locale} DeepSeek balance card invented percentage chrome`);
  }
  const deepseekZeroCard = renderWithLocale(InstrumentCard, {
    series: deepseekZero, nowMs: 3000, t: translateLang(zh),
  });
  assert.ok(deepseekZeroCard.includes("平台余额 0 USD"));
  const deepseekNegativeCard = renderWithLocale(InstrumentCard, {
    series: deepseekNegative, nowMs: 3000, t: translateLang(zh),
  });
  assert.ok(deepseekNegativeCard.includes("平台余额 -2.5 CNY"));

  for (const [locale, lang] of [["zh", zh], ["en", en]]) {
    const warning = lang["credentials.deepseek.balanceUnavailable"];
    const warnedHtml = renderWithLocale(InstrumentCard, {
      series: deepseekWarnedCard, nowMs: 3000, t: translateLang(lang),
    }, locale);
    assert.ok(warnedHtml.includes(warning) &&
      warnedHtml.includes("db-qc-platform-balance__warning") &&
      warnedHtml.includes("13.75 CNY") &&
      !warnedHtml.includes("db-qc-gauge") &&
      !warnedHtml.includes("db-qc-risk") &&
      !warnedHtml.includes("db-qc-instrument__foot"),
    `Missing ${locale} DeepSeek cockpit warning or balance`);
    if (locale === "en") assert.ok(!warnedHtml.includes("余额暂不可用于 API 调用"));
    for (const series of [
      deepseekLocal[0], deepseekNormalCard, deepseekZero, deepseekRecovered[0],
    ]) {
      const html = renderWithLocale(InstrumentCard, {
        series, nowMs: 3000, t: translateLang(lang),
      }, locale);
      assert.ok(!html.includes(warning),
        `${locale} DeepSeek warning leaked to a normal/zero/recovered/old row`);
    }
  }

  const deepseekNoticeEntry = apiUnavailable => ({
    credentialId: "key", label: "Key", status: "ok", updatedAt: 1000,
    windows: [], balance: { amount: 13.75, currency: "CNY", apiUnavailable },
  });
  for (const [locale, lang] of [["zh", zh], ["en", en]]) {
    const warning = lang["credentials.deepseek.balanceUnavailable"];
    const html = renderWithLocale(QuotaEntryCard, {
      provider: "deepseek", accent: "#4d6bfe",
      entry: deepseekNoticeEntry(true),
    }, locale);
    assert.ok(html.includes(warning) && html.includes("p-qcard__notice--neutral"),
      `Missing ${locale} DeepSeek DSH card warning`);
    if (locale === "en") assert.ok(!html.includes("余额暂不可用于 API 调用"));
    const normal = renderWithLocale(QuotaEntryCard, {
      provider: "deepseek", accent: "#4d6bfe",
      entry: deepseekNoticeEntry(false),
    }, locale);
    assert.ok(!normal.includes(warning),
      `${locale} normal DeepSeek card showed the warning`);
  }
  const otherProviderWarning = renderWithLocale(QuotaEntryCard, {
    provider: "minimax", accent: "#fe5f1e", entry: deepseekNoticeEntry(true),
  }, "zh");
  assert.ok(!otherProviderWarning.includes("余额暂不可用于 API 调用"),
    "Non-DeepSeek provider rendered the DeepSeek warning");

  const opencodeEntry = (credentialId, status = "ok", label = "本地估算", message = null) => ({
    credentialId, label, status, updatedAt: 1000,
    windows: status === "ok"
      ? [{ key: "hour5", title: "5 小时窗口", usedPercent: 20 }]
      : [],
    ...(message ? { message } : {}),
  });
  for (const [locale, lang] of [["zh", zh], ["en", en]]) {
    const localHtml = renderWithLocale(QuotaEntryCard, {
      provider: "opencodego", accent: "#f97316",
      entry: opencodeEntry("local"),
    }, locale);
    assert.ok(localHtml.includes(`>${agents.OPENCODE_GO_BRAND}</span>`) &&
      localHtml.includes(lang["summary.opencodeEstimated"]) &&
      localHtml.includes(lang["summary.opencodeLocalRisk"]) &&
      localHtml.includes(`title="${lang["summary.opencodeLocalRisk"]}"`) &&
      localHtml.includes('data-quota-source="local"') &&
      localHtml.split(lang["summary.opencodeEstimated"]).length - 1 === 1,
    `${locale} OpenCode local estimate was not identified`);
    if (locale === "en") {
      assert.ok(!localHtml.includes("本地估算") && !localHtml.includes("可能包含"),
        "English OpenCode estimate leaked a backend Chinese label or hint");
    }
    const officialHtml = renderWithLocale(QuotaEntryCard, {
      provider: "opencodego", accent: "#f97316",
      entry: opencodeEntry("key"),
    }, locale);
    assert.ok(officialHtml.includes("本地估算") &&
      officialHtml.includes(">本地估算</span>") &&
      officialHtml.includes(lang["summary.opencodeOfficial"]) &&
      officialHtml.includes('data-quota-source="official"') &&
      officialHtml.split(lang["summary.opencodeOfficial"]).length - 1 === 1 &&
      !officialHtml.includes(lang["summary.opencodeLocalRisk"]),
    `${locale} OpenCode official Key remark/source changed`);
    const spacedManual = renderWithLocale(QuotaEntryCard, {
      provider: "opencodego", accent: "#f97316",
      entry: opencodeEntry("key name"),
    }, locale);
    assert.ok(spacedManual.includes(lang["summary.opencodeOfficial"]) &&
      spacedManual.includes('data-quota-source="official"'),
    `${locale} OpenCode manual ID with an interior space was not official`);
    for (const credentialId of [undefined, "", "   ", " key ", " local ", "local ", " local", 42, null]) {
      const missing = renderWithLocale(QuotaEntryCard, {
        provider: "opencodego", accent: "#f97316",
        entry: opencodeEntry(credentialId),
      }, locale);
      assert.ok(!missing.includes("data-quota-source") &&
        !missing.includes(`>${agents.OPENCODE_GO_BRAND}</span>`) &&
        !missing.includes(lang["summary.opencodeOfficial"]),
      `${locale} OpenCode untrusted credential id was labeled official/local`);
    }
    for (const credentialId of ["local", "key"]) {
      for (const [status, message] of [
        ["pending", "未检测到 OpenCode Go 订阅登录"],
        ["error", "OpenCode Go 查询失败"],
      ]) {
        const expectedMessage =
          credentialId === "local" && status === "pending"
            ? lang["credentials.opencodego.localPending"]
            : message;
        const failed = renderWithLocale(QuotaEntryCard, {
          provider: "opencodego", accent: "#f97316",
          entry: opencodeEntry(credentialId, status, "本地估算", message),
        }, locale);
        assert.ok(!failed.includes("data-quota-source") &&
          !failed.includes(lang["summary.opencodeOfficial"]) &&
          failed.includes(expectedMessage) &&
          !failed.includes(lang["summary.opencodeLocalRisk"]),
        `${locale} OpenCode ${credentialId}/${status} row was mislabeled as a valid source`);
        if (credentialId === "local") {
          assert.ok(failed.includes(`>${agents.OPENCODE_GO_BRAND}</span>`),
            `${locale} OpenCode local ${status} did not use the brand title`);
        }
        if (locale === "en" && credentialId === "local" && status === "pending") {
          assert.ok(!failed.includes("本地估算") && !failed.includes("未检测到"),
            "English OpenCode pending leaked a Chinese label or hint");
        }
      }
    }
  }

  const opencodeExpiredEntry = (credentialId, windows) => ({
    credentialId, label: credentialId === "local" ? "本地估算" : "Manual",
    status: "ok", updatedAt: 1000, windows,
  });
  for (const [locale, lang] of [["zh", zh], ["en", en]]) {
    const partial = renderWithLocale(QuotaEntryCard, {
      provider: "opencodego", accent: "#f97316",
      entry: opencodeExpiredEntry("local", [
        { key: "hour5", title: "5h", usedPercent: 10, resetsAt: Date.now() + 60_000 },
        {
          key: "weekly", title: "Weekly", usedPercent: 98,
          used: 121, total: 123, unit: "tokens", resetsAt: 1000,
        },
      ]),
    }, locale);
    assert.ok(partial.includes("90%") && !partial.includes("2%") &&
      !partial.includes("121") && !partial.includes("p-qcard__rows") &&
      !partial.includes(lang["credentials.grokQuotaResetHint"]) &&
      partial.includes(lang["summary.opencodeLocalRisk"]),
    `${locale} OpenCode detail kept an expired window or dropped a current one`);
    for (const credentialId of ["local", "manual"]) {
      const allExpired = renderWithLocale(QuotaEntryCard, {
        provider: "opencodego", accent: "#f97316",
        entry: opencodeExpiredEntry(credentialId, [
          { key: "hour5", title: "5h", usedPercent: 10, resetsAt: 1000 },
          {
            key: "weekly", title: "Weekly", usedPercent: 98,
            used: 121, total: 123, unit: "tokens", resetsAt: 1000,
          },
        ]),
      }, locale);
      assert.ok(allExpired.includes(lang["credentials.grokQuotaResetHint"]) &&
        allExpired.includes(
          `data-quota-source="${credentialId === "local" ? "local" : "official"}"`
        ) &&
        !allExpired.includes("p-qcard__ringnum") &&
        !allExpired.includes("p-qcard__rows") &&
        !allExpired.includes("100%") && !allExpired.includes("121") &&
        !allExpired.includes(lang["credentials.grokLoginInvalid"]) &&
        !allExpired.includes(lang["credentials.grokLoginExpired"]) &&
        !allExpired.includes(lang["credentials.entryError"]),
      `${locale} OpenCode all-expired card fabricated a reading or failure`);
      if (credentialId === "local") {
        assert.ok(allExpired.includes(`>${agents.OPENCODE_GO_BRAND}</span>`) &&
          allExpired.includes(lang["summary.opencodeLocalRisk"]),
        `${locale} OpenCode all-expired local card lost its risk/identity`);
      } else {
        assert.ok(!allExpired.includes(lang["summary.opencodeLocalRisk"]),
          `${locale} OpenCode all-expired official card claimed local risk`);
      }
    }
  }

  const minimaxExpiredEntry = (credentialId, windows, status = "ok", message = null) => ({
    credentialId,
    label: credentialId === "local" ? "MiniMax 本地登录" : "MiniMax Key",
    status, updatedAt: 1000, windows,
    ...(message ? { message } : {}),
  });
  for (const [locale, lang] of [["zh", zh], ["en", en]]) {
    const miniPartial = renderWithLocale(QuotaEntryCard, {
      provider: "minimax", accent: "#fe5f1e",
      entry: minimaxExpiredEntry("local", [
        {
          key: "interval", title: "当前窗口", usedPercent: 94,
          used: 47, total: 50, unit: "次", resetsAt: 1000,
        },
        { key: "weekly", title: "本周", usedPercent: 12, resetsAt: Date.now() + 60_000 },
      ]),
    }, locale);
    assert.ok(miniPartial.includes("88%") && !miniPartial.includes("6%") &&
      !miniPartial.includes("47") && !miniPartial.includes("p-qcard__rows") &&
      !miniPartial.includes(lang["credentials.grokQuotaResetHint"]),
    `${locale} MiniMax detail kept an expired window or dropped valid weekly`);
    for (const credentialId of ["local", "manual"]) {
      const miniExpired = renderWithLocale(QuotaEntryCard, {
        provider: "minimax", accent: "#fe5f1e",
        entry: minimaxExpiredEntry(credentialId, [
          {
            key: "interval", title: "当前窗口", usedPercent: 94,
            used: 47, total: 50, unit: "次", resetsAt: 1000,
          },
          {
            key: "weekly", title: "本周", usedPercent: 12,
            used: 121, total: 123, unit: "次", resetsAt: 1000,
          },
        ]),
      }, locale);
      assert.ok(miniExpired.includes(lang["credentials.grokQuotaResetHint"]) &&
        !miniExpired.includes("p-qcard__ringnum") &&
        !miniExpired.includes("p-qcard__rows") &&
        !miniExpired.includes("100%") &&
        !miniExpired.includes("6%") && !miniExpired.includes("88%") &&
        !miniExpired.includes("47") && !miniExpired.includes("121"),
      `${locale} MiniMax all-expired card fabricated an old reading`);
    }
    for (const [status, badgeKey, message] of [
      ["pending", "credentials.entryPending", "MiniMax 待接入"],
      ["expired", "credentials.entryExpired", "MiniMax Token 已过期"],
      ["error", "credentials.entryError", "MiniMax 查询失败"],
    ]) {
      const failed = renderWithLocale(QuotaEntryCard, {
        provider: "minimax", accent: "#fe5f1e",
        entry: minimaxExpiredEntry("local", [], status, message),
      }, locale);
      assert.ok(failed.includes(lang[badgeKey]) && failed.includes(message) &&
        !failed.includes(lang["credentials.grokQuotaResetHint"]),
      `${locale} MiniMax ${status} semantics changed with provider passthrough`);
    }
  }

  const minimaxUnlimitedCard = (credentialId, windows) =>
    minimaxExpiredEntry(credentialId, windows);
  for (const lang of [zh, en]) {
    assert.ok(lang["summary.minimaxWeeklyUnlimited"] &&
      lang["credentials.minimax.unavailable"],
    "Missing bilingual MiniMax unlimited/unavailable copy");
  }
  for (const [locale, lang] of [["zh", zh], ["en", en]]) {
    for (const credentialId of ["local", "manual"]) {
      const unlimitedOnly = renderWithLocale(QuotaEntryCard, {
        provider: "minimax", accent: "#fe5f1e",
        entry: minimaxUnlimitedCard(credentialId, [
          { key: MINIMAX_WEEKLY_UNLIMITED_KEY, title: "本周" },
        ]),
      }, locale);
      assert.ok(unlimitedOnly.includes(lang["summary.minimaxWeeklyUnlimited"]) &&
        !unlimitedOnly.includes(lang["credentials.minimax.unavailable"]) &&
        !unlimitedOnly.includes("p-qcard__ringnum") &&
        !unlimitedOnly.includes("p-qcard__rows") &&
        !unlimitedOnly.includes("0%") && !unlimitedOnly.includes("100%") &&
        !unlimitedOnly.includes(lang["credentials.grokQuotaResetHint"]) &&
        !unlimitedOnly.includes(lang["credentials.entryError"]),
      `${locale} MiniMax unlimited-only card invented a reading`);
    }
    const withInterval = renderWithLocale(QuotaEntryCard, {
      provider: "minimax", accent: "#fe5f1e",
      entry: minimaxUnlimitedCard("local", [
        { key: "interval", title: "当前窗口", usedPercent: 30 },
        { key: MINIMAX_WEEKLY_UNLIMITED_KEY, title: "本周" },
      ]),
    }, locale);
    assert.ok(withInterval.includes("70%") &&
      withInterval.includes(lang["summary.minimaxWeeklyUnlimited"]) &&
      !withInterval.includes("p-qcard__rows") &&
      !withInterval.includes(lang["credentials.grokQuotaResetHint"]),
    `${locale} MiniMax unlimited weekly did not coexist with interval`);

    const unavailable = renderWithLocale(QuotaEntryCard, {
      provider: "minimax", accent: "#fe5f1e",
      entry: minimaxUnlimitedCard("local", [
        { key: MINIMAX_UNAVAILABLE_KEY, title: "MiniMax" },
      ]),
    }, locale);
    assert.ok(unavailable.includes(lang["credentials.minimax.unavailable"]) &&
      !unavailable.includes("p-qcard__ringnum") &&
      !unavailable.includes("p-qcard__rows") &&
      !unavailable.includes("0%") && !unavailable.includes("100%") &&
      !unavailable.includes(lang["credentials.grokQuotaResetHint"]) &&
      !unavailable.includes(lang["credentials.entryError"]) &&
      !unavailable.includes(lang["credentials.entryPending"]),
    `${locale} MiniMax placeholder was shown as error or fake reading`);
    for (const status of ["error", "pending", "expired"]) {
      const failed = renderWithLocale(QuotaEntryCard, {
        provider: "minimax", accent: "#fe5f1e",
        entry: minimaxExpiredEntry(
          "local",
          [{ key: MINIMAX_WEEKLY_UNLIMITED_KEY, title: "本周" }],
          status,
          status === "ok" ? null : "old synthetic window",
        ),
      }, locale);
      assert.ok(!failed.includes(lang["summary.minimaxWeeklyUnlimited"]),
        `${locale} MiniMax ${status} entry leaked the unlimited badge`);
    }
  }

  const opencodeRows = (origin, period, ts) => ({
    source: "opencodego", ts, label: "本地估算", login_period: period,
    windows: [{ key: "hour5", used_pct: 20, reset_at: null }],
    opencode_origin: origin,
  });
  const opencodeSeries = model.buildCockpitSeries({
    zai: [], agent: [], accounts: null,
    provider: [
      opencodeRows("official", "opencode-manual", 3),
      opencodeRows("local", "opencode-local", 2),
    ],
  });
  assert.equal(opencodeSeries.length, 2);
  assert.deepEqual(
    opencodeSeries.map(s => s.opencodeOrigin).sort(),
    ["local", "official"]
  );
  for (const [locale, lang] of [["zh", zh], ["en", en]]) {
    const localized = localizeCockpitSeries(opencodeSeries, translateLang(lang));
    const local = localized.find(s => s.opencodeOrigin === "local");
    const official = localized.find(s => s.opencodeOrigin === "official");
    assert.ok(local && official, "OpenCode local and official series were not both built");
    assert.equal(local.displayName, agents.OPENCODE_GO_BRAND);
    assert.equal(official.displayName, "OpenCode·本地估算");
    assert.ok(local.label.includes(lang["summary.opencodeEstimated"]) &&
      !local.label.includes(" (2)"),
    `${locale} local OpenCode series label kept the backend collision suffix`);
    assert.ok(official.label.includes("本地估算") &&
      official.label.includes(lang["summary.opencodeOfficial"]),
    `${locale} official OpenCode series lost the user remark or source`);
    assert.notEqual(local.label, official.label,
      `${locale} OpenCode local/official series labels collided`);
    if (locale === "en") {
      assert.ok(!local.label.includes("本地估算"),
        "English local OpenCode series label kept backend Chinese");
    }
    const localCard = renderWithLocale(InstrumentCard, {
      series: local, nowMs: 3000, t: translateLang(lang),
    }, locale);
    const officialCard = renderWithLocale(InstrumentCard, {
      series: official, nowMs: 3000, t: translateLang(lang),
    }, locale);
    assert.ok(localCard.includes(`>${agents.OPENCODE_GO_BRAND}</h3>`) &&
      localCard.includes(`title="${local.label}"`) &&
      localCard.includes(lang["summary.opencodeLocalRisk"]) &&
      localCard.includes(lang["summary.opencodeEstimated"]),
    `${locale} OpenCode estimate card lacked the readable cross-account risk`);
    assert.ok(officialCard.includes(`>${official.displayName}</h3>`) &&
      officialCard.includes(`title="${official.label}"`) &&
      officialCard.includes("本地估算") &&
      officialCard.includes(lang["summary.opencodeOfficial"]) &&
      !officialCard.includes(lang["summary.opencodeLocalRisk"]),
    `${locale} OpenCode official card was labeled as a local estimate`);
  }

  const duplicateOfficial = providerSeries([
    opencodeRows("official", "opencode-manual-a", 4),
    opencodeRows("official", "opencode-manual-b", 5),
  ]);
  const numberedOfficial = localizeCockpitSeries(duplicateOfficial, translateLang(en));
  assert.deepEqual(
    numberedOfficial.map(s => s.displayName).sort(),
    ["OpenCode·本地估算 (1)", "OpenCode·本地估算 (2)"]
  );
  assert.ok(numberedOfficial.every(s => s.label.endsWith(" · Official")),
    "OpenCode numbered official series lost the origin suffix");
  for (const series of numberedOfficial) {
    const html = renderWithLocale(InstrumentCard, {
      series, nowMs: 3000, t: translateLang(en),
    }, "en");
    assert.ok(html.includes(`>${series.displayName}</h3>`),
      "OpenCode card head dropped the same-name numbering");
  }

  const alienSeries = providerSeries([
    opencodeRows("alien", "opencode-alien", 6),
  ]);
  assert.equal(alienSeries[0].opencodeOrigin, null,
    "Unknown OpenCode origin fell back to a valid source");
  const alienEnglish = localizeCockpitSeries(alienSeries, translateLang(en));
  assert.ok(!alienEnglish[0].label.includes(en["summary.opencodeOfficial"]) &&
    !alienEnglish[0].label.includes(en["summary.opencodeEstimated"]),
  "Unknown OpenCode origin was localized as official/estimate");
  const alienCard = renderWithLocale(InstrumentCard, {
    series: alienEnglish[0], nowMs: 3000, t: translateLang(en),
  }, "en");
  assert.ok(!alienCard.includes(en["summary.opencodeOfficial"]) &&
    !alienCard.includes(en["summary.opencodeEstimated"]) &&
    !alienCard.includes(en["summary.opencodeLocalRisk"]),
  "Unknown OpenCode origin was rendered with a source badge");

  const cockpitNow = 1_000_000;
  const cockpitOpenCode = (origin, period, windows, ts = 1) => ({
    source: "opencodego", ts, label: "本地估算", login_period: period,
    windows, opencode_origin: origin,
  });
  const partialClock = providerSeries([
    cockpitOpenCode("local", "opencode-clock-partial", [
      { key: "hour5", used_pct: 20, reset_at: cockpitNow - 1 },
      { key: "weekly", used_pct: 40, reset_at: cockpitNow + 50 },
    ]),
  ]);
  assert.deepEqual(
    model.currentRowsOf(partialClock[0], cockpitNow).map(r => r.windowKey),
    ["weekly"]
  );
  assert.deepEqual(
    model.currentRowsInOrderOf(partialClock[0], cockpitNow).map(r => r.windowKey),
    ["weekly"]
  );
  const partialClockSummary = model.summarizeCockpit(partialClock, cockpitNow);
  assert.equal(partialClockSummary.windowCount, 1);
  assert.equal(partialClockSummary.rows[0].remainingPct, 60);
  assert.equal(partialClockSummary.riskCounts.healthy, 1);
  assert.deepEqual(partialClockSummary.resets.map(r => r.windowKey), ["weekly"]);
  assert.equal(model.remainingPointsOf(partialClock[0], "hour5").length, 1);

  const expiredClock = providerSeries([
    cockpitOpenCode("official", "opencode-clock-expired", [
      { key: "hour5", used_pct: 20, reset_at: cockpitNow },
    ]),
  ]);
  assert.deepEqual(model.currentRowsOf(expiredClock[0], cockpitNow), []);
  assert.deepEqual(model.currentRowsInOrderOf(expiredClock[0], cockpitNow), []);
  const expiredClockSummary = model.summarizeCockpit(expiredClock, cockpitNow);
  assert.equal(expiredClockSummary.windowCount, 0);
  assert.equal(expiredClockSummary.averageRemaining, null);
  assert.equal(expiredClockSummary.riskCounts.healthy +
    expiredClockSummary.riskCounts.warning +
    expiredClockSummary.riskCounts.critical, 0);
  assert.deepEqual(expiredClockSummary.resets, []);
  assert.equal(model.remainingPointsOf(expiredClock[0], "hour5").length, 1);
  const expiredClockCard = renderWithLocale(InstrumentCard, {
    series: expiredClock[0], nowMs: cockpitNow, t: translateLang(zh),
  }, "zh");
  assert.ok(expiredClockCard.includes(zh["dashboard.quota.noCurrentQuota"]),
    "Expired OpenCode cockpit window was still rendered as current");

  const minimaxClock = providerSeries([{
    source: "minimax", ts: 1, label: "MiniMax", login_period: "minimax-clock",
    windows: [
      { key: "interval", used_pct: 94, reset_at: cockpitNow - 1 },
      { key: "weekly", used_pct: 12, reset_at: cockpitNow + 50 },
    ],
  }]);
  assert.deepEqual(
    model.currentRowsOf(minimaxClock[0], cockpitNow).map(r => r.windowKey),
    ["weekly"]
  );
  const minimaxClockSummary = model.summarizeCockpit(minimaxClock, cockpitNow);
  assert.equal(minimaxClockSummary.windowCount, 1);
  assert.equal(minimaxClockSummary.rows[0].remainingPct, 88);
  assert.equal(minimaxClockSummary.riskCounts.healthy, 1);
  assert.deepEqual(minimaxClockSummary.resets.map(r => r.windowKey), ["weekly"]);
  assert.equal(model.remainingPointsOf(minimaxClock[0], "interval").length, 1);

  const minimaxExpiredClock = providerSeries([{
    source: "minimax", ts: 1, label: "MiniMax", login_period: "minimax-clock-expired",
    windows: [
      { key: "interval", used_pct: 94, reset_at: cockpitNow },
      { key: "weekly", used_pct: 12, reset_at: cockpitNow },
    ],
  }]);
  assert.deepEqual(model.currentRowsOf(minimaxExpiredClock[0], cockpitNow), []);
  const minimaxExpiredSummary = model.summarizeCockpit(minimaxExpiredClock, cockpitNow);
  assert.equal(minimaxExpiredSummary.windowCount, 0);
  assert.deepEqual(minimaxExpiredSummary.resets, []);
  assert.equal(model.remainingPointsOf(minimaxExpiredClock[0], "weekly").length, 1);

  const minimaxPlaceholderHistory = providerSeries([
    {
      source: "minimax", ts: 1, label: "MiniMax",
      login_period: "minimax-placeholder-history",
      windows: [{ key: "weekly", used_pct: 90, reset_at: cockpitNow + 50 }],
    },
    {
      source: "minimax", ts: 2, label: "MiniMax",
      login_period: "minimax-placeholder-history", windows: [],
      message: "本次未取得额度百分比",
    },
  ]);
  assert.equal(minimaxPlaceholderHistory.length, 0,
    "MiniMax placeholder history revived an old percentage");

  const agentTableRow = (quota) => ({
    id: "opencodego", label: "OpenCode", color: "#f97316",
    todayTokens: 0, rangeTokens: 0, rangeRequests: 0,
    rangeCostUsd: 0, rangeCostCny: 0, remoteRangeTokens: 0, quota,
  });
  const minimaxAgentTableRow = (quota) => ({
    id: "minimax", label: "MiniMax Code", color: "#00b96b",
    todayTokens: 0, rangeTokens: 0, rangeRequests: 0,
    rangeCostUsd: 0, rangeCostCny: 0, remoteRangeTokens: 0, quota,
  });
  const localHour5Quota = {
    remainingPct: 63, resetAt: null, window: "hour5",
    localEstimate: true, opencodeOrigin: "local",
    hour5: { remainingPct: 63, resetAt: null }, monthly: null,
  };
  const officialHour5Quota = {
    remainingPct: 63, resetAt: null, window: "hour5",
    localEstimate: false, opencodeOrigin: "official",
    hour5: { remainingPct: 63, resetAt: null }, monthly: null,
  };
  const localWeeklyQuota = {
    remainingPct: 75, resetAt: null, window: "weekly",
    localEstimate: true, opencodeOrigin: "local",
    hour5: { remainingPct: 63, resetAt: null },
    monthly: { remainingPct: 80, resetAt: null },
  };
  const officialWeeklyQuota = {
    remainingPct: 75, resetAt: null, window: "weekly",
    localEstimate: false, opencodeOrigin: "official",
    hour5: { remainingPct: 63, resetAt: null },
    monthly: { remainingPct: 80, resetAt: null },
  };
  for (const [locale, lang] of [["zh", zh], ["en", en]]) {
    for (const [quota, expectedKey] of [
      [localHour5Quota, "summary.opencodeEstimated"],
      [officialHour5Quota, "summary.opencodeOfficial"],
      [localWeeklyQuota, "summary.opencodeEstimated"],
      [officialWeeklyQuota, "summary.opencodeOfficial"],
    ]) {
      const html = renderWithLocale(AgentTable, {
        rows: [agentTableRow(quota)], currency: "cny",
      }, locale);
      const label = lang[expectedKey];
      assert.equal(html.split(label).length - 1, 1,
        `${locale} AgentTable repeated or omitted OpenCode source label`);
      const otherLabel = expectedKey === "summary.opencodeEstimated"
        ? lang["summary.opencodeOfficial"]
        : lang["summary.opencodeEstimated"];
      assert.ok(!html.includes(otherLabel),
        `${locale} AgentTable showed both OpenCode source labels`);
      assert.equal(html.includes(`title="${lang["summary.opencodeLocalRisk"]}"`),
        expectedKey === "summary.opencodeEstimated",
        `${locale} AgentTable local badge lost or leaked the cross-account hint`);
    }
  }
  const unlimitedOnlyQuota = {
    remainingPct: null, resetAt: null, window: "weekly",
    weeklyUnlimited: true, hour5: null, monthly: null,
  };
  const unlimitedWithIntervalQuota = {
    remainingPct: 70, resetAt: null, window: "hour5",
    weeklyUnlimited: true,
    hour5: { remainingPct: 70, resetAt: null }, monthly: null,
  };
  for (const [locale, lang] of [["zh", zh], ["en", en]]) {
    const unlimitedOnly = renderWithLocale(AgentTable, {
      rows: [minimaxAgentTableRow(unlimitedOnlyQuota)], currency: "cny",
    }, locale);
    const label = lang["summary.minimaxWeeklyUnlimited"];
    assert.equal(unlimitedOnly.split(label).length - 1, 1,
      `${locale} AgentTable omitted unlimited weekly quota`);
    assert.ok(!unlimitedOnly.includes("db-quota__pct"),
      `${locale} AgentTable faked a percentage for unlimited quota`);
    const withInterval = renderWithLocale(AgentTable, {
      rows: [minimaxAgentTableRow(unlimitedWithIntervalQuota)], currency: "cny",
    }, locale);
    assert.equal(withInterval.split(label).length - 1, 1,
      `${locale} AgentTable omitted unlimited weekly with interval`);
    assert.ok(withInterval.includes("70%"),
      `${locale} AgentTable lost the valid interval beside unlimited weekly`);
  }

  for (const lang of [zh, en]) {
    assert.equal(windowLabel(k => lang[k], "qoder_org"), lang["credentials.windowTitle.qoder_org"]);
  }
  const expiryNow = 1_000_000;
  const expiredWindow = (provider, resetAt, nowMs = expiryNow) =>
    isExpiredProviderQuotaWindow(provider, resetAt, nowMs);
  assert.equal(expiredWindow("grok", expiryNow - 1), true, "Past Grok credits/month stayed current");
  assert.equal(expiredWindow("grok", expiryNow), true, "Grok stayed current at its reset boundary");
  assert.equal(expiredWindow("grok", expiryNow + 1), false, "Future Grok window expired early");
  assert.equal(expiredWindow("minimax", expiryNow - 1), true, "Past MiniMax window stayed current");
  assert.equal(expiredWindow("minimax", expiryNow), true, "MiniMax stayed current at its reset boundary");
  assert.equal(expiredWindow("minimax", expiryNow + 1), false, "Future MiniMax window expired early");
  for (const resetAt of [null, undefined, NaN, Infinity]) {
    assert.equal(expiredWindow("grok", resetAt), false, "Undated or invalid Grok reset expired");
    assert.equal(expiredWindow("minimax", resetAt), false, "Undated or invalid MiniMax reset expired");
  }
  assert.equal(expiredWindow("grok", expiryNow, NaN), false, "Invalid clock expired Grok");
  assert.equal(expiredWindow("minimax", expiryNow, NaN), false, "Invalid clock expired MiniMax");
  for (const provider of ["cursor", "claude", "codex", "alibaba", "other"]) {
    assert.equal(expiredWindow(provider, expiryNow - 1), false, provider + " past reset was hidden");
  }
  const grok = providerSeries([
    { ...sample("grok", 1, "weekly", 90), login_period: "old" },
    { ...sample("grok", 2, "weekly", 0.5), login_period: "new" },
  ]);
  assert.equal(grok.length, 2);
  assert.deepEqual(grok.map(s => s.windows[0].samples.map(r => r.usedPct)).sort(), [[0.5], [90]]);
  const sameName = (ts, login_period, pct, label = "Team | A") => ({
    ...sample("minimax", ts, "weekly", pct, label), login_period,
  });
  const bothAccounts = [
    sameName(2000, "second", 90), sameName(1000, "first", 5, "Before"),
    sameName(2000, "first", 10), sameName(3000, undefined, 99),
    { ...sameName(4000, "first", 100), device_id: "another" },
  ];
  const split = providerSeries(bothAccounts);
  assert.deepEqual(split.map(s => s.label), ["MiniMax Code·Team | A (1)", "MiniMax Code·Team | A (2)"]);
  assert.deepEqual(split.map(s => s.windows[0].samples.map(r => r.usedPct)), [[5, 10], [90]]);
  assert.deepEqual(providerSeries([...bothAccounts].reverse()), split);
  const oneFailed = providerSeries([...bothAccounts, { ...sameName(3100, "second", 0), message: "expired" }]);
  assert.equal(oneFailed.length, 1);
  assert.equal(oneFailed[0].id, split[0].id);
  assert.equal(oneFailed[0].label, "MiniMax Code·Team | A");
  assert.equal(model.worstRemainingOf(oneFailed[0]), 90);

  const series = model.buildCockpitSeries({
    zai: [], agent: [], accounts: null,
    provider: [
      sample("kilo", 1, "kilo_pass", 50),
      sample("kilo", 2, null, null),
      sample("kilo", 2, "kilo_pass", 25, "B"),
      sample("synthetic", 3, "weekly", 99.5),
      sample("synthetic", 1, "subscription", 60),
      sample("synthetic", 2, "weekly", 40),
    ],
  });
  assert.equal(series.length, 2);
  const kilo = series.find((s) => s.source === "kilo");
  assert.equal(kilo.accountName, "B");
  assert.equal(model.worstRemainingOf(kilo), 75);
  const synthetic = series.find((s) => s.source === "synthetic");
  assert.deepEqual(synthetic.windows.map((w) => w.key), ["weekly"]);
  assert.equal(synthetic.windows[0].samples.length, 2);
  assert.equal(model.worstRemainingOf(synthetic), 0.5);

  // Startup: a delayed initial island_state must not overwrite newer config or
  // state fields, while an untouched initial expanded:true still restores.
  const startupConfig = {
    enabled: true,
    transparency: 0,
    fontSize: 13,
    expandMode: "hover",
    replaceLegacyBar: true,
    weatherCity: "",
    weatherLabel: "",
    weatherLat: null,
    weatherLon: null,
    edge: "top",
    posFrac: 0.5,
    stocks: [],
    stockIntervalSec: 5,
    stockAlertPct: 3,
    hotkeyToggle: "",
    hideFullscreen: false,
    hiddenTabs: [],
    launcher: [],
  };
  const startupOldConfig = {
    ...startupConfig,
    agentOrder: ["B", "MM", "A", "Cash"],
    theme: "dark",
    excludeFromCapture: false,
  };
  assert.equal(isCompleteIslandConfigSnapshot(startupConfig), true);
  assert.equal(isCompleteIslandConfigSnapshot(null), false);
  assert.equal(isCompleteIslandConfigSnapshot({ enabled: true }), false,
    "partial config event was accepted as a complete snapshot");
  assert.equal(
    isCompleteIslandConfigSnapshot({ ...startupConfig, expandMode: "sideways" }),
    false
  );

  const startupPending = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: true, expanded: true },
    { configEventSeen: false },
    {
      agentOrder: ["A", "MM", "B", "Cash"],
      theme: "auto",
      edge: "bottom",
      excludeFromCapture: true,
    },
    "left"
  );
  assert.deepEqual(
    startupPending.config.agentOrder,
    ["A", "MM", "B", "Cash"],
    "initial config lost a pending local sort"
  );
  assert.equal(startupPending.config.theme, "auto");
  assert.equal(startupPending.config.edge, "bottom");
  assert.equal(startupPending.config.excludeFromCapture, true);
  assert.equal(startupPending.edge, "left", "preview edge was not preserved");
  assert.equal(startupPending.enabled, true);
  assert.equal(startupPending.expanded, true);

  const startupAfterConfigEvent = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: true, expanded: true },
    { configEventSeen: true },
    {},
    null
  );
  assert.equal(startupAfterConfigEvent.config, null,
    "delayed initial config overwrote a newer complete config event");
  assert.equal(startupAfterConfigEvent.edge, null,
    "old initial edge overrode a newer config event");
  assert.equal(startupAfterConfigEvent.expanded, true,
    "config event swallowed initial expanded:true before boot");

  const startupConfigDisabled = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: true, expanded: true },
    { configEventSeen: true, configEventEnabled: false },
    {},
    null
  );
  assert.equal(startupConfigDisabled.enabled, false,
    "new complete config enabled was ignored");
  assert.equal(startupConfigDisabled.expanded, true,
    "config-only event swallowed initial expanded:true");

  const startupConfigEnabled = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: false, expanded: true },
    { configEventSeen: true, configEventEnabled: true },
    {},
    null
  );
  assert.equal(startupConfigEnabled.enabled, true,
    "old initial enabled overwrote newer config enabled");

  const startupEnabledEventWins = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: true, expanded: true },
    { configEventSeen: true, configEventEnabled: false, enabledEvent: true },
    {},
    null
  );
  assert.equal(startupEnabledEventWins.enabled, true,
    "config event overrode an explicit state.enabled event");

  const startupEnabledFalseEventWins = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: true, expanded: true },
    { configEventSeen: true, configEventEnabled: true, enabledEvent: false },
    {},
    null
  );
  assert.equal(startupEnabledFalseEventWins.enabled, false,
    "state.enabled:false was ignored");

  const startupCollapsed = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: true, expanded: true },
    { configEventSeen: true, expandedIntent: false },
    {},
    null
  );
  assert.equal(startupCollapsed.expanded, false,
    "explicit collapse was overridden by old initial expanded:true");

  const startupExpanded = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: true, expanded: false },
    { configEventSeen: true, expandedIntent: true },
    {},
    null
  );
  assert.equal(startupExpanded.expanded, true,
    "explicit expand was not kept");

  const startupPreviewAfterConfig = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: true, expanded: true },
    { configEventSeen: true },
    {},
    "right"
  );
  assert.equal(startupPreviewAfterConfig.config, null);
  assert.equal(startupPreviewAfterConfig.edge, "right",
    "preview edge was lost after a complete config event");

  const startupFalseFields = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: true, expanded: true },
    { configEventSeen: true, enabledEvent: false, expandedIntent: false },
    {},
    null
  );
  assert.equal(startupFalseFields.enabled, false, "enabled:false event was ignored");
  assert.equal(startupFalseFields.expanded, false, "expanded:false event was ignored");

  const startupSplitFields = resolveInitialIslandSnapshot(
    { config: startupOldConfig, enabled: true, expanded: true },
    { configEventSeen: true, enabledEvent: false },
    {},
    null
  );
  assert.equal(startupSplitFields.enabled, false);
  assert.equal(startupSplitFields.expanded, true,
    "field protection coupled enabled and expanded");

  // Today usage: freshness is timestamp-first, with request/push ordering only
  // as a fallback; the reading is always replaced as a whole.
  const usagePush = { tokens: 98765, cost: 15.8, currency: "USD", updatedAt: 2000 };
  let usage = mergeTodayUsage(null, null, 0);
  assert.equal(usage, null, "an empty initial reading filled the unknown placeholder");
  assert.equal(mergeTodayUsage(null, {}, 1), null,
    "a malformed initial reading filled the unknown placeholder");
  usage = mergeTodayUsage(usage, usagePush, 2);
  usage = mergeTodayUsage(
    usage,
    { tokens: 132, cost: 0.34, currency: "CNY", updatedAt: 1000 },
    1
  );
  assert.deepEqual(usage.value, usagePush,
    "slow startup request rolled back a newer push");

  usage = mergeTodayUsage(null, { tokens: 10, cost: 1, currency: "CNY" }, 1);
  usage = mergeTodayUsage(usage, { tokens: 20, cost: 2, currency: "CNY" }, 2);
  usage = mergeTodayUsage(usage, { tokens: 10, cost: 1, currency: "CNY" }, 1);
  assert.equal(usage.value.tokens, 20, "late response from the older refresh won");

  // 首帧补拉在等待 island_state 前已占用序号 1；等待期间推送为 2。
  usage = mergeTodayUsage(null, { tokens: 98765, cost: 15.8, currency: "USD" }, 2);
  usage = mergeTodayUsage(usage, { tokens: 132, cost: 0.34, currency: "CNY" }, 1);
  assert.equal(usage.value.tokens, 98765,
    "first-frame fetch without proof replaced an earlier push");
  usage = mergeTodayUsage(usage, { tokens: 132, cost: 0.34, currency: "CNY" }, 3);
  assert.equal(usage.value.tokens, 132, "manual refresh after a push did not apply");
  assert.equal(usage.value.currency, "CNY");

  usage = mergeTodayUsage(
    null,
    { tokens: 98765, cost: 15.8, currency: "USD", updatedAt: 2000 },
    2
  );
  usage = mergeTodayUsage(
    usage,
    { tokens: 132, cost: 0.34, currency: "CNY", updatedAt: 2000 },
    1
  );
  assert.equal(usage.value.tokens, 98765,
    "same-timestamp first-frame fetch replaced an earlier push");

  const firstFramePush = mergeTodayUsage(
    null,
    { tokens: 200, cost: 2, currency: "CNY", updatedAt: 1000 },
    2
  );
  const firstFrameNewer = mergeTodayUsage(
    firstFramePush,
    { tokens: 300, cost: 3, currency: "USD", updatedAt: 1001 },
    1
  );
  assert.equal(firstFrameNewer.value.tokens, 300,
    "newer timestamped first-frame fetch was rejected");

  usage = mergeTodayUsage(
    null,
    { tokens: 10, cost: 1, currency: "CNY", updatedAt: 500 },
    1
  );
  usage = mergeTodayUsage(
    usage,
    { tokens: 20, cost: 2, currency: "CNY", updatedAt: 500 },
    2
  );
  assert.equal(usage.value.tokens, 20, "equal timestamps did not use source order");
  usage = mergeTodayUsage(
    usage,
    { tokens: 10, cost: 1, currency: "CNY", updatedAt: 500 },
    1
  );
  assert.equal(usage.value.tokens, 20, "same-timestamp old response won");

  usage = mergeTodayUsage(
    usage,
    { tokens: 999, cost: 9, currency: "USD" },
    99
  );
  assert.equal(usage.value.tokens, 20,
    "legacy data without updatedAt overwrote a timestamped reading");

  usage = mergeTodayUsage(
    usage,
    { tokens: 0, cost: 0, currency: "CNY", updatedAt: 600 },
    2
  );
  assert.deepEqual(usage.value, { tokens: 0, cost: 0, currency: "CNY", updatedAt: 600 },
    "zero/lower totals or currency switch were not replaced as a whole");

  usage = mergeTodayUsage(
    usage,
    { tokens: 300, cost: 3, currency: "USD", updatedAt: 600 },
    3
  );
  assert.equal(usage.value.tokens, 300, "same-timestamp later push did not win by arrival order");
  usage = mergeTodayUsage(
    usage,
    { tokens: 100, cost: 1, currency: "USD", updatedAt: 500 },
    4
  );
  assert.equal(usage.value.tokens, 300, "older timestamped push replaced a newer reading");

  usage = mergeTodayUsage(
    null,
    { tokens: 11, cost: 1, currency: "CNY", updatedAt: 500 },
    10
  );
  usage = mergeTodayUsage(
    usage,
    { tokens: 12, cost: 1, currency: "CNY", updatedAt: 600 },
    1
  );
  assert.equal(usage.value.tokens, 12,
    "newer valid timestamp lost to an older source sequence");

  for (const invalid of [
    null,
    undefined,
    "",
    [],
    {},
    { tokens: NaN, cost: 1, currency: "CNY", updatedAt: 700 },
    { tokens: 1.5, cost: 1, currency: "CNY", updatedAt: 700 },
    { tokens: Number.MAX_SAFE_INTEGER + 1, cost: 1, currency: "CNY", updatedAt: 700 },
    { tokens: 1, cost: Infinity, currency: "CNY", updatedAt: 700 },
    { tokens: -1, cost: 1, currency: "CNY", updatedAt: 700 },
    { tokens: 1, cost: 1, currency: "EUR", updatedAt: 700 },
    { tokens: 1, cost: 1, currency: "AAA", updatedAt: 700 },
    { tokens: 1, cost: 1, currency: "", updatedAt: 700 },
  ]) {
    assert.equal(mergeTodayUsage(usage, invalid, 1000), usage,
      "malformed today usage cleared the valid reading");
  }
  const legacyInvalidTime = mergeTodayUsage(
    null,
    { tokens: 5, cost: 1, currency: "CNY", updatedAt: "bad" },
    1
  );
  assert.equal(legacyInvalidTime.value.tokens, 5, "legacy valid totals were rejected");
  assert.equal(legacyInvalidTime.updatedAt, null, "invalid timestamp was treated as valid");
  const staleValidAfterLegacy = mergeTodayUsage(
    legacyInvalidTime,
    { tokens: 6, cost: 1, currency: "USD", updatedAt: 700 },
    0
  );
  assert.equal(staleValidAfterLegacy, legacyInvalidTime,
    "older timestamped response overwrote a newer legacy reading");
  const validAfterLegacy = mergeTodayUsage(
    legacyInvalidTime,
    { tokens: 6, cost: 1, currency: "USD", updatedAt: 700 },
    2
  );
  assert.equal(validAfterLegacy.value.tokens, 6,
    "timestamped reading did not replace legacy data");

  const normalizedUsd = mergeTodayUsage(
    null,
    { tokens: 1, cost: 1, currency: " usd ", updatedAt: 700 },
    1
  );
  assert.equal(normalizedUsd.value.currency, "USD",
    "currency was not trimmed and uppercased");

  for (const huge of [1e30, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER + 1]) {
    const legacyHuge = mergeTodayUsage(
      null,
      { tokens: 7, cost: 1, currency: "CNY", updatedAt: huge },
      1
    );
    assert.equal(legacyHuge.updatedAt, null,
      `timestamp ${huge} was treated as valid`);
    const afterHuge = mergeTodayUsage(
      legacyHuge,
      { tokens: 8, cost: 1, currency: "CNY", updatedAt: 2 },
      2
    );
    assert.equal(afterHuge.value.tokens, 8,
      `invalid timestamp ${huge} blocked later readings`);
  }

  usage = mergeTodayUsage(
    null,
    { tokens: 98765, cost: 15.8, currency: "USD", updatedAt: 800 },
    1
  );
  usage = mergeTodayUsage(
    usage,
    { tokens: 132, cost: 0.34, currency: "CNY", updatedAt: 900 },
    2
  );
  assert.deepEqual(
    usage.value,
    { tokens: 132, cost: 0.34, currency: "CNY", updatedAt: 900 },
    "smaller new-day reading or currency switch was rejected"
  );

  console.log("Subscription registration, translations and dashboard samples passed.");
} finally {
  await server.close();
}
