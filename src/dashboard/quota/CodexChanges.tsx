import { useState } from "react";
import { formatTokensLocale } from "../../format";
import { useI18n } from "../../i18n";
import type { CodexQuotaAnalysis, CodexQuotaChange, TaskReminder } from "../../types";
import { Card } from "../primitives";
import { formatDateTime, windowLabel } from "./format";

const periods = [300, 10080, 43200] as const;
const changeKey = (item: CodexQuotaChange) => `${item.minutes}/${item.end}`;

function range(start: number, end: number) {
  const stamp = (time: number) => {
    const d = new Date(time);
    return `${d.getMonth() + 1}/${d.getDate()} ${d.toTimeString().slice(0, 8)}`;
  };
  return stamp(start) + " – " + (new Date(start).toDateString() === new Date(end).toDateString()
    ? new Date(end).toTimeString().slice(0, 8) : stamp(end));
}

export function CodexChanges({ analysis, onOpenTask }: {
  analysis: CodexQuotaAnalysis;
  onOpenTask: (target: TaskReminder) => void;
}) {
  const { t, locale } = useI18n();
  const [selection, setSelection] = useState("");
  const changes = analysis.changes;
  const title = t("dashboard.codexChanges.title");
  if (!changes?.length) {
    return (
      <Card title={title}>
        <p className="db-codex-quota__secondary">
          {t(!changes ? "dashboard.codexChanges.error" : "dashboard.codexChanges.empty")}
        </p>
      </Card>
    );
  }

  const selected = changes.find(item => changeKey(item) === selection) ?? changes[0];
  const visible = changes.filter(item => item.minutes === selected.minutes);
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const pct = (used: number) => number.format(100 - used) + "%";
  const tokens = (value: number) => formatTokensLocale(value, locale);
  return (
    <Card title={title} className="db-quota-changes"
      hint={t("dashboard.codexChanges.method")}
      action={
        <div className="db-seg db-seg--sm">
          {periods.map(minutes => {
            const first = changes.find(item => item.minutes === minutes);
            if (!first) return null;
            const active = minutes === selected.minutes;
            return (
              <button type="button" key={minutes} aria-pressed={active}
                className={`db-seg__btn${active ? " db-seg__btn--active" : ""}`}
                onClick={() => setSelection(changeKey(first))}>
                {windowLabel(t, minutes === 300 ? "hour5" : minutes === 10080 ? "weekly" : "codex_30d")}
              </button>
            );
          })}
        </div>
      }
    >
      <div className="db-quota-changes__grid">
        <div className="db-quota-changes__intervals">
          {visible.map(item => (
            <button type="button" key={changeKey(item)} className="db-quota-changes__interval num"
              aria-pressed={item === selected} onClick={() => setSelection(changeKey(item))}>
              <span>{range(item.start, item.end)}</span>
              <strong>{pct(item.before_used)} → {pct(item.after_used)}</strong>
              <span>{t("dashboard.codexChanges.drop", {
                value: number.format(item.after_used - item.before_used),
              })}</span>
            </button>
          ))}
        </div>
        <div className="db-quota-changes__detail">
          <div className="db-codex-quota__window-head">
            <strong className="num" title={selected.tokens.toLocaleString()}>
              {selected.requests ? t("dashboard.codexChanges.matched", {
                tokens: tokens(selected.tokens), requests: selected.requests, count: selected.session_count,
              }) : t("dashboard.codexChanges.unmatched")}
            </strong>
            <span className="db-codex-quota__secondary">
              {t("dashboard.codexChanges.reset", { time: formatDateTime(selected.reset_at) })}
            </span>
          </div>
          {selected.session_count > 0 && (
            <div className="db-quota-changes__sessions" key={changeKey(selected)}>
              <table className="db-table">
                <thead><tr>
                  <th>{t("dashboard.codexChanges.sessions")}</th>
                  <th className="db-table__num">{t("dashboard.sessions.colRequests")}</th>
                  <th className="db-table__num">{t("dashboard.codexChanges.cached")}</th>
                  <th className="db-table__num">{t("dashboard.logs.colOutput")}</th>
                  <th className="db-table__num">Tokens</th>
                </tr></thead>
                <tbody>
                  {selected.sessions.map(session => {
                    const name = session.title || t("dashboard.codexChanges.untitled", {
                      id: session.task_key.slice(-6),
                    });
                    return (
                      <tr key={session.task_key}>
                        <td>
                          <button type="button" title={t("dashboard.codexChanges.open", { name })}
                            onClick={() => onOpenTask({
                              source: "codex", task_key: session.task_key, time: selected.start, quota_end: selected.end,
                            })}>
                            <span>{name}</span><span aria-hidden="true">→</span>
                          </button>
                        </td>
                        <td className="db-table__num num">{session.requests}</td>
                        {[session.cached, session.output, session.tokens].map((value, i) => (
                          <td key={i} className="db-table__num num" title={value.toLocaleString()}>{tokens(value)}</td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {selected.session_count > selected.sessions.length && (
            <p className="db-codex-quota__secondary">{t("dashboard.codexChanges.limit", { count: selected.sessions.length })}</p>
          )}
          {selected.incomplete && <p className="db-task__partial">{t("dashboard.codexChanges.partial")}</p>}
          <p className="db-codex-quota__secondary">
            {t(selected.session_count > 1 ? "dashboard.codexChanges.multiple" : "dashboard.codexChanges.caution")}
          </p>
        </div>
      </div>
      <p className="db-codex-quota__secondary">{t("dashboard.codexChanges.scope")}</p>
    </Card>
  );
}
