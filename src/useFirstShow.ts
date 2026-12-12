import { useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * 预建窗口只启动常驻服务。首次显示后保留已挂载的界面和编辑状态。
 * 原生可见性覆盖启动置顶、冷建和 WebView 重载，焦点事件覆盖后续托盘唤起。
 */
export function useFirstShow(): boolean {
  const [shown, setShown] = useState(() => !isTauri());
  useEffect(() => {
    if (shown) return;
    let live = true;
    let unlisten: (() => void) | undefined;
    const activate = () => {
      if (live) setShown(true);
    };
    const visible = () => {
      if (!document.hidden) activate();
    };
    window.addEventListener("focus", activate);
    window.addEventListener("pointerdown", activate, true);
    document.addEventListener("visibilitychange", visible);
    void (async () => {
      const win = getCurrentWindow();
      // 先注册再读状态，避免在两步之间漏掉首次 show。
      const stop = await win.onFocusChanged(({ payload }) => {
        if (payload) activate();
      });
      if (!live) {
        stop();
        return;
      }
      unlisten = stop;
      if (await win.isVisible()) activate();
    })().catch(activate); // 旧运行时 / 权限不足时沿用原来的立即挂载。
    return () => {
      live = false;
      unlisten?.();
      window.removeEventListener("focus", activate);
      window.removeEventListener("pointerdown", activate, true);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [shown]);
  return shown;
}
