/**
 * 用量报告（主窗口）的「失败与重试」紧凑分析。复用同一次缓存对比 IPC
 * 的当前期状态/重试聚合；不读取请求明细，不改导出/分享卡或窄窗。
 */
import { BrandIcon } from "../BrandIcon";
import type { AgentVisibility } from "../agentVisibility";
import { useI18n, type TFn } from "../i18n";
import { SectionCard } from "../layout";
import type {
  CacheHitComparison,
  CacheHitSourceComparison,
  Currency,
  RequestOutcomeSummary,
} from "../types";
import {
  comparisonDateRange,
  formatExactCount,
  CACHE_COMPARISON_BACKEND_TO_AGENT,
  type ReportComparisonPeriod,
} from "./reportCacheComparison";
import {
  requestOutcomeCostIsPartial,
  requestOutcomeCostState,
  requestOutcomeCostText,
  selectRequestOutcomeRows,
} from "./reportRequestOutcomes";
import {
  sourceMetaOf,
  type CacheComparisonAgentMeta,
} from "./ReportCacheComparisonCard";

export interface ReportRequestOutcomesProps {
  data: CacheHitComparison | null;
  loading: boolean;
  error: boolean;
  agentVisibility: AgentVisibility;
  agentScope: string;
  reportAgentIds: readonly string[];
  agentMeta: Record<string, CacheComparisonAgentMeta>;
  deviceUnavailable: boolean;
  scopeNote: string;
  period: ReportComparisonPeriod | null;
  currency: Currency;
}

function OutcomeMetric({
  metric,
  label,
  value,
  partial,
  note,
}: {
  metric: string;
  label: string;
  value: string;
  partial?: boolean;
  note?: string;
}) {
  return (
    <div className="outcome__metric" data-outcome-metric={metric}>
      <dt>{label}</dt>
      <dd>
        {value}
        {partial && value !== "—" ? "*" : ""}
      </dd>
      {note && <div className="outcome__coverage">{note}</div>}
    </div>
  );
}

function outcomeNotes(outcome: RequestOutcomeSummary, t: TFn): string[] {
  const notes: string[] = [];
  if (outcome.status_missing) {
    if (!outcome.retry_missing) {
      notes.push(t("report.requestOutcomes.missingStatus"));
    }
  } else if (outcome.status_unknown_rows > 0) {
    notes.push(
      t("report.requestOutcomes.unknownStatus", { n: outcome.status_unknown_rows })
    );
  }
  if (outcome.retry_missing) {
    if (!outcome.status_missing) {
      notes.push(t("report.requestOutcomes.missingRetry"));
    }
  } else if (outcome.retry_unknown_rows > 0) {
    notes.push(
      t("report.requestOutcomes.unknownRetry", { n: outcome.retry_unknown_rows })
    );
  }
  if (outcome.related_partial) {
    notes.push(
      t(
        outcome.related_requests === null
          ? "report.requestOutcomes.noConfirmed"
          : "report.requestOutcomes.partialConfirmed"
      )
    );
  }
  if (outcome.cost_error) {
    notes.push(t("report.requestOutcomes.costError"));
  } else {
    const costState = requestOutcomeCostState(outcome);
    if (costState === "partial") {
      notes.push(t("report.requestOutcomes.partialPricing"));
    } else if (costState === "none") {
      notes.push(t("report.requestOutcomes.noPricing"));
    }
  }
  return notes;
}

