import { useEffect, useRef } from "react";
import { getAgentQuotaPeriods } from "../api";

type Periods = Awaited<ReturnType<typeof getAgentQuotaPeriods>>;

// Only report source names. An unavailable marker set requires a full recheck.
export function changedLoginSources(previous: Periods | null, next: Periods | null) {
  if (!previous || !next) return undefined;
  const { providers: before, ...oldCli } = previous;
  const { providers: after, ...newCli } = next;
  const changed = new Set<string>();
  const compare = (a: Record<string, string | null> = {}, b: Record<string, string | null> = {}) => {
    for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[id] !== b[id]) changed.add(id);
    }
  };
  compare(oldCli, newCli);
  compare(before, after);
  return changed;
}

// A dashboard webview can stay mounted while the user signs into a different
// account elsewhere. Check the local markers on return, without a polling loop.
export function useLoginChange(onChange: (changed?: ReadonlySet<string>) => void, enabled = true) {
  const callback = useRef(onChange);
  callback.current = onChange;
  useEffect(() => {
    if (!enabled) return;
    let last: Periods | null = null;
    let generation = 0;
    const check = async (initial: boolean) => {
      const id = ++generation;
      const periods = await getAgentQuotaPeriods().catch(() => null);
      if (id !== generation) return;
      const changed = changedLoginSources(last, periods);
      last = periods;
      if (!initial && (!changed || changed.size)) callback.current(changed);
    };
    const onFocus = () => void check(false);
    void check(true);
    window.addEventListener("focus", onFocus);
    return () => {
      generation++;
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled]);
}
