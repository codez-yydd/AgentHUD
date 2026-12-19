/**
 * 周额度对比页（主窗口大窗版，300px 窄窗 ComparePanel 的大窗形态）。
 *
 * 结构：页头（设备筛选 + 时间范围触发按钮 + 刷新）→ 额度矩阵（行 =
 * Agent、行内每系列一块：周额度剩余 / 重置时刻 / 5 小时窗口）→ 额度趋势
 * （多序列 SVG 折线，图例可开关）→ Token 对比（本机 + 其他设备分段）。
 *
 * 数据口径与窄窗完全一致（compare/model 是窄窗逻辑的复制改造）：额度系列
 * 按 Z.ai 账号指纹拆分、其余 Agent 各一条；本机与远端快照按「时间 + 账号
 * 指纹」去重取较高值；Token 按各 Agent 实际用量归集。窄窗原件不动。
 *
 * 加载形态：分级渐进——本机额度快照就绪即渲染矩阵（本机部分），远端快照 /
 * Token 到达后补全；Token 对比卡的远端部分按当前范围懒取。三张卡各自带
 * 骨架，页面不再整页转圈（见 useCompareData 头部注释）。
 */
import type { AgentVisibility } from "../agentVisibility";
import { useMemo, useState } from "react";
import { useI18n, type MessageKey } from "../i18n";
import { AlertBanner, EmptyState } from "../layout";
// 下拉组件已提升为两窗口共用（src/DropdownMenu.tsx，Tailwind 工具类自适应亮暗）
import { DropdownMenu } from "../DropdownMenu";
import { RefreshIcon } from "./icons";
import { RefreshedAgo } from "./RefreshedAgo";
import { PageTitleWithDesc } from "./primitives";
import {
  CustomRangeMenu,
  formatRangeSummary,
  type CustomRangeValue,
} from "./CustomRangeMenu";
import { QuotaMatrixCard } from "./compare/QuotaMatrixCard";
import { QuotaTrendCard, type TrendSeriesView } from "./compare/QuotaTrendCard";
import { TokensCompareCard } from "./compare/TokensCompareCard";
import {
  COMPARE_HISTORY_DAYS,
  buildQuotaMatrix,
  compareRemotePlan,
  historyStartMs,
  isRemoteSyncUsable,
  rangeStartMs,
  quotaUpperBound,
  type ComparePresetRange,
} from "./compare/model";
import { useCompareData } from "./compare/useCompareData";

/** 页头范围分段（顺序即展示顺序；默认近 30 天，兼顾趋势可读性与跨度） */
const RANGES: { range: ComparePresetRange; labelKey: MessageKey }[] = [
  { range: "today", labelKey: "dashboard.overview.range.today" },
  { range: "7d", labelKey: "dashboard.overview.range.7d" },
  { range: "30d", labelKey: "dashboard.overview.range.30d" },
  { range: "90d", labelKey: "dashboard.overview.range.90d" },
];

