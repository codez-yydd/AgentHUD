/**
 * 总览页 / 请求日志页共用的同步配置快路径（模块级缓存 + 超时兜底）。
 *
 * 两页都要等「同步配置」才能确定数据范围口径（本机 / 全部设备），而配置是
 * 本地文件读取、两页会先后或反复读取：
 *  - 模块级缓存：任一页读到有效配置后记下，后续读取命中即立即 resolve，
 *    不再等一轮 IPC（重进页面不重复等待）；
 *  - 读取失败 / 超时按 null（未启用同步）处理，不卡首屏；null 不进缓存
 *    （下次读取仍会重试），瞬时的读取失败不会抹掉已知的有效配置；
 *  - refresh = true：跳过缓存快路径，强制走一轮 IPC 并刷新缓存（总览页每次
 *    取数都用它：面板里刚改过同步开关的话，范围控件不该停在旧状态）。
 *
 * 并发约束：只有最新启动且未超时/未被失效的真实 IPC 读取可写缓存；旧响应
 * 仍正常返回给各自调用方，但不覆盖较新的缓存。clear 会立即使清空前在途
 * 读取失效（返回 null），避免旧身份复活或交付给调用方；清空后的新读取
 * 不受影响。缓存命中不发起 IPC，也不影响在途刷新的写入资格。
 *
 * 缓存只存在于本窗口的 JS 模块内存里，不落盘；进程退出即失效。
 */
import { getSyncConfig } from "../api";
import { subscribeSyncConfigChanged } from "../syncConfigEvents";
import { clearRemoteDevicesCache } from "./remoteDevices";
import type { SyncConfig } from "../types";

/** 配置等待上限：超时按「未启用同步」处理（不卡首屏） */
const SYNC_CONFIG_TIMEOUT_MS = 5000;

/** 最近一次读到的有效配置（模块级记忆；null = 尚未读到过） */
let cachedSyncConfig: SyncConfig | null = null;

/** 真实 IPC 读取的启动序号；仅最新启动的读取有写缓存资格。 */
let latestReadId = 0;
/** 在途真实读取的失效回调（clear 立即将其结果置为 null）。 */
const pendingReadInvalidators = new Set<() => void>();
/** clear 代数：供在途消费者（如导出）同步核对是否已清空失效。 */
let clearGeneration = 0;

export type SyncConfigCacheStatus = "ready" | "pending" | "failed";
export interface SyncConfigCacheEvent {
  config: SyncConfig | null;
  status: SyncConfigCacheStatus;
  clearGeneration: number;
}
type SyncConfigCacheListener = (event: SyncConfigCacheEvent) => void;
const listeners = new Set<SyncConfigCacheListener>();

function emitSyncConfigCache(status: SyncConfigCacheStatus) {
  const event: SyncConfigCacheEvent = {
    config: status === "ready" ? cachedSyncConfig : null,
    status,
    clearGeneration,
  };
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      /* 单个订阅方异常不影响共享缓存与其它页面 */
    }
  }
}

/** 轻量订阅共享配置的 clear / 成功更新 / 无缓存失败事件（不发起 IPC）。 */
export function subscribeSyncConfigCache(
  listener: SyncConfigCacheListener
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSyncConfigClearGeneration(): number {
  return clearGeneration;
}

/** 当前是否有真实 IPC 读取在途（供清空后的消费者判断是否已有新读取接手）。 */
export function isSyncConfigReadInFlight(): boolean {
  return pendingReadInvalidators.size > 0;
}

export function clearSyncConfigCache() {
  cachedSyncConfig = null;
  clearGeneration++;
  // 先结清清空前的在途读取（使其返回 null 且不再写缓存），再通知订阅方；
  // 这样订阅回调里立即发起的新读取不会被这次 clear 误取消。
  const invalidators = [...pendingReadInvalidators];
  for (const invalidate of invalidators) invalidate();
  emitSyncConfigCache("pending");
}

/** 同步 peek（不发 IPC）：供懒初始化 useState 用——命中缓存的页面首帧即为
 *  「配置就绪」状态，范围控件不短暂禁用、数据范围不回落本机口径。 */
export function peekSyncConfigCached(): SyncConfig | null {
  return cachedSyncConfig;
}

/** 读取同步配置：默认命中缓存立即返回（不发 IPC）；refresh = true 强制走
 *  一轮 IPC 并刷新缓存。读取失败 / 超时（SYNC_CONFIG_TIMEOUT_MS）resolve
 *  null，调用方按未启用同步处理（本 Promise 不 reject）。 */
export function readSyncConfigCached(
  options: { refresh?: boolean } = {}
): Promise<SyncConfig | null> {
  if (!options.refresh && cachedSyncConfig != null) {
    return Promise.resolve(cachedSyncConfig);
  }
  const readId = ++latestReadId;
  return new Promise((resolve) => {
    let settled = false;
    let invalidate = () => {};
    let timer: number | undefined;
    const settle = (value: SyncConfig | null, failed = false) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      pendingReadInvalidators.delete(invalidate);
      if (failed && readId === latestReadId && cachedSyncConfig == null) {
        emitSyncConfigCache("failed");
      }
      resolve(value);
    };
    invalidate = () => settle(null);
    pendingReadInvalidators.add(invalidate);
    timer = window.setTimeout(
      () => settle(null, true),
      SYNC_CONFIG_TIMEOUT_MS
    );
    getSyncConfig()
      .catch(() => null)
      .then((config) => {
        if (settled) return;
        const result = config ?? null;
        if (result != null && readId === latestReadId) {
          cachedSyncConfig = result;
          emitSyncConfigCache("ready");
          settle(result);
          return;
        }
        settle(
          result,
          result == null &&
            readId === latestReadId &&
            cachedSyncConfig == null
        );
      });
  });
}

/**
 * 订阅同步配置/设备管理的跨窗失效通知：每个事件在本窗口只清一次共享配置
 * 缓存，再通知页面重读。只由显式写入广播触发，不监听普通缓存命中/成功
 * 读取，因此不会形成刷新环。返回取消订阅函数。
 */
const invalidationListeners = new Set<(local: boolean) => void>();
let invalidationStop: (() => void) | null = null;

export function subscribeSyncConfigInvalidated(
  listener: (local: boolean) => void
): () => void {
  invalidationListeners.add(listener);
  if (!invalidationStop) {
    invalidationStop = subscribeSyncConfigChanged((local) => {
      clearSyncConfigCache();
      // 设备改名/合并/清理后旧清单与旧设备名也不能复用。
      clearRemoteDevicesCache();
      for (const current of [...invalidationListeners]) {
        try {
          current(local);
        } catch {
          /* 单个页面失败不影响其他订阅方 */
        }
      }
    });
  }
  return () => {
    invalidationListeners.delete(listener);
    if (invalidationListeners.size === 0 && invalidationStop) {
      invalidationStop();
      invalidationStop = null;
    }
  };
}
