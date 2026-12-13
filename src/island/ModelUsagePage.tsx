/**
 * 灵动岛「用量」页（多视图版）：顶部统计带 + 总览 / 明细 / 时段三视图。
 * 按当前设备范围展示 7 个请求来源的模型用量明细；数据契约见 types.ts
 * （与 src-tauri/src/request_logs.rs 的 camelCase 序列化对齐）。
 *
 * 硬性约束：柱状图 / 热力图 / 排行条 / 占比条 / 构成条全部静态（严禁常驻动效），
 * 加载占位只用随状态出现消失的 .skeleton-line；数值列右对齐 + tabular-nums；
 * 文字全部随 --fs-scale 缩放；不硬编码色值（来源色走 agentColor，其余走岛内色板变量）。
 */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { displayModelName } from "../modelName";
import { codexModeLabel, summarizeCodexModes } from "../codexUsage";
import { ChartHint } from "./overlays";
import type {
  ModelUsageGroupRow,
  ModelUsageOverview,
  ModelUsageRange,
  ModelUsageRow,
  ModelUsageSourceRow,
  ModelUsageTrendBucket,
} from "./types";
import {
  EmptyState,
  Icon,
  SectionHead,
  agentColor,
  agentLabel,
  fmtClock,
  fmtTokens,
} from "./ui";

type UsageView = "overview" | "detail" | "daily";
type DetailDim = "models" | "sources" | "projects" | "sessions";
type TrendMetric = "tokens" | "requests" | "cost";
type ChartType = "bar" | "heat";
type DetailSortKey =
  | "requests"
  | "input"
  | "output"
  | "cache"
  | "total"
  | "cost"
  | "activeDays"
  | "lastSeen"
  | "modelsCount";

const RANGE_OPTIONS: { key: ModelUsageRange; label: string }[] = [
  { key: "today", label: "今日" },
  { key: "7d", label: "近 7 天" },
  { key: "30d", label: "近 30 天" },
  { key: "all", label: "全部" },
];

const VIEW_OPTIONS: { key: UsageView; label: string }[] = [
  { key: "overview", label: "总览" },
  { key: "detail", label: "明细" },
  { key: "daily", label: "时段" },
];

const DETAIL_DIMS: { key: DetailDim; label: string }[] = [
  { key: "models", label: "模型" },
  { key: "sources", label: "来源" },
  { key: "projects", label: "项目" },
  { key: "sessions", label: "会话" },
];

const TREND_METRICS: { key: TrendMetric; label: string }[] = [
  { key: "tokens", label: "Token" },
  { key: "requests", label: "请求" },
  { key: "cost", label: "花费" },
];

const CHART_TYPES: { key: ChartType; label: string }[] = [
  { key: "bar", label: "柱状" },
  { key: "heat", label: "热力" },
];

const DETAIL_COLUMNS: Record<DetailDim, { key: DetailSortKey; label: string }[]> = {
  models: [
    { key: "requests", label: "请求" },
    { key: "input", label: "输入" },
    { key: "output", label: "输出" },
    { key: "cache", label: "缓存" },
    { key: "total", label: "合计" },
    { key: "cost", label: "花费" },
  ],
  sources: [
    { key: "requests", label: "请求" },
    { key: "input", label: "输入" },
    { key: "output", label: "输出" },
    { key: "cache", label: "缓存" },
    { key: "total", label: "合计" },
    { key: "cost", label: "花费" },
    { key: "activeDays", label: "活跃天数" },
  ],
  projects: [
    { key: "requests", label: "请求" },
    { key: "input", label: "输入" },
    { key: "output", label: "输出" },
    { key: "cache", label: "缓存" },
    { key: "total", label: "合计" },
    { key: "cost", label: "花费" },
    { key: "lastSeen", label: "最近使用" },
  ],
  sessions: [
    { key: "modelsCount", label: "模型数" },
    { key: "requests", label: "请求" },
    { key: "input", label: "输入" },
    { key: "output", label: "输出" },
    { key: "total", label: "合计" },
    { key: "cost", label: "花费" },
    { key: "lastSeen", label: "最近使用" },
  ],
};

/** 来源简称（彩色文字小标签 .usage-tag 用） */
const SOURCE_TAGS: Record<string, string> = {
  zcode: "ZCode",
  codex: "Codex",
  claude: "Claude",
  kimi: "Kimi",
  dsh: "DeepSeek",
  opencode: "OpenCode",
  minimaxcode: "MiniMax",
};

/** token 构成条四段：全部取自岛内色板既有变量，禁止硬编码色值。 */
const COMPOSE_SEGMENTS: { key: "input" | "output" | "read" | "write"; label: string; color: string }[] = [
  { key: "input", label: "输入", color: "var(--accent)" },
  { key: "output", label: "输出", color: "var(--ok)" },
  { key: "read", label: "缓存读", color: "var(--warn)" },
  { key: "write", label: "缓存写", color: "var(--muted)" },
];

const HEAT_TICKS = ["00:00", "06:00", "12:00", "18:00", "23:00"];
const HEAT_ALPHAS = [0.28, 0.5, 0.74, 0.96] as const;

function rangeLabel(range: string): string {
  return RANGE_OPTIONS.find((item) => item.key === range)?.label ?? "今日";
}

function sourceTag(source: string): string {
  return SOURCE_TAGS[source] ?? agentLabel(source);
}

function fmtPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  return `${(ratio * 100).toFixed(1)}%`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function todayLocalKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 项目路径取末段展示（会话 subtitle 用）；完整路径留给 title */
function pathBaseName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return path.trim();
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : trimmed;
}

/** 紧凑计数：< 1 万带千分位，≥ 1 万显示「1.2万」；完整值放 title */
function fmtCompactCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 100_000_000) return `${(value / 100_000_000).toFixed(1)}亿`;
  if (abs >= 10_000) return `${(value / 10_000).toFixed(1)}万`;
  return Math.round(value).toLocaleString("zh-CN");
}

/** 紧凑花费：< 1 万保留 1–2 位小数，≥ 1 万显示「¥1.23万」 */
function fmtCompactMoney(value: number, symbol: string): string {
  if (!Number.isFinite(value) || value <= 0) return `${symbol}0.00`;
  const abs = Math.abs(value);
  if (abs >= 100_000_000) return `${symbol}${(value / 100_000_000).toFixed(2)}亿`;
  if (abs >= 10_000) return `${symbol}${(value / 10_000).toFixed(2)}万`;
  return `${symbol}${value.toFixed(abs >= 100 ? 1 : 2)}`;
}

/** 汇总完整金额 */
function fmtFullMoney(value: number, symbol: string): string {
  return `${symbol}${value.toFixed(2)}`;
}

function fmtRequestsFull(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  return Math.round(count).toLocaleString("zh-CN");
}

function fmtTokensZero(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  return fmtTokens(value);
}

/** 耗时 / 首字的短格式 */
function fmtMs(value: number | null): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  if (value >= 60_000) return `${(value / 60_000).toFixed(1)}min`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}s`;
  return `${Math.round(value)}ms`;
}

/** 首次 / 最近使用：今日档只显示时间，跨天档带日期 */
function fmtSeen(ts: number, crossDay: boolean): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return crossDay ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}` : time;
}

/** 环比小字：+12% / −3%；上一周期缺失或为 0 显示「—」 */
function fmtDelta(cur: number, prev: number | null | undefined): string {
  if (prev == null || prev <= 0 || cur <= 0) return "—";
  const pct = ((cur - prev) / prev) * 100;
  if (!Number.isFinite(pct)) return "—";
  const rounded = Math.round(pct);
  if (rounded === 0) return "+0%";
  return rounded > 0 ? `+${rounded}%` : `−${Math.abs(rounded)}%`;
}

function fmtMetricValue(value: number, metric: TrendMetric, symbol: string): string {
  if (metric === "requests") return fmtCompactCount(value);
  if (metric === "cost") return fmtCompactMoney(value, symbol);
  return fmtTokensZero(value);
}

function trendBucketValue(bucket: ModelUsageTrendBucket, metric: TrendMetric, isUsd: boolean): number {
  if (metric === "requests") return bucket.requests;
  if (metric === "cost") return isUsd ? bucket.costUsd : bucket.costCny;
  return bucket.totalTokens;
}

