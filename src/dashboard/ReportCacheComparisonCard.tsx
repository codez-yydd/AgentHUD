/**
 * 用量报告（主窗口）的「缓存命中率对比」紧凑区块。
 *
 * 只消费后端两期只读汇总（不读请求明细、不拉远端）。按来源分别展示两期
 * 命中率、变化百分点、样本量、缓存读取 Token 与输入总量口径；旧数据缺缓存信息、
 * 数值异常、输入总量为 0、历史不足、无上期或不可用均明确标注，绝不把不可比展示为
 * 下降。来源可见性与 Agent 筛选同时应用于渲染（后端只查询前端传入的可见来源）。
 */
import { BrandIcon, type BrandIconName } from "../BrandIcon";
import type { AgentVisibility } from "../agentVisibility";
import { useI18n, type MessageKey } from "../i18n";
import { SectionCard } from "../layout";
import type {
  CacheHitComparison,
  CacheHitPeriod,
  CacheHitSourceComparison,
} from "../types";
import {
  cacheComparisonTone,
  comparisonDateRange,
  formatCacheHitRate,
  formatExactCount,
  formatLocalDate,
  periodIsUsable,
  roundedDelta,
  selectCacheComparisonRows,
  sourceStatusTranslationKey,
  CACHE_COMPARISON_BACKEND_TO_AGENT,
  type ReportComparisonPeriod,
} from "./reportCacheComparison";

export interface CacheComparisonAgentMeta {
  label: string;
  brand: BrandIconName;
  color: string;
}

export interface ReportCacheComparisonProps {
  data: CacheHitComparison | null;
  loading: boolean;
  error: boolean;
  agentVisibility: AgentVisibility;
  agentScope: string;
  /** 当前报告范围内实际有数据的 Agent id（用于决定是否显示 Cursor 不可用）。 */
  reportAgentIds: readonly string[];
  agentMeta: Record<string, CacheComparisonAgentMeta>;
  /** 手选具体远端设备时没有可靠的按来源命中率统计。 */
  deviceUnavailable: boolean;
  scopeNote: string;
  /** 当前选中的本期与上一等长本地自然日区间（由报告页的已解析范围计算）。 */
  period: ReportComparisonPeriod | null;
}

export function sourceMetaOf(
  agentId: string,
  agentMeta: Record<string, CacheComparisonAgentMeta>
): CacheComparisonAgentMeta {
  return (
    agentMeta[agentId] ?? {
      label:
        agentId === "cursor"
          ? "Cursor"
          : agentId === "opencodego"
            ? "OpenCode"
            : agentId === "minimax"
              ? "MiniMax Code"
              : agentId,
      brand: "zai",
      color: "#64748b",
    }
  );
}

function PeriodCell({
  kind,
  label,
  period,
}: {
  kind: "current" | "previous";
  label: string;
  period: CacheHitPeriod;
}) {
  const { locale, t } = useI18n();
  const usable = periodIsUsable(period);
  const unit = t("report.cacheCompare.tokenUnit");
  const metricValue = (value: number | null) =>
    value === null ? "—" : `${formatExactCount(value, locale)} ${unit}`;
  return (
    <div className={`cache-compare__period cache-compare__period--${kind}`}>
      <div className="cache-compare__label">{label}</div>
      <div
        className={`cache-compare__rate ${
          usable ? "" : "cache-compare__rate--missing"
        }`}
      >
        {formatCacheHitRate(usable ? period.cache_hit_rate : null)}
      </div>
      <div className="cache-compare__meta">
        {t("report.cacheCompare.sample", {
          known: formatExactCount(period.known_samples, locale),
          requests: formatExactCount(period.requests, locale),
        })}
      </div>
      <div className="cache-compare__meta cache-compare__metric">
        <span className="cache-compare__metric-label">
          {t("report.cacheCompare.readLabel")}
        </span>{" "}
        <span className="cache-compare__metric-value">
          {metricValue(period.cache_read_tokens)}
        </span>
      </div>
      <div className="cache-compare__meta cache-compare__metric">
        <span className="cache-compare__metric-label">
          {t("report.cacheCompare.inputTotalLabel")}
        </span>{" "}
        <span className="cache-compare__metric-value">
          {metricValue(period.denominator_tokens)}
        </span>
      </div>
    </div>
  );
}

