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
type SynchronizedUsageScope = { allDeviceId: string } | { deviceId: string };

/** Usage surfaces consume the same reconciled history for the all-device scope. */
export async function loadSynchronizedUsage(
  source: string,
  fromMs: number,
  toMs: number,
  scope: SynchronizedUsageScope,
): Promise<{ chunks: RemoteUsage[]; pending: RemoteUsage[] | null; lastSyncAt?: number; pending_incomplete: boolean }> {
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
      const result = await fetchCombinedUsage(source, scope.allDeviceId, windows.slice(i, i + 4));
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
    chunks.push(verify(await remoteUsage(from, to, "hour", {
      source, devices: scope.deviceId, exactTrend: true,
    })));
  }
  return { chunks, pending: [], pending_incomplete: false };
}

export async function loadSynchronizedUsageBuckets(
  source: string,
  fromMs: number,
  toMs: number,
  bucket: TrendBucket,
  scope: SynchronizedUsageScope,
) {
  const { chunks, pending, pending_incomplete, lastSyncAt } = await loadSynchronizedUsage(source, fromMs, toMs, scope);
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
