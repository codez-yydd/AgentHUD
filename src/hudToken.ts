import type { AgentTokenBucket } from "./api";

/** 详情卡直方图的小时桶上限（与 hud-main 的 CHART_BARS 同源）。 */
export const TOKEN_CHART_BARS = 24;

export interface TokenRequest {
  source: string;
  seq: number;
  day: string;
}

export type TokenRequestSettlement = "accept" | "stale" | "expired";
export type TokenFailureAction = "ignore" | "keep" | "clear";

/** 每个 source 独立按“后发请求”号判旧响应；跨本地自然日直接失效。 */
export class TokenRequestGate {
  private readonly latest = new Map<string, number>();

  begin(source: string, day: string): TokenRequest {
    const seq = (this.latest.get(source) ?? 0) + 1;
    this.latest.set(source, seq);
    return { source, seq, day };
  }

  settle(request: TokenRequest, nowDay: string): TokenRequestSettlement {
    if (this.latest.get(request.source) !== request.seq) return "stale";
    if (request.day !== nowDay) return "expired";
    return "accept";
  }
}

export function tokenFailureAction(
  settlement: TokenRequestSettlement,
  hasCache: boolean
): TokenFailureAction {
  if (settlement === "stale") return "ignore";
  if (settlement === "expired") return "clear";
  return hasCache ? "keep" : "clear";
}

export type TokenEmptyState = "unknown" | "noRecent" | "hourlyUnavailable";

export interface TokenHeaderPart {
  kind: "day" | "total";
  tokens: number;
}

export interface TokenSegmentSums {
  input: number;
  output: number;
  cache: number;
}

export interface TokenSummaryInput {
  todayTokens?: unknown;
  todayRequests?: unknown;
  dayTokens?: unknown;
  dayRequests?: unknown;
  totalTokens?: unknown;
  totalRequests?: unknown;
  buckets?: unknown;
}

export interface TokenCardModel {
  header: {
    visible: boolean;
    parts: TokenHeaderPart[];
    fallbackZeroDay: boolean;
  };
  summary: {
    visible: boolean;
    todayTokens: number | null;
    dayTokens: number | null;
    dayRequests: number | null;
    totalTokens: number | null;
  };
  hourly: {
    hasBuckets: boolean;
    hasData: boolean;
    buckets: AgentTokenBucket[];
    sums: TokenSegmentSums | null;
    peak: AgentTokenBucket | null;
  };
  emptyState: TokenEmptyState | null;
}

function count(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : null;
}

function readBucket(value: unknown): AgentTokenBucket | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const tokens = count(raw.tokens);
  const requests = count(raw.requests);
  const inputTokens = count(raw.inputTokens);
  const outputTokens = count(raw.outputTokens);
  const cacheTokens = count(raw.cacheTokens);
  if (
    typeof raw.label !== "string" ||
    raw.label.trim().length === 0 ||
    tokens === null ||
    requests === null ||
    inputTokens === null ||
    outputTokens === null ||
    cacheTokens === null
  ) {
    return null;
  }
  return {
    label: raw.label,
    tokens,
    requests,
    inputTokens,
    outputTokens,
    cacheTokens,
  };
}

const HOUR_BUCKET_LABEL = /^(?:[01]\d|2[0-3]):00$/;

/**
 * 非整点滚动 24h 窗口可能横跨 25 个本地小时桶（首尾为部分小时）。
 * 仅在恰好 25 个完整有效的 HH:00 桶、且 Token 与请求总数同时匹配后端
 * 精确 24h 汇总时保留整条轴；否则返回 null 走旧的“先取最后 24 个”回退。
 * 不要求首尾标签相同：DST 回拨/跨小时可能出现同标签或不同标签。
 */
function fullHourAxis(
  rawBuckets: unknown[],
  dayTokens: number | null,
  dayRequests: number | null
): AgentTokenBucket[] | null {
  if (
    rawBuckets.length !== TOKEN_CHART_BARS + 1 ||
    dayTokens === null ||
    dayRequests === null
  ) {
    return null;
  }
  const buckets: AgentTokenBucket[] = [];
  for (const raw of rawBuckets) {
    const bucket = readBucket(raw);
    if (!bucket || !HOUR_BUCKET_LABEL.test(bucket.label)) return null;
    buckets.push(bucket);
  }
  const tokens = buckets.reduce((sum, bucket) => sum + bucket.tokens, 0);
  const requests = buckets.reduce((sum, bucket) => sum + bucket.requests, 0);
  if (!Number.isSafeInteger(tokens) || !Number.isSafeInteger(requests)) {
    return null;
  }
  return tokens === dayTokens && requests === dayRequests ? buckets : null;
}

