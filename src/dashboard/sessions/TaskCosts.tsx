import { formatCost, formatTokensLocale } from "../../format";
import { useI18n } from "../../i18n";
import type { Currency } from "../../types";
import { costOf } from "../overview/derive";
import { estimatedCost, taskCosts } from "./taskTimeline";

type Breakdown = NonNullable<ReturnType<typeof taskCosts>>;

const TINY_COST_DISPLAY_LIMIT = 0.00005;

function formatTaskCost(value: number, currency: Currency): string {
  if (value > 0 && value < TINY_COST_DISPLAY_LIMIT) {
    return `<${currency === "cny" ? "¥" : "$"}0.0001`;
  }
  return formatCost(value, currency);
}

const BREAKDOWN_PARTS = [
  { key: "non_cache_input", labelKey: "dashboard.sessions.cost.nonCacheInput" },
  { key: "cache_read", labelKey: "dashboard.sessions.cost.cacheRead" },
  { key: "cache_write", labelKey: "dashboard.sessions.cost.cacheWrite" },
  { key: "output", labelKey: "dashboard.sessions.cost.output" },
] as const;

export function TaskCosts({ costs, currency, missing }: {
  costs: Breakdown;
  currency: Currency;
  missing: boolean;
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
        </div>
      )}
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
