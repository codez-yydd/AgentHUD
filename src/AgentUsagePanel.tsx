import { useState, type ReactNode } from "react";
import type {
  AgentQuotaDelta,
  Currency,
  PricingConfig,
  Stats,
  TrendBucket,
  TrendPoint,
} from "./types";
import {
  formatCost,
  formatMs,
  formatPct,
  formatTokens,
  formatTps,
  dateStr,
} from "./format";
import { modelCost } from "./merge";
import { displayModelName, hasPositivePrice, type FoldedModelStat } from "./modelName";
import { TrendChart } from "./widgets";
import { SortToggle, EmptyState, LoadingState } from "./layout";
import { useI18n } from "./i18n";
import { useDataCache } from "./DataCache";
import {
  CardHead,
  InlineCard,
  ModelRows,
  QuotaCard,
  SpendCard,
  TokenStackCard,
  useRangeLabel,
  type ModelRowItem,
  type QuotaCardRow,
} from "./panelCards";

/** 通用快照形状：Codex / Claude 的快照结构一致（stats/trend 同构 +
 *  同款五字段速率限制），TS 结构化类型直接兼容。monthly 两字段为 Kimi
 *  专属预埋（totalQuota 有值才非空）；sonnet/opus 周窗口与 extra 两对
 *  字段为 Claude 专属增量（API 响应存在才有值，缺省不渲染）；其余
 *  Agent 可选不强制提供。rate_limits_error 仅 Claude 授权类失败产出
 *  （网络类失败静默），Codex 后端不产出该字段。 */
export interface AgentUsageSnapshot {
  stats: Stats;
  trend: TrendPoint[];
  rate_limits: {
    plan_type: string | null;
    primary_pct: number | null;
    primary_reset_at: number | null;
    secondary_pct: number | null;
    secondary_reset_at: number | null;
    /** 月总额度已用百分比（仅 Kimi：会员月总额度 totalQuota） */
    monthly_pct?: number | null;
    /** 月总额度重置时间（毫秒时间戳，仅 Kimi） */
    monthly_reset_at?: number | null;
    /** Sonnet 模型专属周窗口已用百分比（仅 Claude，API 返回才有值） */
    sonnet_weekly_pct?: number | null;
    /** Sonnet 模型专属周窗口重置时间（毫秒时间戳，仅 Claude） */
    sonnet_weekly_reset_at?: number | null;
    /** Opus 模型专属周窗口已用百分比（仅 Claude，API 返回才有值） */
    opus_weekly_pct?: number | null;
    /** Opus 模型专属周窗口重置时间（毫秒时间戳，仅 Claude） */
    opus_weekly_reset_at?: number | null;
    /** 超额消费已用金额（美元，仅 Claude extra_usage） */
    extra_used?: number | null;
    /** 超额消费上限金额（美元；缺省时只展示已用金额） */
    extra_limit?: number | null;
  } | null;
  /** 授权类额度失败明确提示（仅 Claude：OAuth 凭证缺失 / token 失效） */
  rate_limits_error?: string | null;
}

/** 无数据空态文案（未安装对应 CLI 时展示）。
 *  title/hint 由品牌皮肤组件查词典传入；name 为品牌名（不进词典，加载文案插值用）。 */
export interface AgentEmptyState {
  name: string;
  icon: string;
  title: string;
  hint: string;
}

interface Props {
  snapshot: AgentUsageSnapshot | null;
  loading: boolean;
  error: string | null;
  currency: Currency;
  /** USD→CNY 汇率：人民币花费 = 美元 × 汇率（价格只存美元） */
  fxRate: number;
  trendBucket: TrendBucket;
  /** 按模型折算花费用（与 Z.ai 页同款前端自算） */
  pricing: PricingConfig;
  empty: AgentEmptyState;
  /** 缓存率口径：input 含缓存读（zcode/Codex/OpenAI 口径）还是三分并列
   *  （Anthropic 口径：input 不含 cache_read/cache_creation，需用输入侧总量
   *  做分母，否则比率会远超 100%） */
  cacheRateMode: "included" | "separate";
  /** 周额度今日增量；仅周窗口显示。 */
  agentQuotaDelta?: AgentQuotaDelta;
  /** 渲染在额度卡之前的内容（页顶额度块、加油包余额等） */
  before?: ReactNode;
  /** 渲染在模型用量之后的内容（「其他账号」区等） */
  after?: ReactNode;
}

