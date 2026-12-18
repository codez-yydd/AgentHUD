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
