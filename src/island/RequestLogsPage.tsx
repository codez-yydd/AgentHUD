import { useEffect, useState } from "react";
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
import { readSyncConfigCached } from "../dashboard/syncConfig";
import { I18nProvider, useI18n } from "../i18n";
import type { Currency, DeviceInfo } from "../types";
import { getIslandLogDevices, getIslandRequestLogs, IS_TAURI } from "./api";
import { IslandSelect } from "./IslandSelect";
import { EmptyState, Icon } from "./ui";

type Props = { active: boolean; currency: Currency };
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

function RequestLogs({ active, currency }: Props) {
  const { locale, t } = useI18n();
  const [range, setRange] = useState<LogsRange>("today");
  const [source, setSource] = useState("");
  const [device, setDevice] = useState("all");
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [syncEnabled, setSyncEnabled] = useState<boolean | null>(null);
  const [page, setPage] = useState(1);
  const [refreshMs, setRefreshMs] = useState(loadRefreshInterval);
  const effectiveDevice = syncEnabled ? device : "local";
  const selectedDevice = effectiveDevice === "all" || effectiveDevice === "local" ? "" : effectiveDevice;
  const ready = active && syncEnabled !== null;

  useEffect(() => {
    if (!active) return;
    let current = true;
    async function loadDevices() {
      const config = IS_TAURI ? await readSyncConfigCached({ refresh: true }) : null;
      if (!current) return;
      const enabled = !IS_TAURI || Boolean(config?.enabled && config.device_token && config.device_id);
      setSyncEnabled(enabled);
      if (!enabled) return;
      const list = await getIslandLogDevices(config?.device_id);
      if (current) setDevices(list);
    }
    void loadDevices().catch(() => {
      // 清单故障不影响全部设备与本机查询，已加载的名称继续可用。
    });
    return () => { current = false; };
  }, [active]);

  const { rows, rowsPage, rowsViewKey, total, failedSources, loading, error, lastUpdatedAt, reload } =
    useLogsData({
      range,
      custom: null,
      source,
      model: "",
      scope: effectiveDevice === "local" ? "local" : "all",
      device: selectedDevice,
      ready,
      page,
      includeModels: false,
    }, getIslandRequestLogs);

  useEffect(() => {
    if (!ready || refreshMs === 0) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) reload({ silent: true, rowsOnly: true });
    }, refreshMs);
    return () => window.clearInterval(timer);
  }, [ready, refreshMs, reload]);

  const totalPages = Math.max(1, Math.ceil(total / LOG_PAGE_SIZE));
  useEffect(() => {
    if (!loading && !error && rowsPage > totalPages) setPage(totalPages);
  }, [loading, error, rowsPage, totalPages]);

  function deviceLabel(id: string) {
    return devices.find((item) => item.device_id === id)?.device_name || id.slice(0, 8);
  }

  function changeRefreshInterval(ms: number) {
    setRefreshMs(ms);
    try {
      localStorage.setItem(REFRESH_KEY, String(ms));
    } catch {
      // 刷新仍可用，只有下次进入时无法恢复档位。
    }
  }

  const remoteFailed = failedSources.includes("remote");
  const failedLocalSources = failedSources.filter((item) => item !== "remote");
  const scopeLabel = selectedDevice
    ? deviceLabel(selectedDevice)
    : effectiveDevice === "local" || remoteFailed
      ? t("dashboard.logs.localOnly")
      : t("dashboard.overview.scope.all");
  const emptyTitle = selectedDevice
    ? remoteFailed
      ? t("dashboard.logs.remoteUnreachableDevice")
      : t("dashboard.logs.emptyDeviceTitle", { name: deviceLabel(selectedDevice) })
    : t("dashboard.logs.emptyTitle");
  const deviceOptions = [
    { value: "all", label: t("dashboard.overview.scope.all") },
    { value: "local", label: t("dashboard.overview.scope.local") },
    ...devices.map((item) => ({ value: item.device_id, label: deviceLabel(item.device_id) })),
  ];
  if (selectedDevice && !deviceOptions.some((option) => option.value === selectedDevice)) {
    deviceOptions.push({ value: selectedDevice, label: deviceLabel(selectedDevice) });
  }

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
            ariaLabel={t("dashboard.logs.deviceLabel")}
            title={syncEnabled === false ? t("dashboard.overview.syncDisabledHint") : undefined}
            disabled={!syncEnabled}
            value={effectiveDevice}
            options={deviceOptions}
            onChange={(next) => { setDevice(next); setPage(1); }}
          />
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
            className={`mini-icon-btn${loading && rows.length > 0 ? " spinning" : ""}`}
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

      {rows.length > 0 ? (
        <LogTable
          rows={rows}
          nowMs={lastUpdatedAt ?? Date.now()}
          currency={currency}
          busy={loading}
          page={rowsPage}
          viewKey={rowsViewKey}
          animateSinglePrependOnly
          deviceLabel={deviceLabel}
          selectedDevice={selectedDevice}
        />
      ) : loading ? (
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
          {!error && lastUpdatedAt !== null && (
            <span>{t("dashboard.logs.pageTotal", { n: exactCount(total, locale) })}</span>
          )}
          {(rowsPage > 1 || totalPages > 1) && (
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
