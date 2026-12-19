import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import {
  REMOTE_UPDATE_COMMAND_EVENT,
  REMOTE_UPDATE_STATE_EVENT,
  type RemoteUpdateCommand,
  type RemoteUpdateState,
} from "../../updaterEvents";

const PANEL_TARGET = "panel";
const UpdateContext = createContext<RemoteUpdateState | null>(null);

// The sidebar and About page share one listener and one startup snapshot.
export function RemoteUpdateProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<RemoteUpdateState | null>(null);

  useEffect(() => {
    let disposed = false;
    let unlistenState: (() => void) | undefined;
    listen<RemoteUpdateState | null>(REMOTE_UPDATE_STATE_EVENT, (event) => {
      if (!disposed) setState(event.payload);
    })
      .then((unlisten) => {
        // effect 已清理（StrictMode 双挂载 / 快速卸载）时立即退订
        if (disposed) unlisten();
        else {
          unlistenState = unlisten;
          // 等监听注册后再请求快照，避免错过面板的即时响应。
          send("sync");
        }
      })
      .catch(() => {
        /* 静默：收不到广播时更新区块停留在「未收到状态」形态 */
      });
    return () => {
      disposed = true;
      unlistenState?.();
    };
  }, []);

  return <UpdateContext.Provider value={state}>{children}</UpdateContext.Provider>;
}

function send(command: RemoteUpdateCommand) {
  emitTo(PANEL_TARGET, REMOTE_UPDATE_COMMAND_EVENT, command).catch((e) => {
    console.warn(`[update] 更新命令 ${command} 未送达（面板不在线）:`, e);
  });
}

export function useRemoteUpdateState() {
  return [useContext(UpdateContext), send] as const;
}
