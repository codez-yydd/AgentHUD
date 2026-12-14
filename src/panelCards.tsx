import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { JSX } from "react";
import type { AgentQuotaDelta, OverallStat } from "./types";
import {
  quotaPercentText,
  dateStr,
  formatCountdownCore,
  formatResetStamp,
  formatTokens,
} from "./format";
import { quotaFillColor, quotaTextColor } from "./widgets";
import { BrandTile } from "./BrandTile";
import type { BrandIconName } from "./BrandIcon";
import { useI18n, type TFn } from "./i18n";
import { useDataCache } from "./DataCache";
import { useResetDisplay, type ResetDisplay } from "./resetDisplay";
import { useNow } from "./nowClock";

// ============================================================
// 来源页共用卡片组件（悬浮面板改版任务 3）。
// 设计稿：panel-redesign/spec/mock.css 的 .q-* / .qrow* / .reset* / .qbar /
// .pct / .spend* / .metrics / .metric / .inline / .stack* / .row*（模型行）/
// .card-head / .qs*。全部是纯展示组件，颜色只吃 --p-* 令牌（额度三档色用
// widgets 的 quotaFillColor / quotaTextColor），不出现品牌色；品牌块只经
// BrandTile 出现。后续任务（汇总页 / Z.ai / Cursor / 凭证型来源页）复用。
//
// 类名对照（设计稿 → 本文件）：.q-head→.p-qcard__head、.q-ring→.p-qcard__ring、
// .qbar→.p-qbar、.qrow→.p-qrow、.reset→.p-reset、.spend→.p-spend、
// .metrics/.metric→.p-metrics/.p-metric、.inline→.p-inline、.stack→.p-stack、
// .row（模型行）→.p-mrow、.card-head→.p-cardhead。
// 任务 Q：窗口行合并为单行排法（设计稿的 .qrow 两行版 / .qs home 版都不再
// 使用），额度卡新增 compact 变体（不画环、单行窗口行列表）。
// ============================================================

/** 重置时间图标（设计稿 UI["history"]）：不再用文字「↻」 */
const ICON_HISTORY = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d="M3.5 12a8.5 8.5 0 1 0 2.5-6" />
    <path d="M3.5 4.5V9H8" />
    <path d="M12 7.5V12l3 2" />
  </svg>
);

/** 右箭头（设计稿 UI["arrow"]）：展开收起行的箭头（expanded 时旋转 -90° 朝上） */
const ICON_ARROW = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d="m9 6 6 6-6 6" />
  </svg>
);

/** 刷新图标（与底栏 ICON_REFRESH 同款描边图形） */
const ICON_REFRESH = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d="M20.5 11.5a8.5 8.5 0 1 0-2.6 6.1" />
    <path d="M20.5 4.5v6.2h-6.2" />
  </svg>
);

// ============================================================
// 重置时间拆段：图标 + 时间点 + 倒计时
// ============================================================

export interface ResetParts {
  /** 时间点短格式（"MM-DD HH:mm"）；仅倒计时偏好下为空串 */
  stamp: string;
  /** 倒计时（"2d 22h"）；仅时间点偏好下为空串 */
  countdown: string;
  /** 悬浮提示的完整文案（保留改版前 AgentQuotaRow 的写法：↻ …） */
  title: string;
}

/** 重置时刻 + 展示偏好 → 两段文案。四态（倒计时/时间点双开、单开、全关）
 *  与改版前 AgentQuotaRow 的 resetText 拼接逻辑一致，只是拆成两段：
 *  「 · 」分隔符交给 CSS（.p-reset__stamp::after），窄容器（≤280）下
 *  只藏时间点、留倒计时。纯函数（无 hook），任务 4 / 5 也要用。
 *  resetAtLabel：仅时间点偏好下 title 里「重置于」的本地化前缀
 *  （调用方传 t("common.resetAt", { time: "" }) 的结果），不传回退 "↻ "。 */
export function resetParts(
  resetAt: number | null | undefined,
  now: number,
  resetDisplay: ResetDisplay,
  resetAtLabel?: string
): ResetParts | null {
  if (resetAt == null || !(resetAt > now)) return null;
  const stamp = formatResetStamp(resetAt);
  const countdown = formatCountdownCore(resetAt - now);
  const prefix = resetAtLabel != null ? resetAtLabel : "";
  if (resetDisplay.countdown && resetDisplay.datetime) {
    return { stamp, countdown, title: `↻ ${countdown} · ${stamp}` };
  }
  if (resetDisplay.datetime) {
    return { stamp, countdown: "", title: `↻ ${prefix}${stamp}` };
  }
  if (resetDisplay.countdown) {
    return { stamp: "", countdown, title: `↻ ${countdown}` };
  }
  return null;
}

