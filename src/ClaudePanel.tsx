import type {
  AgentQuotaDelta,
  ClaudeSnapshot,
  Currency,
  PricingConfig,
  TrendBucket,
} from "./types";
import { AgentUsagePanel } from "./AgentUsagePanel";
import { useI18n } from "./i18n";
import { ProviderAccountsSection } from "./ProviderAccountsSection";

interface Props {
  snapshot: ClaudeSnapshot | null;
  loading: boolean;
  error: string | null;
  currency: Currency;
  /** USD→CNY 汇率：人民币花费 = 美元 × 汇率（价格只存美元） */
  fxRate: number;
  trendBucket: TrendBucket;
  /** 按模型折算花费用（与 Z.ai 页同款前端自算） */
  pricing: PricingConfig;
  agentQuotaDelta?: AgentQuotaDelta;
}

/** Claude 用量面板：通用 AgentUsagePanel 的详情页，「其他账号」区经 after
 *  并进同一个滚动流（额度 → 总花费 → … → 模型用量 → 其他账号 → 凭证）。
 *  「其他账号」承载手动凭证 kind=token 的多账号订阅额度；无手动凭证时该区
 *  收起为单行入口，额度/用量主链路与原先完全一致。
 *
 *  改版任务 6：原独立的 ClaudeOtherAccounts 与 ProviderAccountsSection
 *  逐条核对一致（展开规则 / 刷新时机 / 渲染门槛 / InlineCard 结构，见
 *  ProviderAccountsSection 头注释的口径清单），删掉重复实现改调共用组件；
 *  provider id "claude" 时其 useResetContext 之外的行为与原实现完全等价。 */
export function ClaudePanel(props: Props) {
  const { t } = useI18n();
  return (
    <AgentUsagePanel
      {...props}
      empty={{
        name: "Claude",
        icon: "🤖",
        title: t("stats.claudeNotFound"),
        hint: t("stats.claudeNotFoundHint"),
      }}
      cacheRateMode="separate"
      after={
        /* 本地登录态不在此展示（上方额度卡），避免双查询；有凭证时默认
            展开（凭证卡 + 每账号一张配额卡），无凭证时收起为单行入口 */
        <ProviderAccountsSection
          provider="claude"
          titleKey="stats.claudeOtherAccounts"
          kind="token"
          guideKey="credentials.guide.claude"
          brand="claude"
          accent="#d97757"
          renderQuotaCards
        />
      }
    />
  );
}
