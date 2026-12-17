// Cross-surface regression: one synthetic aggregate -> real cache card,
// outcome card and weekly Markdown. No real logs/databases or IPC server.
import assert from "node:assert/strict";
import { createServer } from "vite";
import { desktopSsrServerConfig } from "./desktop-ssr-loader.mjs";
import {
  REPORT_TEST_ALL_VISIBLE,
  REPORT_TEST_META,
  createRenderer,
  createTranslator,
  htmlText,
  makeHit,
  makeOutcome,
  makeSource,
  markdownItem,
  markdownSection,
  rowFor,
} from "./report-test-helpers.mjs";

const server = await createServer(desktopSsrServerConfig);
try {
  const cachePure = await server.ssrLoadModule("/src/dashboard/reportCacheComparison.ts");
  const outcomePure = await server.ssrLoadModule("/src/dashboard/reportRequestOutcomes.ts");
  const weekly = await server.ssrLoadModule("/src/dashboard/reportWeekly.ts");
  const { ReportCacheComparison } = await server.ssrLoadModule(
    "/src/dashboard/ReportCacheComparisonCard.tsx"
  );
  const { ReportRequestOutcomes } = await server.ssrLoadModule(
    "/src/dashboard/ReportRequestOutcomesCard.tsx"
  );
  const { I18nProvider } = await server.ssrLoadModule("/src/i18n/index.tsx");
  const { zh } = await server.ssrLoadModule("/src/i18n/zh.ts");
  const t = createTranslator({ zh })("zh");
  const render = createRenderer(I18nProvider);
  const fmt = (value) => cachePure.formatExactCount(value, "zh");
  const tokenText = (value) =>
    value === null ? "—" : `${fmt(value)} ${t("report.cacheCompare.tokenUnit")}`;

  // Same fixed 7-day period through all three surfaces.
  const period = weekly.reportWeeklyPeriod(new Date(2026, 2, 5, 12).getTime());
  assert.ok(period);
  const currentRange = cachePure.comparisonDateRange(period.currentFromMs, period.currentToMs);
  const previousRange = cachePure.comparisonDateRange(period.previousFromMs, period.previousToMs);

  const zcode = makeOutcome({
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
  const codex = makeOutcome({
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
  const claude = makeOutcome({
    requests: 4,
    failed_requests: 1,
    related_requests: 1,
    related_priced_requests: 1,
  });
  const kimi = makeOutcome({
    requests: 3,
    failed_requests: 1,
    related_requests: 1,
    related_cost_usd: null,
    related_cost_cny: null,
    related_unpriced_requests: 1,
  });
  const dsh = makeOutcome({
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
  const opencodeError = makeOutcome({ status: "error" });

  const claudeResidual = makeHit(null, {
    status: "invalid_tokens",
    requests: 8,
    known: 8,
    read: 20,
    denom: 100,
    invalid: 2,
  });
  // Defensive synthetic edge: older/invalid cache rows may retain a ratio
  // even though periodIsUsable says the number must not be displayed.
  claudeResidual.cache_hit_rate = 0.4171;

  const fixture = [
    {
      source: "zcode",
      agentId: "zai",
      label: "Z.ai",
      cache: makeSource("zcode", "included_input", "comparable",
        makeHit(0.4, { requests: 20, known: 20, read: 40, denom: 100 }),
        makeHit(0.55, { requests: 25, known: 25, read: 55, denom: 100 }), -15),
      outcome: zcode,
    },
    {
      source: "codex",
      agentId: "codex",
      label: "Codex",
      cache: makeSource("codex", "included_input", "error",
        makeHit(null, { status: "error", requests: 0, known: 0 }),
        makeHit(null, { status: "error", requests: 0, known: 0 })),
      outcome: codex,
    },
    {
      source: "claude",
      agentId: "claude",
      label: "Claude",
      cache: makeSource("claude", "separate_input_cache_read_cache_write", "invalid_tokens",
        claudeResidual,
        makeHit(0.2, { requests: 8, known: 8, read: 20, denom: 100 })),
      outcome: claude,
    },
    {
      source: "kimi",
      agentId: "kimi",
      label: "Kimi Code",
      cache: makeSource("kimi", "separate_input_cache_read_cache_write", "no_previous",
        makeHit(0.25, { requests: 4, known: 4, read: 25, denom: 100 }),
        makeHit(null, { status: "no_data", requests: 0, known: 0 })),
      outcome: kimi,
    },
    {
      source: "dsh",
      agentId: "dsh",
      label: "DeepSeek Harness",
      // Cache has no data; status/retry aggregate is still valid.
      cache: makeSource("dsh", "included_input", "no_data",
        makeHit(null, { status: "no_data", requests: 0, known: 0 }),
        makeHit(null, { status: "no_data", requests: 0, known: 0 })),
      outcome: dsh,
    },
    {
      source: "opencode",
      agentId: "opencodego",
      label: "OpenCode",
      cache: makeSource("opencode", "included_input", "comparable",
        makeHit(0.3, { requests: 2, known: 2, read: 3, denom: 10 }),
        makeHit(0.25, { requests: 2, known: 2, read: 3, denom: 12 }), 5),
      outcome: opencodeError,
    },
    {
      source: "minimaxcode",
      agentId: "minimax",
      label: "MiniMax Code",
      cache: makeSource("minimaxcode", "included_input", "comparable",
        makeHit(0.6, { requests: 3, known: 3, read: 18, denom: 30 }),
        makeHit(0.5, { requests: 3, known: 3, read: 15, denom: 30 }), 10),
      // Missing request_outcomes: old IPC-style unavailable row.
    },
  ];
  const dataSources = fixture.map(({ source, cache, outcome }) => {
    const row = { ...cache, ...(outcome ? { request_outcomes: outcome } : {}) };
    if (source === "zcode") {
      // Session-level repeated-read evidence and identifiers must never leak.
      row.session_id = "SESSION_SENTINEL";
      row.repeated_read = { evidence: "READ_SENTINEL" };
    }
    return row;
  });
  const data = {
    from_ms: period.currentFromMs,
    to_ms: period.currentToMs,
    prev_from_ms: period.previousFromMs,
    prev_to_ms: period.previousToMs,
    failed_sources: ["DEVICE_SENTINEL"],
    sources: dataSources,
  };
  const allAgentIds = [...fixture.map((item) => item.agentId), "cursor"];
  const baseProps = {
    data,
    loading: false,
    error: false,
    agentVisibility: REPORT_TEST_ALL_VISIBLE,
    agentScope: "all",
    reportAgentIds: allAgentIds,
    agentMeta: REPORT_TEST_META,
    deviceUnavailable: false,
    scopeNote: t("report.cacheCompare.localScopeRemote"),
    period,
  };
  const renderAll = (props = {}) => {
    const cacheHtml = render("zh", ReportCacheComparison, { ...baseProps, ...props });
    const outcomesHtml = render("zh", ReportRequestOutcomes, {
      ...baseProps,
      ...props,
      currency: "usd",
    });
    const md = weekly.buildWeeklyReportMarkdown({
      period,
      data: props.data ?? data,
      agentVisibility: props.agentVisibility ?? REPORT_TEST_ALL_VISIBLE,
      agentScope: props.agentScope ?? "all",
      currency: "usd",
      locale: "zh",
      t,
    });
    return { cacheHtml, outcomesHtml, md };
  };
  const sourceIds = (html) =>
    [...html.matchAll(/data-source="([^"]+)"/g)].map((match) => match[1]);
  const labelsIn = (section) =>
    [...section.matchAll(/^- \*\*(.+?)\*\*/gm)].map((match) => match[1]);

  const all = renderAll();
  const { cacheHtml, outcomesHtml, md } = all;
  const cacheSection = markdownSection(md, t("report.cacheCompare.title"));
  const outcomeSection = markdownSection(md, t("report.weekly.md.outcomesTitle"));
  assert.ok(cacheSection && outcomeSection);

  // ===== Same fixed period, local scope and visible source aliases =====
  assert.ok(cacheHtml.includes(currentRange) && cacheHtml.includes(previousRange));
  assert.ok(outcomesHtml.includes(currentRange));
  assert.ok(cacheHtml.includes(t("report.cacheCompare.includesToday")));
  assert.ok(outcomesHtml.includes(t("report.cacheCompare.includesToday")));
  assert.ok(md.includes(t("report.weekly.currentRange", { range: currentRange })));
  assert.ok(md.includes(t("report.weekly.previousRange", { range: previousRange })));
  assert.ok(md.includes(t("report.weekly.scopeLocal")));
  assert.ok(md.includes(t("report.weekly.scopeAgents", {
    agents: [...fixture.map((item) => item.label), "Cursor"].join(", "),
  })));

  const expectedCacheIds = [...fixture.filter((item) => item.cache.status !== "no_data").map((item) => item.agentId), "cursor"];
  const expectedOutcomeIds = [...fixture.map((item) => item.agentId), "cursor"];
  assert.deepEqual(sourceIds(cacheHtml), expectedCacheIds);
  assert.deepEqual(sourceIds(outcomesHtml), expectedOutcomeIds);
  assert.deepEqual(labelsIn(cacheSection), fixture.filter((item) => item.cache.status !== "no_data").map((item) => item.label));
  assert.deepEqual(labelsIn(outcomeSection), fixture.map((item) => item.label));

  // ===== Cache no_data must stay hidden on the cache card, yet its valid
  // outcome row must render on the outcome card and in the weekly report. =====
  assert.equal(rowFor(cacheHtml, "dsh"), "");
  assert.equal(markdownItem(cacheSection, "DeepSeek Harness"), "");
  const dshOutcomeCard = htmlText(rowFor(outcomesHtml, "dsh"));
  const dshOutcomeMd = markdownItem(outcomeSection, "DeepSeek Harness");
  assert.ok(dshOutcomeCard.includes(t("report.requestOutcomes.sourceUnavailable")));
  assert.ok(dshOutcomeMd.includes(t("report.requestOutcomes.sourceUnavailable")));
  assert.ok(dshOutcomeCard.includes(t("report.requestOutcomes.total")));
  assert.ok(dshOutcomeMd.includes(t("report.requestOutcomes.total")));

  // ===== Cursor is equally excluded everywhere (unavailable rows, no numbers). =====
  assert.equal(sourceIds(cacheHtml).at(-1), "cursor");
  assert.equal(sourceIds(outcomesHtml).at(-1), "cursor");
  assert.match(cacheHtml, /data-source="cursor" data-status="unavailable"/);
  assert.match(outcomesHtml, /data-source="cursor" data-status="unavailable"/);
  assert.ok(htmlText(rowFor(cacheHtml, "cursor")).includes(t("report.cacheCompare.cursorUnavailable")));
  assert.ok(htmlText(rowFor(outcomesHtml, "cursor")).includes(t("report.requestOutcomes.cursorUnavailable")));
  assert.ok(md.includes(t("report.weekly.cursorExcluded")));

  // ===== Cache card and weekly Markdown use the same sample/denominator,
  // change and usage-status rules for every local source =====
  for (const item of fixture) {
    const cardRow = htmlText(rowFor(cacheHtml, item.agentId));
    const mdRow = markdownItem(cacheSection, item.label);
    if (item.cache.status === "no_data") {
      assert.equal(cardRow, "");
      assert.equal(mdRow, "");
      continue;
    }
    assert.ok(cardRow && mdRow, `${item.label} must render`);
    for (const [side, p] of [["current", item.cache.current], ["previous", item.cache.previous]]) {
      const expectedRate = cachePure.periodIsUsable(p)
        ? cachePure.formatCacheHitRate(p.cache_hit_rate)
        : "—";
      const sample = t("report.cacheCompare.sample", {
        known: fmt(p.known_samples),
        requests: fmt(p.requests),
      });
      const read = `${t("report.cacheCompare.readLabel")} ${tokenText(p.cache_read_tokens)}`;
      const denom = `${t("report.cacheCompare.inputTotalLabel")} ${tokenText(p.denominator_tokens)}`;
      for (const [surface, text] of [[`cache card/${side}`, cardRow], [`weekly/${side}`, mdRow]]) {
        assert.ok(text.includes(expectedRate), `${surface} rate ${expectedRate}`);
        assert.ok(text.includes(sample), `${surface} sample ${sample}`);
        assert.ok(text.includes(read), `${surface} read ${read}`);
        assert.ok(text.includes(denom), `${surface} denominator ${denom}`);
      }
    }
    const basisKey = item.cache.basis === "separate_input_cache_read_cache_write"
      ? "report.cacheCompare.basisSeparate"
      : "report.cacheCompare.basisIncluded";
    for (const text of [cardRow, mdRow]) assert.ok(text.includes(t(basisKey)));
    const delta = cachePure.roundedDelta(item.cache.delta_percentage_points);
    let expectedChange;
    if (item.cache.status === "comparable" && delta !== null) {
      const tone = cachePure.cacheComparisonTone(item.cache.delta_percentage_points);
      expectedChange = tone === "down"
        ? t("report.cacheCompare.deltaDown", { delta: Math.abs(delta).toFixed(2) })
        : tone === "up"
          ? t("report.cacheCompare.deltaUp", { delta: Math.abs(delta).toFixed(2) })
          : t("report.cacheCompare.deltaFlat");
    } else if (item.cache.status === "comparable") {
      expectedChange = t("report.cacheCompare.deltaUnknown");
    } else {
      expectedChange = t(cachePure.sourceStatusTranslationKey(item.cache.status), {
        date: item.cache.earliest_ms === null ? "—" : cachePure.formatLocalDate(item.cache.earliest_ms),
      });
    }
    for (const text of [cardRow, mdRow]) assert.ok(text.includes(expectedChange), `${item.label} change ${expectedChange}`);
    if (item.cache.status === "error") {
      assert.ok(cardRow.includes(t("report.cacheCompare.status.error")));
      assert.ok(mdRow.includes(t("report.cacheCompare.status.error")));
      assert.ok(!mdRow.includes("40.00%"), "error cache row must not retain stale ratio");
    }
  }
  // Defensive residual-ratio check: cache card and weekly both use periodIsUsable.
  const claudeCacheRow = htmlText(rowFor(cacheHtml, "claude"));
  const claudeMdRow = markdownItem(cacheSection, "Claude");
  assert.equal(claudeCacheRow.includes("41.71%"), false);
  assert.equal(claudeMdRow.includes("41.71%"), false);
  assert.equal(md.includes("41.71%"), false);
  assert.ok(claudeCacheRow.includes("—") && claudeMdRow.includes("—"));
  assert.ok(claudeCacheRow.includes("20.00%") && claudeMdRow.includes("20.00%"));

  // ===== Outcome card and weekly outcome section share coverage, costs and
  // every missing/unknown/pricing/error caveat =====
  for (const item of fixture) {
    const cardRow = htmlText(rowFor(outcomesHtml, item.agentId));
    const mdRow = markdownItem(outcomeSection, item.label);
    assert.ok(cardRow && mdRow, `${item.label} outcome must render`);
    const outcome = item.outcome;
    if (!outcome) {
      for (const text of [cardRow, mdRow]) assert.ok(text.includes(t("report.requestOutcomes.unavailable")));
      continue;
    }
    if (outcome.status === "error") {
      for (const text of [cardRow, mdRow]) assert.ok(text.includes(t("report.requestOutcomes.readError")));
      continue;
    }
    if (outcome.status_missing && outcome.retry_missing) {
      for (const text of [cardRow, mdRow]) {
        assert.ok(text.includes(t("report.requestOutcomes.total")));
        assert.ok(text.includes(t("report.requestOutcomes.sourceUnavailable")));
      }
      continue;
    }
    const cost = outcomePure.requestOutcomeCostText(outcome, "usd");
    if (cost !== "—") {
      for (const text of [cardRow, mdRow]) assert.ok(text.includes(cost), `${item.label} cost ${cost}`);
    }
    if (
      !outcome.cost_error &&
      outcome.related_requests !== null &&
      outcome.related_requests > 0 &&
      outcome.related_unpriced_requests > 0
    ) {
      const coverage = t("report.requestOutcomes.pricedCoverage", {
        priced: fmt(outcome.related_priced_requests),
        related: fmt(outcome.related_requests),
      });
      for (const text of [cardRow, mdRow]) assert.ok(text.includes(coverage), `${item.label} coverage ${coverage}`);
    } else if (!outcome.cost_error && outcome.related_requests !== null && outcome.related_requests > 0) {
      // Same rule as the card: a fully covered cost carries no partial-coverage note.
      assert.equal(cardRow.includes("已计价"), false);
      assert.equal(mdRow.includes("已计价"), false);
    }
    const notes = outcomePure.outcomeNotes(outcome, t);
    for (const note of notes) {
      for (const text of [cardRow, mdRow]) assert.ok(text.includes(note), `${item.label} note ${note}`);
    }
    for (const [label, value] of [
      [t("report.requestOutcomes.total"), outcome.requests],
      [t("report.requestOutcomes.failed"), outcome.failed_requests],
      [t("report.requestOutcomes.retryRequests"), outcome.retry_requests],
      [t("report.requestOutcomes.retryAttempts"), outcome.retry_attempts],
      [t("report.requestOutcomes.related"), outcome.related_requests],
    ]) {
      if (value !== null) {
        assert.ok(cardRow.includes(label), `${item.label} card label ${label}`);
        assert.ok(mdRow.includes(label), `${item.label} markdown label ${label}`);
        assert.ok(cardRow.includes(fmt(value)), `${item.label} card ${label}=${fmt(value)}`);
        assert.ok(mdRow.includes(fmt(value)), `${item.label} markdown ${label}=${fmt(value)}`);
      }
    }
  }
  // Outcome-query error must not wipe the still-valid cache comparison.
  const opencodeMdCache = markdownItem(cacheSection, "OpenCode");
  const opencodeMdOutcome = markdownItem(outcomeSection, "OpenCode");
  assert.ok(opencodeMdCache.includes("30.00%"));
  assert.ok(opencodeMdOutcome.includes(t("report.requestOutcomes.readError")));
  assert.ok(htmlText(rowFor(cacheHtml, "opencodego")).includes("30.00%"));
  assert.ok(htmlText(rowFor(outcomesHtml, "opencodego")).includes(t("report.requestOutcomes.readError")));

  // ===== Session-level repeated-read evidence never crosses into the report. =====
  assert.ok(md.includes(t("report.weekly.md.readComparisonOmitted")));
  assert.equal(md.split("重复读取").length - 1, 1);
  for (const text of [md, htmlText(cacheHtml), htmlText(outcomesHtml)]) {
    assert.equal(text.includes("SESSION_SENTINEL"), false);
    assert.equal(text.includes("READ_SENTINEL"), false);
    assert.equal(text.includes("DEVICE_SENTINEL"), false);
  }

  // ===== Same visibility and agent-scope filter on all three surfaces =====
  const filteredVisibility = { ...REPORT_TEST_ALL_VISIBLE, kimi: false, minimax: false, cursor: false };
  const filteredIds = allAgentIds.filter((id) => id !== "kimi" && id !== "minimax" && id !== "cursor");
  const filtered = renderAll({
    agentVisibility: filteredVisibility,
    reportAgentIds: filteredIds,
  });
  assert.deepEqual(sourceIds(filtered.cacheHtml), ["zai", "codex", "claude", "opencodego"]);
  assert.deepEqual(sourceIds(filtered.outcomesHtml), ["zai", "codex", "claude", "dsh", "opencodego"]);
  const filteredCacheSection = markdownSection(filtered.md, t("report.cacheCompare.title"));
  const filteredOutcomeSection = markdownSection(filtered.md, t("report.weekly.md.outcomesTitle"));
  assert.deepEqual(labelsIn(filteredCacheSection), ["Z.ai", "Codex", "Claude", "OpenCode"]);
  assert.deepEqual(labelsIn(filteredOutcomeSection), ["Z.ai", "Codex", "Claude", "DeepSeek Harness", "OpenCode"]);
  for (const text of [filtered.cacheHtml, filtered.md]) {
    assert.equal(text.includes("Kimi Code"), false);
    assert.equal(text.includes("MiniMax Code"), false);
  }
  assert.equal(filtered.outcomesHtml.includes("Kimi Code"), false);
  assert.equal(filtered.outcomesHtml.includes("MiniMax Code"), false);

  const scoped = renderAll({ agentScope: "codex" });
  assert.deepEqual(sourceIds(scoped.cacheHtml), ["codex"]);
  assert.deepEqual(sourceIds(scoped.outcomesHtml), ["codex"]);
  assert.deepEqual(labelsIn(markdownSection(scoped.md, t("report.cacheCompare.title"))), ["Codex"]);
  assert.deepEqual(labelsIn(markdownSection(scoped.md, t("report.weekly.md.outcomesTitle"))), ["Codex"]);
  assert.ok(scoped.md.includes(`当前可见 Agent：Codex`));
  for (const label of ["Z.ai", "Claude", "Cursor", "Kimi Code", "DeepSeek Harness", "OpenCode", "MiniMax Code"]) {
    assert.equal(scoped.md.includes(`**${label}**`), false);
  }

  console.log("report-pipeline-tests: all assertions passed");
} finally {
  await server.close();
}
