import { useEffect, useRef, useState } from "react";
import { openMainWindow, saveReport } from "../api";
import { useI18n } from "../i18n";
import {
  auditMarkdown, auditSummaryText, deviceAuditBatch, evidenceCount, evidenceDelta, evidenceText, summarizeAudits, splitUsage,
  type AuditCache, type AuditRecord, type EvidenceRow, type UsageCount,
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
  const [audits, setAudits] = useState<Map<string, AuditRecord>>(() => new Map());
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [saveState, setSaveState] = useState<"saving" | "saved" | "saveError">();
  const [checking, setChecking] = useState<string>();
  const [batch, setBatch] = useState("");
  const summary = summarizeAudits(rows, audits);
  const { sources, issues } = summary;
  const allQueries = sources.flatMap(item =>
    item.split ? [{ target: item.source, expected: item.split.cloud }] : []);
  const aggregate = audits.get("");
  const rechecks: { target?: string; expected: UsageCount }[] = issues.flatMap(item =>
    item.retry && item.split ? [{ target: item.source, expected: item.split.cloud }] : []);
  if (aggregate && split && (aggregate.result === "error" || !aggregate.result.devices)) {
    rechecks.push({ expected: split.cloud });
  }
  const generation = useRef(0);
  const cache = useRef<AuditCache>(new Map());
  useEffect(() => () => { generation.current++; }, []);
  const save = async () => {
    if (saveState === "saving" || checking !== undefined) return;
    const id = generation.current;
    setSaveState("saving");
    try {
      const markdown = auditMarkdown(locale, from, to, summary, failed, aggregate, split?.cloud);
      await saveReport(markdown, "AgentHUD-usage-audit-" + Date.now() + ".md");
      if (generation.current === id) setSaveState("saved");
    } catch {
      if (generation.current === id) setSaveState("saveError");
    }
  };
  const line = (label: string, count: UsageCount) =>
    <div><dt>{label}</dt><dd>{evidenceCount(count, locale)}</dd></div>;
  const cancel = () => {
    generation.current++;
    setChecking(undefined);
    setBatch("");
  };
  const check = async (queries: { target?: string; expected: UsageCount }[], fresh = true) => {
    if (!props.identity || checking !== undefined || !queries.length) return;
    const id = ++generation.current;
    const current = () => id === generation.current;
    setSaveState(undefined);
    // Keep previous records until their replacements arrive. Cancellation
    // and early failure must not erase results for untouched sources.
    // Keep checks sequential. Stop on the first invalid scope or network error.
    const audit = deviceAuditBatch(undefined, cache.current, fresh);
    for (const [index, { target, expected }] of queries.entries()) {
      const key = target ?? "";
      setChecking(key);
      if (queries.length > 1) setBatch(`${index + 1}/${queries.length}`);
      try {
        const result = await audit({ from, to, source: target, expected, identity: props.identity }, current);
        if (!current()) return;
        const checkedAt = result.cachedAt ?? Date.now();
        setAudits(previous => new Map(previous).set(key, { result, checkedAt }));
      } catch {
        if (!current()) return;
        const checkedAt = Date.now();
        setAudits(previous => new Map(previous).set(key, { result: "error", checkedAt }));
        break;
      }
    }
    setChecking(undefined);
    setBatch("");
  };
  const controls = (target: string | undefined, expected: UsageCount, label?: string) => {
    if (scope !== "all" || !props.identity || to <= from) return null;
    const key = target ?? "";
    const record = audits.get(key);
    const result = record?.result;
    const loading = checking === key;
    const action = label ? text.check + " · " + label : text.devices;
    return <>
      <button type="button" disabled={checking !== undefined && !loading}
        onClick={() => loading ? cancel() : void check([{ target, expected }])}>
        {loading ? text.cancel : action}
      </button>
      {loading && <span role="status" className="ml-2">{text.checking}</span>}
      {record && <small>{result && result !== "error" && result.cachedAt ? text.reused : text.checkedAt}
        {" · "}{new Date(record.checkedAt).toLocaleString(locale)}</small>}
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
    if (!e.currentTarget.open) { cancel(); setAudits(new Map()); setOnlyIssues(false); setSaveState(undefined); }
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
      {scope === "all" && (audits.size > 0 || issues.length > 0 || failed.length > 0) && (
        <div className="db-audit-summary">
          {!!sources.length && <div role="status">{auditSummaryText(summary, locale)}</div>}
          {!!summary.mismatched && <dl>{issues.map(item => {
            const result = item.record?.result;
            return result && result !== "error" && !result.devices ?
              <div key={item.source}><dt>{item.label}</dt><dd>{evidenceDelta(result.delta, locale)}</dd></div> : null;
          })}</dl>}
          {!source && !!sources.length && <button type="button" aria-pressed={onlyIssues} disabled={checking !== undefined}
            onClick={() => setOnlyIssues(value => !value)}>
            {onlyIssues ? text.showAll : text.onlyIssues + " (" + issues.length + ")"}
          </button>}
          {!!rechecks.length && <button type="button" disabled={checking !== undefined}
            onClick={() => void check(rechecks)}>{text.recheck} ({rechecks.length})</button>}
          <button type="button" disabled={checking !== undefined || saveState === "saving"}
            onClick={() => void save()}>{saveState === "saving" ? text.saving : text.exportAudit}</button>
          {saveState && saveState !== "saving" && <span role="status">{text[saveState]}</span>}
        </div>
      )}
      {!!sources.length && !source && <div className="db-usage-breakdown">
        <header>
          <strong>{text.breakdown}</strong>
          {props.identity && scope === "all" && to > from && allQueries.length > 1 && <span>
            <button type="button" disabled={checking !== undefined && !batch}
              onClick={() => batch ? cancel() : void check(allQueries, false)}>
              {batch ? text.cancel + " · " + batch : text.checkSources}
            </button>
            {checking === undefined && audits.size > 0 &&
              <button type="button" onClick={() => void check(allQueries)}>{text.forceCheck}</button>}
          </span>}
        </header>
        {onlyIssues && !issues.length && !checking && <p>{text.noIssues}</p>}
        {sources.filter(item => !onlyIssues || item.issue || item.source === checking).map(item => <section key={item.source}>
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
