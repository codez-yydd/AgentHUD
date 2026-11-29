import { useDataCache } from "./DataCache";
import { formatTokens, levelLabel } from "./format";
import { useI18n } from "./i18n";
import {
  SwitchAccountButton,
  SwitchConfirmOverlay,
  useAccountSwitch,
} from "./accountSwitch";
import type {
  AccountQuotaEntry,
  AgentQuotaDelta,
  QuotaResult,
} from "./types";
import {
  InlineRefreshButton,
  QuotaCard,
  QuotaLine,
  resetParts,
  type QuotaCardRow,
} from "./panelCards";
import { useResetDisplay } from "./resetDisplay";
import { useNow } from "./nowClock";

/** MCP 绝对值行内紧凑格式：千级以内原样（12/1000），上万后单个数值超 5 位
 *  会把窗口行挤宽，改用 formatTokens 缩写（12345 → 12.3K） */
function compactAbs(n: number): string {
  return n >= 10_000 ? formatTokens(n) : String(n);
}

/** 窗口行词典文案（QuotaLine / QuotaCardRow 的 label） */
interface WindowLabels {
  hour5: string;
  weekly: string;
}

/** 某账号额度 → 窗口行（QuotaCard rows / 分组 QuotaLine 共用）。行序固定
 *  5小时 → 本周（带今日增量）→ MCP；接口没返回的窗口不画行（每周数据缺失
 *  时不得当作「剩余 100%」，沿用改版前的规矩）。MCP 行窗口名后带灰色小字
 *  「当前值/总量」（compactAbs 缩写口径，原始值进 title）。 */
function quotaRowsOf(
  quota: QuotaResult,
  labels: WindowLabels,
  delta?: AgentQuotaDelta
): QuotaCardRow[] {
  const rows: QuotaCardRow[] = [];
  if (quota.hour5) {
    rows.push({
      key: "hour5",
      label: labels.hour5,
      remaining: Math.max(0, 100 - quota.hour5.percentage),
      resetAt: quota.hour5.nextResetTime,
    });
  }
  if (quota.weekly) {
    rows.push({
      key: "weekly",
      label: labels.weekly,
      remaining: Math.max(0, 100 - quota.weekly.percentage),
      resetAt: quota.weekly.nextResetTime,
      delta,
    });
  }
  const mcp = quota.mcp;
  if (mcp) {
    const abs =
      typeof mcp.currentValue === "number" && typeof mcp.usage === "number"
        ? {
            text: `${compactAbs(mcp.currentValue)}/${compactAbs(mcp.usage)}`,
            title: `${mcp.currentValue} / ${mcp.usage}`,
          }
        : null;
    rows.push({
      key: "mcp",
      label: "MCP",
      remaining: Math.max(0, 100 - mcp.percentage),
      resetAt: mcp.nextResetTime,
      note: abs ? (
        <span title={abs.title}>{abs.text}</span>
      ) : undefined,
    });
  }
  return rows;
}

