import { useEffect, useReducer } from "react";
import { useI18n, type TFn } from "./i18n";
import type { UsageRetry } from "./remoteUsageRange";

export function usageCooldownText(t: TFn, nextAt: number, now = Date.now()) {
  const seconds = Math.max(1, Math.ceil((nextAt - now) / 1000));
  const minutes = Math.floor(seconds / 60);
  const duration = minutes >= 60
    ? t("common.usageHours", { h: Math.floor(minutes / 60), m: minutes % 60 })
    : minutes > 0
      ? t("common.usageMinutes", { m: minutes, s: seconds % 60 })
      : t("common.usageSeconds", { s: seconds });

  // Format the fixed deadline, not now + rounded remaining seconds.
  const date = new Date(nextAt);
  const today = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(":");
  const year = date.getFullYear() === today.getFullYear() ? "" : date.getFullYear() + "-";
  const day = date.toDateString() === today.toDateString()
    ? "" : `${year}${pad(date.getMonth() + 1)}-${pad(date.getDate())} `;
  return { duration, estimate: t("common.usageRetryAt", { time: day + time }) };
}

export function UsageRetryButton({ retry, filter, className = "ml-auto" }: {
  retry: UsageRetry;
  filter: string;
  className?: string;
}) {
  const { t } = useI18n();
  const { ready, nextAt } = retry.status(filter);
  const cooling = nextAt !== null;
  const countdown = cooling ? usageCooldownText(t, nextAt) : null;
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
      {countdown && (
        <span role="timer" aria-live="off" className="text-right tabular-nums">
          {countdown.duration}
          <span className="block">{countdown.estimate}</span>
        </span>
      )}
    </span>
  );
}
