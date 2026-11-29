/**
 * Z.ai 页顶部统一额度板块：ZCode 本地登录账号（Coding Plan）与手动 API Key
 * 凭证用同一种额度卡（QuotaEntryCard）在页顶同一板块混排——本地登录条目在前、
 * 手动凭证条目在后。以前 ZCode 登录态是本页专属大卡（当前账号画环 +「全部
 * 账号」分组）、手动凭证额度卡单独渲染在页底凭证区，每家 agent 各自维护一张
 * 专属卡太浪费面板高度；统一为通用条目卡后，以后其他 agent 抓取本地登录
 * 账号、支持切换账号时直接复用 QuotaEntryCard 的 isCurrent / actions /
 * deltas / title 通用槽即可，不再各家自绘。
 *
 * 额度数据由全局 DataProvider 统一预加载 + 定时刷新，本组件是纯展示层；
 * 账号切换交互沿用 useAccountSwitch（确认浮层 + 2.5s notice）。
 */
import { useEffect, type ReactNode } from "react";
import { useDataCache } from "./DataCache";
import { levelLabel } from "./format";
import { useI18n, type TFn } from "./i18n";
import {
  SwitchAccountButton,
  SwitchConfirmOverlay,
  useAccountSwitch,
} from "./accountSwitch";
import type {
  AccountQuotaEntry,
  AgentQuotaDelta,
  ProviderQuotaEntry,
  ProviderQuotaWindow,
  QuotaResult,
} from "./types";
import { InlineRefreshButton, QuotaCard } from "./panelCards";
import { ProviderQuotaErrorBanner, QuotaEntryCard } from "./QuotaEntryCard";
import { AGENT_COLOR } from "./agentVisibility";

/** Rust quota.rs 的固定前缀文案（硬编码中文、不受界面语言影响），仅做布尔
 *  分支表示「本地没有 ZCode 登录凭证」，不能翻译。SummaryTab 同款匹配。 */
const NO_ZCODE_CRED_PREFIX = "未找到 ZCode Coding Plan 凭证";

/** QuotaResult（ZCode 本地登录链路）→ 通用窗口行列表，供账号条目映射。
 *  窗口序固定 5小时 → 本周 → MCP（月度额度，沿用产品自己的叫法）；接口没返回的窗口不造行（每周数据
 *  缺失时不得当作「剩余 100%」，沿用改版前的规矩）。percentage 本就是已用
 *  口径，与 ProviderQuotaWindow.usedPercent 一致（QuotaEntryCard 渲染层取
 *  补数得剩余）；MCP 的 currentValue/usage 映射为 used/total（unit「次」），
 *  与手动凭证 zai 的 MCP 窗口同形态——混排后两种条目的 MCP 行观感一致。 */
function quotaToWindows(quota: QuotaResult, t: TFn): ProviderQuotaWindow[] {
  const windows: ProviderQuotaWindow[] = [];
  if (quota.hour5) {
    windows.push({
      key: "hour5",
      title: t("credentials.windowTitle.hour5"),
      usedPercent: quota.hour5.percentage,
      resetsAt: quota.hour5.nextResetTime ?? undefined,
    });
  }
  if (quota.weekly) {
    windows.push({
      key: "weekly",
      title: t("credentials.windowTitle.weekly"),
      usedPercent: quota.weekly.percentage,
      resetsAt: quota.weekly.nextResetTime ?? undefined,
    });
  }
  if (quota.mcp) {
    windows.push({
      key: "mcp",
      title: t("credentials.windowTitle.mcp"),
      usedPercent: quota.mcp.percentage,
      used:
        typeof quota.mcp.currentValue === "number"
          ? quota.mcp.currentValue
          : undefined,
      total: typeof quota.mcp.usage === "number" ? quota.mcp.usage : undefined,
      unit: "次",
      resetsAt: quota.mcp.nextResetTime ?? undefined,
    });
  }
  return windows;
}

/** 单个 ZCode 账号快照 → 与手动凭证同构的 ProviderQuotaEntry（QuotaEntryCard
 *  渲染）。额度查询失败的账号 status="error" + message（红字 ⚠，悬浮提示
 *  兜底完整原因）；quota 未返回的账号 status="pending"。等级经 levelLabel
 *  映射为套餐胶囊（与改版前卡头 tag 同观感）。credentialId 只作 React key。 */
function accountToEntry(
  a: AccountQuotaEntry,
  quota: QuotaResult | null,
  t: TFn
): ProviderQuotaEntry {
  return {
    credentialId: a.id,
    label: a.display_name,
    status: a.error ? "error" : quota ? "ok" : "pending",
    windows: quota ? quotaToWindows(quota, t) : [],
    planName: quota?.level ? levelLabel(quota.level) : undefined,
    message: a.error ?? undefined,
    updatedAt: Date.now(),
  };
}

