// Exercise the real desktop registries and dashboard projection with offline samples.
import assert from "node:assert/strict";
import { createServer } from "vite";

const server = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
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
  const { cursorTotalOnly, claudeModelWindows } = await server.ssrLoadModule("/src/agentQuota.ts");
  assert.equal(cursorTotalOnly({ total_pct: 0 }), 0);
  assert.equal(cursorTotalOnly({ total_pct: 12.5 }), 12.5);
  assert.equal(cursorTotalOnly({ auto_pct: 0, total_pct: 80 }), null);
  assert.equal(cursorTotalOnly({ api_pct: 10, total_pct: 80 }), null);
  assert.equal(cursorTotalOnly({ enabled: false, total_pct: 100 }), null);
  assert.equal(cursorTotalOnly({ total_pct: NaN }), null);
  const scoped = claudeModelWindows({ opus_weekly_pct: 0, sonnet_weekly_pct: 25 });
  assert.deepEqual(scoped.map((w) => w.pct), [0, 25]);
  for (const lang of [zh, en]) {
    assert(lang["cursor.planTotal"]);
    for (const row of scoped) assert(lang[row.title]);
  }
  assert(agents.PRESENCE_PROVIDERS.includes("gemini"));
  assert(agents.CREDENTIAL_AGENTS.includes("gemini"));
  assert(!agents.canAddCredential("gemini"));
  assert(agents.isLocalCollectAgent("gemini"));
  assert(overview.USAGE_AGENT_IDS.includes("gemini"));
  assert(logs.LOG_SOURCES.includes("gemini"));
  assert.equal(logs.sourceLabel("gemini"), "Gemini CLI");
  assert.equal(compare.LOCAL_COMPARE_SOURCE.gemini, "gemini");
  assert.equal(compare.remoteSourceOf("gemini"), undefined);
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
    source, ts, label, windows: key ? [{ key, used_pct: pct, reset_at: null }] : [],
  });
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
  console.log("Subscription registration, translations and dashboard samples passed.");
} finally {
  await server.close();
}
