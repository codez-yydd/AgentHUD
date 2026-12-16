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

function loadMerge() {
  const { outputFiles } = buildSync({
    absWorkingDir: root,
    entryPoints: ["src/merge.ts"],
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

const {
  mergeByModel,
  mergeStats,
  mergeTrend,
  mergeTrendSources,
  msToLocalLabel,
  remoteTrendToLocal,
} = loadMerge();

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

if (process.argv.includes("--zone")) {
  const zone = process.env.TZ;
  if (!zone) throw new Error("TZ is required");
  runZone(zone);
  console.log(`merge-tests: ${zone} passed`);
} else {
  testLabels();
  testMergeBasics();
  testPricingAndModels();
  testSummaryAndStats();
  for (const tz of Object.keys(ZONE_FIXTURES)) {
    const result = spawnSync(process.execPath, [script, "--zone"], {
      cwd: root,
      env: { ...process.env, TZ: tz },
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(`${tz} failed: ${result.error?.message ?? result.stderr ?? result.stdout}`);
    process.stdout.write(result.stdout);
  }
  console.log("merge-tests: common passed");
}