function ComparisonRow({
  row,
  agentMeta,
}: {
  row: CacheHitSourceComparison;
  agentMeta: Record<string, CacheComparisonAgentMeta>;
}) {
  const { t } = useI18n();
  const agentId =
    CACHE_COMPARISON_BACKEND_TO_AGENT[
      row.source as keyof typeof CACHE_COMPARISON_BACKEND_TO_AGENT
    ] ?? row.source;
  const meta = sourceMetaOf(agentId, agentMeta);
  const tone = cacheComparisonTone(row.delta_percentage_points);
  const delta = roundedDelta(row.delta_percentage_points);
  const comparable = row.status === "comparable" && delta !== null;
  const deltaText = !comparable
    ? t("report.cacheCompare.deltaUnknown")
    : tone === "down"
      ? t("report.cacheCompare.deltaDown", { delta: Math.abs(delta).toFixed(2) })
      : tone === "up"
        ? t("report.cacheCompare.deltaUp", { delta: Math.abs(delta).toFixed(2) })
        : t("report.cacheCompare.deltaFlat");
  const reasonKey = sourceStatusTranslationKey(row.status) as MessageKey;
  const reason =
    row.status === "comparable"
      ? null
      : t(reasonKey, {
          date: row.earliest_ms
            ? formatLocalDate(row.earliest_ms)
            : "—",
        });
  const basisKey =
    row.basis === "separate_input_cache_read_cache_write"
      ? "report.cacheCompare.basisSeparate"
      : "report.cacheCompare.basisIncluded";
  return (
    <div
      className="cache-compare__row"
      data-source={agentId}
      data-status={row.status}
    >
      <div className="cache-compare__source">
        <span className="cache-compare__source-head">
          <span className="cache-compare__source-icon" style={{ color: meta.color }}>
            <BrandIcon brand={meta.brand} className="h-3.5 w-3.5" />
          </span>
          <span className="cache-compare__source-name">{meta.label}</span>
        </span>
        <div className="cache-compare__basis">{t(basisKey)}</div>
      </div>
      <PeriodCell
        kind="current"
        label={t("report.cacheCompare.current")}
        period={row.current}
      />
      <PeriodCell
        kind="previous"
        label={t("report.cacheCompare.previous")}
        period={row.previous}
      />
      <div className="cache-compare__delta-wrap">
        <span
          className={`cache-compare__delta cache-compare__delta--${tone}`}
          title={reason ?? undefined}
        >
          {deltaText}
        </span>
        {reason && (
          <div className="cache-compare__reason">{reason}</div>
        )}
      </div>
    </div>
  );
}

export function ReportCacheComparison({
  data,
  loading,
  error,
  agentVisibility,
  agentScope,
  reportAgentIds,
  agentMeta,
  deviceUnavailable,
  scopeNote,
  period,
}: ReportCacheComparisonProps) {
  const { t } = useI18n();
  // 防御旧区间结果在切换瞬间残留：数据的两期边界必须与当前所选区间一致；
  // 不一致时按加载中处理，不显示任何旧数值。
  const dataMatchesPeriod =
    data === null ||
    period === null ||
    (data.from_ms === period.currentFromMs &&
      data.to_ms === period.currentToMs &&
      data.prev_from_ms === period.previousFromMs &&
      data.prev_to_ms === period.previousToMs);
  const effectiveData = dataMatchesPeriod ? data : null;
  const effectiveLoading = loading || (data !== null && !dataMatchesPeriod);
  const selection = selectCacheComparisonRows(effectiveData, {
    agentVisibility: agentVisibility as unknown as Record<string, boolean>,
    agentScope,
    cursorInReport: reportAgentIds.includes("cursor"),
  });
  return (
    <SectionCard
      className="report-card cache-compare-card"
      title={t("report.cacheCompare.title")}
      action={
        <span className="cache-compare__scope" title={scopeNote}>
          {scopeNote}
        </span>
      }
    >
      <div className="cache-compare">
        <div className="cache-compare__periods">
          <span className="cache-compare__pill">
            {t("report.cacheCompare.current")}{" "}
            {period
              ? comparisonDateRange(period.currentFromMs, period.currentToMs)
              : "—"}
          </span>
          <span className="cache-compare__pill">
            {t("report.cacheCompare.previous")}{" "}
            {period
              ? comparisonDateRange(period.previousFromMs, period.previousToMs)
              : "—"}
          </span>
          {period?.includesToday && (
            <span className="cache-compare__hint">
              {t("report.cacheCompare.includesToday")}
            </span>
          )}
        </div>
        {deviceUnavailable ? (
          <div className="cache-compare__notice">
            {t("report.cacheCompare.deviceUnavailable")}
          </div>
        ) : error ? (
          <div className="cache-compare__notice cache-compare__notice--error">
            {t("report.cacheCompare.loadError")}
          </div>
        ) : effectiveLoading && !effectiveData ? (
          <div className="cache-compare__notice">
            {t("report.cacheCompare.loading")}
          </div>
        ) : selection.rows.length === 0 && !selection.cursorUnavailable ? (
          <div className="cache-compare__notice">
            {t("report.cacheCompare.empty")}
          </div>
        ) : (
          <>
            <div className="cache-compare__rows">
              {selection.rows.map((row) => (
                <ComparisonRow key={row.source} row={row} agentMeta={agentMeta} />
              ))}
              {selection.cursorUnavailable && (
                <div
                  className="cache-compare__row cache-compare__row--unavailable"
                  data-source="cursor"
                  data-status="unavailable"
                >
                  <div className="cache-compare__source">
                    <span className="cache-compare__source-head">
                      <span
                        className="cache-compare__source-icon"
                        style={{ color: sourceMetaOf("cursor", agentMeta).color }}
                      >
                        <BrandIcon
                          brand={sourceMetaOf("cursor", agentMeta).brand}
                          className="h-3.5 w-3.5"
                        />
                      </span>
                      <span className="cache-compare__source-name">
                        {sourceMetaOf("cursor", agentMeta).label}
                      </span>
                    </span>
                  </div>
                  <div className="cache-compare__reason cache-compare__cursor-reason">
                    {t("report.cacheCompare.cursorUnavailable")}
                  </div>
                </div>
              )}
            </div>
            <div className="cache-compare__foot">
              {t("report.cacheCompare.footnote")}
            </div>
          </>
        )}
      </div>
    </SectionCard>
  );
}
