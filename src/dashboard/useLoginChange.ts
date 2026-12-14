import { useEffect, useRef } from "react";
import { getAgentQuotaPeriods } from "../api";

// A dashboard webview can stay mounted while the user signs into a different
// account elsewhere. Check the local markers on return, without a polling loop.
export function useLoginChange(onChange: () => void, enabled = true) {
  const callback = useRef(onChange);
  callback.current = onChange;
  useEffect(() => {
    if (!enabled) return;
    let last: string | undefined;
    let generation = 0;
    const check = async (initial: boolean) => {
      const id = ++generation;
      const periods = await getAgentQuotaPeriods().catch(() => null);
      if (id !== generation) return;
      const key = periods ? JSON.stringify(periods) : undefined;
      const changed = !initial && (!key || key !== last);
      last = key;
      if (changed) callback.current();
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
