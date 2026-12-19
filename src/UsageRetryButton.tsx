import { useEffect, useReducer } from "react";
import { useI18n } from "./i18n";
import type { UsageRetry } from "./remoteUsageRange";

export function UsageRetryButton({ retry, filter, className = "ml-auto" }: {
  retry: UsageRetry;
  filter: string;
  className?: string;
}) {
  const { t } = useI18n();
  const { ready, seconds } = retry.status(filter);
  const cooling = seconds > 0;
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!cooling) return;
    // Re-read the deadline on each tick so a suspended window catches up.
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [cooling]);

  return (
    <span className={`${className} inline-flex shrink-0 flex-col items-end`}>
      <button type="button" disabled={!ready} onClick={() => void retry(filter)}
        className="underline disabled:opacity-60 disabled:no-underline">
        {cooling && ready ? t("common.retryReadyUsage", { n: ready }) : t("common.retryFailedUsage")}
      </button>
      {cooling && <span role="timer" aria-live="off">{t("common.usageCooldown", { seconds })}</span>}
    </span>
  );
}
