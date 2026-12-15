import {
  hudAccountDisplay,
  hudOpencodeGoOrigin,
} from "../hudOpencodeOrigin";
import type { HudBarAgent } from "./types";

export interface IslandOpenCodeGoBadge {
  origin: "local" | "official" | null;
  sourceLabel: "本地估算" | "官方" | null;
  accountText: string | null;
  localRisk: string | null;
}

/** 灵动岛收起条与展开卡共用：来源只由原始 id + 当前有效窗口决定，
 *  备注只做展示/去重，不参与判定。 */
export function islandOpencodeGoBadge(
  agent: HudBarAgent,
  nowMs: number
): IslandOpenCodeGoBadge {
  const origin = hudOpencodeGoOrigin(agent, nowMs);
  const account = hudAccountDisplay(agent);
  return {
    origin,
    sourceLabel: origin === "local"
      ? "本地估算"
      : origin === "official"
        ? "官方"
        : null,
    accountText: account
      ? account.named
        ? `备注「${account.text}」`
        : account.text
      : null,
    localRisk: origin === "local"
      ? "本机估算可能包含其他账号的用量"
      : null,
  };
}
