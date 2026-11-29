import { useState } from "react";
import type { ReactNode } from "react";
import type { Currency, CurrentModel, SpeedQuality, TrendPoint } from "./types";
import { formatCost, formatMs, formatTps, formatTokens, dateStr } from "./format";
import { displayModelName } from "./modelName";
import { useI18n } from "./i18n";
import { CardFrame, type CardFrameRef } from "./cardFrame";

// ============================================================
// 额度剩余渐变色：所有额度进度条统一按「剩余百分比」着色。
// 分档：>80% 绿、30-80% 黄、<30% 红；档内随剩余连续渐变
// （剩余越低颜色越深，如 <10% 时明显更红）。边界色连续无跳变。
// ============================================================

/** 插值锚点：[剩余%, 色相, 饱和度, 亮度]。色相用 -10 等价 350，避免跨 360 插值走反方向。
 *  饱和度控制在 55~70：与界面低饱和毛玻璃风格协调，避免高饱和纯色扎眼 */
const REMAINING_STOPS: [number, number, number, number][] = [
  [0, -2, 66, 41], // 砖红（额度耗尽）
  [30, 24, 70, 50], // 柔橙（红/黄边界）
  [80, 48, 68, 46], // 暖黄（黄/绿边界，色相偏暖降低荧光感）
  [100, 152, 56, 40], // 灰绿（额度充裕）
];

/** 剩余百分比 → 基色 HSL（分段线性插值） */
function remainingHsl(remaining: number): [number, number, number] {
  const r = Math.min(Math.max(remaining, 0), 100);
  for (let i = 0; i < REMAINING_STOPS.length - 1; i++) {
    const [r0, h0, s0, l0] = REMAINING_STOPS[i];
    const [r1, h1, s1, l1] = REMAINING_STOPS[i + 1];
    if (r <= r1) {
      const t = (r - r0) / (r1 - r0);
      const h = (((h0 + (h1 - h0) * t) % 360) + 360) % 360;
      return [h, s0 + (s1 - s0) * t, l0 + (l1 - l0) * t];
    }
  }
  const [, h, s, l] = REMAINING_STOPS[REMAINING_STOPS.length - 1];
  return [h, s, l];
}

/** 剩余百分比 → 进度条填充渐变（左深右浅，基色随剩余分段渐变） */
export function remainingGradient(remaining: number): string {
  const [h, s, l] = remainingHsl(remaining);
  // 右端仅提亮 6 个点、封顶 52：保留立体感但不发荧光
  return `linear-gradient(90deg, hsl(${h}, ${s}%, ${l}%), hsl(${h}, ${s}%, ${Math.min(l + 6, 52)}%))`;
}

/** 剩余百分比 → 文字颜色（同基色但压暗 10 个亮度点：
 *  小号数字（9~11px）需要更高对比度，条可以浅、文字要深） */
export function remainingTextColor(remaining: number): string {
  const [h, s, l] = remainingHsl(remaining);
  return `hsl(${h}, ${s}%, ${Math.max(l - 10, 28)}%)`;
}

/** 剩余百分比 → 暗底强调色：同一套剩余色相，亮度整体抬到 58–68%，
 *  供额度驾驶舱的深色仪表盘（圆形仪表 / 深色控制台大号数字）使用；
 *  亮色卡片仍用 remainingTextColor（压暗以保住小字对比度）。 */
export function remainingAccentColor(remaining: number): string {
  const [h, s, l] = remainingHsl(remaining);
  return `hsl(${h}, ${Math.min(s, 82)}%, ${Math.min(Math.max(l + 18, 58), 68)}%)`;
}

// ============================================================
// 额度三档色（悬浮面板改版）：进度条 / 环填充与百分比文字按「剩余百分比」
// 取设计稿的三档纯色。阈值同主窗口额度驾驶舱 riskOf（>50 充足、
// 20–50 偏低、≤20 告急）。入参越界先钳到 0–100，NaN 按 0（告急）处理。
// 返回 CSS 变量字符串，亮暗主题靠 index.css 的令牌自动翻转。
// ============================================================

