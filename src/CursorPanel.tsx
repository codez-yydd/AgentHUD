import { activeCursorWeek, cursorTotalOnly } from "./agentQuota";
import { useState } from "react";
import type {
  AgentQuotaDelta,
  CursorBudgetInfo,
  CursorModelStat,
  CursorSnapshot,
  Currency,
  TrendPoint,
} from "./types";
import { formatCost, formatTokens, formatPct } from "./format";
import { TrendChart } from "./widgets";
import { EmptyState, LoadingState, SortToggle } from "./layout";
import { useI18n, type TFn } from "./i18n";
import { useNow } from "./nowClock";
import { ProviderAccountsSection } from "./ProviderAccountsSection";
import {
  CardHead,
  InlineCard,
  ModelRows,
  PageHead,
  QuotaCard,
  SpendCard,
  modelWhenText,
  type ModelRowItem,
  type QuotaCardRow,
} from "./panelCards";
import { AGENT_COLOR } from "./agentVisibility";

interface Props {
  snapshot: CursorSnapshot | null;
  loading: boolean;
  error: string | null;
  currency: Currency;
  /** USD→CNY 汇率（events 花费转 CNY 用） */
  fxRate: number;
  autoQuotaDelta?: AgentQuotaDelta;
  apiQuotaDelta?: AgentQuotaDelta;
  totalQuotaDelta?: AgentQuotaDelta;
  weeklyQuotaDelta?: AgentQuotaDelta;
}

/** 美分 → 美元 */
function centsToUsd(cents: number | null): number | null {
  return cents == null ? null : cents / 100;
}

