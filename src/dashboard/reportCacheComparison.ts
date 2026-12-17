/**
 * 用量报告「缓存命中率对比」纯逻辑（无 React / 无 IPC，供报告页与离线回归测试共用）。
 *
 * 区间只按本地自然日计算：上一期是紧邻本期起点、包含同样多日历日的半开区间
 * [prevFrom, prevTo)。加/减日期走本地日历，不按固定 24h 毫秒，跨年、闰日和 DST
 * 下长度仍为同样的自然日数。后端返回的来源汇总含分子/分母/样本；本模块只做
 * 来源映射、可见性筛选、变化百分点识别和展示格式，不重新定义命中率口径。
 */
import type {
  CacheHitComparison,
  CacheHitPeriod,
  CacheHitSourceComparison,
  CacheHitComparisonStatus,
} from "../types";
import {
  addLocalDays,
  localDaysBetween,
  startOfLocalDay,
} from "./overview/model";

export interface ReportComparisonPeriod {
  currentFromMs: number;
  currentToMs: number;
  previousFromMs: number;
  previousToMs: number;
  days: number;
  includesToday: boolean;
}

/** 计算当前所选区间与紧邻的前一个等长本地自然日区间。 */
export function reportComparisonPeriod(
  fromMs: number,
  toMs: number,
  nowMs = Date.now()
): ReportComparisonPeriod | null {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !Number.isFinite(nowMs)) {
    return null;
  }
  const currentFromMs = startOfLocalDay(fromMs);
  const currentToMs = startOfLocalDay(toMs);
  const days = localDaysBetween(currentFromMs, currentToMs);
  if (!Number.isFinite(days) || days <= 0) return null;
  const previousFromMs = addLocalDays(currentFromMs, -days);
  const previousToMs = currentFromMs;
  const today = startOfLocalDay(nowMs);
  return {
    currentFromMs,
    currentToMs,
    previousFromMs,
    previousToMs,
    days,
    includesToday: today >= currentFromMs && today < currentToMs,
  };
}

export function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 两个半开区间日期用本地自然日展示：`YYYY-MM-DD ~ YYYY-MM-DD`（含末日）。 */
export function comparisonDateRange(fromMs: number, toMs: number): string {
  return `${formatLocalDate(fromMs)} ~ ${formatLocalDate(toMs - 1)}`;
}

/** 后端来源名 → 报告页 Agent 筛选 id。 */
export const CACHE_COMPARISON_BACKEND_TO_AGENT = {
  zcode: "zai",
  codex: "codex",
  claude: "claude",
  kimi: "kimi",
  dsh: "dsh",
  opencode: "opencodego",
  minimaxcode: "minimax",
} as const;

/** 后端白名单顺序（与 CACHE_HIT_COMPARISON_SOURCES 对齐）。 */
export const CACHE_COMPARISON_BACKEND_ORDER = [
  "zcode",
  "codex",
  "claude",
  "kimi",
  "dsh",
  "opencode",
  "minimaxcode",
] as const;

export type CacheComparisonAgentId =
  | (typeof CACHE_COMPARISON_BACKEND_TO_AGENT)[keyof typeof CACHE_COMPARISON_BACKEND_TO_AGENT]
  | "cursor";

export const CACHE_COMPARISON_AGENT_ORDER: readonly string[] = [
  "zai",
  "codex",
  "claude",
  "cursor",
  "kimi",
  "dsh",
  "opencodego",
  "minimax",
];

/**
 * 前端按来源可见性 + 当前 Agent 筛选生成允许来源清单；隐藏/未选中的来源
 * 不传给后端，后端只按自己的白名单查询，不会查询或返回隐藏来源。
 */
export function allowedCacheComparisonSources(
  agentVisibility: Record<string, boolean>,
  agentScope: string
): string[] {
  return CACHE_COMPARISON_BACKEND_ORDER.filter((backendSource) => {
    const agentId = CACHE_COMPARISON_BACKEND_TO_AGENT[backendSource];
    if (agentVisibility[agentId] !== true) return false;
    return agentScope === "all" || agentScope === agentId;
  });
}