/** 额度三档：剩余 > 50% 充足、20%–50% 偏低、≤ 20% 告急 */
export type QuotaTone = "ok" | "warn" | "danger";

/** 剩余百分比 → 三档档位（NaN 视为 0，显示为告急） */
export function quotaTone(remaining: number): QuotaTone {
  const r = Number.isFinite(remaining)
    ? Math.min(Math.max(remaining, 0), 100)
    : 0;
  if (r <= 20) return "danger";
  if (r <= 50) return "warn";
  return "ok";
}

/** 进度条 / 环的填充色（CSS 变量字符串，亮暗主题自动翻转） */
export function quotaFillColor(remaining: number): string {
  const tone = quotaTone(remaining);
  if (tone === "danger") return "var(--p-danger)";
  if (tone === "warn") return "var(--p-warn)";
  return "var(--p-accent)";
}

/** 百分比数字的颜色（偏低一档用更深的文字色，保证小字对比度） */
export function quotaTextColor(remaining: number): string {
  const tone = quotaTone(remaining);
  if (tone === "danger") return "var(--p-danger)";
  if (tone === "warn") return "var(--p-warn-text)";
  return "var(--p-accent)";
}

/** 通用进度条 */
export function ProgressBar({
  pct,
  color = "bg-sky-500",
  gradient,
  track = "bg-slate-900/10",
  height = "h-1.5",
}: {
  pct: number;
  color?: string;
  /** CSS background 渐变（额度剩余条用，优先于 color） */
  gradient?: string;
  track?: string;
  height?: string;
}) {
  return (
    <div className={`flex-1 ${height} rounded-full overflow-hidden ${track}`}>
      <div
        className={`h-full rounded-full ${gradient ? "" : color} transition-all duration-500`}
        style={{
          width: `${Math.min(Math.max(pct * 100, 0), 100)}%`,
          ...(gradient ? { background: gradient } : null),
        }}
      />
    </div>
  );
}

/** 三栏指标卡片 */
export function Metric({
  label,
  value,
  accent,
  title,
}: {
  label: string;
  value: string;
  accent?: string;
  /** 悬浮提示（如速度卡展示最快值） */
  title?: string;
}) {
  return (
    <div className="p-stat" title={title}>
      {/* 标签与数值均单行截断：260px 窄窗 + 1.25 字号档下值（如「≈ 99.9 t/s」）
          在空格处折行会顶破卡片；截断后的完整值由 title 悬浮兜底 */}
      <div className="p-stat__label truncate">{label}</div>
      <div
        className={`p-stat__value num truncate ${accent ?? ""}`}
        title={value}
      >
        {value}
      </div>
    </div>
  );
}

/** 明细行（带占比条） */
export function DetailRow({
  label,
  value,
  pct,
  color,
}: {
  label: string;
  value: string;
  pct: number;
  color: string;
}) {
  return (
    <div className="p-detail">
      {/* 标签/数值列固定宽 + 单行截断，完整文本由 title 悬浮兜底 */}
      <span className="p-detail__label" title={label}>
        {label}
      </span>
      <div className="p-detail__track">
        <div
          className={`p-detail__fill ${color}`}
          style={{ width: `${Math.min(pct * 100, 100)}%` }}
        />
      </div>
      <span className="p-detail__value num" title={value}>
        {value}
      </span>
    </div>
  );
}

/** 速度/首字延迟指标卡行。仅数据源带耗时（ZCode/Claude/Kimi）时 overall 上有值，
 *  无值返回 null（Codex/Cursor 面板自动不渲染，不出现空卡片）。
 *  - request_average 口径（仅请求总耗时，如 Claude/Kimi）：数值带 ≈ 前缀；
 *  - mergedRemote（设备筛选含远端合并）时速度只代表本机，标签写
 *    「本机平均速度」，语义直接可见、不依赖悬浮；
 *  - max_tps 以「单请求最快」卡片直接可见（不再只藏 title），单位统一 t/s。 */
