import { formatTokensLocale } from "../../format";
import { useI18n } from "../../i18n";
import type { Currency, LiveSession, TaskCostBreakdown } from "../../types";
import { costOf } from "../overview/derive";
import type { TaskGroup } from "./taskTimeline";
import {
  estimatedCost,
  formatTaskCost,
  requestBreakdown,
  stamp,
  TINY_COST_DISPLAY_LIMIT,
  taskCosts,
  taskTopRequests,
  targetName,
} from "./taskTimeline";

type Breakdown = NonNullable<ReturnType<typeof taskCosts>>;

const BREAKDOWN_PARTS = [
  { key: "non_cache_input", labelKey: "dashboard.sessions.cost.nonCacheInput" },
  { key: "cache_read", labelKey: "dashboard.sessions.cost.cacheRead" },
  { key: "cache_write", labelKey: "dashboard.sessions.cost.cacheWrite" },
  { key: "output", labelKey: "dashboard.sessions.cost.output" },
] as const;

function BreakdownParts({ breakdown, currency }: {
  breakdown: TaskCostBreakdown;
  currency: Currency;
}) {
  const { t } = useI18n();
  return (
    <>
      {BREAKDOWN_PARTS.map(({ key, labelKey }) => {
        const part = breakdown[key];
        return (
          <span key={key} className="db-task-cost__part" data-cost-part={key}>
            <span>{t(labelKey)}</span>
            <span className="num">
              {formatTaskCost(costOf(part.usd, part.cny, currency), currency)}
            </span>
          </span>
        );
      })}
    </>
  );
}

export function TaskCosts({ costs, currency, missing, taskMembers, onPickSession }: {
  costs: Breakdown;
  currency: Currency;
  missing: boolean;
  taskMembers?: TaskGroup["members"];
  onPickSession?: (session: LiveSession) => void;
}) {
  const { t, locale } = useI18n();
  const { main, agents, total, models } = costs;
  const breakdown = total.cost_breakdown;
  const amount = (row: Breakdown["total"]) => {
    const cost = costOf(row.cost_usd, row.cost_cny, currency);
    if (cost > 0 && cost < TINY_COST_DISPLAY_LIMIT) {
      return formatTaskCost(cost, currency) + (row.unpriced_requests ? "*" : "");
    }
    return estimatedCost(cost, currency, row.unpriced_requests);
  };
  const mainLabel = missing || !agents.requests
    ? t("dashboard.sessions.tasks.single") : t("dashboard.sessions.tasks.main");
  const share = total.cost_usd > 0 && !total.unpriced_requests && agents.requests > 0
    ? agents.cost_usd / total.cost_usd : null;
  const top = taskMembers ? taskTopRequests(taskMembers) : null;
  return (
    <details className="db-task-cost">
      <summary>
        <span>{t("dashboard.sessions.cost.title")}</span>
        <span className="num">{mainLabel} {amount(main)}</span>
        {agents.requests > 0 && (
          <span className="num">{t("dashboard.sessions.cost.agents")} {amount(agents)}</span>
        )}
        {share != null && (
          <span className="db-task-cost__share num">
            {t("dashboard.sessions.cost.share", { percent: (share * 100).toFixed(1) })}
          </span>
        )}
      </summary>
      {breakdown && (
        <div
          className="db-task-cost__breakdown"
          role="group"
          aria-label={t("dashboard.sessions.cost.title")}
        >
          {total.unpriced_requests > 0 && (
            <span className="db-task-cost__subtotal">
              {t("dashboard.sessions.cost.knownSubtotal")}
            </span>
          )}
          <BreakdownParts breakdown={breakdown} currency={currency} />
        </div>
      )}
      {top?.items.length ? (
        <div
          className="db-task-cost__top"
          role="group"
          aria-label={t("dashboard.sessions.cost.topTitle")}
        >
          <div className="db-task-cost__top-title">
            {t("dashboard.sessions.cost.topTitle")}
          </div>
          <ol className="db-task-cost__top-list">
            {top.items.map(item => {
              const role = item.depth > 0
                ? t("dashboard.sessions.tasks.agent")
                : taskMembers && taskMembers.length > 1
                  ? t("dashboard.sessions.tasks.main")
                  : t("dashboard.sessions.tasks.single");
              const amount = costOf(
                item.request.cost_usd as number,
                item.request.cost_cny as number,
                currency,
              );
              const breakdown = requestBreakdown(item.request);
              return (
                <li key={item.key}>
                  <button
                    type="button"
                    className="db-task-cost__top-item"
                    onClick={() => onPickSession?.(item.session)}
                  >
                    <span className="db-task-cost__top-session">
                      {role} · {targetName(item.session)}
                    </span>
                    <span className="db-task-cost__top-time num">{stamp(item.request.ts)}</span>
                    <span className="db-task-cost__top-model">
                      {item.request.model_id || t("dashboard.sessions.cost.unknown")}
                    </span>
                    <span className="db-task-cost__top-amount num">
                      {formatTaskCost(amount, currency)}
                    </span>
                  </button>
                  {breakdown && (
                    <details className="db-task-cost__top-details">
                      <summary className="db-task-cost__top-toggle">
                        {t("dashboard.sessions.cost.topDetails")}
                      </summary>
                      <div
                        className="db-task-cost__breakdown db-task-cost__top-breakdown"
                        role="group"
                        aria-label={t("dashboard.sessions.cost.topDetails")}
                      >
                        <BreakdownParts breakdown={breakdown} currency={currency} />
                      </div>
                    </details>
                  )}
                </li>
              );
            })}
          </ol>
          {top.partialCandidates && (
            <p className="db-task-cost__top-note">
              {t("dashboard.sessions.cost.topPartial")}
            </p>
          )}
          {top.missingPrices && (
            <p className="db-task-cost__top-note">
              {t("dashboard.sessions.cost.topKnownOnly")}
            </p>
          )}
        </div>
      ) : null}
      <div className="db-task__requests">
        <table className="db-table">
          <thead><tr>
            <th>{t("dashboard.sessions.colModel")}</th>
            <th className="db-table__num">{t("dashboard.sessions.colRequests")}</th>
            <th className="db-table__num">Tokens</th>
            <th className="db-table__num">{t("dashboard.sessions.cost.estimate")}</th>
          </tr></thead>
          <tbody>{models.map(row => (
            <tr key={row.model_id}>
              <td>{row.model_id || t("dashboard.sessions.cost.unknown")}</td>
              <td className="db-table__num num">{row.requests.toLocaleString()}</td>
              <td className="db-table__num num" title={row.total_tokens.toLocaleString()}>
                {formatTokensLocale(row.total_tokens, locale)}
              </td>
              <td className="db-table__num num">{amount(row)}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p className="db-sessions__note">
        {t("dashboard.sessions.cost.note")}
        {total.retries > 0 && " " + t("dashboard.sessions.cost.retries", { n: total.retries })}
      </p>
    </details>
  );
}
