import { useEffect, useReducer, useState } from "react";
import { useI18n, type TFn } from "./i18n";
import type { RetryResults, UsageRetry } from "./remoteUsageRange";
import { visibleInterval } from "./visibleInterval";

export function UsageRetryFeedback<K extends string>({ results, filter, label, pending, className }: {
  results?: RetryResults<K>;
  filter: string;
  label: (id: K) => string;
  pending: readonly K[];
  className?: string;
}) {
  const { t } = useI18n();
  const [dismissed, dismiss] = useState<RetryResults<K>>();
  const finished = pending.length === 0;
  useEffect(() => {
    if (!results || !finished || results.failed.length || results.incomplete.length) return;
    const timer = window.setTimeout(() => dismiss(results), 6000);
    return () => window.clearTimeout(timer);
  }, [results, finished]);
  if (!results || dismissed === results) return null;
  const selected = (id: K) => filter === "all" || id === filter;
  const names = (ids: K[]) => ids.filter(id => selected(id) && !pending.includes(id)).map(label);
  const recovered = names(results.recovered);
  const incomplete = names(results.incomplete);
  const failed = names(results.failed);
  const done = recovered.length + incomplete.length + failed.length;
  if (!done) return null;
  const total = done + pending.filter(selected).length;
  return (
    <div className={className}>
      <div className="db-hintbar">
        <div role="status" aria-atomic="true" className="flex min-w-0 flex-wrap gap-x-3">
          <strong>{done === total
            ? t("common.retryFinished", { total })
            : t("common.retryProgress", { done, total })}</strong>
          {!!recovered.length && <span>{t("common.retryRecovered", { names: recovered.join(" · ") })}</span>}
          {!!incomplete.length && <span>{t("common.retryIncomplete", { names: incomplete.join(" · ") })}</span>}
          {!!failed.length && <span>{t("common.retryStillFailed", { names: failed.join(" · ") })}</span>}
        </div>
        <button type="button" className="ml-auto shrink-0 px-1" aria-label={t("common.dismissRetry")}
          onClick={() => dismiss(results)}>×</button>
      </div>
    </div>
  );
}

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

export function UsageRetryButton<K extends string>({ retry, filter, ids, label, incomplete, className = "ml-auto" }: {
  retry: UsageRetry;
  incomplete?: boolean;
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
    return visibleInterval(tick, 1000, tick);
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
            {ready < rows.length || incomplete ? t("common.retryReadyUsage", { n: ready }) : t("common.retryFailedUsage")}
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
        {t(incomplete ? "common.retryIncompleteUsage" : "common.retryFailedUsage")}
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
