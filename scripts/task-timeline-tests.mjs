// Synthetic ledger rows exercise the actual dashboard model without opening any logs.
import assert from "node:assert/strict";
import { createServer } from "vite";

const server = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
try {
  const { groupTasks, trackPosition, targetName, toolTracks } = await server.ssrLoadModule(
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
  console.log("Task grouping, tool intervals and island reminder settings passed.");
} finally {
  await server.close();
}
