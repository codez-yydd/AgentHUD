/**
 * 简洁方案的核心卡片（悬浮面板汇总页）：当前速度 + Token 用量。
 * 观感对齐设计稿 spec/build-mock.py 的 speed_card() / usage_card()
 * （样式在 spec/mock.css 的 .speed* / .metrics / .metric；面板侧类名见
 * index.css「汇总页 · 简洁预设卡」分节）。
 * 只消费已取到的真实数据：没有速度样本时显示真实空态，不填 0 / 占位数值；
 * 用量卡的时间范围与外壳第二行的范围选择器是同一状态（卡头只显示范围文字，
 * 卡内不再放 今日/7天/30天 快捷切换）。
 */
import type { ReactNode } from "react";
import type { CurrentModel, Currency, SpeedQuality } from "./types";
import { formatCost, formatMs, formatTokens, formatTps } from "./format";
import { displayModelName } from "./modelName";
import { useI18n } from "./i18n";
import { SectionCard } from "./layout";
import { MetricsBar, splitMoney } from "./panelCards";
import { BrandTile } from "./BrandTile";
import type { BrandIconName } from "./BrandIcon";

/** AgentId → 品牌图标名（汇总页来源行 / 速度卡的品牌块共用）。
 *  本地采集型（DeepSeek Harness）有独立品牌图形（鲸鱼）；凭证驱动的新
 *  provider（汇总卡片暂只汇总前 5 个）键先补齐保证类型完整。 */
export const AGENT_BRAND: Record<string, BrandIconName | null> = {
  zai: "zai",
  codex: "codex",
  claude: "claude",
  cursor: "cursor",
  kimi: "kimi",
  copilot: "copilot",
  dsh: "dsh",
  gemini: "gemini",
  grok: "grok",
  qoder: "qoder",
  opencodego: "opencodego",
  minimax: "minimax",
  moonshot: "moonshot",
  deepseek: "deepseek",
  longcat: "longcat",
  kilo: "kilo",
  synthetic: "synthetic",
  mimo: "mimo",
  alibaba: "alibaba",
  alibabatoken: "alibabatoken",
  stepfun: "stepfun",
  doubao: "doubao",
};

/** 速度卡需要的来源摘要（SummaryTab 的 AgentSummary 子集） */
export interface SpeedAgentView {
  id: string;
  name: string;
  color: string;
  currentModel: CurrentModel | null;
  avgTps: number | null;
  speedQuality: SpeedQuality | null;
  avgTtftMs: number | null;
}