/** 重置时间渲染：图标 + 时间点（.p-reset__stamp）+ 倒计时（.p-reset__cd）。
 *  仅时间点偏好下 stamp 加 --only 修饰（不画「 · 」尾符）；两段都有时加
 *  --both（窗口行单行排法下默认只放倒计时一段，宽窗才两段都放，见 CSS）。 */
function ResetStamp({ parts }: { parts: ResetParts }) {
  const stampOnly = parts.stamp !== "" && parts.countdown === "";
  const cdOnly = parts.stamp === "" && parts.countdown !== "";
  const both = parts.stamp !== "" && parts.countdown !== "";
  return (
    <span className={`p-reset${both ? " p-reset--both" : ""}`} title={parts.title}>
      {ICON_HISTORY}
      {parts.stamp !== "" && (
        <span className={`p-reset__stamp${stampOnly ? " p-reset__stamp--only" : ""}`}>
          {parts.stamp}
        </span>
      )}
      {parts.countdown !== "" && (
        <span className={`p-reset__cd${cdOnly ? " p-reset__cd--only" : ""}`}>
          {parts.countdown}
        </span>
      )}
    </span>
  );
}

/** 组件共用的「重置于 」前缀 + 当前时钟 + 展示偏好 */
function useResetContext() {
  const { t } = useI18n();
  const resetDisplay = useResetDisplay();
  const now = useNow();
  const label = t("common.resetAt", { time: "" });
  const build = (resetAt: number | null | undefined) =>
    resetParts(resetAt, now, resetDisplay, label);
  return { build, resetDisplay, now };
}

// ============================================================
// 窗口行 QuotaLine（额度卡的行；汇总页「套餐余量」、Z.ai 页、Cursor 页也用）
// ============================================================

export interface QuotaLineProps {
  /** 窗口名 */
  label: string;
  /** 窗口名的悬浮提示（缺省用 label 本身） */
  title?: string;
  /** 剩余百分比（0–100）；null = 没有百分比（如超额消费金额行） */
  remaining: number | null;
  /** resetParts() 的结果 */
  reset?: ResetParts | null;
  /** 自定义重置位文案，优先于 reset（如「已用 $1.35 / $35.00」） */
  resetText?: string | null;
  /** 已经格式化好的今日增量文案（「↑今日 12%」），做成胶囊 */
  delta?: string | null;
  /** 窗口名后面的灰色小字（如 MCP 的「12/1000」） */
  note?: ReactNode;
  /** remaining 有值时：条下面再补的一行小字；remaining 为 null 时兼作右侧文案 */
  below?: ReactNode;
  /** 最后一行：不画底部分隔线（紧凑排法行间不画线，保留属性兼容调用方） */
  last?: boolean;
}

/** 窗口行：一个窗口一行（任务 Q，用户反馈额度区太占高度、条被胶囊挤短）。
 *  上文字行（高 18px）：左 = 窗口名 + note + 今日增量胶囊，右 = 重置时间 +
 *  百分比（列宽固定 36px，所有行的百分比右缘对齐）；下 = 占满整行宽度的
 *  进度条（与文字行间距 3px），任何文字都不会把条挤短。行内左右分两组
 *  （.p-qrow__grp--a/b），放不下时右组折到第二行文字（条仍占满整行）。
 *  没有百分比（remaining == null）的行只有文字行：名字在左、金额文案靠右，
 *  文案放不下整段折到第二行，不省略金额。行间不画分隔线（last 保留兼容）。 */
