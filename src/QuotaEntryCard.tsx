/**
 * 单条凭证的配额卡 + provider 额度查询整体失败提示卡（共享组件）。
 * 配额卡改用 panelCards 的 QuotaCard 画（改版任务 6）：剩余最少的一档
 * 做主行画 58px 环，其余窗口逐行 QuotaLine；凭证备注名 / 套餐 / 状态 /
 * 更新时间进卡头，错误与说明进 notice，按量余额进 foot。数据口径一条
 * 不变：窗口统一按「剩余」展示（条长 / 百分比 / 三档色都按剩余，
 * usedPercent 是已用口径，渲染层取补数），绝对值另起「已用 N / 总量」。
 */
import {
  claudeSpending,
  isExpiredProviderQuotaWindow,
  MINIMAX_UNAVAILABLE_KEY,
  MINIMAX_WEEKLY_UNLIMITED_KEY,
  opencodeGoCredentialSource,
  opencodeGoQuotaBadge,
  providerWindowLabel,
} from "./agentQuota";
import { useState, type ReactNode } from "react";
import type { MessageKey } from "./i18n";
import { useI18n } from "./i18n";
import { useDataCache } from "./DataCache";
import type { AgentQuotaDelta, ProviderQuotaEntry } from "./types";
import { isCredResettableError, resetProviderCredentials } from "./api";
import { OPENCODE_GO_BRAND, notifyCredentialsChanged } from "./agentVisibility";
import { QuotaCard, type QuotaCardRow } from "./panelCards";
import { formatResetStamp } from "./format";
import { useNow } from "./nowClock";

/** 凭证状态 → 状态胶囊的色调与文案（ok 为正常态，不渲染胶囊）。
 *  warn=琥珀浅底（已过期）/ danger=红浅底（查询失败）/ quiet=中性（待查询）。
 *  Grok 本地登录条目单独使用「登录已过期 / 登录失效」文案，避免与额度
 *  周期重置、网络查询失败混为一谈。 */
function statusBadge(
  status: ProviderQuotaEntry["status"],
  localGrokLogin = false
): { tone: "warn" | "danger" | "quiet"; key: MessageKey } | null {
  switch (status) {
    case "expired":
      return {
        tone: "warn",
        key: localGrokLogin
          ? "credentials.grokLoginExpired"
          : "credentials.entryExpired",
      };
    case "error":
      return { tone: "danger", key: "credentials.entryError" };
    case "pending":
      return {
        tone: "quiet",
        key: localGrokLogin
          ? "credentials.grokLoginInvalid"
          : "credentials.entryPending",
      };
    default:
      return null;
  }
}

/**
 * 额度窗口 key → i18n 标题键映射：Rust 各 provider 模块下发的 window.title
 * 为硬编码中文，英文界面会混入中文，渲染时按 key 优先取 i18n 文案。
 * 用 Record 收窄动态键类型（MessageKey 为静态联合类型，不能模板字符串直传
 * t()）；未收录的 key（新增 provider / 新窗口形态）回落 Rust 下发的 title，
 * 保证不渲染空标题。key 清单 = 全仓 Rust 侧 ProviderQuotaWindow 的 key 参数。
 */
const WINDOW_TITLE_KEYS: Record<string, MessageKey> = {
  hour5: "credentials.windowTitle.hour5",
  weekly: "credentials.windowTitle.weekly",
  monthly: "credentials.windowTitle.monthly",
  mcp: "credentials.windowTitle.mcp",
  interval: "credentials.windowTitle.interval",
  credits: "credentials.windowTitle.credits",
  qoder_org: "credentials.windowTitle.qoder_org",
  quota: "credentials.windowTitle.quota",
  fuel: "credentials.windowTitle.fuel",
  sub_credits: "credentials.windowTitle.sub_credits",
  topup_credits: "credentials.windowTitle.topup_credits",
  opus_weekly: "credentials.windowTitle.opus_weekly",
  sonnet_weekly: "credentials.windowTitle.sonnet_weekly",
  extra_usage: "credentials.windowTitle.extra_usage",
  pro: "credentials.windowTitle.pro",
  flash: "credentials.windowTitle.flash",
  flash_lite: "credentials.windowTitle.flash_lite",
  search_hourly: "credentials.windowTitle.search_hourly",
  subscription: "credentials.windowTitle.subscription",
  auto: "credentials.windowTitle.auto",
  api: "credentials.windowTitle.api",
  cursor_total: "cursor.planTotal",
};

