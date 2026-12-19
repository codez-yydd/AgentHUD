import { useEffect, useState } from "react";
import { visibleInterval } from "../visibleInterval";
import { LogTable } from "../dashboard/logs/LogTable";
import {
  LOG_PAGE_SIZE,
  LOG_SOURCES,
  LOGS_RANGES,
  REFRESH_MS_DEFAULT,
  REFRESH_MS_OPTIONS,
  exactCount,
  refreshIntervalLabel,
  sourceLabel,
  type LogsRange,
} from "../dashboard/logs/model";
import { useLogsData } from "../dashboard/logs/useLogsData";
import { I18nProvider, useI18n } from "../i18n";
import type { Currency } from "../types";
import { getIslandRequestLogs } from "./api";
import { IslandSelect } from "./IslandSelect";
import { EmptyState, Icon } from "./ui";

type Props = { active: boolean; currency: Currency; device: string; deviceLabel: (id: string) => string };
const REFRESH_KEY = "agenthud-island-logs-refresh-ms";

function loadRefreshInterval() {
  try {
    const saved = localStorage.getItem(REFRESH_KEY);
    if (saved && REFRESH_MS_OPTIONS.includes(Number(saved))) return Number(saved);
  } catch {
    // 预览窗口的存储不可用时仍可切换本次刷新间隔。
  }
  return REFRESH_MS_DEFAULT;
}

export default function RequestLogsPage(props: Props) {
  return (
    <I18nProvider>
      <RequestLogs {...props} />
    </I18nProvider>
  );
}