export function QuotaLine({
  label,
  title,
  remaining,
  reset,
  resetText,
  delta,
  note,
  below,
  last,
}: QuotaLineProps): JSX.Element {
  const { t } = useI18n();
  const pct =
    remaining != null ? Math.min(Math.max(remaining, 0), 100) : null;
  const resetStamp = reset ? <ResetStamp parts={reset} /> : null;
  // 重置位：自定义文案优先，其次 resetParts 的图标+两段
  const resetSlot =
    resetText ? <span className="p-qrow__resettext">{resetText}</span> : resetStamp;
  if (pct == null) {
    // 没有百分比的行（超额消费金额、余额这类）：只有文字行，名字在左、
    // 文案靠右；文案放不下时整段折到第二行（名字一行、文案一行）
    return (
      <div className={`p-qrow p-qrow--quiet${last ? " p-qrow--last" : ""}`}>
        <div className="p-qrow__text">
          <span className="p-qrow__grp p-qrow__grp--a">
            <span className="p-qrow__lab" title={title ?? label}>
              {label}
            </span>
          </span>
          <span className="p-qrow__grp p-qrow__grp--b">
            {resetText ?? below ?? resetStamp}
          </span>
        </div>
      </div>
    );
  }
  return (
    <div className={`p-qrow${last ? " p-qrow--last" : ""}`}>
      <div className="p-qrow__text">
        <span className="p-qrow__grp p-qrow__grp--a">
          <span className="p-qrow__lab" title={title ?? label}>
            {label}
          </span>
          {note && <span className="p-qrow__note">{note}</span>}
          {delta && (
            <span className="p-chip p-qrow__chip" title={delta}>
              <span className="p-qrow__chiptext">{delta}</span>
            </span>
          )}
        </span>
        <span className="p-qrow__grp p-qrow__grp--b">
          {resetSlot}
          <span
            className="p-qrow__pct num"
            style={{ color: quotaTextColor(pct) }}
            title={t("common.remaining", { pct: quotaPercentText(pct) })}
          >
            {quotaPercentText(pct)}%
          </span>
        </span>
      </div>
      <span className="p-qbar">
        <i style={{ width: `${pct}%`, background: quotaFillColor(pct) }} />
      </span>
      {below && <div className="p-qrow__below">{below}</div>}
    </div>
  );
}

// ============================================================
// 额度卡 QuotaCard
// ============================================================

export interface QuotaCardRow {
  key: string;
  /** 窗口名：5小时 / 本周 / Opus 周额度 / 超额消费 / 月总额度 … */
  label: string;
  /** 窗口名的悬浮提示（缺省用 label 本身） */
  title?: string;
  /** 剩余百分比（0–100）；null 表示这一行没有百分比（如超额消费金额行） */
  remaining: number | null;
  /** 重置时刻（毫秒时间戳），按设置里的重置时间显示偏好格式化 */
  resetAt?: number | null;
  /** 自定义的重置位文案，优先于 resetAt（如「已用 $1.35 / $35.00」） */
  resetText?: string | null;
  /** 今日增量（↑今日 N%），只在该有的行上传 */
  delta?: AgentQuotaDelta;
  /** 窗口名后面的灰色小字（如 MCP 的「12/1000」），透传给 QuotaLine */
  note?: ReactNode;
  /** 条下面再补的一行小字（如「已用 N / 总量」） */
  below?: ReactNode;
  /** 本行做主行时卡头显示的文案（如「Auto 剩余」）；不传仍用
   *  quota.windowRemaining 拼出的「{label}剩余」。只在卡头生效，
   *  非主行时行列表仍显示 label。 */
  headLabel?: string;
}

export interface QuotaCardProps {
  title: string;
  /** 套餐胶囊（标题行内，如 rate.plan_type） */
  tag?: ReactNode;
  rows: QuotaCardRow[];
  className?: string;
  /** 卡头标题行右侧的灰色小字或操作区 */
  meta?: ReactNode;
  /** 卡头下面、窗口行上面的一行提示文字（text 可折行，title 进悬浮提示） */
  notice?: {
    tone: "danger" | "warn" | "neutral";
    text: ReactNode;
    title?: string;
  };
  /** 所有窗口行下面的补充内容（上方一条分隔线） */
  foot?: ReactNode;
  /** foot 的附加类名（默认不变；如 Z.ai 多账号分组传 --flush 去掉 foot 自带
   *  左右内边距——分组里的窗口行自带 16px 缩进） */
  footClassName?: string;
  /** 卡头标题最前面的状态点（值是 CSS 颜色，不传不画） */
  dot?: string;
  /** 标题行的附加胶囊组（渲染在 tag 之后、meta 之前，不再包中性胶囊外壳；
   *  供一条凭证卡传「套餐 + 状态」两枚胶囊，tag 仍是单枚胶囊的快捷位） */
  chips?: ReactNode;
  /** 覆盖卡头标题行的悬浮提示（缺省用 title 本身；如单条凭证出错时把
   *  更新时间降级到这里，右侧不再显示时刻） */
  headTitle?: string;
  /** compact（任务 Q）：不画环——卡头只是一行标题（高 26px），所有窗口
   *  （包括本来会做主行的那一行）都按原顺序用单行 QuotaLine 列出；主行
   *  选择规则不变，只是 compact 时不用它画环。默认 false，观感不变。 */
  compact?: boolean;
}