/** 金额展示（美元，保留两位小数；服务端金额已由后端弹性解析为有限数值，
 *  脏值兜底 0，不因 NaN 渲染破版） */
function formatUsd(v: number | null | undefined): string {
  return (typeof v === "number" && Number.isFinite(v) ? v : 0).toFixed(2);
}

/** 单 CLI Agent 的用量面板（Codex / Claude / Kimi / DeepSeek Harness /
 *  OpenCode / MiniMax 六个来源共用）。整页一个滚动流（.panel-body）：
 *  before（页顶额度块等）→ 额度卡 → 总花费卡 → 当前模型 → 用量趋势 →
 *  Token 构成 → 模型用量 → after（「其他账号」区等）。
 *  品牌差异只体现在 empty（与包装组件传入的 before / after 区块），
 *  卡片观感全部走中性令牌，不再按品牌染色。 */
export function AgentUsagePanel({
  snapshot,
  loading,
  error,
  currency,
  fxRate,
  trendBucket,
  pricing,
  empty,
  cacheRateMode,
  agentQuotaDelta,
  before,
  after,
}: Props) {
  const { t } = useI18n();
  // 设备筛选「全部」且同步开启时 stats 合并了远端 token，但速度/TTFT 只来自
  // 本机（远端无耗时数据）——花费卡的「平均速度」标签显式标注「本机平均速度」
  // （Codex 无速度字段不受影响；筛选仅远端时无速度自动不渲染）
  const { deviceFilter, syncEnabled } = useDataCache();
  const mergedRemote = deviceFilter === "all" && syncEnabled;
  const [trendMetric, setTrendMetric] = useState<"cost" | "token">("cost");
  const [sortBy, setSortBy] = useState<"cost" | "token" | "requests">("cost");
  // 总花费卡 sub 里的时间范围文字（与外壳时间范围行同一 preset / custom 状态）
  const rangeLabel = useRangeLabel();

  // 快照缺失（加载中 / 空态）：面板主体换成状态占位。before / after 保持
  // 渲染——这些区块（平台余额板块、加油包余额、「其他账号」凭证区）不依赖
  // 快照，是各页没装本地 CLI / 没有本地数据时的唯一功能入口，收掉等于砍功能。
  if (loading && !snapshot) {
    return (
      <div className="panel-body">
        {before}
        <LoadingState text={t("common.loadingUsage", { name: empty.name })} />
        {after}
      </div>
    );
  }

  // 未安装 / 无会话目录 / 其他错误且无数据
  if (!snapshot) {
    return (
      <div className="panel-body">
        {before}
        <EmptyState
          title={empty.title}
          hint={empty.hint}
          action={
            error ? (
              <div className="text-[10px] text-red-600/70 mt-1">{error}</div>
            ) : undefined
          }
        />
        {after}
      </div>
    );
  }

  const stats = snapshot.stats;
  const rate = snapshot.rate_limits;
  const ov = stats.overall;

  // 总花费：对趋势桶求和（与后端口径一致，双货币各自累加）
  const totalCost = snapshot.trend.reduce(
    (s, p) => s + (currency === "cny" ? p.cost_cny : p.cost_usd),
    0
  );

  // 缓存率：included 口径 input_tokens 已含缓存读（分母=input）；
  // separate 口径（Anthropic）三项并列，分母=输入侧总量
  const inputSideTotal =
    ov.input_tokens + ov.cache_read_tokens + ov.cache_write_tokens;
  const cacheRate =
    cacheRateMode === "separate"
      ? inputSideTotal > 0
        ? ov.cache_read_tokens / inputSideTotal
        : 0
      : ov.input_tokens > 0
        ? ov.cache_read_tokens / ov.input_tokens
        : 0;

  // 额度块渲染条件：至少一行有百分比数据（中转模式 rate_limits 为 null，不渲染）
  const hasRateRow =
    rate &&
    (rate.primary_pct != null ||
      rate.secondary_pct != null ||
      rate.monthly_pct != null);

  // 额度卡行：后端返回什么就显示什么行（不做写死、不过滤）。
  // remaining = 100 − 已用百分比（环/条与百分比统一按「剩余」着色）。
  const quotaRows: QuotaCardRow[] = [];
  if (rate) {
    if (rate.primary_pct != null) {
      quotaRows.push({
        key: "primary",
        label: t("common.hour5"),
        remaining: Math.max(0, 100 - rate.primary_pct),
        resetAt: rate.primary_reset_at,
      });
    }
    if (rate.secondary_pct != null) {
      quotaRows.push({
        key: "secondary",
        label: t("common.weekly"),
        remaining: Math.max(0, 100 - rate.secondary_pct),
        resetAt: rate.secondary_reset_at,
        // 今日增量只挂在周窗口上（与改版前一致）
        delta: agentQuotaDelta,
      });
    }
    // 模型专属周窗口（仅 Claude：API 返回 seven_day_opus/sonnet 或
    // limits[].weekly_scoped 才有值，缺省完全不渲染该行）
    if (rate.opus_weekly_pct != null) {
      quotaRows.push({
        key: "opus-weekly",
        label: t("stats.claudeOpusWeekly"),
        remaining: Math.max(0, 100 - rate.opus_weekly_pct),
        resetAt: rate.opus_weekly_reset_at ?? null,
      });
    }
    if (rate.sonnet_weekly_pct != null) {
      quotaRows.push({
        key: "sonnet-weekly",
        label: t("stats.claudeSonnetWeekly"),
        remaining: Math.max(0, 100 - rate.sonnet_weekly_pct),
        resetAt: rate.sonnet_weekly_reset_at ?? null,
      });
    }
    // 超额消费金额行（仅 Claude extra_usage：月度超额金额，美元计价；
    // 没有百分比，下行写「已用 $x / $y」，上限缺失时只写已用）
    if (rate.extra_used != null || rate.extra_limit != null) {
      const used = `$${formatUsd(rate.extra_used)}`;
      quotaRows.push({
        key: "extra",
        label: t("stats.claudeExtraUsage"),
        remaining: null,
        resetText:
          rate.extra_limit != null
            ? t("quota.extraUsedOf", {
                used,
                limit: `$${formatUsd(rate.extra_limit)}`,
              })
            : t("quota.extraUsedOnly", { used }),
      });
    }
    // 月总额度（仅 Kimi 的 totalQuota 有值时出现，无今日增量口径）
    if (rate.monthly_pct != null) {
      quotaRows.push({
        key: "monthly",
        label: t("stats.kimiMonthlyQuota"),
        remaining: Math.max(0, 100 - rate.monthly_pct),
        resetAt: rate.monthly_reset_at ?? null,
      });
    }
  }

  // ===== 总花费卡的指标条：请求 / 缓存率 / 输出 + 速度类（有的才加，
  //       口径与改版前 SpeedMetricsGrid 完全一致），合起来 3 个或 6 个 =====
  const hasTps = ov.avg_tps != null && Number.isFinite(ov.avg_tps);
  const hasMax = ov.max_tps != null && Number.isFinite(ov.max_tps);
  const hasTtft = ov.avg_ttft_ms != null && Number.isFinite(ov.avg_ttft_ms);
  // request_average 口径（仅请求总耗时，如 Claude/Kimi）：数值带 ≈ 前缀
  const approx = ov.speedQuality === "request_average" ? "≈" : "";
  const spendMetrics: { label: string; value: string }[] = [
    { label: t("common.requests"), value: String(ov.requests) },
    { label: t("common.cacheRate"), value: formatPct(cacheRate) },
    { label: t("common.output"), value: formatTokens(ov.output_tokens) },
  ];
  if (hasTps) {
    spendMetrics.push({
      label: mergedRemote ? t("common.avgSpeedLocal") : t("common.avgSpeed"),
      value: `${approx}${formatTps(ov.avg_tps!)} t/s`,
    });
  }
  if (hasMax) {
    spendMetrics.push({
      label: t("common.fastestRequest"),
      value: `${approx}${formatTps(ov.max_tps!)} t/s`,
    });
  }
  if (hasTtft) {
    spendMetrics.push({
      label: t("common.ttft"),
      value: formatMs(ov.avg_ttft_ms!),
    });
  }

  // ===== Token 构成四段（设计稿 stack）。
  //  口径与旧 DetailRow 版不同：旧「输入」占比是 input_tokens / total_tokens，
  //  与缓存行加起来会超过 100%；新画法是真正的构成（四段合计 = total）：
  //  输入 = input（included 口径 input 已含缓存读，扣除 cache_read 才是
  //  真实新输入）；缓存 = cache_read + cache_write；输出 = output − reasoning；
  //  推理 = reasoning（为 0 不出段）。宽度由 TokenStackCard 按四段合计归一化。
  const inputTokens =
    cacheRateMode === "included"
      ? Math.max(0, ov.input_tokens - ov.cache_read_tokens)
      : ov.input_tokens;
  const cacheTokens = ov.cache_read_tokens + ov.cache_write_tokens;
  const outputTokens = Math.max(0, ov.output_tokens - ov.reasoning_tokens);
  const stackSegments = [
    { key: "input", label: t("common.input"), tokens: inputTokens, tone: 0 as const },
    { key: "cache", label: t("common.cache"), tokens: cacheTokens, tone: 1 as const },
    { key: "output", label: t("common.output"), tokens: outputTokens, tone: 2 as const },
    ...(ov.reasoning_tokens > 0
      ? [
          {
            key: "reasoning",
            label: t("common.reasoning"),
            tokens: ov.reasoning_tokens,
            tone: 3 as const,
          },
        ]
      : []),
  ];

  // ===== 当前模型 + 相对时间（与改版前 CurrentModelBar 同口径）=====
  const model = stats.current_model;
  let modelWhen: string | null = null;
  if (model) {
    const min = Math.floor(Math.max(0, Date.now() - model.last_used_ms) / 60_000);
    modelWhen =
      min < 1
        ? t("common.justNow")
        : min < 60
          ? t("common.minutesAgo", { n: min })
          : min < 1440
            ? t("common.hoursAgo", { n: Math.floor(min / 60) })
            : min < 43200
              ? t("common.daysAgo", { n: Math.floor(min / 1440) })
              : dateStr(model.last_used_ms);
  }

  // ===== 模型用量行：请求 / Token / 花费 / 速度 / 无价格提醒（口径照旧）=====
  const modelRows: ModelRowItem[] = [];
  let hasSpeedCol = false;
  if (stats.by_model.length > 0) {
    const rows = stats.by_model.map((m) => {
      const hasPrice = hasPositivePrice(m.model_id, pricing);
      const costVal = modelCost(
        m.model_id,
        m.input_tokens,
        m.output_tokens,
        m.cache_read_tokens,
        pricing,
        currency,
        fxRate,
        cacheRateMode === "separate" ? "claude" : "zcode",
        m.cache_write_tokens
      );
      // 发生折叠时 tooltip 列出被合并的原始写法与请求份额
      const vs = (m as FoldedModelStat).variants;
      const variantTitle =
        vs && vs.length > 1
          ? vs.map((v) => `${v.model_id} ×${v.requests}`).join(" · ")
          : undefined;
      return {
        m,
        hasPrice,
        costVal,
        variantTitle,
        sortVal:
          sortBy === "cost" ? costVal : sortBy === "token" ? m.total_tokens : m.requests,
      };
    });
    rows.sort((a, b) => b.sortVal - a.sortVal);
    // 任一模型有速度数据才显示速度列（Claude 有、Codex 无，自动隐藏）
    hasSpeedCol = rows.some((r) => r.m.avg_tps != null);
    for (const { m, hasPrice, costVal, variantTitle } of rows) {
      // 标签只显示模型名（去掉第三方 CLI 拼进 id 的 provider 配置名前缀）；
      // 完整 id 仍保留在 tooltip 里
      const label = displayModelName(m.model_id);
      const title =
        [label !== m.model_id ? m.model_id : null, variantTitle]
          .filter(Boolean)
          .join(" · ") || undefined;
      modelRows.push({
        key: m.provider_id + m.model_id,
        name: label,
        title,
        warn: hasPrice ? undefined : t("common.noPrice"),
        sub: `${t("common.requests")} ${formatTokens(m.requests)} · Token ${formatTokens(
          m.total_tokens
        )}`,
        cost: hasPrice ? formatCost(costVal, currency) : "—",
        costMuted: !hasPrice,
        speed: hasSpeedCol
          ? m.avg_tps != null
            ? `${m.speedQuality === "request_average" ? "≈" : ""}${formatTps(m.avg_tps)} t/s`
            : "—"
          : null,
      });
    }
  }

  return (
    <div className="panel-body">
      {/* 包装组件注入的页顶区块（页顶额度块 / 加油包余额等） */}
      {before}

      {/* 授权类失败明确提示（仅 Claude 产出：OAuth 凭证缺失 / token 失效）：
          有额度行时以额度卡正常展示（该字段必为 null），此处覆盖失败态，
          区别于网络类失败的静默不渲染 */}
      {!hasRateRow && snapshot.rate_limits_error ? (
        <QuotaCard
          title={t("stats.rateLimits")}
          rows={[]}
          notice={{
            tone: "warn",
            text: <>⚠ {snapshot.rate_limits_error}</>,
            title: snapshot.rate_limits_error,
          }}
        />
      ) : (
        hasRateRow &&
        rate && (
          <QuotaCard
            title={t("stats.rateLimits")}
            tag={
              rate.plan_type ? (
                <span className="capitalize">{rate.plan_type}</span>
              ) : undefined
            }
            rows={quotaRows}
          />
        )
      )}

      {/* 总花费卡：大数字 + 「时间范围 · 总 Token」+ 指标条（请求 / 缓存率 /
          输出 / 平均速度 / 最快请求 / 首字） */}
      <SpendCard
        value={formatCost(totalCost, currency)}
        sub={
          <>
            {rangeLabel} · {formatTokens(ov.total_tokens)} Token
          </>
        }
        metrics={spendMetrics}
      />

      {/* 当前模型（没有当前模型时不渲染） */}
      {model && modelWhen && (
        <InlineCard
          label={t("common.currentModel")}
          value={
            <span title={model.model_id}>{displayModelName(model.model_id)}</span>
          }
          meta={modelWhen}
        />
      )}

      {/* 用量趋势（已换新观感，传参照旧） */}
      {snapshot.trend.length > 0 && (
        <TrendChart
          points={snapshot.trend}
          bucket={trendBucket}
          currency={currency}
          metric={trendMetric}
          onMetricChange={setTrendMetric}
        />
      )}

      {/* Token 构成（分段堆叠条 + 图例，四段算法见上方注释） */}
      <TokenStackCard segments={stackSegments} />

      {/* 模型用量：卡头 = 标题 + 排序切换（请求 / Token / 花费），下面逐行 */}
      {stats.by_model.length > 0 && (
        <section className="p-card--frame">
          <CardHead
            title={t("common.modelUsage")}
            end={
              <SortToggle
                options={[
                  { key: "requests" as const, label: t("common.requests") },
                  { key: "token" as const, label: "Token" },
                  { key: "cost" as const, label: t("common.cost") },
                ]}
                value={sortBy}
                onChange={setSortBy}
              />
            }
          />
          <ModelRows rows={modelRows} className="p-mrows--card" />
        </section>
      )}

      {/* 包装组件注入的页尾区块（「其他账号」区等） */}
      {after}
    </div>
  );
}
