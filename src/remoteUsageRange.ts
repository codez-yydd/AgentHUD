import { fetchCombinedUsage, remoteUsage } from "./api";
import type { TFn } from "./i18n";
import { mergeRemoteUsageBuckets, remoteTrendMatchesOverall } from "./merge";
import { remoteDeviceListIdentity, tokenFingerprint } from "./dashboard/remoteScope";
import type { RemoteUsage, SyncConfig, TrendBucket } from "./types";

/** Half-open hourly requests, each well below the sync server's bucket limit. */
export function remoteHourlyWindows(fromMs: number, toMs: number): [number, number][] {
  const windows: [number, number][] = [];
  for (let from = fromMs; Number.isFinite(from) && Number.isFinite(toMs) && from < toMs;) {
    const next = new Date(from);
    next.setDate(next.getDate() + 90);
    const to = Math.min(toMs, next.getTime());
    if (!Number.isFinite(to) || to <= from) break;
    windows.push([from, to]);
    from = to;
  }
  return windows;
}
type SynchronizedUsageScope = ({ allDeviceId: string } | { deviceId: string }) & {
  retryTransient?: boolean;
  onRetry?: (active: boolean) => void;
};

export type RetryResults<K extends string> = {
  recovered: K[];
  incomplete: K[];
  failed: K[];
};

// Keep concurrent retries scoped to this load, outside snapshots and exports.
export function trackUsageRetries<K extends string>(
  isCurrent: () => boolean,
  publish: (ids: K[]) => void,
) {
  const active = new Set<K>();
  const attempted = new Set<K>();
  const track = (id: K) => (retrying: boolean) => {
    if (!isCurrent()) return;
    if (retrying) {
      attempted.add(id);
      active.add(id);
    } else active.delete(id);
    publish([...active]);
  };
  return Object.assign(track, {
    manual(ids: K[]) {
      if (isCurrent()) for (const id of ids) attempted.add(id);
    },
    results(rows: ReadonlyMap<K, { value: { degraded: boolean } | null }>): RetryResults<K> | undefined {
      if (!isCurrent() || !attempted.size) return;
      const result: RetryResults<K> = { recovered: [], incomplete: [], failed: [] };
      for (const id of attempted) {
        const row = rows.get(id);
        if (!row) continue;
        if (!row.value) result.failed.push(id);
        else if (row.value.degraded) result.incomplete.push(id);
        else result.recovered.push(id);
      }
      return result;
    },
  });
}

// Only the native 429 formatter uses a semicolon. Older responses contain
// arbitrary body text after "HTTP 429:" and must use the default delay.
const usageLimit = /^查询远端数据失败: HTTP 429; retry-after=(\d+)$/;

export function usageFailure(error: unknown) {
  const message = error instanceof Error ? error.message : error;
  if (typeof message !== "string") return "common.failedUsage";
  if (usageLimit.test(message)) return "common.usageLimited";
  const detail = /^查询远端数据失败: (HTTP \d{3}|Io|ConnectionFailed|Dns):/.exec(message)?.[1];
  switch (detail) {
    case "HTTP 401":
    case "HTTP 403": return "common.usageAuth";
    case "HTTP 429": return "common.usageLimited";
    case "HTTP 408":
    case "HTTP 504": return "common.usageTimeout";
    case "HTTP 500":
    case "HTTP 502":
    case "HTTP 503": return "common.usageService";
    case "Io":
    case "Dns":
    case "ConnectionFailed":
      return /timed?\s*out|超时|10060/i.test(message) ? "common.usageTimeout" : "common.usageNetwork";
    default: return "common.failedUsage";
  }
}

export type UsageFailure = ReturnType<typeof usageFailure>;