/** 额度卡（设计稿 quota_card）：有百分比的行里剩余最少的一行做主行画在卡头
 *  （58px 环 +「{窗口名}剩余」+ 增量胶囊 + 重置时间），其余行用 QuotaLine 逐行画。
 *  一行百分比都没有时卡头只留标题行。行的顺序、显示什么完全由 rows 决定
 *  （后端返回什么就显示什么，不做过滤）。 */
export function QuotaCard({
  title,
  tag,
  rows,
  className,
  meta,
  notice,
  foot,
  footClassName,
  dot,
  chips,
  headTitle,
  compact = false,
}: QuotaCardProps): JSX.Element {
  const { t } = useI18n();
  const { build } = useResetContext();
  // 主行 = 剩余最少的百分比行（设计稿 quota_card 同款规则）；compact 时
  // 仍按同规则选出主行，只是不用它画环（所有行都进行列表）
  let primary: QuotaCardRow | null = null;
  let primaryRemaining = Infinity;
  for (const r of rows) {
    if (r.remaining != null && r.remaining < primaryRemaining) {
      primary = r;
      primaryRemaining = r.remaining;
    }
  }
  const others = compact ? rows : rows.filter((r) => r !== primary);

  const deltaText = (d?: AgentQuotaDelta) =>
    d && d.samples >= 2 && d.pct > 0
      ? t("quota.todayDelta", { pct: Math.round(d.pct) })
      : null;

  const titleRow = (
    <>
      {dot && <span className="p-dot" style={{ background: dot }} aria-hidden />}
      <span className="p-qcard__titletext" title={title}>
        {title}
      </span>
      {tag != null && <span className="p-chip">{tag}</span>}
      {chips}
      {/* string meta 挂 title：最窄档下放不收缩省略时兜底完整文字（2.8） */}
      {meta != null && (
        <span
          className="p-qcard__headmeta"
          title={typeof meta === "string" ? meta : undefined}
        >
          {meta}
        </span>
      )}
    </>
  );

  return (
    <section className={`p-card--frame p-qcard${className ? ` ${className}` : ""}`}>
      {primary && !compact ? (
        <div className="p-qcard__head">
          <div className="p-qcard__ring">
            {/* 环：弧长 = 剩余比例（越长剩得越多），线宽 6 圆头，最少画 2.5% */}
            <svg viewBox="0 0 58 58" aria-hidden>
              <circle
                cx="29"
                cy="29"
                r="26"
                fill="none"
                stroke="var(--p-bar-track)"
                strokeWidth="6"
              />
              <circle
                cx="29"
                cy="29"
                r="26"
                fill="none"
                stroke={quotaFillColor(primary.remaining ?? 0)}
                pathLength="100"
                strokeDasharray={`${Math.max(primary.remaining ?? 0, 2.5)} ${
                  100 - Math.max(primary.remaining ?? 0, 2.5)
                }`}
                strokeLinecap="round"
                transform="rotate(-90 29 29)"
              />
            </svg>
            <b
              className="p-qcard__ringnum num"
              style={{ color: quotaTextColor(primary.remaining ?? 0) }}
            >
              {quotaPercentText(primary.remaining ?? 0)}%
            </b>
          </div>
          <div className="p-qcard__main">
            <div className="p-qcard__titlerow" title={headTitle}>{titleRow}</div>
            <div className="p-qcard__left">
              <span className="p-qcard__leftname">
                {primary.headLabel ?? t("quota.windowRemaining", { name: primary.label })}
              </span>
              {deltaText(primary.delta) && (
                <span className="p-chip" title={deltaText(primary.delta) ?? undefined}>
                  {deltaText(primary.delta)}
                </span>
              )}
            </div>
            <div className="p-qcard__meta">
              {(() => {
                if (primary.resetText) return <span title={primary.resetText}>{primary.resetText}</span>;
                const primaryReset = build(primary.resetAt);
                return primaryReset ? <ResetStamp parts={primaryReset} /> : null;
              })()}
            </div>
          </div>
        </div>
      ) : (
        <div
          className={`p-qcard__head${
            compact ? " p-qcard__head--compact" : " p-qcard__head--plain"
          }`}
        >
          <div className="p-qcard__titlerow" title={headTitle}>{titleRow}</div>
        </div>
      )}
      {notice && (
        <div
          className={`p-qcard__notice p-qcard__notice--${notice.tone}`}
          title={notice.title}
        >
          {notice.text}
        </div>
      )}
      {others.length > 0 && (
        <div className="p-qcard__rows">
          {others.map((r, i) => (
            <QuotaLine
              key={r.key}
              label={r.label}
              title={r.title}
              remaining={r.remaining}
              reset={build(r.resetAt)}
              resetText={r.resetText}
              delta={deltaText(r.delta)}
              note={r.note}
              below={r.below}
              last={i === others.length - 1}
            />
          ))}
        </div>
      )}
      {foot && (
        <div className={`p-qcard__foot${footClassName ? ` ${footClassName}` : ""}`}>
          {foot}
        </div>
      )}
    </section>
  );
}

