import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { PROVIDER_HISTORY_UPDATED } from "../agentVisibility";
import { currentLoginHistory } from "../agentQuota";
import { getAgentQuotaHistory } from "../api";
import type { AgentQuotaSnapshot } from "../types";

// Gemini usage counts sessions across logins. Its subscription belongs to a
// single login/project and can change while a report is still loading.
export function useGeminiHistory(
  enabled: boolean,
  from: (now: number) => number,
  mode: "all" | "latestPerSource",
) {
  const [rows, setRows] = useState<AgentQuotaSnapshot[]>([]);
  const version = useRef(0);
  const active = useRef(enabled);

  const invalidate = useCallback(() => {
    version.current++;
    setRows([]);
  }, []);

  // Share the initial history scan with the other CLI sources. Keep Gemini
  // outside the report so a delayed usage/sync result cannot restore old rows.
  const readHistory = useCallback(async (fromMs: number, toMs: number, source?: "gemini") => {
    const id = ++version.current;
    const history = await getAgentQuotaHistory(fromMs, toMs, mode, source).catch(() => []);
    if (active.current && id === version.current) {
      setRows(currentLoginHistory(history.filter(row => row.source === "gemini")));
    }
    return history.filter(row => row.source !== "gemini");
  }, [mode]);

  const refresh = useCallback(() => {
    if (!enabled) return;
    const now = Date.now();
    void readHistory(from(now), now + 1, "gemini");
  }, [enabled, from, readHistory]);

  useLayoutEffect(() => {
    active.current = enabled;
    if (!enabled) {
      setRows([]);
      return;
    }
    let disposed = false;
    const subscription = listen<{ provider: string }>(PROVIDER_HISTORY_UPDATED, ({ payload }) => {
      if (!disposed && payload?.provider === "gemini") refresh();
    });
    return () => {
      disposed = true;
      active.current = false;
      version.current++;
      void subscription.then(stop => stop()).catch(() => {});
    };
  }, [enabled, refresh]);

  const displayed = enabled ? { gemini: rows[rows.length - 1]?.login_period ?? null } : undefined;
  return { rows, readHistory, refresh, invalidate, displayed };
}
