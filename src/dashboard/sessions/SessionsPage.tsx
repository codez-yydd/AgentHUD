/** 实时会话、任务时间线与上下文趋势使用相同的窗口统计口径。 */
import { SessionPager, PICK_SIZE } from "./SessionPager";
import { DailyReport } from "./DailyReport";
import { TaskTimeline } from "./TaskTimelinePanel";
import { estimatedCost, projectName, reminderWindow, targetName } from "./taskTimeline";
import { useMemo, useState } from "react";
import type { TFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { AlertBanner, EmptyState } from "../../layout";
import { DropdownMenu } from "../../DropdownMenu";
import { formatTokensLocale } from "../../format";
import { useCurrencyPref } from "../settings/currencyPref";
import { costOf } from "../overview/derive";
import { sourceLabel, sourceShortLabel } from "../logs/model";
import { RefreshIcon } from "../icons";
import { Card, PageTitleWithDesc, Skeleton } from "../primitives";
import type {
  Currency,
  LiveSession,
  TaskReminder,
} from "../../types";
import {
  useSessionsFeed,
  type SessionTarget,
} from "./useSessionsData";

/** 时间窗口档位（小时）：1h 看正在跑、72h 看长会话的回溯范围 */
const WINDOWS = [1, 6, 24, 72];

/** 状态筛选 */
type StateFilter = "all" | "running" | "idle";

/** 数字本地化用的语言（formatTokensLocale 的入参口径） */
type NumLocale = "zh" | "en";

/** 本地时间 HH:mm:ss */
function timeText(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 相对时间（以本次取数时刻为基准，避免每秒重渲染） */
function relativeText(t: TFn, ms: number, now: number): string {
  const diff = Math.max(0, now - ms);
  if (diff < 60_000) return t("dashboard.sessions.relJustNow");
  if (diff < 3_600_000) {
    return t("dashboard.sessions.relMinutes", { n: Math.floor(diff / 60_000) });
  }
  if (diff < 86_400_000) {
    return t("dashboard.sessions.relHours", {
      n: Math.floor(diff / 3_600_000),
    });
  }
  return t("dashboard.sessions.relDays", { n: Math.floor(diff / 86_400_000) });
}

function usageBreakdown(t: TFn, session: LiveSession) {
  if (!session.total_tokens) return t("dashboard.sessions.context.empty");
  return t("dashboard.sessions.breakdown", {
    total: session.total_tokens.toLocaleString(),
    input: session.input_tokens.toLocaleString(),
    cached: session.cache_read_tokens.toLocaleString(),
    output: session.output_tokens.toLocaleString(),
  });
}

function sessionHint(session: LiveSession) {
  return [session.title, session.project, session.session_id].filter(Boolean).join("\n");
}

/** 指标卡（复用总览页 db-metric 形态，本页只用最简版本） */
function Metric({
  label,
  value,
  sub,
  title,
}: {
  label: string;
  value: string;
  sub?: string;
  title?: string;
}) {
  return (
    <div className="db-card db-metric" title={title}>
      <div className="db-metric__label">{label}</div>
      <div className="db-metric__value num">
        <span>{value}</span>
      </div>
      {sub && <div className="db-metric__sub">{sub}</div>}
    </div>
  );
}

/** 状态点：运行中带呼吸圈，空闲为灰点 */
function StateDot({ state }: { state: LiveSession["state"] }) {
  return (
    <span
      className={`db-sessions__dot db-sessions__dot--${state}`}
      aria-hidden
    />
  );
}

/** 上下文水位的小型进度条（只有模型窗口已知时才给出比例） */
function ContextMeter({
  session,
  locale,
}: {
  session: LiveSession;
  locale: NumLocale;
}) {
  const { t } = useI18n();
  if (!session.context_last) return <span title={t("dashboard.sessions.context.empty")}>—</span>;
  const limit = session.context_limit;
  const ratio =
    limit != null && limit > 0
      ? Math.min(1, session.context_last / limit)
      : null;
  return (
    <div className="db-sessions__context">
      <span className="num">{formatTokensLocale(session.context_last, locale)}</span>
      {ratio != null && (
        <span
          className="db-sessions__meter"
          title={`${formatTokensLocale(session.context_last, locale)} / ${formatTokensLocale(limit!, locale)}`}
        >
          <span
            className={`db-sessions__meter-fill${
              ratio >= 0.9
                ? " db-sessions__meter-fill--hot"
                : ratio >= 0.7
                  ? " db-sessions__meter-fill--warn"
                  : ""
            }`}
            style={{ width: `${Math.round(ratio * 100)}%` }}
          />
        </span>
      )}
    </div>
  );
}

/** 实时会话表 */
const LIVE_SIZE = 25;

function LiveTable({
  sessions,
  now,
  currency,
  onOpen,
}: {
  sessions: LiveSession[];
  now: number;
  currency: Currency;
  onOpen: (session: LiveSession) => void;
}) {
  const { locale, t } = useI18n();
  return (
    <div className="db-table-wrap">
      <table className="db-table db-sessions-table">
        <thead>
          <tr>
            <th className="db-sessions__col-state">
              {t("dashboard.sessions.colState")}
            </th>
            <th className="db-sessions__col-source">
              {t("dashboard.sessions.colSource")}
            </th>
            <th className="db-sessions__col-target">
              {t("dashboard.sessions.colTarget")}
            </th>
            <th className="db-sessions__col-model">
              {t("dashboard.sessions.colModel")}
            </th>
            <th className="db-table__num db-sessions__col-requests">
              {t("dashboard.sessions.colRequests")}
            </th>
            <th className="db-table__num db-sessions__col-tokens">
              {t("dashboard.sessions.colTokens")}
            </th>
            <th className="db-table__num db-sessions__col-context">
              {t("dashboard.sessions.colContext")}
            </th>
            <th className="db-table__num db-sessions__col-cost">
              {t("dashboard.sessions.colCost")}
            </th>
            <th className="db-table__num db-sessions__col-activity">
              {t("dashboard.sessions.colActivity")}
            </th>
          </tr>
        </thead>
        <tbody>
          {sessions.map((session) => {
            const name = targetName(session);
            const cost = costOf(session.cost_usd, session.cost_cny, currency);
            return (
              <tr
                key={`${session.source}-${session.session_id}-${session.started_at}`}
                className="db-sessions__row"
                tabIndex={0}
                title={t("dashboard.sessions.openContext")}
                onClick={() => onOpen(session)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onOpen(session);
                  }
                }}
              >
                <td className="db-sessions__col-state">
                  <span className="db-sessions__state">
                    <StateDot state={session.state} />
                    {session.state === "running"
                      ? t("dashboard.sessions.stateRunning")
                      : t("dashboard.sessions.stateIdle")}
                  </span>
                </td>
                <td
                  className="db-sessions__col-source"
                  title={sourceLabel(session.source)}
                >
                  {sourceShortLabel(session.source)}
                </td>
                <td className="db-sessions__col-target">
                  {name ? (
                    <span className="db-sessions__name" title={sessionHint(session)}>
                      {name}
                      {session.title && <small className="db-sessions__model">{projectName(session)}</small>}
                    </span>
                  ) : (
                    <span className="db-table__dash">
                      {t("dashboard.sessions.unlabeled")}
                    </span>
                  )}
                </td>
                <td className="db-sessions__col-model">
                  <span className="db-sessions__model" title={session.model_id}>
                    {session.model_id || "—"}
                  </span>
                </td>
                <td className="db-table__num db-sessions__col-requests num">
                  {session.requests}
                </td>
                <td className="db-table__num db-sessions__col-tokens num">
                  <div title={usageBreakdown(t, session)}>
                    <strong>
                      {session.total_tokens ? formatTokensLocale(session.total_tokens, locale) : "—"}
                    </strong>
                    {session.total_tokens > 0 && (
                      <span className="db-sessions__tokens db-sessions__model">
                        {formatTokensLocale(session.input_tokens, locale)}
                        <span className="db-sessions__slash"> / </span>
                        {formatTokensLocale(session.output_tokens, locale)}
                      </span>
                    )}
                  </div>
                </td>
                <td className="db-table__num db-sessions__col-context">
                  <ContextMeter session={session} locale={locale} />
                </td>
                <td className="db-table__num db-sessions__col-cost num"
                  title={session.unpriced_requests ? t("dashboard.sessions.cost.partial", { n: session.unpriced_requests }) : undefined}>
                  {cost > 0 || (session.total_tokens && !session.unpriced_requests) ? (
                    estimatedCost(cost, currency, session.unpriced_requests)
                  ) : (
                    <span className="db-table__dash">—</span>
                  )}
                </td>
                <td className="db-table__num db-sessions__col-activity num">
                  {relativeText(t, session.last_at, now)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** 共用一个指示点，保留全部采样值；同一时刻的点按纵向距离区分。 */
function ChartCursor({ points, xOf, yOf }: {
  points: LiveSession["points"];
  xOf: (ts: number) => number;
  yOf: (tokens: number) => number;
}) {
  const [index, setIndex] = useState<number | null>(null);
  const point = index == null ? null : points[index];
  const x = point ? xOf(point.ts) : 0;
  return (
    <g>
      <rect width="100%" height="100%" fill="transparent"
        onPointerLeave={() => setIndex(null)}
        onPointerCancel={() => setIndex(null)}
        onPointerMove={event => {
          const matrix = event.currentTarget.getScreenCTM();
          if (!matrix) return;
          const cursor = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
          let best = Infinity;
          let nearest = 0;
          for (let i = 0; i < points.length; i++) {
            const dx = xOf(points[i].ts) - cursor.x;
            const dy = yOf(points[i].prompt_tokens) - cursor.y;
            const distance = dx * dx + dy * dy;
            if (distance < best) {
              best = distance;
              nearest = i;
            }
          }
          setIndex(nearest);
        }}
      />
      {point && (
        <g pointerEvents="none">
          <circle cx={x} cy={yOf(point.prompt_tokens)} r={4} fill="currentColor" />
          <text x={x} y={12} textAnchor={x > 360 ? "end" : "start"} className="db-sessions__axis">
            {timeText(point.ts)} · {point.prompt_tokens.toLocaleString()} tokens
          </text>
        </g>
      )}
    </g>
  );
}

/** 上下文水位曲线（纯 SVG 手绘，与项目其它图表同一做法，零图表依赖） */
function ContextChart({
  context,
  locale,
}: {
  context: LiveSession;
  locale: NumLocale;
}) {
  const { t } = useI18n();
  const points = context.points;
  const width = 720;
  const height = 210;
  const stripHeight = 54;
  const padX = 68;
  const padY = 16;

  const geometry = useMemo(() => {
    if (points.length === 0) return null;
    const t0 = points[0].ts;
    const t1 = points[points.length - 1].ts;
    const span = Math.max(1, t1 - t0);
    const ceiling = Math.max(context.context_peak, context.context_limit ?? 0);
    const ymax = ceiling > 0 ? ceiling : 1;
    const xOf = (ts: number) =>
      padX + ((ts - t0) / span) * (width - padX * 2);
    const yOf = (value: number) =>
      padY + (1 - Math.min(1, value / ymax)) * (height - padY * 2);

    const line = points
      .map(
        (point, index) =>
          `${index === 0 ? "M" : "L"}${xOf(point.ts).toFixed(1)},${yOf(
            point.prompt_tokens
          ).toFixed(1)}`
      )
      .join(" ");
    const baseline = height - padY;
    const area = `${line} L${xOf(t1).toFixed(1)},${baseline} L${xOf(
      t0
    ).toFixed(1)},${baseline} Z`;

    // 缺失缓存占比处断开，各段分别闭合，共用一条描边和一条填充路径。
    let cacheLine = "";
    let cacheArea = "";
    let segment = "";
    let firstX = "";
    let lastX = "";
    const closeSegment = () => {
      if (!segment) return;
      cacheLine += segment;
      cacheArea += segment + ` L${lastX},${stripHeight} L${firstX},${stripHeight} Z`;
      segment = "";
    };
    for (const point of points) {
      if (point.cache_ratio == null) {
        closeSegment();
        continue;
      }
      lastX = xOf(point.ts).toFixed(1);
      if (!segment) firstX = lastX;
      const ratio = Math.min(1, Math.max(0, point.cache_ratio));
      const y = 4 + (1 - ratio) * (stripHeight - 10);
      segment += `${segment ? "L" : "M"}${lastX},${y.toFixed(1)}`;
    }
    closeSegment();

    return {
      t0,
      t1,
      ymax,
      line,
      area,
      cacheLine,
      cacheArea,
      xOf,
      yOf,
    };
  }, [points, context.context_peak, context.context_limit]);

  if (!geometry) {
    return <p className="db-sessions__chart-empty">{t("dashboard.sessions.context.empty")}</p>;
  }

  const limitY =
    context.context_limit != null
      ? geometry.yOf(context.context_limit)
      : null;

  return (
    <div className="db-sessions__charts">
      <svg
        className="db-sessions__svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={t("dashboard.sessions.context.chartTitle")}
      >
        {/* 横向网格：0 / 50% / 100%（相对峰值或模型窗口的较高者） */}
        {[0, 0.5, 1].map((ratio) => {
          const y = padY + ratio * (height - padY * 2);
          return (
            <line
              key={ratio}
              x1={padX}
              y1={y}
              x2={width - padX}
              y2={y}
              className="db-sessions__grid"
            />
          );
        })}
        {/* 模型窗口上限（已知时）：虚线 + 右侧标签 */}
        {limitY != null && (
          <>
            <line
              x1={padX}
              y1={limitY}
              x2={width - padX}
              y2={limitY}
              className="db-sessions__limit"
            />
            <text
              x={width - padX}
              y={limitY - 5}
              textAnchor="end"
              className="db-sessions__limit-label"
            >
              {t("dashboard.sessions.context.limit")} · {formatTokensLocale(context.context_limit!, locale)}
            </text>
          </>
        )}
        <path d={geometry.area} className="db-sessions__area" />
        <path d={geometry.line} className="db-sessions__line" />
        {[0, 0.5, 1].map((fraction) => (
          <text key={fraction} x={padX - 6} y={geometry.yOf(geometry.ymax * fraction) + 4}
            textAnchor="end" className="db-sessions__axis">
            {formatTokensLocale(Math.round(geometry.ymax * fraction), locale)}
          </text>
        ))}
        {points.length === 1 && (
          <circle cx={padX} cy={geometry.yOf(points[0].prompt_tokens)} r={4} fill="currentColor" />
        )}
        <ChartCursor points={points} xOf={geometry.xOf} yOf={geometry.yOf} />
        {/* 横轴：首尾时刻 */}
        <text x={padX} y={height - 2} className="db-sessions__axis">
          {timeText(geometry.t0)}
        </text>
        <text
          x={width - padX}
          y={height - 2}
          textAnchor="end"
          className="db-sessions__axis"
        >
          {timeText(geometry.t1)}
        </text>
      </svg>

      <svg
        className="db-sessions__svg db-sessions__svg--strip"
        viewBox={`0 0 ${width} ${stripHeight}`}
        role="img"
        aria-label={t("dashboard.sessions.context.cacheTitle")}
      >
        <line
          x1={padX}
          y1={stripHeight - 1}
          x2={width - padX}
          y2={stripHeight - 1}
          className="db-sessions__grid"
        />
        <text x={padX - 6} y={12} textAnchor="end" className="db-sessions__axis">100%</text>
        <text x={padX - 6} y={stripHeight - 2} textAnchor="end" className="db-sessions__axis">0%</text>
        {points.length === 1 && points[0].cache_ratio != null && (
          <circle cx={padX} cy={4 + (1 - points[0].cache_ratio) * (stripHeight - 10)} r={3} fill="var(--db-accent-emerald)" />
        )}
        {geometry.cacheArea && <path d={geometry.cacheArea} className="db-sessions__cache-area" />}
        {geometry.cacheLine && <path d={geometry.cacheLine} className="db-sessions__cache-line" />}
      </svg>
      <div className="db-sessions__chart-legend">
        <span className="db-sessions__legend">
          <i className="db-sessions__swatch db-sessions__swatch--context" />
          {t("dashboard.sessions.context.chartTitle")}
        </span>
        <span className="db-sessions__legend">
          <i className="db-sessions__swatch db-sessions__swatch--cache" />
          {t("dashboard.sessions.context.cacheTitle")}
        </span>
      </div>
    </div>
  );
}

/** 上下文健康面板：左会话列表 + 右水位视图 */
function ContextPanel({
  sessions,
  target,
  onPick,
  now,
}: {
  sessions: LiveSession[];
  target: SessionTarget | null;
  onPick: (session: LiveSession) => void;
  now: number;
}) {
  const { locale, t } = useI18n();
  const { currency } = useCurrencyPref();

  const index = useMemo(() => sessions.findIndex(
    session => session.source === target?.source && session.session_id === target?.sessionId
  ), [sessions, target]);
  // 筛选或刷新移除目标时，详情与选择器一起回到第一条。
  const context = sessions[index] ?? sessions[0] ?? null;
  const page = Math.floor(Math.max(0, index) / PICK_SIZE);
  const start = page * PICK_SIZE;

  return (
    <div className="db-sessions__split">
      <aside className="db-sessions__picks" aria-label={t("dashboard.sessions.context.sessions")}>
        <SessionPager page={page} pages={Math.ceil(sessions.length / PICK_SIZE)}
          onChange={next => onPick(sessions[next * PICK_SIZE])} />
        {sessions.slice(start, start + PICK_SIZE).map((session) => {
          const active = session === context;
          const name = targetName(session);
          return (
            <button
              key={`${session.source}-${session.session_id}-${session.started_at}`}
              type="button"
              className={`db-sessions__pick${active ? " db-sessions__pick--active" : ""}`}
              onClick={() => onPick(session)}
            >
              <span className="db-sessions__pick-top">
                <StateDot state={session.state} />
                <span className="db-sessions__pick-source">
                  {sourceShortLabel(session.source)}
                </span>
                <span className="db-sessions__pick-time num">
                  {relativeText(t, session.last_at, now)}
                </span>
              </span>
              <span className="db-sessions__pick-name" title={sessionHint(session)}>
                {name || t("dashboard.sessions.unlabeled")}
              </span>
              <span className="db-sessions__pick-meta num">
                {session.total_tokens ? formatTokensLocale(session.total_tokens, locale) + " tokens" : "—"} ·{" "}
                {session.requests} {t("dashboard.sessions.context.requests")}
              </span>
            </button>
          );
        })}
      </aside>

      <div className="db-sessions__detail">
        {context == null ? (
          <EmptyState
            title={t("dashboard.sessions.context.pick")}
            hint={t("dashboard.sessions.context.pickHint")}
          />
        ) : (
          <>
            <header className="db-sessions__detail-head">
              <div>
                <h3 className="db-sessions__detail-title">
                  {targetName(context) || t("dashboard.sessions.unlabeled")}
                </h3>
                <p className="db-sessions__detail-sub">
                  {sourceLabel(context.source)} · {context.model_id || "—"} ·{" "}
                  {context.requests} {t("dashboard.sessions.context.requests")} · {projectName(context)}
                </p>
                <p className="db-sessions__detail-sub num">
                  {context.total_tokens > 0 && usageBreakdown(t, context)}
                </p>
              </div>
              <span className="db-sessions__detail-cost num">
                {estimatedCost(costOf(context.cost_usd, context.cost_cny, currency), currency, context.unpriced_requests)}
              </span>
            </header>

            <div className="db-sessions__kv">
              <div>
                <span className="db-sessions__kv-label">
                  {t("dashboard.sessions.context.current")}
                </span>
                <strong className="num">
                  {context.context_last ? formatTokensLocale(context.context_last, locale) : "—"}
                </strong>
              </div>
              <div>
                <span className="db-sessions__kv-label">
                  {t("dashboard.sessions.context.peak")}
                </span>
                <strong className="num">
                  {context.context_peak ? formatTokensLocale(context.context_peak, locale) : "—"}
                </strong>
              </div>
              <div>
                <span className="db-sessions__kv-label">
                  {t("dashboard.sessions.context.limit")}
                </span>
                <strong className="num">
                  {context.context_limit != null
                    ? formatTokensLocale(context.context_limit, locale)
                    : t("dashboard.sessions.context.limitUnknown")}
                </strong>
              </div>
              <div>
                <span className="db-sessions__kv-label">
                  {t("dashboard.sessions.context.compactions")}
                </span>
                <strong className="num">{context.context_last ? context.compactions : "—"}</strong>
              </div>
            </div>

            {context.context_last > 0 && context.context_limit != null && (
              <p className="db-sessions__detail-sub">
                {t("dashboard.sessions.remaining", {
                  percent: (100 * context.context_last / context.context_limit).toFixed(1),
                  left: Math.max(0, context.context_limit - context.context_last).toLocaleString(),
                })}
              </p>
            )}
            <ContextChart context={context} locale={locale} />
            <p className="db-sessions__note">
              {context.context_last > 0 && t("dashboard.sessions.context.note")}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

export function SessionsPage({ initialTab = "live", reminder, onOpenQuota }: {
  onOpenQuota?: () => void;
  initialTab?: "live" | "tasks";
  reminder?: TaskReminder;
}) {
  const { t, locale } = useI18n();
  const [tab, setTab] = useState<"live" | "tasks" | "context" | "daily">(initialTab);
  const [windowHours, setWindowHours] = useState(() => reminderWindow(reminder, Date.now()));
  const [landing, setLanding] = useState(reminder);
  const [stateFilter, setStateFilter] = useState<StateFilter>("all");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [target, setTarget] = useState<SessionTarget | null>(null);
  const daily = tab === "daily";
  const { feed, loading, refreshing, error, lastUpdatedAt, reload } =
    useSessionsFeed(windowHours, tab === "tasks" || daily, daily, tab === "context" || daily);
  const { currency } = useCurrencyPref();

  const sessions = useMemo(() => feed?.sessions ?? [], [feed]);
  const now = feed?.generated_at ?? Date.now();

  const [livePage, setLivePage] = useState(0);
  const { sources, running, totalTokens, totalRequests, unpriced, totalCost } = useMemo(() => {
    const sources = new Set<string>();
    let running = 0, totalTokens = 0, totalRequests = 0, unpriced = 0, totalCost = 0;
    for (const session of sessions) {
      sources.add(session.source);
      if (session.state === "running") running++;
      totalTokens += session.total_tokens;
      totalRequests += session.requests;
      unpriced += session.unpriced_requests ?? 0;
      totalCost += costOf(session.cost_usd, session.cost_cny, currency);
    }
    return { sources, running, totalTokens, totalRequests, unpriced, totalCost };
  }, [sessions, currency]);
  const sourceOptions = useMemo(() => [
    { value: "all", label: t("dashboard.sessions.sourceAll") },
    ...Array.from(sources, source => ({ value: source, label: sourceLabel(source) })),
  ], [sources, t]);

  const filtered = useMemo(
    () =>
      stateFilter === "all" && sourceFilter === "all" ? sessions : sessions.filter((session) => {
        if (stateFilter !== "all" && session.state !== stateFilter) return false;
        if (sourceFilter !== "all" && session.source !== sourceFilter)
          return false;
        return true;
      }),
    [sessions, stateFilter, sourceFilter]
  );

  const pages = Math.max(1, Math.ceil(filtered.length / LIVE_SIZE));
  const page = Math.min(livePage, pages - 1);
  const start = page * LIVE_SIZE;

  const openContext = (session: LiveSession) => {
    setTarget({
      source: session.source,
      sessionId: session.session_id,
    });
    setTab("context");
  };

  const isEmpty = feed != null && sessions.length === 0;
  const isFilteredEmpty = !isEmpty && filtered.length === 0;

  return (
    <div className="db-page">
      <header className="db-page__header">
        <PageTitleWithDesc title={t("dashboard.sessions")} desc={t(daily ? "dashboard.daily.scope" : "dashboard.sessions.desc")} />
        <div className="db-page__actions">
          {daily && onOpenQuota && (
            <button type="button" className="db-btn" onClick={onOpenQuota}>{t("dashboard.quota")}</button>
          )}
          {!daily && <DropdownMenu
            label={t("dashboard.sessions.window")}
            ariaLabel={t("dashboard.sessions.window")}
            options={WINDOWS.map((hours) => ({
              value: String(hours),
              label: t("dashboard.sessions.windowOption", { hours }),
            }))}
            value={String(windowHours)}
            onChange={(value) => { setWindowHours(Number(value)); setLivePage(0); }}
          />}
          {/* 刷新：「刷新于 …」不再常驻页头，时间收进原生提示（title 与
              aria-label 同值）；还没有成功取过数时只显示「刷新」 */}
          <button
            type="button"
            className="db-btn"
            onClick={reload}
            disabled={loading}
            title={
              lastUpdatedAt != null
                ? t("dashboard.refreshLastAt", { time: timeText(lastUpdatedAt) })
                : t("dashboard.sessions.refresh")
            }
            aria-label={
              lastUpdatedAt != null
                ? t("dashboard.refreshLastAt", { time: timeText(lastUpdatedAt) })
                : t("dashboard.sessions.refresh")
            }
          >
            <RefreshIcon
              className={`h-3.5 w-3.5 ${loading || refreshing ? "db-spin" : ""}`}
            />
            {t("dashboard.sessions.refresh")}
          </button>
        </div>
      </header>

      <div className="db-seg db-sessions__tabs" role="tablist">
        {(
          [
            ["live", "dashboard.sessions.tabLive"],
            ["tasks", "dashboard.sessions.tabTasks"],
            ["daily", "dashboard.daily.title"],
            ["context", "dashboard.sessions.tabContext"],
          ] as const
        ).map(([value, key]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            className={`db-seg__btn ${tab === value ? "db-seg__btn--active" : ""}`}
            onClick={() => setTab(value)}
          >
            {t(key)}
          </button>
        ))}
      </div>

      {error && (
        <AlertBanner type="error">
          {t("dashboard.sessions.error", { error })}
        </AlertBanner>
      )}
      {feed != null && feed.failed_sources.length > 0 && (
        <div className="db-hintbar">
          {t("dashboard.sessions.partial", {
            sources: feed.failed_sources
              .map((source) => sourceLabel(source))
              .join(" / "),
          })}
        </div>
      )}

      {!daily && <div className="db-metrics db-sessions__metrics">
        <Metric
          label={t("dashboard.sessions.metricRunning")}
          value={String(running)}
          sub={t("dashboard.sessions.metricRunningHint")}
        />
        <Metric
          label={t("dashboard.sessions.metricTokens")}
          value={formatTokensLocale(totalTokens, locale)}
          title={totalTokens.toLocaleString()}
          sub={t("dashboard.sessions.windowOption", { hours: windowHours })}
        />
        <Metric
          label={t("dashboard.sessions.metricRequests")}
          value={String(totalRequests)}
          sub={t("dashboard.sessions.metricSessions") + ` ${sessions.length}`}
        />
        <Metric
          label={t("dashboard.sessions.metricCost")}
          value={estimatedCost(totalCost, currency, unpriced)}
          title={unpriced ? t("dashboard.sessions.cost.partial", { n: unpriced }) : undefined}
          sub={unpriced ? t("dashboard.sessions.cost.missing", { n: unpriced })
            : currency.toUpperCase() + " · " + t("dashboard.sessions.metricSources") + " " + sources.size}
        />
      </div>}

      {loading && feed == null ? (
        <Card>
          <div className="db-sessions__skeleton">
            {Array.from({ length: 6 }).map((_, index) => (
              <Skeleton key={index} className="h-9 w-full" />
            ))}
          </div>
        </Card>
      ) : daily ? (
        feed && <DailyReport key={feed.generated_at} feed={feed} currency={currency}
          stale={!!error || refreshing}
          renderContext={(members, focus, pick) => (
            <ContextPanel sessions={members} target={{source: focus.source, sessionId: focus.session_id}} onPick={pick} now={now} />
          )} />
      ) : isEmpty && !(tab === "tasks" && landing) ? (
        <EmptyState
          title={t("dashboard.sessions.emptyTitle")}
          hint={t("dashboard.sessions.emptyHint")}
          action={
            <button type="button" className="db-btn mt-1" onClick={reload}>
              {t("dashboard.sessions.refresh")}
            </button>
          }
        />
      ) : tab === "live" ? (
        <Card
          title={t("dashboard.sessions.tabLive")}
          sub={t("dashboard.sessions.usageHint")}
          action={
            <div className="db-sessions__filters">
              <DropdownMenu
                label={t("dashboard.sessions.filterState")}
                ariaLabel={t("dashboard.sessions.filterState")}
                options={[
                  { value: "all", label: t("dashboard.sessions.stateAll") },
                  { value: "running", label: t("dashboard.sessions.stateRunning") },
                  { value: "idle", label: t("dashboard.sessions.stateIdle") },
                ]}
                value={stateFilter}
                onChange={(value) => { setStateFilter(value as StateFilter); setLivePage(0); }}
              />
              <DropdownMenu
                label={t("dashboard.sessions.filterSource")}
                ariaLabel={t("dashboard.sessions.filterSource")}
                options={sourceOptions}
                value={sourceFilter}
                onChange={value => { setSourceFilter(value); setLivePage(0); }}
              />
            </div>
          }
        >
          {isFilteredEmpty ? (
            <EmptyState
              title={t("dashboard.sessions.emptyFilteredTitle")}
              hint={t("dashboard.sessions.emptyFilteredHint")}
            />
          ) : (
            <>
              <SessionPager page={page} pages={pages} onChange={setLivePage} />
              <LiveTable
                sessions={filtered.slice(start, start + LIVE_SIZE)}
                now={now}
                currency={currency}
                onOpen={openContext}
              />
            </>
          )}
        </Card>
      ) : tab === "tasks" ? (
        <Card title={t("dashboard.sessions.tabTasks")} sub={t("dashboard.sessions.tasks.desc")}>
          <TaskTimeline
            reminder={landing}
            onDismiss={() => setLanding(undefined)}
            generatedAt={now}
            windowHours={windowHours}
            sessions={sessions}
            currency={currency}
            onOpen={(session) => {
              if (!filtered.includes(session)) {
                setStateFilter("all");
                setSourceFilter("all");
                setLivePage(0);
              }
              openContext(session);
            }}
          />
        </Card>
      ) : (
        <Card
          title={t("dashboard.sessions.tabContext")}
          sub={t("dashboard.sessions.context.desc")}
        >
          <ContextPanel
            sessions={filtered}
            target={target}
            onPick={openContext}
            now={now}
          />
        </Card>
      )}
    </div>
  );
}