// ============================================================
// 指标条 MetricsBar / 总花费卡 SpendCard
// ============================================================

export interface MetricsBarProps {
  metrics: { label: string; value: ReactNode; title?: string }[];
  /** 每行格数（不传：≤4 个一行 N 等分，>4 个每行 3 个） */
  cols?: number;
  className?: string;
}

/** 指标条（设计稿 .metrics / .metric）：标签 11.5px 弱化、数值 16px/600，
 *  格与格之间 1px 竖线；值为空字符串的指标不占格。grid 布局，行首格
 *  （index % cols === 0）不带左边线。
 *  value 接受 ReactNode（汇总页 Token 用量卡的花费格要拆货币符号缩小）；
 *  传 string 的既有调用方渲染与悬浮提示行为完全不变。
 *  最窄档（特大字号 + 260 窗，条宽 ≈187px）每行 3 格放不下数值（每格只有
 *  ~54px，数值要 55–64px）：量自身宽度，小于 210px 时每行压到 2 格（显式
 *  cols 只在这种宽度下压到 2），边线按新的每行格数算（2.2）。其余档位
 *  （默认 300 / 窄窗 260 / 宽窗 430 / 特大字号 300）宽度都在阈值之上，
 *  排布与原先逐像素一致。首帧在 paint 前同步测量，不闪 3 列。 */
export function MetricsBar({ metrics, cols, className }: MetricsBarProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const apply = () => setNarrow(el.clientWidth > 0 && el.clientWidth < 210);
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const items = metrics.filter((m) => m.value !== "");
  const per = Math.max(
    narrow ? Math.min(cols ?? (items.length > 4 ? 3 : items.length), 2) : cols ?? (items.length > 4 ? 3 : items.length),
    1
  );
  return (
    <div
      ref={rootRef}
      className={`p-metrics${className ? ` ${className}` : ""}`}
      style={{ gridTemplateColumns: `repeat(${per}, minmax(0, 1fr))` }}
    >
      {items.map((m, i) => (
        <div
          key={m.label}
          className="p-metric"
          style={i % per !== 0 ? { borderLeft: "1px solid var(--p-sep)" } : undefined}
        >
          <div className="p-metric__k">{m.label}</div>
          <div
            className="p-metric__v num"
            title={m.title ?? (typeof m.value === "string" ? m.value : undefined)}
          >
            {m.value}
          </div>
        </div>
      ))}
    </div>
  );
}

/** 金额串拆「符号 + 数字」（formatCost 的结果形如 ¥9.06 / $1,234.56）：
 *  取开头连续的非数字、非空白、非 - 字符当符号，其余是数字；
 *  拆不出来整串当数字。任务 4 也要用。 */
export function splitMoney(value: string): { symbol: string; num: string } {
  const m = /^([^\d\s-]+)([\s\S]*)$/.exec(value);
  if (m && m[2]) return { symbol: m[1], num: m[2] };
  return { symbol: "", num: value };
}

export interface SpendCardProps {
  /** 已经格式化好的金额，如「¥9.06」 */
  value: string;
  /** 数值下面一行，如「今日 · 160.1K Token」 */
  sub?: ReactNode;
  metrics: { label: string; value: string; title?: string }[];
  /** 标签文案（不传 = 「总花费」词典键） */
  label?: string;
  /** 标签后面的灰色小字 */
  labelMeta?: ReactNode;
  className?: string;
}

/** 总花费卡（设计稿 spend_card）：标签 + 大数字（符号小一号轻一档次要色）
 *  + sub + 底部指标条。 */
export function SpendCard({
  value,
  sub,
  metrics,
  label,
  labelMeta,
  className,
}: SpendCardProps): JSX.Element {
  const { t } = useI18n();
  const { symbol, num } = splitMoney(value);
  return (
    <section className={`p-card--frame p-spend${className ? ` ${className}` : ""}`}>
      <div className="p-spend__body">
        <div className="p-spend__label">
          <span>{label ?? t("common.totalCost")}</span>
          {labelMeta != null && <span className="p-spend__labelmeta">{labelMeta}</span>}
        </div>
        <div className="p-spend__value num" title={value}>
          {symbol && <span className="p-spend__cur">{symbol}</span>}
          {num}
        </div>
        {sub != null && <div className="p-spend__sub">{sub}</div>}
      </div>
      <MetricsBar metrics={metrics} />
    </section>
  );
}