export function SimpleSpeedCard({
  agents,
  speedLocal,
  rangeLabel,
}: {
  agents: SpeedAgentView[];
  /** 设备筛选合并远端时速度只来自本机，标签显式标注 */
  speedLocal: boolean;
  /** 当前时间范围文字（卡头右侧；与 Token 用量卡同一来源） */
  rangeLabel: string;
}) {
  const { t } = useI18n();
  const withSpeed = agents
    .filter((a) => a.avgTps != null && Number.isFinite(a.avgTps))
    .sort(
      (a, b) =>
        (b.currentModel?.last_used_ms ?? 0) - (a.currentModel?.last_used_ms ?? 0)
    );
  const top = withSpeed[0] ?? null;
  const others = withSpeed.slice(1);
  const approx = top?.speedQuality === "request_average" ? "≈" : "";
  const speedText =
    top?.avgTps != null ? `${approx}${formatTps(top.avgTps)} t/s` : null;
  const speedLabel = speedLocal
    ? t("customize.speed.local")
    : t("customize.speed.label");
  const summary = top
    ? `${top.currentModel ? displayModelName(top.currentModel.model_id) : top.name} · ${
        speedText ?? t("customize.speed.none")
      }`
    : t("customize.speed.none");
  const brand = top ? (AGENT_BRAND[top.id] ?? null) : null;

  return (
    <SectionCard
      title={t("customize.card.speed")}
      card={{ window: "panel", page: "summary", id: "summary.speed" }}
      cardSummary={summary}
      className="p-card--frame p-sumcard"
      action={<span className="p-sumcard__range">{rangeLabel}</span>}
    >
      {({ detail }) =>
        top ? (
          <div className="p-speed">
            <div className="p-speed__main">
              {brand && <BrandTile brand={brand} color={top.color} size={36} />}
              <div className="p-speed__val num" title={speedText ?? undefined}>
                {approx !== "" && <span className="p-speed__approx">≈</span>}
                {formatTps(top.avgTps!)}
                <span className="p-speed__unit">t/s</span>
              </div>
            </div>
            <div className="p-speed__meta">
              <b>
                {top.currentModel
                  ? displayModelName(top.currentModel.model_id)
                  : top.name}
              </b>
              <i aria-hidden />
              <span>{top.name}</span>
              <i aria-hidden />
              <span>{speedLabel}</span>
            </div>
            {/* 「完整信息」级别且有首字延迟时补一行（悬浮提示兜底全称） */}
            {detail === "full" && top.avgTtftMs != null && (
              <div className="p-speed__ttft num">
                {t("common.ttft")} {formatMs(top.avgTtftMs)}
              </div>
            )}
            {/* 其它有速度的来源：主要信息列前 2 个、完整信息列前 4 个
                （customize.speed.fullHint「完整信息显示更多模型与 TTFT」） */}
            {others.length > 0 && (
              <div className="p-speed__others">
                {(detail === "full" ? others.slice(0, 4) : others.slice(0, 2)).map(
                  (agent) => (
                    <div key={agent.id} className="p-speed__other">
                      <span title={agent.name}>{agent.name}</span>
                      <b className="num">
                        {agent.speedQuality === "request_average" ? "≈" : ""}
                        {formatTps(agent.avgTps!)} t/s
                      </b>
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="p-speed p-speed--empty">
            <div className="p-speed__nonetitle">{t("customize.speed.none")}</div>
            <div className="p-speed__nonehint">{t("customize.speed.noneHint")}</div>
          </div>
        )
      }
    </SectionCard>
  );
}

export function SimpleUsageCard({
  tokens,
  cost,
  requests,
  currency,
  rangeLabel,
}: {
  tokens: number;
  cost: number;
  requests: number;
  currency: Currency;
  /** 当前时间范围文字（卡头右侧） */
  rangeLabel: string;
}) {
  const { t } = useI18n();
  const summary = `${rangeLabel} · ${formatTokens(tokens)} Token`;
  const tokenText = formatTokens(tokens);
  const costText = formatCost(cost, currency);
  const { symbol, num } = splitMoney(costText);

  return (
    <SectionCard
      title={t("customize.card.usage")}
      card={{ window: "panel", page: "summary", id: "summary.usage" }}
      cardSummary={summary}
      className="p-card--frame p-sumcard"
      action={<span className="p-sumcard__range">{rangeLabel}</span>}
    >
      {({ detail }) => (
        <div className="p-usage">
          {/* 主要信息：只显示 Token 一格（占满整行）；完整信息：Token / 花费 / 请求 三格 */}
          <MetricsBar
            className="p-usage__metrics"
            metrics={[
              { label: "Token", value: tokenText, title: tokenText },
              ...(detail === "full"
                ? [
                    {
                      label: t("customize.usage.rangeCost"),
                      value: (
                        <>
                          {symbol !== "" && (
                            <span className="p-metric__cur">{symbol}</span>
                          )}
                          {num}
                        </>
                      ) as ReactNode,
                      title: costText,
                    },
                    {
                      label: t("customize.usage.requests"),
                      value: formatTokens(requests),
                      title: requests.toLocaleString(),
                    },
                  ]
                : []),
            ]}
          />
          {detail === "full" && (
            <div className="p-usage__hint">{t("customize.usage.rangeHint")}</div>
          )}
        </div>
      )}
    </SectionCard>
  );
}