function rowCost(row: { costUsd: number; costCny: number }, isUsd: boolean): number {
  return isUsd ? row.costUsd : row.costCny;
}

function heatCellBg(value: number, max: number): string {
  if (value <= 0 || max <= 0) return "var(--ring-track)";
  const ratio = value / max;
  const alpha =
    ratio > 0.75
      ? HEAT_ALPHAS[3]
      : ratio > 0.5
        ? HEAT_ALPHAS[2]
        : ratio > 0.25
          ? HEAT_ALPHAS[1]
          : HEAT_ALPHAS[0];
  return `rgba(var(--accent-rgb), ${alpha})`;
}

function heatDayLabel(day: string, todayKey: string): string {
  if (day === todayKey) return "今天";
  const parts = day.split("-");
  return parts.length === 3 ? `${parts[1]}-${parts[2]}` : day;
}

function defaultSortForDim(dim: DetailDim): DetailSortKey {
  return dim === "sessions" ? "lastSeen" : "total";
}

function getDetailSortValue(
  item: ModelUsageRow | ModelUsageSourceRow | ModelUsageGroupRow,
  key: DetailSortKey,
  isUsd: boolean
): number {
  switch (key) {
    case "requests":
      return item.requests;
    case "input":
      return item.inputTokens;
    case "output":
      return item.outputTokens;
    case "cache":
      return item.cacheReadTokens + item.cacheWriteTokens;
    case "total":
      return item.totalTokens;
    case "cost":
      return rowCost(item, isUsd);
    case "activeDays":
      return "activeDays" in item ? item.activeDays : 0;
    case "lastSeen":
      return "lastSeenMs" in item ? item.lastSeenMs : 0;
    case "modelsCount":
      return "modelsCount" in item ? item.modelsCount : 0;
  }
}