const defaultCooldownMs = 30_000;
export function usageRetryAt(error: unknown, now = Date.now()) {
  const message = error instanceof Error ? error.message : String(error);
  const deadline = now + Number(usageLimit.exec(message)?.[1]) * 1000;
  return Number.isFinite(new Date(deadline).getTime()) ? deadline : now + defaultCooldownMs;
}
const cooldownStorage = "agenthud.usage-cooldowns.v1";
const deadlines = new Map<string, number>();
let restored = false;

// Keep only opaque identifiers and deadlines in this dashboard tab. A reload
// must not restart the clock, even if the previous query used another range.
function syncDeadlines(now: number, add?: [string, number]) {
  if (!restored) {
    restored = true;
    try {
      const saved: unknown = JSON.parse(window.sessionStorage.getItem(cooldownStorage) ?? "[]");
      if (Array.isArray(saved)) {
        for (const entry of saved.slice(-64)) {
          if (Array.isArray(entry) && typeof entry[0] === "string" && /^[a-z0-9]{1,7}$/.test(entry[0])
              && Number.isSafeInteger(entry[1])) deadlines.set(entry[0], entry[1]);
        }
      }
    } catch { /* Storage may be unavailable. The in-memory guard still works. */ }
  }
  let changed = !!add;
  for (const [key, until] of deadlines) {
    if (until <= now || until > 8.64e15) {
      deadlines.delete(key);
      changed = true;
    }
  }
  if (add) {
    deadlines.set(...add);
    if (deadlines.size > 64) deadlines.delete(deadlines.keys().next().value!);
  }
  if (!changed) return;
  try {
    if (deadlines.size) window.sessionStorage.setItem(cooldownStorage, JSON.stringify([...deadlines]));
    else window.sessionStorage.removeItem(cooldownStorage);
  } catch { /* In-memory only. */ }
}

type UsageScope = { config: SyncConfig | null; device: string; source: string; current: () => boolean };

export async function settleUsage<T>(read: () => Promise<T>, scope?: UsageScope): Promise<{
  value: T | null; error: UsageFailure | null; retryAt?: number;
}> {
  const identity = remoteDeviceListIdentity(scope?.config, "usage");
  const key = scope && identity && tokenFingerprint(JSON.stringify([identity, scope.device, scope.source]));
  if (key) {
    syncDeadlines(Date.now());
    const retryAt = deadlines.get(key);
    if (retryAt) return { value: null, error: "common.usageLimited", retryAt };
  }
  try {
    return { value: await read(), error: null };
  } catch (error) {
    const reason = usageFailure(error);
    if (reason === "common.usageLimited") {
      const now = Date.now();
      const retryAt = usageRetryAt(error, now);
      if (key && scope?.current() && retryAt > now) syncDeadlines(now, [key, retryAt]);
      return { value: null, error: reason, retryAt };
    }
    return { value: null, error: reason };
  }
}

export function usageFailureText(t: TFn, failures: { name: string; reason: UsageFailure }[]) {
  const groups = new Map<UsageFailure, string[]>();
  for (const { name, reason } of failures) {
    const names = groups.get(reason) ?? [];
    names.push(name);
    groups.set(reason, names);
  }
  return [...groups].map(([key, names]) => t(key, { name: names.join(" · ") })).join(" ");
}

export type UsageIssue = { name: string; incomplete: boolean; reason?: UsageFailure };

export function usageIssueText(t: TFn, issues: UsageIssue[]) {
  const partial = issues.filter(row => row.incomplete).map(row => row.name);
  const failures = issues.flatMap(({ name, reason }) => reason ? [{ name, reason } as const] : []);
  return [
    partial.length ? t("common.usagePendingIncomplete", { names: partial.join(" · ") }) : "",
    usageFailureText(t, failures),
  ].filter(Boolean).join(" ");
}

/** Only the scope and affected source names belong in shared reports. */
export function usageExportWarning(t: TFn, issues: UsageIssue[]) {
  return issues.length ? t("common.usageExportIncomplete", {
    names: issues.map(row => row.name).join(" · "),
  }) : "";
}

