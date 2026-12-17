/**
 * 用量报告「脱敏周报」纯逻辑：固定近 7 个本地自然日（含今天）及此前 7 天，
 * 独立于原报告范围。只从白名单来源名、数字、日期与已翻译固定文案生成
 * Markdown；不读取明细、不拼接后端错误/路径/模型/会话等自由文本。
 */
import type { MessageKey, TFn } from "../i18n";
import type {
  CacheHitComparison,
  CacheHitPeriod,
  CacheHitSourceComparison,
  Currency,
} from "../types";
import { addLocalDays, startOfLocalDay } from "./overview/model";
import {
  allowedCacheComparisonSources,
  cacheComparisonTone,
  comparisonDateRange,
  formatCacheHitRate,
  formatExactCount,
  formatLocalDate,
  periodIsUsable,
  reportComparisonPeriod,
  roundedDelta,
  selectCacheComparisonRows,
  sourceStatusTranslationKey,
  type ReportComparisonPeriod,
} from "./reportCacheComparison";
import {
  outcomeNotes,
  requestOutcomeCostIsPartial,
  requestOutcomeCostText,
  selectRequestOutcomeRows,
} from "./reportRequestOutcomes";

/** 与后端 CACHE_HIT_COMPARISON_SOURCES 对齐的固定显示名白名单。 */
export const WEEKLY_REPORT_SOURCE_LABELS: Record<string, string> = {
  zcode: "Z.ai",
  codex: "Codex",
  claude: "Claude",
  kimi: "Kimi Code",
  dsh: "DeepSeek Harness",
  opencode: "OpenCode",
  minimaxcode: "MiniMax Code",
};

export interface WeeklyReportScope {
  allowedSources: string[];
  visibleAgents: string[];
  cursorVisible: boolean;
}

/** 当前 Agent 可见性/筛选；不依赖当前报告的日期范围或设备筛选。 */
export function weeklyReportScope(
  agentVisibility: Record<string, boolean>,
  agentScope: string
): WeeklyReportScope {
  const allowedSources = allowedCacheComparisonSources(agentVisibility, agentScope);
  const visibleAgents = allowedSources
    .map((source) => WEEKLY_REPORT_SOURCE_LABELS[source])
    .filter((label): label is string => Boolean(label));
  const cursorVisible =
    agentVisibility.cursor === true &&
    (agentScope === "all" || agentScope === "cursor");
  if (cursorVisible) visibleAgents.push("Cursor");
  return { allowedSources, visibleAgents, cursorVisible };
}

/** 固定为近 7 个本地自然日（含今天）与此前 7 天；周一起点不随原报告范围。 */
export function reportWeeklyPeriod(nowMs = Date.now()): ReportComparisonPeriod | null {
  if (!Number.isFinite(nowMs)) return null;
  const today = startOfLocalDay(nowMs);
  return reportComparisonPeriod(
    addLocalDays(today, -6),
    addLocalDays(today, 1),
    nowMs
  );
}

function safeFilenameDate(ms: number): string {
  if (!Number.isFinite(ms) || Number.isNaN(new Date(ms).getTime())) return "date";
  return formatLocalDate(ms);
}

/**
 * 安全文件名只含固定 ASCII 前缀、本地日期与保存时刻毫秒；不含来源、路径或
 * 用户输入。不同保存时刻因此不会互相覆盖（即使同日切换筛选或币种）。
 */
export function weeklyReportFilename(
  period: ReportComparisonPeriod | null,
  savedAtMs: number
): string {
  const from = period ? safeFilenameDate(period.currentFromMs) : "date";
  const to = period ? safeFilenameDate(period.currentToMs - 1) : "date";
  const stamp = Number.isFinite(savedAtMs) ? Math.max(0, Math.trunc(savedAtMs)) : 0;
  return `agenthud-weekly-${from}-to-${to}-${stamp}.md`;
}

function cacheMetricText(
  value: number | null,
  locale: "zh" | "en"
): string {
  return value === null ? "—" : formatExactCount(value, locale);
}

function cachePeriodDetails(
  period: CacheHitPeriod,
  locale: "zh" | "en",
  t: TFn
): string {
  const unit = t("report.cacheCompare.tokenUnit");
  const read = cacheMetricText(period.cache_read_tokens, locale);
  const denom = cacheMetricText(period.denominator_tokens, locale);
  return [
    // 与缓存卡一致：status 不可用时即使旧响应残留命中率也不能展示数字。
    formatCacheHitRate(periodIsUsable(period) ? period.cache_hit_rate : null),
    t("report.cacheCompare.sample", {
      known: formatExactCount(period.known_samples, locale),
      requests: formatExactCount(period.requests, locale),
    }),
    `${t("report.cacheCompare.readLabel")} ${read === "—" ? read : `${read} ${unit}`}`,
    `${t("report.cacheCompare.inputTotalLabel")} ${denom === "—" ? denom : `${denom} ${unit}`}`,
  ].join(" · ");
}