export function SpeedMetricsGrid({
  overall,
  mergedRemote,
}: {
  overall: {
    avg_tps?: number | null;
    max_tps?: number | null;
    avg_ttft_ms?: number | null;
    speedQuality?: SpeedQuality | null;
  };
  /** 当前 stats 是否合并了远端设备数据（速度字段仍只来自本机） */
  mergedRemote?: boolean;
}) {
  const { t } = useI18n();
  const hasTps = overall.avg_tps != null && Number.isFinite(overall.avg_tps);
  const hasMax = overall.max_tps != null && Number.isFinite(overall.max_tps);
  const hasTtft = overall.avg_ttft_ms != null && Number.isFinite(overall.avg_ttft_ms);
  if (!hasTps && !hasMax && !hasTtft) return null;
  const approx = overall.speedQuality === "request_average";
  const approxPrefix = approx ? "≈" : "";
  const speedLabel = mergedRemote
    ? t("common.avgSpeedLocal")
    : t("common.avgSpeed");
  const cards: { label: string; value: string; accent?: string }[] = [];
  if (hasTps) {
    cards.push({
      label: speedLabel,
      value: `${approxPrefix}${formatTps(overall.avg_tps!)}\u00A0t/s`,
      accent: "text-sky-700",
    });
  }
  if (hasMax) {
    cards.push({
      label: t("common.fastestRequest"),
      value: `${approxPrefix}${formatTps(overall.max_tps!)}\u00A0t/s`,
      accent: "text-sky-700/80",
    });
  }
  if (hasTtft) {
    cards.push({
      label: t("common.ttft"),
      value: formatMs(overall.avg_ttft_ms!),
      accent: "text-sky-700",
    });
  }
  const cols =
    cards.length >= 3 ? "grid-cols-3" : cards.length === 2 ? "grid-cols-2" : "grid-cols-1";
  return (
    <div className={`grid ${cols} gap-1.5`}>
      {cards.map((c) => (
        <Metric key={c.label} label={c.label} value={c.value} accent={c.accent} />
      ))}
    </div>
  );
}

/** 当前模型条：最近使用的模型 + 相对时间（null 不渲染） */
export function CurrentModelBar({ model }: { model?: CurrentModel | null }) {
  const { t } = useI18n();
  if (!model) return null;
  // 相对时间：刚刚 / N分钟前 / N小时前 / N天前，超 30 天回退日期
  const min = Math.floor(Math.max(0, Date.now() - model.last_used_ms) / 60_000);
  const rel =
    min < 1
      ? t("common.justNow")
      : min < 60
        ? t("common.minutesAgo", { n: min })
        : min < 1440
          ? t("common.hoursAgo", { n: Math.floor(min / 60) })
          : min < 43200
            ? t("common.daysAgo", { n: Math.floor(min / 1440) })
            : dateStr(model.last_used_ms);
  return (
    <div className="p-inline">
      <span className="p-inline__label">{t("common.currentModel")}</span>
      <span className="p-inline__value" title={model.model_id}>
        {displayModelName(model.model_id)}
      </span>
      <span className="p-inline__meta num">{rel}</span>
    </div>
  );
}

/** 趋势图指标：花费 / Token / 请求（报告页三选，其余页面默认前两者） */
export type TrendMetric = "cost" | "token" | "requests";

/** 趋势图：迷你柱状图 + 最新桶环比 + 指标切换（按钮组由 metrics 决定）。
 *  粒度跟随所选时间范围：今日/24h 按小时，更长范围按日。 */