/** 单条凭证的配额卡（QuotaCard）：备注名 + 套餐/状态胶囊 + 主行环 +
 *  窗口行 + 按量余额 + 错误/说明行。重置时间的展示偏好与时钟由 QuotaCard
 *  内部的 useResetContext 自取（与调用方同源的共享 context）。
 *
 *  另有四个与具体 provider 无关的通用可选槽（默认不传，既有调用方观感
 *  零变化），供「本地登录账号条目」与手动凭证条目用同一种额度卡在页面
 *  顶部同一板块混排（Z.ai 页 QuotaPanel 等）——以后其他 agent 抓取本地
 *  登录账号、支持切换账号时直接复用本卡，不再各家自绘专属额度卡：
 *  - isCurrent：卡头追加强调色「当前」胶囊，标记该条目是本 provider 的
 *    本地登录账号；
 *  - actions：卡头右侧操作区（刷新钮 / 切换按钮等），与正常态的更新时间
 *    并存于 meta 槽（headmeta 自带 inline-flex + gap 排布）；
 *  - deltas：按窗口 key 挂今日增量，展示口径由 QuotaCard 统一；
 *  - title：卡头标题行的悬浮提示（如账号邮箱）。 */
interface QuotaEntryCardProps {
  entry: ProviderQuotaEntry;
  provider?: string;
  accent: string;
  /** compact（任务 Q）：透传 QuotaCard——不画环，标题行 + 单行窗口行
   *  （汇总页 Kimi 凭证分组用）；不传（默认）保持带环卡不变。 */
  compact?: boolean;
  /** 本地登录账号条目的「当前」标记：卡头追加强调色胶囊（与原多账号
   *  分组同款 p-tag--accent），排在套餐 / 状态胶囊之后。 */
  isCurrent?: boolean;
  /** 卡头右侧操作区（刷新钮 / 切换按钮等），由调用方传入。正常态与更新
   *  时间并存（更新时间在前、操作区在后）；error/expired 态错误行已是
   *  主要信息，操作区仍照常渲染。 */
  actions?: ReactNode;
  /** 按窗口 key 挂今日增量（key 与 entry.windows[].key 同域，如 "weekly"），
   *  展示口径同 QuotaCard：samples >= 2 且 pct > 0 才显示，主行 / 行列表
   *  均生效。手动凭证条目暂无今日增量采样，仅本地登录账号条目使用。 */
  deltas?: Record<string, AgentQuotaDelta>;
  /** 卡头标题行的悬浮提示（如账号邮箱，账号名放不下时兜底）。经
   *  QuotaCard.headTitle 承载；不传维持原状（error/expired 时悬浮提示
   *  为更新时刻）。 */
  title?: string;
}

export function QuotaEntryCard(props: QuotaEntryCardProps) {
  return props.provider === "grok" ||
    props.provider === "opencodego" ||
    props.provider === "minimax" ? (
    <TimedQuotaEntryCard {...props} />
  ) : (
    <QuotaEntryCardContent {...props} />
  );
}

/** Only providers with reset-boundary expiry subscribe to the shared clock;
 * other rows keep the existing path. */
function TimedQuotaEntryCard(props: QuotaEntryCardProps) {
  const nowMs = useNow();
  return <QuotaEntryCardContent {...props} nowMs={nowMs} />;
}