/** 刷新时刻（本地时区 HH:mm:ss） */
function timeText(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function ComparePage({ agentVisibility }: { agentVisibility: AgentVisibility }) {
  const { locale, t } = useI18n();
  const [range, setRange] = useState<ComparePresetRange>("30d");
  /** 自定义区间（非空 = 自定义模式，优先于预设档；选预设即清空） */
  const [customRange, setCustomRange] = useState<CustomRangeValue | null>(null);
  const {
    data,
    loading,
    quotaPending,
    tokensPending,
    remotePending,
    error,
    remoteDegraded,
    lastUpdatedAt,
    syncConfig,
    devices,
    deviceFilter,
    setDeviceFilter,
    reload,
  } = useCompareData(range, customRange, agentVisibility);

  const syncEnabled = isRemoteSyncUsable(syncConfig);
  // 设备筛选项：全部 + 本机（带设备名）+ 其他设备（名称 + 指纹前 6 位）。
  // 文案沿用原原生 select 的 i18n 生成逻辑，仅换承载组件（同步未启用时
  // 整个筛选不渲染，与改动前一致）
  const deviceOptions = useMemo(
    () => [
      { value: "all", label: t("dashboard.compare.deviceAll") },
      {
        value: "local",
        label: syncConfig?.device_name
          ? t("stats.deviceLocalName", { name: syncConfig.device_name })
          : t("stats.deviceLocal"),
      },
      ...devices
        .filter((device) => device.device_id !== syncConfig?.device_id)
        .map((device) => ({
          value: device.device_id,
          label: t("common.deviceOption", {
            name: device.device_name,
            id: device.device_id.slice(0, 6),
          }),
        })),
    ],
    [devices, syncConfig, t]
  );
  // 页头范围的窗口：预设档起点 = 本地今日 0 点往前推 N-1 天（终点取当下时刻）；
  // 自定义区间用所选自然日半开区间（终点次日 0 点，趋势 X 轴按所选范围铺）
  const timelines = data?.timelines;
  // Token 到达和设备列表变化不移动时间轴。
  const toMs = useMemo(() => customRange?.toMs ?? Date.now(), [customRange, range, timelines]);
  const fromMs = customRange?.fromMs ?? rangeStartMs(range, toMs);
  // 自定义区间可选最早日期 = 额度快照保留期起点（historyStartMs，固定
  // COMPARE_HISTORY_DAYS 天窗口）：更早的区间既没有额度采样（趋势没有数据），
  // 本机 Token 取数（Cursor events 分页）也会明显变慢，故与 90 天预设档同起点
  const minMs = useMemo(() => historyStartMs(), []);

  // 额度矩阵：口径与窄窗一致的系列合并结果（每系列取最近一次采样）。
  // 本机快照就绪即有值，远端快照到达后由 hook 二次发布补全
  const matrix = useMemo(() => (timelines ? buildQuotaMatrix(timelines) : []), [timelines]);

  // Token 对比：本机部分取数一次拿全（预设档 + 当前自定义区间），远端按窗口
  // 懒取（未取过的窗口首次切换时才请求，切回已有窗口不重取）
  const tokens =
    data?.tokensByRange[customRange ? "custom" : range] ?? [];

  // 趋势序列：按页头范围切片采样点后交给折线图。系列颜色不再走品牌色阶
  // （Z.ai 多账号色板 / 暗色提亮表），统一取图表系列色令牌 --db-series-N
  // （按系列顺序、冷暖交替；超过 6 个落到 --db-series-other）——折线 / 图例
  // 圆点 / 用量报告柱状图共用同一套（颜色由 CSS 变量亮暗自动切换）
  const trend: TrendSeriesView[] = useMemo(() => {
    if (!timelines) return [];
    return timelines.map((timeline, index) => ({
      id: timeline.series.id,
      label: timeline.windowKey === "codex_30d"
        ? `${timeline.series.label} · ${t("stats.codex30d")}`
        : timeline.windowKey === "cursor_total"
          ? `${timeline.series.label} · ${t("cursor.planTotal")}`
          : timeline.series.label,
      color:
        index < 6
          ? `var(--db-series-${index})`
          : "var(--db-series-other)",
      // 时间戳以毫秒计，自定义范围不包含结束日次日零点。
      points: timeline.samples.slice(
        quotaUpperBound(timeline.samples, fromMs - 1),
        quotaUpperBound(timeline.samples, customRange ? toMs - 1 : toMs)
      ),
    }));
  }, [timelines, customRange, fromMs, toMs, t]);

  // 时间范围展示名（三张卡副标题共用）：自定义时显示区间摘要
  const rangeLabel = customRange
    ? formatRangeSummary(customRange.fromMs, customRange.toMs, locale)
    : t(RANGES.find((item) => item.range === range)!.labelKey);
  const hasRemote = compareRemotePlan(syncConfig, deviceFilter).useRemote;
  // 空态：额度与 Token 都没有可展示的数据（未启用任何 Agent / 从未采样）——
  // 必须在三张卡都就绪（非骨架态）之后才判定，否则会把「还在加载」说成空
  const isEmpty =
    data != null &&
    !quotaPending &&
    !tokensPending &&
    matrix.length === 0 &&
    tokens.length === 0;

  return (
    <div className="db-page">
      <header className="db-page__header">
        <PageTitleWithDesc title={t("dashboard.compare")} desc={t("dashboard.compare.desc")} />
        <div className="db-page__actions">
          {/* 「多久没更新」灰字：本页没有自动刷新，页头常驻一个相对时间
              （放操作区最前，文字变长只往左长，右侧控件位置不动） */}
          <RefreshedAgo at={lastUpdatedAt} />
          {syncEnabled && (
            <DropdownMenu
              label={t("dashboard.compare.device")}
              ariaLabel={t("dashboard.compare.device")}
              options={deviceOptions}
              value={deviceFilter}
              onChange={setDeviceFilter}
            />
          )}
          {/* 时间范围：单个触发按钮 + 弹出面板（四档预设收进面板顶部快捷行，
              可选最早日期 = 额度快照保留期） */}
          <CustomRangeMenu
            value={customRange}
            onChange={setCustomRange}
            minMs={minMs}
            triggerLabel={rangeLabel}
            ariaLabel={t("dashboard.compare.rangeLabel")}
            presets={RANGES.map(({ range: presetRange, labelKey }) => ({
              label: t(labelKey),
              active: customRange == null && range === presetRange,
              onClick: () => {
                setRange(presetRange);
                setCustomRange(null);
              },
            }))}
          />
          {/* 刷新：「上次刷新 …」不再常驻页头，时间收进原生提示（title 与
              aria-label 同值）；还没有成功取过数时只显示「刷新」 */}
          <button
            type="button"
            className="db-btn"
            onClick={reload}
            disabled={loading}
            title={
              lastUpdatedAt != null
                ? t("dashboard.refreshLastAt", { time: timeText(lastUpdatedAt) })
                : t("common.refresh")
            }
            aria-label={
              lastUpdatedAt != null
                ? t("dashboard.refreshLastAt", { time: timeText(lastUpdatedAt) })
                : t("common.refresh")
            }
          >
            <RefreshIcon className={`h-3.5 w-3.5 ${loading ? "db-spin" : ""}`} />
            {t("common.refresh")}
          </button>
          {/* 远端合并中：本机额度已可见，其他设备数据仍在后台合并（弱标记） */}
          {hasRemote && remotePending && (
            <span className="db-page__merging">
              {t("dashboard.overview.remoteMerging")}
            </span>
          )}
        </div>
      </header>

      {error && (
        <AlertBanner type="error">
          {t("dashboard.compare.errorBanner", { error })}
        </AlertBanner>
      )}
      {/* 汇总模式下远端历史失败：未清数据、只是降级为仅本机口径，
          用弱提示条说明（比 AlertBanner 轻，不抢主数据） */}
      {remoteDegraded && !error && (
        <div className="db-hintbar">{t("dashboard.compare.remoteDegraded")}</div>
      )}

      {data == null && !loading ? (
        /* 首载即失败（本机额度历史读不到）：给出重试入口 */
        <EmptyState
          title={t("dashboard.compare.emptyTitle")}
          hint={t("dashboard.compare.emptyHint")}
          action={
            <button type="button" className="db-btn mt-1" onClick={reload}>
              {t("dashboard.compare.retry")}
            </button>
          }
        />
      ) : isEmpty ? (
        <EmptyState
          title={t("dashboard.compare.emptyTitle")}
          hint={t("dashboard.compare.emptyHint")}
          action={
            <button type="button" className="db-btn mt-1" onClick={reload}>
              {t("dashboard.compare.retry")}
            </button>
          }
        />
      ) : (
        <>
          {/* 三张卡各自带骨架：本地快照 / 远端补全 / 当前窗口 Token 分级就绪 */}
          <QuotaMatrixCard rows={matrix} pending={quotaPending} />
          <QuotaTrendCard
            series={trend}
            fromMs={fromMs}
            toMs={toMs}
            rangeLabel={rangeLabel}
            pending={quotaPending}
            /* 自定义区间可跨到额度快照保留期边缘：说明数据只到哪一天 */
            note={
              customRange
                ? t("dashboard.compare.trendSnapshotNote", {
                    days: COMPARE_HISTORY_DAYS,
                  })
                : undefined
            }
          />
          <TokensCompareCard
            rows={tokens}
            rangeLabel={rangeLabel}
            hasRemote={hasRemote}
            pending={tokensPending}
          />
          {/* 口径脚注：额度百分比与 Token 实量是两个指标，避免误读为同一数据 */}
          <p className="db-page__footnote">
            {t("dashboard.compare.footnote")}
          </p>
        </>
      )}
    </div>
  );
}