export function TrendChart<M extends TrendMetric>({
  points,
  bucket,
  currency,
  metric,
  metrics,
  onMetricChange,
  showMetricToggle = true,
  fill = false,
  card,
  cardSummary,
}: {
  points: TrendPoint[];
  bucket: "hour" | "day";
  currency: Currency;
  metric: M;
  /** 可选：切换按钮组渲染哪些指标；不传则保持默认花费/Token 两选 */
  metrics?: M[];
  onMetricChange?: (m: M) => void;
  showMetricToggle?: boolean;
  /** 撑满父级剩余高度（汇总页用，避免柱图下方大块留白） */
  fill?: boolean;
  /** 接管卡片外框（高度 / 折叠 / 摘要），不传保持原有纯展示卡片 */
  card?: CardFrameRef;
  cardSummary?: ReactNode;
}) {
  const { t } = useI18n();
  const metricOptions: M[] = metrics ?? (["cost", "token"] as M[]);

  // 取每根柱子的数值（跟随当前指标：请求 / 花费 / Token）
  const valueOf = (d: TrendPoint): number =>
    metric === "cost"
      ? currency === "cny"
        ? d.cost_cny
        : d.cost_usd
      : metric === "token"
        ? d.total_tokens
        : d.requests;
  const values = points.map(valueOf);
  const maxValue = Math.max(...values, 1); // 至少为 1，避免除 0

  // 最新桶 vs 上一桶 环比（跟随当前指标比较）
  const last = points[points.length - 1];
  const prev = points[points.length - 2];
  const lastValue = last ? valueOf(last) : 0;
  const prevValue = prev ? valueOf(prev) : 0;
  let deltaText: string | null = null;
  // deltaKind：flat/new 用词典文案（灰底），pct 为涨跌百分比（红/绿底）
  let deltaKind: "flat" | "new" | "pct" = "pct";
  let deltaUp = false;
  if (last && prev) {
    if (prevValue > 0) {
      const pct = ((lastValue - prevValue) / prevValue) * 100;
      if (Math.abs(pct) < 0.5) {
        deltaKind = "flat";
        deltaText = t("common.trendFlat");
      } else {
        deltaUp = pct > 0;
        deltaText = `${deltaUp ? "↑" : "↓"}${Math.abs(pct).toFixed(0)}%`;
      }
    } else if (lastValue > 0) {
      deltaKind = "new";
      deltaText = t("common.trendNew");
    }
  }

  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const isHour = bucket === "hour";
  const n = points.length;
  // 间距：柱子越多越收紧。日桶 30 天/大跨度可达 30+ 根。
  const barGap = n > 20 ? "gap-px" : n > 10 ? "gap-0.5" : "gap-1";
  // 标签步长：目标约显示 6~8 个标签，避免文字重叠。
  // n<=8 全显示；否则向上取整到合适的步长。
  const labelStep =
    n <= 8 ? 1 : Math.max(2, Math.ceil(n / 7));
  // 实际渲染的刻度下标：先按步进取首/尾与阶梯位，再从右往左剔掉与右侧标签
  // 过近的（间距 < 图宽 11%，约一个 "00:00" 的宽度）——否则末段两个标签叠字。
  const labelIdx: number[] = [];
  for (let i = 0; i < n; i++) {
    const farFromLast = n - 1 - i >= Math.max(1, Math.ceil(labelStep / 2));
    if (i === 0 || i === n - 1 || (i % labelStep === 0 && farFromLast)) {
      labelIdx.push(i);
    }
  }
  const shownLabels: number[] = [];
  for (let k = labelIdx.length - 1; k >= 0; k--) {
    const i = labelIdx[k];
    const right = shownLabels[0];
    if (right == null || (right - i) / Math.max(1, n - 1) >= 0.11) {
      shownLabels.unshift(i);
    }
  }

  const fillHeight = fill || card != null;

  /** 标题行：指标切换 + 卡片外框注入的折叠 / 复位按钮 */
  const titleRow = (controls?: ReactNode) => (
    <div className="flex items-center justify-between gap-1 mb-2 shrink-0">
      <div className="flex items-center gap-1.5 min-w-0">
        <div className="section-title">
          <span>{t("common.usageTrend")}</span>
        </div>
        {deltaText && (
          <span
            className={`num text-[8.5px] font-semibold px-1.5 py-px rounded-full ${
              deltaKind !== "pct"
                ? "text-slate-600 bg-slate-900/6"
                : deltaUp
                  ? "text-rose-600 bg-rose-500/10"
                  : "text-emerald-600 bg-emerald-500/10"
            }`}
            title={isHour ? t("common.trendVsHour") : t("common.trendVsDay")}
          >
            {deltaText}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1 shrink-0">
        {/* 指标切换：按钮组按 metrics 渲染 */}
        {showMetricToggle && onMetricChange && (
          <div className="p-sort">
            {metricOptions.map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={metric === m}
                onClick={() => onMetricChange(m)}
                className="p-sort__item"
              >
                {m === "cost"
                  ? t("common.cost")
                  : m === "token"
                    ? "Token"
                    : t("common.requests")}
              </button>
            ))}
          </div>
        )}
        {controls}
      </div>
    </div>
  );

  const chartBody = (
    <>
      {/* 柱状图：可调高度时 flex-1 撑满，绘图区跟着变高而不是只加空白 */}
      <div
        className={`flex items-end ${barGap} relative ${
          fillHeight ? "flex-1 min-h-16" : "h-16"
        }`}
      >
        {points.map((d, i) => {
          const v = values[i];
          const h = maxValue > 0 ? (v / maxValue) * 100 : 0;
          const isLast = i === points.length - 1;
          const isHover = hoverIdx === i;
          return (
            <div
              key={d.label}
              className="flex-1 h-full flex items-end justify-center relative min-w-0"
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
            >
              {/* tooltip：深底浅字写死色值——暗色下 slate 变量整体反转，
                  bg-slate-900/90 会翻成浅底，与 text-white 叠成看不见的白字，
                  故与报告页热力图 tooltip 同款：固定深底 + 固定浅字 */}
              {isHover && (
                <div className="absolute bottom-full mb-1 left-1/2 -translate-x-1/2 z-10 whitespace-nowrap rounded-lg bg-[rgba(10,12,20,0.88)] text-[#e5eaf0] px-2 py-1.5 text-[9px] leading-tight pointer-events-none shadow-lg">
                  <div className="num font-medium">{d.label}</div>
                  <div className="num">
                    {formatCost(
                      currency === "cny" ? d.cost_cny : d.cost_usd,
                      currency
                    )}
                  </div>
                  <div className="num opacity-70">
                    {formatTokens(d.total_tokens)}
                  </div>
                  <div className="num opacity-70">
                    {d.requests.toLocaleString()} {t("common.requests")}
                  </div>
                </div>
              )}
              <div
                className={`w-full ${
                  isLast
                    ? "p-bar p-bar--last"
                    : isHover
                      ? "p-bar p-bar--hover"
                      : "p-bar"
                }`}
                style={{
                  height: `${Math.max(h, v > 0 ? 4 : 0)}%`,
                  maxWidth: n <= 7 ? "16px" : undefined,
                }}
              />
            </div>
          );
        })}
      </div>

      {/* 标签：按柱位百分比绝对定位，而不是「每根柱一个 flex-1 格子」——
          格子宽 = 图宽/N，13 个小时桶时只有 ~14px，标签（"12:00" 约 24px）
          会被裁成「12:0(」。隔 labelStep 显示一个、首尾必显，绝对定位让
          标签可以越过自己那一格居中，也不会彼此挤压变形。 */}
      <div className="relative mt-1 h-3 shrink-0">
        {shownLabels.map((i) => {
          const d = points[i];
          const isFirst = i === 0;
          const isLast = i === n - 1;
          const left = n > 1 ? (i / (n - 1)) * 100 : 0;
          return (
            <span
              key={d.label}
              className={`p-chart-label absolute top-0 ${
                isLast ? "p-chart-label--last" : ""
              }`}
              style={{
                left: `${left}%`,
                transform: isFirst
                  ? "none"
                  : isLast
                    ? "translateX(-100%)"
                    : "translateX(-50%)",
              }}
            >
              {d.label}
            </span>
          );
        })}
      </div>
    </>
  );

  if (card) {
    return (
      <CardFrame
        frame={card}
        className="p-card--frame px-3 pt-2.5 pb-2"
        bodyClassName="flex flex-col"
        summary={cardSummary}
        head={titleRow}
      >
        {chartBody}
      </CardFrame>
    );
  }

  return (
    <div
      className={`p-card--frame px-3 pt-2.5 pb-2 ${
        fill ? "flex-1 min-h-0 flex flex-col" : ""
      }`}
    >
      {titleRow()}
      {chartBody}
    </div>
  );
}
