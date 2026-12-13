import { memo, lazy, Suspense, useEffect, useId, useState, type ComponentProps } from "react";
import { readSyncConfigCached } from "../dashboard/syncConfig";
import type { Currency, DeviceInfo } from "../types";
import { getIslandLogDevices, IS_TAURI } from "./api";
import { IslandSelect } from "./IslandSelect";
import { ModelUsagePage } from "./ModelUsagePage";
import { USAGE_SECTION_LABEL, type ModelUsageOverview, type ModelUsageRange } from "./types";

const RequestLogsPage = lazy(() => import("./RequestLogsPage"));
const VIEWS = [
  { key: "usage", label: "用量统计" },
  { key: "logs", label: "请求日志" },
] as const;
type UsageView = (typeof VIEWS)[number]["key"];

type Props = Omit<ComponentProps<typeof ModelUsagePage>, "onRefresh" | "device" | "deviceLabel"> & {
  active: boolean;
  currency: Currency;
  loadUsage: (range: ModelUsageRange, device: string, force?: boolean) => Promise<void>;
  dataDevice: string | null;
  preview: ModelUsageOverview | null;
};

export const UsageActivityPage = memo(function UsageActivityPage({ active, currency, loadUsage, dataDevice, preview, ...usage }: Props) {
  const [view, setView] = useState<UsageView>("usage");
  const [logsOpened, setLogsOpened] = useState(false);
  const [device, setDevice] = useState("all");
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [syncEnabled, setSyncEnabled] = useState<boolean | null>(null);
  const id = useId();
  const { range } = usage;
  const effectiveDevice = syncEnabled ? device : "local";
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

  useEffect(() => {
    if (ready && view === "usage") void loadUsage(range, effectiveDevice);
  }, [ready, view, range, effectiveDevice, loadUsage]);

  const localPreview = effectiveDevice === "all" && preview?.range === range ? preview : null;
  const deviceLabel = (id: string) => devices.find((entry) => entry.device_id === id)?.device_name || id.slice(0, 8);
  const deviceOptions = [
    { value: "all", label: "全部设备" },
    { value: "local", label: "本机" },
    ...devices.map(({ device_id }) => ({ value: device_id, label: deviceLabel(device_id) })),
  ];
  if (!deviceOptions.some((option) => option.value === effectiveDevice)) {
    deviceOptions.push({ value: effectiveDevice, label: deviceLabel(effectiveDevice) });
  }
  const selectedLabel = deviceOptions.find((option) => option.value === effectiveDevice)?.label ?? "本机";

  function selectView(next: UsageView) {
    setView(next);
    if (next === "logs") setLogsOpened(true);
  }

  return (
    <div className="page usage-activity">
      <div className="usage-activity-head">
        <div className="tool-switch usage-activity-tabs" role="tablist" aria-label={USAGE_SECTION_LABEL}>
          {VIEWS.map(({ key, label }) => (
            <button
              key={key}
              id={`${id}-${key}-tab`}
              type="button"
              role="tab"
              aria-selected={view === key}
              aria-controls={`${id}-${key}-panel`}
              tabIndex={view === key ? 0 : -1}
              className={view === key ? "active" : ""}
              onClick={() => selectView(key)}
              onKeyDown={(event) => {
                let next: UsageView;
                switch (event.key) {
                  case "ArrowLeft":
                  case "ArrowRight":
                    next = key === "usage" ? "logs" : "usage";
                    break;
                  case "Home":
                    next = "usage";
                    break;
                  case "End":
                    next = "logs";
                    break;
                  default:
                    return;
                }
                event.preventDefault();
                selectView(next);
                document.getElementById(`${id}-${next}-tab`)?.focus();
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <IslandSelect
          ariaLabel="设备范围"
          title={syncEnabled === false ? "启用多设备同步后可查看其他设备" : undefined}
          disabled={!syncEnabled}
          value={effectiveDevice}
          options={deviceOptions}
          onChange={setDevice}
        />
      </div>
      <div
        className="usage-activity-panel"
        id={`${id}-usage-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-usage-tab`}
        hidden={view !== "usage"}
      >
        <ModelUsagePage
          {...usage}
          data={localPreview ?? (dataDevice === effectiveDevice ? usage.data : null)}
          previewing={Boolean(localPreview)}
          device={effectiveDevice}
          deviceLabel={selectedLabel}
          onRefresh={() => void loadUsage(range, effectiveDevice, true)}
        />
      </div>
      <div
        className="usage-activity-panel"
        id={`${id}-logs-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-logs-tab`}
        hidden={view !== "logs"}
      >
        {logsOpened && (
          <Suspense fallback={<div className="usage-request-message" role="status">加载中…</div>}>
            <RequestLogsPage
              active={ready && view === "logs"}
              currency={currency}
              device={effectiveDevice}
              deviceLabel={deviceLabel}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
});