function transientUsageError(error: unknown): boolean {
  const reason = usageFailure(error);
  return reason === "common.usageTimeout" || reason === "common.usageNetwork" || reason === "common.usageService";
}

/** Usage surfaces consume the same reconciled history for the all-device scope. */
export async function loadSynchronizedUsage(
  source: string,
  fromMs: number,
  toMs: number,
  scope: SynchronizedUsageScope,
  isCurrent?: () => boolean,
): Promise<{ chunks: RemoteUsage[]; pending: RemoteUsage[] | null; lastSyncAt?: number; pending_incomplete: boolean }> {
  // Already dispatched IPC cannot be cancelled. Stop before the next batch
  // and before decoding or merging data from a superseded range or account.
  const checkCurrent = () => {
    if (isCurrent && !isCurrent()) throw new DOMException("Usage request superseded", "AbortError");
  };
  checkCurrent();
  // One retry budget per source across all windows. Only replay the failed IPC,
  // never validation failures or already accumulated history.
  let retryAvailable = scope.retryTransient;
  const request = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      checkCurrent();
      if (!retryAvailable || !transientUsageError(error)) throw error;
      retryAvailable = false;
      scope.onRetry?.(true);
      try {
        await new Promise(resolve => setTimeout(resolve, 350));
        checkCurrent();
        return await read();
      } finally {
        scope.onRetry?.(false);
      }
    }
  };
  const windows = remoteHourlyWindows(fromMs, toMs);
  const verify = (chunk: RemoteUsage) => {
    if (chunk.overall.incomplete || !remoteTrendMatchesOverall(chunk)) {
      throw new Error("Remote usage trend differs from totals");
    }
    return chunk;
  };
  if ("allDeviceId" in scope) {
    const chunks: RemoteUsage[] = [];
    let pending_incomplete = false;
    let lastSyncAt: number | undefined;
    let pending: RemoteUsage[] | null = [];
    // The tray can select ranges longer than the overview's one-year window.
    for (let i = 0; i < windows.length; i += 4) {
      const batch = windows.slice(i, i + 4);
      const result = await request(() => fetchCombinedUsage(source, scope.allDeviceId, batch));
      checkCurrent();
      chunks.push(...result.chunks.map(verify));
      if (result.last_sync_at != null) lastSyncAt = result.last_sync_at;
      const boundary = result.cloud_chunk_count;
      if (boundary == null || !Number.isInteger(boundary) || boundary < 0 || boundary > result.chunks.length) {
        // Older IPC versions have no trustworthy split. Keep the totals usable.
        pending = null;
      } else pending?.push(...result.chunks.slice(boundary));
      pending_incomplete ||= result.pending_incomplete;
    }
    return { chunks, pending, pending_incomplete, lastSyncAt };
  }
  const chunks: RemoteUsage[] = [];
  for (const [from, to] of windows) {
    const chunk = await request(() => remoteUsage(from, to, "hour", {
      source, devices: scope.deviceId, exactTrend: true,
    }));
    checkCurrent();
    chunks.push(verify(chunk));
  }
  return { chunks, pending: [], pending_incomplete: false };
}

export async function loadSynchronizedUsageBuckets(
  source: string,
  fromMs: number,
  toMs: number,
  bucket: TrendBucket,
  scope: SynchronizedUsageScope,
  isCurrent?: () => boolean,
) {
  const { chunks, pending, pending_incomplete, lastSyncAt } = await loadSynchronizedUsage(source, fromMs, toMs, scope, isCurrent);
  return {
    usage: mergeRemoteUsageBuckets(fromMs, toMs, chunks, bucket),
    degraded: pending_incomplete,
    evidence: {
      lastSyncAt,
      pending: pending && pending.reduce((sum, part) => ({
        tokens: sum.tokens + part.overall.total_tokens,
        requests: sum.requests + part.overall.requests,
      }), { tokens: 0, requests: 0 }),
      incomplete: pending_incomplete,
    },
  };
}