function QuotaEntryCardContent({
  entry,
  provider,
  accent,
  compact = false,
  isCurrent = false,
  actions,
  deltas,
  title,
  nowMs,
}: QuotaEntryCardProps & { nowMs?: number }) {
  const { t } = useI18n();
  const localGrokLogin = provider === "grok" && entry.credentialId === "local";
  const opencodeSource = provider === "opencodego"
    ? opencodeGoCredentialSource(entry.credentialId)
    : null;
  const opencodeLocal = opencodeSource === "local";
  const opencodeOrigin = entry.status === "ok" ? opencodeSource : null;
  const opencodeBadge = opencodeGoQuotaBadge(opencodeOrigin, t);
  const opencodeLocalPending =
    opencodeLocal && entry.status === "pending";
  const displayTitle =
    opencodeLocal ? OPENCODE_GO_BRAND : entry.label;
  const badge = statusBadge(entry.status, localGrokLogin);
  const isError = entry.status === "error" || entry.status === "expired";
  // 状态点语义与状态胶囊一致：error 红 / expired 琥珀，正常态保持品牌色
  const dotColor =
    entry.status === "error"
      ? "var(--p-danger)"
      : entry.status === "expired"
        ? "var(--p-warn)"
        : accent;
  // 正常态更新时间显示在卡头右侧；error/expired 时错误行已是主要信息，
  // 更新时间降级为卡头行的悬浮提示（现状行为）
  const updatedAtText = t("credentials.updatedAt", {
    time: formatResetStamp(entry.updatedAt),
  });

  // 窗口行：标题优先取 key 映射的 i18n 文案（未收录回落 Rust title）。
  // 剩余口径：usedPercent 是已用百分比（缺 total 时用 used/total 兜底），
  // 渲染层取补数得剩余；有 used/total 时条下补「已用 N / 总量」；
  // 无百分比只有绝对值的窗口不画条，文字照旧显示绝对值本身。
  const windows =
    nowMs == null
      ? entry.windows
      : entry.windows.filter(
          (w) => !isExpiredProviderQuotaWindow(provider, w.resetsAt, nowMs)
        );
  const minimaxSynthetic = (key: string) =>
    provider === "minimax" &&
    (key === MINIMAX_WEEKLY_UNLIMITED_KEY || key === MINIMAX_UNAVAILABLE_KEY);
  const minimaxUnlimited =
    provider === "minimax" &&
    entry.status === "ok" &&
    windows.some((w) => w.key === MINIMAX_WEEKLY_UNLIMITED_KEY);
  const minimaxUnavailable =
    provider === "minimax" &&
    entry.status === "ok" &&
    windows.some((w) => w.key === MINIMAX_UNAVAILABLE_KEY);
  const detailWindows = windows.filter((w) => !minimaxSynthetic(w.key));
  const rows: QuotaCardRow[] = detailWindows.map((w) => {
    const titleKey = WINDOW_TITLE_KEYS[w.key];
    const label = providerWindowLabel(t, provider, w.key) ?? (titleKey ? t(titleKey) : w.title);
    if (w.key === "extra_usage") {
      const spending = claudeSpending({ extra_used: w.used, extra_limit: w.total, extra_pct: w.usedPercent }, t);
      const only = detailWindows.length === 1;
      return {
        key: w.key,
        label: only ? t("stats.claudeMonthlySpend") : label,
        remaining: spending?.pct != null && (only || !spending.text) ? 100 - spending.pct : null,
        resetText: spending?.text,
      };
    }
    const usedPct =
      w.usedPercent ?? (w.used != null && w.total != null && w.total > 0 ? (w.used / w.total) * 100 : undefined);
    const remain = usedPct != null && Number.isFinite(usedPct) ? 100 - Math.min(Math.max(usedPct, 0), 100) : null;
    if (provider === "longcat" && w.key === "fuel" && w.used != null) {
      // Amount-only legacy packages report the balance without a capacity.
      const left = w.total != null ? w.total - w.used : w.used;
      const amount = w.total != null ? left + " / " + w.total : String(left);
      return {
        key: w.key,
        label,
        remaining: remain,
        resetText: t("credentials.longcat.remaining", { amount }),
      };
    }
    const absText =
      w.used != null && w.total != null
        ? t("credentials.windowUsedAbs", {
            amount: w.unit ? `${w.used} ${w.unit}` : String(w.used),
            total: String(w.total),
          })
        : null;
    if (remain == null) {
      const numText =
        w.used != null
          ? w.unit
            ? `${w.used}${w.total != null ? `/${w.total}` : ""} ${w.unit}`
            : String(w.used)
          : "";
      return {
        key: w.key,
        label,
        remaining: null,
        resetAt: w.resetsAt,
        // 绝对值口径优先（含「已用」标注，避免被读成剩余量），无总量时回落原样数值
        resetText: absText ?? numText,
        delta: deltas?.[w.key],
      };
    }
    const inlineCounts = (provider === "longcat" || provider === "stepfun") && !w.resetsAt;
    return {
      key: w.key,
      label,
      remaining: remain,
      resetAt: w.resetsAt,
      resetText: inlineCounts ? absText : undefined,
      below: inlineCounts ? undefined : absText ?? undefined,
      delta: deltas?.[w.key],
    };
  });

  // 提示行：error/expired 时是失败原因（红色 ⚠ + 原文）；正常态（ok/pending）
  // 是说明文字（中性灰，例：本地估算条目的「本地用量估算，非官方额度数据」、
  // 本地登录条目的「当前账号没有生效的订阅」。这类 message 以前只在
  // error/expired 时渲染，等于静默丢弃了这些说明）。显示条件与改版前一致。
  let noticeText = provider === "mimo" && entry.status === "ok" && entry.message
    ? t(!entry.balance ? "credentials.mimo.walletUnavailable"
        : entry.planName ? "credentials.mimo.usageUnavailable" : "credentials.mimo.expiredPlan")
    : entry.message;
  if (provider === "deepseek" && entry.status === "ok" && entry.balance?.apiUnavailable) {
    noticeText = t("credentials.deepseek.balanceUnavailable");
  }
  if (opencodeOrigin === "local") {
    noticeText = t("summary.opencodeLocalRisk");
  }
  if (opencodeLocalPending) {
    noticeText = t("credentials.opencodego.localPending");
  }
  if (provider === "longcat" && entry.status === "ok") {
    const expiry = entry.windows.find(w => w.key === "fuel")?.resetsAt;
    noticeText = [
      entry.message ? t("credentials.longcat.mainUnavailable") : null,
      expiry ? t("credentials.longcat.expiry", { time: formatResetStamp(expiry) }) : null,
    ].filter(Boolean).join(" · ");
  }
  if (minimaxUnavailable) {
    noticeText = t("credentials.minimax.unavailable");
  }
  if (
    (provider === "grok" || provider === "opencodego" || provider === "minimax") &&
    entry.status === "ok" &&
    entry.windows.length > 0 &&
    windows.length === 0
  ) {
    // 额度窗口全部越过重置边界：这是周期重置，不是登录过期或查询失败
    const hint = t("credentials.grokQuotaResetHint");
    noticeText = noticeText ? `${noticeText} · ${hint}` : hint;
  }
  const notice = noticeText
    ? isError
      ? {
          tone: "danger" as const,
          text: <>⚠ {entry.message}</>,
          title: entry.message,
        }
      : { tone: "neutral" as const, text: noticeText, title: noticeText }
    : undefined;

  // foot：按量余额（充值型 provider）。「余额」标签 + 金额 + 拆分小字，
  // 文案键与「 · 」拼接规则不变。
  const balance = entry.balance;
  const foot = balance ? (
    <div className="p-qbal">
      <span className="p-qbal__label">{t("credentials.balance")}</span>
      <span
        className="p-qbal__num num"
        title={`${balance.currency}${balance.amount.toFixed(2)}`}
      >
        {balance.currency}
        {balance.amount.toFixed(2)}
      </span>
      {(balance.granted != null ||
        balance.toppedUp != null ||
        balance.totalCost != null) && (
        <span className="p-qbal__split num">
          {balance.granted != null &&
            t("credentials.balanceGranted", {
              amount: `${balance.currency}${balance.granted.toFixed(2)}`,
            })}
          {balance.granted != null && balance.toppedUp != null && " · "}
          {balance.toppedUp != null &&
            t("credentials.balanceToppedUp", {
              amount: `${balance.currency}${balance.toppedUp.toFixed(2)}`,
            })}
          {(balance.granted != null || balance.toppedUp != null) &&
            balance.totalCost != null &&
            " · "}
          {balance.totalCost != null &&
            t("credentials.balanceTotalCost", {
              amount: `${balance.currency}${balance.totalCost.toFixed(2)}`,
            })}
        </span>
      )}
    </div>
  ) : undefined;

  // 卡头右侧 meta 槽：正常态显示更新时间；调用方传入 actions 时与之并存
  // 于同一槽（headmeta 为 inline-flex + gap，间距自带）。actions 未传时维持
  // 原 string 路径（string meta 的悬浮提示兜底行为不变，既有调用方零变化）。
  const headMeta =
    actions == null ? (
      !isError ? (
        updatedAtText
      ) : undefined
    ) : (
      <>
        {!isError && updatedAtText}
        {actions}
      </>
    );

  return (
    <QuotaCard
      title={displayTitle}
      dot={dotColor}
      chips={
        <>
          {opencodeOrigin && opencodeBadge && (
            <span
              className="p-tag"
              data-quota-source={opencodeOrigin}
              title={opencodeBadge.title ?? undefined}
            >
              {opencodeBadge.label}
            </span>
          )}
          {minimaxUnlimited && (
            <span className="p-tag" data-minimax-weekly-unlimited>
              {t("summary.minimaxWeeklyUnlimited")}
            </span>
          )}
          {provider === "grok" && (
            <span
              className="p-tag"
              data-quota-source={localGrokLogin ? "local" : "manual"}
            >
              {t(
                localGrokLogin
                  ? "credentials.sourceLocalLogin"
                  : "credentials.sourceManualToken"
              )}
            </span>
          )}
          {entry.planName && <span className="p-chip">{entry.planName}</span>}
          {badge && (
            <span
              className={`p-chip${
                badge.tone === "danger"
                  ? " p-chip--danger"
                  : badge.tone === "warn"
                    ? " p-chip--warn"
                    : ""
              }`}
            >
              {t(badge.key)}
            </span>
          )}
          {isCurrent && (
            <span className="p-tag p-tag--accent">
              {t("settings.accountsCurrent")}
            </span>
          )}
        </>
      }
      meta={headMeta}
      headTitle={title ?? (isError ? updatedAtText : undefined)}
      rows={rows}
      notice={notice}
      foot={foot}
      compact={compact}
    />
  );
}

