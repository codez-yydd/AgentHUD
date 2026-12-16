/**
 * 远端设备清单的共享身份隔离缓存、5 秒超时与去重请求。
 *
 * 所有桌面端入口（总览 / DataCache / 对比 / 报告 / 日志 / 灵动岛用量）都走
 * 这里：缓存键是服务地址 + 令牌短指纹 + 本机 device_id，不保存令牌原值；
 * 失败/超时不写缓存且自动清掉在途条目，下一轮可以重试；较旧请求的迟到结果
 * 不能回填当前身份。all/local 查询不需要等清单，只有具体设备在查询前用
 * selectableRemoteDevices 验证（见 resolveRemoteDeviceScope / isSelectableRemoteDevice）。
 */
import { listRemoteDevices, selectableRemoteDevices } from "../api";
import type { DeviceInfo, SyncConfig } from "../types";
import {
  canExcludeLocalDevice,
  compareRemotePlan,
  isRemoteSyncUsable,
  remoteDeviceListIdentity,
} from "./remoteScope";

export const REMOTE_DEVICES_FRESH_MS = 60_000;
export const REMOTE_DEVICES_TIMEOUT_MS = 5_000;

export type RemoteDeviceListStatus =
  | "idle"
  | "loading"
  | "ready"
  | "failed";

interface DeviceListCacheEntry {
  list: DeviceInfo[];
  at: number;
}

interface PendingRequest {
  promise: Promise<DeviceInfo[] | null>;
  invalidate: () => void;
}

const deviceListCache = new Map<string, DeviceListCacheEntry>();
const pendingRequests = new Map<string, PendingRequest>();
/** 全部清空/混入新身份时递增；旧请求捕获的代数不同就不能写缓存。 */
let cacheEpoch = 0;

export function cachedRemoteDevices(
  identity: string,
  now = Date.now()
): DeviceInfo[] | null {
  const entry = deviceListCache.get(identity);
  if (!entry) return null;
  if (now - entry.at >= REMOTE_DEVICES_FRESH_MS || now < entry.at) {
    deviceListCache.delete(identity);
    return null;
  }
  return entry.list;
}

export function storeRemoteDevices(
  identity: string,
  list: DeviceInfo[],
  now = Date.now()
): void {
  deviceListCache.set(identity, { list, at: now });
  // 只保留少量身份条目，避免反复切换账号时无限累积。
  while (deviceListCache.size > 12) {
    const oldest = [...deviceListCache.entries()].sort(
      (a, b) => a[1].at - b[1].at
    )[0];
    if (!oldest) break;
    deviceListCache.delete(oldest[0]);
  }
}

/** 配置/设备管理变更后清空清单缓存，并让所有在途清单请求失效。 */
export function clearRemoteDevicesCache(): void {
  cacheEpoch++;
  deviceListCache.clear();
  const pending = [...pendingRequests.values()];
  pendingRequests.clear();
  for (const request of pending) request.invalidate();
}

export interface RequestRemoteDevicesOptions {
  /** 忽略新鲜缓存，强制走一轮 IPC；同身份仍在途时复用那一轮。 */
  force?: boolean;
  /** 失效同身份旧在途轮次并从网络重取（激活/重读新确认时用），旧响应
   *  resolve null，不得回填。 */
  fresh?: boolean;
  timeoutMs?: number;
  fetch?: () => Promise<DeviceInfo[]>;
  now?: () => number;
}

/**
 * 读取某同步身份的远端设备清单：新鲜缓存立即命中；失败/超时 resolve null
 * 且不写缓存；同一身份的并发调用共用一个在途 Promise。最多等待 5 秒。
 */
