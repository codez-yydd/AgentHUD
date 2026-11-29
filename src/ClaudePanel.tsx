import { useEffect, useState } from "react";
import type {
  AgentQuotaDelta,
  ClaudeSnapshot,
  Currency,
  PricingConfig,
  TrendBucket,
} from "./types";
import { AgentUsagePanel } from "./AgentUsagePanel";
import {
  InlineArrow,
  InlineCard,
  InlineRefreshButton,
} from "./panelCards";
import { useI18n } from "./i18n";
import { useDataCache, PROVIDER_QUOTA_STALE_MS } from "./DataCache";
import { CredentialsCard } from "./CredentialsCard";
import { ProviderQuotaErrorBanner, QuotaEntryCard } from "./QuotaEntryCard";
import { useResetDisplay } from "./resetDisplay";
import { useNow } from "./nowClock";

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
 *  收起为单行入口，额度/用量主链路与原先完全一致。 */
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
      after={<ClaudeOtherAccounts />}
    />
  );
}

/**
 * Claude「其他账号」区：凭证体系 ~/.agenthud/credentials/claude.json 的
 * kind=token 条目（sk-ant-oat OAuth access token），每条凭证调同一
 * OAuth usage 端点展示订阅额度（后端 get_provider_quota("claude")）。
 * - 本地登录态不在此展示（上方额度卡），避免双查询；
 * - 有凭证时默认展开（凭证卡 + 每账号一张配额卡）；无凭证时收起为单行
 *   入口（保持单账号用户界面基本不变，同时保留添加第一条凭证的入口）；
 * - 刷新时机：挂载补刷一轮 + 凭证增删改事件（DataCache 联动）+ 手动刷新。
 *
 * 新版式：收起时是一张单行卡（InlineCard：标签 + N 条 + 刷新 + 箭头），
 * 展开后单行卡仍在（箭头朝上），下面依次凭证卡 / 失败提示 / 查询中提示 /
 * 每条凭证一张额度卡。整块随 after 进入页面的滚动流，不再自带滚动条。
 */
function ClaudeOtherAccounts() {
  const { t } = useI18n();
  const resetDisplay = useResetDisplay();
  const {
    credentials,
    refreshCredentials,
    providerQuota,
    providerQuotaErrors,
    refreshProviderQuota,
  } = useDataCache();
  const entries = credentials["claude"];
  const hasCreds = (entries?.length ?? 0) > 0;
  // 整体查询失败（command 级 Err，典型：凭证文件损坏）：
  // 是坏文件场景下本区唯一可达的自愈入口（见下方门槛注释）
  const quotaError = providerQuotaErrors["claude"];
  // 展开态：用户显式操作优先，否则有凭证（或整体查询失败需展示自愈入口）
  // 自动展开、无凭证收起
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const open = expandedOverride ?? (hasCreds || !!quotaError);
  const cacheEntry = providerQuota["claude"];
  const quotaEntries = cacheEntry?.entries ?? [];
  const refreshing = cacheEntry?.refreshing ?? false;

  // 凭证列表为按需缓存（无轮询）：首挂载加载一次
  const entriesLoaded = entries !== undefined;
  useEffect(() => {
    if (!entriesLoaded) refreshCredentials("claude").catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entriesLoaded]);

  // 有凭证但额度缓存缺失或已老化（>120s）→ 立即补刷一轮。只判「无缓存」
  // 不够：冷启动会从 localStorage 恢复上次的 providerQuota 缓存，无缓存
  // 条件恒 false，额度直到下个 120s 轮询都不刷新；老化阈值与轮询同频
  useEffect(() => {
    if (!hasCreds) return;
    const cached = providerQuota["claude"];
    if (!cached || Date.now() - cached.ts > PROVIDER_QUOTA_STALE_MS) {
      void refreshProviderQuota("claude");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasCreds]);

  // 倒计时显示用时钟：收敛为共享 context（内存压降专项 6，见 nowClock.tsx）。
  const now = useNow();

  // 凭证列表未加载完成不渲染（防闪：加载为本地文件读，瞬时完成）。
  // 整体查询失败时仍渲染：坏文件会让凭证列表永远读取失败（entriesLoaded
  // 恒 false），若按原门槛整区隐藏，带「重置凭证文件」自愈入口的错误
  // banner 不可达，用户没有任何修复路径（2026-11-03 凭证损坏事故形态）
  if (!entriesLoaded && !quotaError) return null;

  return (
    <div className="flex flex-col gap-2.5">
      {/* 单行入口：标签 + 条数 + 手动刷新（有凭证时）+ 展开收起箭头 */}
      <InlineCard
        label={t("stats.claudeOtherAccounts")}
        value={hasCreds ? t("credentials.countBadge", { n: entries!.length }) : undefined}
        quiet
        onClick={() => setExpandedOverride(!open)}
        expanded={open}
        ariaLabel={open ? t("quota.collapse") : t("quota.expand")}
        end={
          <>
            {hasCreds && (
              <InlineRefreshButton
                onClick={() => void refreshProviderQuota("claude")}
                disabled={refreshing}
                title={t("common.refresh")}
              />
            )}
            <InlineArrow expanded={open} />
          </>
        }
      />

      {open && (
        <>
          <CredentialsCard
            provider="claude"
            kind="token"
            guideKey="credentials.guide.claude"
            brand="claude"
          />

          {/* 整体查询失败提示（command 级 Err，如凭证文件损坏）：无旧值时它
              就是本区的主要状态（不再永远「查询中」），有旧值时叠加在配额卡
              上方——旧数据照常展示，但用户必须知道它已不再新鲜。
              凭证文件损坏时本卡内嵌「重置凭证文件」自愈入口（见组件注释）。
              内部间距类保持原样，任务 5 统一处理 */}
          <ProviderQuotaErrorBanner provider="claude" className="mt-1.5" />

          {/* 额度查询中提示（有凭证但条目未返回；空 entries 时收敛展示） */}
          {quotaEntries.length === 0 && refreshing && (
            <div className="card-base rounded-2xl px-3 py-2 mt-1.5">
              <p className="text-[10px] text-slate-500 leading-relaxed">
                {t("credentials.quotaRefreshing")}
              </p>
            </div>
          )}

          {/* 每条手动凭证一张配额卡（与 GenericQuotaPanel 共用渲染） */}
          {quotaEntries.map((entry) => (
            <div key={entry.credentialId} className="mt-1.5 first:mt-0">
              <QuotaEntryCard
                entry={entry}
                accent="#d97757"
                resetDisplay={resetDisplay}
                now={now}
              />
            </div>
          ))}
        </>
      )}
    </div>
  );
}
