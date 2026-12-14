import { useEffect, useRef } from "react";
import { getAgentQuotaPeriods, getCursorUsagePeriod } from "../api";
import { CREDENTIALS_CHANGED_EVENT } from "../agentVisibility";

type Watch = "quota" | "overview" | "cursor";
type Periods = Partial<Awaited<ReturnType<typeof getAgentQuotaPeriods>>> & { cursor_usage?: string | null };

// A report needs only the local Cursor login marker. It should not inspect
// unrelated providers or require a successful subscription lookup.
async function readPeriods(watch: Watch): Promise<Periods> {
  if (watch === "quota") return getAgentQuotaPeriods();
  const [periods, cursor_usage] = await Promise.all([
    watch === "overview" ? getAgentQuotaPeriods() : null,
    getCursorUsagePeriod(),
  ]);
  return { ...periods, cursor_usage };
}

// Only report source names. An unavailable marker set requires a full recheck.
export function changedLoginSources(
  previous: Periods | null,
  next: Periods | null,
  displayed?: Periods,
) {
  if (!previous || !next) return undefined;
  // Manual refresh can establish a login after the last focus check. Compare
  // the period of the actual displayed sample when one is available.
  const { providers: before, codex_forecast_suspended: wasSuspended, ...oldCli } = { ...previous, ...displayed };
  const { providers: after, codex_forecast_suspended: suspended, ...newCli } = next;
  const changed = new Set<string>();
  // The login can stay the same while a transient outage suspends or restores forecasting.
  if (!!wasSuspended !== !!suspended) changed.add("codex");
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
export function useLoginChange(
  onChange: (changed?: ReadonlySet<string>) => void,
  enabled = true,
  watch: Watch = "quota",
  displayed?: Periods,
) {
  const visible = useRef(displayed);
  visible.current = displayed;
  const callback = useRef(onChange);
  callback.current = onChange;
  useEffect(() => {
    if (!enabled) return;
    let last: Periods | null = null;
    let generation = 0;
    const check = async (initial: boolean) => {
      const id = ++generation;
      const periods = await readPeriods(watch).catch(() => null);
      if (id !== generation) return;
      const changed = changedLoginSources(last, periods, visible.current);
      last = periods;
      if (!initial && (!changed || changed.size)) callback.current(changed);
    };
    const onFocus = () => void check(false);
    const onCredential = (event: Event) => {
      if ((event as CustomEvent).detail?.provider === "cursor") void check(false);
    };
    if (watch !== "quota") window.addEventListener(CREDENTIALS_CHANGED_EVENT, onCredential);
    void check(true);
    window.addEventListener("focus", onFocus);
    return () => {
      generation++;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(CREDENTIALS_CHANGED_EVENT, onCredential);
    };
  }, [enabled, watch]);
}
