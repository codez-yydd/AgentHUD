/**
 * 同步配置写入的轻量跨窗失效通知（不轮询、不携带配置/令牌）。
 *
 * 配置或设备管理命令成功后由 API 层广播；每个窗口只清一次共享配置缓存，
 * 页面再各自决定是否重读。同窗用 window 事件，其他桌面窗口用 Tauri 事件
 * （事件名沿用项目 zbar:// 前缀约定）。事件只含随机窗口来源标记，不落盘。
 */
import { emit, listen } from "@tauri-apps/api/event";

export const SYNC_CONFIG_CHANGED_EVENT = "zbar://sync-config-changed";
export const SYNC_CONFIG_CHANGED_LOCAL_EVENT = "zbar:sync-config-changed";

const ORIGIN_ID = `sync-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;

interface SyncConfigChangedPayload {
  origin?: string;
}

/** 通知本窗与所有其他桌面窗口：同步配置/设备清单已变化。 */
export function broadcastSyncConfigChanged(): void {
  const payload: SyncConfigChangedPayload = { origin: ORIGIN_ID };
  try {
    window.dispatchEvent(
      new CustomEvent(SYNC_CONFIG_CHANGED_LOCAL_EVENT, { detail: payload })
    );
  } catch {
    /* 浏览器预览 / 测试环境没有 window 时只走 Tauri 广播 */
  }
  try {
    void emit(SYNC_CONFIG_CHANGED_EVENT, payload).catch(() => {});
  } catch {
    /* 非 Tauri 环境没有事件桥 */
  }
}

/** 订阅其他窗口的失效广播；同窗广播由本地事件即时分发，避免重复处理。 */
export function subscribeSyncConfigChanged(
  listener: (local: boolean) => void
): () => void {
  let disposed = false;
  const onLocal = () => {
    if (!disposed) listener(true);
  };
  if (typeof window !== "undefined") {
    window.addEventListener(SYNC_CONFIG_CHANGED_LOCAL_EVENT, onLocal);
  }
  let unlisten: (() => void) | undefined;
  try {
    void listen<SyncConfigChangedPayload>(SYNC_CONFIG_CHANGED_EVENT, (event) => {
      if (disposed) return;
      if (event.payload?.origin === ORIGIN_ID) return;
      listener(false);
    })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => {});
  } catch {
    /* 非 Tauri 环境 */
  }
  return () => {
    disposed = true;
    if (typeof window !== "undefined") {
      window.removeEventListener(SYNC_CONFIG_CHANGED_LOCAL_EVENT, onLocal);
    }
    unlisten?.();
  };
}