/** 当前时间范围的文字（自定义 =「{from} → {to}」，其余走 range.* 词典键）。
 *  算法照 StatsPanel 的 summaryRangeLabel；任务 4、5 也要用。 */
export function useRangeLabel(): string {
  const { t } = useI18n();
  const { preset, custom } = useDataCache();
  return preset === "custom"
    ? `${custom.from} → ${custom.to}`
    : t(
        preset === "today"
          ? "range.today"
          : preset === "1d"
            ? "range.24h"
            : preset === "7d"
              ? "range.7d"
              : "range.30d"
      );
}

// ============================================================
// 单行卡 InlineCard（当前模型 / 「其他账号」入口等）
// ============================================================

export interface InlineCardProps {
  /** 左侧标签（不收缩） */
  label: string;
  /** 中间偏右的值；quiet = 次要色（如「1 条」） */
  value?: ReactNode;
  quiet?: boolean;
  /** 值后面的灰色小字，如「4 分钟前」 */
  meta?: ReactNode;
  /** 最右边的操作区（箭头、图标按钮、文字按钮） */
  end?: ReactNode;
  /** 传了整张卡就是按钮（可展开的那一行） */
  onClick?: () => void;
  /** 可展开时：true 箭头朝上（仅按钮态使用） */
  expanded?: boolean;
  /** 按钮态的 aria-label（展开 / 收起文案） */
  ariaLabel?: string;
  className?: string;
}

/** 单行卡（设计稿 .inline）：标签弱化不收缩、值 13.5px/600 单行省略、
 *  meta 灰色小字、end 靠右。有 onClick 时渲染为 div[role=button]（悬停底色
 *  浅一档）——不用 <button>：end 槽里可能放「其他账号」的刷新 <button>，
 *  button 嵌 button 是不合法 HTML，键盘操作也会连带触发展开 / 收起。
 *  值 / meta / end 包进尾部容器 .p-inline__tail（10A 第 3 条）：空间不够时
 *  先让 meta（和按钮组）折到容器第二行靠右，值保持完整；窄到值自己一行都
 *  放不下时值才收缩省略。 */
export function InlineCard({
  label,
  value,
  quiet,
  meta,
  end,
  onClick,
  expanded,
  ariaLabel,
  className,
}: InlineCardProps): JSX.Element {
  const inner = (
    <>
      <span className="p-inline__label" title={label}>
        {label}
      </span>
      {(value != null && value !== "") || meta != null || end != null ? (
        <span className="p-inline__tail">
          {value != null && value !== "" && (
            <span
              className={`p-inline__value${quiet ? " p-inline__value--quiet" : ""}`}
              title={typeof value === "string" ? value : undefined}
            >
              {value}
            </span>
          )}
          {meta != null && <span className="p-inline__meta num">{meta}</span>}
          {end != null && <span className="p-inline__end">{end}</span>}
        </span>
      ) : null}
    </>
  );
  if (onClick) {
    return (
      <div
        className={`p-inline p-inline--btn p-inline--push${className ? ` ${className}` : ""}`}
        role="button"
        tabIndex={0}
        onClick={onClick}
        onKeyDown={(e) => {
          // 事件目标是内层真按钮（如「其他账号」的刷新钮）时由它自己处理，
          // 不再触发展开 / 收起
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onClick();
          }
        }}
        aria-expanded={expanded}
        aria-label={ariaLabel}
      >
        {inner}
      </div>
    );
  }
  return (
    <div className={`p-inline p-inline--push${className ? ` ${className}` : ""}`}>
      {inner}
    </div>
  );
}

/** 展开收起箭头（InlineCard 的 end 里用；expanded 时朝上） */
export function InlineArrow({ expanded }: { expanded?: boolean }) {
  return (
    <span
      className={`p-inline__arrow${expanded ? " p-inline__arrow--open" : ""}`}
      aria-hidden
    >
      {ICON_ARROW}
    </span>
  );
}

/** 「其他账号」单行卡里的手动刷新图标按钮（与旧 toolbar-btn 同一动作口径）。
 *  真 <button type="button">（10A 第 3 条）：外层单行卡已是 div[role=button]，
 *  嵌套可交互元素必须是真的 button；阻止冒泡避免连带触发外层展开 / 收起 */
