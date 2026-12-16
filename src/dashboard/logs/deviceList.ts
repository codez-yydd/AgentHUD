/**
 * 请求日志页远端设备清单的同步身份隔离缓存与设备口径解析。
 *
 * 缓存只存在本窗口模块内存里，键包含服务地址、令牌短指纹与本机 device_id；
 * 不把 token 原值写入键/值，也不落盘凭据。
 */
import { selectableRemoteDevices } from "../../api";
import type {
  DeviceInfo,
  RequestLogScope,
  SyncConfig,
} from "../../types";

export const LOGS_DEVICE_LIST_FRESH_MS = 60_000;
export const LOGS_DEVICE_LIST_TIMEOUT_MS = 5_000;

export type LogsDeviceListStatus = "idle" | "loading" | "ready" | "failed";

/** 只存同步配置的不可逆短指纹，避免令牌原值进入缓存键。 */
function tokenFingerprint(token: string): string {
  let hash = 2166136261;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** 当前同步身份：服务地址 + token 指纹 + 本机 device_id；同步禁用返回 null。 */
export function logsDeviceListIdentity(
  config: SyncConfig | null | undefined
): string | null {
  if (!config || !config.enabled || !config.device_token) return null;
  return [
    "logs",
    encodeURIComponent((config.server_url ?? "").trim()),
    tokenFingerprint(config.device_token),
    encodeURIComponent(config.device_id ?? ""),
  ].join("|");
}

interface DeviceListCacheEntry {
  list: DeviceInfo[];
  at: number;
}

const deviceListCache = new Map<string, DeviceListCacheEntry>();

export function cachedLogsDeviceList(
  identity: string,
  now = Date.now()
): DeviceInfo[] | null {
  const entry = deviceListCache.get(identity);
  if (!entry) return null;
  if (now - entry.at >= LOGS_DEVICE_LIST_FRESH_MS) {
    deviceListCache.delete(identity);
    return null;
  }
  return entry.list;
}

export function storeLogsDeviceList(
  identity: string,
  list: DeviceInfo[],
  now = Date.now()
): void {
  deviceListCache.set(identity, { list, at: now });
  // 只保留少量身份条目，避免反复切换账号时无限累积。
  while (deviceListCache.size > 8) {
    const oldest = [...deviceListCache.entries()].sort(
      (a, b) => a[1].at - b[1].at
    )[0];
    if (!oldest) break;
    deviceListCache.delete(oldest[0]);
  }
}

export function clearLogsDeviceListCache(): void {
  deviceListCache.clear();
}

export interface LogsDeviceScopePlan {
  effectiveDevice: string;
  selectedDevice: string | null;
  scope: RequestLogScope;
  waitingForDeviceList: boolean;
  /** 当前身份列表成功且具体偏好仍在 selectableRemoteDevices 中 */
  validatedDevice: boolean;
  /** 当前身份列表成功确认偏好设备不存在，需要回退并写回 all */
  fallbackToAll: boolean;
}

/**
 * 结合当前同步身份/偏好/列表状态解析实际请求口径：
 * - 同步禁用：本机；
 * - all / local：不等设备列表；
 * - 具体设备：列表未返回前等待（不先用旧口径查一次）；成功且通过
 *   selectableRemoteDevices 校验后查该设备；成功但不存在回 all；失败/超时
 *   安全回本机且保留偏好。
 */
export function resolveLogsDeviceScope(
  config: SyncConfig | null | undefined,
  preference: string,
  listStatus: LogsDeviceListStatus,
  devices: DeviceInfo[]
): LogsDeviceScopePlan {
  const syncEnabled = !!config?.enabled && !!config?.device_token;
  if (!syncEnabled) {
    return {
      effectiveDevice: "local",
      selectedDevice: null,
      scope: "local",
      waitingForDeviceList: false,
      validatedDevice: false,
      fallbackToAll: false,
    };
  }
  if (preference === "all" || preference === "local") {
    return {
      effectiveDevice: preference,
      selectedDevice: null,
      scope: preference === "all" ? "all" : "local",
      waitingForDeviceList: false,
      validatedDevice: false,
      fallbackToAll: false,
    };
  }
  if (listStatus === "ready") {
    const validated = selectableRemoteDevices(
      devices,
      config?.device_id
    ).some((device) => device.device_id === preference);
    if (validated) {
      return {
        effectiveDevice: preference,
        selectedDevice: preference,
        scope: "all",
        waitingForDeviceList: false,
        validatedDevice: true,
        fallbackToAll: false,
      };
    }
    return {
      effectiveDevice: "all",
      selectedDevice: null,
      scope: "all",
      waitingForDeviceList: false,
      validatedDevice: false,
      fallbackToAll: true,
    };
  }
  if (listStatus === "failed") {
    return {
      effectiveDevice: "local",
      selectedDevice: null,
      scope: "local",
      waitingForDeviceList: false,
      validatedDevice: false,
      fallbackToAll: false,
    };
  }
  return {
    effectiveDevice: "local",
    selectedDevice: null,
    scope: "local",
    waitingForDeviceList: true,
    validatedDevice: false,
    fallbackToAll: false,
  };
}
