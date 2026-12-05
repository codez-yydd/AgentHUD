/**
 * 请求日志明细表：缓存命中率、首字耗时、总耗时和请求状态分别成列。
 *
 * 单元格口径：
 *  - 时间：今天 "HH:mm:ss"，其余 "MM-DD HH:mm"（跨年补年份），完整时间在 title 里
 *    （详情抽屉也有）；来源列显示品牌小图标 + 短名，
 *    title 给与下拉一致的全名；远端行（带 device 字段）在来源下加设备名小徽标
 *    （title 给设备名 + 完整 id，本机行不标——默认口径下本机是主体，逐行全标
 *    只是噪音）；
 *  - token 用项目现成的 locale 感知紧凑格式化（中文 万/亿、英文 K/M/B），
 *    缓存命中率按来源计算，缓存读写的精确值在悬停提示中；
 *  - 花费：按展示币种取一列；有 token 但折算为 0 → 「未定价」（与总览页 Agent 表
 *    同一套口径，避免把"没配价"伪装成"不花钱"）；无 token → 「—」；
 *  - 耗时 / 首字：秒一位 / 两位小数；取来源库的真实值（导入器从会话日志取证
 *    回填），请求起点是推断的行（timing_estimated）带前缀 ≈ 并在 title 里说明
 *    近似口径；没有可用计时证据的行灰化「—」，title 按行归属与来源区分原因
 *    （远端行同步明细不含这些列、Claude / Codex 缺的是哪个计时事件）；速度
 *    展示后端校验过的数值及其计时口径，首字估算与请求均速带 ≈；
 *  - 缺失值一律灰化「—」并带 title 说明原因（无数据 / 未定价 / 来源没有可用的
 *    计时证据——属数据源限制，不是加载失败）。
 * 行可点击打开详情抽屉（键盘 Enter / Space 同效）；`busy` 期间旧行整体压暗
 * 且不可点（翻页 / 切筛选的等待期，避免点开已被替换的数据）。
 *
 * 行身份与刷新动画：行的 React key 用后端下发的稳定行键 `row_key`（本机行
 * 「来源|行 id」、远端行「来源|设备|行 id」，同一行刷新前后不变），并在
 * `<tr>` 上输出 `data-row-key` 供动画读取。每次提交后记录各行布局位置与进行中
 * 的位移动画，同一查询（viewKey = 表内这批行生效时的筛选 + 页码，未变）的
 * 第 1 页刷新时：原有行从原位置平移到新位置（320ms，按像素差算，远端行带
 * 设备徽标、行高不等；若上一轮位移尚未播完则取消旧位移动画并从当时视觉位置
 * 衔接，避免基线受 transform 污染），新出现的行待老行让位完毕后（延迟
 * 320ms）再淡入并带单元格底色高亮渐隐（延迟 460ms 开始渐隐）；首次加载、
 * 切筛选、翻页（viewKey 随新数据一起变化）与取数等待期（busy）不播；
 * reduced-motion 用户只保留底色高亮；不支持 Web Animations API 的环境整体跳过。
 */
import type { ReactNode } from "react";
import { useLayoutEffect, useRef } from "react";
import { Skeleton } from "../primitives";
import { useI18n } from "../../i18n";
import { formatCost, formatTokensLocale } from "../../format";
import { costOf } from "../overview/derive";
import type { Currency, RequestLogRow, RequestLogSource } from "../../types";
import { BrandIcon } from "../../BrandIcon";
import {
  LOG_PAGE_SIZE,
  SOURCE_AGENT,
  durationText,
  durationTone,
  estimatedText,
  exactCount,
  formatLogSpeed,
  logTimeFull,
  logTimeShort,
  noDurationHintKey,
  noTtftHintKey,
  requestCacheHitRate,
  sourceLabel,
  sourceShortLabel,
  speedHintKey,
  speedLabelKey,
  speedOf,
  ttftText,
} from "./model";

/** 灰化占位：无值默认「—」，也可放文字（未定价）；title 说明为什么没有值 */
function Dash({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <span className="db-table__dash" title={title}>
      {children ?? "—"}
    </span>
  );
}

