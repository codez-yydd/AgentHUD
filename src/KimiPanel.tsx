import type {
  AgentQuotaDelta,
  Currency,
  KimiSnapshot,
  PricingConfig,
  TrendBucket,
} from "./types";
import { AgentUsagePanel } from "./AgentUsagePanel";
import { useI18n } from "./i18n";
import { AGENT_COLOR } from "./agentVisibility";
import { ProviderAccountsSection } from "./ProviderAccountsSection";

interface Props {
  snapshot: KimiSnapshot | null;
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

/**
 * Kimi 用量面板：通用 AgentUsagePanel 的详情页，加油包余额 / 额度失败提示
 * 经 before、「其他账号」区（ProviderAccountsSection，凭证体系
 * ~/.agenthud/credentials/kimi.json：OAuth 网页登录保存的 refresh_token /
 * 手动粘贴的 API Key，每条按其 region 调对应域名组的 usages 端点展示订阅
 * 额度）经 after 并进同一个滚动流。该区与 OpenCode / MiniMax Code /
 * DeepSeek Harness 三个面板共用同一形态——没装对应 CLI、把订阅用在别的
 * agent 里的用户也能手动录入 API Key 看额度。
 */
export function KimiPanel(props: Props) {
  const { t } = useI18n();
  const { snapshot } = props;
  const booster = snapshot?.rate_limits;
  return (
    <AgentUsagePanel
      {...props}
      empty={{
        name: "Kimi Code",
        icon: "🖥️",
        title: t("stats.kimiNotFound"),
        hint: t("stats.kimiNotFoundHint"),
      }}
      cacheRateMode="separate"
      before={
        <>
          {/* 加油包余额小卡：「加油包余额」标签 + 金额（20px/600，货币符号
              小一号）+「本月已用」灰色小字（改版任务 6） */}
          {booster?.booster_balance != null && (
            <div className="p-card--frame p-booster">
              <div className="p-booster__label">{t("stats.boosterBalance")}</div>
              <div
                className="p-booster__value num"
                title={`¥${booster.booster_balance.toFixed(2)}`}
              >
                <span className="p-booster__cur">¥</span>
                {booster.booster_balance.toFixed(2)}
              </div>
              {booster.booster_monthly_used != null && (
                <div className="p-booster__used num">
                  {t("stats.boosterMonthlyUsed", {
                    amount: booster.booster_monthly_used.toFixed(2),
                  })}
                </div>
              )}
            </div>
          )}
          {/* 额度获取失败：统计仍正常展示，仅透出失败原因（与 booster 块同位
              互斥）；琥珀色文字卡（⚠ 额度查询失败：原因，改版任务 6） */}
          {snapshot && !snapshot.rate_limits && snapshot.rate_limits_error && (
            <p
              className="p-pageerror"
              title={snapshot.rate_limits_error}
            >
              ⚠ {t("quota.quotaFail")}：{snapshot.rate_limits_error}
            </p>
          )}
        </>
      }
      after={
        /* 其他账号：本地 CLI 登录态不在此展示（上方额度卡），避免双查询；
            有凭证时默认展开（凭证卡 + 每账号一张配额卡） */
        <ProviderAccountsSection
          provider="kimi"
          titleKey="stats.kimiOtherAccounts"
          kind="token"
          guideKey="credentials.guide.kimi"
          brand="kimi"
          regionOptions={[
            { value: "cn", label: t("credentials.regionCn") },
            { value: "global", label: t("credentials.regionGlobal") },
          ]}
          accent={AGENT_COLOR.kimi}
          renderQuotaCards
        />
      }
    />
  );
}
