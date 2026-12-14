import { useEffect } from "react";
import type { MessageKey } from "./i18n";
import { useI18n } from "./i18n";
import { useDataCache } from "./DataCache";
import type { CredentialKind, ProviderQuotaEntry } from "./types";
import {
  AGENT_COLOR,
  CREDENTIAL_AGENT_KIND,
  canAddCredential,
  hasCredentialEntry,
  isLocalAgent,
  type CredentialAgentId,
} from "./agentVisibility";
import { CredentialsCard, type CredentialRegionOption } from "./CredentialsCard";
import { ProviderQuotaErrorBanner, QuotaEntryCard } from "./QuotaEntryCard";
import { PageHead } from "./panelCards";

interface GenericQuotaPanelProps {
  /** provider 标识（决定凭证文件与引导文案键） */
  provider: CredentialAgentId;
  /** 面板标题（品牌名，来自 AGENT_VISIBILITY_OPTIONS） */
  title: string;
  /** 该 provider 的凭证类型（默认取 CREDENTIAL_AGENT_KIND，可显式覆盖） */
  kind?: CredentialKind;
  /** 品牌色（进度条着色；默认 AGENT_COLOR） */
  color?: string;
  /** 区域选项（仅区分国内/国际站的 provider 传入） */
  regionOptions?: ReadonlyArray<CredentialRegionOption>;
}

/** 「接入即将上线」只对这些前端预留的 provider 显示（后端无查询分支，
 *  返回空数组即"确认未接入"）；其余已接入 provider 空结果一律按
 *  查询中/失败表达，不误导为未接入。
 *  导出供添加服务浮层（AddServiceMenu）给对应行加「查询即将上线」标记。 */
export const NOT_YET_PROVIDERS: readonly string[] = ["doubao"];

/**
 * 通用额度面板（凭证型来源页，改版任务 6）：整页一个滚动流（.panel-body，
 * 与别的标签页一致）——页内标题行（品牌块 + 来源名 + 刷新）→ 凭证卡 →
 * 整体查询失败提示 → 占位卡（查询中 / 即将上线 / 无凭证说明）→ 每条凭证
 * 一张配额卡。数据从 DataCache 的 providerQuota 缓存读取（后端
 * get_provider_quota 按 provider 分发，把各服务接口响应映射为
 * ProviderQuotaEntry[]，本组件不感知具体接口差异）。凭证未就绪时的展示
 * 门槛由 StatsPanel 的 tab 逻辑控制，本面板只在「已进入 tab」后渲染：
 * 无凭证 → 凭证卡引导；有凭证 → 查询中/未接入提示或配额卡。
 */
export function GenericQuotaPanel(props: GenericQuotaPanelProps) {
  return <div className="panel-body"><ProviderQuotaSection {...props} /></div>;
}

