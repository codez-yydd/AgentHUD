import type {
  AgentQuotaDelta,
  CodexSnapshot,
  Currency,
  PricingConfig,
  TrendBucket,
} from "./types";
import { AgentUsagePanel } from "./AgentUsagePanel";
import { codexSampleInfo } from "./agentQuota";
import { formatCodexPlan } from "./format";
import { useI18n } from "./i18n";

interface Props {
  snapshot: CodexSnapshot | null;
  loading: boolean;
  error: string | null;
  currency: Currency;
  /** USD→CNY 汇率：人民币花费 = 美元 × 汇率（价格只存美元） */
  fxRate: number;
  trendBucket: TrendBucket;
  /** 按模型折算花费用（与 Z.ai 页同款前端自算） */
  pricing: PricingConfig;
  agentQuotaDelta?: AgentQuotaDelta;
  thirtyDayDelta?: AgentQuotaDelta;
}

/** Codex 用量面板：通用 AgentUsagePanel 的详情页（无额外区块，也不传
 *  before / after——整页滚动流就是面板本体）。 */
export function CodexPanel(props: Props) {
  const { t } = useI18n();
  return (
    <AgentUsagePanel
      {...props}
      quotaSample={codexSampleInfo(props.snapshot?.rate_limits, t)}
      planLabel={formatCodexPlan(props.snapshot?.rate_limits?.plan_type)}
      empty={{
        name: "Codex",
        icon: "⌨️",
        title: t("stats.codexNotFound"),
        hint: t("stats.codexNotFoundHint"),
      }}
      cacheRateMode="included"
    />
  );
}
