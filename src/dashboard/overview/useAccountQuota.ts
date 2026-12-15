import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { CREDENTIALS_CHANGED_EVENT } from "../../agentVisibility";
import {
  MINIMAX_WEEKLY_UNLIMITED_KEY,
  opencodeGoCredentialSource,
  preferredPlanEntry,
} from "../../agentQuota";
import { fetchProviderQuota, getQuotaHistory, hasProviderCredentials } from "../../api";
import type { ProviderQuotaEntry, QuotaSnapshot } from "../../types";
import { addLocalDays, QUOTA_LOOKBACK_DAYS, startOfLocalDay } from "./model";
import type { QuotaInfo } from "./useOverviewData";

function validPct(value: number) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

/** 本机 ZCode 额度快照 → 最新一条有效周额度 + 5 小时窗口（仅当前账号视角） */
export function zaiQuotaFrom(history: QuotaSnapshot[]): QuotaInfo | null {
  let latest: QuotaSnapshot | null = null;
  for (const snapshot of history) {
    // getQuotaHistory(false) also includes legacy snapshots with no account.
    if (!snapshot.account?.trim() || !Number.isFinite(snapshot.ts)) continue;
    if (!latest || snapshot.ts >= latest.ts) latest = snapshot;
  }
  if (!latest || !validPct(latest.weekly_pct)) return null;
  return {
    remainingPct: 100 - latest.weekly_pct,
    resetAt: latest.weekly_reset ?? null,
    window: "weekly",
    // 5 小时窗口顺带记录在快照里（hour5_pct），无重置时刻字段
    hour5: validPct(latest.hour5_pct)
      ? { remainingPct: 100 - latest.hour5_pct, resetAt: null }
      : null,
    // 快照体系没有月窗口
    monthly: null,
  };
}

type PlanProvider = "opencodego" | "minimax";

/** Keep the 5h column independent. Only weekly readings can have a second monthly line. */
export function providerQuotaFrom(
  provider: PlanProvider,
  entries: ProviderQuotaEntry[],
  nowMs = Date.now()
): QuotaInfo | null {
  const entry = preferredPlanEntry(provider, entries, nowMs);
  if (!entry) return null;
  const opencodeOrigin = provider === "opencodego"
    ? opencodeGoCredentialSource(entry.credentialId)
    : null;
  if (provider === "opencodego" && !opencodeOrigin) return null;
  const allowance = (key: string) => {
    const w = entry.windows.find(w => w.key === key);
    return w && w.usedPercent != null
      ? { remainingPct: 100 - w.usedPercent, resetAt: w.resetsAt ?? null }
      : null;
  };
  const weekly = allowance("weekly");
  const monthly = allowance("monthly");
  const hour5 = allowance(provider === "minimax" ? "interval" : "hour5");
  const weeklyUnlimited = provider === "minimax" &&
    entry.windows.some((window) => window.key === MINIMAX_WEEKLY_UNLIMITED_KEY);
  const main = weekly ?? monthly ?? hour5;
  if (!main && !weeklyUnlimited) return null;
  if (!main) {
    return {
      remainingPct: null,
      resetAt: null,
      window: "weekly",
      localEstimate: false,
      opencodeOrigin: null,
      weeklyUnlimited: true,
      hour5: null,
      monthly: null,
    };
  }
  return {
    ...main,
    window: weekly ? "weekly" : monthly ? "monthly" : "hour5",
    localEstimate: opencodeOrigin === "local",
    opencodeOrigin,
    weeklyUnlimited,
    hour5,
    monthly: weekly ? monthly : null,
  };
}

/** The selected entry's nearest future reset boundary. Expired windows are
 * already filtered out; missing/non-finite or past times never schedule. */
