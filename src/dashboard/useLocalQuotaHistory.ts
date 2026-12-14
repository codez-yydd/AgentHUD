import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { PROVIDER_HISTORY_UPDATED } from "../agentVisibility";
import { currentLoginHistory } from "../agentQuota";
import { getAgentQuotaHistory } from "../api";
import type { AgentQuotaSnapshot } from "../types";

const sources = ["kimi", "gemini"] as const;
type Source = typeof sources[number];

export function hasIndependentHistory(id: string): id is Source {
  return id === "kimi" || id === "gemini";
}

// Session totals span logins. A panel refresh can replace a subscription
// while usage, remote totals or a different provider's history is in flight.
export function useLocalQuotaHistory(
  enabled: Record<Source, boolean>,
  from: (now: number) => number,
  mode: "all" | "latestPerSource",
) {
  const [history, setHistory] = useState<Record<Source, AgentQuotaSnapshot[]>>({ kimi: [], gemini: [] });
  const versions = useRef({ kimi: 0, gemini: 0 });
  const active = useRef(enabled);

  // Share the initial scan with all CLI sources. Each subscription has its
  // own sequence so overlapping updates cannot cancel one another.
  const readHistory = useCallback(async (fromMs: number, toMs: number, source?: Source) => {
    const requests = (source ? [source] : sources)
      .filter(id => active.current[id])
      .map(id => ({ id, version: ++versions.current[id] }));
    const samples = await getAgentQuotaHistory(fromMs, toMs, mode, source).catch(() => []);
    for (const { id, version } of requests) {
      if (version !== versions.current[id]) continue;
      const rows = currentLoginHistory(samples.filter(row => row.source === id));
      setHistory(prev => ({ ...prev, [id]: rows }));
    }
    return samples.filter(row => !hasIndependentHistory(row.source));
  }, [mode]);

  const refresh = useCallback((source: Source) => {
    if (!active.current[source]) return;
    const now = Date.now();
    void readHistory(from(now), now + 1, source);
  }, [from, readHistory]);

  const invalidate = useCallback((id: Source) => {
    versions.current[id]++;
    setHistory(prev => prev[id].length ? { ...prev, [id]: [] } : prev);
  }, []);

  const { kimi, gemini } = enabled;
  useLayoutEffect(() => {
    active.current = { kimi, gemini };
    for (const id of sources) if (!active.current[id]) invalidate(id);
  }, [kimi, gemini, invalidate]);

  useLayoutEffect(() => {
    let disposed = false;
    const subscription = listen<{ provider: string }>(PROVIDER_HISTORY_UPDATED, ({ payload }) => {
      if (!disposed && hasIndependentHistory(payload?.provider)) refresh(payload.provider);
    });
    return () => {
      disposed = true;
      for (const id of sources) versions.current[id]++;
      void subscription.then(stop => stop()).catch(() => {});
    };
  }, [refresh]);

  const recheck = (changed: ReadonlySet<string> | undefined, loadingAll: boolean) => {
    for (const id of sources) {
      if (!enabled[id] || (changed && !changed.has(id))) continue;
      invalidate(id);
      if (!loadingAll) refresh(id);
    }
  };

  const displayed: Partial<Record<Source, string | null>> = {};
  for (const id of sources) {
    const samples = history[id];
    if (enabled[id]) displayed[id] = samples[samples.length - 1]?.login_period ?? null;
  }
  const rows = useMemo(() => [
    ...(kimi ? history.kimi : []),
    ...(gemini ? history.gemini : []),
  ], [kimi, gemini, history]);
  return { rows, readHistory, refresh, recheck, displayed };
}
