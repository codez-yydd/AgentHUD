// Synthetic, offline regression tests for src/merge.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const script = fileURLToPath(import.meta.url);
const root = join(dirname(script), "..");
const require = createRequire(import.meta.url);

function loadModule(entry) {
  const { outputFiles } = buildSync({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    logLevel: "silent",
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", outputFiles[0].text)(
    module,
    module.exports,
    require
  );
  return module.exports;
}

const compareModel = loadModule("src/dashboard/compare/model.ts");
const overviewModel = loadModule("src/dashboard/overview/model.ts");
const comparePanel = loadModule("src/ComparePanel.tsx");
const formatModule = loadModule("src/format.ts");
const calendarModule = loadModule("src/dashboard/DateRangeCalendar.tsx");
const {
  mergeByModel,
  mergeStats,
  mergeTrend,
  mergeTrendSources,
  msToLocalLabel,
  remoteTrendToLocal,
  resolveRemoteHourBuckets,
} = loadModule("src/merge.ts");

const FX = 7;
const PRICING = {
  usd: {
    "m-a": { input: 2_000_000, output: 3_000_000, cache_read: 1_000_000, cache_write: 4_000_000 },
    "m-b": { input: 1_000_000, output: 2_000_000, cache_read: 500_000, cache_write: 1_000_000 },
  },
};
const EMPTY_OVERALL = {
  requests: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
  cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
};

const point = (label, tokens, requests = 1, by_model) => ({
  label, total_tokens: tokens, requests, cost_usd: tokens * 3, cost_cny: tokens * 3 * FX,
  ...(by_model === undefined ? {} : { by_model }),
});
const modelRow = (provider, model, tokens, requests = 1, extra = {}) => ({
  provider_id: provider, model_id: model, requests, total_tokens: tokens,
  input_tokens: tokens, output_tokens: 0, cache_read_tokens: 0, ...extra,
});
const remoteModel = (provider, model, tokens, requests = 1, extra = {}) =>
  modelRow(provider, model, tokens, requests, { cache_write_tokens: 0, ...extra });
const trendBucket = (label, tokens, requests = 1, by_model) => ({
  label, total_tokens: tokens, requests,
  by_model: by_model ?? [remoteModel("p-a", "m-a", tokens, requests)],
});
const usage = (trend = [], by_model = []) => ({
  from_ms: 1, to_ms: 2, overall: { ...EMPTY_OVERALL }, by_model, trend,
});
const stats = (by_model, overall = {}) => ({
  from_ms: 1, to_ms: 2, overall: { ...EMPTY_OVERALL, ...overall },
  by_model, earliest_ms: null, latest_ms: null,
});
const statRow = (provider, model, tokens, requests = 1, extra = {}) => ({
  provider_id: provider, model_id: model, requests, input_tokens: 0,
  output_tokens: tokens, cache_read_tokens: 0, cache_write_tokens: 0,
  reasoning_tokens: 0, total_tokens: tokens, ...extra,
});

const mergeAt = (local, remote, bucket) => mergeTrend(local, remote, PRICING, FX, bucket);
const convertAt = (remote, bucket) => remoteTrendToLocal(remote, PRICING, FX, bucket);
const trendTuple = (p) => [p.label, p.total_tokens, p.requests, p.cost_usd, p.cost_cny];
const seqTuple = (p) => [p.label, p.total_tokens, p.requests];
const modelTuple = (r) => [
  r.provider_id, r.model_id, r.requests, r.input_tokens,
  r.output_tokens, r.cache_read_tokens, r.total_tokens, r.cost_usd,
];
const assertTrend = (points, expected) => assert.deepEqual(points.map(trendTuple), expected);
const assertSeq = (points, expected) => assert.deepEqual(points.map(seqTuple), expected);

function testLabels() {
  for (const [input, bucket] of [
    ["00:00", "hour"], ["11:00", "hour"], ["23:00", "hour"], ["02-29", "day"], ["12-31", "day"],
  ]) assert.equal(msToLocalLabel(input, bucket), input);
  const badHour = [
    "", "   ", "\t", "25:00", "24:00", "12:30", "12:xx", "2:00", "02-29",
    "2026-02-29T00:00:00Z", "2026-11-01T05:00:00", "2026-11-01",
    "2026-11-01T05:00:00Z extra", "2026-11-01T24:00:00Z", "2026-11-01T05:60:00Z",
    "2026-11-01T05:00:61Z", "2026-11-01T05:00:00+08:60", "2026-11-01T05:00:00+24:00",
    "0", "-1", "+1700000000000", "1e12", "8640000000000001",
    "999999999999999999999999999999999999999", "not-a-time",
  ];
  const badDay = ["", "   ", "11:00", "02-30", "13-01", "00-01", "04-31", "2026-02-29T00:00:00Z", "2026-11-01", "0", "not-a-time"];
  for (const input of badHour) assert.equal(msToLocalLabel(input, "hour"), null, input);
  for (const input of badDay) assert.equal(msToLocalLabel(input, "day"), null, input);
}

function testMergeBasics() {
  const old = mergeAt([point("11:00", 4)], usage([trendBucket("11:00", 7)]), "hour");
  assertTrend(old, [["11:00", 11, 2, 26, 182]]);
  assert.equal(old[0].by_model[0].total_tokens, 7);
  assertTrend(mergeAt([point("02-29", 4)], usage([trendBucket("02-29", 7)]), "day"), [["02-29", 11, 2, 26, 182]]);
  assert.deepEqual(convertAt(usage([trendBucket("11:00", 1), trendBucket("", 2)]), "day"), []);
  assert.deepEqual(convertAt(usage([trendBucket("02-29", 1), trendBucket("bad", 2)]), "hour"), []);
  const mixed = usage([trendBucket("bad", 1), trendBucket("11:00", 7), trendBucket("", 2), trendBucket("11:00", 9, 2)]);
  const converted = convertAt(mixed, "hour");
  assertTrend(converted, [["11:00", 7, 1, 14, 98], ["11:00", 9, 2, 18, 126]]);
  assert.deepEqual(mergeAt([], mixed, "hour"), converted);
  assert.deepEqual(mergeAt([], usage(), "hour"), []);
  const localOnly = point("11:00", 4, 1, [modelRow("p-a", "m-a", 4, 1, { cost_usd: 0.9 })]);
  assert.deepEqual(mergeAt([localOnly], usage(), "hour"), [localOnly]);
}

function testPricingAndModels() {
  const pricedModels = [
    remoteModel("p-a", "m-a", 19, 2, { source: "claude", input_tokens: 10, output_tokens: 2, cache_read_tokens: 3, cache_write_tokens: 4 }),
    remoteModel("p-b", "m-b", 18, 1, { source: "zcode", input_tokens: 11, output_tokens: 4, cache_read_tokens: 2, cache_write_tokens: 1 }),
  ];
  const priced = convertAt(usage([trendBucket("11:00", 37, 3, pricedModels)]), "hour")[0];
  assert.deepEqual([priced.total_tokens, priced.requests, priced.cost_usd, priced.cost_cny], [37, 3, 63, 441]);
  assert.deepEqual(
    priced.by_model.map((m) => [
      m.model_id, m.provider_id, m.requests, m.input_tokens,
      m.output_tokens, m.cache_read_tokens, m.total_tokens,
    ]),
    [["m-a", "p-a", 2, 10, 2, 3, 19], ["m-b", "p-b", 1, 11, 4, 2, 18]]
  );

  const costRemote = remoteModel("p-a", "m-a", 10, 2, { cost_usd: 0.25 });
  const costLocal = point("11:00", 4, 1, [modelRow("p-a", "m-a", 4, 1, { cost_usd: 0.5 })]);
  assert.equal(mergeAt([costLocal], usage([trendBucket("11:00", 10, 2, [costRemote])]), "hour")[0].by_model[0].cost_usd, 0.75);

  const modelA = [
    modelRow("p-a", "m-a", 10, 2, { input_tokens: 6, output_tokens: 1, cache_read_tokens: 3, cost_usd: 0.5 }),
    modelRow("p-b", "m-b", 4, 1),
  ];
  const modelB = [
    modelRow("p-a", "m-a", 10, 3, { input_tokens: 7, output_tokens: 2, cache_read_tokens: 1, cost_usd: 0.25 }),
    modelRow("p-other", "m-b", 8, 1, { cost_usd: 0.75 }),
  ];
  const beforeA = structuredClone(modelA);
  const beforeB = structuredClone(modelB);
  assert.deepEqual(mergeByModel(modelA, modelB).map(modelTuple), [
    ["p-a", "m-a", 5, 13, 3, 4, 20, 0.75],
    ["p-other", "m-b", 1, 8, 0, 0, 8, 0.75],
    ["p-b", "m-b", 1, 4, 0, 0, 4, undefined],
  ]);
  assert.deepEqual(modelA, beforeA);
  assert.deepEqual(modelB, beforeB);
  const costOnly = mergeByModel([modelRow("p-c", "m-c", 1)], [modelRow("p-c", "m-c", 2, 1, { cost_usd: 0.4 })]);
  assert.deepEqual([costOnly[0].cost_usd, costOnly[0].total_tokens], [0.4, 3]);
  const collision = mergeByModel(
    [modelRow("a", "b|c", 1, 2, { cost_usd: 0.5 }), modelRow("a|b", "c", 2, 3)],
    [modelRow("a", "b|c", 3, 4, { cost_usd: 0.25 }), modelRow("a|b", "c", 4, 5)]
  );
  assert.deepEqual(collision.map(modelTuple), [
    ["a|b", "c", 8, 6, 0, 0, 6, undefined],
    ["a", "b|c", 6, 4, 0, 0, 4, 0.75],
  ]);

  const remoteInput = usage([trendBucket("11:00", 10, 2, [costRemote])]);
  const localBefore = structuredClone([costLocal]);
  const remoteBefore = structuredClone(remoteInput);
  mergeAt([costLocal], remoteInput, "hour");
  convertAt(remoteInput, "hour");
  assert.deepEqual([costLocal], localBefore);
  assert.deepEqual(remoteInput, remoteBefore);
}

function testSummaryAndStats() {
  const primary = [point("01:00", 1, 10), point("02:00", 2, 20), point("01:00", 3, 30)];
  const secondary = [
    point("01:00", 10), point("02:00", 40, 4), point("01:00", 20, 2),
    point("01:00", 30, 3), point("03:00", 50, 5),
  ];
  const sparse = [point("01:00", 100, 7)];
  const beforePrimary = structuredClone(primary);
  const beforeSecondary = structuredClone(secondary);
  assertTrend(mergeTrendSources([primary, [], null, secondary, sparse, []]), [
    ["01:00", 111, 18, 333, 2331],
    ["02:00", 42, 24, 126, 882],
    ["01:00", 23, 32, 69, 483],
    ["01:00", 30, 3, 90, 630],
    ["03:00", 50, 5, 150, 1050],
  ]);
  assert.deepEqual(primary, beforePrimary);
  assert.deepEqual(secondary, beforeSecondary);
  assert.deepEqual(mergeTrendSources([]), []);
  assert.deepEqual(mergeTrendSources([[], null]), []);
  assertTrend(mergeTrendSources([[], [point("09:00", 5)], [point("09:00", 7)]]), [["09:00", 12, 2, 36, 252]]);
  assertTrend(
    mergeTrendSources([
      [point("01:00", 1), point("02:00", 2)],
      [point("01:00", 10), point("01:00", 20), point("02:00", 3)],
    ]),
    [
      ["01:00", 11, 2, 33, 231],
      ["01:00", 20, 1, 60, 420],
      ["02:00", 5, 2, 15, 105],
    ]
  );
  const cursorTrend = [
    { date: "01-01", total_tokens: 10, requests: 2, cost_usd: 1 },
    { date: "01-01", total_tokens: 20, requests: 3, cost_usd: 2 },
  ].map((d) => ({ label: d.date, total_tokens: d.total_tokens, requests: d.requests, cost_cny: d.cost_usd * FX, cost_usd: d.cost_usd }));
  assertTrend(mergeTrendSources([cursorTrend]), [["01-01", 10, 2, 1, 7], ["01-01", 20, 3, 2, 14]]);

  const localStats = stats(
    [
      statRow("a", "b|c", 10, 1, { speedQuality: "request_average", avg_tps: 5 }),
      statRow("a|b", "c", 20, 2, { speedQuality: "request_average", avg_tps: 7 }),
    ],
    { requests: 3, output_tokens: 30, total_tokens: 30, speedQuality: "request_average", avg_tps: 6 }
  );
  const mergedStats = mergeStats(
    localStats,
    usage([], [statRow("a", "b|c", 5, 2, { source: "zcode" }), statRow("a|b", "c", 30, 3, { source: "zcode" })])
  );
  assert.equal(mergedStats.by_model.length, 2);
  const pair1 = mergedStats.by_model.find((r) => r.provider_id === "a" && r.model_id === "b|c");
  const pair2 = mergedStats.by_model.find((r) => r.provider_id === "a|b" && r.model_id === "c");
  assert.ok(pair1 && pair2);
  assert.deepEqual(
    [pair1.requests, pair1.output_tokens, pair1.total_tokens, pair1.localSpeedWeightTokens, pair1.avg_tps, pair1.speedQuality],
    [3, 15, 15, 10, 5, "request_average"]
  );
  assert.deepEqual(
    [pair2.requests, pair2.output_tokens, pair2.total_tokens, pair2.localSpeedWeightTokens, pair2.avg_tps, pair2.speedQuality],
    [5, 50, 50, 20, 7, "request_average"]
  );
  assert.equal(mergedStats.overall.avg_tps, 6);
}

function testRemoteUsageWindowPreference() {
  const from = Date.UTC(2026, 11, 16, 10, 0, 0, 0);
  const to = from + 2 * 3_600_000;
  const trend = [
    trendBucket(String(from), 10, 1),
    trendBucket(String(to - 3_600_000), 20, 3),
  ];
  const exactRemote = (overall) => ({
    ...usage(trend),
    from_ms: from,
    to_ms: to,
    overall: { ...EMPTY_OVERALL, ...overall },
  });
  const trendSum = { tokens: 30, requests: 4 };
  const sumAt = (remote, queryFrom = from, queryTo = to) =>
    compareModel.sumRemoteUsageIn(remote, queryFrom, queryTo);

  assert.deepEqual(
    sumAt(exactRemote({ total_tokens: 15, requests: 2 })),
    { tokens: 15, requests: 2 },
    "同窗口 overall 优先，不能沿用旧整小时桶的 30/4"
  );
  assert.deepEqual(
    sumAt(exactRemote({ total_tokens: 0, requests: 0 })),
    { tokens: 0, requests: 0 },
    "合法 0 overall 必须优先于非空趋势桶"
  );
  assert.deepEqual(
    sumAt(exactRemote({ total_tokens: 0, requests: 5 })),
    { tokens: 0, requests: 5 }
  );
  for (const overall of [
    { total_tokens: 15, requests: 0, incomplete: true },
    { total_tokens: 0, requests: 2, incomplete: true },
    { total_tokens: 0, requests: 0, incomplete: true },
    { total_tokens: 15, requests: 2, incomplete: true },
  ]) {
    assert.deepEqual(
      sumAt(exactRemote(overall)),
      trendSum,
      "Rust 标记 overall 不完整时必须整组回退趋势切片"
    );
  }

  for (const overall of [
    { total_tokens: undefined, requests: 2 },
    { total_tokens: 15, requests: undefined },
    { total_tokens: -1, requests: 2 },
    { total_tokens: 15, requests: -1 },
    { total_tokens: 1.5, requests: 2 },
    { total_tokens: 15, requests: 2.5 },
    { total_tokens: Number.MAX_SAFE_INTEGER + 1, requests: 2 },
    { total_tokens: 15, requests: Number.MAX_SAFE_INTEGER + 1 },
    { total_tokens: Number.NaN, requests: 2 },
    { total_tokens: 15, requests: Infinity },
    { total_tokens: "15", requests: 2 },
    { total_tokens: 15, requests: null },
  ]) {
    assert.deepEqual(
      sumAt(exactRemote(overall)),
      trendSum,
      `异常 overall 必须整组回退趋势切片: ${JSON.stringify(overall)}`
    );
  }
  const missingOverall = {
    ...usage(trend),
    from_ms: from,
    to_ms: to,
  };
  delete missingOverall.overall;
  assert.deepEqual(sumAt(missingOverall), trendSum);
  const nullOverall = {
    ...usage(trend),
    from_ms: from,
    to_ms: to,
    overall: null,
  };
  assert.deepEqual(sumAt(nullOverall), trendSum);

  const valid = exactRemote({ total_tokens: 15, requests: 2 });
  assert.deepEqual(
    sumAt(valid, from, from + 3_600_000),
    { tokens: 10, requests: 1 },
    "子窗口保持旧重叠切片，不能取整窗 overall"
  );
  assert.deepEqual(sumAt(valid, from + 1, to), trendSum);
  assert.deepEqual(sumAt(valid, from, to - 1), trendSum);
  assert.deepEqual(sumAt(valid, from - 3_600_000, to), trendSum);
  assert.deepEqual(sumAt(valid, from + 0.5, to), trendSum);
  assert.deepEqual(sumAt(valid, from, to + 0.5), trendSum);
  for (const patched of [
    { ...valid, from_ms: from - 1 },
    { ...valid, to_ms: to + 1 },
    { ...valid, from_ms: undefined },
    { ...valid, to_ms: undefined },
  ]) {
    assert.deepEqual(sumAt(patched), trendSum, "远端窗口不吻合时回退趋势切片");
  }

  const zero = { tokens: 0, requests: 0 };
  for (const [queryFrom, queryTo] of [
    [from, from],
    [to, from],
    [Number.NaN, to],
    [from, Number.NaN],
    [Infinity, to],
    [from, -Infinity],
  ]) {
    assert.deepEqual(sumAt(valid, queryFrom, queryTo), zero);
    assert.deepEqual(
      sumAt(exactRemote({ total_tokens: 0, requests: 0 }), queryFrom, queryTo),
      zero
    );
  }
  assert.deepEqual(
    sumAt(exactRemote({ total_tokens: 0, requests: 0 }), from + 1, to),
    trendSum,
    "同窗口合法 0 也只在整窗等同时使用"
  );
}

function testRemoteHours(zone) {
  const expectedUtcStart = {
    "Asia/Shanghai": [8, 0],
    "Asia/Kolkata": [5, 30],
    "Europe/Paris": [1, 0],
    "America/New_York": [19, 0],
  }[zone];
  assert.ok(expectedUtcStart, zone);
  const utcStart = new Date(Date.UTC(2026, 11, 16, 0, 0, 0, 0));
  assert.deepEqual([utcStart.getHours(), utcStart.getMinutes()], expectedUtcStart);
  const HOUR = 3_600_000;
  const at = (month, day, hour = 0) =>
    new Date(2026, month, day, hour, 0, 0, 0).getTime();
  const windowFor = (trend, from_ms, to_ms) => ({
    ...usage(trend),
    from_ms,
    to_ms,
  });
  const assertDenseRoundTrip = (from_ms, to_ms) => {
    const starts = [];
    for (
      let start = Math.floor(from_ms / HOUR) * HOUR;
      start < to_ms;
      start += HOUR
    ) {
      starts.push(start);
    }
    const remote = windowFor(
      starts.map((start, index) =>
        trendBucket(
          `${String(new Date(start).getHours()).padStart(2, "0")}:00`,
          index + 1
        )
      ),
      from_ms,
      to_ms
    );
    assert.deepEqual(
      resolveRemoteHourBuckets(remote).map(({ startMs }) => startMs),
      starts
    );
  };
  const localStamp = (ms) => {
    const d = new Date(ms);
    return [d.getMonth(), d.getDate(), d.getHours()];
  };
  const dayStart = at(11, 16);
  const dayEnd = at(11, 17);
  const sparse = windowFor(
    [trendBucket("08:00", 10), trendBucket("11:00", 20)],
    at(11, 14),
    dayEnd
  );
  const resolvedSparse = resolveRemoteHourBuckets(sparse);
  assert.deepEqual(
    resolvedSparse.map(({ startMs }) => localStamp(startMs)),
    [
      [11, 16, 8],
      [11, 16, 11],
    ]
  );
  const queryFrom = at(11, 16, 11);
  const queryTo = at(11, 16, 12);
  assert.deepEqual(compareModel.sumRemoteUsageIn(sparse, queryFrom, queryTo), {
    tokens: 20,
    requests: 1,
  });
  const overviewDays = new Map();
  overviewModel.addRemoteTrendDays(
    sparse,
    null,
    1,
    new Set([overviewModel.dayKeyOf(at(11, 16))]),
    overviewDays
  );
  assert.deepEqual(
    [overviewDays.get("12-16")?.total, overviewDays.get("12-16")?.requests],
    [30, 2]
  );
  const starts = resolvedSparse.map(({ startMs }) => startMs);
  const numeric = windowFor(
    sparse.trend.map((bucket, index) => ({
      ...bucket,
      label: String(starts[index] / 1000),
    })),
    at(11, 14),
    dayEnd
  );
  assert.deepEqual(
    resolveRemoteHourBuckets(numeric).map(({ startMs }) => startMs),
    starts
  );
  assert.deepEqual(
    compareModel.sumRemoteUsageIn(numeric, queryFrom, queryTo),
    { tokens: 20, requests: 1 }
  );
  const single = windowFor(
    [trendBucket(new Date(starts[1]).toISOString(), 42)],
    at(11, 14),
    dayEnd
  );
  const elevenMs = starts[1];
  const zero = { tokens: 0, requests: 0 };
  assert.deepEqual(
    compareModel.sumRemoteUsageIn(single, at(11, 16, 10), elevenMs),
    zero
  );
  assert.deepEqual(
    compareModel.sumRemoteUsageIn(single, elevenMs, at(11, 16, 12)),
    { tokens: 42, requests: 1 }
  );
  assert.deepEqual(
    compareModel.sumRemoteUsageIn(single, elevenMs, elevenMs),
    zero
  );
  assert.deepEqual(
    compareModel.sumRemoteUsageIn(single, at(11, 16, 12), elevenMs),
    zero
  );
  assert.deepEqual(
    compareModel.sumRemoteUsageIn(single, Number.NaN, elevenMs),
    zero
  );
  const iso = windowFor(
    sparse.trend.map((bucket, index) => ({
      ...bucket,
      label: new Date(starts[index]).toISOString(),
    })),
    at(11, 14),
    dayEnd
  );
  assert.deepEqual(
    resolveRemoteHourBuckets(iso).map(({ startMs }) => startMs),
    starts
  );

  const invalid = windowFor(
    [
      trendBucket("", 100),
      trendBucket("bad", 100),
      trendBucket("12-16", 100),
      trendBucket("11:00", 20),
    ],
    dayStart,
    dayEnd
  );
  assert.deepEqual(
    resolveRemoteHourBuckets(invalid).map(({ bucket }) => bucket.total_tokens),
    [20]
  );
  assert.deepEqual(compareModel.sumRemoteUsageIn(invalid, queryFrom, queryTo), {
    tokens: 20,
    requests: 1,
  });

  assertDenseRoundTrip(
    new Date(2026, 11, 31, 22, 0, 0, 0).getTime(),
    new Date(2027, 0, 1, 3, 0, 0, 0).getTime()
  );
  // 满 400 天且本地起点非整点：UTC 向下对齐会产生 9601 个合法小时桶。
  const fullRangeFrom = new Date(2026, 0, 1, 0, 5, 0, 0).getTime();
  assertDenseRoundTrip(fullRangeFrom, fullRangeFrom + 400 * 86_400_000);

  const headTail = windowFor(
    [trendBucket("11:00", 10), trendBucket("11:00", 20)],
    at(11, 16, 11),
    at(11, 17, 12)
  );
  const headTailResolved = resolveRemoteHourBuckets(headTail);
  assert.deepEqual(
    headTailResolved.map(({ startMs }) => localStamp(startMs)),
    [
      [11, 16, 11],
      [11, 17, 11],
    ]
  );

  const anchorStart =
    Math.ceil(new Date(2026, 11, 17, 9, 0, 0, 0).getTime() / HOUR) * HOUR;
  const anchored = windowFor(
    [
      trendBucket("08:00", 1),
      trendBucket(new Date(anchorStart).toISOString(), 2),
      trendBucket("11:00", 3),
    ],
    at(11, 15),
    at(11, 18)
  );
  const anchoredResolved = resolveRemoteHourBuckets(anchored);
  assert.deepEqual(
    anchoredResolved.map(({ bucket, startMs }) => [
      bucket.total_tokens,
      startMs === anchorStart ? "anchor" : localStamp(startMs),
    ]),
    [
      [1, [11, 17, 8]],
      [2, "anchor"],
      [3, [11, 17, 11]],
    ]
  );
  const forwardAnchor =
    Math.ceil(new Date(2026, 11, 17, 3, 0, 0, 0).getTime() / HOUR) * HOUR;
  const forward = windowFor(
    [
      trendBucket(new Date(forwardAnchor).toISOString(), 1),
      trendBucket("05:00", 2),
      trendBucket("06:00", 3),
    ],
    at(11, 16),
    at(11, 19)
  );
  assert.deepEqual(
    resolveRemoteHourBuckets(forward).map(({ startMs }) => localStamp(startMs)),
    [
      [11, 17, 3],
      [11, 17, 5],
      [11, 17, 6],
    ]
  );
  const backwardAnchor =
    Math.ceil(new Date(2026, 11, 17, 6, 0, 0, 0).getTime() / HOUR) * HOUR;
  const backward = windowFor(
    [
      trendBucket("04:00", 1),
      trendBucket("05:00", 2),
      trendBucket(new Date(backwardAnchor).toISOString(), 3),
    ],
    at(11, 16),
    at(11, 19)
  );
  assert.deepEqual(
    resolveRemoteHourBuckets(backward).map(({ startMs }) => localStamp(startMs)),
    [
      [11, 17, 4],
      [11, 17, 5],
      [11, 17, 6],
    ]
  );

  if (zone === "America/New_York") {
    assertDenseRoundTrip(at(10, 1), at(10, 2));
    const fallback = windowFor(
      [trendBucket("01:00", 10), trendBucket("01:00", 20)],
      at(10, 1),
      at(10, 2)
    );
    const resolvedFallback = resolveRemoteHourBuckets(fallback);
    assert.deepEqual(
      resolvedFallback.map(({ startMs }) => localStamp(startMs)),
      [
        [10, 1, 1],
        [10, 1, 1],
      ]
    );
    assert.deepEqual(
      resolvedFallback.map(({ startMs }) => new Date(startMs).getUTCHours()),
      [5, 6]
    );
  }
  if (zone === "Europe/Paris") {
    assertDenseRoundTrip(at(9, 25), at(9, 26));
  }

  const dayNumber = (ms) => {
    const d = new Date(ms);
    return Math.round(
      Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000
    );
  };
  const isLocalMondayMidnight = (ms) => {
    const d = new Date(ms);
    return (
      d.getDay() === 1 &&
      d.getHours() === 0 &&
      d.getMinutes() === 0 &&
      d.getSeconds() === 0 &&
      d.getMilliseconds() === 0
    );
  };
  for (const nowMs of [
    new Date(2026, 2, 9, 12, 0, 0, 0).getTime(),
    new Date(2026, 9, 26, 12, 0, 0, 0).getTime(),
    new Date(2026, 10, 2, 9, 15, 0, 0).getTime(),
    new Date(2026, 11, 16, 14, 30, 0, 0).getTime(),
  ]) {
    const slots = comparePanel.buildWeekSlots(nowMs);
    assert.equal(slots.length, 12);
    for (let i = 0; i < slots.length; i++) {
      assert.ok(isLocalMondayMidnight(slots[i].startMs));
      assert.ok(isLocalMondayMidnight(slots[i].endMs));
      assert.equal(
        dayNumber(slots[i].endMs) - dayNumber(slots[i].startMs),
        7
      );
      assert.equal(slots[i].isCurrent, i === slots.length - 1);
      if (i > 0) {
        assert.equal(
          dayNumber(slots[i].startMs) - dayNumber(slots[i - 1].startMs),
          7
        );
        assert.equal(slots[i - 1].endMs, slots[i].startMs);
      }
    }
    assert.ok(nowMs >= slots[11].startMs && nowMs < slots[11].endMs);
    assert.ok(slots[11].endMs > nowMs);
    const dense = slots.slice(-8);
    assert.equal(dense.length, 8);
    assert.ok(dense[7].isCurrent);
    assert.equal(dense[7].endMs, slots[11].endMs);
  }
  const oldSlots = comparePanel.buildWeekSlots(at(11, 9, 12));
  const currentSlots = comparePanel.buildWeekSlots(at(11, 16, 12));
  const currentMonday = currentSlots[11].startMs;
  const rebuilt = comparePanel.slotsFromMondays(
    oldSlots.map((slot) => slot.startMs),
    currentMonday
  );
  assert.equal(rebuilt.length, 12);
  assert.ok(rebuilt.every((slot) => slot.endMs > slot.startMs));
  assert.ok(rebuilt.every((slot) => !slot.isCurrent));
  assert.equal(rebuilt[11].endMs, currentMonday);

  const huge = windowFor(
    [
      trendBucket("11:00", 10),
      trendBucket("2026-12-16T03:00:00Z", 20),
    ],
    1,
    Date.UTC(2050, 0, 1)
  );
  const hugeResolved = resolveRemoteHourBuckets(huge);
  assert.deepEqual(
    hugeResolved.map(({ bucket, startMs }) => [bucket.total_tokens, startMs]),
    [[20, Date.UTC(2026, 11, 16, 3)]]
  );
  // 超过 400 天即使有近距锚点也只跳过旧标签，绝对时间仍保留。
  const overFrom = at(11, 16);
  const overAnchor = overFrom + 48 * HOUR;
  const over = windowFor(
    [
      trendBucket("11:00", 10),
      trendBucket(new Date(overAnchor).toISOString(), 20),
    ],
    overFrom,
    overFrom + 400 * 86_400_000 + 1
  );
  assert.deepEqual(
    resolveRemoteHourBuckets(over).map(({ bucket, startMs }) => [
      bucket.total_tokens,
      startMs,
    ]),
    [[20, overAnchor]]
  );
}

function testRangeAndCalendar(zone) {
  const at = (y, m, d, h = 0, min = 0, sec = 0, ms = 0) =>
    new Date(y, m - 1, d, h, min, sec, ms).getTime();
  const parts = (ms) => {
    const d = new Date(ms);
    return [
      d.getFullYear(),
      d.getMonth() + 1,
      d.getDate(),
      d.getHours(),
      d.getMinutes(),
      d.getSeconds(),
      d.getMilliseconds(),
    ];
  };
  const [from, to] = formatModule.rangeToMs("custom", {
    from: "2026-03-07",
    to: "2026-03-08",
  });
  assert.equal(from, at(2026, 3, 7));
  assert.equal(to, at(2026, 3, 9));
  assert.deepEqual(parts(to - 1), [2026, 3, 8, 23, 59, 59, 999]);

  const missingParts = formatModule.rangeToMs("custom", {});
  assert.ok(Number.isNaN(missingParts[0]));
  assert.ok(Number.isNaN(missingParts[1]));
  const badFrom = formatModule.rangeToMs("custom", {
    from: "2026--05",
    to: "2026-03-01",
  });
  assert.ok(Number.isNaN(badFrom[0]));
  assert.equal(badFrom[1], at(2026, 3, 2));
  const missingTo = formatModule.rangeToMs("custom", { from: "2026-03-01" });
  assert.equal(missingTo[0], at(2026, 3, 1));
  assert.ok(Number.isNaN(missingTo[1]));
  for (const invalid of ["", "2026-02-30", "2026-3-1", null, 12]) {
    const bad = formatModule.rangeToMs("custom", {
      from: invalid,
      to: "2026-03-01",
    });
    assert.ok(Number.isNaN(bad[0]), String(invalid));
  }

  if (zone === "America/Santiago") {
    // 9/6 本地午夜因 DST 缺失；下一日 9/7 00:00 必须存在，不能被带成 01:00。
    assert.equal(new Date(at(2026, 9, 6)).getHours(), 1);
    const [dstFrom, dstTo] = formatModule.rangeToMs("custom", {
      from: "2026-09-05",
      to: "2026-09-06",
    });
    assert.equal(dstFrom, at(2026, 9, 5));
    assert.equal(dstTo, at(2026, 9, 7));
    assert.equal(new Date(dstTo).getHours(), 0);
    assert.deepEqual(parts(dstTo - 1), [2026, 9, 6, 23, 59, 59, 999]);
  }

  if (zone === "America/New_York") {
    assert.deepEqual(
      formatModule.defaultCustomRange(at(2026, 3, 9, 0, 30)),
      { from: "2026-03-03", to: "2026-03-09" }
    );
    assert.deepEqual(
      formatModule.defaultCustomRange(at(2026, 11, 1, 23, 30)),
      { from: "2026-10-26", to: "2026-11-01" }
    );
  }
  if (zone === "America/Havana") {
    const mar8 = at(2026, 3, 8, 12);
    assert.equal(calendarModule.startOfDay(mar8), at(2026, 3, 8, 1));
    assert.equal(calendarModule.addDays(mar8, 1), at(2026, 3, 9));
    assert.equal(calendarModule.addDays(mar8, -1), at(2026, 3, 7));
    assert.equal(calendarModule.addDays(mar8, -6), at(2026, 3, 2));
    assert.equal(calendarModule.startOfMonth(mar8), at(2026, 3, 1));
    assert.equal(calendarModule.addMonths(mar8, 1), at(2026, 4, 1));
    assert.equal(calendarModule.addMonths(mar8, -1), at(2026, 2, 1));
    assert.equal(
      calendarModule.addDays(at(2026, 3, 7), 1),
      at(2026, 3, 8, 1)
    );
  }
  const grid = calendarModule.monthGrid(at(2026, 3, 8, 12));
  assert.equal(grid.length, 42);
  assert.equal(new Date(grid[0]).getDay(), 1);
  assert.equal(calendarModule.dayText(grid[0]), "2026-02-23");
  assert.equal(calendarModule.dayText(grid[41]), "2026-04-05");
  grid.forEach((cell, i) => {
    const expected = new Date(Date.UTC(2026, 1, 23 + i))
      .toISOString()
      .slice(0, 10);
    assert.equal(calendarModule.dayText(cell), expected, `grid ${i}`);
  });
  assert.equal(new Date(grid[13]).getHours(), zone === "America/Havana" ? 1 : 0);
  assert.equal(new Date(grid[14]).getHours(), 0);
  assert.equal(calendarModule.sameDay(null, null), false);
  assert.deepEqual(
    formatModule.defaultCustomRange(at(2026, 1, 2, 12)),
    { from: "2025-12-27", to: "2026-01-02" }
  );

  const fixed = at(2026, 7, 15, 12, 34, 56, 789);
  const realNow = Date.now;
  Date.now = () => fixed;
  try {
    const [todayFrom, todayTo] = formatModule.rangeToMs("today");
    assert.equal(todayTo, fixed);
    assert.equal(todayFrom, at(2026, 7, 15));
    for (const [preset, days] of [
      ["1d", 1],
      ["7d", 7],
      ["30d", 30],
    ]) {
      const [rollingFrom, rollingTo] = formatModule.rangeToMs(preset);
      assert.equal(rollingTo, fixed, preset);
      assert.equal(rollingFrom, fixed - days * 86400000, preset);
    }
    assert.deepEqual(formatModule.rangeToMs("custom"), [
      fixed - 86400000,
      fixed,
    ]);
    assert.deepEqual(formatModule.rangeToMs("unexpected"), [
      fixed - 86400000,
      fixed,
    ]);
  } finally {
    Date.now = realNow;
  }
}

const ZONE_FIXTURES = {
  "America/New_York": {
    localHour: 1, baseMs: Date.UTC(2026, 10, 1, 5),
    times: ["2026-11-01T05:00:00Z", "2026-11-01T06:00:00Z"],
    offsetTimes: ["2026-11-01T06:00:00+01:00"], day: "11-01",
  },
  "Europe/Paris": {
    localHour: 2, baseMs: Date.UTC(2026, 9, 25, 0),
    times: ["2026-10-25T00:00:00Z", "2026-10-25T01:00:00Z"],
    offsetTimes: ["2026-10-25T02:00:00+02:00", "2026-10-25T02:00:00+01:00"], day: "10-25",
  },
};

function runZone(zone) {
  const fixture = ZONE_FIXTURES[zone];
  if (!fixture) throw new Error(`Unexpected TZ: ${zone}`);
  const hour = `${String(fixture.localHour).padStart(2, "0")}:00`;
  const first = fixture.times[0];
  assert.equal(new Date(fixture.baseMs).getHours(), fixture.localHour);
  for (const label of [
    ...fixture.times, ...fixture.offsetTimes, first.replace(/:00Z$/, "Z"),
    first.replace(/Z$/, ".123Z"), String(fixture.baseMs), String(fixture.baseMs / 1000),
  ]) assert.equal(msToLocalLabel(label, "hour"), hour, label);
  assert.equal(msToLocalLabel(first, "day"), fixture.day);

  const dstRemote = usage([trendBucket(fixture.times[0], 10), trendBucket(fixture.times[1], 20, 2)]);
  const dstBefore = structuredClone(dstRemote);
  assertTrend(convertAt(dstRemote, "hour"), [[hour, 10, 1, 20, 140], [hour, 20, 2, 40, 280]]);
  const localOne = point(hour, 4, 1, [modelRow("p-a", "m-a", 4, 1, { cost_usd: 0.5 })]);
  const localOneBefore = structuredClone(localOne);
  const mergedOne = mergeAt([localOne], dstRemote, "hour");
  assertTrend(mergedOne, [[hour, 34, 4, 72, 504]]);
  assert.deepEqual(mergedOne[0].by_model.map((r) => [r.total_tokens, r.requests, r.cost_usd]), [[34, 4, 0.5]]);
  assert.deepEqual(dstRemote, dstBefore);
  assert.deepEqual(localOne, localOneBefore);
  const mergedTwo = mergeAt(
    [point(hour, 4, 1, [modelRow("p-a", "m-a", 4, 1)]), point(hour, 5, 2, [modelRow("p-a", "m-a", 5, 2)])],
    dstRemote,
    "hour"
  );
  assertTrend(mergedTwo, [[hour, 14, 2, 32, 224], [hour, 25, 4, 55, 385]]);
  assert.deepEqual(mergedTwo.map((p) => p.by_model[0].total_tokens), [14, 25]);

  if (zone === "America/New_York") {
    const crossDate = usage([trendBucket("2026-11-01T16:00:00Z", 10), trendBucket("2026-11-02T16:00:00Z", 20, 2)]);
    assert.deepEqual(convertAt(crossDate, "hour").map((p) => p.label), ["11:00", "11:00"]);
    assertSeq(mergeAt([point("11:00", 4), point("11:00", 5, 2)], crossDate, "hour"), [["11:00", 14, 2], ["11:00", 25, 4]]);
    assertSeq(mergeAt([point("11:00", 4)], crossDate, "hour"), [["11:00", 14, 2], ["11:00", 20, 2]]);
    assert.deepEqual(mergeAt([], crossDate, "hour").map((p) => p.total_tokens), [10, 20]);
    const crossYear = usage([trendBucket("2025-12-31T17:00:00Z", 10), trendBucket("2026-12-31T17:00:00Z", 20, 2)]);
    assert.deepEqual(convertAt(crossYear, "day").map((p) => p.label), ["12-31", "12-31"]);
    assert.deepEqual(
      mergeAt([point("12-31", 4), point("12-31", 5, 2)], crossYear, "day").map((p) => [p.label, p.total_tokens]),
      [["12-31", 14], ["12-31", 25]]
    );
    assert.deepEqual(
      mergeAt([point("12-31", 4)], crossYear, "day").map((p) => [p.label, p.total_tokens]),
      [["12-31", 14], ["12-31", 20]]
    );
  }
}

if (process.argv.includes("--range-tests")) {
  const zone = process.env.TZ;
  if (!zone) throw new Error("TZ is required");
  testRangeAndCalendar(zone);
  console.log(`merge-tests: ${zone} range-tests passed`);
} else if (process.argv.includes("--remote-hours")) {
  const zone = process.env.TZ;
  if (!zone) throw new Error("TZ is required");
  testRemoteHours(zone);
  console.log(`merge-tests: ${zone} remote-hours passed`);
} else if (process.argv.includes("--zone")) {
  const zone = process.env.TZ;
  if (!zone) throw new Error("TZ is required");
  runZone(zone);
  console.log(`merge-tests: ${zone} passed`);
} else {
  testLabels();
  testMergeBasics();
  testPricingAndModels();
  testSummaryAndStats();
  testRemoteUsageWindowPreference();
  for (const tz of Object.keys(ZONE_FIXTURES)) {
    const result = spawnSync(process.execPath, [script, "--zone"], {
      cwd: root,
      env: { ...process.env, TZ: tz },
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(`${tz} failed: ${result.error?.message ?? result.stderr ?? result.stdout}`);
    process.stdout.write(result.stdout);
  }
  for (const tz of [
    "Asia/Shanghai",
    "Europe/Paris",
    "America/New_York",
    "Asia/Kolkata",
  ]) {
    const result = spawnSync(process.execPath, [script, "--remote-hours"], {
      cwd: root,
      env: { ...process.env, TZ: tz },
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(`${tz} remote-hours failed: ${result.error?.message ?? result.stderr ?? result.stdout}`);
    process.stdout.write(result.stdout);
  }
  for (const tz of [
    "America/New_York",
    "America/Santiago",
    "America/Havana",
    "Asia/Shanghai",
  ]) {
    const result = spawnSync(process.execPath, [script, "--range-tests"], {
      cwd: root,
      env: { ...process.env, TZ: tz },
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(`${tz} range-tests failed: ${result.error?.message ?? result.stderr ?? result.stdout}`);
    process.stdout.write(result.stdout);
  }
  console.log("merge-tests: common passed");
}
