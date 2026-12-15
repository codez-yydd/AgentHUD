import { usesLoginPeriod } from "../../agentQuota";
/**
 * 仪表阵列中的单张系列卡（一个账号 / 凭证）：品牌徽标 + 套餐 + 各额度窗口
 * 的圆形仪表 + 重置倒计时 + 主窗口 90 天迷你曲线。
 *
 * 口径：仪表与曲线都是剩余 %（= 100 − 已用）。弧线 / 走势线按风险档位
 * 着色（quota/tone.ts 三档语义色），并把风险标签放在迷你曲线标题行，
 * 颜色之外还有文字兜底。
 */
import { useMemo } from "react";
import type { CSSProperties } from "react";
import { BrandIcon } from "../../BrandIcon";
import {
  quotaPercentText,
  formatCodexPlan,
  formatCost,
  formatResetStamp,
  levelLabel,
} from "../../format";
import type { TFn } from "../../i18n";
import { useResetDisplay } from "../../resetDisplay";
import { QuotaDial } from "./QuotaDial";
import {
  countdownCore,
  formatDateTime,
  platformBalanceText,
  riskLabel,
  timeAgo,
  windowLabel,
} from "./format";
import {
  currentGrokMonthlyOf,
  currentRowsInOrderOf,
  decimateRemainingPoints,
  latestSampleAtOf,
  primaryWindowOf,
  remainingPointsOf,
  riskOf,
  sourceBrandOf,
  sourceColorOf,
  worstRemainingOf,
  type CockpitSeries,
  type RemainingPoint,
} from "./model";
import { quotaTone } from "./tone";

/** 系列卡里的仪表尺寸：窗口越少表盘越大；4 个以上允许换行 */
function dialSizeOf(windowCount: number): number {
  if (windowCount <= 1) return 96;
  if (windowCount === 2) return 84;
  if (windowCount === 3) return 68;
  return 58;
}

