/**
 * 用量报告「失败与重试」纯逻辑：复用上批缓存对比的来源筛选，仅解释后端
 * 聚合的状态/重试计数与已知估算费用。无 React / IPC / 原始请求数据。
 */
import type {
  CacheHitComparison,
  CacheHitSourceComparison,
  Currency,
  RequestOutcomeSummary,
} from "../types";
import type { TFn } from "../i18n";
import { formatTaskCost } from "./sessions/taskTimeline";
import {
  selectCacheComparisonRows,
  type CacheComparisonSelectionOptions,
} from "./reportCacheComparison";

export type RequestOutcomeCostState =
  | "unavailable"
  | "empty"
  | "complete"
  | "partial"
  | "none";

/**
 * 区分「没有相关请求」「全部有价（含真实零价）」「部分缺价/Token 不完整」
 * 与「全部无价」。No known price must never be rendered as $0.00.
 */
export function requestOutcomeCostState(
  outcome: RequestOutcomeSummary
): RequestOutcomeCostState {
  if (
    outcome.cost_error ||
    outcome.status === "error" ||
    outcome.status === "no_data" ||
    outcome.status === "missing_fields" ||
    outcome.related_requests === null
  ) {
    return "unavailable";
  }
  if (outcome.related_requests === 0) return "empty";
  if (outcome.related_unpriced_requests === 0) return "complete";
  if (outcome.related_priced_requests === 0) return "none";
  return "partial";
}

/** Known estimated cost for the deduplicated related union, or — if not known. */
export function requestOutcomeCostText(
  outcome: RequestOutcomeSummary,
  currency: Currency
): string {
  if (outcome.related_requests === null) return "—";
  const cost =
    currency === "cny" ? outcome.related_cost_cny : outcome.related_cost_usd;
  if (cost === null || !Number.isFinite(cost)) return "—";
  return formatTaskCost(cost, currency);
}

/** Unknown status/retry rows or partially priced rows make the shown cost partial. */
export function requestOutcomeCostIsPartial(outcome: RequestOutcomeSummary): boolean {
  return (
    !outcome.cost_error &&
    outcome.related_requests !== null &&
    outcome.related_requests > 0 &&
    (outcome.related_partial || outcome.related_unpriced_requests > 0)
  );
}

export type RequestOutcomeSelectionOptions = CacheComparisonSelectionOptions;

export interface RequestOutcomeSelection {
  rows: CacheHitSourceComparison[];
  cursorUnavailable: boolean;
}

/**
 * 与缓存对比共用同一来源可见性/Agent 筛选与 Cursor 可用性判断；但缓存
 * 对比的 no_data 行仍可能带有有效的状态/重试聚合（例如来源本就不提供缓存
 * 字段却提供失败重试记录），不能随缓存卡一起被过滤。仅当两边都没有数据
 * 时才隐藏该来源，旧响应缺 request_outcomes 的行也保持“不可用”说明。
 */
export function selectRequestOutcomeRows(
  data: CacheHitComparison | null,
  options: RequestOutcomeSelectionOptions
): RequestOutcomeSelection {
  const selected = selectCacheComparisonRows(data, {
    ...options,
    includeCacheNoData: true,
  });
  return {
    rows: selected.rows.filter(
      (row) =>
        row.status !== "no_data" ||
        (row.request_outcomes != null &&
          row.request_outcomes.status !== "no_data")
    ),
    cursorUnavailable: selected.cursorUnavailable,
  };
}

export function outcomeNotes(outcome: RequestOutcomeSummary, t: TFn): string[] {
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