function cacheChangeLine(
  row: CacheHitSourceComparison,
  t: TFn
): string {
  const delta = roundedDelta(row.delta_percentage_points);
  if (row.status === "comparable" && delta !== null) {
    const tone = cacheComparisonTone(row.delta_percentage_points);
    if (tone === "down") {
      return `${t("report.weekly.md.change")}: ${t("report.cacheCompare.deltaDown", {
        delta: Math.abs(delta).toFixed(2),
      })}`;
    }
    if (tone === "up") {
      return `${t("report.weekly.md.change")}: ${t("report.cacheCompare.deltaUp", {
        delta: Math.abs(delta).toFixed(2),
      })}`;
    }
    return `${t("report.weekly.md.change")}: ${t("report.cacheCompare.deltaFlat")}`;
  }
  if (row.status === "comparable") {
    return `${t("report.weekly.md.change")}: ${t("report.cacheCompare.deltaUnknown")}`;
  }
  return `${t("report.weekly.md.change")}: ${t(
    sourceStatusTranslationKey(row.status) as MessageKey,
    { date: row.earliest_ms === null ? "—" : formatLocalDate(row.earliest_ms) }
  )}`;
}

function cacheBasisText(row: CacheHitSourceComparison, t: TFn): string | null {
  if (row.basis === "separate_input_cache_read_cache_write") {
    return t("report.cacheCompare.basisSeparate");
  }
  if (row.basis === "included_input") {
    return t("report.cacheCompare.basisIncluded");
  }
  return null;
}

function sourceLabelOf(row: CacheHitSourceComparison): string | null {
  return WEEKLY_REPORT_SOURCE_LABELS[row.source] ?? null;
}

function cacheRowsMarkdown(
  rows: CacheHitSourceComparison[],
  locale: "zh" | "en",
  t: TFn
): string[] {
  if (rows.length === 0) return [`- ${t("report.cacheCompare.empty")}`];
  const lines: string[] = [];
  for (const row of rows) {
    const label = sourceLabelOf(row);
    if (!label) continue;
    lines.push(`- **${label}**`);
    lines.push(
      `  - ${t("report.weekly.md.currentLabel")}: ${cachePeriodDetails(
        row.current,
        locale,
        t
      )}`
    );
    lines.push(
      `  - ${t("report.weekly.md.previousLabel")}: ${cachePeriodDetails(
        row.previous,
        locale,
        t
      )}`
    );
    lines.push(`  - ${cacheChangeLine(row, t)}`);
    const basis = cacheBasisText(row, t);
    if (basis) lines.push(`  - ${t("report.weekly.md.basis")}: ${basis}`);
    lines.push("");
  }
  return lines;
}

function starredCount(
  value: number | null,
  partial: boolean,
  locale: "zh" | "en"
): string {
  const text = cacheMetricText(value, locale);
  return partial && text !== "—" ? `${text}*` : text;
}

function outcomeLine(
  row: CacheHitSourceComparison,
  currency: Currency,
  locale: "zh" | "en",
  t: TFn
): string[] {
  const label = sourceLabelOf(row);
  if (!label) return [];
  const outcome = row.request_outcomes;
  if (!outcome) {
    return [`- **${label}**: ${t("report.requestOutcomes.unavailable")}`];
  }
  if (outcome.status === "error") {
    return [`- **${label}**: ${t("report.requestOutcomes.readError")}`];
  }
  if (outcome.status === "no_data") {
    return [`- **${label}**: ${t("report.requestOutcomes.noData")}`];
  }
  if (outcome.status_missing && outcome.retry_missing) {
    return [
      `- **${label}**: ${t("report.requestOutcomes.total")} ${formatExactCount(
        outcome.requests,
        locale
      )} · ${t("report.requestOutcomes.sourceUnavailable")}`,
    ];
  }
  const statusPartial =
    outcome.status_missing || outcome.status_unknown_rows > 0;
  const retryPartial = outcome.retry_missing || outcome.retry_unknown_rows > 0;
  const cost = requestOutcomeCostText(outcome, currency);
  const costPartial = requestOutcomeCostIsPartial(outcome);
  const costText = cost !== "—" && costPartial ? `${cost}*` : cost;
  let coverage = "";
  if (
    !outcome.cost_error &&
    outcome.related_requests !== null &&
    outcome.related_requests > 0 &&
    outcome.related_unpriced_requests > 0
  ) {
    coverage = ` (${t("report.requestOutcomes.pricedCoverage", {
      priced: formatExactCount(outcome.related_priced_requests, locale),
      related: formatExactCount(outcome.related_requests, locale),
    })})`;
  }
  const fields = [
    `${t("report.requestOutcomes.total")}: ${formatExactCount(outcome.requests, locale)}`,
    `${t("report.requestOutcomes.failed")}: ${starredCount(
      outcome.failed_requests,
      statusPartial,
      locale
    )}`,
    `${t("report.requestOutcomes.cancelled")}: ${starredCount(
      outcome.cancelled_requests,
      statusPartial,
      locale
    )}`,
    `${t("report.requestOutcomes.retryRequests")}: ${starredCount(
      outcome.retry_requests,
      retryPartial,
      locale
    )}`,
    `${t("report.requestOutcomes.retryAttempts")}: ${starredCount(
      outcome.retry_attempts,
      retryPartial,
      locale
    )}`,
    `${t("report.requestOutcomes.related")}: ${starredCount(
      outcome.related_requests,
      outcome.related_partial,
      locale
    )}`,
    `${t("report.requestOutcomes.cost")}: ${costText}${coverage}`,
  ];
  const lines = [`- **${label}**: ${fields.join(" · ")}`];
  const notes = outcomeNotes(outcome, t);
  if (notes.length > 0) lines.push(`  - ${notes.join(" ")}`);
  return lines;
}