/**
 * 汇总与小时趋势各自判断：汇总只要有已证实的正数（含仅请求、仅历史累计），
 * 或存在小时桶/真实柱子，就保留已知字段与合法 0；全零且连小时桶都没有时
 * 保持未知占位。缺小时信息不能把已知汇总丢掉，也不能拿汇总捏造桶/峰值。
 */
export function buildTokenCardModel(data: TokenSummaryInput | null): TokenCardModel {
  const todayTokens = data ? count(data.todayTokens) : null;
  const todayRequests = data ? count(data.todayRequests) : null;
  const dayTokens = data ? count(data.dayTokens) : null;
  const dayRequests = data ? count(data.dayRequests) : null;
  const totalTokens = data ? count(data.totalTokens) : null;
  const totalRequests = data ? count(data.totalRequests) : null;
  const known = [
    todayTokens,
    todayRequests,
    dayTokens,
    dayRequests,
    totalTokens,
    totalRequests,
  ];
  const hasKnownSummary = known.some((value) => value !== null);
  const summaryPositive = known.some((value) => value !== null && value > 0);
  const rawBuckets = data && Array.isArray(data.buckets) ? data.buckets : [];
  const recent =
    fullHourAxis(rawBuckets, dayTokens, dayRequests) ??
    rawBuckets
      .slice(-TOKEN_CHART_BARS)
      .map(readBucket)
      .filter((bucket): bucket is AgentTokenBucket => bucket !== null);
  const hasBuckets = recent.length > 0;
  const hasHourlyData = recent.some((bucket) => bucket.tokens > 0);
  const bucketActivity = recent.some(
    (bucket) => bucket.tokens > 0 || bucket.requests > 0
  );
  const summaryVisible = hasKnownSummary && (summaryPositive || hasBuckets);
  const recentActive =
    (todayTokens ?? 0) > 0 ||
    (todayRequests ?? 0) > 0 ||
    (dayTokens ?? 0) > 0 ||
    (dayRequests ?? 0) > 0 ||
    bucketActivity;
  const recentKnownZero =
    todayTokens === 0 &&
    todayRequests === 0 &&
    dayTokens === 0 &&
    dayRequests === 0 &&
    !bucketActivity;

  const parts: TokenHeaderPart[] = [];
  if (summaryVisible) {
    if (dayTokens !== null && dayTokens > 0) {
      parts.push({ kind: "day", tokens: dayTokens });
    }
    if (
      totalTokens !== null &&
      totalTokens > 0 &&
      (dayTokens === null || dayTokens === 0 || totalTokens > dayTokens)
    ) {
      parts.push({ kind: "total", tokens: totalTokens });
    }
  }
  const fallbackZeroDay =
    summaryVisible && parts.length === 0 && dayTokens === 0;

  const sums = hasHourlyData
    ? recent.reduce<TokenSegmentSums>(
        (acc, bucket) => {
          const total = Math.max(0, bucket.tokens);
          const cache = Math.min(total, Math.max(0, bucket.cacheTokens));
          const output = Math.min(
            total - cache,
            Math.max(0, bucket.outputTokens)
          );
          acc.input += Math.max(0, total - cache - output);
          acc.output += output;
          acc.cache += cache;
          return acc;
        },
        { input: 0, output: 0, cache: 0 }
      )
    : null;
  const peak = hasHourlyData
    ? recent.reduce<AgentTokenBucket | null>(
        (best, bucket) =>
          !best || bucket.tokens > best.tokens ? bucket : best,
        null
      )
    : null;

  let emptyState: TokenEmptyState | null = null;
  if (!hasHourlyData) {
    if (recentActive) {
      emptyState = "hourlyUnavailable";
    } else if (hasBuckets) {
      emptyState = "noRecent";
    } else if (summaryVisible && summaryPositive && recentKnownZero) {
      emptyState = "noRecent";
    } else if (summaryVisible && summaryPositive) {
      emptyState = "hourlyUnavailable";
    } else {
      emptyState = "unknown";
    }
  }

  return {
    header: {
      visible: summaryVisible,
      parts,
      fallbackZeroDay,
    },
    summary: {
      visible: summaryVisible,
      todayTokens: summaryVisible ? todayTokens : null,
      dayTokens: summaryVisible ? dayTokens : null,
      dayRequests: summaryVisible ? dayRequests : null,
      totalTokens: summaryVisible ? totalTokens : null,
    },
    hourly: {
      hasBuckets,
      hasData: hasHourlyData,
      buckets: hasBuckets ? recent : [],
      sums,
      peak,
    },
    emptyState,
  };
}
