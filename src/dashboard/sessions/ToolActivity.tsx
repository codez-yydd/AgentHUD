import { useEffect, useState } from "react";
import { getSessionTools } from "../../api";
import { useI18n } from "../../i18n";
import type { LiveSession, SessionReadComparison, SessionToolFeed } from "../../types";
import { toolTracks } from "./taskTimeline";

function time(ms: number | null, withDate: boolean) {
  if (ms == null) return "—";
  const d = new Date(ms);
  const clock = d.toTimeString().slice(0, 8);
  const fraction = String(d.getMilliseconds()).padStart(3, "0");
  const prefix = withDate ? `${d.getMonth() + 1}/${d.getDate()} ` : "";
  return `${prefix}${clock}.${fraction}`;
}

function interval(ms: number | null) {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.floor(ms / 60000)} m ${Math.floor(ms / 1000) % 60} s`;
}

/** Only local Claude Code supplies aggregate comparison evidence. */
export function readComparisonOf(
  source: string,
  feed: SessionToolFeed
): SessionReadComparison | undefined {
  return source === "claude" ? feed.read_comparison : undefined;
}

export function ReadComparison({ summary }: { summary: SessionReadComparison }) {
  const { t } = useI18n();
  return (
    <section
      className="db-task__read-compare"
      aria-label={t("dashboard.sessions.tools.readTitle")}
    >
      <div className="db-task__read-head">
        <h5>{t("dashboard.sessions.tools.readTitle")}</h5>
        <span>{t("dashboard.sessions.tools.readScope")}</span>
      </div>
      {summary.comparable_samples > 0 ? (
        <dl className="db-task__read-metrics">
          <div>
            <dt>{t("dashboard.sessions.tools.readSamples")}</dt>
            <dd>{summary.comparable_samples}</dd>
          </div>
          <div>
            <dt>{t("dashboard.sessions.tools.readSame")}</dt>
            <dd>{summary.same_content}</dd>
          </div>
          <div>
            <dt>{t("dashboard.sessions.tools.readChanged")}</dt>
            <dd>{summary.changed_content}</dd>
          </div>
        </dl>
      ) : (
        <p className="db-task__read-empty">
          {t("dashboard.sessions.tools.readNoEvidence")}
        </p>
      )}
      {summary.partial && (
        <p className="db-task__partial">{t("dashboard.sessions.tools.readPartial")}</p>
      )}
      <p className="db-sessions__note">{t("dashboard.sessions.tools.readNote")}</p>
    </section>
  );
}

export function ToolActivity({ session, generatedAt, windowHours, today = false }: {
  today?: boolean;
  session: LiveSession;
  generatedAt: number;
  windowHours: number;
}) {
  const { t } = useI18n();
  const [feed, setFeed] = useState<SessionToolFeed | null>();
  const { source, session_id } = session;
  useEffect(() => {
    let current = true;
    getSessionTools(source, session_id, windowHours, generatedAt, today).then(
      result => { if (current) setFeed(result); },
      () => { if (current) setFeed(null); }
    );
    return () => { current = false; };
  }, [source, session_id, windowHours, generatedAt, today]);

  if (!feed) {
    return <p className="db-sessions__detail-sub" role="status">
      {feed === null ? t("dashboard.sessions.tools.unavailable") : t("dashboard.sessions.tools.loading")}
    </p>;
  }
  const rows = toolTracks(feed.calls);
  const readComparison = readComparisonOf(session.source, feed);
  const dates = new Set(feed.calls.flatMap(c => [c.started_at, c.ended_at])
    .filter((ms): ms is number => ms != null).map(ms => new Date(ms).toDateString()));
  const showDates = dates.size > 1;
  return (
    <>
      {feed.partial && <p className="db-task__partial" role="status">{t("dashboard.sessions.tools.partial")}</p>}
      {readComparison && <ReadComparison summary={readComparison} />}
      {!rows.length ? (
        <p className="db-sessions__detail-sub">{t("dashboard.sessions.tools.empty")}</p>
      ) : (
        <>
          <div className="db-task__requests">
            <table className="db-table db-task__tools">
              <thead><tr>
                <th>{t("dashboard.sessions.tools.name")}</th>
                <th>{t("dashboard.sessions.tools.times")}</th>
                <th className="db-table__num">{t("dashboard.sessions.tools.duration")}</th>
                <th>{t("dashboard.logs.colStatus")}</th>
              </tr></thead>
              <tbody>
                {rows.map(({ call, left, width, duration }, index) => {
                  const start = call.started_at;
                  const end = call.ended_at;
                  return (
                    <tr key={index}>
                      <td>{call.name === "other" ? t("dashboard.sessions.tools.other") : call.name ?? "—"}</td>
                      <td className="num" title={`${time(start, true)} – ${time(end, true)}`}>
                        <span className="db-task__times">
                          {start == null || end == null ? time(start ?? end, showDates)
                            : `${time(start, showDates)} – ${time(end, showDates)}`}
                        </span>
                        <span className="db-task__meter" aria-hidden="true">
                          <i className={width ? undefined : "db-task__point"}
                            style={{ left: `${left}%`, width: `${width}%` }} />
                        </span>
                      </td>
                      <td className="db-table__num num">{interval(duration)}</td>
                      <td>
                        {call.failed && <span className="db-task__failure">{t("dashboard.logs.statusFailed")}</span>}
                        {start == null ? t("dashboard.sessions.tools.missingStart") :
                          end == null ? t("dashboard.sessions.tools.missingEnd") :
                          !call.failed && t("dashboard.sessions.tools.returned")}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="db-sessions__note">{t("dashboard.sessions.tools.note")}</p>
        </>
      )}
    </>
  );
}
