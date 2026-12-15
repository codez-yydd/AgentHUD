import { codexSampleInfo, isGeminiModel, opencodeGoQuotaBadge } from "../../agentQuota";
/**
 * Agent 统计表：每个 Agent 一行——图标/名称、今日 Token、范围内 Token、
 * 范围内成本、周额度剩余%（取不到显示 "--"）、5 小时窗口剩余%（无该窗口
 * 显示 "--"）。
 *
 * 品牌图标与配色对齐 agentVisibility 的 AGENT_COLOR / BrandIcon 惯例
 * （agent id 同时就是 BrandIcon 品牌名，无需再做域映射）。
 * 「全部设备」范围内某 Agent 含其他设备贡献时，范围内 Token 旁加「含远端」
 * 小标记（token 值本身已是本机 + 远端的合并结果）。
 * 5 小时列优先取快照 hour5 窗口（Z.ai 的 hour5_pct、Codex/Claude/Kimi 的
 * windows key="hour5"），额度走 provider quota 通道的 Agent（OpenCode Go /
 * MiniMax Code）取同一份条目里的 5 小时窗口；其余显示 "--"。
 * 周额度列在 provider 条目带月窗口（key="monthly"，如 OpenCode Go）时，
 * 主体（周/账单周期）与进度条下方再附加一组紧凑的「xx% 月 ↻ 时间 + 细进度条」。
 */
import { Fragment, useId, useState } from "react";
import { BrandIcon } from "../../BrandIcon";
import { quotaPercentText, formatCost, formatResetStamp, formatTokensLocale } from "../../format";
import { type TFn, useI18n } from "../../i18n";
import { remainingGradient, remainingTextColor } from "../../widgets";
import type { Currency } from "../../types";
import type { CodexModeView } from "../../codexUsage";
import { costOf, type AgentRow } from "./derive";
import { Card } from "./primitives";
import type { Hour5Info } from "./useOverviewData";