function OutcomeRow({
  row,
  agentMeta,
  currency,
}: {
  row: CacheHitSourceComparison;
  agentMeta: Record<string, CacheComparisonAgentMeta>;
  currency: Currency;
}) {
  const { t, locale } = useI18n();
  const agentId =
    CACHE_COMPARISON_BACKEND_TO_AGENT[
      row.source as keyof typeof CACHE_COMPARISON_BACKEND_TO_AGENT
    ] ?? row.source;
  const meta = sourceMetaOf(agentId, agentMeta);
  const source = (
    <span className="outcome__source-head">
      <span className="outcome__source-icon" style={{ color: meta.color }}>
        <BrandIcon brand={meta.brand} className="h-3.5 w-3.5" />
      </span>
      <span className="outcome__source-name">{meta.label}</span>
    </span>
  );
  const outcome = row.request_outcomes;
  if (!outcome) {
    return (
      <div
        className="outcome__row outcome__row--unavailable"
        data-source={agentId}
        data-status="unavailable"
      >
        <div className="outcome__head">{source}</div>
        <p className="outcome__reason">{t("report.requestOutcomes.unavailable")}</p>
      </div>
    );
  }
  if (outcome.status === "error") {
    return (
      <div className="outcome__row" data-source={agentId} data-status="error">
        <div className="outcome__head">{source}</div>
        <p className="outcome__reason outcome__reason--error">
          {t("report.requestOutcomes.readError")}
        </p>
      </div>
    );
  }
  if (outcome.status === "no_data") {
    return (
      <div className="outcome__row" data-source={agentId} data-status="no_data">
        <div className="outcome__head">{source}</div>
        <p className="outcome__reason">{t("report.requestOutcomes.noData")}</p>
      </div>
    );
  }
  const count = (value: number | null) =>
    value === null ? "—" : formatExactCount(value, locale);
  if (outcome.status_missing && outcome.retry_missing) {
    // 来源本来就不提供这两列（并非一定是旧库）：只报来源、总数和限制，
    // 不铺 7 个横杠或重复说明。
    return (
      <div
        className="outcome__row outcome__row--compact"
        data-source={agentId}
        data-status={outcome.status}
      >
        <div className="outcome__head outcome__compact-head">
          {source}
          <span className="outcome__compact-total" data-outcome-metric="total">
            {t("report.requestOutcomes.total")} {count(outcome.requests)}
          </span>
        </div>
        <p className="outcome__reason">
          {t("report.requestOutcomes.sourceUnavailable")}
        </p>
      </div>
    );
  }
  const statusPartial =
    outcome.status_missing || outcome.status_unknown_rows > 0;
  const retryPartial = outcome.retry_missing || outcome.retry_unknown_rows > 0;
  const notes = outcomeNotes(outcome, t);
  return (
    <div
      className="outcome__row"
      data-source={agentId}
      data-status={outcome.status}
    >
      <div className="outcome__head">{source}</div>
      <dl className="outcome__metrics">
        <OutcomeMetric
          metric="total"
          label={t("report.requestOutcomes.total")}
          value={count(outcome.requests)}
        />
        <OutcomeMetric
          metric="failed"
          label={t("report.requestOutcomes.failed")}
          value={count(outcome.failed_requests)}
          partial={statusPartial}
        />
        <OutcomeMetric
          metric="cancelled"
          label={t("report.requestOutcomes.cancelled")}
          value={count(outcome.cancelled_requests)}
          partial={statusPartial}
        />
        <OutcomeMetric
          metric="retryRequests"
          label={t("report.requestOutcomes.retryRequests")}
          value={count(outcome.retry_requests)}
          partial={retryPartial}
        />
        <OutcomeMetric
          metric="retryAttempts"
          label={t("report.requestOutcomes.retryAttempts")}
          value={count(outcome.retry_attempts)}
          partial={retryPartial}
        />
        <OutcomeMetric
          metric="related"
          label={t("report.requestOutcomes.related")}
          value={count(outcome.related_requests)}
          partial={outcome.related_partial}
        />
        <OutcomeMetric
          metric="cost"
          label={t("report.requestOutcomes.cost")}
          value={requestOutcomeCostText(outcome, currency)}
          partial={requestOutcomeCostIsPartial(outcome)}
          note={
            !outcome.cost_error &&
            outcome.related_requests !== null &&
            outcome.related_requests > 0 &&
            outcome.related_unpriced_requests > 0
              ? t("report.requestOutcomes.pricedCoverage", {
                  priced: formatExactCount(
                    outcome.related_priced_requests,
                    locale
                  ),
                  related: formatExactCount(outcome.related_requests, locale),
                })
              : undefined
          }
        />
      </dl>
      {notes.length > 0 && (
        <p className="outcome__notes">
          {notes.map((note, index) => (
            <span key={index}>{note}</span>
          ))}
        </p>
      )}
    </div>
  );
}