export function nextProviderQuotaResetAt(
  provider: PlanProvider,
  entries: ProviderQuotaEntry[],
  nowMs = Date.now()
): number | null {
  const entry = preferredPlanEntry(provider, entries, nowMs);
  if (!entry) return null;
  let next: number | null = null;
  for (const window of entry.windows) {
    const resetAt = window.resetsAt;
    if (resetAt == null || !Number.isFinite(resetAt) || resetAt <= nowMs) continue;
    if (next == null || resetAt < next) next = resetAt;
  }
  return next;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

// Separate account readings from the usage ledger. Replacing a key should
// neither reload a year of usage nor invalidate an unrelated account.
export function useAccountQuota(source: PlanProvider | "zai", enabled: boolean) {
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [pending, setPending] = useState(false);
  const generation = useRef(0);
  // Candidate readings stay in memory so a reset can switch/clear without a
  // new query or disk write. The timer is pure state recomputation.
  const entriesRef = useRef<ProviderQuotaEntry[] | null>(null);
  const timerRef = useRef<number | null>(null);
  const clearTimer = useCallback(() => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);
  const scheduleRecompute = useCallback((
    entries: ProviderQuotaEntry[],
    nowMs: number
  ) => {
    clearTimer();
    if (!enabled || source === "zai") return;
    const request = generation.current;
    const next = nextProviderQuotaResetAt(source, entries, nowMs);
    if (next == null) return;
    const delay = Math.max(0, next - nowMs);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (!enabled || request !== generation.current) return;
      const currentEntries = entriesRef.current;
      if (!currentEntries) return;
      const at = Date.now();
      setQuota(providerQuotaFrom(source, currentEntries, at));
      scheduleRecompute(currentEntries, at);
    }, Math.min(delay, MAX_TIMEOUT_MS));
  }, [enabled, source, clearTimer]);
  const refresh = useCallback(() => {
    const request = ++generation.current;
    const current = () => request === generation.current;
    clearTimer();
    entriesRef.current = null;
    setQuota(null);
    setPending(enabled);
    if (!enabled) return;

    void (async () => {
      // Skip superseded effects, including React's development remount.
      await Promise.resolve();
      if (!current()) return;
      if (source === "zai") {
        const from = startOfLocalDay(addLocalDays(Date.now(), -QUOTA_LOOKBACK_DAYS));
        const history = await getQuotaHistory(false, from);
        if (current()) setQuota(zaiQuotaFrom(history));
      } else {
        if (!(await hasProviderCredentials(source)) || !current()) return;
        const entries = await fetchProviderQuota(source);
        if (!current()) return;
        const nowMs = Date.now();
        entriesRef.current = entries;
        setQuota(providerQuotaFrom(source, entries, nowMs));
        scheduleRecompute(entries, nowMs);
      }
    })().catch(() => {
      // A missing or failed reading leaves the cell blank. Never restore an old login.
    }).finally(() => {
      if (current()) setPending(false);
    });
  }, [source, enabled, clearTimer, scheduleRecompute]);

  useLayoutEffect(() => {
    refresh();
    if (!enabled) return;
    let disposed = false;
    const onChange = (event: Event) => {
      if ((event as CustomEvent).detail?.provider === source) refresh();
    };
    const subscription = source === "zai"
      ? listen("zbar://account-changed", () => { if (!disposed) refresh(); })
      : null;
    if (!subscription) window.addEventListener(CREDENTIALS_CHANGED_EVENT, onChange);
    return () => {
      disposed = true;
      generation.current++;
      clearTimer();
      entriesRef.current = null;
      window.removeEventListener(CREDENTIALS_CHANGED_EVENT, onChange);
      void subscription?.then(stop => stop()).catch(() => {});
    };
  }, [enabled, refresh, source, clearTimer]);

  // Timers can be throttled while hidden; re-check retained candidates on
  // return without issuing a query. Reset boundaries are the only clock.
  useLayoutEffect(() => {
    if (!enabled || source === "zai") return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const entries = entriesRef.current;
      if (!entries) return;
      const nowMs = Date.now();
      setQuota(providerQuotaFrom(source, entries, nowMs));
      scheduleRecompute(entries, nowMs);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [enabled, source, scheduleRecompute]);

  return { quota: enabled ? quota : null, pending: enabled && pending, refresh };
}
