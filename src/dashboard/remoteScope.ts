/** 远端同步可用性/设备范围的共享纯判定（主对比页、总览页、窄对比窗共用）。 */
import type { SyncConfig } from "../types";


/** 只存配置的不可逆短指纹，避免把设备令牌原值写入缓存键/日志。 */
export function tokenFingerprint(token: string): string {
  let hash = 2166136261;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * 同一同步服务 + 账号令牌的身份（不含本机 device_id）：远端设备/用量缓存
 * 必须按它隔离。未启用同步或没有令牌时返回 null。
 */
export function syncBaseIdentity(
  config: SyncConfig | null | undefined
): string | null {
  if (!isRemoteSyncUsable(config)) return null;
  return `sync|${encodeURIComponent((config?.server_url ?? "").trim())}|${tokenFingerprint(
    config?.device_token ?? ""
  )}`;
}

/**
 * 同步配置的完整身份（服务 + 令牌指纹 + 本机 device_id）。设备列表与
 * 查询范围（all 排除本机）都依赖它；仍然不包含令牌原文。
 */
export function remoteDeviceListIdentity(
  config: SyncConfig | null | undefined,
  namespace = "devices"
): string | null {
  const base = syncBaseIdentity(config);
  if (!base) return null;
  return `${namespace}|${base}|${encodeURIComponent(config?.device_id ?? "")}`;
}

/** 当前配置是否是某条已确认设备列表所属的同一同步身份。 */
export function sameRemoteDeviceListIdentity(
  expected: string | null,
  config: SyncConfig | null | undefined,
  namespace = "devices"
): boolean {
  return expected != null && remoteDeviceListIdentity(config, namespace) === expected;
}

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
