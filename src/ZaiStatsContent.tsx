import { useState } from "react";
import type {
  CostResult,
  Currency,
  PricingConfig,
  Stats,
  TrendBucket,
  TrendPoint,
} from "./types";
import { formatCost, formatMs, formatPct, formatTokens, formatTps } from "./format";
import { TrendChart } from "./widgets";
import { LoadingState, SortToggle } from "./layout";
import { useDataCache } from "./DataCache";
import { useI18n } from "./i18n";
import {
  CardHead,
  InlineCard,
  ModelRows,
  SpendCard,
  TokenStackCard,
  modelWhenText,
  tokenStackSegments,
  useRangeLabel,
  type ModelRowItem,
} from "./panelCards";
import {
  canonicalModelId,
  displayModelName,
  hasPositivePrice,
  type FoldedModelStat,
} from "./modelName";

interface Props {
  stats: Stats | null;
  cost: CostResult | null;
  trend: TrendPoint[];
  pricing: PricingConfig;
  currency: Currency;
  trendBucket: TrendBucket;
}

/** Z.ai（ZCode / Coding Plan）来源页的用量统计部分，与 Claude / Codex 页
 *  （AgentUsagePanel）同一套卡片结构：总花费卡 → 当前模型 → 用量趋势 →
 *  Token 构成 → 模型用量。挂在外壳 .panel-body 滚动流里（额度卡之后）。 */
export function ZaiStatsContent({
  stats,
  cost,
  trend,
  pricing,
  currency,
  trendBucket,
}: Props) {
  const { t } = useI18n();
  // 设备筛选「全部」且同步开启时 stats 合并了远端 token，但速度/TTFT 只来自
  // 本机（远端无耗时数据）——速度指标标签显式标注「本机平均速度」；筛选仅
  // 远端时 stats 无速度字段，速度指标自动不渲染
  const { deviceFilter, syncEnabled } = useDataCache();
  const mergedRemote = deviceFilter === "all" && syncEnabled;
  const [trendMetric, setTrendMetric] = useState<"cost" | "token">("cost");
  const [sortBy, setSortBy] = useState<"cost" | "token" | "requests">("cost");
  // 总花费卡 sub 里的时间范围文字（与外壳时间范围行同一 preset / custom 状态）
  const rangeLabel = useRangeLabel();

  const totalCost =
    currency === "cny" ? cost?.total_cny ?? 0 : cost?.total_usd ?? 0;
  const perModelCost =
    currency === "cny" ? cost?.per_model_cny : cost?.per_model_usd;

  // 缓存率（included 口径：input_tokens 已含缓存读，分母 = input）
  const cacheRate =
    stats && stats.overall.input_tokens > 0
      ? stats.overall.cache_read_tokens / stats.overall.input_tokens
      : 0;

  if (!stats) return <LoadingState text={t("common.loadingUsage", { name: "Z.ai" })} />;

  const ov = stats.overall;
  const model = stats.current_model;

  // ===== 总花费卡的指标条：请求 / 缓存率 / 输出 + 速度类（有的才加，
  //       口径与 Claude / Codex 页完全一致），合起来 3 个或 6 个 =====
  const hasTps = ov.avg_tps != null && Number.isFinite(ov.avg_tps);
  const hasMax = ov.max_tps != null && Number.isFinite(ov.max_tps);
  const hasTtft = ov.avg_ttft_ms != null && Number.isFinite(ov.avg_ttft_ms);
  // request_average 口径（仅请求总耗时）数值带 ≈ 前缀
  const approx = ov.speedQuality === "request_average" ? "≈" : "";
  const spendMetrics: { label: string; value: string }[] = [
    { label: t("common.requests"), value: String(ov.requests) },
    { label: t("common.cacheRate"), value: formatPct(cacheRate) },
    { label: t("common.output"), value: formatTokens(ov.output_tokens) },
  ];
  if (hasTps) {
    spendMetrics.push({
      label: mergedRemote ? t("common.avgSpeedLocal") : t("common.avgSpeed"),
      value: `${approx}${formatTps(ov.avg_tps!)} t/s`,
    });
  }
  if (hasMax) {
    spendMetrics.push({
      label: t("common.fastestRequest"),
      value: `${approx}${formatTps(ov.max_tps!)} t/s`,
    });
  }
  if (hasTtft) {
    spendMetrics.push({
      label: t("common.ttft"),
      value: formatMs(ov.avg_ttft_ms!),
    });
  }

  // ===== 模型用量行：请求 / Token / 花费 / 速度 / 无价格提醒（口径照旧：
  //       花费按归一化模型名聚合后端 per_model 结果，不前端重算） =====
  const costById = new Map<string, number>();
  perModelCost?.forEach((x) => {
    const k = canonicalModelId(x.model_id);
    costById.set(k, (costById.get(k) ?? 0) + x.cost);
  });
  const modelRows: ModelRowItem[] = [];
  let hasSpeedCol = false;
  if (stats.by_model.length > 0) {
    const sorted = stats.by_model
      .map((m) => {
        const hasPrice = hasPositivePrice(m.model_id, pricing);
        const costVal = costById.get(canonicalModelId(m.model_id)) ?? 0;
        return {
          m,
          hasPrice,
          costVal,
          sortVal:
            sortBy === "cost"
              ? costVal
              : sortBy === "token"
                ? m.total_tokens
                : m.requests,
        };
      })
      .sort((a, b) => b.sortVal - a.sortVal);
    // 任一模型有速度数据才显示速度列（整列显示/隐藏，保持列对齐）
    hasSpeedCol = sorted.some((r) => r.m.avg_tps != null);
    for (const { m, hasPrice, costVal } of sorted) {
      // 发生折叠时在 tooltip 里列出被合并的原始写法与请求份额，便于追溯
      const vs = (m as FoldedModelStat).variants;
      const variantTitle =
        vs && vs.length > 1
          ? vs.map((v) => `${v.model_id} ×${v.requests}`).join(" · ")
          : undefined;
      const label = displayModelName(m.model_id);
      modelRows.push({
        key: m.provider_id + m.model_id,
        name: label,
        title:
          [label !== m.model_id ? m.model_id : null, variantTitle]
            .filter(Boolean)
            .join(" · ") || undefined,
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
    <>
      {/* 总花费卡：大数字 + 「时间范围 · 总 Token」+ 指标条。根用 fragment：
          本组件嵌在外壳 .panel-body 滚动流里，卡片间距由外层统一给 10px，
          与 Claude / Codex 页完全一致 */}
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
      {model && (
        <InlineCard
          label={t("common.currentModel")}
          value={
            <span title={model.model_id}>{displayModelName(model.model_id)}</span>
          }
          meta={modelWhenText(model, t, Date.now())}
        />
      )}

      {/* 用量趋势（环比徽标 / 花费-Token 切换照旧） */}
      {trend.length > 0 && (
        <TrendChart
          points={trend}
          bucket={trendBucket}
          currency={currency}
          metric={trendMetric}
          onMetricChange={setTrendMetric}
          labelTarget={4}
        />
      )}

      {/* Token 构成（分段堆叠条 + 图例；included 口径四段算法与来源页共用） */}
      <TokenStackCard segments={tokenStackSegments(ov, "included", t)} />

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
    </>
  );
}
