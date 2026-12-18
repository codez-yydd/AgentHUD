import { useEffect, useRef, useState } from "react";
import { openMainWindow } from "../api";
import { useI18n } from "../i18n";
import {
  checkDeviceUsage, evidenceCount, evidenceText, splitUsage,
  type DeviceUsage, type EvidenceRow, type UsageCount,
} from "../usageEvidence";
import "./usageSources.css";

type Props = {
  total: UsageCount;
  rows: EvidenceRow[];
  from: number;
  to: number;
  source?: string;
  scope: "all" | "local" | "device";
  busy: boolean;
  stale?: boolean;
  partial: boolean;
  failed: string[];
  lastSyncAt?: number;
  reload: () => void;
};

export function UsageSources(props: Props) {
  const { locale } = useI18n();
  const text = evidenceText[locale];
  const { scope, total, rows, partial, failed, busy, stale, lastSyncAt, from, to, source } = props;
  const split = splitUsage(total, rows);
  const syncedAt = rows.reduce((latest, row) => Math.max(latest, row.lastSyncAt ?? 0), lastSyncAt ?? 0);
  const degraded = partial || !!failed.length || split?.incomplete;
  const state = busy ? text.syncing : stale ? text.cached : !split ? text.unavailable :
    degraded ? text.partial : scope === "local" ? text.local : scope === "device" ? text.selected : text.ready;
  const [devices, setDevices] = useState<DeviceUsage[] | "loading" | "error">();
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const line = (label: string, count: UsageCount) =>
    <div><dt>{label}</dt><dd>{evidenceCount(count, locale)}</dd></div>;
  const check = async () => {
    if (!split) return;
    const id = ++generation.current;
    const current = () => id === generation.current;
    setDevices("loading");
    try {
      const result = await checkDeviceUsage({ from, to, source, expected: split.cloud }, current);
      if (current()) setDevices(result);
    } catch {
      if (current()) setDevices("error");
    }
  };
  return <details className="db-usage-sources" onToggle={e => {
    if (!e.currentTarget.open) { generation.current++; setDevices(undefined); }
  }}>
    <summary>{text.title} · <span>{state}</span></summary>
    {!busy && !stale && split && <>
      <dl>
        {scope !== "local" && rows.length > 0 && line(text.cloud, split.cloud)}
        {scope === "all" && rows.length > 0 && line(text.pending, split.pending)}
        {scope !== "device" && line(scope === "local" || !rows.length ? text.local : text.extra, split.local)}
      </dl>
      {scope === "local" ? <p>{text.disabled}</p> : <>
        {scope === "all" && rows.length > 0 && <p>{text.note} {split.local.requests > 0 && text.fallback}</p>}
        <p>{text.last} · {syncedAt > 0 ? new Date(syncedAt).toLocaleString(locale) : text.never}</p>
      </>}
      {split.incomplete && <p role="status">{text.pendingError}</p>}
      {!!failed.length && <p role="status">{text.failed} · {failed.join(", ")}</p>}
      {scope === "all" && !failed.length && split.cloud.requests > 0 && to > from &&
        <button type="button" onClick={check} disabled={devices === "loading"}>
          {devices === "loading" ? text.checking : text.devices}
        </button>}
      {devices === "error" && <p role="status">{text.changed}</p>}
      {Array.isArray(devices) && <>
        <strong>{text.contributors} · {devices.length}</strong>
        <dl>{devices.map((device, i) => <div key={i}>
          <dt>{device.name || "—"}{device.local && " · " + text.thisDevice}</dt><dd>{evidenceCount(device.usage, locale)}</dd>
        </div>)}</dl>
      </>}
    </>}
    <button type="button" disabled={busy} onClick={props.reload}>{text.retry}</button>
    <button type="button" onClick={() => void openMainWindow("sync").catch(() => {})}>{text.sync}</button>
  </details>;
}