export interface CacheComparisonSelectionOptions {
  agentVisibility: Record<string, boolean>;
  agentScope: string;
  /** 当前报告是否包含 Cursor 数据；有则明确显示它不参与本对账。 */
  cursorInReport: boolean;
  /**
   * Outcome-only views pass true: a source whose cache-hit comparison has no
   * data may still have useful status/retry aggregates. Cache-hit cards keep
   * the default (false) and continue to hide no_data rows.
   */
  includeCacheNoData?: boolean;
}

export interface CacheComparisonSelection {
  rows: CacheHitSourceComparison[];
  cursorUnavailable: boolean;
}

/**
 * 按报告来源可见性 + 当前 Agent 筛选选择行。后端缺失来源（no_data）不展示；
 * 缺字段/无上期/无本期/分母 0/历史不足/错误均保留，避免把不可比误当作没有。
 */
export function selectCacheComparisonRows(
  data: CacheHitComparison | null,
  options: CacheComparisonSelectionOptions
): CacheComparisonSelection {
  const scope = options.agentScope;
  // Cursor 不可用状态只取决于来源可见性、当前筛选与是否在报告中出现，
  // 不依赖本机来源汇总是否已返回（单选 Cursor 时后端允许来源为空）。
  const cursorUnavailable =
    options.agentVisibility.cursor === true &&
    (scope === "all" || scope === "cursor") &&
    options.cursorInReport;
  if (!data) return { rows: [], cursorUnavailable };
  const rows: CacheHitSourceComparison[] = [];
  for (const item of data.sources) {
    const agentId =
      CACHE_COMPARISON_BACKEND_TO_AGENT[
        item.source as keyof typeof CACHE_COMPARISON_BACKEND_TO_AGENT
      ];
    if (!agentId) continue;
    if (options.agentVisibility[agentId] !== true) continue;
    if (scope !== "all" && scope !== agentId) continue;
    if (item.status === "no_data" && !options.includeCacheNoData) continue;
    rows.push(item);
  }
  rows.sort(
    (a, b) =>
      CACHE_COMPARISON_AGENT_ORDER.indexOf(
        CACHE_COMPARISON_BACKEND_TO_AGENT[
          a.source as keyof typeof CACHE_COMPARISON_BACKEND_TO_AGENT
        ] ?? ""
      ) -
      CACHE_COMPARISON_AGENT_ORDER.indexOf(
        CACHE_COMPARISON_BACKEND_TO_AGENT[
          b.source as keyof typeof CACHE_COMPARISON_BACKEND_TO_AGENT
        ] ?? ""
      )
  );
  return { rows, cursorUnavailable };
}

export type CacheComparisonTone = "down" | "up" | "flat" | "unknown";

/** 以两位小数的百分点展示为准判断方向；负数即下降，null 永不判下降。 */
export function cacheComparisonTone(delta: number | null): CacheComparisonTone {
  if (delta === null || !Number.isFinite(delta)) return "unknown";
  const rounded = Math.round(delta * 100) / 100;
  if (rounded < 0) return "down";
  if (rounded > 0) return "up";
  return "flat";
}

export function roundedDelta(delta: number | null): number | null {
  if (delta === null || !Number.isFinite(delta)) return null;
  return Math.round(delta * 100) / 100;
}

export function formatCacheHitRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(2)}%`;
}

/** 精确整数（千分位）；命中率分母、缓存读取 Token 与样本量均可据此核查。 */
export function formatExactCount(value: number, locale: "zh" | "en"): string {
  return Math.max(0, Math.trunc(value)).toLocaleString(
    locale === "zh" ? "zh-CN" : "en-US"
  );
}

export function periodIsUsable(period: CacheHitPeriod): boolean {
  return period.status === "ok" && period.cache_hit_rate !== null;
}

export function sourceStatusTranslationKey(status: CacheHitComparisonStatus): string {
  switch (status) {
    case "comparable":
      return "report.cacheCompare.status.comparable";
    case "no_current":
      return "report.cacheCompare.status.noCurrent";
    case "no_previous":
      return "report.cacheCompare.status.noPrevious";
    case "insufficient_history":
      return "report.cacheCompare.status.insufficientHistory";
    case "missing_fields":
      return "report.cacheCompare.status.missingFields";
    case "invalid_tokens":
      return "report.cacheCompare.status.invalidTokens";
    case "zero_denominator":
      return "report.cacheCompare.status.zeroDenominator";
    case "error":
      return "report.cacheCompare.status.error";
    default:
      return "report.cacheCompare.status.noData";
  }
}
