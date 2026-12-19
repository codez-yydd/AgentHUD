// Offline regression tests for the main-window cache hit rate comparison.
// Uses synthetic aggregates only (no real user DBs, no network/IPC server).
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { desktopSsrServerConfig } from "./desktop-ssr-loader.mjs";

const server = await createServer(desktopSsrServerConfig);
try {
  const pure = await server.ssrLoadModule("/src/dashboard/reportCacheComparison.ts");
  const { ReportCacheComparison } = await server.ssrLoadModule(
    "/src/dashboard/ReportCacheComparisonCard.tsx"
  );
  const { I18nProvider } = await server.ssrLoadModule("/src/i18n/index.tsx");
  const { assembleReport, collectLocalReport } = await server.ssrLoadModule("/src/ReportPanel.tsx");
  {
    const empty = Promise.resolve(null);
    const jobs = {
      zai: empty, codex: Promise.resolve({ source: "fast" }), claude: empty, cursor: empty,
      kimi: empty, dsh: empty, opencodego: empty, minimax: empty, copilot: empty, gemini: empty,
      fxRate: Promise.resolve(7),
    };
    const frames = [];
    const preview = (local, pending) => frames.push({ local, pending });
    await collectLocalReport(jobs, preview);
    let finish, price;
    const slow = collectLocalReport({
      ...jobs,
      claude: new Promise(resolve => { finish = resolve; }),
      fxRate: new Promise(resolve => { price = resolve; }),
    }, preview);
    const wait = () => new Promise(resolve => setTimeout(resolve, 180));
    await wait();
    assert.equal(frames.length, 0, "No fast-path preview or guessed exchange rate");
    price(7);
    await wait();
    assert.equal(frames.length, 1);
    assert.deepEqual(frames[0].pending, ["claude"]);
    assert.equal(frames[0].local.codex.source, "fast");
    assert.equal(frames[0].local.fxRate, 7);
    finish({ source: "late" });
    const complete = await slow;
    assert.equal(complete.claude.source, "late");
    assert.equal(frames[0].local.claude, null, "Later imports must not mutate a preview");
    assert.equal(frames.length, 1);
  }
  const { mergeRemoteUsageBuckets, mergeStats, remoteTrendMatchesOverall } = await server.ssrLoadModule("/src/merge.ts");

  const { splitUsage, checkDeviceUsage, auditDeviceUsage, deviceAuditBatch, sourceBreakdown, evidenceDelta,
    summarizeAudits, auditMarkdown } =
    await server.ssrLoadModule("/src/usageEvidence.ts");
  {
    const { appendAudit, compareAudits, readAuditHistory, saveAuditHistory, analyzeAudits, auditStats } =
      await server.ssrLoadModule("/src/dashboard/auditHistory.ts");
    const { historyMarkdown } = await server.ssrLoadModule("/src/dashboard/auditAnalysis.ts");
    const expected = { tokens: 100, requests: 10 };
    const record = (tokens, requests, checkedAt) => ({
      checkedAt, result: { actual: { tokens, requests }, devices: [{ name: "PRIVATE_DEVICE" }] },
    });
    let history = appendAudit([], "codex", 10, 20, expected, record(107, 9, 30));
    const cached = record(107, 9, 31);
    cached.result.cachedAt = 30;
    assert.equal(appendAudit(history, "codex", 10, 20, expected, cached), history);
    history = appendAudit(history, "codex", 10, 21, expected, record(100, 10, 32));
    history = appendAudit(history, "", 10, 20, expected, record(100, 10, 33));
    history = appendAudit(history, "codex", 10, 20, expected, record(98, 12, 34));
    const [change, aggregate, differentRange] = compareAudits(history);
    assert.equal(change.tokens, "narrower");
    assert.equal(change.requests, "wider");
    assert.equal(change.previous.at, 30);
    assert.equal(aggregate.previous, undefined);
    assert.equal(differentRange.previous, undefined);
    history = appendAudit(history, "codex", 10, 20, expected, record(100, 10, 35));
    assert.equal(compareAudits(history)[0].recovered, true);
    history = appendAudit(history, "codex", 10, 20, expected, { result: "error", checkedAt: 36, reason: "PRIVATE_ERROR" });
    assert.equal(compareAudits(history)[0].tokens, null);
    history = appendAudit(history, "codex", 10, 20, expected, record(100, 10, 37));
    assert.equal(compareAudits(history)[0].recovered, true);
    {
      const entries = compareAudits(history);
      const { ranking, trends } = analyzeAudits(entries);
      assert.equal(ranking.length, 1);
      assert.deepEqual(ranking[0], { source: "codex", total: 6, errors: 1, mismatches: 2,
        recovered: 2, issues: 3, rate: 50 });
      assert.equal(trends.length, 1);
      assert.deepEqual(trends[0].points.map(e => e.after?.tokens), [7, -2, 0, undefined, 0]);
      assert.equal(auditStats([]).rate, 0);
      const mixed = compareAudits(appendAudit(history, "claude", 10, 20, expected, record(99, 10, 38)));
      assert.deepEqual(analyzeAudits(mixed).ranking.map(item => item.source), ["codex", "claude"]);
      for (const locale of ["zh", "en"]) {
        const report = historyMarkdown(entries, locale);
        assert.match(report, /Codex.*50%/);
        assert.doesNotMatch(report, /PRIVATE_|undefined|device_id/);
        const filtered = historyMarkdown(mixed.filter(e => e.recovered), locale);
        assert.doesNotMatch(filtered, /Claude/);
        assert.equal(filtered.match(/1970-01-01T00:00:00\.03[57]Z/g)?.length, 2);
      }
    }
    const original = globalThis.window;
    const store = new Map();
    try {
      globalThis.window = { sessionStorage: {
        getItem: k => store.get(k), setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k),
      } };
      saveAuditHistory("PRIVATE_ACCOUNT", history);
      assert.deepEqual(readAuditHistory("PRIVATE_ACCOUNT"), history);
      assert.deepEqual(readAuditHistory("other"), []);
      assert.doesNotMatch(JSON.stringify([...store]), /PRIVATE_/);
      store.set([...store.keys()][0], "invalid");
      assert.deepEqual(readAuditHistory("PRIVATE_ACCOUNT"), []);
      saveAuditHistory("PRIVATE_ACCOUNT", []);
      assert.equal(store.size, 0);
      for (let i = 0; i < 105; i++) history = appendAudit(history, "codex", 10, 20, expected, record(100, 10, i));
      assert.equal(history.length, 100);
      assert.equal(history.at(-1).at, 5);
    } finally {
      if (original === undefined) delete globalThis.window;
      else globalThis.window = original;
    }
  }
  {
    const count = (tokens, requests) => ({ tokens, requests });
    const partial = { combined: count(108, 5), pending: count(8, 1), incomplete: true };
    assert.deepEqual(splitUsage(count(130, 7), [partial]), {
      cloud: count(100, 4), pending: count(8, 1), local: count(22, 2), incomplete: true,
    });
    assert.equal(splitUsage(count(100, 5), [partial]), null);
    assert.equal(splitUsage(count(130, 7), [{ ...partial, pending: null }]), null);
    assert.equal(splitUsage(count(130, 7), [{ ...partial, pending: count(1, 6) }]), null);
    assert.deepEqual(splitUsage(count(12, 1), []).local, count(12, 1));
    const query = { from: 10, to: 20, source: "codex", expected: count(100, 4) };
    let config = { enabled: true, device_id: "self", device_token: "one", server_url: "test" };
    const api = {
      getSyncConfig: async () => config,
      listRemoteDevices: async () => ["self","other","inactive"].map(device_id =>
        ({ device_id, device_name: device_id, record_count: 30 })),
      remoteUsage: async (from_ms, to_ms, bucket, { devices, source }) => {
        assert.equal(source, "codex");
        assert.equal(bucket, "day");
        const n = { self: 3, other: 1, inactive: 0 }[devices];
        return { from_ms, to_ms, overall: { requests: n, total_tokens: n * 25 } };
      },
    };
    const rows = await checkDeviceUsage(query, () => true, api);
    let lists = 0;
    const audit = deviceAuditBatch({ ...api, listRemoteDevices: async () => {
      lists++;
      return api.listRemoteDevices();
    } });
    await audit(query, () => true);
    await audit(query, () => true);
    assert.equal(lists, 1);
    {
      const parts = new Map(), cache = new Map(), progress = [], calls = [];
      let mode = "timeout", revision = 1;
      const mock = {
        ...api,
        getSyncConfig: async () => ({ ...config, last_sync_at: revision }),
        remoteUsage: async (...args) => {
          const id = args[3].devices;
          calls.push(id);
          if (id === "other") {
            if (mode === "timeout") return new Promise(() => {});
            if (mode === "limited") throw "查询远端数据失败: HTTP 429; retry-after=90";
            if (mode === "auth") throw "查询远端数据失败: HTTP 401: private";
          }
          return api.remoteUsage(...args);
        },
      };
      const run = (resume = false) => deviceAuditBatch(mock, cache, true, {
        parts, resume, timeoutMs: 40, progress: (done, total) => progress.push([done, total]),
      })(query, () => true);
      await assert.rejects(run(), e => e.canContinue && e.reason === "common.usageTimeout");
      assert.deepEqual(progress.at(-1), [2, 3]);
      assert.equal(cache.size, 0);
      calls.length = 0;
      mode = "ok";
      assert.deepEqual((await run(true)).actual, query.expected);
      assert.deepEqual(calls, ["other"]);
      assert.deepEqual(progress.at(-1), [3, 3]);
      assert.equal(parts.size, 0);
      mode = "limited";
      const start = Date.now();
      await assert.rejects(run(), e => !e.canContinue && e.retryAt >= start + 90000);
      mode = "ok";
      revision++;
      calls.length = 0;
      await run(true);
      assert.equal(calls.length, 3);
      mode = "auth";
      await assert.rejects(run(), e => !e.canContinue && e.reason === "common.usageAuth" && !e.message.includes("private"));
      mode = "ok";
      for (const entry of parts.values()) entry.started -= 30001;
      calls.length = 0;
      await run(true);
      assert.equal(calls.length, 3);
    }
    {
      const year = 365 * 86400000;
      const wide = { ...query, from: 0, to: 3 * year + 1, expected: count(400, 16) };
      const cache = new Map();
      let active = 0, peak = 0, revision = 0, sync = 1;
      const calls = [];
      const mock = {
        getSyncConfig: async () => ({ ...config, last_sync_at: sync }),
        listRemoteDevices: async () => (await api.listRemoteDevices()).map(d => ({ ...d, record_count: revision })),
        remoteUsage: async (from, to, bucket, opts) => {
          calls.push([opts.devices, from, to]);
          peak = Math.max(peak, ++active);
          await new Promise(resolve => setImmediate(resolve));
          active--;
          return api.remoteUsage(from, to, bucket, opts);
        },
      };
      const current = () => true;
      const run = (fresh = false) => deviceAuditBatch(mock, cache, fresh);
      const batch = run();
      const [first, duplicate] = await Promise.all([batch(wide, current), batch(wide, current)]);
      assert.deepEqual(first.actual, wide.expected);
      assert.deepEqual(first, duplicate);
      assert.equal(peak, 3);
      assert.equal(calls.length, 12);
      assert.deepEqual(calls.slice(0, 4).map(row => row.slice(1)),
        [[0, year], [year, 2 * year], [2 * year, 3 * year], [3 * year, wide.to]]);
      const hit = await run()(wide, current);
      assert.ok(hit.cachedAt);
      assert.equal(calls.length, 12);
      assert.equal((await run(true)(wide, current)).cachedAt, undefined);
      assert.equal(calls.length, 24);
      revision++;
      assert.equal((await run()(wide, current)).cachedAt, undefined);
      sync++;
      assert.equal((await run()(wide, current)).cachedAt, undefined);
      assert.equal(calls.length, 48);
      for (const entry of cache.values()) entry.checkedAt -= 30001;
      assert.equal((await run()(wide, current)).cachedAt, undefined);
      const mismatch = { ...wide, expected: count(401, 16) };
      assert.equal((await run()(mismatch, current)).devices, null);
      assert.equal((await run()(mismatch, current)).cachedAt, undefined);
      assert.equal(calls.length, 84);
      let live = true;
      const cancelled = run(true)(wide, () => live);
      queueMicrotask(() => { live = false; });
      await assert.rejects(cancelled);
      assert.equal(calls.length, 84);
      const changed = deviceAuditBatch({ ...mock, remoteUsage: async (...args) => {
        sync++;
        return mock.remoteUsage(...args);
      } }, cache, true);
      await assert.rejects(changed(wide, current));
      assert.equal(cache.size, 0);
    }
    const sources = sourceBreakdown([
      { ...partial, source: "codex", label: "Codex" },
      { ...partial, source: "claude", label: "Claude", pending: null },
    ]);
    assert.deepEqual(sources[0].split.cloud, query.expected);
    assert.equal(sources[0].split.incomplete, true);
    assert.equal(sources[1].split, null);
    const mismatch = await auditDeviceUsage({ ...query, expected: count(101, 3) }, () => true, api);
    assert.deepEqual(mismatch, { actual: count(100, 4), delta: count(-1, 1), devices: null });
    const record = result => ({ result, checkedAt: 50 });
    const matching = record({ actual: count(100, 4), delta: count(0, 0),
      devices: [{ name: "PRIVATE_DEVICE", usage: count(100, 4), local: true }] });
    const audits = new Map([["", record(mismatch)], ["a", matching], ["b", record(mismatch)],
      ["c", record("error")], ["d", matching]]);
    const evidence = ["a", "b", "c", "d", "e", "f"].map(source => ({
      ...partial, source, label: "Agent " + source, incomplete: source === "d",
      pending: source === "f" ? null : partial.pending,
    }));
    const summary = summarizeAudits(evidence, audits);
    assert.deepEqual([summary.matched, summary.mismatched, summary.errors, summary.unchecked, summary.unknown],
      [2, 1, 1, 1, 1]);
    assert.deepEqual(summary.issues.map(item => item.source), ["b", "c", "d", "f"]);
    assert.deepEqual(summary.issues.filter(item => item.retry).map(item => item.source), ["b", "c"]);
    for (const locale of ["zh", "en"]) {
      const md = auditMarkdown(locale, 10, 20, summary, ["Agent g"], audits.get(""), query.expected);
      assert.match(md, /Agent b.*-1 Token.*\+1/);
      assert.match(md, /Agent g/);
      assert.match(md, /1970-01-01T00:00:00.050Z/);
      assert.doesNotMatch(md, /PRIVATE_DEVICE|self-device|device_token|undefined/);
    }
    assert.equal(evidenceDelta(mismatch.delta, "en"), "-1 Token · +1 requests");
    assert.equal((await auditDeviceUsage({ ...query, expected: count(100, 3) }, () => true, api)).devices, null);
    await assert.rejects(auditDeviceUsage({ ...query, identity: "old" }, () => true, api));
    let active = true;
    let checked = 0;
    await assert.rejects(auditDeviceUsage(query, () => active, { ...api,
      remoteUsage: async (...args) => {
        checked++;
        active = false;
        return api.remoteUsage(...args);
      },
    }));
    assert.equal(checked, 1);
    await assert.rejects(auditDeviceUsage(query, () => true, { ...api,
      remoteUsage: async (...args) => {
        const result = await api.remoteUsage(...args);
        result.overall.incomplete = true;
        return result;
      },
    }));
    assert.deepEqual(rows.map(r => [r.name,r.usage.tokens]), [["self",75],["other",25]]);
    await assert.rejects(checkDeviceUsage(query, () => false, api));
    await assert.rejects(checkDeviceUsage({ ...query, expected: count(100, 5) }, () => true, api));
    await assert.rejects(checkDeviceUsage({ ...query, expected: count(99, 4) }, () => true, api));
    await assert.rejects(checkDeviceUsage(query, () => true, { ...api,
      listRemoteDevices: async () => [{ device_id: "bad,id" }],
    }));
    await assert.rejects(checkDeviceUsage(query, () => true, { ...api,
      listRemoteDevices: async () => {
        config = { ...config, device_token: "new" };
        return api.listRemoteDevices();
      },
    }));
  }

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

  withTz("Asia/Shanghai", () => {
    const start = new Date(2026, 3, 1).getTime();
    const midnight = new Date(2026, 3, 2).getTime();
    const end = midnight + 3_600_000;
    const model = amount => ({
      source: "codex", provider_id: "local", model_id: "example",
      requests: 1, input_tokens: amount, output_tokens: 0, total_tokens: amount,
      cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0,
    });
    const point = (time, amount) => ({
      label: String(time), requests: 1, total_tokens: amount, by_model: [model(amount)],
    });
    const response = (from_ms, to_ms, ...points) => ({
      from_ms, to_ms, trend: points,
      overall: { requests: points.length, total_tokens: points.reduce((sum, p) => sum + p.total_tokens, 0) },
      by_model: points.flatMap(p => p.by_model),
    });
    const chunks = [
      response(start, midnight, point(start, 18), point(midnight - 3_600_000, 22)),
      response(midnight, end, point(midnight, 44)),
    ];
    assert.ok(chunks.every(remoteTrendMatchesOverall));
    const daily = mergeRemoteUsageBuckets(start, end, chunks, "day");
    assert.deepEqual(daily.trend.map(row => [row.label, row.total_tokens]), [[String(start), 40], [String(midnight), 44]]);
    assert.equal(daily.by_model[0].total_tokens, 84);
    assert.equal(daily.overall.total_tokens, 84);
    const extra = { ...chunks[0], trend: [point(start - 3_600_000, 50), ...chunks[0].trend] };
    assert.equal(remoteTrendMatchesOverall(extra), false, "reject legacy buckets with usage outside the interval");

    // Cloud owns the archived records; pending usage overlaps a cloud hour and
    // the raw local snapshot still contains previously uploaded requests.
    const combined = [...chunks, response(start, midnight, point(start, 6))];
    const hour = mergeRemoteUsageBuckets(start, end, combined, "hour");
    assert.equal(hour.trend[0].total_tokens, 24);
    const localSource = total_tokens => ({
      stats: { overall: { requests: 1, total_tokens }, by_model: [] },
      trend: [{ label: "04-01", requests: 1, total_tokens, cost_usd: 0, cost_cny: 0 }],
    });
    const local = {
      codex: { source: localSource(24) },
      claude: { source: localSource(8) },
      gemini: { source: localSource(4) },
      fxRate: 7,
    };
    const report = assembleReport({
      fromMs: start, toMs: end, bucket: "day", local, pricing: { usd: {} }, t: key => key,
      remoteIncludesLocal: true,
      remote: { codex: mergeRemoteUsageBuckets(start, end, combined, "day") },
    });
    assert.deepEqual(report.data.agents.map(a => [a.id, a.total_tokens]), [
      ["codex", 90], ["claude", 8], ["gemini", 4],
    ]);
    assert.equal(report.data.trend.reduce((sum, p) => sum + p.total_tokens, 0), 102);
    assert.equal(report.cache.sources.codex.stats.overall.total_tokens, 24);

    const cloud = mergeRemoteUsageBuckets(start, end, combined, "day");
    const trayLocal = {
      ...local.codex.source.stats,
      overall: { ...model(24), avg_tps: 50 },
      by_model: [
        { ...model(24), avg_tps: 50, output_tokens: 5, speedQuality: "request_average" },
        { ...model(1), model_id: "missing-from-synchronized-ledger" },
      ],
    };
    const tray = mergeStats(trayLocal, cloud, { remoteIncludesLocal: true });
    assert.equal(tray.overall.total_tokens, 90);
    assert.equal(tray.overall.avg_tps, 50);
    assert.deepEqual(tray.by_model.map(m => [m.model_id, m.total_tokens, m.localSpeedWeightTokens]), [
      ["example", 90, 5],
    ]);
  });

  // ===== Local natural-day previous periods: cross-year, DST, includes today =====
  {
    const crossYear = pure.reportComparisonPeriod(
      new Date(2024, 11, 31).getTime(),
      new Date(2025, 0, 3).getTime(),
      new Date(2025, 0, 2, 12).getTime()
    );
    assert.ok(crossYear);
    assert.equal(crossYear.days, 3);
    assert.equal(crossYear.currentFromMs, new Date(2024, 11, 31).getTime());
    assert.equal(crossYear.currentToMs, new Date(2025, 0, 3).getTime());
    assert.equal(crossYear.previousFromMs, new Date(2024, 11, 28).getTime());
    assert.equal(crossYear.previousToMs, new Date(2024, 11, 31).getTime());
    assert.equal(crossYear.includesToday, true);
    assert.equal(
      pure.comparisonDateRange(crossYear.previousFromMs, crossYear.previousToMs),
      "2024-12-28 ~ 2024-12-30"
    );
    assert.equal(
      pure.comparisonDateRange(crossYear.currentFromMs, crossYear.currentToMs),
      "2024-12-31 ~ 2025-01-02"
    );
    assert.equal(
      pure.reportComparisonPeriod(
        new Date(2025, 0, 3).getTime(),
        new Date(2025, 0, 3).getTime()
      ),
      null
    );
  }
  withTz("America/New_York", () => {
    // Spring forward Mar 10 2024: 3 local days are 71 hours, not 72h.
    const springFrom = new Date(2024, 2, 9).getTime();
    const springTo = new Date(2024, 2, 12).getTime();
    const spring = pure.reportComparisonPeriod(
      springFrom,
      springTo,
      new Date(2024, 2, 10, 12).getTime()
    );
    assert.ok(spring);
    assert.equal(spring.days, 3);
    assert.equal(spring.currentToMs - spring.currentFromMs, 71 * 3_600_000);
    assert.equal(spring.previousFromMs, new Date(2024, 2, 6).getTime());
    assert.equal(spring.previousToMs, springFrom);
    assert.equal(spring.previousToMs - spring.previousFromMs, 72 * 3_600_000);
    assert.equal(spring.includesToday, true);
    assert.equal(
      pure.reportComparisonPeriod(
        springFrom,
        springTo,
        new Date(2024, 2, 12, 0, 1).getTime()
      ).includesToday,
      false
    );
    // Fall back Nov 3 2024: 2 local days are 49 hours.
    const fallFrom = new Date(2024, 10, 3).getTime();
    const fallTo = new Date(2024, 10, 5).getTime();
    const fall = pure.reportComparisonPeriod(
      fallFrom,
      fallTo,
      new Date(2024, 10, 4, 12).getTime()
    );
    assert.ok(fall);
    assert.equal(fall.days, 2);
    assert.equal(fall.currentToMs - fall.currentFromMs, 49 * 3_600_000);
    assert.equal(fall.previousFromMs, new Date(2024, 10, 1).getTime());
    assert.equal(fall.previousToMs, fallFrom);
    assert.equal(fall.includesToday, true);
  });

  // ===== Synthetic backend-shaped aggregates =====
  const fromMs = new Date(2026, 2, 1).getTime();
  const toMs = new Date(2026, 2, 8).getTime();
  const period = pure.reportComparisonPeriod(fromMs, toMs, new Date(2026, 2, 5, 12).getTime());
  assert.ok(period);
  assert.equal(period.includesToday, true);
  const hit = (rate, opts = {}) => ({
    requests: opts.requests ?? 20,
    known_samples: opts.known_samples ?? opts.known ?? opts.requests ?? 20,
    cache_read_tokens:
      opts.read !== undefined
        ? opts.read
        : rate === null
          ? null
          : Math.round((rate ?? 0) * 100),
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
  const data = {
    from_ms: fromMs,
    to_ms: toMs,
    prev_from_ms: period.previousFromMs,
    prev_to_ms: period.previousToMs,
    failed_sources: [],
    sources: [
      source(
        "zcode",
        "included_input",
        "comparable",
        hit(0.4, { read: 40, denom: 100 }),
        hit(0.55, { read: 55, denom: 100, requests: 25, known_samples: 25 }),
        -15
      ),
      source(
        "codex",
        "included_input",
        "comparable",
        hit(0, { read: 0, denom: 100 }),
        hit(0.1, { read: 10, denom: 100 }),
        -10
      ),
      source(
        "claude",
        "separate_input_cache_read_cache_write",
        "zero_denominator",
        {
          ...hit(null, { read: 0, denom: 0, status: "zero_denominator" }),
          cache_read_tokens: 0,
          denominator_tokens: 0,
          requests: 2,
          known_samples: 2,
        },
        hit(0.2, { read: 20, denom: 100 }),
        null
      ),
      source(
        "kimi",
        "separate_input_cache_read_cache_write",
        "missing_fields",
        {
          ...hit(null, { status: "missing_fields" }),
          cache_read_tokens: null,
          denominator_tokens: null,
          cache_hit_rate: null,
          requests: 3,
          known_samples: 2,
          missing_fields: ["cache_creation_input_tokens"],
        },
        hit(0.2, { read: 20, denom: 100 }),
        null
      ),
      source(
        "dsh",
        "included_input",
        "insufficient_history",
        hit(0.5, { read: 50, denom: 100 }),
        {
          ...hit(null, { status: "insufficient_history" }),
          cache_read_tokens: null,
          denominator_tokens: null,
          cache_hit_rate: null,
          requests: 4,
          known_samples: 4,
        },
        null,
        {
          earliest_ms: new Date(2026, 2, 2).getTime(),
          history_insufficient: true,
        }
      ),
      source(
        "opencode",
        "included_input",
        "no_previous",
        hit(0.25, { read: 25, denom: 100 }),
        { ...hit(null, { status: "no_data" }), requests: 0, known_samples: 0 },
        null
      ),
      source(
        "minimaxcode",
        "included_input",
        "invalid_tokens",
        {
          ...hit(null, { status: "invalid_tokens", invalid: 2 }),
          cache_read_tokens: null,
          denominator_tokens: null,
          cache_hit_rate: null,
          invalid_rows: 2,
        },
        hit(0.2, { read: 20, denom: 100 }),
        null
      ),
    ],
  };
  const allVisible = {
    zai: true,
    codex: true,
    claude: true,
    cursor: true,
    kimi: true,
    dsh: true,
    opencodego: true,
    minimax: true,
  };

  // ===== Allow-list, visibility, scope filter, tone and missing/no_data selection =====
  assert.deepEqual(
    pure.allowedCacheComparisonSources(
      { ...allVisible, codex: false, dsh: false, minimax: false },
      "all"
    ),
    ["zcode", "claude", "kimi", "opencode"]
  );
  assert.deepEqual(
    pure.allowedCacheComparisonSources({ ...allVisible, codex: false }, "codex"),
    []
  );
  assert.deepEqual(pure.allowedCacheComparisonSources(allVisible, "opencodego"), ["opencode"]);
  assert.deepEqual(
    pure.allowedCacheComparisonSources({ ...allVisible, cursor: true }, "cursor"),
    []
  );

  const filtered = pure.selectCacheComparisonRows(data, {
    agentVisibility: {
      ...allVisible,
      dsh: false,
      minimax: false,
      cursor: true,
    },
    agentScope: "all",
    cursorInReport: true,
  });
  assert.deepEqual(
    filtered.rows.map((row) => row.source),
    ["zcode", "codex", "claude", "kimi", "opencode"]
  );
  assert.equal(filtered.cursorUnavailable, true);
  assert.equal(
    pure.selectCacheComparisonRows(data, {
      agentVisibility: allVisible,
      agentScope: "codex",
      cursorInReport: true,
    }).cursorUnavailable,
    false
  );
  assert.deepEqual(
    pure.selectCacheComparisonRows(data, {
      agentVisibility: allVisible,
      agentScope: "codex",
      cursorInReport: false,
    }).rows.map((row) => row.source),
    ["codex"]
  );
  // Cursor unavailable is independent of backend data (single-select Cursor
  // sends no local source whitelist and receives no data).
  {
    const cursorOnly = pure.selectCacheComparisonRows(null, {
      agentVisibility: allVisible,
      agentScope: "cursor",
      cursorInReport: true,
    });
    assert.equal(cursorOnly.cursorUnavailable, true);
    assert.deepEqual(cursorOnly.rows, []);
    assert.equal(
      pure.selectCacheComparisonRows(null, {
        agentVisibility: { ...allVisible, cursor: false },
        agentScope: "cursor",
        cursorInReport: true,
      }).cursorUnavailable,
      false
    );
    assert.equal(
      pure.selectCacheComparisonRows(null, {
        agentVisibility: allVisible,
        agentScope: "all",
        cursorInReport: false,
      }).cursorUnavailable,
      false
    );
    assert.equal(
      pure.selectCacheComparisonRows(data, {
        agentVisibility: allVisible,
        agentScope: "cursor",
        cursorInReport: true,
      }).cursorUnavailable,
      true
    );
  }
  assert.equal(
    pure.selectCacheComparisonRows(data, {
      agentVisibility: allVisible,
      agentScope: "all",
      cursorInReport: false,
    }).cursorUnavailable,
    false
  );
  const withNoData = {
    ...data,
    sources: [
      ...data.sources,
      source("zcode", "included_input", "no_data", hit(null, { status: "no_data" }), hit(null, { status: "no_data" })),
    ],
  };
  // No_data rows are hidden; only the first zcode remains, and there is no duplicate.
  assert.deepEqual(
    pure.selectCacheComparisonRows(withNoData, {
      agentVisibility: allVisible,
      agentScope: "all",
      cursorInReport: false,
    }).rows.map((row) => row.source),
    ["zcode", "codex", "claude", "kimi", "dsh", "opencode", "minimaxcode"]
  );

  assert.equal(pure.cacheComparisonTone(-15), "down");
  assert.equal(pure.cacheComparisonTone(-0.001), "flat");
  assert.equal(pure.cacheComparisonTone(0), "flat");
  assert.equal(pure.cacheComparisonTone(2.5), "up");
  assert.equal(pure.cacheComparisonTone(null), "unknown");
  assert.equal(pure.cacheComparisonTone(Number.NaN), "unknown");
  assert.equal(pure.formatCacheHitRate(0), "0.00%");
  assert.equal(pure.formatCacheHitRate(null), "—");
  assert.equal(pure.formatCacheHitRate(0.12345), "12.35%");
  assert.equal(pure.formatExactCount(1_234_567, "zh"), "1,234,567");
  assert.equal(pure.formatExactCount(1_234_567, "en"), "1,234,567");
  assert.equal(pure.periodIsUsable(hit(0)), true);
  assert.equal(pure.periodIsUsable(hit(null, { status: "zero_denominator" })), false);
  assert.equal(pure.roundedDelta(-1.2345), -1.23);
  assert.equal(pure.sourceStatusTranslationKey("invalid_tokens"), "report.cacheCompare.status.invalidTokens");
  assert.equal(pure.sourceStatusTranslationKey("no_previous"), "report.cacheCompare.status.noPrevious");

  // ===== Bilingual SSR rendering with real assertions =====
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
          createElement(ReportCacheComparison, props)
        )
      );
    } finally {
      if (previous === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = previous;
    }
  };
  const baseProps = {
    data,
    loading: false,
    error: false,
    agentVisibility: allVisible,
    agentScope: "all",
    reportAgentIds: ["zai", "codex", "claude", "kimi", "dsh", "opencodego", "minimax", "cursor"],
    agentMeta: meta,
    deviceUnavailable: false,
    scopeNote: "仅本机来源，不含其他设备",
    period,
  };
  const htmlText = (html) =>
    html
      .replace(/<[^>]*>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim();
  const zh = renderWithLocale("zh", baseProps);
  const zhText = htmlText(zh);
  assert.match(zh, /缓存命中率对比/);
  assert.match(zh, /cache-compare__period--current/);
  assert.match(zh, /cache-compare__period--previous/);
  assert.match(zhText, /本期 2026-03-01 ~ 2026-03-07/);
  assert.match(zhText, /上期 2026-02-22 ~ 2026-02-28/);
  assert.match(zhText, /含今天，本期尚未结束/);
  assert.match(zhText, /仅本机来源，不含其他设备/);
  assert.match(zh, /data-source="zai" data-status="comparable"/);
  assert.match(zh, /40\.00%/);
  assert.match(zh, /55\.00%/);
  assert.match(zhText, /下降 15\.00 个百分点/);
  assert.match(zh, /cache-compare__delta--down/);
  assert.match(zhText, /输入总量含缓存读取/);
  assert.match(zhText, /输入总量含普通输入、缓存读取和写入/);
  assert.match(zhText, /有效请求 20\/20/);
  assert.match(zhText, /有效请求 25\/25/);
  assert.match(zhText, /缓存读取 40 Token/);
  assert.match(zhText, /缓存读取 55 Token/);
  assert.match(zhText, /输入总量 100 Token/);
  // Real zero hit renders 0.00% and a decline; zero denominator/missing data never do.
  assert.match(zh, /data-source="codex" data-status="comparable"/);
  assert.match(zh, /0\.00%/);
  assert.match(zhText, /下降 10\.00 个百分点/);
  assert.match(zh, /data-source="claude" data-status="zero_denominator"/);
  assert.match(zhText, /输入总量为 0，无法计算命中率/);
  assert.match(zh, /data-source="kimi" data-status="missing_fields"/);
  assert.match(zhText, /旧数据缺少缓存信息，未计算命中率/);
  assert.doesNotMatch(zh, /cache_creation_input_tokens/);
  assert.match(zh, /data-source="dsh" data-status="insufficient_history"/);
  assert.match(zhText, /历史数据不足（最早记录 2026-03-02）/);
  assert.match(zh, /data-source="opencodego" data-status="no_previous"/);
  assert.match(zhText, /上期没有有效请求/);
  assert.match(zh, /data-source="minimax" data-status="invalid_tokens"/);
  assert.match(zhText, /缓存数据异常，未比较/);
  assert.match(zh, /data-source="cursor" data-status="unavailable"/);
  assert.match(zhText, /Cursor 只提供远端事件汇总/);
  assert.match(zhText, /命中率按每个来源的缓存读取量占输入总量计算。历史数据可能有缺失。仅展示统计，不推断变化原因。/);
  assert.doesNotMatch(zh, /included|separate|分母依据|中间断档|cache_creation/);

  const en = renderWithLocale("en", { ...baseProps, scopeNote: "Local sources only — other devices excluded" });
  const enText = htmlText(en);
  assert.match(en, /Cache hit rate comparison/);
  assert.match(enText, /Current 2026-03-01 ~ 2026-03-07/);
  assert.match(enText, /Previous 2026-02-22 ~ 2026-02-28/);
  assert.match(enText, /Includes today — the current period is still in progress/);
  assert.match(enText, /Down 15\.00 pp/);
  assert.match(enText, /Down 10\.00 pp/);
  assert.match(enText, /0\.00%/);
  assert.match(enText, /Input total includes cache reads/);
  assert.match(enText, /Input total includes regular input, cache reads, and writes/);
  assert.match(enText, /Valid requests 20\/20/);
  assert.match(enText, /Cache reads 40 tokens/);
  assert.match(enText, /Input total 100 tokens/);
  assert.match(enText, /Input total is zero; rate unavailable/);
  assert.match(enText, /Older data lacks cache information; rate not calculated/);
  assert.match(enText, /Historical data is incomplete \(earliest record 2026-03-02\)/);
  assert.match(enText, /Cache data looks invalid; not compared/);
  assert.match(enText, /Historical data may be incomplete/);
  assert.doesNotMatch(enText, /included|separate|Denominator|cache_creation|gaps/);

  // Hidden source is neither rendered nor passed to allowed source list.
  const hiddenMarkup = renderWithLocale("zh", {
    ...baseProps,
    agentVisibility: { ...allVisible, minimax: false, cursor: false },
    reportAgentIds: ["zai", "codex"],
  });
  assert.doesNotMatch(hiddenMarkup, /data-source="minimax"/);
  assert.doesNotMatch(hiddenMarkup, /data-source="cursor"/);
  assert.deepEqual(
    pure.allowedCacheComparisonSources(
      { ...allVisible, minimax: false },
      "all"
    ),
    ["zcode", "codex", "claude", "kimi", "dsh", "opencode"]
  );

  // Agent scope renders only that source; remote device mode shows unavailable,
  // never local numbers disguised as remote/all-device comparison.
  const scoped = renderWithLocale("zh", { ...baseProps, agentScope: "codex" });
  assert.match(scoped, /data-source="codex"/);
  assert.doesNotMatch(scoped, /data-source="zai"/);
  assert.doesNotMatch(scoped, /data-source="claude"/);
  const remote = renderWithLocale("zh", { ...baseProps, deviceUnavailable: true });
  assert.match(remote, /选择「本机」可查看缓存命中率对比/);
  assert.doesNotMatch(remote, /data-source="zai"/);
  assert.doesNotMatch(remote, /40\.00%/);

  // Single-select Cursor with no local whitelist/response still shows the
  // explicit Cursor unavailable row, not the generic empty message.
  const cursorOnlyMarkup = renderWithLocale("zh", {
    ...baseProps,
    data: null,
    loading: false,
    agentScope: "cursor",
    reportAgentIds: ["cursor"],
  });
  assert.match(cursorOnlyMarkup, /data-source="cursor" data-status="unavailable"/);
  assert.match(htmlText(cursorOnlyMarkup), /Cursor 只提供远端事件汇总/);
  assert.doesNotMatch(htmlText(cursorOnlyMarkup), /当前来源与区间没有可用的缓存数据/);

  // Range switch: stale backend data for an old interval must never flash
  // under new period dates, even before the keyed effect clears parent state.
  const nextPeriod = pure.reportComparisonPeriod(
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
  assert.doesNotMatch(stale, /data-source="zai"/);
  assert.doesNotMatch(htmlText(stale), /40\.00%/);
  assert.match(htmlText(stale), /正在核对本机缓存数据/);

  const loading = renderWithLocale("zh", {
    ...baseProps,
    data: null,
    loading: true,
  });
  assert.match(loading, /正在核对本机缓存数据…/);
  assert.doesNotMatch(loading, /data-source="zai"/);
  const loadError = renderWithLocale("zh", {
    ...baseProps,
    data: null,
    loading: false,
    error: true,
  });
  assert.match(loadError, /缓存命中率对比加载失败，不影响报告其他内容/);
  assert.doesNotMatch(loadError, /data-source="zai"/);
  const noRows = renderWithLocale("zh", {
    ...baseProps,
    data: { ...data, sources: [] },
    reportAgentIds: [],
  });
  assert.match(noRows, /当前来源与区间没有可用的缓存数据/);

  console.log("report-cache-comparison-tests: all assertions passed");
} finally {
  await server.close();
}