export function QuotaPanel() {
  // 额度数据由全局 DataProvider 统一预加载 + 30s 定时刷新，
  // 此组件仅负责展示（纯展示层），不再自己请求。
  const { quota, quotaError, todayDelta, refreshQuota, accountQuotas } =
    useDataCache();
  // 卡片内嵌账号切换（全部账号区各非当前账号行）
  const sw = useAccountSwitch();
  const { t } = useI18n();
  const labels: WindowLabels = { hour5: t("common.hour5"), weekly: t("common.weekly") };

  // 本地凭证缺失（未在 ZCode 客户端登录 Coding Plan）→ 显示登录引导
  // 注意：正则匹配 Rust 后端返回的中文错误串（quota.rs 的固定前缀文案），仅做布尔分支，不能翻译
  if (quotaError && quotaError.includes("未找到 ZCode Coding Plan 凭证")) {
    return (
      <QuotaCard
        title="Coding Plan"
        rows={[]}
        notice={{ tone: "neutral", text: t("quota.configHint") }}
      />
    );
  }

  // 其他错误：仍有多账号数据时降级渲染整卡（当前账号行报错、其余账号照常展示
  // ——当前凭证失效时恰恰是用户最需要看其他账号、考虑切换的时刻）
  const quotaFailed = quotaError != null || !quota;
  const multi = accountQuotas.length >= 2;
  if (quotaFailed && !multi) {
    // 单账号且额度未返回 / 失败：标题 + 手动刷新 + 一行状态文字
    // （加载中用灰字，失败用红字——旧版的琥珀色容易被当成出错）
    return (
      <QuotaCard
        title="Coding Plan"
        meta={
          <InlineRefreshButton
            onClick={refreshQuota}
            title={t("quota.refresh")}
          />
        }
        rows={[]}
        notice={
          quotaError
            ? {
                tone: "danger",
                text: t("quota.failed", { msg: quotaError }),
                title: quotaError,
              }
            : { tone: "neutral", text: t("common.loading") }
        }
      />
    );
  }

  // 标题行等级徽标：优先当前额度，缺（多账号降级）时取当前账号快照的等级
  const currentLevel =
    quota?.level ??
    accountQuotas.find((e) => e.is_current)?.quota?.level ??
    null;

  // 当前账号窗口行（多账号时同样先画当前账号，「全部账号」分组再列全部）
  const rows = quota
    ? quotaRowsOf(
        quota,
        labels,
        todayDelta
          ? { pct: todayDelta[0], samples: todayDelta[1] }
          : undefined
      )
    : [];

  return (
    <div className="relative">
      <QuotaCard
        title="Coding Plan"
        tag={currentLevel ? levelLabel(currentLevel) : undefined}
        meta={
          <InlineRefreshButton
            onClick={refreshQuota}
            title={t("quota.refresh")}
          />
        }
        rows={rows}
        notice={
          quotaFailed
            ? quotaError
              ? {
                  tone: "danger",
                  text: t("quota.failed", { msg: quotaError }),
                  title: quotaError,
                }
              : { tone: "neutral", text: t("common.loading") }
            : undefined
        }
        footClassName={multi ? "p-qcard__foot--flush" : undefined}
        foot={
          multi ? (
            /* 全部账号：≥2 个快照时逐账号展示（仅 1 个时与上方重复，不显示）。
               当前账号条目已由 DataCache 用 30s live quota 覆盖，其余为 5 分钟
               一轮。整页一个滚动流后不再限高内滚；非当前账号行带「切换」按钮
               （确认后退出并重启 ZCode）。 */
            <div className="p-qcard__accts">
              <div className="p-qcard__acctslabel">{t("quota.allAccounts")}</div>
              {accountQuotas.map((e) => (
                <AccountGroup
                  key={e.id}
                  entry={e}
                  labels={labels}
                  onSwitch={e.is_current ? undefined : () => sw.request(e)}
                  switchDisabled={sw.switching}
                />
              ))}
            </div>
          ) : undefined
        }
      />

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

      {/* 切换确认浮层（覆盖整卡） */}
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

/** 「全部账号」分组里的一个账号：组头（名称 + 「当前」胶囊 + 等级胶囊 +
 *  非当前账号的「切换」按钮）+ 该账号各窗口行（QuotaLine row 排法，与卡头
 *  下方的当前账号行同观感）；额度查询失败的账号只留组头 + 一行红字
 *  （title 是失败原因）。各账号的每周行挂各自的今日增量（entry.today_delta
 *  来自该账号的带指纹采样；当前账号由 DataCache 用 30s live 值覆盖）。
 *  胶囊统一中性，「当前」用强调色浅底（与汇总页 ZCode 分组同款）。 */
function AccountGroup({
  entry,
  labels,
  onSwitch,
  switchDisabled,
}: {
  entry: AccountQuotaEntry;
  labels: WindowLabels;
  /** 非当前账号时传入（点击弹切换确认）；当前账号为 undefined */
  onSwitch?: () => void;
  switchDisabled?: boolean;
}) {
  const { t } = useI18n();
  const resetDisplay = useResetDisplay();
  const now = useNow();
  const resetAtLabel = t("common.resetAt", { time: "" });
  const q = entry.quota;
  const delta: AgentQuotaDelta | undefined = entry.today_delta
    ? { pct: entry.today_delta[0], samples: entry.today_delta[1] }
    : undefined;
  const deltaChip =
    delta && delta.samples >= 2 && delta.pct > 0
      ? t("quota.todayDelta", { pct: Math.round(delta.pct) })
      : null;
  const rows = q ? quotaRowsOf(q, labels, delta) : [];

  return (
    <div className="p-qcard__acct">
      <div className="p-qcard__acchead">
        <span className="p-qcard__accname" title={entry.display_name}>
          {entry.display_name}
        </span>
        {entry.is_current && (
          <span className="p-tag p-tag--accent">{t("settings.accountsCurrent")}</span>
        )}
        {q?.level && <span className="p-tag">{levelLabel(q.level)}</span>}
        {onSwitch && (
          <span className="p-qcard__accswitch">
            <SwitchAccountButton onClick={onSwitch} disabled={switchDisabled} />
          </span>
        )}
      </div>
      {q ? (
        <div>
          {rows.map((r, i) => (
            <QuotaLine
              key={r.key}
              label={r.label}
              remaining={r.remaining}
              reset={resetParts(r.resetAt, now, resetDisplay, resetAtLabel)}
              note={r.note}
              delta={r.delta ? deltaChip : null}
              last={i === rows.length - 1}
            />
          ))}
        </div>
      ) : (
        <div className="p-qcard__accfail" title={entry.error ?? undefined}>
          ⚠ {t("quota.quotaFail")}
        </div>
      )}
    </div>
  );
}
