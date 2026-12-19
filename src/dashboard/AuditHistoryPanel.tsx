import { memo, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { evidenceCount, evidenceDelta, evidenceText, type UsageCount } from "../usageEvidence";
import { analyzeAudits, auditStats, compareAudits, type AuditSample } from "./auditHistory";
import { analysisText, auditSourceLabel, historyMarkdown } from "./auditAnalysis";
import { saveReport } from "../api";

const pageSize = 12;
const labels = {
  zh: {
    back: "上一页", next: "下一页",
    title: "核对历史", all: "所有来源", restored: "已恢复", only: "仅看恢复记录",
    previous: "上次差额", current: "本次差额", first: "首次核对", trend: "差额趋势",
    narrower: "缩小", wider: "扩大", stable: "不变", requests: "请求数",
    note: "仅保留当前窗口最近 100 条实查结果。按相同来源和时间区间比较绝对差额。",
    clear: "清空当前账号历史", confirm: "确认清空", cancel: "取消", empty: "没有符合条件的记录",
  },
  en: {
    back: "Previous", next: "Next",
    title: "Audit history", all: "All sources", restored: "Recovered", only: "Recoveries only",
    previous: "Previous difference", current: "Current difference", first: "First check", trend: "Gap trend",
    narrower: "narrowed", wider: "widened", stable: "unchanged", requests: "Requests",
    note: "Last 100 live checks in this window. Absolute gaps are compared for the same source and time range.",
    clear: "Clear account history", confirm: "Confirm clear", cancel: "Cancel", empty: "No matching records",
  },
};

export const AuditHistoryPanel = memo(function AuditHistoryPanel({ history, source, names, clear, busy }: {
  history: AuditSample[];
  source?: string;
  names: Map<string, string>;
  clear: () => void;
  busy: boolean;
}) {
  const { locale } = useI18n();
  const text = labels[locale], t = evidenceText[locale];
  const a = analysisText[locale];
  const [filter, setFilter] = useState(source ?? "*");
  const [onlyRecovered, setOnlyRecovered] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [open, setOpen] = useState(false);
  const [metric, setMetric] = useState<keyof UsageCount>("tokens");
  const [series, setSeries] = useState("");
  const [page, setPage] = useState(0);
  const [save, setSave] = useState<"saving" | "saved" | "saveError">();
  const entries = useMemo(() => open ? compareAudits(history) : [], [history, open]);
  const scoped = useMemo(() => filter === "*" ? entries :
    entries.filter(item => item.row.source === filter), [entries, filter]);
  const visible = useMemo(() => onlyRecovered ? scoped.filter(item => item.recovered) : scoped,
    [onlyRecovered, scoped]);
  const pages = Math.ceil(visible.length / pageSize);
  const index = Math.min(page, Math.max(0, pages - 1));
  const stats = useMemo(() => auditStats(filter === "*" ? scoped.filter(item => item.row.source) : scoped),
    [filter, scoped]);
  const { ranking, trends } = useMemo(() => analyzeAudits(scoped), [scoped]);
  const selected = trends.find(item => item.key === series) ?? trends[0];
  const peak = Math.max(1, ...selected?.points.map(item => Math.abs(item.after?.[metric] ?? 0)) ?? []);
  const name = (id: string) => names.get(id) ?? auditSourceLabel(id, locale);
  const date = useMemo(() => new Intl.DateTimeFormat(locale, {
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
  }).format, [locale]);
  const difference = (value: UsageCount | null) => value ? evidenceDelta(value, locale) : t.checkError;
  const exportHistory = async () => {
    if (!visible.length || busy || save === "saving") return;
    setSave("saving");
    try {
      await saveReport(historyMarkdown(visible, locale), "AgentHUD-audit-history-" + Date.now() + ".md");
      setSave("saved");
    } catch {
      setSave("saveError");
    }
  };
  const selectSource = (value: string) => {
    setPage(0);
    setFilter(value);
    setSeries("");
    setSave(undefined);
  };
  return <details className="db-audit-history" onToggle={event => {
    setOpen(event.currentTarget.open);
    setConfirm(false);
  }}>
    <summary>{text.title} · {history.length}</summary>
    {open && <>
      <small>{text.note}</small>
      <div className="db-audit-tools">
        <select aria-label={t.source} value={filter} onChange={e => selectSource(e.target.value)}>
          <option value="*">{text.all}</option>
          {Array.from(new Set([...(source ? [source] : []), ...history.map(row => row.source)])).map(id =>
            <option key={id} value={id}>{name(id)}</option>)}
        </select>
        <label><input type="checkbox" checked={onlyRecovered}
          onChange={e => { setOnlyRecovered(e.target.checked); setPage(0); setSave(undefined); }} /> {text.only}</label>
        <button type="button" disabled={busy || !visible.length || save === "saving"} onClick={() => void exportHistory()}>
          {save === "saving" ? a.saving : a.export + " (" + visible.length + ")"}
        </button>
        {save && save !== "saving" && <span role="status">{t[save]}</span>}
        <button type="button" disabled={busy} onClick={() => confirm ? clear() : setConfirm(true)}>
          {confirm ? text.confirm : text.clear}
        </button>
        {confirm && <button type="button" onClick={() => setConfirm(false)}>{text.cancel}</button>}
      </div>
      {!onlyRecovered && !!scoped.length && <div className="db-audit-analysis">
        {!!stats.total && <div className="db-audit-stats">
          <b>{a.issues} {stats.rate}% ({stats.issues}/{stats.total})</b>
          <span>{t.mismatch} {stats.mismatches}</span><span>{t.checkError} {stats.errors}</span>
          <span>{a.recovered} {stats.recovered}</span>
        </div>}
        <small>{a.note}</small>
        {filter === "*" && !!ranking.length && <>
          <strong>{a.ranking}</strong>
          <div className="db-audit-ranking">
            {ranking.map(item => <button type="button" key={item.source} onClick={() => selectSource(item.source)}
              title={a.counts}>
              <span>{name(item.source)}</span>
              <span>{item.issues}/{item.total} · {item.rate}%</span>
            </button>)}
          </div>
        </>}
        {selected ? <>
          <div className="db-audit-tools">
            <strong>{a.trend}</strong>
            <select aria-label={t.range} value={selected.key} onChange={e => setSeries(e.target.value)}>
              {trends.map(({ key, points: [{ row }] }) => <option key={key} value={key}>
                {name(row.source)} · {date(row.from)} — {date(row.to)}
              </option>)}
            </select>
            <button type="button" aria-pressed={metric === "tokens"} onClick={() => setMetric("tokens")}>Token</button>
            <button type="button" aria-pressed={metric === "requests"} onClick={() => setMetric("requests")}>{a.request}</button>
          </div>
          <div className="db-audit-bars" role="list" aria-label={a.trend}>
            {selected.points.map(({ after, row }, index) => {
              const value = after && Math.abs(after[metric]);
              const tip = date(row.at) + " · " + difference(after);
              return <span role="listitem" key={index} title={tip} aria-label={tip}>
                {value === null ? "×" : <i style={{ height: (value / peak * 100) + "%" }} />}
              </span>;
            })}
          </div>
          <small>{a.chart} · {metric === "tokens" ? "Token" : a.request} 0–{peak.toLocaleString(locale)}</small>
        </> : <small>{a.needMore}</small>}
      </div>}
      {pages > 1 && <div className="db-audit-tools">
        <button type="button" disabled={!index} onClick={() => setPage(index - 1)}>{text.back}</button>
        <span aria-live="polite">{index + 1} / {pages}</span>
        <button type="button" disabled={index + 1 >= pages} onClick={() => setPage(index + 1)}>{text.next}</button>
      </div>}
      <div className="db-audit-log" key={JSON.stringify([index, filter, onlyRecovered])}>
        {!visible.length && <p>{text.empty}</p>}
        {visible.slice(index * pageSize, (index + 1) * pageSize).map(({ row, previous, before, after, recovered, matched, tokens, requests }, index) =>
          <section key={index}>
            <strong>{name(row.source)} · {recovered ? text.restored : !after ? t.checkError : matched ? t.match : t.mismatch}</strong>
            <small>{t.checkedAt} · {date(row.at)}</small>
            <small>{t.range} · {date(row.from)} — {date(row.to)}</small>
            <dl>
              <div><dt>{t.cloud}</dt><dd>{evidenceCount(row.expected, locale)}</dd></div>
              <div><dt>{t.actual}</dt><dd>{row.actual ? evidenceCount(row.actual, locale) : "—"}</dd></div>
              <div><dt>{text.previous}{previous && " · " + date(previous.at)}</dt>
                <dd>{before === undefined ? text.first : difference(before)}</dd></div>
              <div><dt>{text.current}</dt><dd>{difference(after)}</dd></div>
              {tokens && requests && <div><dt>{text.trend}</dt>
                <dd>Token {text[tokens]} · {text.requests} {text[requests]}</dd></div>}
            </dl>
          </section>)}
      </div>
    </>}
  </details>;
});
