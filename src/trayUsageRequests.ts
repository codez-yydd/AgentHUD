/** One tray opening and sync identity. Never retain settled responses here. */
export function trayUsageRequests<T>() {
  const pending = new Map<string, Promise<T>>();
  return {
    has: (key: string) => pending.has(key),
    clear: () => pending.clear(),
    run(key: string, read: () => Promise<T>): Promise<T> {
      const existing = pending.get(key);
      if (existing) return existing;
      const request = read().finally(() => {
        // A late completion from the previous identity must not evict its successor.
        if (pending.get(key) === request) pending.delete(key);
      });
      pending.set(key, request);
      return request;
    },
  };
}

// Keep a small number of range/device combinations while switching tabs.
// A quick reopen can reuse only today's fresh selection until the forced read returns.
export function trayUsageCache<T>(limit = 8) {
  const entries = new Map<string, { data: T; at: number }>();
  return {
    get(key: string) {
      const entry = entries.get(key);
      if (entry) {
        entries.delete(key);
        entries.set(key, entry);
      }
      return entry;
    },
    set(key: string, entry: { data: T; at: number }) {
      entries.delete(key);
      entries.set(key, entry);
      if (entries.size > limit) entries.delete(entries.keys().next().value!);
    },
    delete: (key: string) => entries.delete(key),
    clear: () => entries.clear(),
    pause(key: string, now: number, ttl: number) {
      const entry = entries.get(key);
      entries.clear();
      if (entry && now >= entry.at && now - entry.at < ttl) entries.set(key, entry);
    },
  };
}
