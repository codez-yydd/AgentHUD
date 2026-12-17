import { useEffect, useMemo, useRef, useState } from "react";
import { formatTokensLocale } from "../../format";
import { useI18n } from "../../i18n";
import { EmptyState } from "../../layout";
import type { Currency, LiveSession, TaskReminder } from "../../types";
import { sourceLabel } from "../logs/model";
import { costOf } from "../overview/derive";
import { ToolActivity } from "./ToolActivity";
import { TaskCosts } from "./TaskCosts";
import {
  estimatedCost,
  groupTasks,
  locateReminder,
  resolveTaskSession,
  stamp,
  targetName,
  taskCosts,
  taskRequestCost,
  taskRequestCount,
  trackPosition,
} from "./taskTimeline";

function elapsed(ms: number) {
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(pad).join(":");
}

export function TaskTimeline({
  sessions, currency, onOpen, generatedAt, windowHours, reminder, onDismiss,
}: {
  sessions: LiveSession[];
  reminder?: TaskReminder;
  onDismiss: () => void;
  generatedAt: number;
  windowHours: number;
  currency: Currency;
  onOpen: (session: LiveSession) => void;
}) {
  const { t, locale } = useI18n();
  const groups = useMemo(() => groupTasks(sessions), [sessions]);
  const [showTools, setToolsOpen] = useState(false);
  const [selection, setSelection] = useState<{ key: string; id: string }>();
  const match = reminder ? locateReminder(groups, reminder) : null;
  const task = reminder ? match?.task : groups.find(group => group.key === selection?.key) ?? groups[0];
  const costs = useMemo(() => task && taskCosts(task), [task]);
  const activePick = useRef<HTMLButtonElement>(null);
  const detailTitle = useRef<HTMLHeadingElement>(null);
  const linkedKey = match?.task.key;
  useEffect(() => {
    if (!linkedKey) return;
    activePick.current?.scrollIntoView({ block: "nearest" });
    detailTitle.current?.focus({ preventScroll: true });
    detailTitle.current?.scrollIntoView({ block: "nearest" });
  }, [linkedKey]);
  if (reminder && !match) {
    return (
      <EmptyState
        title={t(reminder.quota_end ? "dashboard.codexChanges.notFound" : "dashboard.sessions.tasks.notFound")}
        hint={t(reminder.task_key ? "dashboard.sessions.tasks.notIndexed" : "dashboard.sessions.tasks.expired")}
        action={<button type="button" className="db-btn" onClick={onDismiss}>
          {t("dashboard.sessions.tasks.showAll")}
        </button>}
      />
    );
  }
  if (!task) {
    return <EmptyState title={t("dashboard.sessions.tasks.empty")} hint={t("dashboard.sessions.tasks.hint")} />;
  }
  const chosen = resolveTaskSession(task, selection, match?.session);
  // If the selected row ages out, do not scan the automatic fallback's log.
  const toolsOpen = showTools && selection?.key === task.key && chosen.session_id === selection.id;
  const requests = chosen.recent_requests ?? [];
  return (
    <div className="db-sessions__split">
      <aside className="db-sessions__picks" aria-label={t("dashboard.sessions.tabTasks")}>
        {groups.map(group => (
          <button
            key={group.key}
            ref={task === group ? activePick : null}
            type="button"
            aria-pressed={task === group}
            className={`db-sessions__pick${task === group ? " db-sessions__pick--active" : ""}`}
            onClick={() => {
              onDismiss();
              setSelection({ key: group.key, id: group.root.session_id });
            }}
          >
            <span className="db-sessions__pick-top">
              <span className="db-sessions__pick-source">{sourceLabel(group.root.source)}</span>
              <span className="db-sessions__pick-time num">{stamp(group.end)}</span>
            </span>
            <span className="db-sessions__pick-name" title={targetName(group.root)}>{targetName(group.root)}</span>
            <span className="db-sessions__pick-meta num">
              {group.missing ? t("dashboard.sessions.tasks.missing") :
                t("dashboard.sessions.tasks.count", { n: group.members.length })} ·{" "}
              {formatTokensLocale(group.tokens, locale)} tokens
            </span>
          </button>
        ))}
      </aside>
      <div className="db-sessions__detail db-task">
        <header className="db-sessions__detail-head">
          <div>
            <h3
              ref={detailTitle}
              tabIndex={match ? -1 : undefined}
              className="db-sessions__detail-title"
            >
              {targetName(task.root)}
            </h3>
            <p className="db-sessions__detail-sub num">
              {task.requests} {t("dashboard.sessions.context.requests")} ·{" "}
              {formatTokensLocale(task.tokens, locale)} tokens ·{" "}
              {task.start === task.end ? t("dashboard.sessions.tasks.point") :
                t("dashboard.sessions.tasks.span", { time: elapsed(task.end - task.start) })}
            </p>
          </div>
          <span className="db-sessions__detail-cost num">
            {estimatedCost(costOf(task.usd, task.cny, currency), currency, costs?.total.unpriced_requests)}
          </span>
        </header>
        {match && reminder?.time && (
          <p className="db-sessions__detail-sub">
            {reminder.quota_end
              ? t("dashboard.codexChanges.link", { start: stamp(reminder.time), end: stamp(reminder.quota_end) })
              : t("dashboard.sessions.tasks.fromReminder", { source: sourceLabel(reminder.source), time: stamp(reminder.time) })}
          </p>
        )}
        {costs && (
          <TaskCosts
            key={task.key}
            initiallyOpen={match != null}
            costs={costs}
            currency={currency}
            missing={task.missing}
            taskMembers={task.members}
            onPickSession={(session) => {
              onDismiss();
              setToolsOpen(false);
              // Select only the owning session; top rows beyond recent 100
              // are not present in the request table to jump to.
              setSelection({ key: task.key, id: session.session_id });
            }}
          />
        )}
        {!!costs?.total.unpriced_requests && (
          <p className="db-task__partial">{t("dashboard.sessions.cost.partial", { n: costs.total.unpriced_requests })}</p>
        )}
        {task.missing && <p className="db-sessions__detail-sub">{t("dashboard.sessions.tasks.unresolved")}</p>}
        <div className="db-task__axis num">
          <span>{stamp(task.start)}</span>
          {task.start !== task.end && <span>{stamp(task.end)}</span>}
        </div>
        <div className="db-task__tracks">
          {task.members.map(({ session, depth }) => {
            const pos = trackPosition(task, session);
            const name = targetName(session);
            const label = depth ? t("dashboard.sessions.tasks.agent") :
              task.missing ? t("dashboard.sessions.tasks.missing") :
              task.members.length > 1 ? t("dashboard.sessions.tasks.main") : t("dashboard.sessions.tasks.single");
            return (
              <button key={session.session_id} type="button" aria-pressed={session === chosen}
                className="db-task__row"
                onClick={() => {
                  onDismiss();
                  setSelection({ key: task.key, id: session.session_id });
                }}
                title={`${name} · ${session.session_id}\n${stamp(session.started_at)} – ${stamp(session.last_at)}`}
              >
                <span className="db-task__name" style={{ paddingLeft: Math.min(depth, 5) * 10 }}>
                  {depth > 0 && "↳ "}{label} · {name}
                </span>
                <span className="db-task__meter" aria-hidden="true">
                  <i className={pos.width === 0 ? "db-task__point" : undefined} style={{ left: `${pos.left}%`, width: `${pos.width}%` }} />
                </span>
                <span className="num">{formatTokensLocale(session.total_tokens, locale)}</span>
              </button>
            );
          })}
        </div>
        <header className="db-sessions__detail-head">
          <div>
            <h4 className="db-sessions__detail-title">
              {targetName(chosen)}
              {task.members.length > 1 && (
                <span className="db-task-cost__selected num">
                  {estimatedCost(costOf(chosen.cost_usd, chosen.cost_cny, currency), currency, chosen.unpriced_requests)}
                </span>
              )}
            </h4>
            <p className="db-sessions__detail-sub num">
              {toolsOpen ? t("dashboard.sessions.tools.period", { hours: windowHours }) : (
                <>{t("dashboard.sessions.tasks.recent", { shown: requests.length, total: chosen.requests })}
                  {" · "}{stamp(chosen.started_at)} – {stamp(chosen.last_at)}</>
              )}
            </p>
          </div>
          <button type="button" className="db-btn" onClick={() => onOpen(chosen)}>
            {t("dashboard.sessions.openContext")}
          </button>
        </header>
        <div className="db-seg db-seg--sm db-task__switch">
          <button type="button" aria-pressed={!toolsOpen}
            className={`db-seg__btn${toolsOpen ? "" : " db-seg__btn--active"}`}
            onClick={() => setToolsOpen(false)}>
            {t("dashboard.sessions.tools.requests")}
          </button>
          <button type="button" aria-pressed={toolsOpen}
            className={`db-seg__btn${toolsOpen ? " db-seg__btn--active" : ""}`}
            onClick={() => {
              setSelection({ key: task.key, id: chosen.session_id });
              setToolsOpen(true);
            }}>
            {t("dashboard.sessions.tools.calls")}
          </button>
        </div>
        {toolsOpen ? (
          <ToolActivity
            key={`${chosen.source}/${chosen.session_id}/${windowHours}`}
            session={chosen} generatedAt={generatedAt} windowHours={windowHours}
          />
        ) : (
          <div className="db-task__requests" key={`${task.key}/${chosen.session_id}`}>
            <table className="db-table">
              <thead><tr>
                <th>{t("dashboard.logs.colTime")}</th>
                <th>{t("dashboard.sessions.colModel")}</th>
                <th className="db-table__num">{t("dashboard.logs.colInput")}</th>
                <th className="db-table__num">{t("dashboard.sessions.cost.cacheRead")}</th>
                <th className="db-table__num">{t("dashboard.logs.colOutput")}</th>
                <th className="db-table__num">{t("dashboard.sessions.cost.estimate")}</th>
                <th className="db-table__num">{t("dashboard.logs.detailRetry")}</th>
                <th>{t("dashboard.logs.colStatus")}</th>
              </tr></thead>
              <tbody>
                {requests.map(row => (
                  <tr key={row.row_key}>
                    <td className="num">{stamp(row.ts)}</td>
                    <td>{row.model_id || "—"}</td>
                    <td className="db-table__num num">{taskRequestCount(row.input)}</td>
                    <td className="db-table__num num">{taskRequestCount(row.cache_read)}</td>
                    <td className="db-table__num num">{taskRequestCount(row.output)}</td>
                    <td className="db-table__num num">{taskRequestCost(row, currency)}</td>
                    <td className="db-table__num num">{taskRequestCount(row.retry_count)}</td>
                    <td>{row.status === "completed" ? t("dashboard.logs.statusOk") :
                      row.status === "error" ? t("dashboard.logs.statusFailed") :
                      row.status === "cancelled" ? t("dashboard.logs.statusCancelled") : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