/** 美分必须是非负安全整数；坏值按未知处理，不能折成 0。 */
function budgetCents(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

/** 零上限不是有限上限；没有正上限或其他正数依据的全零预算视为占位值。 */
function usableBudget(
  budget: CursorBudgetInfo | null | undefined
): Required<CursorBudgetInfo> | null {
  if (!budget) return null;
  const used = budgetCents(budget.used_cents);
  const limit = budgetCents(budget.limit_cents);
  const remaining = budgetCents(budget.remaining_cents);
  const cap = limit != null && limit > 0 ? limit : null;
  if (cap == null && (used ?? 0) === 0 && (remaining ?? 0) === 0) return null;
  return { used_cents: used, limit_cents: cap, remaining_cents: remaining };
}

function budgetAmountText(
  budget: Required<CursorBudgetInfo>,
  currency: Currency,
  fxRate: number,
  t: TFn
): string {
  const fmt = (cents: number) => {
    const usd = cents / 100;
    return formatCost(currency === "cny" ? usd * fxRate : usd, currency);
  };
  const parts: string[] = [];
  if (budget.used_cents != null) {
    parts.push(t("cursor.budgetUsed", { amount: fmt(budget.used_cents) }));
  }
  if (budget.limit_cents != null) {
    parts.push(t("cursor.budgetLimit", { amount: fmt(budget.limit_cents) }));
  }
  if (budget.remaining_cents != null) {
    parts.push(
      t("cursor.budgetRemaining", { amount: fmt(budget.remaining_cents) })
    );
  }
  return parts.join(" · ");
}

/** 独立预算行：只显示金额，不画百分比条，也不与其他预算相加。 */
function cursorBudgetRows(
  snapshot: CursorSnapshot,
  currency: Currency,
  fxRate: number,
  t: TFn
): QuotaCardRow[] {
  const budgets = [
    ["personal_budget", "cursor.personalBudget", snapshot.personal_budget],
    ["team_pool", "cursor.teamPool", snapshot.team_pool],
  ] as const;
  return budgets.flatMap(([key, labelKey, raw]) => {
    const budget = usableBudget(raw);
    return budget
      ? [
          {
            key,
            label: t(labelKey),
            remaining: null,
            below: budgetAmountText(budget, currency, fxRate, t),
          },
        ]
      : [];
  });
}

/** 按量余额行（cursor.on_demand）：有上限画条 + 剩余百分比，金额写法保持
 *  「已用 / 上限」（条下灰字）；零上限或只有已用金额时不画百分比。 */
function onDemandRow(
  onDemand: CursorSnapshot["on_demand"],
  currency: Currency,
  fxRate: number,
  t: TFn
): QuotaCardRow | null {
  if (!onDemand) return null;
  const monthly = onDemand.period_start != null && onDemand.resets_at != null;
  // A verified monthly reading still records consumption that happened before
  // spending was disabled, while legacy disabled readings stay hidden.
  if (onDemand.enabled === false && !monthly) return null;
  const odUsedUsd = centsToUsd(onDemand.used_cents ?? null);
  const odLimitUsd = centsToUsd(onDemand.limit_cents ?? null);
  const fmt = (usd: number) =>
    formatCost(currency === "cny" ? usd * fxRate : usd, currency);
  const resetAt = onDemand.resets_at ?? undefined;
  if (odUsedUsd == null) return null;
  const usedOf =
    odLimitUsd != null && odLimitUsd >= 0
      ? t("quota.extraUsedOf", {
          used: fmt(odUsedUsd),
          limit: fmt(odLimitUsd),
        })
      : null;
  const spent = usedOf ?? t("quota.extraUsedOnly", { used: fmt(odUsedUsd) });

  if (monthly && (onDemand.enabled === false || odLimitUsd == null || odLimitUsd <= 0)) {
    return {
      key: "ondemand",
      label: `${t("cursor.onDemand")} · ${spent}`,
      remaining: null,
      resetAt,
    };
  }
  if (monthly && odLimitUsd != null && odLimitUsd > 0) {
    return {
      key: "ondemand",
      label: t("cursor.onDemand"),
      remaining: Math.max(0, ((odLimitUsd - odUsedUsd) / odLimitUsd) * 100),
      resetAt,
      headLabel: `${t("quota.windowRemaining", {
        name: t("cursor.onDemand"),
      })} · ${spent}`,
      below: spent,
    };
  }
  // Preserve legacy label and zero-cap behavior when no monthly supplement exists.
  if (odLimitUsd != null && odLimitUsd > 0) {
    return {
      key: "ondemand",
      label: t("cursor.onDemand"),
      remaining: Math.max(0, ((odLimitUsd - odUsedUsd) / odLimitUsd) * 100),
      below: spent,
    };
  }
  return {
    key: "ondemand",
    label: t("cursor.onDemand"),
    remaining: null,
    resetText: t("quota.extraUsedOnly", { used: fmt(odUsedUsd) }),
  };
}

/** Monthly supplements carry their own period. Hide an expired cached reading
 *  until the next summary refresh, while legacy summary values have no bounds. */
function activeCursorOnDemand(
  onDemand: CursorSnapshot["on_demand"],
  nowMs: number
): CursorSnapshot["on_demand"] {
  if (!onDemand) return null;
  if (onDemand.period_start == null && onDemand.resets_at == null) return onDemand;
  const start = onDemand.period_start;
  const end = onDemand.resets_at;
  if (
    typeof start !== "number" ||
    !Number.isSafeInteger(start) ||
    typeof end !== "number" ||
    !Number.isSafeInteger(end) ||
    start > nowMs ||
    nowMs >= end
  ) {
    return null;
  }
  return onDemand;
}

/** 按模型排行数据 → 模型行（花费 / Token / 请求三种排序，口径照旧） */
function cursorModelRows(
  byModel: CursorModelStat[],
  sortBy: "cost" | "token" | "requests",
  currency: Currency,
  fxRate: number,
  t: TFn
): ModelRowItem[] {
  return byModel
    .map((m) => ({
      m,
      sortVal:
        sortBy === "cost"
          ? m.cost_usd
          : sortBy === "token"
            ? m.total_tokens
            : m.requests,
    }))
    .sort((a, b) => b.sortVal - a.sortVal)
    .map(({ m }) => ({
      key: m.model,
      name: m.model,
      title: m.model,
      sub: `${t("common.requests")} ${formatTokens(m.requests)} · Token ${formatTokens(
        m.total_tokens
      )}`,
      cost: formatCost(
        currency === "cny" ? m.cost_usd * fxRate : m.cost_usd,
        currency
      ),
    }));
}

/**
 * Cursor 用量面板：主链路（本地 Cursor 登录态 / 凭证体系单条生效）+ 底部
 * 「其他账号」可折叠区（凭证体系 kind=cookie 多账号堆叠，照 ClaudePanel 模式）。
 * 无凭证时折叠区收起为单行入口，主链路展示与原先完全一致。
 * 改版后整页一个滚动流（.panel-body）：页内标题行 → 报错 → 当前模型 →
 * 套餐额度卡（共享周额度，或旧版 Auto / API / 总额度；另含按量余额与
 * 旧版计费周期）→ Token 花费卡 → 趋势 →
 * 模型排行 → 其他账号区。
 */
export function CursorPanel(props: Props) {
  return (
    <div className="panel-body">
      <CursorPanelContent {...props} />
      {/* 其他账号：凭证为可选（optional），主链路可自动读取本地 Cursor
          登录态；配额卡与 Claude 其他账号区共用渲染 */}
      <ProviderAccountsSection
        provider="cursor"
        titleKey="stats.cursorOtherAccounts"
        kind="cookie"
        guideKey="credentials.guide.cursor"
        brand="cursor"
        optional
        accent="#8b5cf6"
        renderQuotaCards
      />
    </div>
  );
}

export function CursorPanelContent({
  snapshot,
  loading,
  error,
  currency,
  fxRate,
  autoQuotaDelta,
  apiQuotaDelta,
  totalQuotaDelta,
  weeklyQuotaDelta,
}: Props) {
  const { t } = useI18n();
  const now = useNow();
  const [trendMetric, setTrendMetric] = useState<"cost" | "token">("cost");
  const [sortBy, setSortBy] = useState<"cost" | "token" | "requests">("cost");

  // 加载中 & 无数据
  if (loading && !snapshot) {
    return <LoadingState text={t("common.loadingUsage", { name: "Cursor" })} />;
  }

  // 未登录 / 错误
  if (!snapshot || !snapshot.logged_in) {
    return (
      <EmptyState
        title={t("cursor.notLoggedIn")}
        hint={t("cursor.loginHint")}
        action={
          error ? (
            <div className="text-[10px] text-red-600/70 mt-1 leading-relaxed">
              {error}
            </div>
          ) : undefined
        }
      />
    );
  }

  // 错误但已有数据（events 拉取失败等情况）
  const partialError =
    snapshot.events_error ?? (error && snapshot.logged_in ? error : null);

  const plan = snapshot.plan;
  const onDemand = activeCursorOnDemand(snapshot.on_demand, now);
  const events = snapshot.events;

  // events 花费（转当前货币）
  const eventsCost =
    events?.total_cost_usd != null
      ? currency === "cny"
        ? events.total_cost_usd * fxRate
        : events.total_cost_usd
      : 0;
  // 26px 金额在 260px 窄窗 + 1.25 字号档下会超宽：值单行截断不折行，
  // 完整金额由 title 悬浮兜底
  const eventsCostText = formatCost(eventsCost, currency);

  // Cursor daily → TrendPoint（复用 TrendChart）
  const trendPoints: TrendPoint[] = (snapshot.daily ?? []).map((d) => ({
    label: d.date,
    total_tokens: d.total_tokens,
    requests: d.requests,
    cost_cny: d.cost_usd * fxRate,
    cost_usd: d.cost_usd,
  }));

  // 套餐额度行：有效的统一周额度优先，并完全替代旧版月账期 Auto / API /
  // 总额度；没有统一周字段时保持原有旧版展示。使用周额度自己的 reset_at，
  // 过期缓存由 activeCursorWeek 拒绝，当前面板不把它当作新鲜读数。
  const planRows: QuotaCardRow[] = [];
  const planEnabled = plan != null && plan.enabled !== false;
  const sharedWeeklyMode = plan?.weekly != null;
  const sharedWeekly = sharedWeeklyMode ? activeCursorWeek(plan, now) : null;
  if (planEnabled && sharedWeeklyMode) {
    if (sharedWeekly) {
      planRows.push({
        key: "weekly",
        label: t("cursor.sharedWeekly"),
        title: t("cursor.sharedWeeklyNote"),
        headLabel: t("cursor.sharedWeeklyRemaining"),
        remaining: 100 - sharedWeekly.used_pct,
        resetAt: sharedWeekly.reset_at,
        delta: weeklyQuotaDelta,
      });
    }
  } else if (planEnabled) {
    if (plan.auto_pct != null) {
      planRows.push({
        key: "auto",
        label: "Auto",
        headLabel: t("cursor.autoRemaining"),
        remaining: Math.max(0, 100 - plan.auto_pct),
        delta: autoQuotaDelta,
      });
    }
    if (plan.api_pct != null) {
      planRows.push({
        key: "api",
        label: "API",
        headLabel: t("cursor.apiRemaining"),
        remaining: Math.max(0, 100 - plan.api_pct),
        delta: apiQuotaDelta,
      });
    }
    const totalOnly = cursorTotalOnly(plan);
    if (totalOnly != null) {
      planRows.push({
        key: "cursor_total",
        label: t("cursor.planTotal"),
        remaining: 100 - totalOnly,
        delta: totalQuotaDelta,
      });
    }
  }
  const odRow = onDemandRow(onDemand, currency, fxRate, t);
  if (odRow) planRows.push(odRow);
  const planNotice =
    plan?.enabled === false
      ? { tone: "neutral" as const, text: t("cursor.planDisabled") }
      : planEnabled && sharedWeeklyMode
        ? {
            tone: "neutral" as const,
            text: sharedWeekly
              ? t("cursor.sharedWeeklyNote")
              : t("cursor.sharedWeeklyUnavailable"),
          }
        : plan != null && planRows.length === 0
          ? { tone: "neutral" as const, text: t("cursor.noQuotaData") }
          : undefined;
  const budgetRows = cursorBudgetRows(snapshot, currency, fxRate, t);

  // 旧版月度计费周期（foot：两端对齐，放不下折行）。统一周模式使用
  // weekly.reset_at，不混入旧月账期日期。
  const billingFoot =
    !sharedWeeklyMode &&
    (snapshot.billing_cycle_start || snapshot.billing_cycle_end) ? (
      <div className="p-qcard__cycles">
        <span>
          {snapshot.billing_cycle_start
            ? t("cursor.cycle", {
                date: snapshot.billing_cycle_start.slice(0, 10),
              })
            : ""}
        </span>
        {snapshot.billing_cycle_end && (
          <span>
            {t("cursor.resetDate", {
              date: snapshot.billing_cycle_end.slice(0, 10),
            })}
          </span>
        )}
      </div>
    ) : null;

  return (
    <>
      {/* 页内标题行：品牌块 + 账号（邮箱）+ 套餐胶囊 */}
      <PageHead
        title={snapshot.account_email || snapshot.account_name || t("cursor.unknown")}
        tile={{ brand: "cursor", color: AGENT_COLOR.cursor }}
        chips={
          snapshot.membership_type ? (
            <span className="p-tag capitalize">{snapshot.membership_type}</span>
          ) : undefined
        }
      />

      {/* 部分报错（events 拉取失败等；套餐数据可能仍可用） */}
      {snapshot.events_incomplete && (
        <div className="p-pageerror" role="status">{t("cursor.eventsIncomplete")}</div>
      )}
      {partialError && <div className="p-pageerror">{partialError}</div>}

      {/* 当前模型（没有当前模型时不渲染） */}
      {snapshot.current_model && (
        <InlineCard
          label={t("common.currentModel")}
          value={
            <span title={snapshot.current_model.model_id}>
              {snapshot.current_model.model_id}
            </span>
          }
          meta={modelWhenText(snapshot.current_model, t, Date.now())}
        />
      )}

      {/* 套餐额度卡：共享周额度（或旧版 Auto / API / 总额度）+ 按量余额；
          旧版计费周期仅在非统一周模式下显示 */}
      {(plan != null || odRow != null) && (
        <QuotaCard
          title={t("cursor.planQuota")}
          rows={planRows}
          notice={planNotice}
          foot={billingFoot}
        />
      )}

      {/* 独立预算：仅在存在可显示金额时出现，金额不加总、不画百分比条 */}
      {budgetRows.length > 0 && (
        <QuotaCard
          compact
          title={t("cursor.budgets")}
          rows={budgetRows}
          notice={
            budgetRows.some((row) => row.key === "team_pool")
              ? { tone: "neutral", text: t("cursor.teamPoolNote") }
              : undefined
          }
        />
      )}

      {/* events 概览（所选时间范围内的 Token 使用明细） */}
      {events && (
        <>
          <SpendCard
            label={t("cursor.tokenSpend")}
            labelMeta={t("cursor.selectedRange")}
            value={eventsCostText}
            sub={<>{formatTokens(events.total_tokens)} Token</>}
            metrics={[
              { label: t("common.requests"), value: String(events.requests) },
              {
                label: t("common.cacheRate"),
                value:
                  events.input_tokens + events.cache_read_tokens > 0
                    ? formatPct(
                        events.cache_read_tokens /
                          (events.input_tokens + events.cache_read_tokens)
                      )
                    : "0%",
              },
              {
                label: t("common.output"),
                value: formatTokens(events.output_tokens),
              },
            ]}
          />

          {/* 趋势图（Cursor events 按日聚合，bucket 始终为 day） */}
          {trendPoints.length > 0 && (
            <TrendChart
              points={trendPoints}
              bucket="day"
              currency={currency}
              metric={trendMetric}
              onMetricChange={setTrendMetric}
              labelTarget={4}
            />
          )}

          {/* 按模型排行：卡头 = 标题 + 排序切换（花费 / Token / 请求） */}
          {snapshot.by_model.length > 0 && (
            <section className="p-card--frame">
              <CardHead
                title={t("cursor.byModel")}
                end={
                  <SortToggle
                    options={[
                      { key: "cost" as const, label: t("common.cost") },
                      { key: "token" as const, label: "Token" },
                      { key: "requests" as const, label: t("common.requests") },
                    ]}
                    value={sortBy}
                    onChange={setSortBy}
                  />
                }
              />
              <ModelRows
                rows={cursorModelRows(snapshot.by_model, sortBy, currency, fxRate, t)}
                className="p-mrows--card"
              />
            </section>
          )}
        </>
      )}

      {/* 无 events 数据但已登录：出错原因或「暂无数据」 */}
      {!events && !snapshot.events_incomplete && (
        <section className="p-card--frame p-emptynote">
          <p>
            {snapshot.events_error
              ? t("cursor.eventsFailed", { msg: snapshot.events_error })
              : t("cursor.noEvents")}
          </p>
        </section>
      )}
    </>
  );
}

/**
 * Cursor「其他账号」区：凭证体系 ~/.agenthud/credentials/cursor.json 的
 * kind=cookie 条目（浏览器复制的 WorkosCursorSessionToken Cookie 头，含
 * 旧手动 cookie 的一次性迁移条目），每条凭证调同一 usage-summary 端点
 * 展示套餐额度（后端 get_provider_quota("cursor")）。
 * - 本地登录态不在此展示（上方主面板），避免双查询；
 * - 有凭证时默认展开（凭证卡 + 每账号一张配额卡）；无凭证时收起为单行
 *   入口（保持单账号用户界面基本不变，同时保留添加第一条凭证的入口）；
 * - 凭证为可选（optional）：主链路可自动读取本地 Cursor 登录态，手动
 *   Cookie 适合无本机登录态或多账号堆叠场景；
 * - 刷新时机：挂载补刷一轮（缓存缺失或老化 >120s）+ 凭证增删改事件
 *   （DataCache 联动）+ 手动刷新 + 120s 通用轮询（App 的 presence 探测
 *   名单含 cursor，有凭证才轮询）。
 * 改版任务 6：原独立的 CursorOtherAccounts 与 ProviderAccountsSection
 * 逐条核对一致（展开规则 / 刷新时机 / 渲染门槛 / InlineCard 结构），删掉
 * 重复实现改调共用组件；optional=true 延续「凭证可选」的双数据源空态。
 */