/**
 * provider 额度查询整体失败的公共错误卡（get_provider_quota 返回 Err）：
 * 与单条目 status="error"（QuotaEntryCard 内部渲染）不同，本卡表达的是
 * command 级失败——后端读不到任何条目（典型：凭证文件损坏，第一步读凭证
 * 就 Err）。从 DataCache 读错误记录，无错误渲染 null，面板可无条件插入。
 * 错误叠加时旧缓存条目照常渲染（保旧不丢数据，由面板负责），本卡只负责
 * 把失败本身告知用户。观感（任务 6）：红色系提示卡——「查询失败」红浅底
 * 胶囊 + 右侧失败时刻，下面错误原文（红、可折行）。
 *
 * 凭证文件损坏场景（isCredResettableError）内嵌「重置凭证文件」自愈入口
 * （二次确认后调用后端 reset_provider：删除坏文件并重建空骨架）。入口必须
 * 放在 banner 内而非引导用户去凭证管理区：坏文件时凭证列表永远读取失败
 * （DataCache 只在成功时写 credentials 缓存），凭证卡区块在多数面板整体
 * 不渲染，重置按钮不可达（2026-11-03 opencodego 事故的真实路径）。重置
 * 成功后广播 credentials-changed：DataCache 失效刷新该 provider 凭证列表
 * 并 force 补刷额度（查询成功即清除本错误卡），App 重查 presence 联动
 * tab 显隐——整个闭环复用既有事件机制，banner 内无需额外刷新调用。
 *
 * className：调用点用它与相邻卡片对齐间距（滚动流容器自带 gap 无需外边距，
 * 其余面板按自身口径传入），组件自身不带任何外边距。
 */
