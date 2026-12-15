import type { HudBarUsage } from "../../island/types";
import { QUOTA_TIMER_MAX_MS, syncQuotaExpiry } from "../../quotaExpiry";

export interface AgentUsageState {
  usage: HudBarUsage | null;
  now: number;
  delay: number | null;
}

/** 同一 now 完成窗口清理与下一次到期计时。 */
export function syncAgentUsageState(
  usage: HudBarUsage | null,
  now: number
): AgentUsageState {
  if (!usage) return { usage, now, delay: null };
  const sync = syncQuotaExpiry(usage, now);
  return { usage: sync.usage, now, delay: sync.delay };
}

/** 首帧只在还没有任何数据（包括已到达的推送）时采纳。 */
export function acceptAgentUsageSnapshot(
  current: AgentUsageState,
  snapshot: HudBarUsage,
  now: number
): AgentUsageState {
  if (current.usage) return current;
  return syncAgentUsageState(snapshot, now);
}

/** 一次性计时/可见恢复时，按当前最新状态重新清理并续排。 */
export function advanceAgentUsageState(
  current: AgentUsageState,
  now: number
): AgentUsageState {
  if (!current.usage) return current;
  return syncAgentUsageState(current.usage, now);
}

/** 排定时器前按真实时刻校正：state.now + delay 已过期则返回 0 立即推进；
 *  时钟回拨等情况下仍保留长延时上限。 */
export function agentUsageTimerDelay(
  state: Pick<AgentUsageState, "now" | "delay">,
  nowMs: number
): number | null {
  if (state.delay == null) return null;
  const remaining = state.now + state.delay - nowMs;
  return Math.max(0, Math.min(QUOTA_TIMER_MAX_MS, remaining));
}