export function requestRemoteDevices(
  identity: string | null | undefined,
  options: RequestRemoteDevicesOptions = {}
): Promise<DeviceInfo[] | null> {
  if (!identity) return Promise.resolve(null);
  const nowFn = options.now ?? Date.now;
  if (options.fresh) {
    // 激活/重读时旧轮次即使仍在途也不能复用：它可能属于上一轮清单。
    pendingRequests.get(identity)?.invalidate();
  } else if (!options.force) {
    const cached = cachedRemoteDevices(identity, nowFn());
    if (cached) return Promise.resolve(cached);
  }
  const inflight = pendingRequests.get(identity);
  if (inflight) return inflight.promise;
  const startedEpoch = cacheEpoch;
  let settled = false;
  let resolvePromise: (value: DeviceInfo[] | null) => void = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = (list: DeviceInfo[] | null) => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    const current = pendingRequests.get(identity);
    if (current?.promise === promise) pendingRequests.delete(identity);
    if (list && startedEpoch === cacheEpoch) {
      storeRemoteDevices(identity, list, nowFn());
    }
    resolvePromise(list);
  };

  const promise = new Promise<DeviceInfo[] | null>((resolve) => {
    resolvePromise = resolve;
  });
  const pending: PendingRequest = {
    promise,
    invalidate: () => finish(null),
  };
  pendingRequests.set(identity, pending);
  timer = setTimeout(
    () => finish(null),
    options.timeoutMs ?? REMOTE_DEVICES_TIMEOUT_MS
  );
  Promise.resolve()
    .then(() => (options.fetch ? options.fetch() : listRemoteDevices()))
    .then((list) => {
      if (startedEpoch !== cacheEpoch) {
        finish(null);
        return;
      }
      finish(Array.isArray(list) ? list : []);
    })
    .catch(() => finish(null));
  return promise;
}

/** 具体远端设备必须仍在当前身份的 selectableRemoteDevices 清单里。 */
export function selectableRemoteDeviceExists(
  config: SyncConfig | null | undefined,
  deviceId: string,
  devices: DeviceInfo[] | null | undefined
): boolean {
  return (
    !!devices &&
    selectableRemoteDevices(devices, config?.device_id).some(
      (device) => device.device_id === deviceId
    )
  );
}

export interface RemoteDeviceScopePlan {
  effectiveDevice: string;
  selectedDevice: string | null;
  scope: "all" | "local";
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
 *   安全回本机且保留偏好供下一次重试。
 */
export function resolveRemoteDeviceScope(
  config: SyncConfig | null | undefined,
  preference: string,
  listStatus: RemoteDeviceListStatus,
  devices: DeviceInfo[]
): RemoteDeviceScopePlan {
  const syncEnabled = isRemoteSyncUsable(config);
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
    // 汇总口径必须能排除本机；缺/空白本机 ID 时只可按本机查询，但具体
    // 设备筛选仍可经当前身份清单验证后使用。
    if (preference === "all" && !canExcludeLocalDevice(config)) {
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
      effectiveDevice: preference,
      selectedDevice: null,
      scope: preference === "all" ? "all" : "local",
      waitingForDeviceList: false,
      validatedDevice: false,
      fallbackToAll: false,
    };
  }
  if (listStatus === "ready") {
    const validated = selectableRemoteDeviceExists(config, preference, devices);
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
    const effectiveDevice = canExcludeLocalDevice(config) ? "all" : "local";
    return {
      effectiveDevice,
      selectedDevice: null,
      scope: effectiveDevice,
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

/** 同一身份的设备清单请求去重（测试/旧调用方兼容的纯包装）。 */
export function getOrStartDeviceListRequest(
  requests: Map<string, Promise<DeviceInfo[] | null>>,
  identity: string,
  start: () => Promise<DeviceInfo[] | null>
): Promise<DeviceInfo[] | null> {
  const existing = requests.get(identity);
  if (existing) return existing;
  const promise = start();
  requests.set(identity, promise);
  return promise;
}

export { remoteDeviceListIdentity };

/**
 * 远端查询前的统一闸门：all 必须能可靠排除本机；local 永不查询；具体设备
 * 必须先等当前身份清单（共享最多 5 秒）并通过 selectableRemoteDevices 校验。
 * 这是 DataCache/对比等异步入口使用的可离线注入测试的纯异步策略。
 */
export async function canQueryRemoteScope(
  config: SyncConfig | null | undefined,
  deviceFilter: string,
  options?: RequestRemoteDevicesOptions
): Promise<boolean> {
  if (!compareRemotePlan(config, deviceFilter).useRemote) return false;
  if (deviceFilter === "all") return true;
  if (deviceFilter === "local") return false;
  const list = await requestRemoteDevices(
    remoteDeviceListIdentity(config),
    options
  );
  return selectableRemoteDeviceExists(config, deviceFilter, list);
}