export function ProviderQuotaSection({
  provider,
  title,
  kind,
  color,
  regionOptions,
}: GenericQuotaPanelProps) {
  const { t } = useI18n();
  const { credentials, providerQuota, providerQuotaErrors, refreshProviderQuota } =
    useDataCache();
  const cacheEntry = providerQuota[provider];
  const quotaEntries: ProviderQuotaEntry[] = cacheEntry?.entries ?? [];
  const refreshing = cacheEntry?.refreshing ?? false;
  // 整体查询失败（command 级 Err，如凭证文件损坏）：旧值照常展示，但必须
  // 叠加错误提示（见 ProviderQuotaErrorBanner）
  const quotaError = providerQuotaErrors[provider];
  // 是否已完成首轮查询（ts>0）：区分「还没查过」与「查过确认无数据」
  const firstRoundDone = (cacheEntry?.ts ?? 0) > 0;
  const hasCreds = (credentials[provider]?.length ?? 0) > 0;
  const accent = color ?? AGENT_COLOR[provider];
  const guideKey = `credentials.guide.${provider}` as MessageKey;

  // 有凭证或本地来源（CLI 登录 / 本地库）但额度缓存未就绪（首次添加 /
  // 冷启动）→ 立即补刷一轮，不等 120s 通用轮询（照 ClaudeOtherAccounts
  // 先例）。Grok 只跑了 `grok login`、没有手动 Token 时也要主动查询。
  useEffect(() => {
    if ((hasCreds || isLocalAgent(provider)) && !providerQuota[provider]) {
      void refreshProviderQuota(provider);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, hasCreds]);

  // 额度空态三档：无凭证（凭证卡空态已含引导，不重复提示）/
  // 有凭证查询中（refreshing 或未完成首轮）/ 确认未接入
  // （doubao 等后端暂无查询分支的 provider，首轮返回空数组）。
  // 本地型 provider 即使没有凭证也会真的发起查询（数据来自本地库或 CLI
  // 登录态），因此「查询中」占位同样适用，否则纯本地用户会看到面板空白。
  // 无凭证录入入口的 provider（现仅 moonshot）另给一条说明：
  // 它没有凭证卡，既无已存凭证也无本地数据时不能让面板一片空白。
  // 整体查询失败且未在刷新（错误静置态）时改由上方错误卡表达，
  // 不能再显示「查询中」误导用户以为查询仍在进行。
  const showPlaceholder =
    quotaEntries.length === 0 &&
    (hasCreds || isLocalAgent(provider) || !hasCredentialEntry(provider)) &&
    (refreshing ||
      !firstRoundDone ||
      NOT_YET_PROVIDERS.includes(provider) ||
      !hasCredentialEntry(provider)) &&
    !(quotaError && !refreshing);
  const placeholderText = refreshing || !firstRoundDone
    ? t("credentials.quotaRefreshing")
    : NOT_YET_PROVIDERS.includes(provider)
      ? t("credentials.quotaPending")
      : !hasCreds && !isLocalAgent(provider)
        ? t("credentials.noCredentialEntry")
        : null;

  return (
    <>
      {/* 页内标题行：16px 品牌块 + 来源名 + 手动刷新（查询中禁用转 40%，
          照 StatsPanel 先例；全局 ↻ 不刷 providerQuota，故保留此入口） */}
      <PageHead
        title={title}
        tile={{ brand: provider, color: accent }}
        end={
          <button
            onClick={() => void refreshProviderQuota(provider)}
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

      {/* 凭证卡按产品口径收口：不提供录入入口的 provider（现仅 moonshot）
          整块不渲染——它的额度卡照旧来自后端查询（已存在的凭证仍然生效），
          只是没有增删入口。 */}
      {canAddCredential(provider) && (
        <CredentialsCard
          provider={provider}
          kind={kind ?? CREDENTIAL_AGENT_KIND[provider]}
          guideKey={guideKey}
          brand={provider}
          regionOptions={regionOptions}
          // 本地型 provider 数据来自本地库或 CLI 登录态，凭证为可选：空态
          // 按「尚未检测到本地数据」引导（此分支只对仍提供入口的 provider
          // 生效；moonshot 已整块不渲染）
          optional={isLocalAgent(provider)}
          // Grok 的本地登录可能已经生效，凭证卡只管理并列的手动 Token；
          // 不能复用「尚未检测到本地数据」或「还没有添加凭证」的空态
          dualTitleKey={
            provider === "grok" ? "credentials.localEmptyTitleDualGrok" : undefined
          }
          dualHintKey={
            provider === "grok" ? "credentials.localEmptyHintDualGrok" : undefined
          }
        />
      )}

      {/* 额度整体查询失败提示（command 级 Err）：无错误时渲染 null，无条件
          插入即可。无旧值时它替代下方「查询中」占位（占位条件已排除错误
          静置态），有旧值时叠加在配额卡上方——旧数据照常展示，但用户必须
          知道它已不再新鲜。 */}
      <ProviderQuotaErrorBanner provider={provider} />

      {/* 占位卡（查询中 / 即将上线 / 无凭证说明）：灰色文字卡，三档文案与
          条件照旧 */}
      {showPlaceholder && (
        <div className="p-card--frame p-crednote">
          <p>{placeholderText}</p>
        </div>
      )}

      {/* 每条凭证一张配额卡（共享组件，各来源页「其他账号」区复用） */}
      {provider === "gemini" && firstRoundDone && !refreshing && !quotaError && quotaEntries.length === 0 && (
        <div className="p-card--frame p-crednote"><p>{t("credentials.guide.gemini")}</p></div>
      )}
      {/* Grok 没有任何本地登录或手动 Token：空态凭证卡负责说明两条入口，
          这里明确「已确认没有可用账号」，避免把「未配置」误读成还在查询 */}
      {provider === "grok" &&
        credentials[provider] !== undefined &&
        firstRoundDone &&
        !refreshing &&
        !quotaError &&
        quotaEntries.length === 0 &&
        !hasCreds && (
          <div className="p-card--frame p-crednote">
            <p>{t("credentials.grokNoAccount")}</p>
          </div>
        )}
      {quotaEntries.map((entry) => (
        <QuotaEntryCard key={entry.credentialId} entry={entry} provider={provider} accent={accent} />
      ))}
    </>
  );
}
