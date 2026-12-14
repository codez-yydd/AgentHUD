import type { Currency, DshSnapshot, PricingConfig, TrendBucket } from "./types";
import { AgentUsagePanel, type AgentUsageSnapshot } from "./AgentUsagePanel";
import { ProviderQuotaErrorBanner, QuotaEntryCard } from "./QuotaEntryCard";
import { useDataCache } from "./DataCache";
import { AGENT_COLOR } from "./agentVisibility";
import { ProviderAccountsSection } from "./ProviderAccountsSection";
import { PageHead } from "./panelCards";
import { useI18n } from "./i18n";

interface Props {
  snapshot: DshSnapshot | null;
  loading: boolean;
  error: string | null;
  currency: Currency;
  /** USD→CNY 汇率：人民币花费 = 美元 × 汇率（价格只存美元） */
  fxRate: number;
  trendBucket: TrendBucket;
  /** 按模型折算花费用（与 Z.ai 页同款前端自算） */
  pricing: PricingConfig;
}

/**
 * DSH 快照 → 通用面板快照：本地采集型**没有**订阅额度窗口，补一个
 * rate_limits: null（AgentUsagePanel 据此完全不渲染额度块；rate_limits_error
 * 为可选字段，不传即静默，不会出现授权失败提示）。stats/trend 与 z.ai 同构，
 * 其余字段结构化兼容，故只需补这一个字段。
 */
function toUsageSnapshot(
  snapshot: DshSnapshot | null
): AgentUsageSnapshot | null {
  return snapshot ? { ...snapshot, rate_limits: null } : null;
}

/** DeepSeek Harness 用量面板：通用 AgentUsagePanel 的详情页。
 *
 *  两条数据链路同页（与 MiniMax Code 合并口径同款思路）：
 *  - **本地用量**：解析 ~/.dsh 会话事件日志（纯本地采集，无凭证）；
 *  - **平台余额**：页顶「DeepSeek 平台余额」额度板块（before），展示 DeepSeek
 *    开放平台 API Key 余额或 DSH 本地登录态回退条目（凭证文件仍是
 *    ~/.agenthud/credentials/deepseek.json，provider id "deepseek"），调
 *    /user/balance 展示余额与赠送/充值拆分。
 *
 *  版式（改版后）：平台余额板块经 before、「其他账号」凭证区经 after 并进
 *  同一个滚动流（板块 → 额度卡 → … → 模型用量 → 凭证区），不再固定在滚动
 *  区外。底部 ProviderAccountsSection 只承担凭证管理（renderQuotaCards=false），
 *  不重复渲染额度卡。
 *
 *  为什么 DSH 自己不产额度条目：DSH 的本地登录态（~/.dsh/.credentials.yaml 的
 *  grant token）不是开放平台 API Key，实测打开放平台接口返回 401（见 dsh.rs
 *  模块头），DeepSeek 本身也按量计费、没有 Coding Plan 式订阅窗口——余额查询
 *  走既有 deepseek 凭证通道，不在这里臆造窗口。用户把 DeepSeek 额度用在别的
 *  agent（如 Claude Code 接 DeepSeek 端点）时，这条通道就是唯一能看到余额的入口。
 *
 *  速度口径：后端置 speedQuality="generation"（真生成窗口）且 TTFT 有真值，
 *  面板不会出现 ≈ 前缀（是否加前缀完全由 AgentUsagePanel 依 speedQuality 决定，
 *  本组件不介入）；缓存率沿用 included 口径（input 含 cache_read，与 Codex 同）。 */