export function ModelUsagePage({
  data,
  range,
  loading,
  previewing = false,
  error,
  device,
  deviceLabel,
  onRangeChange,
  onRefresh,
}: {
  data: ModelUsageOverview | null;
  range: ModelUsageRange;
  loading: boolean;
  previewing?: boolean;
  error: string | null;
  device: string;
  deviceLabel: string;
  onRangeChange: (next: ModelUsageRange) => void;
  onRefresh: () => void;
}) {
  const [view, setView] = useState<UsageView>("overview");
  const [detailDim, setDetailDim] = useState<DetailDim>("models");
  const [trendMetric, setTrendMetric] = useState<TrendMetric>("tokens");
  const [chartType, setChartType] = useState<ChartType>("bar");
  const [trendCursor, setTrendCursor] = useState<{ fromMs: number; anchor: HTMLElement } | null>(null);
  const trendHintId = useId();
  const [sortBy, setSortBy] = useState<DetailSortKey>("total");
  const [sortDesc, setSortDesc] = useState(true);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const detailRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollKeyRef = useRef<string | null>(null);

  const isUsd = (data?.currency ?? "cny").toLowerCase() === "usd";
  const currencySymbol = isUsd ? "$" : "¥";

  // 激活档读 data.range（后端归一后的回显），首帧无数据时回落本地 state
  const activeRange: ModelUsageRange = RANGE_OPTIONS.some((item) => item.key === data?.range)
    ? (data?.range as ModelUsageRange)
    : range;
  const crossDay = activeRange !== "today";

  const hasHeat = Boolean(data?.heat && data.heat.days.length > 0 && data.heat.cols > 0);
  const effectiveChartType: ChartType = chartType === "heat" && hasHeat ? "heat" : "bar";

  // 确保当前排序列属于当前明细维度
  const activeDetailColumns = DETAIL_COLUMNS[detailDim];
  const effectiveSortBy: DetailSortKey = activeDetailColumns.some((c) => c.key === sortBy)
    ? sortBy
    : defaultSortForDim(detailDim);

  const handleSelectDim = (nextDim: DetailDim) => {
    setDetailDim(nextDim);
    setExpandedKey(null);
    if (!DETAIL_COLUMNS[nextDim].some((c) => c.key === sortBy)) {
      setSortBy(defaultSortForDim(nextDim));
      setSortDesc(true);
    }
  };

  const handleSortClick = (key: DetailSortKey) => {
    if (effectiveSortBy === key) {
      setSortDesc((prev) => !prev);
    } else {
      setSortBy(key);
      setSortDesc(true);
    }
  };

  // ===== 标题 hint =====
  const generatedAt = data?.generatedAt ?? 0;
  const modelsCount = data?.summary?.modelsCount;
  const sourcesCount = data?.summary?.sourcesCount;
  const streakDays = data?.summary?.streakDays ?? 0;
  const remoteFailed = data?.failedSources.includes("remote") ?? false;
  const scopeLabel = previewing || (device === "all" && remoteFailed) ? "本机" : deviceLabel;
  const usageEmpty = `${rangeLabel(activeRange)}${scopeLabel}暂无模型用量记录`;
  const countsHint =
    typeof modelsCount === "number" &&
    Number.isFinite(modelsCount) &&
    typeof sourcesCount === "number" &&
    Number.isFinite(sourcesCount)
      ? `${modelsCount} 个模型 · ${sourcesCount} 个来源 · ${
          streakDays > 0 ? `连续${data?.summary.streakLowerBound ? "至少" : ""} ${streakDays} 天 · ` : ""
        }`
      : "";
  let hint: string;
  if (previewing) {
    hint = "本机数据 · 正在合并其他设备…";
  } else if (error && data) {
    hint = `${rangeLabel(activeRange)} · 加载失败 · ${fmtClock(generatedAt)} 数据`;
  } else if (data?.failedSources.some((source) => source !== "remote")) {
    hint = `${rangeLabel(activeRange)} · 部分来源读取失败 · ${fmtClock(generatedAt)} 更新`;
  } else if (loading && data) {
    hint = `${countsHint}加载中…`;
  } else if (data?.generatedAt) {
    hint = `${countsHint}${fmtClock(generatedAt)} 更新`;
  } else {
    hint = rangeLabel(activeRange);
  }

  // ===== 顶部统计带 =====
  const summary = data?.summary;
  const codexModes = data?.codexModes;
  const codexModeView = codexModes && (codexModes.requests > 0 || codexModes.totalTokens > 0)
    ? summarizeCodexModes(codexModes.modes, codexModes.requests, codexModes.totalTokens)
    : null;
  const prev = data?.prevSummary ?? null;
  const summaryCost = summary ? (isUsd ? summary.costUsd : summary.costCny) : 0;
  const prevCost = prev ? (isUsd ? prev.costUsd : prev.costCny) : null;
  const failedDenominator =
    summary && summary.totalRequests > 0 ? summary.totalRequests : summary?.requests ?? 0;
  const failedRatio =
    summary && failedDenominator > 0 ? summary.failedRequests / failedDenominator : null;

  // ===== 趋势桶（今日过滤未来小时） =====
  const visibleBuckets = useMemo(() => {
    const now = Date.now();
    const list = data?.trend?.buckets ?? [];
    if (data?.trend?.bucket === "hour" || activeRange === "today") {
      return list.filter((bucket) => bucket.fromMs <= now);
    }
    return list;
  }, [data?.trend?.buckets, data?.trend?.bucket, activeRange]);

  const trendMax = useMemo(() => {
    let max = 0;
    for (const bucket of visibleBuckets) {
      const value = trendBucketValue(bucket, trendMetric, isUsd);
      if (value > max) max = value;
    }
    return max;
  }, [visibleBuckets, trendMetric, isUsd]);

  const trendPeak = useMemo(() => {
    let peak: ModelUsageTrendBucket | null = null;
    let peakValue = 0;
    for (const bucket of visibleBuckets) {
      const value = trendBucketValue(bucket, trendMetric, isUsd);
      if (value > peakValue) {
        peakValue = value;
        peak = bucket;
      }
    }
    if (!peak || peakValue <= 0) return null;
    return {
      label: peak.label,
      valueText: fmtMetricValue(peakValue, trendMetric, currencySymbol),
    };
  }, [visibleBuckets, trendMetric, isUsd, currencySymbol]);

  const activeBucket = visibleBuckets.find((bucket) => bucket.fromMs === trendCursor?.fromMs);
  function formatTrendValue(value: number) {
    if (trendMetric === "cost") return fmtFullMoney(value, currencySymbol);
    return `${fmtRequestsFull(value)} ${trendMetric === "requests" ? "次" : "Token"}`;
  }
  const trendHintRows = activeBucket
    ? [
        ...(trendMetric === "cost" ? [] : activeBucket.bySource
          .map((item) => ({
            label: sourceTag(item.source),
            color: agentColor(item.source),
            value: trendMetric === "requests" ? item.requests : item.totalTokens,
          }))
          .filter((item) => item.value > 0)
          .map((item) => ({ ...item, value: formatTrendValue(item.value) }))),
        { label: "合计", value: formatTrendValue(trendBucketValue(activeBucket, trendMetric, isUsd)) },
      ]
    : [];

  // 柱状图图例：按来源占比降序，最多 5 项，多余计入 +N
  const legendData = useMemo(() => {
    const sources = data?.bySource ?? [];
    const items = sources
      .map((s) => ({
        source: s.source,
        value:
          trendMetric === "requests"
            ? s.requests
            : trendMetric === "cost"
              ? rowCost(s, isUsd)
              : s.totalTokens,
      }))
      .filter((s) => s.value > 0)
      .sort((a, b) => b.value - a.value);
    const total = items.reduce((sum, item) => sum + item.value, 0);
    return {
      visible: items.slice(0, 5).map((item) => ({
        ...item,
        share: total > 0 ? item.value / total : 0,
      })),
      extraCount: Math.max(0, items.length - 5),
    };
  }, [data?.bySource, trendMetric, isUsd]);

  // ===== 时段热力图统计 =====
  const todayKey = todayLocalKey();
  const heatStats = useMemo(() => {
    const heat = data?.heat;
    if (!heat || heat.days.length === 0 || heat.cols <= 0) {
      return { max: 0, peak: null as null | { dayLabel: string; hourLabel: string; value: number } };
    }
    let max = 0;
    let peakRow = 0;
    let peakCol = 0;
    for (let r = 0; r < heat.days.length; r++) {
      for (let c = 0; c < heat.cols; c++) {
        const val = heat.tokens[r * heat.cols + c] ?? 0;
        if (val > max) {
          max = val;
          peakRow = r;
          peakCol = c;
        }
      }
    }
    if (max <= 0) return { max: 0, peak: null };
    return {
      max,
      peak: {
        dayLabel: heatDayLabel(heat.days[peakRow], todayKey),
        hourLabel: `${pad2(peakCol)}:00`,
        value: max,
      },
    };
  }, [data?.heat, todayKey]);

  // ===== 总览排行：按模型 Top 5（跟随 trendMetric）=====
  const topModels = useMemo(() => {
    const list = data?.models ?? [];
    const metricOf = (row: ModelUsageRow) =>
      trendMetric === "requests"
        ? row.requests
        : trendMetric === "cost"
          ? rowCost(row, isUsd)
          : row.totalTokens;
    const total = list.reduce((sum, row) => sum + metricOf(row), 0);
    const ranked = [...list]
      .sort((a, b) => metricOf(b) - metricOf(a) || b.totalTokens - a.totalTokens)
      .slice(0, 5);
    const maxVal = ranked.length > 0 ? metricOf(ranked[0]) : 0;
    return { rows: ranked, total, maxVal, metricOf };
  }, [data?.models, trendMetric, isUsd]);

  // ===== 明细排序数据 =====
  const sortedModels = useMemo(() => {
    const list = [...(data?.models ?? [])];
    const dir = sortDesc ? -1 : 1;
    list.sort((a, b) => {
      const diff =
        getDetailSortValue(a, effectiveSortBy, isUsd) -
        getDetailSortValue(b, effectiveSortBy, isUsd);
      if (diff !== 0) return diff * dir;
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      return a.modelId.localeCompare(b.modelId);
    });
    return list;
  }, [data?.models, effectiveSortBy, sortDesc, isUsd]);

  const sortedSources = useMemo(() => {
    const list = [...(data?.bySource ?? [])];
    const dir = sortDesc ? -1 : 1;
    list.sort((a, b) => {
      const diff =
        getDetailSortValue(a, effectiveSortBy, isUsd) -
        getDetailSortValue(b, effectiveSortBy, isUsd);
      if (diff !== 0) return diff * dir;
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      return a.source.localeCompare(b.source);
    });
    return list;
  }, [data?.bySource, effectiveSortBy, sortDesc, isUsd]);

  const sortedProjects = useMemo(() => {
    const list = [...(data?.projects?.rows ?? [])];
    const dir = sortDesc ? -1 : 1;
    list.sort((a, b) => {
      const diff =
        getDetailSortValue(a, effectiveSortBy, isUsd) -
        getDetailSortValue(b, effectiveSortBy, isUsd);
      if (diff !== 0) return diff * dir;
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      return a.key.localeCompare(b.key);
    });
    return list;
  }, [data?.projects?.rows, effectiveSortBy, sortDesc, isUsd]);

  const sortedSessions = useMemo(() => {
    const list = [...(data?.sessions?.rows ?? [])];
    const dir = sortDesc ? -1 : 1;
    list.sort((a, b) => {
      const diff =
        getDetailSortValue(a, effectiveSortBy, isUsd) -
        getDetailSortValue(b, effectiveSortBy, isUsd);
      if (diff !== 0) return diff * dir;
      if (b.lastSeenMs !== a.lastSeenMs) return b.lastSeenMs - a.lastSeenMs;
      return a.key.localeCompare(b.key);
    });
    return list;
  }, [data?.sessions?.rows, effectiveSortBy, sortDesc, isUsd]);

  // 行底占比条基准：时间戳列排序时改用 totalTokens 计算占比，其余列跟随排序列
  const barMetricKey: DetailSortKey = effectiveSortBy === "lastSeen" ? "total" : effectiveSortBy;

  const maxModelBar = useMemo(
    () => sortedModels.reduce((m, r) => Math.max(m, getDetailSortValue(r, barMetricKey, isUsd)), 0),
    [sortedModels, barMetricKey, isUsd]
  );
  const maxSourceBar = useMemo(
    () => sortedSources.reduce((m, r) => Math.max(m, getDetailSortValue(r, barMetricKey, isUsd)), 0),
    [sortedSources, barMetricKey, isUsd]
  );
  const maxProjectBar = useMemo(
    () =>
      sortedProjects.reduce((m, r) => Math.max(m, getDetailSortValue(r, barMetricKey, isUsd)), 0),
    [sortedProjects, barMetricKey, isUsd]
  );
  const maxSessionBar = useMemo(
    () =>
      sortedSessions.reduce((m, r) => Math.max(m, getDetailSortValue(r, barMetricKey, isUsd)), 0),
    [sortedSessions, barMetricKey, isUsd]
  );

  // ===== 时段视图数据（过滤全 0 桶，最新在最上）=====
  const dailyRows = useMemo(
    () => visibleBuckets.filter((b) => b.requests > 0 || b.totalTokens > 0).reverse(),
    [visibleBuckets]
  );
  const dailyMaxTokens = useMemo(
    () => dailyRows.reduce((m, b) => Math.max(m, b.totalTokens), 0),
    [dailyRows]
  );
  const dailyTotals = useMemo(() => {
    let requests = 0;
    let input = 0;
    let output = 0;
    let cache = 0;
    let total = 0;
    let cost = 0;
    for (const b of dailyRows) {
      requests += b.requests;
      input += b.inputTokens ?? 0;
      output += b.outputTokens ?? 0;
      cache += (b.cacheReadTokens ?? 0) + (b.cacheWriteTokens ?? 0);
      total += b.totalTokens;
      cost += rowCost(b, isUsd);
    }
    return { requests, input, output, cache, total, cost };
  }, [dailyRows, isUsd]);

  const dailyGranularityText =
    activeRange === "today"
      ? `按小时 · ${dailyRows.length} 个时段`
      : activeRange === "all"
        ? `按月 · ${dailyRows.length} 个月`
        : `按日 · ${dailyRows.length} 天`;

  const activeDetailCount =
    detailDim === "models"
      ? sortedModels.length
      : detailDim === "sources"
        ? sortedSources.length
        : detailDim === "projects"
          ? sortedProjects.length
          : sortedSessions.length;

  const totalModelsCount = data?.models?.length ?? 0;

  const hasRows =
    (data?.models?.length ?? 0) > 0 ||
    (data?.bySource?.length ?? 0) > 0 ||
    (data?.projects?.rows?.length ?? 0) > 0;

  /** 展开模型行时把明细滚进可视区（一次性单帧 rAF，非常驻循环） */
  const toggleModelRow = (rowKey: string, detailId: string) => {
    const next = expandedKey === rowKey ? null : rowKey;
    setExpandedKey(next);
    if (next) {
      window.requestAnimationFrame(() => {
        detailRef.current
          ?.querySelector(`#${CSS.escape(detailId)}`)
          ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
      });
    }
  };

  /** 总览「按模型」点击跳转至明细模型维度并展开对应行 */
  const jumpToModelDetail = (row: ModelUsageRow) => {
    const rowKey = `${row.source}::${row.modelId}`;
    pendingScrollKeyRef.current = rowKey;
    setView("detail");
    setDetailDim("models");
    setExpandedKey(rowKey);
    if (!DETAIL_COLUMNS.models.some((c) => c.key === sortBy)) {
      setSortBy("total");
      setSortDesc(true);
    }
  };

  /** 从总览跳转至明细并展开模型行后，在渲染完成时一次性滚入可视区 */
  useEffect(() => {
    if (view !== "detail" || detailDim !== "models") return;
    const targetKey = pendingScrollKeyRef.current;
    if (!targetKey || expandedKey !== targetKey) return;
    pendingScrollKeyRef.current = null;
    const rafId = window.requestAnimationFrame(() => {
      const container = detailRef.current;
      if (!container) return;
      const items = container.querySelectorAll<HTMLElement>("[data-model-key]");
      for (const el of items) {
        if (el.dataset.modelKey === targetKey) {
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
          break;
        }
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [view, detailDim, expandedKey]);

  const refreshing = loading && Boolean(data);

  return (
    <div className="page usage-page">
      <SectionHead
        hint={hint}
        action={
          <div className="head-actions">
            <div className="tool-seg" role="group" aria-label="时间范围">
              {RANGE_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={activeRange === opt.key}
                  className={[
                    activeRange === opt.key ? "active" : "",
                    opt.key === range && range !== activeRange && loading ? "is-pending" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  onClick={() => onRangeChange(opt.key)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {error && data ? (
              <button type="button" className="mini-text-btn" onClick={onRefresh}>
                重试
              </button>
            ) : null}
            <button
              type="button"
              className={`mini-icon-btn ${loading ? "spinning" : ""}`}
              title="刷新用量"
              aria-label="刷新用量"
              disabled={loading}
              onClick={onRefresh}
            >
              <Icon name="refresh" size={12} />
            </button>
          </div>
        }
      />

      {remoteFailed && device === "all" && (
        <div className="usage-request-warning" role="status">同步服务用量读取失败，当前仅显示本机数据</div>
      )}

      {!data && !error ? (
        <div className="usage-loading" aria-busy="true">
          <div className="usage-skeleton-block">
            <div className="skeleton-line w50" />
            <div className="skeleton-line w80" />
          </div>
          <div className="usage-list">
            {[0, 1, 2, 3, 4, 5].map((index) => (
              <div className="usage-skeleton-row" key={index}>
                <div className="skeleton-line w60" />
              </div>
            ))}
          </div>
        </div>
      ) : error && !data ? (
        <EmptyState
          icon="gauge"
          title="加载模型用量失败"
          hint={error}
          action={
            <button type="button" className="tool-btn primary" onClick={onRefresh}>
              重试
            </button>
          }
        />
      ) : !hasRows ? (
        <EmptyState icon="gauge" title={remoteFailed && device !== "all" ? "所选设备用量读取失败" : usageEmpty} />
      ) : (
        <>
          {/* 顶部统计带：大数值在上，小号标签 + 环比在下，项间细线分隔 */}
          <div className={`usage-stats ${refreshing ? "is-refreshing" : ""}`}>
            <div className="usage-stat">
              <span className="usage-stat-value" title={fmtFullMoney(summaryCost, currencySymbol)}>
                {fmtFullMoney(summaryCost, currencySymbol)}
              </span>
              <div className="usage-stat-bottom">
                <span className="usage-stat-label">花费</span>
                {prev ? (
                  <span className="usage-stat-delta" title="与上一周期对比">
                    {fmtDelta(summaryCost, prevCost)}
                  </span>
                ) : null}
              </div>
            </div>
            <div className="usage-stat">
              <span className="usage-stat-value" title={fmtRequestsFull(summary?.requests ?? 0)}>
                {fmtCompactCount(summary?.requests ?? 0)}
              </span>
              <div className="usage-stat-bottom">
                <span className="usage-stat-label">请求</span>
                {prev ? (
                  <span className="usage-stat-delta" title="与上一周期对比">
                    {fmtDelta(summary?.requests ?? 0, prev.requests)}
                  </span>
                ) : null}
              </div>
            </div>
            <div className="usage-stat">
              <span className="usage-stat-value" title={fmtRequestsFull(summary?.totalTokens ?? 0)}>
                {fmtTokensZero(summary?.totalTokens ?? 0)}
              </span>
              <div className="usage-stat-bottom">
                <span className="usage-stat-label">Token</span>
                {prev ? (
                  <span className="usage-stat-delta" title="与上一周期对比">
                    {fmtDelta(summary?.totalTokens ?? 0, prev.totalTokens)}
                  </span>
                ) : null}
              </div>
            </div>
            <div className="usage-stat">
              <span className="usage-stat-value">{fmtPercent(summary?.cacheHitRate ?? null)}</span>
              <div className="usage-stat-bottom">
                <span className="usage-stat-label">缓存命中</span>
              </div>
            </div>
            <div className="usage-stat">
              <span
                className="usage-stat-value"
                style={
                  summary && summary.failedRequests > 0 ? { color: "var(--low)" } : undefined
                }
                title={
                  summary && summary.failedRequests > 0
                    ? `${fmtRequestsFull(summary.failedRequests)} 次失败`
                    : undefined
                }
              >
                {summary && summary.failedRequests > 0
                  ? `${fmtCompactCount(summary.failedRequests)} · ${
                      failedRatio == null ? "—" : `${(failedRatio * 100).toFixed(1)}%`
                    }`
                  : "0"}
              </span>
              <div className="usage-stat-bottom">
                <span className="usage-stat-label">失败</span>
              </div>
            </div>
          </div>

          {codexModeView && (
            <details className="usage-codex-modes">
              <summary>
                Codex 请求模式
                <span>Fast {fmtTokensZero(codexModes?.modes.fast?.total_tokens ?? 0)} Token</span>
              </summary>
              <dl>
                {codexModeView.modes.map((row) => (
                  <div key={row.mode}>
                    <dt>{codexModeLabel(row.mode)}</dt>
                    <dd>{fmtRequestsFull(row.requests)} 次 · {fmtTokensZero(row.tokens)} Token</dd>
                  </div>
                ))}
              </dl>
              {codexModeView.unclassified && (
                <p className="usage-codex-modes__note">
                  另有 {fmtRequestsFull(codexModeView.unclassified.requests)} 次请求缺少模式证据 · {fmtTokensZero(codexModeView.unclassified.tokens)} Token
                </p>
              )}
            </details>
          )}

          {/* 视图页签行（固定）：左 [总览 | 明细 | 时段]，右 当前视图控制项 */}
          <div className="usage-viewbar">
            <div className="tool-seg usage-view-seg" role="group" aria-label="用量视图">
              {VIEW_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={view === opt.key}
                  className={view === opt.key ? "active" : ""}
                  onClick={() => setView(opt.key)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {view === "overview" ? (
              <div className="tool-seg usage-metric-seg" role="group" aria-label="趋势指标">
                {TREND_METRICS.map((metric) => (
                  <button
                    key={metric.key}
                    type="button"
                    aria-pressed={trendMetric === metric.key}
                    className={trendMetric === metric.key ? "active" : ""}
                    onClick={() => setTrendMetric(metric.key)}
                  >
                    {metric.label}
                  </button>
                ))}
              </div>
            ) : view === "detail" ? (
              <div className="tool-seg usage-metric-seg" role="group" aria-label="明细维度">
                {DETAIL_DIMS.map((dim) => (
                  <button
                    key={dim.key}
                    type="button"
                    aria-pressed={detailDim === dim.key}
                    className={detailDim === dim.key ? "active" : ""}
                    onClick={() => handleSelectDim(dim.key)}
                  >
                    {dim.label}
                  </button>
                ))}
              </div>
            ) : (
              <span className="usage-viewbar-note">{dailyGranularityText}</span>
            )}
          </div>

          {/* ================= 视图一：总览 ================= */}
          {view === "overview" ? (
            <div className={`usage-overview ${refreshing ? "is-refreshing" : ""}`}>
              {/* 图区块：柱状 / 热力 */}
              <div className="usage-chart-block">
                <div className="usage-sec-head">
                  <span className="usage-sec-title">
                    {effectiveChartType === "heat"
                      ? `时段分布（按 Token）${
                          heatStats.peak
                            ? ` · 峰值 ${heatStats.peak.dayLabel} ${heatStats.peak.hourLabel} ${fmtTokens(heatStats.peak.value)}`
                            : ""
                        }`
                      : `趋势${trendPeak ? ` · 峰值 ${trendPeak.label} ${trendPeak.valueText}` : ""}`}
                  </span>
                  {hasHeat ? (
                    <div className="usage-sec-controls">
                      <div className="tool-seg usage-metric-seg" role="group" aria-label="图表类型">
                        {CHART_TYPES.map((ct) => (
                          <button
                            key={ct.key}
                            type="button"
                            aria-pressed={effectiveChartType === ct.key}
                            className={effectiveChartType === ct.key ? "active" : ""}
                            onClick={() => setChartType(ct.key)}
                          >
                            {ct.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>

                {effectiveChartType === "heat" && data?.heat ? (
                  <div className="usage-heat" role="img" aria-label="按本地日期与小时的 Token 时段分布热力图">
                    <div className="usage-heat-rows">
                      {data.heat.days.map((day, rowIdx) => {
                        const cols = data.heat!.cols;
                        const isSingle = data.heat!.days.length === 1;
                        return (
                          <div className="usage-heat-row" key={day}>
                            <span className="usage-heat-day" title={day}>
                              {heatDayLabel(day, todayKey)}
                            </span>
                            <div className="usage-heat-cells">
                              {Array.from({ length: cols }, (_, hour) => {
                                const val = data.heat!.tokens[rowIdx * cols + hour] ?? 0;
                                return (
                                  <span
                                    key={hour}
                                    className={`usage-heat-cell ${isSingle ? "is-single" : ""}`}
                                    style={{ background: heatCellBg(val, heatStats.max) }}
                                    title={`${day} ${pad2(hour)}:00 · ${fmtRequestsFull(val)} Token`}
                                  />
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <div className="usage-heat-ticks">
                      <span className="usage-heat-day-spacer" aria-hidden="true" />
                      <div className="usage-heat-tick-row">
                        {HEAT_TICKS.map((tick) => (
                          <span key={tick}>{tick}</span>
                        ))}
                      </div>
                      <div className="usage-heat-scale" aria-hidden="true">
                        <span>少</span>
                        {HEAT_ALPHAS.map((alpha) => (
                          <i key={alpha} style={{ background: `rgba(var(--accent-rgb), ${alpha})` }} />
                        ))}
                        <span>多</span>
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    <div
                      className="usage-trend-bars"
                      role="group"
                      tabIndex={visibleBuckets.length > 0 ? 0 : undefined}
                      aria-label={`按${trendMetric === "cost" ? "花费" : trendMetric === "requests" ? "请求数" : "Token 数"}的趋势，按左右方向键查看时段`}
                      aria-describedby={activeBucket ? trendHintId : undefined}
                      data-island-chart
                      data-no-dblclick
                      onPointerLeave={(event) => { if (event.pointerType !== "touch") setTrendCursor(null); }}
                      onBlur={() => setTrendCursor(null)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          setTrendCursor(null);
                          return;
                        }
                        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                        const current = visibleBuckets.findIndex((bucket) => bucket.fromMs === trendCursor?.fromMs);
                        const step = event.key === "ArrowLeft" ? -1 : 1;
                        const index = current < 0 ? (step < 0 ? visibleBuckets.length - 1 : 0)
                          : Math.min(visibleBuckets.length - 1, Math.max(0, current + step));
                        const anchor = event.currentTarget.children[index];
                        if (!(anchor instanceof HTMLElement)) return;
                        event.preventDefault();
                        setTrendCursor({ fromMs: visibleBuckets[index].fromMs, anchor });
                      }}
                    >
                      {visibleBuckets.map((bucket) => {
                        const value = trendBucketValue(bucket, trendMetric, isUsd);
                        const height =
                          trendMax > 0 ? Math.max(0, Math.min(100, (value / trendMax) * 100)) : 0;
                        let accumulated = 0;
                        return (
                          <div
                            className={`usage-trend-col${activeBucket === bucket ? " is-highlighted" : ""}`}
                            key={bucket.fromMs}
                            onPointerEnter={(event) => {
                              if (event.pointerType !== "touch") {
                                setTrendCursor({ fromMs: bucket.fromMs, anchor: event.currentTarget });
                              }
                            }}
                            onPointerDown={(event) => {
                              setTrendCursor({ fromMs: bucket.fromMs, anchor: event.currentTarget });
                            }}
                          >
                            <div className="usage-trend-stack">
                              {bucket.bySource.length === 0 || value <= 0 ? (
                                <span className="usage-trend-zero" aria-hidden="true" />
                              ) : trendMetric === "cost" ? (
                                <span
                                  className="usage-trend-seg"
                                  style={{
                                    bottom: 0,
                                    height: `max(1px, ${height.toFixed(2)}%)`,
                                    background: "var(--muted)",
                                  }}
                                />
                              ) : (
                                bucket.bySource.map((seg) => {
                                  const segValue =
                                    trendMetric === "requests" ? seg.requests : seg.totalTokens;
                                  const start =
                                    trendMax > 0
                                      ? Math.min(100, (accumulated / trendMax) * 100)
                                      : 0;
                                  accumulated += segValue;
                                  const rawHeight =
                                    trendMax > 0 ? (segValue / trendMax) * 100 : 0;
                                  const top = Math.min(100, start + rawHeight);
                                  const segHeight = top - start;
                                  if (segHeight <= 0) return null;
                                  return (
                                    <span
                                      key={seg.source}
                                      className="usage-trend-seg"
                                      style={{
                                        bottom: `${start.toFixed(2)}%`,
                                        height: `max(1px, ${segHeight.toFixed(2)}%)`,
                                        background: agentColor(seg.source),
                                      }}
                                    />
                                  );
                                })
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    {activeBucket && trendCursor?.anchor.isConnected && (
                      <ChartHint
                        anchor={trendCursor.anchor}
                        heading={activeBucket.label}
                        rows={trendHintRows}
                        id={trendHintId}
                      />
                    )}
                    {visibleBuckets.length > 0 ? (
                      <div className="usage-trend-labels">
                        <span>{visibleBuckets[0].label}</span>
                        {visibleBuckets.length >= 6 ? (
                          <span>{visibleBuckets[Math.floor(visibleBuckets.length / 2)].label}</span>
                        ) : null}
                        <span>{visibleBuckets[visibleBuckets.length - 1].label}</span>
                      </div>
                    ) : null}
                    {legendData.visible.length > 0 ? (
                      <div className="usage-trend-legend">
                        {legendData.visible.map((item) => (
                          <span className="usage-legend-item" key={item.source}>
                            <i style={{ background: agentColor(item.source) }} />
                            <span className="usage-legend-name">{agentLabel(item.source)}</span>
                            <span className="usage-legend-pct">
                              {(item.share * 100).toFixed(1)}%
                            </span>
                          </span>
                        ))}
                        {legendData.extraCount > 0 ? (
                          <span className="usage-legend-more">+{legendData.extraCount}</span>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                )}
              </div>

              {/* 排行区块：按模型 Top 5 */}
              <div className="usage-rank-section">
                <div className="usage-sec-head">
                  <span className="usage-sec-title">按模型 · Top 5</span>
                  {totalModelsCount > 0 ? (
                    <button
                      type="button"
                      className="usage-sec-link"
                      onClick={() => {
                        setView("detail");
                        handleSelectDim("models");
                      }}
                    >
                      全部 {totalModelsCount} 个 ›
                    </button>
                  ) : null}
                </div>
                <div className="usage-rank-list">
                  {topModels.rows.map((row) => {
                    const val = topModels.metricOf(row);
                    const barPct = topModels.maxVal > 0 ? Math.min(100, (val / topModels.maxVal) * 100) : 0;
                    const sharePct = topModels.total > 0 ? (val / topModels.total) * 100 : 0;
                    const color = agentColor(row.source);
                    const unpricedCost = trendMetric === "cost" && !row.hasPrice;
                    return (
                      <button
                        type="button"
                        key={`${row.source}::${row.modelId}`}
                        className="usage-rank-row"
                        title={`${row.modelId}（${agentLabel(row.source)}）· 点击查看明细`}
                        onClick={() => jumpToModelDetail(row)}
                      >
                        <span className="usage-rank-name">
                          <span className="usage-tag" style={{ color }}>
                            {sourceTag(row.source)}
                          </span>
                          <span className="usage-model-name">{displayModelName(row.modelId)}</span>
                        </span>
                        <span className="usage-rank-track" aria-hidden="true">
                          {!unpricedCost && barPct > 0 ? (
                            <span
                              className="usage-rank-fill"
                              style={{ width: `${barPct.toFixed(2)}%`, background: color }}
                            />
                          ) : null}
                        </span>
                        <span className={`usage-rank-val ${unpricedCost ? "is-unpriced" : ""}`}>
                          {unpricedCost ? "未定价" : fmtMetricValue(val, trendMetric, currencySymbol)}
                        </span>
                        <span className="usage-rank-pct">
                          {unpricedCost ? "—" : `${sharePct.toFixed(1)}%`}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : view === "detail" ? (
            /* ================= 视图二：明细 ================= */
            <div className={`usage-table-view ${refreshing ? "is-refreshing" : ""}`}>
              {detailDim === "projects" && sortedProjects.length === 0 ? (
                <EmptyState icon="folder" title="该时间范围内没有项目信息" />
              ) : detailDim === "sessions" && sortedSessions.length === 0 ? (
                <EmptyState icon="scroll" title="该时间范围内没有会话信息" />
              ) : detailDim === "models" && sortedModels.length === 0 ? (
                <EmptyState icon="gauge" title="该时间范围内没有模型用量记录" />
              ) : detailDim === "sources" && sortedSources.length === 0 ? (
                <EmptyState icon="gauge" title="该时间范围内没有来源用量记录" />
              ) : (
                <>
                  <div className={`usage-tbl-grid usage-tbl-${detailDim} usage-cols usage-head`}>
                    <span className="usage-col-model">
                      {DETAIL_DIMS.find((d) => d.key === detailDim)?.label ?? "模型"} ({activeDetailCount})
                    </span>
                    {activeDetailColumns.map((col) => {
                      const active = effectiveSortBy === col.key;
                      return (
                        <button
                          key={col.key}
                          type="button"
                          className={`usage-col-sort ${active ? "active" : ""}`}
                          onClick={() => handleSortClick(col.key)}
                          title={col.key === "cache" ? "缓存读 + 缓存写" : undefined}
                          aria-label={
                            active
                              ? `当前按${col.label}${sortDesc ? "降序" : "升序"}，点击改为${sortDesc ? "升序" : "降序"}`
                              : `按${col.label}降序排序`
                          }
                        >
                          <span className="usage-sort-arrow" aria-hidden="true">
                            <svg
                              width="7"
                              height="7"
                              viewBox="0 0 8 8"
                              className={active && !sortDesc ? "is-asc" : ""}
                            >
                              <path d="M1.2 2.4 L6.8 2.4 L4 6.1 Z" fill="currentColor" />
                            </svg>
                          </span>
                          {col.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="usage-list" ref={detailRef}>
                    {detailDim === "models"
                      ? sortedModels.map((row, index) => {
                          const rowKey = `${row.source}::${row.modelId}`;
                          const expanded = expandedKey === rowKey;
                          const detailId = `usage-detail-models-${index}`;
                          const barVal = getDetailSortValue(row, barMetricKey, isUsd);
                          const share =
                            maxModelBar > 0 ? Math.min(1, Math.max(0, barVal / maxModelBar)) : 0;
                          const shareOfTotal =
                            summary && summary.totalTokens > 0
                              ? Math.min(1, row.totalTokens / summary.totalTokens)
                              : 0;
                          const color = agentColor(row.source);
                          const sourceName = agentLabel(row.source);
                          const cost = rowCost(row, isUsd);
                          const cacheTokens = row.cacheReadTokens + row.cacheWriteTokens;
                          const avgPerRequest =
                            row.requests > 0 ? Math.round(row.totalTokens / row.requests) : null;
                          return (
                            <div
                              key={rowKey}
                              data-model-key={rowKey}
                              className={`usage-item ${expanded ? "expanded" : ""}`}
                            >
                              <button
                                type="button"
                                className="usage-tbl-grid usage-tbl-models usage-row is-expandable"
                                aria-expanded={expanded}
                                aria-controls={detailId}
                                onClick={() => toggleModelRow(rowKey, detailId)}
                              >
                                <span
                                  className="usage-row-model"
                                  title={`${row.modelId}（${sourceName}）`}
                                >
                                  <span className="usage-tag" style={{ color }}>
                                    {sourceTag(row.source)}
                                  </span>
                                  <span className="usage-model-name">
                                    {displayModelName(row.modelId)}
                                  </span>
                                </span>
                                <span className="usage-cell" title={`${fmtRequestsFull(row.requests)} 次请求`}>
                                  {fmtCompactCount(row.requests)}
                                </span>
                                <span className="usage-cell" title={`${fmtRequestsFull(row.inputTokens)} 输入 Token`}>
                                  {fmtTokensZero(row.inputTokens)}
                                </span>
                                <span className="usage-cell" title={`${fmtRequestsFull(row.outputTokens)} 输出 Token`}>
                                  {fmtTokensZero(row.outputTokens)}
                                </span>
                                <span
                                  className="usage-cell"
                                  title={`缓存读 ${fmtRequestsFull(row.cacheReadTokens)} · 缓存写 ${fmtRequestsFull(row.cacheWriteTokens)}`}
                                >
                                  {fmtTokensZero(cacheTokens)}
                                </span>
                                <span className="usage-cell" title={`${fmtRequestsFull(row.totalTokens)} 合计 Token`}>
                                  {fmtTokensZero(row.totalTokens)}
                                </span>
                                <span
                                  className={`usage-cell ${row.hasPrice ? "" : "is-unpriced"}`}
                                  title={
                                    row.hasPrice
                                      ? `${fmtFullMoney(cost, currencySymbol)}（${isUsd ? "USD" : "CNY"}）`
                                      : "未定价，花费按 0 计"
                                  }
                                >
                                  {row.hasPrice ? fmtCompactMoney(cost, currencySymbol) : "未定价"}
                                </span>
                              </button>
                              {!(barMetricKey === "cost" && cost <= 0) ? (
                                <div className="usage-row-bar" aria-hidden="true">
                                  <span
                                    style={{
                                      width: `${(share * 100).toFixed(2)}%`,
                                      background: color,
                                    }}
                                  />
                                </div>
                              ) : null}
                              {expanded ? (
                                <div
                                  id={detailId}
                                  role="region"
                                  aria-label={`${displayModelName(row.modelId)} 的用量明细`}
                                  className="usage-detail"
                                >
                                  <div
                                    className="usage-compose"
                                    role="img"
                                    aria-label="Token 构成：输入、输出、缓存读、缓存写"
                                  >
                                    <div className="usage-compose-bar">
                                      {COMPOSE_SEGMENTS.map((seg) => {
                                        const value =
                                          seg.key === "input"
                                            ? row.inputTokens
                                            : seg.key === "output"
                                              ? row.outputTokens
                                              : seg.key === "read"
                                                ? row.cacheReadTokens
                                                : row.cacheWriteTokens;
                                        if (value <= 0) return null;
                                        return (
                                          <span
                                            key={seg.key}
                                            style={{ flex: value, background: seg.color }}
                                          />
                                        );
                                      })}
                                      {row.totalTokens <= 0 ? (
                                        <span className="usage-compose-empty" aria-hidden="true" />
                                      ) : null}
                                    </div>
                                    <div className="usage-compose-legend">
                                      {COMPOSE_SEGMENTS.map((seg) => {
                                        const value =
                                          seg.key === "input"
                                            ? row.inputTokens
                                            : seg.key === "output"
                                              ? row.outputTokens
                                              : seg.key === "read"
                                                ? row.cacheReadTokens
                                                : row.cacheWriteTokens;
                                        return (
                                          <span key={seg.key}>
                                            <i style={{ background: seg.color }} />
                                            {seg.label} {fmtTokensZero(value)}
                                          </span>
                                        );
                                      })}
                                    </div>
                                  </div>
                                  <div className="usage-detail-grid">
                                    <span>
                                      <span className="usage-detail-label">缓存命中率</span>
                                      {fmtPercent(row.cacheHitRate)}
                                    </span>
                                    <span>
                                      <span className="usage-detail-label">平均每请求</span>
                                      {avgPerRequest == null ? "—" : fmtTokens(avgPerRequest)}
                                    </span>
                                    <span>
                                      <span className="usage-detail-label">Token 占比</span>
                                      {(shareOfTotal * 100).toFixed(1)}%
                                    </span>
                                    <span>
                                      <span className="usage-detail-label">平均首字</span>
                                      {fmtMs(row.avgTtftMs)}
                                    </span>
                                    <span>
                                      <span className="usage-detail-label">输出速度</span>
                                      {row.avgTps == null
                                        ? "—"
                                        : `${row.avgTps >= 100 ? Math.round(row.avgTps) : row.avgTps.toFixed(1)} tok/s`}
                                    </span>
                                    <span>
                                      <span className="usage-detail-label">平均耗时</span>
                                      {fmtMs(row.avgDurationMs)}
                                    </span>
                                    <span>
                                      <span className="usage-detail-label">首次使用</span>
                                      {fmtSeen(row.firstSeenMs, crossDay)}
                                    </span>
                                    <span>
                                      <span className="usage-detail-label">最近使用</span>
                                      {fmtSeen(row.lastSeenMs, crossDay)}
                                    </span>
                                    <span>
                                      <span className="usage-detail-label">失败 / 中断</span>
                                      {row.failedRequests} / {row.cancelledRequests}
                                    </span>
                                  </div>
                                </div>
                              ) : null}
                            </div>
                          );
                        })
                      : detailDim === "sources"
                        ? sortedSources.map((item) => {
                            const barVal = getDetailSortValue(item, barMetricKey, isUsd);
                            const share =
                              maxSourceBar > 0
                                ? Math.min(1, Math.max(0, barVal / maxSourceBar))
                                : 0;
                            const color = agentColor(item.source);
                            const sourceName = agentLabel(item.source);
                            const cost = rowCost(item, isUsd);
                            const cacheTokens = item.cacheReadTokens + item.cacheWriteTokens;
                            return (
                              <div key={item.source} className="usage-item">
                                <div className="usage-tbl-grid usage-tbl-sources usage-row">
                                  <span className="usage-row-model" title={sourceName}>
                                    <span className="usage-tag" style={{ color }}>
                                      {sourceTag(item.source)}
                                    </span>
                                    {sourceTag(item.source) === sourceName ? null : (
                                      <span className="usage-model-name">{sourceName}</span>
                                    )}
                                  </span>
                                  <span className="usage-cell" title={`${fmtRequestsFull(item.requests)} 次请求`}>
                                    {fmtCompactCount(item.requests)}
                                  </span>
                                  <span className="usage-cell" title={`${fmtRequestsFull(item.inputTokens)} 输入 Token`}>
                                    {fmtTokensZero(item.inputTokens)}
                                  </span>
                                  <span className="usage-cell" title={`${fmtRequestsFull(item.outputTokens)} 输出 Token`}>
                                    {fmtTokensZero(item.outputTokens)}
                                  </span>
                                  <span
                                    className="usage-cell"
                                    title={`缓存读 ${fmtRequestsFull(item.cacheReadTokens)} · 缓存写 ${fmtRequestsFull(item.cacheWriteTokens)}`}
                                  >
                                    {fmtTokensZero(cacheTokens)}
                                  </span>
                                  <span className="usage-cell" title={`${fmtRequestsFull(item.totalTokens)} 合计 Token`}>
                                    {fmtTokensZero(item.totalTokens)}
                                  </span>
                                  <span className="usage-cell" title={fmtFullMoney(cost, currencySymbol)}>
                                    {fmtCompactMoney(cost, currencySymbol)}
                                  </span>
                                  <span className="usage-cell" title={`窗口内活跃 ${item.activeDays ?? 0} 天`}>
                                    {item.activeDays ?? 0} 天
                                  </span>
                                </div>
                                {!(barMetricKey === "cost" && cost <= 0) ? (
                                  <div className="usage-row-bar" aria-hidden="true">
                                    <span
                                      style={{
                                        width: `${(share * 100).toFixed(2)}%`,
                                        background: color,
                                      }}
                                    />
                                  </div>
                                ) : null}
                              </div>
                            );
                          })
                        : detailDim === "projects"
                          ? sortedProjects.map((row) => {
                              const barVal = getDetailSortValue(row, barMetricKey, isUsd);
                              const share =
                                maxProjectBar > 0
                                  ? Math.min(1, Math.max(0, barVal / maxProjectBar))
                                  : 0;
                              const cost = rowCost(row, isUsd);
                              const cacheTokens = row.cacheReadTokens + row.cacheWriteTokens;
                              const isUnclassified = !row.key;
                              return (
                                <div key={row.key || "__unclassified__"} className="usage-item">
                                  <div className="usage-tbl-grid usage-tbl-projects usage-row">
                                    <span
                                      className="usage-row-model"
                                      title={row.key || "未归类（无项目路径信息）"}
                                    >
                                      <span
                                        className={`usage-model-name ${isUnclassified ? "is-muted" : ""}`}
                                      >
                                        {row.label || "未归类"}
                                      </span>
                                    </span>
                                    <span className="usage-cell" title={`${fmtRequestsFull(row.requests)} 次请求`}>
                                      {fmtCompactCount(row.requests)}
                                    </span>
                                    <span className="usage-cell" title={`${fmtRequestsFull(row.inputTokens)} 输入 Token`}>
                                      {fmtTokensZero(row.inputTokens)}
                                    </span>
                                    <span className="usage-cell" title={`${fmtRequestsFull(row.outputTokens)} 输出 Token`}>
                                      {fmtTokensZero(row.outputTokens)}
                                    </span>
                                    <span
                                      className="usage-cell"
                                      title={`缓存读 ${fmtRequestsFull(row.cacheReadTokens)} · 缓存写 ${fmtRequestsFull(row.cacheWriteTokens)}`}
                                    >
                                      {fmtTokensZero(cacheTokens)}
                                    </span>
                                    <span className="usage-cell" title={`${fmtRequestsFull(row.totalTokens)} 合计 Token`}>
                                      {fmtTokensZero(row.totalTokens)}
                                    </span>
                                    <span className="usage-cell" title={fmtFullMoney(cost, currencySymbol)}>
                                      {fmtCompactMoney(cost, currencySymbol)}
                                    </span>
                                    <span className="usage-cell usage-cell-dim" title={fmtSeen(row.lastSeenMs, true)}>
                                      {fmtSeen(row.lastSeenMs, crossDay)}
                                    </span>
                                  </div>
                                  {!(barMetricKey === "cost" && cost <= 0) ? (
                                    <div className="usage-row-bar" aria-hidden="true">
                                      <span
                                        style={{
                                          width: `${(share * 100).toFixed(2)}%`,
                                          background: "rgba(var(--accent-rgb), 0.65)",
                                        }}
                                      />
                                    </div>
                                  ) : null}
                                </div>
                              );
                            })
                          : sortedSessions.map((row) => {
                              const barVal = getDetailSortValue(row, barMetricKey, isUsd);
                              const share =
                                maxSessionBar > 0
                                  ? Math.min(1, Math.max(0, barVal / maxSessionBar))
                                  : 0;
                              const cost = rowCost(row, isUsd);
                              return (
                                <div key={row.key} className="usage-item">
                                  <div className="usage-tbl-grid usage-tbl-sessions usage-row usage-row-session">
                                    <span
                                      className="usage-session-cell"
                                      title={
                                        row.subtitle
                                          ? `${row.key}\n项目：${row.subtitle}`
                                          : row.key
                                      }
                                    >
                                      <span className="usage-session-id">{row.label}</span>
                                      {row.subtitle ? (
                                        <span className="usage-session-sub">
                                          {pathBaseName(row.subtitle)}
                                        </span>
                                      ) : null}
                                    </span>
                                    <span className="usage-cell" title={`使用了 ${row.modelsCount} 个模型`}>
                                      {row.modelsCount}
                                    </span>
                                    <span className="usage-cell" title={`${fmtRequestsFull(row.requests)} 次请求`}>
                                      {fmtCompactCount(row.requests)}
                                    </span>
                                    <span className="usage-cell" title={`${fmtRequestsFull(row.inputTokens)} 输入 Token`}>
                                      {fmtTokensZero(row.inputTokens)}
                                    </span>
                                    <span className="usage-cell" title={`${fmtRequestsFull(row.outputTokens)} 输出 Token`}>
                                      {fmtTokensZero(row.outputTokens)}
                                    </span>
                                    <span className="usage-cell" title={`${fmtRequestsFull(row.totalTokens)} 合计 Token`}>
                                      {fmtTokensZero(row.totalTokens)}
                                    </span>
                                    <span className="usage-cell" title={fmtFullMoney(cost, currencySymbol)}>
                                      {fmtCompactMoney(cost, currencySymbol)}
                                    </span>
                                    <span className="usage-cell usage-cell-dim" title={fmtSeen(row.lastSeenMs, true)}>
                                      {fmtSeen(row.lastSeenMs, crossDay)}
                                    </span>
                                  </div>
                                  {!(barMetricKey === "cost" && cost <= 0) ? (
                                    <div className="usage-row-bar" aria-hidden="true">
                                      <span
                                        style={{
                                          width: `${(share * 100).toFixed(2)}%`,
                                          background: "rgba(var(--accent-rgb), 0.65)",
                                        }}
                                      />
                                    </div>
                                  ) : null}
                                </div>
                              );
                            })}
                  </div>
                </>
              )}
            </div>
          ) : (
            /* ================= 视图三：时段 ================= */
            <div className={`usage-table-view ${refreshing ? "is-refreshing" : ""}`}>
              {dailyRows.length === 0 ? (
                <EmptyState icon="gauge" title={usageEmpty} />
              ) : (
                <>
                  <div className="usage-tbl-grid usage-tbl-daily usage-cols usage-head">
                    <span className="usage-col-model">时间</span>
                    <span className="usage-col-bar" aria-hidden="true" />
                    <span className="usage-col-num">请求</span>
                    <span className="usage-col-num">输入</span>
                    <span className="usage-col-num">输出</span>
                    <span className="usage-col-num" title="缓存读 + 缓存写">缓存</span>
                    <span className="usage-col-num">合计</span>
                    <span className="usage-col-num">花费</span>
                  </div>

                  <div className="usage-list">
                    {dailyRows.map((bucket) => {
                      const inputTokens = bucket.inputTokens ?? 0;
                      const outputTokens = bucket.outputTokens ?? 0;
                      const cacheTokens =
                        (bucket.cacheReadTokens ?? 0) + (bucket.cacheWriteTokens ?? 0);
                      const cost = rowCost(bucket, isUsd);
                      const barPct =
                        dailyMaxTokens > 0
                          ? Math.min(100, (bucket.totalTokens / dailyMaxTokens) * 100)
                          : 0;
                      return (
                        <div
                          key={`${bucket.fromMs}-${bucket.label}`}
                          className="usage-tbl-grid usage-tbl-daily usage-row usage-daily-row"
                        >
                          <span className="usage-daily-time">{bucket.label}</span>
                          <span className="usage-daily-track" aria-hidden="true">
                            {barPct > 0 ? (
                              <span
                                className="usage-daily-fill"
                                style={{ width: `${barPct.toFixed(2)}%` }}
                              />
                            ) : null}
                          </span>
                          <span className="usage-cell" title={`${fmtRequestsFull(bucket.requests)} 次请求`}>
                            {fmtCompactCount(bucket.requests)}
                          </span>
                          <span className="usage-cell" title={`${fmtRequestsFull(inputTokens)} 输入 Token`}>
                            {fmtTokensZero(inputTokens)}
                          </span>
                          <span className="usage-cell" title={`${fmtRequestsFull(outputTokens)} 输出 Token`}>
                            {fmtTokensZero(outputTokens)}
                          </span>
                          <span
                            className="usage-cell"
                            title={`缓存读 ${fmtRequestsFull(bucket.cacheReadTokens ?? 0)} · 缓存写 ${fmtRequestsFull(bucket.cacheWriteTokens ?? 0)}`}
                          >
                            {fmtTokensZero(cacheTokens)}
                          </span>
                          <span className="usage-cell" title={`${fmtRequestsFull(bucket.totalTokens)} 合计 Token`}>
                            {fmtTokensZero(bucket.totalTokens)}
                          </span>
                          <span className="usage-cell" title={fmtFullMoney(cost, currencySymbol)}>
                            {fmtCompactMoney(cost, currencySymbol)}
                          </span>
                        </div>
                      );
                    })}
                  </div>

                  <div className="usage-tbl-grid usage-tbl-daily usage-foot">
                    <span className="usage-daily-time">合计</span>
                    <span className="usage-col-bar" aria-hidden="true" />
                    <span className="usage-cell" title={`${fmtRequestsFull(dailyTotals.requests)} 次请求`}>
                      {fmtCompactCount(dailyTotals.requests)}
                    </span>
                    <span className="usage-cell" title={`${fmtRequestsFull(dailyTotals.input)} 输入 Token`}>
                      {fmtTokensZero(dailyTotals.input)}
                    </span>
                    <span className="usage-cell" title={`${fmtRequestsFull(dailyTotals.output)} 输出 Token`}>
                      {fmtTokensZero(dailyTotals.output)}
                    </span>
                    <span className="usage-cell" title={`${fmtRequestsFull(dailyTotals.cache)} 缓存 Token`}>
                      {fmtTokensZero(dailyTotals.cache)}
                    </span>
                    <span className="usage-cell" title={`${fmtRequestsFull(dailyTotals.total)} 合计 Token`}>
                      {fmtTokensZero(dailyTotals.total)}
                    </span>
                    <span className="usage-cell" title={fmtFullMoney(dailyTotals.cost, currencySymbol)}>
                      {fmtCompactMoney(dailyTotals.cost, currencySymbol)}
                    </span>
                  </div>
                </>
              )}
            </div>
          )}
        </>
      )}

      <div className="page-footnote">
        {activeRange !== "today" && summary
          ? `${rangeLabel(activeRange)}活跃 ${summary.activeDays} 天 · `
          : ""}
        {scopeLabel} · 不含 Cursor · 未定价模型花费按 0 计
        {activeRange === "all" ? " · 全部档不统计输出速度" : ""}
        {data?.truncated ? " · 仅显示用量最高的 200 个模型" : ""}
        {view === "detail" && detailDim === "projects" && data?.projects?.truncated
          ? " · 仅显示前 200 个项目"
          : ""}
        {view === "detail" && detailDim === "sessions" && data?.sessions?.truncated
          ? " · 仅显示最近 200 个会话"
          : ""}
        {data?.trend?.trendTruncated ? " · 趋势仅含最近 24 个月" : ""}
      </div>
    </div>
  );
}
