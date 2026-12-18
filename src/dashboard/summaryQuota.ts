import {
  MINIMAX_UNAVAILABLE_KEY,
  MINIMAX_WEEKLY_UNLIMITED_KEY,
  opencodeGoCredentialSource,
  preferredPlanEntry,
} from "../agentQuota";
import type { ProviderQuotaEntry, ProviderQuotaWindow } from "../types";

interface SummaryQuotaContent {
  metrics: unknown[];
  empty?: string;
  weeklyUnlimited?: boolean;
}

/** 无值周不限量也是一条有效结论，不能因为 metrics 为空就把额度区藏掉。 */
export function summaryQuotaHasContent(agent: SummaryQuotaContent): boolean {
  return agent.metrics.length > 0 || !!agent.empty || !!agent.weeklyUnlimited;
}

/** 无值周不限量只显示卡头徽标，不再画「暂无额度数据」或空白占位行。 */
export function summaryQuotaShowsEmpty(agent: SummaryQuotaContent): boolean {
  return agent.metrics.length === 0 && !agent.weeklyUnlimited && !!agent.empty;
}

/** planMetrics 只接收真正的百分比窗口；合成 key 即使误带 usedPercent 也
 * 不能变成数字，避免“周额度不限量”旁再出现一行伪百分比。 */
export function percentageQuotaWindows(
  entry: ReturnType<typeof preferredPlanEntry>
): (ProviderQuotaWindow & { usedPercent: number })[] {
  return (entry?.windows ?? []).filter(
    (window): window is ProviderQuotaWindow & { usedPercent: number } =>
      window.key !== MINIMAX_WEEKLY_UNLIMITED_KEY &&
      window.key !== MINIMAX_UNAVAILABLE_KEY &&
      window.usedPercent != null
  );
}

/** 单账号沿用摘要。OpenCode 本地统计跨账号，只在没有可用官方读数时回退。 */
export function summaryCredentialGroup(
  provider: "opencodego" | "minimax" | "gemini" | "deepseek",
  entries: ProviderQuotaEntry[] = [],
  nowMs = Date.now()
) {
  if (entries.length < 2) return;
  if (provider === "opencodego") {
    const preferred = preferredPlanEntry(provider, entries, nowMs);
    entries = entries.filter(entry => {
      const source = opencodeGoCredentialSource(entry.credentialId);
      return source === "official" || (source === "local" && preferred?.credentialId === "local");
    });
  }
  if (entries.length >= 2) return { provider, entries };
}
