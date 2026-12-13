// Synthetic ledger rows exercise the actual dashboard model without opening any logs.
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const server = await createServer({
  configFile: false,
  esbuild: { jsx: "automatic" },
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
try {
  const { groupTasks, trackPosition, targetName, toolTracks, locateReminder, reminderWindow, isTaskReminder, taskCosts, estimatedCost } = await server.ssrLoadModule(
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

  const model = (model_id, requests, cost_usd, unpriced_requests = 0) => ({
    model_id, requests, total_tokens: requests * 200, cost_usd, cost_cny: cost_usd * 7,
    retries: 0, unpriced_requests,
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
  console.log("Task grouping, costs, tool intervals, quota changes and reminder navigation passed.");
} finally {
  await server.close();
}