export function InlineRefreshButton({
  onClick,
  disabled,
  title,
}: {
  onClick: () => void;
  disabled?: boolean;
  title: string;
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onClick();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.stopPropagation();
          if (!disabled) onClick();
        }
      }}
      className={`p-inline__refresh${disabled ? " is-disabled" : ""}`}
      title={title}
      aria-label={title}
      aria-disabled={disabled || undefined}
    >
      {ICON_REFRESH}
    </button>
  );
}

// ============================================================
// Token 构成卡 TokenStackCard
// ============================================================

export interface TokenStackSegment {
  key: string;
  label: string;
  tokens: number;
  /** 段序号（0–3），决定分段条与图例圆点的固定配色（见 .p-stack i:nth-child） */
  tone: 0 | 1 | 2 | 3;
}

/** Token 构成卡（设计稿 .stack / .stack-legend）：标题 + 8px 分段堆叠条
 *  （tokens<=0 的段不画，段间 2px 缝）+ 三列图例。各段宽度由组件按 tokens
 *  合计归一化，合计为 0 画一条空轨道。 */
export function TokenStackCard({
  segments,
  className,
}: {
  segments: TokenStackSegment[];
  className?: string;
}): JSX.Element {
  const { t } = useI18n();
  const total = segments.reduce((s, x) => s + Math.max(x.tokens, 0), 0);
  const shown = segments.filter((s) => s.tokens > 0);
  return (
    <section className={`p-card--frame p-stackcard${className ? ` ${className}` : ""}`}>
      <div className="p-stackcard__head">{t("common.tokenComposition")}</div>
      <div className="p-stack">
        {total > 0 &&
          shown.map((s) => (
            <i
              key={s.key}
              style={{ width: `${(Math.max(s.tokens, 0) / total) * 100}%` }}
            />
          ))}
      </div>
      <div className="p-stack__legend">
        {shown.map((s) => (
          <span key={s.key}>
            <i className="p-stack__dot" aria-hidden />
            <span className="p-stack__name">{s.label}</span>
            <b className="num" title={s.tokens.toLocaleString()}>
              {formatTokens(s.tokens)}
            </b>
          </span>
        ))}
      </div>
    </section>
  );
}

// ============================================================
// Token 构成四段 / 当前模型相对时间（共用纯函数，任务 5 抽出）
// ============================================================

/** Token 构成四段（TokenStackCard 的 segments 输入）。口径与旧「输入 / 缓存 /
 *  输出」三行占比不同：这里是真正的构成（四段合计 = total）——输入 = input
 *  （included 口径 input 已含缓存读，扣除 cache_read 才是真实新输入）；
 *  缓存 = cache_read + cache_write；输出 = output − reasoning；推理 =
 *  reasoning（为 0 不出段）。宽度由 TokenStackCard 按四段合计归一化。
 *  AgentUsagePanel（Codex / Claude 等六来源）与 Z.ai 页共用，t 由调用方传
 *  （useI18n().t），保持本函数为纯函数。 */
export function tokenStackSegments(
  overall: OverallStat,
  cacheRateMode: "included" | "separate",
  t: TFn
): TokenStackSegment[] {
  const inputTokens =
    cacheRateMode === "included"
      ? Math.max(0, overall.input_tokens - overall.cache_read_tokens)
      : overall.input_tokens;
  const cacheTokens = overall.cache_read_tokens + overall.cache_write_tokens;
  const outputTokens = Math.max(0, overall.output_tokens - overall.reasoning_tokens);
  return [
    { key: "input", label: t("common.input"), tokens: inputTokens, tone: 0 },
    { key: "cache", label: t("common.cache"), tokens: cacheTokens, tone: 1 },
    { key: "output", label: t("common.output"), tokens: outputTokens, tone: 2 },
    ...(overall.reasoning_tokens > 0
      ? [
          {
            key: "reasoning",
            label: t("common.reasoning"),
            tokens: overall.reasoning_tokens,
            tone: 3 as const,
          },
        ]
      : []),
  ];
}

/** 当前模型的相对时间文案（与改版前 CurrentModelBar / AgentUsagePanel 同口径：
 *  刚刚 / N 分钟前 / N 小时前 / N 天前，更久回落到日期）。AgentUsagePanel
 *  维持自己的内联实现不动，Z.ai 页与 Cursor 页共用本函数。 */
