import { useEffect, useRef, useState } from "react";
import { openMainWindow } from "../api";
import { useI18n } from "../i18n";
import {
  deviceAuditBatch, evidenceCount, evidenceDelta, evidenceText, sourceBreakdown, splitUsage,
  type DeviceAudit, type EvidenceRow, type UsageCount,
} from "../usageEvidence";
import "./usageSources.css";

type Props = {
  identity: string | null;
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
  const [audits, setAudits] = useState<Map<string, DeviceAudit | "error">>(() => new Map());
  const [checking, setChecking] = useState<string>();
  const [batch, setBatch] = useState("");
  const sources = sourceBreakdown(rows);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const line = (label: string, count: UsageCount) =>
    <div><dt>{label}</dt><dd>{evidenceCount(count, locale)}</dd></div>;
  const cancel = () => {
    generation.current++;
    setChecking(undefined);
    setBatch("");
  };
  const check = async (queries: { target?: string; expected: UsageCount }[]) => {
    if (!props.identity || checking !== undefined || !queries.length) return;
    const id = ++generation.current;
    const current = () => id === generation.current;
    setAudits(previous => {
      const next = new Map(previous);
      for (const query of queries) next.delete(query.target ?? "");
      return next;
    });
    // Keep checks sequential. Stop on the first invalid scope or network error.
    const audit = deviceAuditBatch();
    for (const [index, { target, expected }] of queries.entries()) {
      const key = target ?? "";
      setChecking(key);
      if (queries.length > 1) setBatch(`${index + 1}/${queries.length}`);
      try {
        const result = await audit({ from, to, source: target, expected, identity: props.identity }, current);
        if (!current()) return;
        setAudits(previous => new Map(previous).set(key, result));
      } catch {
        if (!current()) return;
        setAudits(previous => new Map(previous).set(key, "error"));
        break;
      }
    }
    setChecking(undefined);
    setBatch("");
  };
  const controls = (target: string | undefined, expected: UsageCount, label?: string) => {
    if (scope !== "all" || !props.identity || to <= from) return null;
    const key = target ?? "";
    const result = audits.get(key);
    const loading = checking === key;
    const action = label ? text.check + " · " + label : text.devices;
    return <>
      <button type="button" disabled={checking !== undefined && !loading}
        onClick={() => loading ? cancel() : void check([{ target, expected }])}>
        {loading ? text.cancel : action}
      </button>
      {loading && <span role="status" className="ml-2">{text.checking}</span>}
      {result === "error" ? <p role="status">{text.changed}</p> : result && (
        result.devices ? <>
          <strong role="status">{text.match} · {text.contributors} · {result.devices.length}</strong>
          <dl>{result.devices.map((device, i) => <div key={i}>
            <dt>{device.name || "—"}{device.local && " · " + text.thisDevice}
              {!!device.lastSeen && <small>{text.lastSeen} · {new Date(device.lastSeen).toLocaleString(locale)}</small>}
            </dt>
            <dd>{evidenceCount(device.usage, locale)}</dd>
          </div>)}</dl>
        </> : <>
          <p role="status">{text.mismatch} · {text.mismatchHint}</p>
          <dl>{line(text.actual, result.actual)}
            <div><dt>{text.delta}</dt><dd>{evidenceDelta(result.delta, locale)}</dd></div>
          </dl>
        </>
      )}
    </>;
  };
  return <details className="db-usage-sources" onToggle={e => {
    if (!e.currentTarget.open) { cancel(); setAudits(new Map()); }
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
      {!failed.length && rows.length > 0 && controls(source, split.cloud)}
    </>}
    {!busy && !stale && scope !== "local" && <>
      {!!failed.length && <p role="status">{text.failed} · {failed.join(", ")}</p>}
      {!!sources.length && !source && <div className="db-usage-breakdown">
        <header>
          <strong>{text.breakdown}</strong>
          {props.identity && scope === "all" && to > from && sources.filter(row => row.split).length > 1 &&
            <button type="button" disabled={checking !== undefined && !batch}
              onClick={() => batch ? cancel() : void check(sources.flatMap(item =>
                item.split ? [{ target: item.source, expected: item.split.cloud }] : []))}>
              {batch ? text.cancel + " · " + batch : text.checkSources}
            </button>}
        </header>
        {sources.map(item => <section key={item.source}>
          <b>{item.label}</b>
          {!item.split ? <p role="status">{text.unknown}</p> : <>
            <dl>
              {line(text.cloud, item.split.cloud)}
              {scope === "all" && line(text.pending, item.split.pending)}
            </dl>
            {item.split.incomplete && <p role="status">{text.pendingError}</p>}
            {scope === "all" && <small>{item.syncedAt ? text.synced + " · " +
              new Date(item.syncedAt).toLocaleString(locale) : text.noSync}</small>}
            {controls(item.source, item.split.cloud, item.label)}
          </>}
        </section>)}
      </div>}
    </>}
    <button type="button" disabled={busy} onClick={props.reload}>{text.retry}</button>
    <button type="button" onClick={() => void openMainWindow("sync").catch(() => {})}>{text.sync}</button>
  </details>;
}
