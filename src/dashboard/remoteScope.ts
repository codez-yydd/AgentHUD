/** 远端同步可用性/设备范围的共享纯判定（主对比页、总览页、窄对比窗共用）。 */
import type { SyncConfig } from "../types";

/** 同步基础可用（已启用且有设备 token）；具体设备筛选不依赖本机 device_id。 */
export function isRemoteSyncUsable(
  config: SyncConfig | null | undefined
): boolean {
  return !!config?.enabled && !!config.device_token;
}

/** 与 Rust today_usage::remote_usage_exclusion 同口径：本机 device_id 非空白
 *  且同步基础可用时，all 汇总才能可靠排除本机、避免重复计入。 */
export function canExcludeLocalDevice(
  config: SyncConfig | null | undefined
): boolean {
  return (
    isRemoteSyncUsable(config) &&
    typeof config?.device_id === "string" &&
    config.device_id.trim().length > 0
  );
}

export interface CompareRemotePlan {
  /** 同步不可用时具体设备筛选需安全回落本机（重跑本机代际） */
  resetToLocal: boolean;
  /** 当前筛选是否应该发远端请求 */
  useRemote: boolean;
  /** all 无法可靠排除本机时：仅本机 + 现有弱提示 */
  degraded: boolean;
}

/** 对比页远端可用性计划：all 需可靠排除本机；具体设备只需基础同步可用；
 *  local 永不查远端。同步不可用时具体设备筛选由调用方重置为 local。 */
export function compareRemotePlan(
  config: SyncConfig | null | undefined,
  deviceFilter: string
): CompareRemotePlan {
  const specific = deviceFilter !== "all" && deviceFilter !== "local";
  if (!isRemoteSyncUsable(config)) {
    return { resetToLocal: specific, useRemote: false, degraded: false };
  }
  if (deviceFilter === "local") {
    return { resetToLocal: false, useRemote: false, degraded: false };
  }
  if (deviceFilter === "all") {
    const canExclude = canExcludeLocalDevice(config);
    return {
      resetToLocal: false,
      useRemote: canExclude,
      degraded: !canExclude,
    };
  }
  return { resetToLocal: false, useRemote: true, degraded: false };
}