export function modelWhenText(
  model: { last_used_ms: number },
  t: TFn,
  now: number
): string {
  const min = Math.floor(Math.max(0, now - model.last_used_ms) / 60_000);
  return min < 1
    ? t("common.justNow")
    : min < 60
      ? t("common.minutesAgo", { n: min })
      : min < 1440
        ? t("common.hoursAgo", { n: Math.floor(min / 60) })
        : min < 43200
          ? t("common.daysAgo", { n: Math.floor(min / 1440) })
          : dateStr(model.last_used_ms);
}

// ============================================================
// 模型用量行 ModelRows
// ============================================================

export interface ModelRowItem {
  key: string;
  /** 显示名（已 displayModelName） */
  name: string;
  /** 悬浮提示（完整 id、被合并的写法） */
  title?: string;
  /** 来源色圆点（汇总页多来源混排时用；单来源页不传） */
  sourceDot?: string;
  sourceLabel?: string;
  /** 无价格等提醒：传了就在名字后面画琥珀色小胶囊（文字 ⚠，title 是原因） */
  warn?: string;
  /** 名字下面一行，如「请求 1,204 · Token 160.1K」 */
  sub: string;
  /** 右上角金额；没有价格时传「—」并设 costMuted */
  cost: string;
  costMuted?: boolean;
  /** 右下角速度，如「≈59.4 t/s」；不传 / null 不占位（传 "—" 显示占位破折号） */
  speed?: string | null;
}

/** 模型用量行（设计稿 .row 模型行版）：名（13px/600，可带来源点 / ⚠ 胶囊）
 *  + sub 灰字 + 右侧金额 / 速度；行间 1px 分隔线（第一行上方不画）。 */
export function ModelRows({
  rows,
  className,
}: {
  rows: ModelRowItem[];
  className?: string;
}): JSX.Element {
  return (
    <div className={`p-mrows${className ? ` ${className}` : ""}`}>
      {rows.map((r) => (
        <div key={r.key} className="p-mrow">
          <div className="p-mrow__main">
            <div className="p-mrow__name">
              {r.sourceDot && (
                <span
                  className="p-mrow__srcdot"
                  style={{ background: r.sourceDot }}
                  title={r.sourceLabel}
                  aria-hidden
                />
              )}
              <span className="p-mrow__nametext" title={r.title}>
                {r.name}
              </span>
              {r.warn && (
                <span className="p-chip p-chip--warn" title={r.warn}>
                  ⚠
                </span>
              )}
            </div>
            <div className="p-mrow__sub">{r.sub}</div>
          </div>
          <div className="p-mrow__end">
            <div className={`p-mrow__cost num${r.costMuted ? " p-mrow__cost--muted" : ""}`}>
              {r.cost}
            </div>
            {r.speed != null && r.speed !== "" && (
              <div className="p-mrow__speed num">{r.speed}</div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

// ============================================================
// 页内标题行 PageHead / 卡头 CardHead
// ============================================================

export interface PageHeadProps {
  title: string;
  /** 16px 品牌块 */
  tile?: { brand: BrandIconName; color: string };
  /** 标题后的胶囊等 */
  chips?: ReactNode;
  /** 右侧操作区（图标按钮 / 灰色小字） */
  end?: ReactNode;
  className?: string;
}

/** 页内标题行（任务 5 / 6 要用）：16px 品牌块 + 标题（13px/600 单行省略）
 *  + 胶囊 + 右侧操作区，高约 30px。 */
export function PageHead({ title, tile, chips, end, className }: PageHeadProps): JSX.Element {
  return (
    <div className={`p-pagehead${className ? ` ${className}` : ""}`}>
      {tile && <BrandTile brand={tile.brand} color={tile.color} size={16} />}
      <span className="p-pagehead__title" title={title}>
        {title}
      </span>
      {chips}
      {end != null && <span className="p-pagehead__end">{end}</span>}
    </div>
  );
}

export interface CardHeadProps {
  title: string;
  /** 标题后的胶囊 */
  tag?: ReactNode;
  /** 右侧操作区（排序切换等） */
  end?: ReactNode;
  className?: string;
}

/** 卡头（设计稿 .card-head）：给「模型用量」这类卡片用；
 *  SectionCard 已经够用的地方继续用 SectionCard。 */
export function CardHead({ title, tag, end, className }: CardHeadProps): JSX.Element {
  return (
    <div className={`p-cardhead${className ? ` ${className}` : ""}`}>
      <span className="p-cardhead__title" title={title}>
        {title}
      </span>
      {tag != null && <span className="p-chip">{tag}</span>}
      {end != null && <span className="p-cardhead__end">{end}</span>}
    </div>
  );
}