/** 额度板块的一个条目：entry 走通用 QuotaEntryCard，其余字段对应其通用槽
 *  （isCurrent「当前」胶囊 / actions 卡头操作区 / deltas 今日增量 / title
 *  卡头悬浮提示 / compact 单行窗口行）。 */
interface PanelItem {
  key: string;
  entry: ProviderQuotaEntry;
  isCurrent?: boolean;
  compact?: boolean;
  title?: string;
  deltas?: Record<string, AgentQuotaDelta>;
  actions?: ReactNode;
}

export function QuotaPanel() {
  const {
    quota,
    quotaError,
    todayDelta,
    refreshQuota,
    accountQuotas,
    credentials,
    providerQuota,
    refreshCredentials,
    refreshProviderQuota,
  } = useDataCache();
  // 卡内嵌账号切换（非当前账号条目的「切换」按钮 → 确认浮层 → 重启 ZCode）
  const sw = useAccountSwitch();
  const { t } = useI18n();

  // Z.ai 手动凭证列表按需拉取（幂等 + DataCache inflight 去重；页底
  // ProviderAccountsSection 同样会拉，互不冲突）——下面的本地登录缺失
  // 引导分支与手动条目占位都需要知道「用户是否已填手动 Key」
  useEffect(() => {
    refreshCredentials("zai").catch(() => {});
  }, [refreshCredentials]);

  // 当前账号的今日增量（30s 本机路径全局值；各非当前账号用各自快照的
  // today_delta，来自该账号的带指纹采样）
  const liveDelta: AgentQuotaDelta | undefined = todayDelta
    ? { pct: todayDelta[0], samples: todayDelta[1] }
    : undefined;

  // 本地登录凭证缺失：有手动凭证（凭证已加载有条目，或额度缓存里已有手动
  // 条目——覆盖「凭证列表未回但额度缓存已恢复」的冷启动瞬间）时不渲染任何
  // ZCode 卡，额度板块只出手动条目，不浪费高度；无任何手动数据时维持中性
  // 引导卡。凭证列表未加载（undefined）暂按引导口径，列表回来即自愈。
  const credMissing =
    quotaError != null && quotaError.includes(NO_ZCODE_CRED_PREFIX);
  const manualCached = providerQuota["zai"]?.entries ?? [];
  const hasManual =
    (credentials["zai"]?.length ?? 0) > 0 || manualCached.length > 0;

  // 手动凭证链路状态（等价迁移自 ProviderAccountsSection 的口径）
  const manualRefreshing = providerQuota["zai"]?.refreshing ?? false;

  // ===== 条目列表：ZCode 本地登录账号在前、手动 API Key 凭证在后 =====
  const items: PanelItem[] = [];

  // 当前账号条目的卡头刷新钮：同时刷 live 额度（30s 路径）与手动凭证额度
  // （120s 路径）——板块混排后它是本页唯一的额度刷新入口，不能只刷一路
  const refreshBoth = (
    <InlineRefreshButton
      onClick={() => {
        refreshQuota();
        void refreshProviderQuota("zai");
      }}
      title={t("quota.refresh")}
    />
  );

  if (!credMissing) {
    if (accountQuotas.length > 0) {
      // 逐账号映射（当前账号在前：accountQuotas 由后端按快照序返回，当前
      // 账号本就在前，这里保持原序不重排）。当前账号条目用 30s live quota /
      // todayDelta 覆盖快照——改版前口径即如此，避免当前账号降级为 60s 快照。
      for (const a of accountQuotas) {
        const effQuota = a.is_current && quota ? quota : a.quota;
        const itemDelta = a.is_current
          ? liveDelta
          : a.today_delta
            ? { pct: a.today_delta[0], samples: a.today_delta[1] }
            : undefined;
        const entry = accountToEntry(a, effQuota, t);
        // 整体查询失败（非凭证缺失）时本轮数据可能已陈旧：错误原文叠加在
        // 当前账号条目的说明行，用户不至于对着旧额度毫无感知。本轮连旧额度
        // 都没有（effQuota 为空）时按「失败」条目展示（失败徽章 + 红字），
        // 不能停在「待查询」——那看起来像永远在加载；条目自身报错的账号
        // 由 status/message 表达，不叠加
        if (quotaError && a.is_current && !entry.message) {
          entry.message = quotaError;
          if (!effQuota) entry.status = "error";
        }
        items.push({
          key: a.id,
          entry,
          isCurrent: a.is_current,
          // 非当前账号用 compact（不画环、单行窗口行），多账号总高度与
          // 改版前「全部账号」分组的行列表相当
          compact: !a.is_current,
          title: a.email ?? undefined,
          deltas: itemDelta ? { weekly: itemDelta } : undefined,
          actions: a.is_current ? (
            refreshBoth
          ) : (
            <SwitchAccountButton
              onClick={() => sw.request(a)}
              disabled={sw.switching}
            />
          ),
        });
      }
    } else if (quota) {
      // 无多账号快照、live quota 有值（快照链路从未成功过等）：出一条
      // 「当前账号」条目，窗口行与今日增量同 live 值
      items.push({
        key: "zcode-current",
        entry: {
          credentialId: "zcode-current",
          label: t("quota.currentAccount"),
          status: "ok",
          windows: quotaToWindows(quota, t),
          planName: quota.level ? levelLabel(quota.level) : undefined,
          message: quotaError ?? undefined,
          updatedAt: Date.now(),
        },
        isCurrent: true,
        deltas: liveDelta ? { weekly: liveDelta } : undefined,
        actions: refreshBoth,
      });
    } else if (quotaError) {
      // 无任何额度数据 + 整体失败：一条 error 状态条目（⚠ 红字失败原因），
      // 对齐改版前「标题 + 刷新 + 状态文字」卡的失败形态；刷新入口保留
      items.push({
        key: "zcode-error",
        entry: {
          credentialId: "zcode-error",
          label: t("quota.currentAccount"),
          status: "error",
          windows: [],
          message: quotaError,
          updatedAt: Date.now(),
        },
        isCurrent: true,
        actions: refreshBoth,
      });
    } else {
      // 全部缺失且无错误：首轮加载中 → pending 占位条目（避免空白）
      items.push({
        key: "zcode-pending",
        entry: {
          credentialId: "zcode-pending",
          label: t("quota.currentAccount"),
          status: "pending",
          windows: [],
          message: t("common.loading"),
          updatedAt: Date.now(),
        },
      });
    }
  }

  return (
    <div className="relative flex flex-col gap-2.5">
      {/* 引导卡：未登录 ZCode 且没有任何手动数据时的中性提示（维持改版前
          口径）；已有手动条目时不渲染——额度并非缺失，只是来源换成了下方
          手动 Key 卡，再挂引导卡纯属浪费高度 */}
      {credMissing && !hasManual && (
        <QuotaCard
          title="Coding Plan"
          rows={[]}
          notice={{ tone: "neutral", text: t("quota.configHint") }}
        />
      )}

      {/* 手动凭证链路整体失败（command 级 Err，如凭证文件损坏）：无错误渲染
          null；凭证文件损坏时卡内嵌「重置凭证文件」自愈入口 */}
      <ProviderQuotaErrorBanner provider="zai" />

      {/* 统一渲染：本地登录账号条目（含切换 / 刷新操作）在前，手动 Key
          条目在后；两种条目同一种额度卡（QuotaEntryCard），品牌色一致 */}
      {items.map((item) => (
        <QuotaEntryCard
          key={item.key}
          entry={item.entry}
          accent={AGENT_COLOR.zai}
          isCurrent={item.isCurrent}
          compact={item.compact}
          title={item.title}
          deltas={item.deltas}
          actions={item.actions}
        />
      ))}
      {manualCached.map((entry) => (
        <QuotaEntryCard
          key={entry.credentialId}
          entry={entry}
          accent={AGENT_COLOR.zai}
        />
      ))}

      {/* 手动条目占位：已填凭证但额度未返回且正在查询（有凭证无缓存时
          ProviderAccountsSection 的补刷 effect 与 120s 轮询会发起查询）；
          整体失败静置态由上方错误 banner 表达，不再重复「查询中」误导 */}
      {manualCached.length === 0 && hasManual && manualRefreshing && (
        <div className="p-card--frame p-crednote">
          <p>{t("credentials.quotaRefreshing")}</p>
        </div>
      )}

      {/* 切换结果反馈：成功绿色短暂展示，失败红字保留 */}
      {sw.notice && (
        <p
          className={`p-qcard__switchnotice ${
            sw.notice.kind === "ok" ? "p-qcard__switchnotice--ok" : "p-qcard__switchnotice--err"
          }`}
        >
          {sw.notice.text}
        </p>
      )}

      {/* 切换确认浮层（覆盖整个额度板块；板块可能比视口高，浮层自行定位
          到可见区顶部，见 SwitchConfirmOverlay 注释） */}
      {sw.confirming && (
        <SwitchConfirmOverlay
          account={sw.confirming}
          switching={sw.switching}
          onConfirm={sw.confirm}
          onCancel={sw.cancel}
        />
      )}
    </div>
  );
}