export function ProviderQuotaErrorBanner({
  provider,
  className = "",
}: {
  provider: string;
  /** 与相邻卡片对齐间距（如 mt-1.5 / mb-1.5），由调用点按面板口径传入 */
  className?: string;
}) {
  const { t } = useI18n();
  const { providerQuotaErrors } = useDataCache();
  const err = providerQuotaErrors[provider];
  // 重置流程本地态：二次确认 / 进行中 / 结果反馈。挂载在早退之前声明
  //（hooks 顺序稳定；无错误时这些态不会被用到）
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(
    null
  );
  if (!err) return null;
  const isCredParseError = isCredResettableError(err.message);

  // 重置凭证文件（后端删坏文件重建空骨架）：成功后广播凭证变更，刷新与
  // 额度补刷走 DataCache 的既有事件链路（见组件注释）；失败在按钮旁透出
  const handleReset = async () => {
    setBusy(true);
    setResult(null);
    try {
      await resetProviderCredentials(provider);
      setConfirming(false);
      notifyCredentialsChanged(provider);
      setResult({ ok: true, text: t("credentials.resetDone") });
    } catch (e) {
      setResult({
        ok: false,
        text: t("credentials.resetFail", { msg: String(e) }),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className={`p-card--frame p-quotaerr relative${className ? ` ${className}` : ""}`}
    >
      {/* 标题行：「查询失败」红浅底胶囊 + 最近失败时刻（灰色小字） */}
      <div className="p-quotaerr__head">
        <span className="p-chip p-chip--danger">{t("credentials.entryError")}</span>
        <span className="p-quotaerr__when num" title={formatResetStamp(err.ts)}>
          {formatResetStamp(err.ts)}
        </span>
      </div>
      {/* 后端错误原文（红、可折行，完整文案在悬浮提示兜底） */}
      <p className="p-quotaerr__msg" title={err.message}>
        ⚠ {err.message}
      </p>
      {/* 凭证文件损坏场景的自愈入口：后果说明 + 重置按钮（入口就在本卡内，
          不引导用户去凭证管理区——坏文件时那片区域整体不可达，见组件注释） */}
      {isCredParseError && (
        <>
          <p className="p-quotaerr__hint">
            {t("credentials.quotaCredResetHint")}
          </p>
          <div className="p-quotaerr__acts">
            <button
              onClick={() => {
                setResult(null);
                setConfirming(true);
              }}
              disabled={busy}
              className="p-quotaerr__btn transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t("credentials.resetFile")}
            </button>
            {result && (
              <span
                className={`p-quotaerr__result ${
                  result.ok ? "p-quotaerr__result--ok" : "p-quotaerr__result--err"
                }`}
              >
                {result.text}
              </span>
            )}
          </div>
          {/* 二次确认弹层（设计语言一致的圆角小弹层：白卡 + 标题 + 说明 +
              取消 / 红实底确认；覆盖本卡而非全屏，busy 保持挂载） */}
          {confirming && (
            <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30 rounded-2xl">
              <div className="p-quotaerr__dialog">
                <div className="p-quotaerr__dtitle">
                  {t("credentials.resetTitle")}
                </div>
                <p className="p-quotaerr__dtext">
                  {t("credentials.resetConfirm")}
                </p>
                <div className="mt-2.5 flex gap-1.5">
                  <button
                    onClick={() => setConfirming(false)}
                    disabled={busy}
                    className="flex-1 text-[11px] py-1.5 rounded-lg bg-slate-900/5 text-slate-600 hover:bg-slate-900/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    onClick={() => void handleReset()}
                    disabled={busy}
                    className="flex-1 text-[11px] py-1.5 rounded-lg bg-red-500 text-white hover:bg-red-600 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {busy ? t("common.saving") : t("credentials.resetFile")}
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
