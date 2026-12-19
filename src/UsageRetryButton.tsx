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

export function UsageRetryButton<K extends string>({ retry, filter, ids, label, className = "ml-auto" }: {
  retry: UsageRetry;
  filter: string;
  ids: readonly K[];
  label: (id: K) => string;
  className?: string;
}) {
  const { t } = useI18n();
  // Use the same per-source gate as the click handler, in registry order.
  const rows = ids.filter(id => filter === "all" || filter === id)
    .map(id => ({ id, ...retry.status(id) }))
    .filter(row => row.ready || row.running || row.nextAt !== null);
  const ready = rows.filter(row => row.ready).length;
  const cooling = rows.some(row => row.nextAt !== null);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!cooling) return;
    // Re-read the deadline on each tick so a suspended window catches up.
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [cooling]);

  if (!rows.length) return null;
  if (rows.length > 1 || rows[0].running) {
    return (
      <span className="flex w-full min-w-0 flex-col gap-1 pt-1">
        {rows.map(({ id, nextAt, running }) => {
          const name = label(id);
          const countdown = nextAt === null ? null : usageCooldownText(t, nextAt);
          return (
            <span key={id} role="group" aria-label={name}
              className="flex flex-wrap items-center gap-x-3 border-t border-current/10 py-1">
              <span className="font-medium">{name}</span>
              {countdown && (
                <span role="timer" aria-live="off" className="flex flex-wrap gap-x-2 tabular-nums">
                  <span>{countdown.duration}</span>
                  <span>{countdown.estimate}</span>
                </span>
              )}
              <button type="button" disabled={!!countdown || running} aria-busy={!!running} onClick={() => void retry(id)}
                aria-label={t("common.retryUsageSource", { name })}
                className="ml-auto underline disabled:opacity-60 disabled:no-underline">
                {t(running ? "common.retryInProgress" : "common.retry")}
              </button>
            </span>
          );
        })}
        {ready > 1 && (
          <button type="button" className="self-end underline" onClick={() => void retry(filter)}>
            {ready < rows.length ? t("common.retryReadyUsage", { n: ready }) : t("common.retryFailedUsage")}
          </button>
        )}
      </span>
    );
  }

  const countdown = rows[0].nextAt === null ? null : usageCooldownText(t, rows[0].nextAt);
  return (
    <span className={`${className} inline-flex shrink-0 flex-col items-end`}>
      <button type="button" disabled={!ready} onClick={() => void retry(filter)}
        className="underline disabled:opacity-60 disabled:no-underline">
        {t("common.retryFailedUsage")}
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
