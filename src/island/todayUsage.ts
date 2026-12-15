import type { TodayUsageTotals } from "./types";

export interface TodayUsageRecord {
  value: TodayUsageTotals;
  /** 有效毫秒时间戳；缺失/非法时为 null，兼容无 updatedAt 的旧数据。 */
  updatedAt: number | null;
  /** 请求发起序或推送到达序，用于时间戳无法比较时防旧值回退。 */
  sequence: number;
}

const MAX_DATE_MS = 8_640_000_000_000_000;

function validTimestamp(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_DATE_MS
    ? value
    : null;
}

function normalizeTodayUsage(value: unknown): Omit<TodayUsageRecord, "sequence"> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const currency =
    typeof raw.currency === "string" ? raw.currency.trim().toUpperCase() : "";
  if (
    typeof raw.tokens !== "number" ||
    !Number.isSafeInteger(raw.tokens) ||
    raw.tokens < 0 ||
    typeof raw.cost !== "number" ||
    !Number.isFinite(raw.cost) ||
    raw.cost < 0 ||
    (currency !== "USD" && currency !== "CNY")
  ) {
    return null;
  }
  const updatedAt = validTimestamp(raw.updatedAt);
  return {
    value: {
      tokens: raw.tokens,
      cost: raw.cost,
      currency,
      updatedAt: updatedAt ?? 0,
    },
    updatedAt,
  };
}

function shouldReplace(
  current: TodayUsageRecord,
  candidate: Omit<TodayUsageRecord, "sequence">,
  sequence: number
): boolean {
  if (current.updatedAt !== null) {
    // 已知有效时间戳时，无时间戳的兼容旧数据不能覆盖它。
    if (candidate.updatedAt === null) return false;
    if (candidate.updatedAt !== current.updatedAt) {
      return candidate.updatedAt > current.updatedAt;
    }
  }
  return sequence > current.sequence;
}

/**
 * 合并一份今日用量读数：双方都有有效 updatedAt 时较新者优先；时间戳相等或
 * 至少一方缺少有效时间戳时按来源序（请求发起或推送到达）决胜。候选无有效
 * 时间戳时不能覆盖已有有效时间戳读数。返回同一引用表示应忽略这份输入。
 */
export function mergeTodayUsage(
  current: TodayUsageRecord | null,
  incoming: unknown,
  sequence: number
): TodayUsageRecord | null {
  const candidate = normalizeTodayUsage(incoming);
  if (!candidate) return current;
  if (current && !shouldReplace(current, candidate, sequence)) return current;
  return { ...candidate, sequence };
}