/**
 * 独立状态列。成功状态来自请求记录，错误码来自来源上报。
 *  - error：红色，有错误码显码（如 429）、无码显「失败」，悬停说明完整口径
 *    （失败前有过重试的行再带上重试次数）；
 *  - cancelled：中性灰「中断」；
 *  - completed 且 retry_count > 0：琥珀色「重试 N」，悬停给次数与最近错误码。
 * ZCode 等来源的行读同样的字段（后端归一后各来源同名列），规则不区分来源。
 */
function StatusBadge({ row }: { row: RequestLogRow }) {
  const { t } = useI18n();
  if (row.status === "error") {
    const code = row.error_code;
    const n = row.retry_count ?? 0;
    return (
      <span
        className="db-logs__status db-logs__status--error"
        title={
          code
            ? n > 0
              ? n === 1
                ? t("dashboard.logs.statusErrorRetryTitleOne", { code, n })
                : t("dashboard.logs.statusErrorRetryTitle", { code, n })
              : t("dashboard.logs.statusErrorTitle", { code })
            : n > 0
              ? n === 1
                ? t("dashboard.logs.statusErrorRetryNoCodeTitleOne", { n })
                : t("dashboard.logs.statusErrorRetryNoCodeTitle", { n })
              : t("dashboard.logs.statusErrorNoCodeTitle")
        }
      >
        {code || t("dashboard.logs.statusFailed")}
      </span>
    );
  }
  if (row.status === "cancelled") {
    return (
      <span
        className="db-logs__status"
        title={t("dashboard.logs.statusCancelledTitle")}
      >
        {t("dashboard.logs.statusCancelled")}
      </span>
    );
  }
  if (row.status === "completed" && (row.retry_count ?? 0) > 0) {
    const n = row.retry_count ?? 0;
    const code = row.error_code;
    return (
      <span
        className="db-logs__status db-logs__status--retry"
        title={
          code
            ? n === 1
              ? t("dashboard.logs.statusRetryTitleOne", { n, code })
              : t("dashboard.logs.statusRetryTitle", { n, code })
            : n === 1
              ? t("dashboard.logs.statusRetryNoCodeTitleOne", { n })
              : t("dashboard.logs.statusRetryNoCodeTitle", { n })
        }
      >
        {t("dashboard.logs.statusRetry", { n })}
      </span>
    );
  }
  if (row.status === "completed") {
    return (
      <span className="db-logs__status db-logs__status--ok">
        {t("dashboard.logs.statusOk")}
      </span>
    );
  }
  return <Dash title={t("dashboard.logs.statusUnknownTitle")} />;
}

/** 表头（真实表格与骨架共用同一份，保证形状一致） */
function LogTableHead() {
  const { t } = useI18n();
  return (
    <thead>
      <tr>
        <th className="db-logs__col-time">{t("dashboard.logs.colTime")}</th>
        <th className="db-logs__col-source">{t("dashboard.logs.colSource")}</th>
        <th className="db-logs__col-model">{t("dashboard.logs.colModel")}</th>
        <th className="db-table__num db-logs__col-input">
          {t("dashboard.logs.colInput")}
        </th>
        <th className="db-table__num db-logs__col-output">
          {t("dashboard.logs.colOutput")}
        </th>
        <th className="db-table__num db-logs__col-cache">
          {t("dashboard.logs.colCache")}
        </th>
        <th className="db-table__num db-logs__col-cost">
          {t("dashboard.logs.colCost")}
        </th>
        <th className="db-table__num db-logs__col-ttft">
          {t("dashboard.logs.colTtft")}
        </th>
        <th className="db-table__num db-logs__col-duration">
          {t("dashboard.logs.colDuration")}
        </th>
        <th className="db-table__num db-logs__col-speed">
          {t("dashboard.logs.colSpeed")}
        </th>
        <th className="db-logs__col-status">{t("dashboard.logs.colStatus")}</th>
      </tr>
    </thead>
  );
}

