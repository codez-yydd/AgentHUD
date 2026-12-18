import { useI18n } from "../../i18n";
import type { Currency, LiveSession, TaskRequest } from "../../types";
import {
  formatTaskCost, stamp, targetName, taskHighlights, taskRequestCost,
  type TaskGroup, type TaskTopRequests,
} from "./taskTimeline";

export function TaskInsightsPanel({ members, selected, top, totalUsd, currency, onPick, onInspect }: {
  members: TaskGroup["members"];
  selected: LiveSession;
  top: TaskTopRequests;
  totalUsd: number;
  currency: Currency;
  onPick: (session: LiveSession, row: TaskRequest) => void;
  onInspect: (session: LiveSession, tools: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const summary = taskHighlights(members, top, totalUsd);
  if (!summary || !selected.insights) return null;
  const { agent, share, failures, unknown, last } = summary;
  const { phases, switches, last_switch } = selected.insights;
  const related = (selected.recent_requests ?? []).filter(row =>
    row.status === "error" || (row.retry_count ?? 0) > 0);
  const sessionDetails = phases || last_switch || related.length > 0 || selected.source === "claude";
  if (!failures && share == null && !agent && !sessionDetails) return null;
  const money = (usd: number, cny: number) => formatTaskCost(currency === "usd" ? usd : cny, currency);
  const count = (n: number) => Math.round(n).toLocaleString(locale);
  const before = phases?.[0].cache_ratio;
  const after = phases?.[1].cache_ratio;
  const delta = before != null && after != null ? (after - before) * 100 : null;
  return (
    <section className="db-task-insights">
      <h5>{t("dashboard.sessions.insights.title")}</h5>
      {share != null && <div className="db-task-insights__share">
        <span>{t("dashboard.sessions.insights.share", { n: top.items.length, pct: (share * 100).toFixed(1) })}</span>
        <span aria-hidden="true"><i style={{ width: share * 100 + "%" }} /></span>
      </div>}
      {agent && <div>
        {t("dashboard.sessions.insights.agent")} ·{" "}
        <button type="button" aria-pressed={selected === agent} onClick={() => onInspect(agent, false)}>
          {targetName(agent)} · {money(agent.cost_usd, agent.cost_cny)}
        </button>
      </div>}
      {failures > 0 && <>
        <div>
          {t("dashboard.sessions.insights.fail", { n: failures,
            amount: unknown === failures ? "—" : money(summary.usd, summary.cny) })}
          {unknown > 0 && " · " + t("dashboard.sessions.insights.unknown", { n: unknown })}
          {last && <> · <button type="button" onClick={() => onPick(last.session, last.row)}>
            {t("dashboard.sessions.insights.last")} · {stamp(last.row.ts)}
          </button></>}
        </div>
        <p>{t("dashboard.sessions.insights.note")}</p>
      </>}
      {sessionDetails && <h6>{t("dashboard.sessions.insights.scope")} · {targetName(selected)}</h6>}
      {related.length > 0 && (
        <details className="db-task-insights__related">
          <summary>{t("dashboard.sessions.insights.related", {
            n: related.length, total: selected.recent_requests?.length ?? 0,
          })}</summary>
          <div>
            {related.map(row => (
              <button type="button" key={JSON.stringify([row.row_key, row.ts])}
                onClick={() => onPick(selected, row)}>
                <span>{stamp(row.ts)} · {row.model_id || t("dashboard.sessions.cost.unknown")}</span>
                <span>
                  {row.status === "error" && t("dashboard.logs.statusFailed") + " · "}
                  {!!row.retry_count && t("dashboard.logs.detailRetry") + " " + row.retry_count + " · "}
                  {taskRequestCost(row, currency)}
                </span>
              </button>
            ))}
          </div>
        </details>
      )}
      {phases && <>
        <div className="db-task-insights__phases num">
          <span>{t("dashboard.sessions.insights.input")}</span>
          <strong>{count(phases[0].mean_prompt)} → {count(phases[1].mean_prompt)} tokens</strong>
          {before != null && after != null && delta != null && <>
            <span>{t("dashboard.sessions.insights.cache")}</span>
            <strong>{(before * 100).toFixed(1)}% → {(after * 100).toFixed(1)}%{" "}
              ({t("dashboard.sessions.insights.delta", { n: (delta > 0 ? "+" : "") + delta.toFixed(1) })})</strong>
          </>}
        </div>
        <p>{t("dashboard.sessions.insights.phases", { n: phases[0].samples })}</p>
        <p className="num">{phases.map(p => stamp(p.start) + " – " + stamp(p.end)).join(" · ")}</p>
      </>}
      {last_switch && <>
        <div>{t("dashboard.sessions.insights.switch", { n: switches })}</div>
        <div className="db-task-insights__models">
          {last_switch.map((row, i) => <span key={row.row_key}>
            {i === 1 && " → "}
            <button type="button" onClick={() => onPick(selected, row)}>
              {row.model_id} · {taskRequestCost(row, currency)} · {stamp(row.ts)}
            </button>
          </span>)}
        </div>
      </>}
      {selected.source === "claude" && <button type="button" onClick={() => onInspect(selected, true)}>
        {t("dashboard.sessions.insights.read")}
      </button>}
    </section>
  );
}
