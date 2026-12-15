/** HUD/灵动岛共用的额度窗口到期过滤。只处理这两个 provider：其它来源
 *  的 resetAt 语义不同，原样保留。所有函数都不修改输入。 */
const EXPIRING_SOURCES = new Set(["opencodego", "minimax"]);

/** setTimeout 的安全上限（略小于 2^31-1）；长窗口到期后由调用方续排。 */
export const QUOTA_TIMER_MAX_MS = 2_147_000_000;

interface QuotaWindowLike {
  resetAt: number | null;
}

interface QuotaAgentLike<W extends QuotaWindowLike> {
  source: string;
  status?: string;
  quotas: W[];
  balance?: unknown;
}

interface QuotaUsageLike<A extends QuotaAgentLike<QuotaWindowLike>> {
  agents: A[];
}

export function isExpiringQuotaSource(source: string): boolean {
  return EXPIRING_SOURCES.has(source);
}

/** 有限 resetAt 且 <= 当前毫秒即过期；没有重置时间或无 finite 值保留。 */
export function isExpiredQuotaWindow(
  resetAt: number | null | undefined,
  nowMs: number
): boolean {
  return typeof resetAt === "number" &&
    Number.isFinite(resetAt) &&
    resetAt <= nowMs;
}

/** 只过滤目标来源的过期窗口；agent 身份/账号/套餐/状态/数量全部保留。 */
export function pruneExpiredQuotaUsage<
  W extends QuotaWindowLike,
  A extends QuotaAgentLike<W>,
  U extends QuotaUsageLike<A>,
>(usage: U, nowMs: number): U {
  let changed = false;
  const agents = usage.agents.map((agent) => {
    if (!isExpiringQuotaSource(agent.source)) return agent;
    const quotas = agent.quotas.filter(
      (window) => !isExpiredQuotaWindow(window.resetAt, nowMs)
    );
    if (quotas.length === agent.quotas.length) return agent;
    changed = true;
    return { ...agent, quotas } as A;
  });
  return changed ? ({ ...usage, agents } as U) : usage;
}

/** 最近一个仍有效的目标来源 resetAt；没有则 null。 */
export function nextQuotaExpiryAt<
  W extends QuotaWindowLike,
  A extends QuotaAgentLike<W>,
>(usage: QuotaUsageLike<A> | null | undefined, nowMs: number): number | null {
  let next: number | null = null;
  for (const agent of usage?.agents ?? []) {
    if (!isExpiringQuotaSource(agent.source)) continue;
    for (const window of agent.quotas) {
      const resetAt = window.resetAt;
      if (resetAt == null || !Number.isFinite(resetAt) || resetAt <= nowMs) continue;
      if (next == null || resetAt < next) next = resetAt;
    }
  }
  return next;
}

/** 一次性定时用延迟；长窗口压到安全上限，触发后调用方续排。 */
export function nextQuotaExpiryDelay<
  W extends QuotaWindowLike,
  A extends QuotaAgentLike<W>,
>(usage: QuotaUsageLike<A> | null | undefined, nowMs: number): number | null {
  const at = nextQuotaExpiryAt(usage, nowMs);
  return at == null ? null : Math.min(QUOTA_TIMER_MAX_MS, Math.max(0, at - nowMs));
}

/** 用同一个 now 完成“清过期窗口 + 算下一次延迟”，避免两次 Date.now()
 *  跨过 resetAt 时漏掉当前到期点。 */
export function syncQuotaExpiry<
  W extends QuotaWindowLike,
  A extends QuotaAgentLike<W>,
  U extends QuotaUsageLike<A>,
>(usage: U, nowMs: number): {
  usage: U;
  changed: boolean;
  delay: number | null;
} {
  const next = pruneExpiredQuotaUsage(usage, nowMs);
  return {
    usage: next,
    changed: next !== usage,
    delay: nextQuotaExpiryDelay(next, nowMs),
  };
}

/** 目标来源、无余额、无窗口且无 status：仅表示窗口到期后暂无当前额度。
 *  真实的 unavailable/usage 占位仍带 status，继续走原提示。 */
export function isResetOnlyQuotaAgent(agent: {
  source: string;
  status?: string;
  quotas: unknown[];
  balance?: unknown;
}): boolean {
  return isExpiringQuotaSource(agent.source) &&
    agent.status == null &&
    agent.quotas.length === 0 &&
    !agent.balance;
}
