import {
  opencodeGoCredentialSource,
  type OpencodeGoOrigin,
} from "./agentQuota";
import { isExpiredQuotaWindow } from "./quotaExpiry";

const OPENCODE_PREFIX = "opencodego:";

export interface HudOriginQuota {
  usedPct: number;
  resetAt: number | null;
}

export interface HudOriginAgent {
  id?: unknown;
  source: string;
  status?: string | null;
  quotas: readonly HudOriginQuota[];
}

/** 原始 id 的身份判定，不看状态与额度窗口。用于决定本地固定备注是否
 *  属于来源本身（过期时也不能把它当账号名展示）。 */
export function hudOpencodeGoIdentity(
  agent: Pick<HudOriginAgent, "id" | "source">
): OpencodeGoOrigin | null {
  if (agent.source !== "opencodego") return null;
  if (typeof agent.id !== "string" || !agent.id.startsWith(OPENCODE_PREFIX)) {
    return null;
  }
  return opencodeGoCredentialSource(agent.id.slice(OPENCODE_PREFIX.length));
}

/** 仅普通、当前有效的 OpenCode Go 额度条目返回来源。id 必须原样带
 *  opencodego: 前缀，凭证后缀交给 agentQuota 的严格判定；account/message
 *  不参与。 */
export function hudOpencodeGoOrigin(
  agent: HudOriginAgent,
  nowMs: number
): OpencodeGoOrigin | null {
  if (agent.status) return null;
  const origin = hudOpencodeGoIdentity(agent);
  if (!origin) return null;
  const current = agent.quotas.some((quota) =>
    Number.isFinite(quota.usedPct) &&
    quota.usedPct >= 0 &&
    quota.usedPct <= 100 &&
    !isExpiredQuotaWindow(quota.resetAt, nowMs)
  );
  return current ? origin : null;
}

export interface HudAccountDisplay {
  text: string;
  /** true 表示备注文字刚好等于来源标签，展示时必须明确标为账号名。 */
  named: boolean;
}

const SOURCE_LIKE_ACCOUNTS = new Set([
  "本地估算",
  "local estimate",
  "官方",
  "official",
]);

/** 条与详情共用：本地固定备注“本地估算”只由原始本地 id 去掉；其它
 *  同名备注保留并标记为账号名。其它服务原样返回。 */
export function hudAccountDisplay(
  agent: Pick<HudOriginAgent, "id" | "source"> & { account?: unknown }
): HudAccountDisplay | null {
  if (typeof agent.account !== "string") return null;
  const text = agent.account.trim();
  if (!text) return null;
  if (agent.source !== "opencodego") return { text, named: false };
  const identity = hudOpencodeGoIdentity(agent);
  const normalized = text.toLocaleLowerCase();
  if (
    identity === "local" &&
    (text === "本地估算" || normalized === "local estimate")
  ) {
    return null;
  }
  return {
    text,
    named: SOURCE_LIKE_ACCOUNTS.has(normalized),
  };
}