export interface UsageRetry {
  (filter: string): Promise<void>;
  status(filter: string): { ready: number; nextAt: number | null; running?: boolean };
}

type UsageResult = {
  value: { degraded: boolean } | null;
  error: UsageFailure | null;
  retryAt?: number;
};

export function needsUsageRetry(row: UsageResult) {
  return !!row.error || !!row.value?.degraded;
}

/** A failed reconciliation must not discard cloud totals already confirmed
 * for the same identity, device and time range. Replace them on success. */
export function retryUsageSources<K extends string, V extends UsageResult>(
  initial: ReadonlyMap<K, V>,
  read: (id: K) => Promise<V>,
  current: () => boolean,
  busy: (ids: K[]) => void,
  publish: (rows: ReadonlyMap<K, V>) => void,
) {
  return failedUsageRetry<K, V>(initial, needsUsageRetry, async (id, previous) => {
    const next = await read(id);
    if (next.error && previous.value?.degraded) {
      return { ...next, value: previous.value };
    }
    return next;
  }, current, busy, publish, row => row.retryAt);
}

/** A retry belongs to the original range and identity. Both readers settle
 * failures into rows, so a second failure stays eligible for another click. */
export function failedUsageRetry<K extends string, V>(
  initial: ReadonlyMap<K, V>,
  failed: (value: V) => boolean,
  read: (id: K, previous: V) => Promise<V>,
  current: () => boolean,
  busy: (ids: K[]) => void,
  publish: (rows: ReadonlyMap<K, V>) => void,
  retryAt: (value: V) => number | undefined = () => undefined,
): UsageRetry {
  let rows = initial;
  const running = new Set<K>();
  const select = (filter: string) => {
    const now = Date.now();
    const ids: K[] = [];
    let pending = false;
    let next = Infinity;
    for (const [id, value] of rows) {
      if ((filter !== "all" && filter !== id) || !failed(value)) continue;
      if (running.has(id)) {
        pending = true;
        continue;
      }
      const until = retryAt(value) ?? 0;
      if (until > now) next = Math.min(next, until);
      else ids.push(id);
    }
    return { ids, pending, nextAt: next === Infinity ? null : next };
  };
  const run = async (filter: string) => {
    if (!current()) return;
    const { ids } = select(filter);
    if (!ids.length) return;
    for (const id of ids) running.add(id);
    busy([...running]);
    await Promise.all(ids.map(async id => {
      try {
        const value = await read(id, rows.get(id)!);
        if (!current()) return;
        // Merge into the latest snapshot, including other clicks that finished first.
        rows = new Map(rows).set(id, value);
        publish(rows);
      } finally {
        running.delete(id);
        if (current()) busy([...running]);
      }
    }));
  };
  return Object.assign(run, {
    status(filter: string) {
      const { ids, nextAt, pending } = select(filter);
      return { ready: ids.length, nextAt, ...(pending && { running: true }) };
    },
  });
}

/** Share only complete source results. Pending sources are distinct from failures.
 * Readers handle per-source errors, so a failed source never blocks its peers. */
export async function collectRemoteSources<K extends string, V>(
  ids: readonly K[],
  read: (id: K) => Promise<V>,
  isCurrent: () => boolean,
  preview?: (completed: ReadonlyMap<K, V>, pending: K[]) => void,
): Promise<ReadonlyMap<K, V>> {
  const results = new Map<K, V>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.all(ids.map(async id => {
      const value = await read(id);
      results.set(id, value);
      if (!preview || !isCurrent() || timer !== undefined || results.size === ids.length) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!isCurrent() || results.size === ids.length) return;
        preview(new Map(results), ids.filter(key => !results.has(key)));
      }, 120);
    }));
    return results;
  } finally {
    clearTimeout(timer);
  }
}
