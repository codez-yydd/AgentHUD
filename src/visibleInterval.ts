/** Keep page refresh timers out of hidden WebViews. Resume once, without replaying missed ticks. */
export function visibleInterval(
  tick: () => void,
  intervalMs: number,
  onResume?: () => void,
  initial?: { delayMs: number; run: () => void },
): () => void {
  let timer: number | undefined;
  let first: number | undefined;
  const stop = () => {
    window.clearInterval(timer);
    window.clearTimeout(first);
    timer = first = undefined;
  };
  const start = () => {
    timer = window.setInterval(() => {
      if (!document.hidden) tick();
    }, intervalMs);
  };
  const changed = () => {
    if (document.hidden) {
      stop();
    } else if (timer === undefined) {
      start();
      onResume?.();
    }
  };
  if (!document.hidden) {
    start();
    if (initial) first = window.setTimeout(() => {
      first = undefined;
      if (!document.hidden) initial.run();
    }, initial.delayMs);
  }
  document.addEventListener("visibilitychange", changed);
  return () => {
    document.removeEventListener("visibilitychange", changed);
    stop();
  };
}
