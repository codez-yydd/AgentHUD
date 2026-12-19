import { fetchCombinedUsage, remoteUsage } from "./api";
import { mergeRemoteUsageBuckets, remoteTrendMatchesOverall } from "./merge";
import type { RemoteUsage, TrendBucket } from "./types";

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

// Keep concurrent retries scoped to this load, outside snapshots and exports.
export function trackUsageRetries<K extends string>(
  isCurrent: () => boolean,
  publish: (ids: K[]) => void,
) {
  const active = new Set<K>();
  return (id: K) => (retrying: boolean) => {
    if (!isCurrent()) return;
    if (retrying) active.add(id);
    else active.delete(id);
    publish([...active]);
  };
}

// sync::map_http_err puts the status before the untrusted response body.
function transientUsageError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : error;
  return typeof message === "string" &&
    /^查询远端数据失败: (?:HTTP (?:408|500|502|503|504)|Io|ConnectionFailed|Dns):/.test(message);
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

export type UsageRetry = (filter: string) => Promise<void>;

/** A retry belongs to the original range and identity. Both readers settle
 * failures into rows, so a second failure stays eligible for another click. */
export function failedUsageRetry<K extends string, V>(
  initial: ReadonlyMap<K, V>,
  failed: (value: V) => boolean,
  read: (id: K) => Promise<V>,
  current: () => boolean,
  busy: (ids: K[]) => void,
  publish: (rows: ReadonlyMap<K, V>) => void,
): UsageRetry {
  let rows = initial;
  let running = false;
  return async filter => {
    if (running || !current()) return;
    const ids = [...rows].filter(([id, value]) =>
      (filter === "all" || filter === id) && failed(value)).map(([id]) => id);
    if (!ids.length) return;
    running = true;
    busy(ids);
    try {
      const updates = await collectRemoteSources(ids, read, current);
      if (!current()) return;
      rows = new Map([...rows, ...updates]);
      publish(rows);
    } finally {
      running = false;
      if (current()) busy([]);
    }
  };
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