/** 老行位移动画时长（ms） */
const SHIFT_MS = 320;
/** 新行淡入延迟（ms）：与老行位移时长对齐，等老行完全让位后再淡入，避免并发插多行时重叠穿插 */
const ENTER_DELAY_MS = SHIFT_MS;
/** 新行单元格高亮相对淡入的额外延迟（ms），保持原有 140ms 间隔 */
const HIGHLIGHT_EXTRA_DELAY_MS = 140;

export function LogTable({
  rows,
  nowMs,
  currency,
  busy,
  page,
  viewKey,
  animateSinglePrependOnly = false,
  deviceLabel = (id) => id,
  selectedDevice,
  onOpen,
}: {
  rows: RequestLogRow[];
  /** 当前时刻（时间列「今天」判定的基准；页面每次取数后更新，保证跨日渲染正确） */
  nowMs: number;
  currency: Currency;
  /** 正在取数且表内仍是旧行：压暗 + aria-busy + 不可点开详情 */
  busy: boolean;
  /** 表内这批行所属的页码（页面传 rowsPage）：刷新行动画只在第 1 页播放
   *  （翻页到达的新页不做进场动画） */
  page: number;
  /** 视图键 = 表内这批行生效时的筛选条件 + 页码（页面传 useLogsData 的
   *  rowsViewKey，它只在取数成功时随 rows 更新）：相邻两次提交键相同 =
   *  同一查询的刷新才播行动画；切筛选 / 翻页的键随新数据一起变化、首载
   *  无上一次状态，一律跳过 */
  viewKey: string;
  /** 紧凑视图仅在顶部插入一条且其余行顺序一致时播放刷新动画。 */
  animateSinglePrependOnly?: boolean;
  /** 设备 id → 展示名（页面统一维护：本机带「（本机）」后缀、远端取清单
   *  设备名、缺名回退 id 前 8 位）；远端行徽标用 */
  deviceLabel?: (deviceId: string) => string;
  /** 当前选中的具体设备 id（可选）：整表已筛到该设备时逐行徽标无信息量，
   *  与之相同的行不再渲染设备徽标；undefined = 未筛设备，逐行照常标记 */
  selectedDevice?: string;
  onOpen?: (row: RequestLogRow) => void;
}) {
  const { locale, t } = useI18n();

  // ===== 刷新行动画 =====
  // 上一次提交的视图状态：视图键 + 行键集合 + 各行在表体内容里的布局位置 +
  // 正在播放的老行位移动画。数据刷新提交时对比：「本次有、上次没有」= 新行
  // （延迟 320ms 等老行让位后再淡入 + 延迟 460ms 单元格底色高亮渐隐）；
  // 「两次都在且起点与新布局位置不同」= 位移行（从原位置或上一轮中断时的视觉
  // 位置平移到新位置）。无论是否播动画都写回本次状态，作为下一帧的对比基线——
  // 同一批行因 busy 等原因重复触发 effect 时 keys 已收录全部行，自然不会重播。
  const prevStateRef = useRef<{
    viewKey: string;
    keys: Set<string>;
    tops: Map<string, number>;
    shiftAnims: Map<string, Animation>;
  } | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
  /** 表体滚动容器：行位置改记表体内容坐标时读它的 scrollTop */
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!onOpen && wrapRef.current) wrapRef.current.scrollTop = 0;
  }, [onOpen, viewKey]);

  useLayoutEffect(() => {
    const table = tableRef.current;
    const tbody = tbodyRef.current;
    const wrap = wrapRef.current;
    if (!table || !tbody || !wrap) return;
    const trs = Array.from(
      tbody.querySelectorAll<HTMLTableRowElement>("tr[data-row-key]")
    );
    const prev = prevStateRef.current;

    // 1. 先读各行当前的视觉位置（DOM 已更新、尚未绘制，含上一轮尚未播完的 transform）
    const keys = new Set<string>();
    const visualTops = new Map<string, number>();
    for (const tr of trs) {
      const key = tr.dataset.rowKey;
      if (!key) continue;
      keys.add(key);
      // 表体内容坐标（视口坐标 + 当前滚动量）：用户在两次刷新之间滚过表体
      // 时视口坐标整体漂移，直接相减会把滚动距离错算成行位移
      visualTops.set(key, tr.getBoundingClientRect().top + wrap.scrollTop);
    }

    // 2. 取消上一轮仍在运行的位移动画（只取消 tr 的 transform 动画，不动新行
    //    的 opacity 淡入与 td 的 boxShadow 高亮），让各行落回本轮真实布局位置
    const shiftingKeys = new Set<string>();
    if (prev) {
      for (const [key, anim] of prev.shiftAnims) {
        if (anim.playState === "running") {
          shiftingKeys.add(key);
          anim.cancel();
        }
      }
    }

    // 3. 再读各行无 transform 污染的布局位置，作为本轮终点与下一轮基线
    const tops = new Map<string, number>();
    for (const tr of trs) {
      const key = tr.dataset.rowKey;
      if (!key) continue;
      tops.set(key, tr.getBoundingClientRect().top + wrap.scrollTop);
    }

    const shiftAnims = new Map<string, Animation>();
    // 批量补齐或替换时直接显示整页，避免紧凑视图里的多行同时隐藏。
    const previousKeys = animateSinglePrependOnly && prev ? Array.from(prev.keys) : null;
    // 播放条件：浏览器支持 Web Animations API、第 1 页、同一视图（viewKey
    // 未变）、不是取数等待期（busy 时表内是旧行，动画等数据到达那次提交再播）
    const canAnimate =
      typeof Element.prototype.animate === "function" &&
      page === 1 &&
      !busy &&
      prev != null &&
      prev.viewKey === viewKey &&
      (previousKeys === null || (
        rows.length > 1 &&
        rows.length === Math.min(previousKeys.length + 1, LOG_PAGE_SIZE) &&
        !prev.keys.has(rows[0].row_key) &&
        rows.slice(1).every((row, index) => row.row_key === previousKeys[index])
      ));
    if (canAnimate && prev) {
      // reduced-motion 用户只保留单元格底色高亮（无淡入、无位移）
      const reduceMotion = window.matchMedia(
        "(prefers-reduced-motion: reduce)"
      ).matches;
      // 高亮色从表格元素上读 CSS 变量：暗色值定义在 .dark 上，:root 读不到
      const highlight = getComputedStyle(table)
        .getPropertyValue("--db-row-highlight")
        .trim();
      for (const tr of trs) {
        const key = tr.dataset.rowKey;
        if (!key) continue;
        if (!prev.keys.has(key)) {
          // 新行：整行淡入（延迟 320ms，等老行位移动画让开后再淡入）+ 每个
          // 单元格底色高亮（再延迟 140ms、即 460ms 后开始 1.2s 渐隐；inset
          // boxShadow 铺满单元格，fill backwards 让延迟期保持满格高亮，淡入
          // 前随整行 opacity 0 不可见）
          if (!reduceMotion) {
            tr.animate([{ opacity: 0 }, { opacity: 1 }], {
              duration: 240,
              delay: ENTER_DELAY_MS,
              easing: "ease-out",
              fill: "backwards",
            });
          }
          if (highlight) {
            for (const td of tr.querySelectorAll<HTMLTableCellElement>("td")) {
              td.animate(
                [
                  { boxShadow: `inset 0 0 0 100vmax ${highlight}` },
                  { boxShadow: "inset 0 0 0 100vmax transparent" },
                ],
                {
                  duration: 1200,
                  delay: ENTER_DELAY_MS + HIGHLIGHT_EXTRA_DELAY_MS,
                  easing: "ease-in",
                  fill: "backwards",
                }
              );
            }
          }
        } else if (!reduceMotion) {
          // 老行：若上一轮位移动画在 step 1 时仍在运行，用 visualTop - top
          // 还原上一轮动画的残留 translateY，叠加到上一轮布局位置 prevTop 得
          // 到上一帧的真实视觉位置（本轮布局不变时即等于 visualTop）；否则沿
          // 用上一轮布局位置 prevTop。按像素差算（远端行带设备徽标、行高不等，
          // 不能按行高倍数位移）；记录的是表体内容坐标，不受刷新间滚动影响
          const prevTop = prev.tops.get(key);
          const top = tops.get(key);
          const visualTop = visualTops.get(key);
          const wasShifting = shiftingKeys.has(key);
          const fromTop =
            wasShifting && prevTop != null && visualTop != null && top != null
              ? prevTop + (visualTop - top)
              : prevTop;
          if (fromTop != null && top != null && fromTop !== top) {
            const delta = fromTop - top;
            const anim = tr.animate(
              [{ transform: `translateY(${delta}px)` }, { transform: "none" }],
              { duration: SHIFT_MS, easing: "cubic-bezier(0.2, 0, 0, 1)" }
            );
            shiftAnims.set(key, anim);
          }
        }
      }
    }
    prevStateRef.current = { viewKey, keys, tops, shiftAnims };
    // rows 引用变化（新一批数据）、busy / viewKey / page 变化都可能触发本
    // effect；同一 rows 引用重复触发时 keys 已收录全部行，不会重播动画
  }, [rows, viewKey, page, busy, animateSinglePrependOnly]);

  return (
    <div
      ref={wrapRef}
      className={`db-table-wrap${busy ? " db-table-wrap--busy" : ""}`}
      aria-busy={busy || undefined}
      tabIndex={onOpen ? undefined : 0}
      role={onOpen ? undefined : "region"}
      aria-label={onOpen ? undefined : t("dashboard.logs.tableTitle")}
    >
      <table ref={tableRef} className="db-table db-logs-table">
        <LogTableHead />
        <tbody ref={tbodyRef}>
          {rows.map((row) => {
            const cost = costOf(row.cost_usd, row.cost_cny, currency);
            const cacheHitRate = requestCacheHitRate(row);
            const duration = estimatedText(
              durationText(row.duration_ms),
              row.timing_estimated
            );
            const tone = durationTone(row.duration_ms);
            const ttft = estimatedText(ttftText(row.ttft_ms), row.timing_estimated);
            const speed = speedOf(row);
            const fullTime = logTimeFull(row.started_at);
            // 来源 → 品牌图标名（UI 侧 AgentId 即品牌名，速度页来源列同款）；
            // 未知来源无图标，只显示短名原样回显
            const agent = SOURCE_AGENT[row.source as RequestLogSource];
            return (
              <tr
                // 后端下发的稳定行键（同一行刷新前后不变）：新行插到顶部时
                // 旧行 key 不变，React 只增删变化的行，刷新动画才有可能
                key={row.row_key}
                data-row-key={row.row_key}
                className={onOpen ? "db-logs__row" : undefined}
                tabIndex={onOpen ? 0 : undefined}
                onClick={onOpen && (() => {
                  if (!busy) onOpen(row);
                })}
                onKeyDown={onOpen && ((e) => {
                  if (busy) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onOpen(row);
                  }
                })}
              >
                <td className="db-logs__col-time num" title={fullTime}>
                  {logTimeShort(row.started_at, nowMs)}
                </td>
                {/* 品牌小图标 + 短名（速度页来源列同款写法，图标 currentColor
                    跟随文字色）+ 全名 title：下拉叫 Z.ai / DeepSeek Harness，
                    表里叫 ZCode / DSH，hover 可对上；远端行（带 device）在
                    来源下加设备名小徽标，title 给「设备名 + 完整 id」；本机行
                    不标，已筛到该设备（selectedDevice）的行同样不标——整表
                    同一设备时逐行徽标只是噪音 */}
                <td className="db-logs__col-source" title={sourceLabel(row.source)}>
                  <span className="db-logs__source">
                    {agent && (
                      <BrandIcon
                        brand={agent}
                        className="h-3 w-3 db-logs__source-icon"
                      />
                    )}
                    {sourceShortLabel(row.source)}
                  </span>
                  {row.device != null &&
                    row.device !== "" &&
                    row.device !== selectedDevice && (
                    <span
                      className="db-logs__device"
                      title={t("common.deviceOption", {
                        name: deviceLabel(row.device),
                        id: row.device,
                      })}
                    >
                      {deviceLabel(row.device)}
                    </span>
                  )}
                </td>
                <td className="db-logs__col-model">
                  <div className="db-logs__model-line">
                    <span className="db-logs__model" title={row.model_id}>
                      {row.model_id || "—"}
                    </span>
                    {row.source === "codex" && row.service_tier === "fast" && (
                      <span
                        className="db-logs__tier"
                        data-tier="fast"
                        title={t("dashboard.logs.tierEvidence")}
                      >
                        {t("dashboard.logs.tier.fast")}
                      </span>
                    )}
                  </div>
                </td>
                <td className="db-table__num db-logs__col-input num">
                  {formatTokensLocale(row.input_tokens, locale)}
                </td>
                <td className="db-table__num db-logs__col-output num">
                  {formatTokensLocale(row.output_tokens, locale)}
                </td>
                <td
                  className="db-table__num db-logs__col-cache num"
                  title={t("dashboard.logs.cacheCellTitle", {
                    read: exactCount(row.cache_read_tokens, locale),
                    write: exactCount(row.cache_write_tokens, locale),
                  })}
                >
                  {cacheHitRate == null ? (
                    <Dash title={t("dashboard.logs.metricsCacheHint")} />
                  ) : (
                    `${(cacheHitRate * 100).toFixed(2)}%`
                  )}
                </td>
                <td className="db-table__num db-logs__col-cost num">
                  {cost > 0 ? (
                    formatCost(cost, currency)
                  ) : row.total_tokens > 0 ? (
                    <Dash title={t("dashboard.logs.unpricedHint")}>
                      {t("dashboard.logs.unpriced")}
                    </Dash>
                  ) : (
                    <Dash title={t("dashboard.logs.cellNoData")} />
                  )}
                </td>
                {/* 耗时 / 首字：起点是推断的行（timing_estimated）带 ≈ 前缀 +
                    估算口径 title；缺失走灰化「—」，title 按行归属 / 来源区分
                    措辞（远端行 / Claude / Codex / 其它来源各自说明原因） */}
                <td className="db-table__num db-logs__col-ttft num">
                  {ttft != null ? (
                    <span
                      title={
                        row.timing_estimated
                          ? t("dashboard.logs.timingEstimatedHint")
                          : undefined
                      }
                    >
                      {ttft}
                    </span>
                  ) : (
                    <Dash title={t(noTtftHintKey(row))} />
                  )}
                </td>
                <td className="db-table__num db-logs__col-duration num">
                  {duration != null ? (
                    <span
                      className={tone ? `db-logs__duration--${tone}` : undefined}
                      title={
                        row.timing_estimated
                          ? t("dashboard.logs.timingEstimatedHint")
                          : undefined
                      }
                    >
                      {duration}
                    </span>
                  ) : (
                    <Dash title={t(noDurationHintKey(row))} />
                  )}
                </td>
                <td className="db-table__num db-logs__col-speed num">
                  {speed ? (
                    <span title={t(speedHintKey(speed.basis, row.source))}>
                      {formatLogSpeed(speed.tps, speed.basis)}
                      <span className="db-logs__speed-unit">t/s</span>
                      <span className="db-logs__speed-basis">
                        {t(speedLabelKey(speed.basis))}
                      </span>
                    </span>
                  ) : (
                    <Dash title={t("dashboard.logs.noSpeedTitle")} />
                  )}
                </td>
                <td className="db-logs__col-status">
                  <StatusBadge row={row} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** 骨架：行数与每页条数一致（数据到达时不出现高度跳变），形状与真实表格同构 */
export function LogTableSkeleton() {
  return (
    <div className="db-table-wrap">
      <table className="db-table db-logs-table">
        <LogTableHead />
        <tbody>
          {Array.from({ length: LOG_PAGE_SIZE }, (_, i) => (
            <tr key={i}>
              {Array.from({ length: 11 }, (_, col) => (
                <td key={col}>
                  <Skeleton
                    className={`h-3 ${
                      col === 2 ? "w-32" : col >= 3 && col <= 9 ? "w-10 ml-auto" : "w-16"
                    }`}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