/** 迷你剩余曲线：无坐标轴、无交互，只表达 90 天走势与当前值（1.5px 线） */
function Sparkline({ points, tone }: { points: RemainingPoint[]; tone: string }) {
  if (points.length < 2) {
    return <div className="db-qc-spark db-qc-spark--empty" aria-hidden />;
  }
  const W = 100;
  const H = 26;
  const PAD = 1.5;
  const from = points[0].ts;
  const to = points[points.length - 1].ts;
  const span = Math.max(1, to - from);
  const xOf = (ts: number) => PAD + ((ts - from) / span) * (W - PAD * 2);
  const yOf = (pct: number) =>
    PAD + (1 - Math.min(Math.max(pct, 0), 100) / 100) * (H - PAD * 2);

  const line = points
    .map(
      (point, index) =>
        `${index === 0 ? "M" : "L"}${xOf(point.ts).toFixed(2)} ${yOf(
          point.remaining
        ).toFixed(2)}`
    )
    .join(" ");

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      className="db-qc-spark"
      aria-hidden
    >
      <path
        d={line}
        fill="none"
        stroke={tone}
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

export function InstrumentCard({
  series,
  nowMs,
  t,
}: {
  series: CockpitSeries;
  nowMs: number;
  t: TFn;
}) {
  const rows = currentRowsInOrderOf(series, nowMs);
  const monthly = currentGrokMonthlyOf(series, nowMs);
  const balance = series.platformBalance;
  const worst = worstRemainingOf(series, nowMs);
  const risk = worst == null ? null : riskOf(worst);
  const primaryKey = primaryWindowOf(series);
  /** 重置时间展示偏好（设置页「重置时间展示」）：与面板额度行同一套三态 */
  const resetDisplay = useResetDisplay();
  // 曲线数据按 series 身份缓存：页面每 30s 只更新 nowMs，不该为此重新映射
  // 整个 90 天采样序列（可能上万点 × 每张卡）
  const primaryPoints = useMemo(
    () => remainingPointsOf(series, primaryKey),
    [series, primaryKey]
  );
  // 迷你曲线最多画 96 个点：避免 90 天全量采样撑大 SVG
  const sparkPoints = useMemo(
    () => decimateRemainingPoints(primaryPoints, 96),
    [primaryPoints]
  );
  const primaryLatest = primaryPoints[primaryPoints.length - 1]?.remaining ?? worst;
  const latestAt = latestSampleAtOf(series);
  // 超过 24h 未采样的卡在页头元信息里转琥珀色并标注「数据较旧」：
  // 仪表读数仍然照常展示，但用户不该把陈旧读数当成实时状态
  const stale = latestAt != null && nowMs - latestAt > 24 * 60 * 60 * 1000;
  const size = dialSizeOf(rows.length);
  const planLabel = series.source === "codex" ? formatCodexPlan(series.plan) : series.plan;
  const plan = planLabel
    ? series.source === "zai"
      ? levelLabel(planLabel)
      : planLabel.charAt(0).toUpperCase() + planLabel.slice(1)
    : null;
  const sourceColor = sourceColorOf(series.source);

  return (
    <article
      className={`db-qc-instrument${risk ? ` db-qc-instrument--${risk}` : ""}`}
      style={{ "--qc-source": sourceColor } as CSSProperties}
    >
      <header className="db-qc-instrument__head">
        <span className="db-qc-instrument__brand" style={{ color: sourceColor }}>
          <BrandIcon brand={sourceBrandOf(series.source)} className="h-4 w-4" />
        </span>
        <div className="db-qc-instrument__titles">
          <h3 className="db-qc-instrument__title" title={series.label}>
            {series.displayName}
          </h3>
          <span
            className={`db-qc-instrument__meta ${
              stale ? "db-qc-instrument__meta--stale" : ""
            }`}
            title={latestAt != null ? formatDateTime(latestAt) : undefined}
          >
            {t("dashboard.quota.updatedAgo", {
              time: timeAgo(t, latestAt, nowMs),
            })}
            {stale ? ` · ${t("dashboard.quota.staleData")}` : ""}
          </span>
        </div>
        {plan && <span className="db-qc-plan">{plan}</span>}
        {series.opencodeOrigin && (
          <span className="db-qc-plan">
            {t(
              series.opencodeOrigin === "local"
                ? "summary.opencodeEstimated"
                : "summary.opencodeOfficial"
            )}
          </span>
        )}
      </header>

      {series.opencodeOrigin === "local" && (
        <p className="db-qc-platform-balance__warning">
          {t("summary.opencodeLocalRisk")}
        </p>
      )}

      {monthly && (
        <div className="db-qc-grok-monthly">
          <span className="db-qc-grok-monthly__used num">
            {t("dashboard.quota.grokMonthlyUsed", {
              amount: formatCost(monthly.usedUsd, "usd"),
            })}
          </span>
        </div>
      )}
      {balance && (
        <div className="db-qc-grok-monthly db-qc-platform-balance">
          <span className="db-qc-grok-monthly__used num">
            {t("dashboard.quota.platformBalance", {
              amount: platformBalanceText(balance.amount, balance.currency),
            })}
          </span>
        </div>
      )}
      {balance?.apiUnavailable && (
        <p className="db-qc-platform-balance__warning">
          {t("credentials.deepseek.balanceUnavailable")}
        </p>
      )}

      {rows.length > 0 ? (
        <div
          className={`db-qc-gauges ${
            rows.length <= 1 ? "db-qc-gauges--single" : ""
          }`}
        >
          {rows.map((row) => {
            const tone = quotaTone(row.remainingPct);
            const countdown =
              row.resetAt != null ? countdownCore(row.resetAt, nowMs) : null;
            const stamp = row.resetAt != null ? formatResetStamp(row.resetAt) : null;
            // 三态：双开「↻ 10-15 05:17 · 3h48m」，仅时间点 / 仅倒计时各一项，
            // 都关则不显示重置文案（有重置时刻时仍保留 title 提示）
            const resetText =
              row.resetAt == null
                ? t("dashboard.quota.windowNoReset")
                : resetDisplay.countdown && resetDisplay.datetime && stamp
                  ? `↻ ${stamp} · ${countdown}`
                  : resetDisplay.datetime && stamp
                    ? `↻ ${stamp}`
                    : resetDisplay.countdown && countdown
                      ? `↻ ${t("dashboard.quota.resetIn", { time: countdown })}`
                      : "";
            return (
              <div className="db-qc-gauge" key={`${series.id}:${row.windowKey}`}>
                <QuotaDial
                  pct={row.remainingPct}
                  size={size}
                  tone={tone}
                  label={`${series.label} · ${windowLabel(t, row.windowKey, series.source)} · ${quotaPercentText(row.remainingPct)}%`}
                />
                <span className="db-qc-gauge__label">
                  <span className="db-qc-gauge__window">
                    {windowLabel(t, row.windowKey, series.source)}
                  </span>
                  <span
                    className="db-qc-gauge__reset"
                    title={
                      row.resetAt != null ? formatDateTime(row.resetAt) : undefined
                    }
                  >
                    {resetText}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      ) : !monthly && !balance ? (
        <div className="db-empty">{t("dashboard.quota.noCurrentQuota")}</div>
      ) : null}

      {series.windows.length > 0 && (
        <footer className="db-qc-instrument__foot">
          <div className="db-qc-instrument__spark-head">
            <span className="db-qc-instrument__spark-label">
              {t(series.source === "codex" ? "dashboard.quota.codexPeriod" : usesLoginPeriod(series.source) ? "dashboard.quota.loginPeriod" : "dashboard.quota.sparkLabel", {
                window: windowLabel(t, primaryKey, series.source),
              })}
            </span>
            {risk && (
              <span className={`db-qc-risk db-qc-risk--${risk}`}>
                {riskLabel(t, risk)}
              </span>
            )}
          </div>
          {/* 折线的悬停说明包一层普通 div（svg 自身 aria-hidden 无语义） */}
          <div title={t(series.source === "codex" ? "dashboard.quota.codexPeriodHint" : usesLoginPeriod(series.source) ? "dashboard.quota.loginPeriodHint" : "dashboard.quota.sparkHint")}>
            <Sparkline
              points={sparkPoints}
              tone={quotaTone(primaryLatest ?? 100)}
            />
          </div>
        </footer>
      )}
    </article>
  );
}
