// Synthetic ledger rows exercise the actual dashboard model without opening any logs.
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { desktopSsrServerConfig } from "./desktop-ssr-loader.mjs";

const server = await createServer(desktopSsrServerConfig);
try {
  const {
    groupTasks, trackPosition, targetName, toolTracks, locateReminder, reminderWindow,
    isTaskReminder, taskCosts, estimatedCost, taskRequestCost, taskRequestCount,
    taskHighlights, taskTopRequests, requestBreakdown, taskRetryStats, resolveTaskSession, locateTaskRequest, stamp,
  } = await server.ssrLoadModule(
    "/src/dashboard/sessions/taskTimeline.ts"
  );
  const row = (id, parent, start, end, source = "codex") => ({
    session_id: id, parent_session_id: parent, source, started_at: start, last_at: end,
    project: "/same/project", requests: 2, total_tokens: 400, cost_usd: 1, cost_cny: 7,
  });
  const root = row("a", null, 100, 180);
  const first = row("b", "a", 120, 160);
  const parallel = row("c", "a", 130, 200);
  const nested = row("d", "b", 140, 140);
  const sameId = row("a", null, 100, 190, "claude");
  const claudeAgent = row("agent-abc", "a", 100, 140, "claude");
  const sample = [nested, parallel, sameId, first, claudeAgent, root];
  {
    const { idleSkips } = await server.ssrLoadModule("/src/dashboard/sessions/useSessionsData.ts");
    const idle = { sessions: [{ state: "idle" }], failed_sources: [] };
    assert.equal(idleSkips(null, idle, 0), 0);
    assert.equal(idleSkips(idle, idle, 0), 1);
    assert.equal(idleSkips(idle, idle, 1), 2);
    assert.equal(idleSkips(idle, idle, 2), 2);
    assert.equal(idleSkips(idle, { ...idle, sessions: [] }, 2), 0);
    assert.equal(idleSkips(idle, { ...idle, failed_sources: ["codex"] }, 2), 0);
    const busy = { sessions: [{ state: "running" }], failed_sources: [] };
    assert.equal(idleSkips(busy, busy, 2), 0);
    const { mergeSessionFeed } = await server.ssrLoadModule("/src/api.ts");
    const initial = { versions: ["a", "b"], sessions: [root, first], generated_at: 1 };
    assert.equal(mergeSessionFeed({ sessions: sample }).sessions, sample);
    const same = mergeSessionFeed({ versions: ["a", "b"], sessions: [], generated_at: 2 }, initial);
    assert.equal(same.sessions, initial.sessions);
    assert.equal(same.generated_at, 2);
    const changed = mergeSessionFeed({ versions: ["b", "c"], sessions: [parallel] }, same);
    assert.deepEqual(changed.sessions, [first, parallel]);
    assert.equal(changed.sessions[0], first);
    const reordered = mergeSessionFeed({ versions: ["c", "b"], sessions: [] }, changed);
    assert.deepEqual(reordered.sessions, [parallel, first]);
    assert.deepEqual(mergeSessionFeed({ versions: [], sessions: [] }, changed).sessions, []);
    assert.throws(() => mergeSessionFeed({ versions: ["missing"], sessions: [] }, same));
    assert.throws(() => mergeSessionFeed({ versions: [], sessions: [root] }, same));
  }
  const groups = groupTasks(sample);
  assert.equal(groups.length, 2);
  assert.deepEqual(groupTasks([...sample].reverse()), groups);
  const [codex, claude] = groups;
  assert.deepEqual(codex.members.map(({ session, depth }) => [session.session_id, depth]),
    [["a", 0], ["b", 1], ["d", 2], ["c", 1]]);
  assert.deepEqual(claude.members.map(m => m.session), [sameId, claudeAgent]);
  assert.equal(codex.end - codex.start, 100);
  assert.deepEqual([codex.requests, codex.tokens, codex.usd, codex.cny], [8, 1600, 4, 28]);
  assert.deepEqual(trackPosition(codex, first), { left: 20, width: 40 });
  assert.deepEqual(trackPosition(codex, nested), { left: 40, width: 0 });
  assert.equal(targetName(first), "project · b");

  const orphans = groupTasks([first, parallel, sameId, nested]);
  assert.equal(orphans.length, 3);
  assert.equal(orphans.filter(g => g.missing).length, 2);
  assert.equal(orphans.find(g => g.root === first).members.length, 2);
  assert.equal(groupTasks([{ ...first, parent_session_id: undefined, parent_missing: true }])[0].missing, true);
  assert.deepEqual(trackPosition(groupTasks([nested])[0], nested), { left: 0, width: 0 });
  assert.deepEqual(groupTasks([row("", null, 1, 2), row("a", null, 1, 3, "kimi")]), []);
  const cycle = groupTasks([row("a", "b", 1, 2), first, nested, row("x", "x", 1, 2)]);
  assert.equal(cycle.length, 4);
  assert.ok(cycle.every(g => g.missing && g.members.length === 1));
  const tools = toolTracks([
    { started_at: 100, ended_at: 300 },
    { started_at: 150, ended_at: 200 },
    { started_at: null, ended_at: 300 },
    { started_at: 140, ended_at: null },
  ]);
  assert.deepEqual(tools.map(t => [t.left, t.width, t.duration]),
    [[0, 100, 200], [25, 25, 50], [100, 0, null], [20, 0, null]]);
  assert.equal(toolTracks([{ started_at: 0, ended_at: 0 }])[0].duration, 0);
  assert.deepEqual(toolTracks([]), []);
  const notice = { source: "codex", task_key: "c123456789abcdef", time: 1000 };
  assert.ok(isTaskReminder(notice));
  const interval = { ...notice, quota_end: 5000 };
  assert.ok(isTaskReminder(interval));
  assert.equal(isTaskReminder({ ...interval, source: "claude" }), false);
  for (const quota_end of [999, 1000, NaN, "5000"]) {
    assert.equal(isTaskReminder({ ...notice, quota_end }), false);
  }
  assert.equal(isTaskReminder({ ...notice, time: undefined }), false);
  assert.equal(isTaskReminder({ ...notice, source: "other" }), false);
  assert.equal(isTaskReminder({ ...notice, task_key: "../example" }), false);
  assert.equal(reminderWindow(notice, notice.time + 7200000), 6);
  assert.equal(reminderWindow(notice, notice.time + 21600000), 24);
  assert.equal(reminderWindow(notice, notice.time + 86400000), 72);
  assert.equal(locateReminder(groups, notice), null);
  assert.equal(locateReminder(groups, { ...notice, task_key: null }), null);
  nested.task_key = notice.task_key;
  sameId.task_key = notice.task_key;
  const linked = locateReminder(groups, notice);
  assert.equal(locateReminder(groups, interval).task, linked.task);
  assert.equal(linked.task, codex);
  assert.equal(linked.session, nested);
  assert.equal(locateReminder(groups, { ...notice, source: "claude" }).task, claude);
  first.task_key = notice.task_key;
  assert.equal(locateReminder(groups, notice), null);
  assert.equal(locateReminder(groups, interval), null);

  const { I18nProvider } = await server.ssrLoadModule("/src/i18n/index.tsx");
  const { CodexChanges } = await server.ssrLoadModule("/src/dashboard/quota/CodexChanges.tsx");
  const renderChanges = changes => renderToStaticMarkup(createElement(I18nProvider, null,
    createElement(CodexChanges, { analysis: { changes }, onOpenTask() {} })));
  const drop = {
    minutes: 300, start: 1000, end: 5000, reset_at: 70000, before_used: 21, after_used: 24,
    requests: 0, tokens: 0, session_count: 0, incomplete: false, sessions: [],
  };
  const matched = {
    ...drop, requests: 1, tokens: 120, session_count: 1, incomplete: true,
    sessions: [{ task_key: notice.task_key, title: "demo", requests: 1, cached: 30, output: 50, tokens: 120 }],
  };
  const markup = renderChanges([matched, { ...drop, minutes: 43200 }]);
  assert.match(markup, /79% → 76%/);
  assert.equal(markup.match(/class="db-seg__btn\b/g)?.length, 2);
  assert.match(markup, /demo/);
  assert.match(markup, /db-task__partial/);
  assert.doesNotMatch(renderChanges([drop]), /<table/);
  assert.notEqual(renderChanges([]), renderChanges(null));

  const { CodexQuotaCard } = await server.ssrLoadModule("/src/dashboard/quota/CodexQuotaCard.tsx");
  const renderForecast = backtest => {
    const estimate = { low: 100, center: 150, high: 210, official_reference: false, rollout_samples: 0 };
    const analysis = {
      windows: [{ minutes: 300, observed_at: 1000, reset_at: 90000, remaining_pct: 42, used_changed: true }],
      models: [{ model: "demo", cache_rate: 0.5, output_share: 0.1, windows: [{
        minutes: 300, standard: { samples: 8, estimate, backtest },
        fast: { samples: 0, estimate: { ...estimate, official_reference: true }, backtest: null },
      }] }],
    };
    return renderToStaticMarkup(createElement(I18nProvider, null, createElement(CodexQuotaCard, {
      analysis, status: "loaded", now: 2000,
    })));
  };
  const latest = { start: 100, end: 500, tokens: 220, predicted: 3.75, observed: 4, training_samples: 5 };
  assert.doesNotMatch(renderForecast(null), /db-codex-quota__trial/);
  const few = renderForecast({ count: 1, mean_absolute_error: null, latest });
  assert.match(few, /3[.,]75/);
  assert.doesNotMatch(few, /NaN|undefined|null/);
  const checked = renderForecast({ count: 4, mean_absolute_error: 1.25, latest });
  assert.equal(checked.match(/db-codex-quota__trial/g)?.length, 1);
  assert.match(checked, /1[.,]25/);

  const model = (model_id, requests, cost_usd, unpriced_requests = 0, cost_breakdown) => ({
    model_id, requests, total_tokens: requests * 200, cost_usd, cost_cny: cost_usd * 7,
    retries: 0, unpriced_requests,
    ...(cost_breakdown ? { cost_breakdown } : {}),
  });
  assert.equal(taskCosts(codex), null);
  root.task_models = [model("early", 1, 0.25), model("late", 1, 0.75)];
  first.task_models = [model("late", 2, 1)];
  parallel.task_models = [model("early", 2, 1)];
  nested.task_models = [{ ...model("late", 2, 1), retries: 3 }];
  const spend = taskCosts(codex);
  assert.deepEqual([spend.main.cost_usd, spend.agents.cost_usd, spend.total.cost_usd], [1, 3, 4]);
  assert.equal(spend.agents.cost_cny, 21);
  assert.equal(spend.total.retries, 3);
  assert.equal(spend.total.requests, 8);
  assert.equal(spend.total.total_tokens, codex.tokens);
  assert.deepEqual(spend.models.map(m => [m.model_id, m.requests, m.cost_usd]),
    [["late", 5, 2.75], ["early", 3, 1.25]]);
  nested.task_models = [model("unknown", 2, 0, 2)];
  const partial = taskCosts(codex);
  assert.equal(partial.total.unpriced_requests, 2);
  assert.equal(partial.total.cost_usd, 3);
  assert.equal(estimatedCost(3, "usd", 2), "$3.00*");
  assert.equal(estimatedCost(0, "cny", 2), "—");
  assert.equal(estimatedCost(0, "cny", 0), "¥0.00");

  const [{ TaskCosts }, { TaskTimeline }] = await Promise.all([
    server.ssrLoadModule("/src/dashboard/sessions/TaskCosts.tsx"),
    server.ssrLoadModule("/src/dashboard/sessions/TaskTimelinePanel.tsx"),
  ]);
  const parts = (nonCache, cacheRead, cacheWrite, output) => ({
    non_cache_input: { usd: nonCache, cny: nonCache * 7 },
    cache_read: { usd: cacheRead, cny: cacheRead * 7 },
    cache_write: { usd: cacheWrite, cny: cacheWrite * 7 },
    output: { usd: output, cny: output * 7 },
  });
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
  const renderWithLocale = (locale, node) => {
    const previous = globalThis.localStorage;
    const data = new Map([["zbar-locale", locale]]);
    globalThis.localStorage = {
      getItem: key => data.get(String(key)) ?? null,
      setItem: (key, value) => data.set(String(key), String(value)),
      removeItem: key => data.delete(String(key)),
    };
    try {
      return renderToStaticMarkup(createElement(I18nProvider, null, node));
    } finally {
      if (previous === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = previous;
    }
  };
  const renderCosts = (costs, currency, locale = "zh") =>
    renderWithLocale(locale, createElement(TaskCosts, { costs, currency, missing: false }));

  root.task_models = [model("shared", 2, 0.30, 0, parts(0.20, 0.05, 0.01, 0.04))];
  first.task_models = [model("shared", 2, 0.20, 0, parts(0.02, 0.10, 0.03, 0.05))];
  parallel.task_models = [model("other", 2, 0.10, 0, parts(0.01, 0.02, 0.03, 0.04))];
  nested.task_models = [model("unknown", 2, 0, 2)];
  const merged = taskCosts(codex);
  assert.ok(merged?.total.cost_breakdown);
  near(merged.total.cost_usd, 0.6);
  near(merged.total.cost_breakdown.non_cache_input.usd, 0.23);
  near(merged.total.cost_breakdown.cache_read.usd, 0.17);
  near(merged.total.cost_breakdown.cache_write.usd, 0.07);
  near(merged.total.cost_breakdown.output.usd, 0.13);
  const shared = merged.models.find(row => row.model_id === "shared");
  assert.equal(shared.requests, 4);
  near(shared.cost_usd, 0.5);

  const usdMarkup = renderCosts(merged, "usd");
  assert.match(usdMarkup, /db-task-cost__breakdown/);
  assert.match(usdMarkup, /非缓存输入/);
  assert.match(usdMarkup, /缓存读取/);
  assert.match(usdMarkup, /缓存写入/);
  assert.match(usdMarkup, />输出</);
  assert.match(usdMarkup, /已知小计/);
  for (const amount of ["$0.23", "$0.17", "$0.07", "$0.13"]) {
    assert.ok(usdMarkup.includes(amount), `missing USD breakdown ${amount}`);
  }
  const cnyMarkup = renderCosts(merged, "cny", "en");
  assert.match(cnyMarkup, /Uncached input/);
  assert.match(cnyMarkup, /Cache read/);
  assert.match(cnyMarkup, /Cache write/);
  assert.match(cnyMarkup, />Output</);
  assert.match(cnyMarkup, /Known subtotal/);
  for (const amount of ["¥1.61", "¥1.19", "¥0.49", "¥0.91"]) {
    assert.ok(cnyMarkup.includes(amount), `missing CNY breakdown ${amount}`);
  }
  assert.ok(!cnyMarkup.includes("$0.23"));

  const panelMarkup = renderWithLocale("zh", createElement(TaskTimeline, {
    sessions: [root, first, parallel, nested],
    currency: "usd",
    generatedAt: 2000,
    windowHours: 6,
    reminder: undefined,
    onDismiss() {},
    onOpen() {},
  }));
  assert.match(panelMarkup, /db-task-cost__breakdown/);
  assert.match(panelMarkup, /db-task__partial/);
  assert.match(panelMarkup, /2 条请求缺少模型单价/);
  assert.match(panelMarkup, /已知小计/);

  // Legacy known-cost rows without a breakdown (or a malformed/mismatched
  // breakdown) must hide the four parts, never present a partial sum as total.
  root.task_models = [model("legacy", 8, 10)];
  first.task_models = [];
  parallel.task_models = [];
  nested.task_models = [];
  const legacyCosts = taskCosts(codex);
  assert.ok(legacyCosts);
  assert.equal(legacyCosts.total.cost_breakdown, undefined);
  const legacyMarkup = renderCosts(legacyCosts, "usd");
  assert.doesNotMatch(legacyMarkup, /db-task-cost__breakdown/);
  assert.doesNotMatch(legacyMarkup, /非缓存输入|缓存读取|缓存写入/);
  assert.ok(legacyMarkup.includes("$10.00"));

  root.task_models = [model("modern", 4, 10, 0, parts(4, 2, 1, 3))];
  first.task_models = [model("legacy", 4, 10)];
  const mixedCosts = taskCosts(codex);
  assert.ok(mixedCosts);
  near(mixedCosts.total.cost_usd, 20);
  assert.equal(mixedCosts.total.cost_breakdown, undefined);
  const mixedMarkup = renderCosts(mixedCosts, "usd");
  assert.doesNotMatch(mixedMarkup, /db-task-cost__breakdown/);
  assert.doesNotMatch(mixedMarkup, /非缓存输入|缓存读取|缓存写入/);
  assert.ok((mixedMarkup.match(/\$10\.00/g) ?? []).length >= 2);

  root.task_models = [model("bad", 8, 10, 0, { non_cache_input: { usd: 10, cny: 70 } })];
  first.task_models = [];
  const badCosts = taskCosts(codex);
  assert.ok(badCosts);
  assert.equal(badCosts.total.cost_breakdown, undefined);
  assert.doesNotMatch(renderCosts(badCosts, "usd"), /db-task-cost__breakdown/);
  root.task_models = [model("mismatch", 8, 10, 0, parts(1, 1, 1, 1))];
  const mismatchCosts = taskCosts(codex);
  assert.ok(mismatchCosts);
  assert.equal(mismatchCosts.total.cost_breakdown, undefined);
  assert.doesNotMatch(renderCosts(mismatchCosts, "usd"), /db-task-cost__breakdown/);

  // Unknown-price zero-cost rows do not hide another model's known split.
  root.task_models = [model("free", 8, 0, 0, parts(0, 0, 0, 0))];
  const freeCosts = taskCosts(codex);
  assert.ok(freeCosts?.total.cost_breakdown);
  for (const key of ["non_cache_input", "cache_read", "cache_write", "output"]) {
    assert.equal(freeCosts.total.cost_breakdown[key].usd, 0);
  }
  const freeMarkup = renderCosts(freeCosts, "usd");
  assert.match(freeMarkup, /db-task-cost__breakdown/);
  assert.ok((freeMarkup.match(/\$0\.00/g) ?? []).length >= 4);
  assert.ok(!freeMarkup.includes("已知小计"));

  // Legacy zero-cost rows and zero-token failures (requests=1, unpriced=0,
  // cost=0, no parts) must not hide another model's known split.
  root.task_models = [model("known", 6, 0.6, 0, parts(0.3, 0.1, 0.1, 0.1))];
  first.task_models = [model("old-zero", 1, 0, 0)];
  parallel.task_models = [model("zero-token-failure", 1, 0, 0)];
  nested.task_models = [];
  const mixedZeroCosts = taskCosts(codex);
  assert.ok(mixedZeroCosts?.total.cost_breakdown);
  near(mixedZeroCosts.total.cost_usd, 0.6);
  near(mixedZeroCosts.total.cost_breakdown.non_cache_input.usd, 0.3);
  assert.match(renderCosts(mixedZeroCosts, "usd"), /db-task-cost__breakdown/);

  first.task_models = [];
  parallel.task_models = [];
  root.task_models = [model("missing", 8, 0, 8)];
  const missingCosts = taskCosts(codex);
  assert.ok(missingCosts);
  assert.equal(missingCosts.total.cost_breakdown, undefined);
  assert.equal(missingCosts.total.unpriced_requests, 8);
  const missingMarkup = renderCosts(missingCosts, "usd");
  assert.doesNotMatch(missingMarkup, /db-task-cost__breakdown/);
  assert.match(missingMarkup, /—/);

  // A nonzero ultra-small estimate must not render as a true $0.0000 zero.
  root.task_models = [model("tiny", 8, 1e-6, 0, parts(1e-7, 2e-7, 3e-7, 4e-7))];
  const tinyCosts = taskCosts(codex);
  assert.ok(tinyCosts?.total.cost_breakdown);
  near(tinyCosts.total.cost_breakdown.non_cache_input.usd, 1e-7);
  const tinyMarkup = renderCosts(tinyCosts, "usd");
  assert.match(tinyMarkup, /db-task-cost__breakdown/);
  assert.ok((tinyMarkup.match(/&lt;\$0\.0001/g) ?? []).length >= 4);
  assert.ok(!tinyMarkup.includes("$0.0000"));

  // Per-request table rows reuse the request cost, cache-read tokens and
  // recorded retry count; old IPC payloads remain readable.
  assert.equal(taskRequestCost({ cost_usd: 0, cost_cny: 0 }, "usd"), "$0.00");
  assert.equal(taskRequestCost({ cost_usd: 0, cost_cny: 0 }, "cny"), "¥0.00");
  assert.equal(taskRequestCost({}, "usd"), "—");
  assert.equal(taskRequestCost({ cost_usd: null, cost_cny: null }, "cny"), "—");
  assert.equal(taskRequestCost({ cost_usd: 0.0028, cost_cny: 0.021 }, "usd"), "$0.0028");
  assert.equal(taskRequestCost({ cost_usd: 0.000001, cost_cny: 0.0000075 }, "usd"), "<$0.0001");
  assert.equal(taskRequestCost({ cost_usd: 0.000001, cost_cny: 0.0000075 }, "cny"), "<¥0.0001");
  assert.equal(taskRequestCost({ cost_usd: NaN, cost_cny: Infinity }, "usd"), "—");
  assert.equal(taskRequestCount(0), "0");
  assert.equal(taskRequestCount(undefined), "—");
  assert.equal(taskRequestCount(null), "—");
  assert.equal(taskRequestCount(1234), (1234).toLocaleString());
  assert.equal(taskRequestCount(-3), "0");

  root.recent_requests = [
    { row_key: "r1", ts: 1000, model_id: "gpt-codex", input: 110, output: 20,
      cache_read: 80, retry_count: 4, cost_usd: 0.0028, cost_cny: 0.021, status: "completed" },
    { row_key: "r2", ts: 1001, model_id: "free", input: 10, output: 2,
      cache_read: 0, retry_count: 0, cost_usd: 0, cost_cny: 0, status: "error" },
    { row_key: "r3", ts: 1002, model_id: "unknown", input: 10, output: 2,
      cache_read: 80, retry_count: 2, cost_usd: null, cost_cny: null, status: "error" },
    { row_key: "r4", ts: 1003, model_id: "tiny", input: 1, output: 0,
      cache_read: 0, retry_count: 0, cost_usd: 0.000001, cost_cny: 0.0000075, status: "completed" },
    { row_key: "r5", ts: 1004, model_id: "legacy", input: 50, output: 10, status: "cancelled" },
  ];
  nested.recent_requests = [
    { row_key: "sub1", ts: 1100, model_id: "sub-model", input: 321, output: 45,
      cache_read: 123, retry_count: 6, cost_usd: 0.0042, cost_cny: 0.03, status: "error" },
  ];
  first.task_key = undefined;
  nested.task_key = undefined;
  const renderRequests = (currency, locale, reminder) => renderWithLocale(locale, createElement(TaskTimeline, {
    sessions: [root, first, parallel, nested],
    currency,
    generatedAt: 2000,
    windowHours: 6,
    reminder,
    onDismiss() {},
    onOpen() {},
  }));
  const requestSection = markup =>
    markup.slice(markup.lastIndexOf('class="db-task__requests"'));
  const requestRows = markup =>
    [...requestSection(markup).matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
      .map(match => match[1])
      .filter(row => !row.includes("<th"));
  const rowByModel = (markup, model) =>
    requestRows(markup).find(row => row.includes(`>${model}<`));

  // A reminder can land beyond both first pages without mounting the whole feed.
  {
    const sessions = Array.from({ length: 60 }, (_, i) => ({
      ...row("large-" + i, i > 24 ? "large-0" : null, i, i > 24 ? 100 : 200 + i),
      title: "large-" + i, task_key: "key-" + i,
      recent_requests: i === 54 ? Array.from({ length: 100 }, (_, n) => ({
        ...root.recent_requests[0], row_key: "request-" + n, ts: 1000 + n,
      })) : [],
    }));
    const markup = renderWithLocale("en", createElement(TaskTimeline, {
      sessions, currency: "usd", generatedAt: 2000, windowHours: 6,
      reminder: { source: "codex", task_key: "key-54" }, onDismiss() {}, onOpen() {},
    }));
    assert.match(markup, /Page 5 \/ 5/);
    assert.match(markup, /Page 3 \/ 3/);
    assert.match(markup, /Page 1 \/ 5/);
    assert.match(markup, /db-sessions__detail-title">large-54/);
    assert.equal(markup.match(/class="db-task__row"/g)?.length, 12);
    assert.equal(requestRows(markup).length, 20);
  }

  const usdRequests = renderRequests("usd", "zh");
  assert.match(usdRequests, /<details class="db-task-cost">/);
  const usdTable = requestSection(usdRequests);
  for (const label of ["输入", "缓存读取", "输出", "估算费用", "重试", "状态"]) {
    assert.ok(usdTable.includes(`>${label}</th>`), `missing request column ${label}`);
  }
  assert.equal(requestRows(usdRequests).length, 5);
  const pricedRow = rowByModel(usdRequests, "gpt-codex");
  assert.ok(pricedRow?.includes("$0.0028"));
  assert.ok(pricedRow?.includes("80"));
  assert.ok(pricedRow?.includes(">4<"));
  const freeRow = rowByModel(usdRequests, "free");
  assert.ok(freeRow?.includes("$0.00"));
  const unknownRow = rowByModel(usdRequests, "unknown");
  assert.ok(unknownRow?.includes(">—<"));
  assert.ok(unknownRow?.includes("80"));
  const tinyRow = rowByModel(usdRequests, "tiny");
  assert.ok(tinyRow?.includes("&lt;$0.0001"));
  assert.ok(!tinyRow?.includes("$0.0000"));
  assert.ok(!usdRequests.includes("$0.0000"));
  const legacyRow = rowByModel(usdRequests, "legacy");
  assert.equal((legacyRow?.match(/—/g) ?? []).length, 3, "old IPC row lacks cost/cache/retry");

  const cnyRequests = renderRequests("cny", "en");
  const cnyTable = requestSection(cnyRequests);
  for (const label of ["Cache read", "Est. cost", "Retries"]) {
    assert.ok(cnyTable.includes(`>${label}</th>`), `missing English request column ${label}`);
  }
  assert.ok(rowByModel(cnyRequests, "gpt-codex")?.includes("¥0.02"));
  assert.ok(rowByModel(cnyRequests, "free")?.includes("¥0.00"));
  assert.ok(rowByModel(cnyRequests, "tiny")?.includes("&lt;¥0.0001"));
  assert.ok(!cnyTable.includes("$0.0028"));

  // A reminder selects the linked subagent; the request table follows the
  // same selected-session switch as the context chart.
  nested.task_key = notice.task_key;
  const subagentRequests = renderRequests("usd", "zh", notice);
  assert.match(subagentRequests, /<details class="db-task-cost" open="">/);
  assert.match(subagentRequests, /<h3 tabindex="-1" class="db-sessions__detail-title">/);
  const subagentTable = requestSection(subagentRequests);
  assert.ok(subagentTable.includes("sub-model"));
  assert.ok(subagentTable.includes("$0.0042"));
  assert.ok(!subagentTable.includes("gpt-codex"));
  assert.doesNotMatch(renderRequests("usd", "zh", { ...notice, task_key: null }), /db-task-cost/);
  first.task_key = notice.task_key;
  assert.doesNotMatch(renderRequests("usd", "en", notice), /db-task-cost/);
  first.task_key = undefined;

  // Highest-cost requests: merge member candidates, rank raw USD, keep ties
  // stable and never collide cross-session row keys.
  const topRow = (row_key, ts, model_id, usd, cny, cost_breakdown) => ({
    row_key, ts, model_id, input: 1, output: 1, cache_read: 0, retry_count: 0,
    cost_usd: usd, cost_cny: cny, status: "completed",
    ...(cost_breakdown ? { cost_breakdown } : {}),
  });
  const topSession = (session_id, top_requests, unpriced_requests = 0) => ({
    source: "codex", session_id, top_requests, unpriced_requests,
  });
  const mergedTop = taskTopRequests([
    {
      session: topSession("main", [
        topRow("dup", 10, "main-model", 0.5, 3.5),
        topRow("low", 11, "main-low", 0.1, 0.7),
      ]),
      depth: 0,
    },
    {
      session: topSession("sub", [
        topRow("dup", 20, "sub-model", 0.7, 4.9),
        topRow("sub-low", 21, "sub-low", 0.2, 1.4),
      ]),
      depth: 1,
    },
  ]);
  assert.deepEqual(
    mergedTop.items.map(item => [item.session.session_id, item.request.ts]),
    [["sub", 20], ["main", 10], ["sub", 21]],
  );
  assert.equal(mergedTop.items[0].key === mergedTop.items[1].key, false);
  assert.equal(new Set(mergedTop.items.map(item => item.key)).size, 3);
  assert.equal(mergedTop.missingPrices, false);
  assert.equal(mergedTop.partialCandidates, false);

  const rawTop = taskTopRequests([{
    session: topSession("raw", [
      topRow("a", 1, "m", 0.1000003, 0.7),
      topRow("b", 2, "m", 0.1000001, 0.7),
      topRow("c", 3, "m", 0.1000002, 0.7),
    ]),
    depth: 0,
  }]);
  assert.deepEqual(rawTop.items.map(item => item.request.row_key), ["a", "c", "b"]);

  const tiedTop = taskTopRequests([
    {
      session: topSession("first", [
        topRow("t1", 1, "m", 0.3, 2.1),
        topRow("t2", 2, "m", 0.2, 1.4),
      ]),
      depth: 0,
    },
    {
      session: topSession("second", [
        topRow("t3", 3, "m", 0.3, 2.1),
        topRow("t4", 4, "m", 0.2, 1.4),
      ]),
      depth: 1,
    },
  ]);
  assert.deepEqual(tiedTop.items.map(item => item.request.row_key), ["t1", "t3", "t2"]);

  const invalidTop = taskTopRequests([{
    session: topSession("invalid", [
      topRow("zero", 1, "m", 0, 0),
      topRow("nan", 2, "m", NaN, 0.7),
      topRow("inf", 3, "m", 1, Infinity),
      { ...topRow("bad-time", 4, "m", 0.2, 1.4), ts: NaN },
      topRow("valid", 5, "m", 0.2, 1.4),
    ], 2),
    depth: 0,
  }]);
  assert.deepEqual(invalidTop.items.map(item => item.request.row_key), ["valid"]);
  assert.equal(invalidTop.missingPrices, true);
  assert.equal(invalidTop.partialCandidates, true);

  const partialTop = taskTopRequests([
    { session: { source: "codex", session_id: "old", unpriced_requests: 0 }, depth: 0 },
    { session: topSession("new", [topRow("new", 1, "m", 0.1, 0.7)]), depth: 1 },
  ]);
  assert.equal(partialTop.items.length, 1);
  assert.equal(partialTop.partialCandidates, true);
  assert.equal(partialTop.missingPrices, false);
  assert.equal(taskTopRequests([
    { session: { source: "codex", session_id: "old", unpriced_requests: 0 }, depth: 0 },
  ]).items.length, 0);
  assert.ok(requestBreakdown({
    cost_usd: 0.09,
    cost_cny: 0.63,
    cost_breakdown: parts(0.019999, 0.03, 0.000001, 0.04),
  }));
  assert.equal(requestBreakdown({ cost_usd: 0.09, cost_cny: 0.63 }), null);
  const badBreakdowns = [
    parts(-0.01, 0.04, 0.01, 0.05),
    parts(0.02, 0.03, 0.01, 0.03),
    parts(0.02, 0.03, 0.01, 0.02),
  ];
  badBreakdowns[1].output.cny = NaN;
  for (const broken of badBreakdowns) {
    assert.equal(requestBreakdown({ cost_usd: 0.09, cost_cny: 0.63, cost_breakdown: broken }), null);
  }

  // A top-row click selects the owning session, including after a reminder
  // linked the task to a different session.
  nested.task_key = notice.task_key;
  first.task_key = undefined;
  assert.equal(resolveTaskSession(codex, undefined, nested), nested);
  assert.equal(
    resolveTaskSession(codex, { key: codex.key, id: root.session_id }, nested),
    nested,
    "a new reminder takes priority over an old selection",
  );
  assert.equal(
    resolveTaskSession(codex, { key: codex.key, id: first.session_id }, undefined),
    first,
    "after dismissal, the clicked top row selects its owning session",
  );

  for (const session of [root, first, parallel, nested]) {
    session.unpriced_requests = 0;
    session.top_requests = [];
  }
  root.top_requests = [
    topRow("oldest-high", 50, "old-model", 0.09, 0.63, parts(0.019999, 0.03, 0.000001, 0.04)),
    topRow("root-low", 1005, "root-low", 0.01, 0.07, parts(0.01, 0, 0, 0)),
  ];
  nested.top_requests = [topRow("sub-high", 140, "sub-model", 0.07, 0.49, parts(0.01, 0.02, 0.01, 0.03))];
  first.top_requests = [topRow("first-high", 130, "first-model", 0.04, 0.28, parts(0.01, 0.01, 0.01, 0.01))];
  const oldRequest = root.top_requests[0];
  const recentRequest = nested.recent_requests[0];
  const recentCandidate = { ...recentRequest, cost_usd: 0.01 };
  const nearbyRequest = { ...recentRequest, ts: recentRequest.ts - 1 };
  assert.deepEqual(locateTaskRequest(root, oldRequest), { kind: "outsideRecent", row: oldRequest });
  assert.deepEqual(locateTaskRequest({
    ...nested, recent_requests: [nearbyRequest, recentRequest], top_requests: [recentCandidate],
  }, recentCandidate), { kind: "recent", row: recentRequest });
  assert.deepEqual(locateTaskRequest(root, recentRequest), { kind: "unavailable" });
  assert.deepEqual(locateTaskRequest(nested, nearbyRequest), { kind: "unavailable" });
  assert.deepEqual(locateTaskRequest({
    ...nested, recent_requests: [recentRequest, recentRequest], top_requests: [recentCandidate],
  }, recentRequest), { kind: "unavailable" });
  assert.deepEqual(locateTaskRequest({
    ...root, top_requests: [oldRequest, oldRequest],
  }, oldRequest), { kind: "unavailable" });
  const topItems = markup =>
    [...markup.matchAll(/class="db-task-cost__top-item"[^>]*>([\s\S]*?)<\/button>/g)]
      .map(match => match[1]);
  const topEntries = markup =>
    [...markup.matchAll(/<li><button[^>]*class="db-task-cost__top-item"[^>]*>[\s\S]*?<\/button>([\s\S]*?)<\/li>/g)]
      .map(match => match[1]);
  const topDetails = markup => markup.match(/<details class="db-task-cost__top-details">/g) ?? [];
  const renderTop = (currency, locale, reminder) => renderWithLocale(locale, createElement(TaskTimeline, {
    sessions: [root, first, parallel, nested],
    currency,
    generatedAt: 2000,
    windowHours: 6,
    reminder,
    onDismiss() {},
    onOpen() {},
  }));

  // Cost evidence spans all members, while phases and model changes stay
  // attached to the selected session. Older payloads must not imply zero.
  {
    const failure = { ...root.recent_requests[2], row_key: "old-failure", ts: 1 };
    const switchRow = { ...failure, row_key: "next", ts: 2, model_id: "after" };
    const stats = {
      failures: 1, unpriced_failures: 1, failed_usd: 0, failed_cny: 0,
      switches: 1, last_switch: [failure, switchRow], last_failure: failure,
      phases: [0.9, 0.5].map((cache_ratio, i) => ({
        samples: 3, start: i + 1, end: i + 2, mean_prompt: 100 * (i + 1), cache_ratio,
      })),
    };
    const members = codex.members.map(({ session, depth }) =>
      ({ session: { ...session, insights: stats }, depth }));
    const top = { items: [{ rankUsd: 1 }], missingPrices: false, partialCandidates: false };
    assert.equal(taskHighlights(codex.members, top, 2), null);
    assert.equal(taskHighlights(members, top, 2).share, 0.5);
    assert.equal(taskHighlights(members, { ...top, missingPrices: true }, 2).share, null);
    assert.equal(taskHighlights(members, { ...top, partialCandidates: true }, 2).share, null);
    assert.equal(taskHighlights(members, top, 2).failures, 4);
    assert.equal(locateTaskRequest(members[0].session, failure).kind, "outsideRecent");
    assert.equal(locateTaskRequest(members[0].session, switchRow).kind, "outsideRecent");
    assert.equal(locateTaskRequest(members[0].session, { ...switchRow, ts: 3 }).kind, "unavailable");
    const render = locale => renderWithLocale(locale, createElement(TaskTimeline, {
      sessions: members.map(m => m.session), currency: "usd", generatedAt: 2000, windowHours: 6,
      onDismiss() {}, onOpen() {},
    }));
    assert.match(render("zh"), /失败 4 次，已知费用 —/);
    assert.match(render("zh"), /-40.0 个百分点/);
    assert.match(render("en"), /Show latest failure/);
    assert.match(render("en"), /90.0% → 50.0%/);
    assert.match(render("en"), /after/);
    assert.match(render("en"), /Failed or retried · 3 of the last 5 requests/);
  }

  const topMarkup = renderTop("usd", "zh");
  assert.match(topMarkup, /db-task-cost__top-title/);
  assert.match(topMarkup, /高费用请求/);
  const usdTop = topItems(topMarkup);
  assert.equal(usdTop.length, 3);
  assert.ok(usdTop[0].includes("old-model"));
  assert.ok(usdTop[0].includes("主会话 · project · a"));
  assert.ok(usdTop[0].includes("$0.09"));
  assert.ok(usdTop[0].includes(stamp(50)));
  assert.ok(usdTop[1].includes("sub-model"));
  assert.ok(usdTop[1].includes("子代理 · project · d"));
  assert.ok(usdTop[1].includes("$0.07"));
  assert.ok(usdTop[2].includes("first-model"));
  assert.ok(usdTop[2].includes("子代理 · project · b"));
  assert.ok(usdTop[2].includes("$0.04"));
  assert.ok(!usdTop.some(item => item.includes("root-low")));
  assert.ok(root.recent_requests.every(row => row.row_key !== "oldest-high"));
  assert.ok(requestRows(topMarkup).every(row => !row.includes("old-model")));
  assert.equal(topDetails(topMarkup).length, 3);
  const usdEntries = topEntries(topMarkup);
  assert.equal(usdEntries.length, 3);
  for (const entry of usdEntries) {
    assert.match(entry, /^<details class="db-task-cost__top-details">/);
    assert.ok(!entry.includes("<button"));
    assert.ok(entry.includes("单条费用明细"));
    for (const label of ["非缓存输入", "缓存读取", "缓存写入", "输出"]) {
      assert.ok(entry.includes(label));
    }
    for (const key of ["non_cache_input", "cache_read", "cache_write", "output"]) {
      assert.ok(entry.includes(`data-cost-part="${key}"`));
    }
  }
  assert.ok(usdEntries[0].includes("&lt;$0.0001"));

  const topCnyMarkup = renderTop("cny", "en");
  const cnyTop = topItems(topCnyMarkup);
  assert.equal(cnyTop.length, 3);
  assert.ok(cnyTop[0].includes("Main · project · a"));
  assert.ok(cnyTop[0].includes("¥0.63"));
  assert.ok(cnyTop[1].includes("Subagent · project · d"));
  assert.ok(cnyTop[1].includes("¥0.49"));
  assert.ok(cnyTop[2].includes("¥0.28"));
  assert.ok(!cnyTop.some(item => item.includes("$0.09")));
  const cnyEntries = topEntries(topCnyMarkup);
  assert.equal(cnyEntries.length, 3);
  for (const entry of cnyEntries) {
    assert.ok(entry.includes("Request breakdown"));
    for (const label of ["Uncached input", "Cache read", "Cache write", "Output"]) {
      assert.ok(entry.includes(label));
    }
  }
  assert.ok(cnyEntries[0].includes("¥0.14"));
  assert.ok(cnyEntries[0].includes("¥0.21"));
  assert.ok(cnyEntries[0].includes("¥0.28"));
  assert.ok(cnyEntries[0].includes("&lt;¥0.0001"));

  // Invalid or missing splits hide only that row's expand control; every
  // ranked row and its session-selection button remain intact.
  const rootTop = root.top_requests;
  for (const bad of badBreakdowns) {
    root.top_requests = [{ ...rootTop[0], cost_breakdown: bad }, rootTop[1]];
    const invalidRowMarkup = renderTop("usd", "zh");
    assert.equal(topItems(invalidRowMarkup).length, 3);
    assert.equal(topDetails(invalidRowMarkup).length, 2);
    assert.ok(!topEntries(invalidRowMarkup)[0].includes("<details"));
    assert.ok(topEntries(invalidRowMarkup)[1].includes("<details"));
  }
  const { cost_breakdown: _oldBreakdown, ...oldRoot } = rootTop[0];
  root.top_requests = [oldRoot, rootTop[1]];
  const oldSplitMarkup = renderTop("usd", "zh");
  assert.equal(topItems(oldSplitMarkup).length, 3);
  assert.equal(topDetails(oldSplitMarkup).length, 2);
  assert.ok(!topEntries(oldSplitMarkup)[0].includes("<details"));
  root.top_requests = rootTop;

  root.unpriced_requests = 2;
  const knownOnlyMarkup = renderTop("usd", "zh");
  assert.ok(topItems(knownOnlyMarkup).length === 3);
  assert.ok(knownOnlyMarkup.includes("仅比较已知费用"));
  root.unpriced_requests = 0;

  const firstTop = first.top_requests;
  delete first.top_requests;
  const partialMarkup = renderTop("usd", "zh");
  assert.ok(topItems(partialMarkup).length === 3);
  assert.ok(partialMarkup.includes("仅比较有费用明细的会话"));
  first.top_requests = firstTop;

  const savedTop = [root.top_requests, first.top_requests, parallel.top_requests, nested.top_requests];
  for (const session of [root, first, parallel, nested]) delete session.top_requests;
  const legacyTopMarkup = renderTop("usd", "zh");
  assert.ok(!legacyTopMarkup.includes("db-task-cost__top"));
  for (const [index, session] of [root, first, parallel, nested].entries())
    session.top_requests = savedTop[index];

  nested.task_key = notice.task_key;
  const reminderTopMarkup = renderTop("usd", "zh", notice);
  assert.ok(topItems(reminderTopMarkup).length === 3);
  assert.ok(reminderTopMarkup.includes("sub-model"));
  nested.task_key = undefined;

  const retryStat = (requests, retries, cost_usd, cost_cny, unpriced_requests = 0) => ({
    requests, retries, cost_usd, cost_cny, unpriced_requests,
  });
  const mergedRetries = taskRetryStats([
    { session: { source: "codex", session_id: "main", retry_stats: retryStat(1, 2, 0.2, 1.4) }, depth: 0 },
    { session: { source: "codex", session_id: "sub", retry_stats: retryStat(1, 1, 0.05, 0.35) }, depth: 1 },
    { session: { source: "codex", session_id: "nested", retry_stats: retryStat(1, 3, 0.000001, 0.000007, 1) }, depth: 2 },
    { session: { source: "codex", session_id: "idle", retry_stats: retryStat(0, 0, 0, 0) }, depth: 1 },
  ]);
  assert.equal(mergedRetries.supported, true);
  assert.deepEqual(
    [mergedRetries.total.requests, mergedRetries.total.retries, mergedRetries.total.unpriced_requests],
    [3, 6, 1],
  );
  near(mergedRetries.total.cost_usd, 0.250001);
  near(mergedRetries.total.cost_cny, 1.750007);
  assert.deepEqual(
    [mergedRetries.main.requests, mergedRetries.main.retries, mergedRetries.agents.requests, mergedRetries.agents.retries],
    [1, 2, 2, 4],
  );
  near(mergedRetries.agents.cost_usd, 0.050001);
  assert.equal(taskRetryStats([
    { session: { source: "codex", session_id: "old" }, depth: 0 },
  ]).supported, false);
  assert.equal(taskRetryStats([
    {
      session: {
        source: "codex",
        session_id: "bad",
        retry_stats: retryStat(1, 1, -0.1, 0.7),
      },
      depth: 0,
    },
  ]).supported, false);

  const savedModels = [root, first, parallel, nested].map(session => session.task_models);
  const savedRetryStats = [root, first, parallel, nested].map(session => session.retry_stats);
  root.task_models = [{ ...model("main-model", 2, 0.2), retries: 2 }];
  first.task_models = [{ ...model("first-model", 2, 0.2), retries: 1 }];
  parallel.task_models = [{ ...model("parallel-model", 2, 0.2), retries: 0 }];
  nested.task_models = [{ ...model("sub-model", 2, 0.2), retries: 3 }];
  root.retry_stats = retryStat(1, 2, 0.2, 1.4);
  first.retry_stats = retryStat(1, 1, 0.05, 0.35);
  parallel.retry_stats = retryStat(0, 0, 0, 0);
  nested.retry_stats = retryStat(1, 3, 0.000001, 0.000007, 1);
  const retryBlock = markup => {
    const start = markup.indexOf('class="db-task-cost__retries"');
    if (start < 0) return "";
    const rest = markup.slice(start);
    const end = rest.indexOf('class="db-task-cost__top"');
    return end < 0 ? rest : rest.slice(0, end);
  };
  const retryRows = markup =>
    [...retryBlock(markup).matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
      .map(match => match[1])
      .filter(row => !row.includes("<th"));
  const retryCosts = taskCosts(codex);
  near(retryCosts.total.cost_usd, 0.8);
  assert.equal(retryCosts.total.retries, 6);

  const retryMarkup = renderTop("usd", "zh");
  assert.match(retryMarkup, /有重试的请求/);
  assert.match(retryMarkup, /每条请求的完整估算费用已计入任务总额/);
  assert.match(retryMarkup, /日志无法单独确定重试增加的费用/);
  assert.ok(!retryMarkup.includes("不按重试次数另行收费"));
  assert.match(retryMarkup, /有 1 条有重试的请求缺少模型单价，费用只包含已知部分/);
  assert.ok(!retryMarkup.includes("日志记录了 6 次重试"));
  assert.equal(topItems(retryMarkup).length, 3);
  const zhRetries = retryRows(retryMarkup);
  assert.equal(zhRetries.length, 3);
  const totalRetryRow = zhRetries.find(row => row.includes(">任务合计<"));
  assert.ok(totalRetryRow?.includes(">3<"));
  assert.ok(totalRetryRow?.includes(">6<"));
  assert.ok(totalRetryRow?.includes("$0.25*"));
  const mainRetryRow = zhRetries.find(row => row.includes(">主会话<"));
  assert.ok(mainRetryRow?.includes(">1<"));
  assert.ok(mainRetryRow?.includes(">2<"));
  assert.ok(mainRetryRow?.includes("$0.20"));
  const agentRetryRow = zhRetries.find(row => row.includes(">子代理<"));
  assert.ok(agentRetryRow?.includes(">2<"));
  assert.ok(agentRetryRow?.includes(">4<"));
  assert.ok(agentRetryRow?.includes("$0.05*"));

  const retryCnyMarkup = renderTop("cny", "en");
  assert.ok(retryCnyMarkup.includes("Requests with retries"));
  assert.ok(retryCnyMarkup.includes("Full request estimate"));
  assert.ok(retryCnyMarkup.includes("full estimated cost is already included in the task total"));
  assert.ok(retryCnyMarkup.includes("Logs cannot separately determine any extra cost caused by retries."));
  assert.ok(!retryCnyMarkup.includes("not an extra charge per retry"));
  const enRetryTotal = retryRows(retryCnyMarkup).find(row => row.includes(">Task total<"));
  assert.ok(enRetryTotal?.includes(">3<"));
  assert.ok(enRetryTotal?.includes(">6<"));
  assert.ok(enRetryTotal?.includes("¥1.75*"));
  assert.ok(!retryCnyMarkup.includes("$0.25*"));

  // Modern task stats can be present with zero retries; the whole block and
  // the legacy count-only note must then stay hidden.
  for (const session of [root, first, parallel, nested]) {
    session.retry_stats = retryStat(0, 0, 0, 0);
    session.task_models = session.task_models.map(model => ({ ...model, retries: 0 }));
  }
  const noRetryMarkup = renderTop("usd", "zh");
  assert.ok(!noRetryMarkup.includes('class="db-task-cost__retries"'));
  assert.ok(!noRetryMarkup.includes("日志记录了"));

  // Old IPC has only task_models.retries: keep the original prompt and list,
  // but do not synthesize request/cost stats.
  for (const session of [root, first, parallel, nested]) {
    delete session.retry_stats;
    session.task_models = session.task_models.map((model, index) => ({
      ...model,
      retries: session === root ? 2 : session === first ? 1 : session === nested ? 3 : 0,
      ...(index === 0 ? {} : {}),
    }));
  }
  const legacyRetryMarkup = renderTop("usd", "zh");
  assert.ok(!legacyRetryMarkup.includes('class="db-task-cost__retries"'));
  assert.ok(legacyRetryMarkup.includes("日志记录了 6 次重试，未单独估算重试费用。"));
  assert.equal(topItems(legacyRetryMarkup).length, 3);

  // Partial/complete missing prices, known zero and tiny retry costs still use
  // the shared amount formatter and never turn into a fake value.
  for (const session of [root, first, parallel, nested]) session.retry_stats = retryStat(0, 0, 0, 0);
  root.retry_stats = retryStat(1, 2, 0, 0, 1);
  const allMissingRetryMarkup = renderTop("usd", "zh");
  assert.ok(retryRows(allMissingRetryMarkup).find(row => row.includes(">任务合计<"))?.includes("—"));
  assert.ok(allMissingRetryMarkup.includes("有 1 条有重试的请求缺少模型单价"));

  root.retry_stats = retryStat(1, 2, 0, 0, 0);
  const zeroRetryCostMarkup = renderTop("usd", "zh");
  assert.ok(retryRows(zeroRetryCostMarkup).find(row => row.includes(">任务合计<"))?.includes("$0.00"));
  assert.ok(!retryRows(zeroRetryCostMarkup).find(row => row.includes(">任务合计<"))?.includes("—"));

  root.retry_stats = retryStat(2, 2, 0, 0, 1);
  const partialZeroMarkup = renderTop("usd", "zh");
  const partialZeroTotal = retryRows(partialZeroMarkup).find(row => row.includes(">任务合计<"));
  assert.ok(partialZeroTotal?.includes("$0.00*"));
  assert.ok(!partialZeroTotal?.includes("—"));
  const partialZeroCny = renderTop("cny", "zh");
  assert.ok(retryRows(partialZeroCny).find(row => row.includes(">任务合计<"))?.includes("¥0.00*"));

  root.retry_stats = retryStat(1, 1, 0.000001, 0.000007, 0);
  const tinyRetryCostMarkup = renderTop("usd", "zh");
  assert.ok(retryBlock(tinyRetryCostMarkup).includes("&lt;$0.0001"));
  assert.ok(!retryBlock(tinyRetryCostMarkup).includes("$0.0000"));

  root.retry_stats = retryStat(1, 2, 0.2, 1.4);
  first.retry_stats = retryStat(1, 1, 0.05, 0.35);
  nested.retry_stats = retryStat(1, 3, 0.000001, 0.000007, 1);
  const unlinkedMarkup = renderWithLocale("zh", createElement(TaskCosts, {
    costs: taskCosts(codex),
    currency: "usd",
    missing: true,
    taskMembers: codex.members,
  }));
  assert.ok(unlinkedMarkup.includes("有重试的请求"));
  assert.ok(retryRows(unlinkedMarkup).some(row => row.includes(">会话<")));
  assert.equal(topItems(unlinkedMarkup).length, 3);

  const singleMembers = [{ session: root, depth: 0 }];
  const singleCosts = taskCosts({ ...codex, members: singleMembers, requests: root.requests });
  assert.ok(singleCosts);
  const singleMarkup = renderWithLocale("zh", createElement(TaskCosts, {
    costs: singleCosts,
    currency: "usd",
    missing: false,
    taskMembers: singleMembers,
  }));
  const singleRetryRows = retryRows(singleMarkup);
  assert.equal(singleRetryRows.length, 1);
  assert.ok(singleRetryRows[0].includes(">会话<"));
  assert.ok(!singleRetryRows[0].includes("任务合计"));
  assert.ok(singleRetryRows[0].includes("$0.20"));

  for (const [index, session] of [root, first, parallel, nested].entries()) {
    session.task_models = savedModels[index];
    if (savedRetryStats[index] === undefined) delete session.retry_stats;
    else session.retry_stats = savedRetryStats[index];
  }

  const [settings, brands, pulse] = await Promise.all([
    server.ssrLoadModule("/src/dashboard/islandSettings/wset/schema.ts"),
    server.ssrLoadModule("/src/island/notifyBrand.tsx"),
    server.ssrLoadModule("/src/island/notifyPulse.ts"),
  ]);
  for (const source of ["codex", "claude"]) {
    const errors = settings.validateDraft(key =>
      ["notify.modules", "notify.body_preview"].includes(key) ? [source] : undefined
    );
    assert.ok(!errors.some(e => e.key === "notify.modules"));
    assert.ok(errors.some(e => e.key === "notify.body_preview"));
    assert.ok(brands.NOTIFY_BRAND_LABELS[source]);
    assert.match(brands.NOTIFY_BRAND_ICONS[source], /^data:image\/svg/);
    assert.notEqual(pulse.notifyPulseColor(source, {}, "fallback"), "fallback");
  }
  const { ReadComparison, readComparisonOf } = await server.ssrLoadModule(
    "/src/dashboard/sessions/ToolActivity.tsx"
  );
  const readSummary = {
    comparable_samples: 5,
    same_content: 3,
    changed_content: 2,
    partial: false,
  };
  const zhRead = renderWithLocale("zh", createElement(ReadComparison, { summary: readSummary }));
  assert.match(zhRead, /Read 返回内容对比/);
  assert.match(zhRead, /仅本机 Claude Code · 当前会话与时间范围/);
  assert.match(zhRead, /可比样本/);
  assert.match(zhRead, /<dd>5<\/dd>/);
  assert.match(zhRead, /相同返回内容/);
  assert.match(zhRead, /<dd>3<\/dd>/);
  assert.match(zhRead, /返回内容变化/);
  assert.match(zhRead, /<dd>2<\/dd>/);
  assert.match(zhRead, /相同返回内容不代表源内容未变，也不推断浪费金额/);
  assert.doesNotMatch(zhRead, /\/synthetic|tool_use_id|file_path|sha256|hash/i);

  const enRead = renderWithLocale("en", createElement(ReadComparison, { summary: readSummary }));
  assert.match(enRead, /Read returned-content comparison/);
  assert.match(enRead, /Local Claude Code only/);
  assert.match(enRead, /Comparable samples/);
  assert.match(enRead, /<dd>5<\/dd>/);
  assert.match(enRead, /Same returned content/);
  assert.match(enRead, /Returned content changed/);
  assert.match(enRead, /does not imply wasted cost/);

  const noEvidence = renderWithLocale("zh", createElement(ReadComparison, {
    summary: { comparable_samples: 0, same_content: 0, changed_content: 0, partial: true },
  }));
  assert.match(noEvidence, /暂无可比的成功 Read 返回文本/);
  assert.match(noEvidence, /部分 Read 记录无法比较/);
  assert.match(noEvidence, /日志截断、失败、未配对、ID 歧义、重叠或内容不完整/);
  assert.doesNotMatch(noEvidence, /可比样本/);
  assert.doesNotMatch(noEvidence, /<dl/);
  const noEvidenceEn = renderWithLocale("en", createElement(ReadComparison, {
    summary: { comparable_samples: 0, same_content: 0, changed_content: 0, partial: true },
  }));
  assert.match(noEvidenceEn, /No comparable successful Read text yet/);
  assert.match(noEvidenceEn, /Partial Read records could not be compared/);
  assert.doesNotMatch(noEvidenceEn, /Comparable samples/);
  assert.doesNotMatch(noEvidenceEn, /<dl/);

  // Unsupported sources never display comparison evidence even if a stray
  // field is present in an old/other payload.
  assert.equal(readComparisonOf("codex", { calls: [], partial: false, read_comparison: readSummary }), undefined);
  assert.equal(readComparisonOf("claude", { calls: [], partial: false, read_comparison: readSummary }), readSummary);
  assert.equal(readComparisonOf("claude", { calls: [], partial: false }), undefined);

  // Daily summaries use the same ledger as the timeline. Parent and worker
  // are one task, but each request contributes once to agent and project totals.
  {
    const { dailyDate, dailySummary, dailyMarkdown, dailyCost } =
      await server.ssrLoadModule("/src/dashboard/sessions/dailySummary.ts");
    const { DailyReport } = await server.ssrLoadModule("/src/dashboard/sessions/DailyReport.tsx");
    const now = new Date(2026, 11, 19, 0, 1).getTime();
    assert.equal(dailyDate(now), "2026-12-19");
    assert.equal(dailyDate(now - 61000), "2026-12-18");
    const base = {
      ...row("private-id", null, now - 2000, now - 100), title: "private-title",
      project: "/private-dir/demo", model_id: "private-model", unpriced_requests: 0,
      insights: { failures: 1, unpriced_failures: 0, failed_usd: 0.2, failed_cny: 1.4,
        phases: [{ cache_ratio: 0.7 }, { cache_ratio: 0.6 }] },
      retry_stats: { requests: 1, retries: 5 },
    };
    const feed = {
      generated_at: now, day_start: now - 60000, window_hours: 6, include_tasks: true,
      failed_sources: [], sessions: [
        base, { ...base, session_id: "child", parent_session_id: base.session_id },
        { ...base, source: "kimi", project: "/another-private-dir/demo" },
        { ...base, source: "gemini", project: null },
      ],
    };
    const largeFeed = { ...feed, sessions: Array.from({ length: 125 }, (_, i) => ({
      ...base, session_id: "id-" + i, title: "title-" + i, project: "/path-" + i,
    })) };
    const initial = renderWithLocale("en", createElement(DailyReport, {
      feed: largeFeed, currency: "usd", stale: false, renderContext: () => null,
    }));
    assert.equal(initial.match(/db-daily__row/g)?.length, 100);
    assert.equal(initial.match(/50\/125/g)?.length, 2);
    assert.doesNotMatch(initial, /db-daily__preview/);
    const large = dailySummary(largeFeed);
    assert.equal(large.total.requests, 250);
    assert.equal(large.tasks.length, 125);
    assert.equal(large.projectCount, 125);
    const d = dailySummary(feed);
    assert.equal(d.tasks.length, 1);
    assert.equal(d.projectCount, 2);
    assert.equal(d.agents.length, 3);
    assert.equal(d.total.usd, 4);
    assert.equal(d.total.tokens, 1600);
    assert.equal(d.total.requests, 8);
    assert.equal(d.tasks[0].usage.requests, 4);
    assert.equal(d.drops, 1);
    assert.equal(d.failed.requests, 2);
    assert.equal(d.retries, 2);
    assert.equal(d.share.pct, "50.0");
    assert.equal(dailyCost(d.total, "cny"), "¥28.00");
    assert.equal(dailySummary({ ...feed, failed_sources: ["codex"] }).share, null);
    const partial = dailySummary({ ...feed, sessions: [{ ...base, unpriced_requests: 2 }] });
    assert.equal(partial.share, null);
    assert.equal(dailyCost(partial.total, "usd"), "—");
    assert.equal(dailySummary({ ...feed, sessions: [] }).tasks.length, 0);
    const testT = (key, values) => key + " " + JSON.stringify(values ?? {});
    const largeMd = dailyMarkdown(large, "usd", testT);
    assert.ok(largeMd.includes('dashboard.daily.task {"n":125}'));
    assert.ok(largeMd.includes('dashboard.daily.project {"n":125}'));
    assert.doesNotMatch(largeMd, /title-|path-|id-/);
    const md = dailyMarkdown(d, "usd", testT);
    assert.ok(md.includes("2026-12-19") && md.includes("$4.00"));
    assert.doesNotMatch(md, /private|demo|child/);
    for (const locale of ["zh", "en"]) {
      const text = renderWithLocale(locale, createElement(DailyReport, {
        feed, currency: "usd", stale: false, renderContext: () => null,
      }));
      assert.match(text, /private-title/);
      assert.match(text, /50.0%/);
      assert.match(text, locale === "zh" ? /预览脱敏日报/ : /Preview sanitized report/);
      assert.doesNotMatch(text, /dashboard[.]daily[.]|NaN|undefined/);
    }
  }
  console.log("Task grouping, costs, top/recent requests, retries, tool intervals, Read comparison, quota changes and reminder navigation passed.");
} finally {
  await server.close();
}