export interface WeeklyReportBuildInput {
  period: ReportComparisonPeriod;
  data: CacheHitComparison | null;
  agentVisibility: Record<string, boolean>;
  agentScope: string;
  currency: Currency;
  locale: "zh" | "en";
  t: TFn;
}

/** 预览、复制和保存均使用这一份完全确定的 Markdown 文本。 */
export function buildWeeklyReportMarkdown({
  period,
  data,
  agentVisibility,
  agentScope,
  currency,
  locale,
  t,
}: WeeklyReportBuildInput): string {
  const scope = weeklyReportScope(agentVisibility, agentScope);
  const cacheSelection = selectCacheComparisonRows(data, {
    agentVisibility,
    agentScope,
    cursorInReport: false,
  });
  // Cache and outcome views share visibility/scope but not the cache no_data
  // filter: a cache-no-data row can still carry valid failure/retry counts.
  const outcomeSelection = selectRequestOutcomeRows(data, {
    agentVisibility,
    agentScope,
    cursorInReport: false,
  });
  const cacheRows = cacheSelection.rows.filter((row) =>
    scope.allowedSources.includes(row.source)
  );
  const outcomeRows = outcomeSelection.rows.filter((row) =>
    scope.allowedSources.includes(row.source)
  );
  const lines: string[] = [
    `# ${t("report.weekly.title")}`,
    "",
    `- ${t("report.weekly.scopeLocal")}`,
    `- ${t("report.weekly.currentRange", {
      range: comparisonDateRange(period.currentFromMs, period.currentToMs),
    })}`,
    `- ${t("report.weekly.previousRange", {
      range: comparisonDateRange(period.previousFromMs, period.previousToMs),
    })}`,
    `- ${t("report.weekly.scopeAgents", {
      agents:
        scope.visibleAgents.length > 0
          ? scope.visibleAgents.join(", ")
          : t("report.weekly.noLocalAgents"),
    })}`,
  ];
  if (scope.cursorVisible) {
    lines.push(`- ${t("report.weekly.cursorExcluded")}`);
  }
  lines.push(
    "",
    `## ${t("report.cacheCompare.title")}`,
    "",
    ...cacheRowsMarkdown(cacheRows, locale, t),
    "",
    `## ${t("report.weekly.md.outcomesTitle")}`,
    "",
    t("report.weekly.md.outcomesCurrentOnly"),
    "",
    ...(outcomeRows.length === 0
      ? [`- ${t("report.requestOutcomes.empty")}`]
      : outcomeRows.flatMap((row) => outcomeLine(row, currency, locale, t))),
    "",
    t("report.requestOutcomes.footnote"),
    "",
    `## ${t("report.md.notes")}`,
    "",
    `- ${t("report.weekly.md.readComparisonOmitted")}`,
    `- ${t("report.weekly.privacy")}`,
    "",
    `_${t("report.weekly.md.footer", {
      date: formatLocalDate(period.currentToMs - 1),
    })}_`,
    ""
  );
  return lines.join("\n");
}

/**
 * Copy/save completions only update UI when both the preview generation and
 * the preview identity (range/scope/price/refresh/locale/currency) still match.
 */
export function weeklyReportActionIsCurrent(
  startedGeneration: number,
  currentGeneration: number,
  startedKey: string,
  currentKey: string
): boolean {
  return startedGeneration === currentGeneration && startedKey === currentKey;
}

/** 仅向调用方提供的写入函数传入原始 Markdown；失败只返回 false，不暴露错误文本。 */
export async function copyWeeklyReportMarkdown(
  markdown: string,
  writer: (text: string) => Promise<unknown>
): Promise<boolean> {
  try {
    await writer(markdown);
    return true;
  } catch {
    return false;
  }
}

/** 保存内容与预览完全一致；文件名由固定日期范围和保存毫秒构成。 */
export async function saveWeeklyReportMarkdown(
  markdown: string,
  period: ReportComparisonPeriod,
  savedAtMs: number,
  writer: (content: string, filename: string) => Promise<unknown>
): Promise<boolean> {
  try {
    await writer(markdown, weeklyReportFilename(period, savedAtMs));
    return true;
  } catch {
    return false;
  }
}