export function ReportRequestOutcomes({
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
  currency,
}: ReportRequestOutcomesProps) {
  const { t } = useI18n();
  // Same stale-data guard as the cache card: old period results are treated as
  // loading, never shown under a newly selected interval.
  const dataMatchesPeriod =
    data === null ||
    period === null ||
    (data.from_ms === period.currentFromMs &&
      data.to_ms === period.currentToMs &&
      data.prev_from_ms === period.previousFromMs &&
      data.prev_to_ms === period.previousToMs);
  const effectiveData = dataMatchesPeriod ? data : null;
  const effectiveLoading = loading || (data !== null && !dataMatchesPeriod);
  const selection = selectRequestOutcomeRows(effectiveData, {
    agentVisibility: agentVisibility as unknown as Record<string, boolean>,
    agentScope,
    cursorInReport: reportAgentIds.includes("cursor"),
  });
  return (
    <SectionCard
      className="report-card outcome-card"
      title={t("report.requestOutcomes.title")}
      action={
        <span className="outcome__scope" title={scopeNote}>
          {scopeNote}
        </span>
      }
    >
      <div className="outcome">
        <div className="outcome__meta">
          <span className="cache-compare__pill">
            {period
              ? t("report.requestOutcomes.range", {
                  range: comparisonDateRange(period.currentFromMs, period.currentToMs),
                })
              : t("report.requestOutcomes.rangeEmpty")}
          </span>
          {period?.includesToday && (
            <span className="cache-compare__hint">
              {t("report.cacheCompare.includesToday")}
            </span>
          )}
        </div>
        {deviceUnavailable ? (
          <div className="outcome__notice">
            {t("report.requestOutcomes.deviceUnavailable")}
          </div>
        ) : error ? (
          <div className="outcome__notice outcome__notice--error">
            {t("report.requestOutcomes.loadError")}
          </div>
        ) : effectiveLoading && !effectiveData ? (
          <div className="outcome__notice">
            {t("report.requestOutcomes.loading")}
          </div>
        ) : selection.rows.length === 0 && !selection.cursorUnavailable ? (
          <div className="outcome__notice">
            {t("report.requestOutcomes.empty")}
          </div>
        ) : (
          <>
            <div className="outcome__rows">
              {selection.rows.map((row) => (
                <OutcomeRow
                  key={row.source}
                  row={row}
                  agentMeta={agentMeta}
                  currency={currency}
                />
              ))}
              {selection.cursorUnavailable && (
                <div
                  className="outcome__row outcome__row--unavailable"
                  data-source="cursor"
                  data-status="unavailable"
                >
                  <div className="outcome__head">
                    <span className="outcome__source-head">
                      <span
                        className="outcome__source-icon"
                        style={{ color: sourceMetaOf("cursor", agentMeta).color }}
                      >
                        <BrandIcon
                          brand={sourceMetaOf("cursor", agentMeta).brand}
                          className="h-3.5 w-3.5"
                        />
                      </span>
                      <span className="outcome__source-name">
                        {sourceMetaOf("cursor", agentMeta).label}
                      </span>
                    </span>
                  </div>
                  <p className="outcome__reason outcome__reason--cursor">
                    {t("report.requestOutcomes.cursorUnavailable")}
                  </p>
                </div>
              )}
            </div>
            <p className="outcome__foot">{t("report.requestOutcomes.footnote")}</p>
          </>
        )}
      </div>
    </SectionCard>
  );
}
