import { useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { evidenceCount, evidenceDelta, evidenceText, type UsageCount } from "../usageEvidence";
import { compareAudits, type AuditSample } from "./auditHistory";

const labels = {
  zh: {
    title: "核对历史", all: "所有来源", restored: "已恢复", only: "仅看恢复记录",
    previous: "上次差额", current: "本次差额", first: "首次核对", trend: "差额趋势",
    narrower: "缩小", wider: "扩大", stable: "不变", requests: "请求数",
    note: "仅保留当前窗口最近 100 条实查结果。按相同来源和时间区间比较绝对差额。",
    clear: "清空当前账号历史", confirm: "确认清空", cancel: "取消", empty: "没有符合条件的记录",
  },
  en: {
    title: "Audit history", all: "All sources", restored: "Recovered", only: "Recoveries only",
    previous: "Previous difference", current: "Current difference", first: "First check", trend: "Gap trend",
    narrower: "narrowed", wider: "widened", stable: "unchanged", requests: "Requests",
    note: "Last 100 live checks in this window. Absolute gaps are compared for the same source and time range.",
    clear: "Clear account history", confirm: "Confirm clear", cancel: "Cancel", empty: "No matching records",
  },
};

export function AuditHistoryPanel({ history, source, names, clear, busy }: {
  history: AuditSample[];
  source?: string;
  names: Map<string, string>;
  clear: () => void;
  busy: boolean;
}) {
  const { locale } = useI18n();
  const text = labels[locale], t = evidenceText[locale];
  const [filter, setFilter] = useState(source ?? "*");
  const [onlyRecovered, setOnlyRecovered] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [open, setOpen] = useState(false);
  const entries = useMemo(() => open ? compareAudits(history) : [], [history, open]);
  const visible = entries.filter(item => (filter === "*" || item.row.source === filter) &&
    (!onlyRecovered || item.recovered));
  const name = (id: string) => id ? names.get(id) ?? id : t.aggregate;
  const date = (ms: number) => new Date(ms).toLocaleString(locale);
  const difference = (value: UsageCount | null) => value ? evidenceDelta(value, locale) : t.checkError;
  return <details className="db-audit-history" onToggle={event => {
    setOpen(event.currentTarget.open);
    setConfirm(false);
  }}>
    <summary>{text.title} · {history.length}</summary>
    {open && <>
      <small>{text.note}</small>
      <div className="db-audit-tools">
        <select aria-label={t.source} value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="*">{text.all}</option>
          {Array.from(new Set(history.map(row => row.source))).map(id =>
            <option key={id} value={id}>{name(id)}</option>)}
        </select>
        <label><input type="checkbox" checked={onlyRecovered}
          onChange={e => setOnlyRecovered(e.target.checked)} /> {text.only}</label>
        <button type="button" disabled={busy} onClick={() => confirm ? clear() : setConfirm(true)}>
          {confirm ? text.confirm : text.clear}
        </button>
        {confirm && <button type="button" onClick={() => setConfirm(false)}>{text.cancel}</button>}
      </div>
      <div className="db-audit-log">
        {!visible.length && <p>{text.empty}</p>}
        {visible.map(({ row, previous, before, after, recovered, matched, tokens, requests }, index) =>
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
}
