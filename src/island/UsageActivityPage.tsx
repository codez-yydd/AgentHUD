import { memo, lazy, Suspense, useEffect, useId, useMemo, useRef, useState, type ComponentProps } from "react";
import {
  readSyncConfigCached,
  subscribeSyncConfigInvalidated,
} from "../dashboard/syncConfig";
import { remoteDeviceListIdentity } from "../dashboard/remoteScope";
import {
  cachedRemoteDevices,
  requestRemoteDevices,
  resolveRemoteDeviceScope,
} from "../dashboard/remoteDevices";
import type { Currency, DeviceInfo, SyncConfig } from "../types";
import { selectableRemoteDevices } from "../api";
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
  loadUsage: (
    range: ModelUsageRange,
    device: string,
    force?: boolean,
    scopeIdentity?: string
  ) => Promise<void>;
  dataDevice: string | null;
  /** 当前用量数据归属的「同步身份 + 设备」键（用于拒绝旧身份展示）。 */
  dataKey: string | null;
  preview: ModelUsageOverview | null;
  previewKey: string | null;
};

export const UsageActivityPage = memo(function UsageActivityPage({ active, currency, loadUsage, dataDevice, dataKey, preview, previewKey, ...usage }: Props) {
  const [view, setView] = useState<UsageView>("usage");
  const [logsOpened, setLogsOpened] = useState(false);
  const [device, setDevice] = useState("all");
  const [syncConfig, setSyncConfig] = useState<SyncConfig | null>(null);
  /** 每次 active 重新激活都是新的令牌；必须等当轮配置读取确认才允许取数，
   * 不能拿 peek 的上一轮配置在首帧/激活帧预发查询。 */
  const activation = useMemo(() => ({ active: true }), [active]);
  const [confirmedActivation, setConfirmedActivation] = useState<object | null>(null);
  const [deviceList, setDeviceList] = useState<{
    identity: string | null;
    status: "idle" | "loading" | "ready" | "failed";
    list: DeviceInfo[];
  }>({ identity: null, status: "idle", list: [] });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [configConfirmNonce, setConfigConfirmNonce] = useState(0);
  const [usageNonce, setUsageNonce] = useState(0);
  const configReadRef = useRef(0);
  const listReadRef = useRef(0);
  const forceNextLoadRef = useRef(false);
  const identityRef = useRef<string | null>(null);
  const id = useId();
  const { range } = usage;
  const confirmed = confirmedActivation === activation;
  const confirmedConfig = confirmed ? syncConfig : null;
  const identity = remoteDeviceListIdentity(confirmedConfig);
  identityRef.current = identity;
  const currentListState = identity && deviceList.identity === identity ? deviceList : null;
  const listStatus = currentListState?.status ?? "idle";
  const devices = currentListState?.list ?? [];
  const deviceScope = resolveRemoteDeviceScope(confirmedConfig, device, listStatus, devices);
  const effectiveDevice = deviceScope.effectiveDevice;
  const syncEnabled = identity !== null;
  const ready = active && confirmed;
  const waitingForDeviceList = deviceScope.waitingForDeviceList;
  const scopeIdentity = identity ?? "local";
  const currentDataKey = `${scopeIdentity}\0${effectiveDevice}`;

  // 配置失效通知（跨窗保存/注册/断开）：立即撤下旧身份设备清单/展示，再重读。
  useEffect(() => subscribeSyncConfigInvalidated(() => {
    configReadRef.current++;
    listReadRef.current++;
    identityRef.current = null;
    forceNextLoadRef.current = true;
    setConfirmedActivation(null);
    setSyncConfig(null);
    setDeviceList({ identity: null, status: "idle", list: [] });
    setReloadNonce((n) => n + 1);
  }), []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const requestId = ++configReadRef.current;
    const requestedActivation = activation;
    void readSyncConfigCached({ refresh: true }).then((config) => {
      if (cancelled || requestId !== configReadRef.current) return;
      // 先作废旧清单请求的回调资格，再撤下旧清单：即使旧 Promise 在本次
      // 状态提交前 resolve，也不能把旧列表写回并抢先触发具体设备查询。
      listReadRef.current += 1;
      setDeviceList({ identity: null, status: "idle", list: [] });
      setSyncConfig(config ?? null);
      setConfirmedActivation(requestedActivation);
      setConfigConfirmNonce((n) => n + 1);
      // 同一身份的手动刷新也要重新取数。
      setUsageNonce((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [active, activation, reloadNonce]);

  // 当前身份的远端设备清单：共享 5 秒超时/去重/缓存；all/local 不等待它，
  // 具体设备在 resolveRemoteDeviceScope 里等清单并校验后方可发查询。
  useEffect(() => {
    if (!ready) return;
    const configIdentity = identity;
    if (!configIdentity) {
      setDeviceList({ identity: null, status: "idle", list: [] });
      return;
    }
    let cancelled = false;
    const requestId = ++listReadRef.current;
    const cached = cachedRemoteDevices(configIdentity);
    if (cached) {
      setDeviceList({ identity: configIdentity, status: "ready", list: cached });
      return;
    }
    setDeviceList({ identity: configIdentity, status: "loading", list: [] });
    const getList = () =>
      IS_TAURI
        ? requestRemoteDevices(configIdentity, { fresh: true })
        : Promise.resolve(getIslandLogDevices(confirmedConfig?.device_id)).catch(() => null);
    void getList().then((list) => {
      if (cancelled || requestId !== listReadRef.current) return;
      if (identityRef.current !== configIdentity) return;
      setDeviceList({
        identity: configIdentity,
        status: list ? "ready" : "failed",
        list: list ?? [],
      });
    });
    return () => {
      cancelled = true;
    };
  }, [ready, identity, reloadNonce, configConfirmNonce, confirmedConfig?.device_id]);

  useEffect(() => {
    if (deviceScope.fallbackToAll && device !== "all") setDevice("all");
  }, [deviceScope.fallbackToAll, device]);

  useEffect(() => {
    if (!ready || waitingForDeviceList || view !== "usage") return;
    const force = forceNextLoadRef.current;
    forceNextLoadRef.current = false;
    void loadUsage(range, effectiveDevice, force, scopeIdentity);
  }, [ready, waitingForDeviceList, view, range, effectiveDevice, scopeIdentity, loadUsage, usageNonce]);

  function refreshAll() {
    configReadRef.current++;
    listReadRef.current++;
    forceNextLoadRef.current = true;
    setReloadNonce((n) => n + 1);
  }

  const localPreview = effectiveDevice === "all" && previewKey === currentDataKey && preview?.range === range ? preview : null;
  const selectableDevices = confirmedConfig
    ? selectableRemoteDevices(devices, confirmedConfig.device_id)
    : [];
  const deviceLabel = (id: string) =>
    selectableDevices.find((entry) => entry.device_id === id)?.device_name ||
    devices.find((entry) => entry.device_id === id)?.device_name ||
    id.slice(0, 8);
  const deviceOptions = [
    { value: "all", label: "全部设备" },
    { value: "local", label: "本机" },
    ...selectableDevices.map(({ device_id }) => ({ value: device_id, label: deviceLabel(device_id) })),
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
          data={localPreview ?? (dataKey === currentDataKey && dataDevice === effectiveDevice ? usage.data : null)}
          previewing={Boolean(localPreview)}
          device={effectiveDevice}
          deviceLabel={selectedLabel}
          onRefresh={() => {
            forceNextLoadRef.current = true;
            refreshAll();
          }}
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
              key={scopeIdentity}
              active={ready && !waitingForDeviceList && view === "logs"}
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
