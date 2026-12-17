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
