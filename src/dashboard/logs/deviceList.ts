/**
 * 请求日志页远端设备清单的兼容入口：缓存、超时、身份隔离与口径解析已统一
 * 到 ../remoteDevices（所有桌面入口共用）。
 */
import { selectableRemoteDevices } from "../../api";
import type {
  DeviceInfo,
  SyncConfig,
} from "../../types";
import {
  REMOTE_DEVICES_FRESH_MS,
  REMOTE_DEVICES_TIMEOUT_MS,
  cachedRemoteDevices,
  clearRemoteDevicesCache,
  remoteDeviceListIdentity,
  resolveRemoteDeviceScope,
  storeRemoteDevices,
  type RemoteDeviceListStatus,
  type RemoteDeviceScopePlan,
} from "../remoteDevices";

export const LOGS_DEVICE_LIST_FRESH_MS = REMOTE_DEVICES_FRESH_MS;
export const LOGS_DEVICE_LIST_TIMEOUT_MS = REMOTE_DEVICES_TIMEOUT_MS;

export type LogsDeviceListStatus = RemoteDeviceListStatus;

/** 当前日志同步身份：服务地址 + 令牌指纹 + 本机 device_id；未启用返回 null。 */
export function logsDeviceListIdentity(
  config: SyncConfig | null | undefined
): string | null {
  return remoteDeviceListIdentity(config, "logs");
}

export function cachedLogsDeviceList(
  identity: string,
  now = Date.now()
): DeviceInfo[] | null {
  return cachedRemoteDevices(identity, now);
}

export function storeLogsDeviceList(
  identity: string,
  list: DeviceInfo[],
  now = Date.now()
): void {
  storeRemoteDevices(identity, list, now);
}

export function clearLogsDeviceListCache(): void {
  clearRemoteDevicesCache();
}

export type LogsDeviceScopePlan = RemoteDeviceScopePlan;

export function resolveLogsDeviceScope(
  config: SyncConfig | null | undefined,
  preference: string,
  listStatus: LogsDeviceListStatus,
  devices: DeviceInfo[]
): LogsDeviceScopePlan {
  return resolveRemoteDeviceScope(config, preference, listStatus, devices);
}

// Re-exported for callers that still import the old helper from this module.
export { selectableRemoteDevices };