function RequestLogs({ active, currency, device, deviceLabel }: Props) {
  const { locale, t } = useI18n();
  const [range, setRange] = useState<LogsRange>("today");
  const [source, setSource] = useState("");
  const [paging, setPaging] = useState({ device, page: 1 });
  const page = paging.device === device ? paging.page : 1;
  const setPage = (page: number) => setPaging({ device, page });
  const [refreshMs, setRefreshMs] = useState(loadRefreshInterval);
  const selectedDevice = device === "all" || device === "local" ? "" : device;

  const { rows, rowsPage, rowsViewKey, rowsDevice, total, failedSources, loading, error, lastUpdatedAt, reload } =
    useLogsData({
      range,
      custom: null,
      source,
      model: "",
      scope: device === "local" ? "local" : "all",
      device: selectedDevice,
      ready: active,
      page,
      includeModels: false,
    }, getIslandRequestLogs);

  useEffect(() => {
    if (!active || refreshMs === 0) return;
    const tick = () => reload({ silent: true, rowsOnly: true });
    return visibleInterval(tick, refreshMs, tick);
  }, [active, refreshMs, reload]);

  const scopeMatches = rowsDevice === device;
  const visibleRows = active && scopeMatches ? rows : [];
  const waitingForScope = !scopeMatches && !error;
  const totalPages = scopeMatches ? Math.max(1, Math.ceil(total / LOG_PAGE_SIZE)) : 1;
  useEffect(() => {
    if (scopeMatches && !loading && !error && rowsPage > totalPages) {
      setPaging({ device, page: totalPages });
    }
  }, [device, scopeMatches, loading, error, rowsPage, totalPages]);

  function changeRefreshInterval(ms: number) {
    setRefreshMs(ms);
    try {
      localStorage.setItem(REFRESH_KEY, String(ms));
    } catch {
      // 刷新仍可用，只有下次进入时无法恢复档位。
    }
  }

  const remoteFailed = scopeMatches && failedSources.includes("remote");
  const failedLocalSources = scopeMatches ? failedSources.filter((item) => item !== "remote") : [];
  const scopeLabel = selectedDevice
    ? deviceLabel(selectedDevice)
    : device === "local" || remoteFailed
      ? t("dashboard.logs.localOnly")
      : t("dashboard.overview.scope.all");
  const emptyTitle = selectedDevice
    ? remoteFailed
      ? t("dashboard.logs.remoteUnreachableDevice")
      : t("dashboard.logs.emptyDeviceTitle", { name: deviceLabel(selectedDevice) })
    : t("dashboard.logs.emptyTitle");

  return (
    <div className="page usage-requests">
      <div className="section-head usage-request-filters">
        <div className="tool-seg" role="group" aria-label={t("dashboard.logs.rangeLabel")}>
          {LOGS_RANGES.map(({ range: option, labelKey }) => (
            <button
              key={option}
              type="button"
              className={range === option ? "active" : ""}
              aria-pressed={range === option}
              onClick={() => { setRange(option); setPage(1); }}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
        <div className="head-actions">
          <IslandSelect
            ariaLabel={t("dashboard.logs.sourceLabel")}
            value={source}
            options={[
              { value: "", label: t("dashboard.logs.sourceAll") },
              ...LOG_SOURCES.map((item) => ({ value: item, label: sourceLabel(item) })),
            ]}
            onChange={(next) => { setSource(next); setPage(1); }}
          />
          <div className="usage-request-refresh">
            {t("dashboard.logs.autoRefresh")}
            <IslandSelect
              ariaLabel={t("dashboard.logs.autoRefresh")}
              value={refreshMs}
              onChange={changeRefreshInterval}
              options={REFRESH_MS_OPTIONS.map((ms) => ({ value: ms, label: refreshIntervalLabel(ms, t) }))}
            />
          </div>
          <button
            type="button"
            className={`mini-icon-btn${loading && visibleRows.length > 0 ? " spinning" : ""}`}
            title={t("common.refresh")}
            aria-label={t("common.refresh")}
            onClick={() => reload({ rowsOnly: true })}
            disabled={loading}
          >
            <Icon name="refresh" size={12} />
          </button>
        </div>
      </div>

      {!loading && remoteFailed && !selectedDevice && (
        <div className="usage-request-warning" role="status">{t("dashboard.logs.remoteDegraded")}</div>
      )}
      {!loading && failedLocalSources.length > 0 && (
        <div className="usage-request-warning" role="status">
          {t("dashboard.logs.partialFailures", { names: failedLocalSources.map(sourceLabel).join(", ") })}
        </div>
      )}

      {visibleRows.length > 0 ? (
        <LogTable
          rows={visibleRows}
          nowMs={lastUpdatedAt ?? Date.now()}
          currency={currency}
          busy={loading}
          page={rowsPage}
          viewKey={rowsViewKey}
          animateSinglePrependOnly
          deviceLabel={deviceLabel}
          selectedDevice={selectedDevice}
        />
      ) : !active || loading || waitingForScope ? (
        <div className="usage-request-message" role="status">{t("common.loading")}</div>
      ) : error ? (
        <EmptyState
          icon="note"
          title={t("dashboard.logs.errorTitle")}
          hint={t("dashboard.logs.errorReason", { error })}
          action={
            <button type="button" className="tool-btn" onClick={() => reload({ rowsOnly: true })}>
              {t("dashboard.logs.retry")}
            </button>
          }
        />
      ) : (
        <EmptyState icon="note" title={emptyTitle} />
      )}

      <div className="usage-request-footer">
        <span>{scopeLabel}</span>
        <div className="head-actions" aria-live="polite">
          {scopeMatches && !error && lastUpdatedAt !== null && (
            <span>{t("dashboard.logs.pageTotal", { n: exactCount(total, locale) })}</span>
          )}
          {scopeMatches && (rowsPage > 1 || totalPages > 1) && (
            <>
              <button
                type="button"
                className="mini-text-btn"
                disabled={loading || rowsPage <= 1}
                onClick={() => setPage(rowsPage - 1)}
              >
                {t("dashboard.logs.pagePrev")}
              </button>
              <span>{t("dashboard.logs.pageInfo", { page: rowsPage, total: totalPages })}</span>
              <button
                type="button"
                className="mini-text-btn"
                disabled={loading || rowsPage >= totalPages}
                onClick={() => setPage(rowsPage + 1)}
              >
                {t("dashboard.logs.pageNext")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