export function AgentTable({
  rows,
  currency,
  rangeLabel,
  compact = false,
  useDetail = false,
}: {
  rows: AgentRow[];
  currency: Currency;
  /** 自定义区间摘要（MM-DD ~ MM-DD；预设档不传）：作为卡片副标题前缀，
   *  「范围内」列表头的数值口径由此可读 */
  rangeLabel?: string;
  /** 简洁方案：只保留服务名 / 剩余百分比 / 重置时间（套餐余量核心信息） */
  compact?: boolean;
  /** 自定义方案：由卡片展示级别（主要 / 完整）决定是否精简 */
  useDetail?: boolean;
}) {
  const { locale, t } = useI18n();
  const [modesOpen, setModesOpen] = useState(false);
  const modesId = useId();
  const quotaOnlyCount = rows.filter((row) => row.quota != null).length;

  return (
    <Card
      title={
        compact
          ? t("customize.card.quota")
          : t("dashboard.overview.agentTitle")
      }
      frame={{ window: "dashboard", page: "overview", id: "overview.quota" }}
      summary={t("customize.summaryQuotaTable", {
        count: compact ? quotaOnlyCount : rows.length,
      })}
      sub={
        compact
          ? t("customize.quotaSubCompact")
          : rangeLabel != null
            ? `${rangeLabel} · ${t("dashboard.overview.agentSub")}`
            : t("dashboard.overview.agentSub")
      }
    >
      {({ detail }) => {
        const quotaOnly = compact || (useDetail && detail === "primary");
        // 套餐余量视图只保留有额度快照的服务：没有额度数据的服务不占一行
        const displayRows = quotaOnly
          ? rows.filter((row) => row.quota != null)
          : rows;
        return displayRows.length === 0 ? (
          <div className="db-empty">{t("dashboard.overview.agentEmpty")}</div>
        ) : (
          <div className="db-table-wrap">
            <table className="db-table">
              <thead>
                <tr>
                  <th>{t("dashboard.overview.colAgent")}</th>
                  {!quotaOnly && (
                    <>
                      <th className="db-table__num">
                        {t("dashboard.overview.colToday")}
                      </th>
                      <th className="db-table__num">
                        {t("dashboard.overview.colRange")}
                      </th>
                      <th className="db-table__num">
                        {t("dashboard.overview.colCost")}
                      </th>
                    </>
                  )}
                  <th className="db-table__quota">
                    {t("dashboard.overview.colQuota")}
                  </th>
                  <th
                    className="db-table__quota db-table__quota--compact"
                    title={t("dashboard.overview.colHour5Hint")}
                  >
                    {t("dashboard.overview.colHour5")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {displayRows.map((row) => {
                  const modes = row.codexModes;
                  return (
                    <Fragment key={row.id}>
                      <tr>
                        <td>
                          <div className="db-agent">
                            <span className="db-agent__icon" style={{ color: row.color }}>
                              <BrandIcon brand={row.id} className="h-4 w-4" />
                            </span>
                            {modes ? (
                              <button
                                type="button"
                                className="db-agent__mode-toggle"
                                aria-expanded={modesOpen}
                                aria-controls={modesOpen ? modesId : undefined}
                                title={t("dashboard.overview.codexModes")}
                                onClick={() => setModesOpen((open) => !open)}
                              >
                                <span className="db-agent__name">{row.label}</span>
                                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                  <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                                </svg>
                              </button>
                            ) : <span className="db-agent__name">{row.label}</span>}
                          </div>
                        </td>
                        {!quotaOnly && (
                          <>
                            <td className="db-table__num num">
                              {row.todayTokens > 0
                                ? formatTokensLocale(row.todayTokens, locale)
                                : "—"}
                            </td>
                            <td className="db-table__num num">
                              {row.rangeTokens > 0
                                ? formatTokensLocale(row.rangeTokens, locale)
                                : "—"}
                              {/* 范围内数值含其他设备贡献时的行内小标记（「全部设备」才会出现） */}
                              {row.remoteRangeTokens > 0 && (
                                <span
                                  className="db-tag db-tag--remote"
                                  title={t("dashboard.overview.remoteIncludedHint")}
                                >
                                  {t("dashboard.overview.remoteIncluded")}
                                </span>
                              )}
                            </td>
                            <td className="db-table__num num">
                              {costCellText(row, currency, t)}
                            </td>
                          </>
                        )}
                        <td>
                          <QuotaCell row={row} />
                        </td>
                        <td className="db-table__quota--compact">
                          {row.quota?.window === "hour5" && row.quota.opencodeOrigin && (
                            <QuotaSourceLabel origin={row.quota.opencodeOrigin} t={t} />
                          )}
                          {row.quota?.window === "hour5" && row.quota.codexSample?.origin === "rollout" && (
                            <div className="db-quota__label">{codexSampleInfo(row.quota.codexSample, t)?.label}</div>
                          )}
                          <Hour5Cell hour5={row.quota?.hour5 ?? null} />
                        </td>
                      </tr>
                      {modes && modesOpen && (
                        <tr id={modesId}>
                          <td colSpan={quotaOnly ? 3 : 6}>
                            <CodexModes
                              usage={modes}
                              total={row.rangeTokens}
                              unavailableOnServer={row.codexModesUnavailableOnServer}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      }}
    </Card>
  );
}

function CodexModes({
  usage,
  total,
  unavailableOnServer,
}: {
  usage: CodexModeView;
  total: number;
  unavailableOnServer: AgentRow["codexModesUnavailableOnServer"];
}) {
  const { locale, t } = useI18n();
  const count = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const fastTokens = usage.modes.find((row) => row.mode === "fast")?.tokens ?? 0;
  const remainingRequests = Math.max(0, (usage.unclassified?.requests ?? 0) - (unavailableOnServer?.requests ?? 0));
  const remainingTokens = Math.max(0, (usage.unclassified?.tokens ?? 0) - (unavailableOnServer?.tokens ?? 0));
  return (
    <div className="db-agent-modes">
      <div className="db-agent-modes__head">
        <strong>{t("dashboard.overview.codexModes")}</strong>
        {total > 0 && <span>{t("dashboard.overview.codexFastShare", { share: percent.format(fastTokens / total) })}</span>}
      </div>
      <dl className="db-agent-modes__groups">
        {usage.modes.map(({ mode, requests, tokens }) => (
          <div key={mode}>
            <dt>{t(`dashboard.logs.tier.${mode}`)}</dt>
            <dd className="num">
              <strong>{formatTokensLocale(tokens, locale)} Token</strong>
              <span>{t("dashboard.overview.codexModeRequests", { count: count.format(requests) })}</span>
            </dd>
          </div>
        ))}
      </dl>
      {unavailableOnServer && (
        <div>{t("dashboard.overview.codexServerModesUnavailable", {
          count: count.format(unavailableOnServer.requests),
          tokens: formatTokensLocale(unavailableOnServer.tokens, locale),
        })}</div>
      )}
      {(remainingRequests > 0 || remainingTokens > 0) && (
        <div>{t("dashboard.overview.codexModeEvidenceMissing", {
          count: count.format(remainingRequests),
          tokens: formatTokensLocale(remainingTokens, locale),
        })}</div>
      )}
    </div>
  );
}

/** 成本单元格：有成本显示金额；用量的 token 无定价（后端按 0 折算）显示「未定价」；
 *  无用量显示占位符——避免把"没配价"伪装成"不花钱"。 */
function costCellText(
  row: AgentRow,
  currency: Currency,
  t: (key: "dashboard.overview.unpriced") => string
): string {
  const cost = costOf(row.rangeCostUsd, row.rangeCostCny, currency);
  if (cost > 0) return formatCost(cost, currency);
  if (row.rangeTokens > 0) return t("dashboard.overview.unpriced");
  return "—";
}

function QuotaCell({ row }: { row: AgentRow }) {
  const { t } = useI18n();
  if (!row.quota) {
    return <span className="db-table__dash num">--</span>;
  }
  if (row.quota.weeklyUnlimited) {
    return (
      <div className="db-quota">
        <div className="db-quota__label">
          {t("summary.minimaxWeeklyUnlimited")}
        </div>
      </div>
    );
  }
  if (row.quota.window === "hour5") {
    return <span className="db-table__dash num">--</span>;
  }
  const { remainingPct, resetAt, window, fixed30 } = row.quota;
  if (remainingPct == null) {
    return <span className="db-table__dash num">--</span>;
  }
  const sample = codexSampleInfo(row.quota.codexSample, t);
  const monthly = fixed30 ?? row.quota.monthly;
  const showReset = resetAt != null && resetAt > Date.now();
  const monthlyResetAt = monthly?.resetAt ?? null;
  const showMonthlyReset = monthlyResetAt != null && monthlyResetAt > Date.now();
  return (
    <div className="db-quota" title={sample?.warning ?? sample?.label}>
      {row.quota.opencodeOrigin && (
        <QuotaSourceLabel origin={row.quota.opencodeOrigin} t={t} />
      )}
      {sample?.warning && <div className="db-quota__label">{sample.label}</div>}
      <div className="db-quota__row">
        <span
          className="db-quota__pct num"
          style={{ color: remainingTextColor(remainingPct) }}
        >
          {quotaPercentText(remainingPct)}%
        </span>
        <span className="db-quota__label">
          {window === "billing"
            ? t("dashboard.overview.billingCycle")
            : isGeminiModel(window) ? t(`credentials.windowTitle.${window}`)
            : window === "monthly" ? t("dashboard.overview.monthlyShort")
            : window === "codex_30d" ? t("stats.codex30d") : t("dashboard.overview.weekShort")}
        </span>
        {showReset && resetAt != null && (
          <span className="db-quota__reset num">↻ {formatResetStamp(resetAt)}</span>
        )}
      </div>
      <div className="db-quota__track">
        <div
          className="db-quota__fill"
          style={{
            width: `${Math.min(Math.max(remainingPct, 0), 100)}%`,
            background: remainingGradient(remainingPct),
          }}
        />
      </div>
      {/* 月额度和固定 30 天额度共用第二行，标签按实际周期显示。 */}
      {monthly && (
        <div className="db-quota__monthly">
          <div className="db-quota__row db-quota__row--monthly">
            <span
              className="db-quota__pct num"
              style={{ color: remainingTextColor(monthly.remainingPct) }}
            >
              {quotaPercentText(monthly.remainingPct)}%
            </span>
            <span className="db-quota__label">
              {fixed30 ? t("stats.codex30d") : t("dashboard.overview.monthlyShort")}
            </span>
            {showMonthlyReset && monthlyResetAt != null && (
              <span className="db-quota__reset num">
                ↻ {formatResetStamp(monthlyResetAt)}
              </span>
            )}
          </div>
          <div className="db-quota__track db-quota__track--mini">
            <div
              className="db-quota__fill"
              style={{
                width: `${Math.min(Math.max(monthly.remainingPct, 0), 100)}%`,
                background: remainingGradient(monthly.remainingPct),
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function QuotaSourceLabel({
  origin,
  t,
}: {
  origin: "local" | "official";
  t: TFn;
}) {
  const badge = opencodeGoQuotaBadge(origin, t);
  return badge ? (
    <div className="db-quota__label" title={badge.title ?? undefined}>
      {badge.label}
    </div>
  ) : null;
}

/**
 * 5 小时窗口剩余：百分数 + ↻ 重置时刻 + 细进度条（列宽紧凑，不加窗口文字
 * 标签）。重置时刻与周额度列 QuotaCell 同款小字样式、行内直接可见；容器
 * title 悬停提示保留作为补充（无重置时刻或已过期时不显示提示）。
 * 行内不换行（CSS white-space: nowrap），保证 140px 紧凑列内不错位
 *（列宽对齐 .db-quota__track 主条，重置时刻整行完整可见）。
 * 无该窗口（或额度取数失败）时显示 "--"。
 */
function Hour5Cell({ hour5 }: { hour5: Hour5Info | null }) {
  const { t } = useI18n();
  if (!hour5) {
    return <span className="db-table__dash num">--</span>;
  }
  const remaining = Math.min(Math.max(hour5.remainingPct, 0), 100);
  const resetAt = hour5.resetAt;
  const showReset = resetAt != null && resetAt > Date.now();
  const resetHint =
    showReset && resetAt != null
      ? t("dashboard.overview.hour5ResetHint", {
          time: formatResetStamp(resetAt),
        })
      : undefined;
  return (
    <div className="db-quota db-quota--compact" title={resetHint}>
      <div className="db-quota__row">
        <span
          className="db-quota__pct num"
          style={{ color: remainingTextColor(remaining) }}
        >
          {quotaPercentText(remaining)}%
        </span>
        {showReset && resetAt != null && (
          <span className="db-quota__reset num">
            ↻ {formatResetStamp(resetAt)}
          </span>
        )}
      </div>
      <div className="db-quota__track">
        <div
          className="db-quota__fill"
          style={{
            width: `${remaining}%`,
            background: remainingGradient(remaining),
          }}
        />
      </div>
    </div>
  );
}