export function DshPanel(props: Props) {
  const { t } = useI18n();
  const { providerQuota, providerQuotaErrors, refreshProviderQuota } =
    useDataCache();
  const cacheEntry = providerQuota["deepseek"];
  const quotaEntries = cacheEntry?.entries ?? [];
  const refreshing = cacheEntry?.refreshing ?? false;
  // 整体查询失败（command 级 Err，如凭证文件损坏）：旧值照常展示，但必须
  // 叠加错误提示（见 ProviderQuotaErrorBanner）
  const quotaError = providerQuotaErrors["deepseek"];
  // 是否已完成首轮查询（ts>0）：区分「还没查过」与「查过确认无数据」
  //（照 GenericQuotaPanel；本地无数据库、也没配 API Key 时首轮返回空数组，
  // 不能一片空白——空态另有底部凭证区的引导）
  const firstRoundDone = (cacheEntry?.ts ?? 0) > 0;

  // 查询中 / 首轮未回 / 已有条目 / 整体查询失败才渲染额度板块：首轮已回且
  // 确认无数据时整块不渲染（不留一块空标题），此时用量区的空态已
  // 说明「没有本地数据」；失败态必须保留板块，否则错误对用户不可见。
  const showQuota =
    quotaEntries.length > 0 || refreshing || !firstRoundDone || !!quotaError;

  return (
    <AgentUsagePanel
      {...props}
      snapshot={toUsageSnapshot(props.snapshot)}
      empty={{
        name: "DeepSeek Harness",
        icon: "🐋",
        title: t("stats.dshNotFound"),
        hint: t("stats.dshNotFoundHint"),
      }}
      cacheRateMode="included"
      before={
        showQuota ? (
          /* 板块：PageHead（16px 品牌块 + 名称 + 额度手动刷新）→ 失败提示 →
              查询中占位 → 每条凭证一张配额卡。全局 ↻ 走 DataCache.refresh()
              只刷范围用量、不刷 providerQuota，故保留额度刷新入口（否则余额
              只能等 120s 轮询）。内部块间统一吃容器的 10px 间距（改版任务 6） */
          <div className="flex flex-col gap-2.5">
            <PageHead
              title={t("stats.dshPlatformBalance")}
              tile={{ brand: "deepseek", color: AGENT_COLOR.deepseek }}
              end={
                <button
                  onClick={() => void refreshProviderQuota("deepseek")}
                  disabled={refreshing}
                  className={`toolbar-btn ${refreshing ? "opacity-40" : ""}`}
                  title={t("common.refresh")}
                  aria-label={t("common.refresh")}
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-[15px] w-[15px]"
                    aria-hidden
                  >
                    <path d="M20.5 11.5a8.5 8.5 0 1 0-2.6 6.1" />
                    <path d="M20.5 4.5v6.2h-6.2" />
                  </svg>
                </button>
              }
            />

            {/* 整体查询失败提示（command 级 Err，如凭证文件损坏）：无错误时渲染
                null。无旧值时替代下方「查询中」占位，有旧值时叠加在配额卡上方
                （保旧不丢数据，但用户必须知道数据已不再新鲜）。凭证文件损坏时
                卡内嵌「重置凭证文件」自愈入口 */}
            <ProviderQuotaErrorBanner provider="deepseek" />

            {quotaEntries.length === 0 ? (
              // 空态一档：查询中或首轮未回（照 GenericQuotaPanel 的档位与文案）。
              // 整体查询失败且未在刷新（错误静置态）时改由上方错误卡表达，
              // 不能再显示「查询中」误导用户以为查询仍在进行。
              quotaError && !refreshing ? null : (
                <div className="p-card--frame p-crednote">
                  <p>{t("credentials.quotaRefreshing")}</p>
                </div>
              )
            ) : (
              // 每条凭证一张配额卡（与 GenericQuotaPanel / 顶部额度块共用渲染，
              // 品牌色取 AGENT_COLOR.deepseek）
              quotaEntries.map((entry) => (
                <QuotaEntryCard
                  key={entry.credentialId}
                  entry={entry}
                  provider="deepseek"
                  accent={AGENT_COLOR.deepseek}
                />
              ))
            )}
          </div>
        ) : undefined
      }
      after={
        /* 手动 API Key 录入区：DeepSeek 平台余额的额度卡由上方额度板块统一
            渲染（含 DSH 本地登录回退条目与手动凭证），本区只承担凭证管理，
            故不重复渲染额度卡——与 opencodego / minimax 面板底部用法一致。
            标题与页顶板块区分开：板块是「平台余额」，这里是「其他账号」
            （改版任务 6 新键 stats.dshOtherAccounts）。 */
        <ProviderAccountsSection
          provider="deepseek"
          titleKey="stats.dshOtherAccounts"
          kind="apiKey"
          guideKey="credentials.guide.deepseek"
          brand="deepseek"
          accent={AGENT_COLOR.deepseek}
          renderQuotaCards={false}
        />
      }
    />
  );
}
