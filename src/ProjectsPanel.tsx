import { Fragment, useEffect, useRef, useState } from "react";
import type {
  Currency,
  ProjectSummary,
  RangePreset,
  SessionSummary,
} from "./types";
import { getProjectSessions, getProjects } from "./api";
import { formatCost, formatMs, formatResetStamp, formatTokens, formatTps } from "./format";
import { sourceMeta } from "./agentVisibility";
import { resolveRange } from "./RangePicker";
import { useI18n } from "./i18n";
import { BtnSecondary, EmptyState, LoadingState } from "./layout";
import { DropdownMenu } from "./DropdownMenu";
import { BrandTile } from "./BrandTile";
import { CardHead } from "./panelCards";
import { SOURCE_BRAND } from "./ModelSpeedPanel";
import type { BrandIconName } from "./BrandIcon";

interface Props {
  /** 与 StatsPanel 顶栏共享的时间范围状态（沿用现有范围传递方式） */
  preset: RangePreset;
  custom: { from: string; to: string };
  currency: Currency;
  fxRate: number;
}

/** 会话分页大小（后端 limit 参数口径） */
const PAGE_SIZE = 50;

/** 项目行图标块（设计稿 UI["folder"] + .tile.neutral：中性底 + 灰图标） */
const ICON_FOLDER = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.3a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" />
  </svg>
);

/** 会话工具行的返回箭头（设计稿「← 返回项目列表」文字按钮） */
const ICON_BACK = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="m15 6-6 6 6 6" />
  </svg>
);

/** 项目行花费：主行当前币种（人民币按汇率折算，与汇总页同款），美元作小字附注 */
function CostCell({
  usd,
  currency,
  fxRate,
  size = "sm",
}: {
  usd: number;
  currency: Currency;
  fxRate: number;
  size?: "sm" | "xs";
}) {
  const main = formatCost(currency === "cny" ? usd * fxRate : usd, currency);
  return (
    <span className="text-right shrink-0">
      <span
        className={`num font-semibold text-slate-900/85 block ${
          size === "sm" ? "text-[11px]" : "text-[10px]"
        }`}
      >
        {main}
      </span>
      {currency === "cny" && usd !== 0 && (
        <span className="num text-[9px] text-slate-700/45 block">
          ${usd < 0.01 && usd > 0 ? usd.toFixed(4) : usd.toFixed(2)}
        </span>
      )}
    </span>
  );
}

/** 会话起止时间：同日「MM-DD HH:mm ~ HH:mm」，跨日两端完整「MM-DD HH:mm」 */
function sessionTimeText(first: number, last: number): string {
  const a = formatResetStamp(first);
  const b = formatResetStamp(last);
  return a.slice(0, 5) === b.slice(0, 5) ? `${a} ~ ${b.slice(6)}` : `${a} ~ ${b}`;
}

/** 在路径最后一个「/」后插入换行机会（<wbr>，样式配合容器的
 *  overflow-wrap:anywhere）：窄窗下路径优先在目录段末断行；断不开时按
 *  - 自然断（hyphen 是合法断点，不算词中断）；整段放不下才字内兜底。
 *  完整路径始终在行 title。不用 inline-block 拆段——WKWebView 的
 *  -webkit-box 给 atomic inline 多算一行，两行内容会误带省略号。 */
function PathSplit({ path }: { path: string }) {
  const i = path.lastIndexOf("/");
  if (i < 0 || i >= path.length - 1) return <>{path}</>;
  return (
    <>
      {path.slice(0, i + 1)}
      <wbr />
      {path.slice(i + 1)}
    </>
  );
}

/** 项目列表的一行（整行按钮）：32px 中性文件夹块 + 项目名 + 花费 /
 *  胶囊行（Token · 请求 · 会话）/ 来源占比堆叠条 / 前二来源图例 + 其余个数 */
function ProjectRow({
  project,
  currency,
  fxRate,
  onOpen,
}: {
  project: ProjectSummary;
  currency: Currency;
  fxRate: number;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const agents = [...project.by_agent]
    .filter((a) => a.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);
  const agentTokens = agents.reduce((s, a) => s + a.tokens, 0);
  // 图例只列占比最高的两个来源（原版逐个列出，来源多时折成三四行），
  // 其余收进「+N」，悬浮提示给完整名单与占比
  const topAgents = agents.slice(0, 2);
  const restAgents = agents.slice(2);
  const pctOf = (tokens: number) =>
    agentTokens > 0 ? Math.round((tokens / agentTokens) * 100) : 0;
  const restTitle = restAgents
    .map((a) => `${sourceMeta(a.source).label} ${pctOf(a.tokens)}%`)
    .join(" · ");

  return (
    <button type="button" onClick={onOpen} className="p-prow">
      <div className="p-prow__top">
        <span className="p-tile p-tile--neutral p-prow__tile" aria-hidden>
          {ICON_FOLDER}
        </span>
        <span
          className={`p-prow__name${project.is_unknown ? " p-prow__name--unknown" : ""}`}
          title={project.display_path ?? undefined}
        >
          {project.is_unknown ? (
            t("projects.unknown")
          ) : (
            project.display_path && <PathSplit path={project.display_path} />
          )}
        </span>
        <span className="p-prow__cost">
          <CostCell usd={project.cost_usd} currency={currency} fxRate={fxRate} />
        </span>
      </div>
      <div className="p-prow__chips">
        <span title={t("common.totalTokens")} className="num">
          {formatTokens(project.total_tokens)} Token
        </span>
        <span title={t("common.requests")}>
          {t("common.requests")} {formatTokens(project.requests)}
        </span>
        <span title={t("projects.sessionCount", { count: project.sessions })}>
          {t("projects.sessionCount", { count: project.sessions })}
        </span>
      </div>
      {agents.length > 0 && agentTokens > 0 && (
        <>
          {/* 堆叠条：宽度按 tokens 归一化，段间 2px 缝（border 画卡片底色，
              与汇总页 Token 构成条同款做法）；段色 = 来源品牌色 */}
          <div className="p-prow__stack" title={t("projects.agentMix")}>
            {agents.map((a) => (
              <i
                key={a.source}
                style={{
                  width: `${(a.tokens / agentTokens) * 100}%`,
                  background: sourceMeta(a.source).color,
                }}
              />
            ))}
          </div>
          <div className="p-prow__legend">
            {topAgents.map((a) => {
              const meta = sourceMeta(a.source);
              return (
                <span key={a.source} title={`${meta.label} ${formatTokens(a.tokens)} Token`}>
                  <i
                    className="p-prow__legenddot"
                    style={{ background: meta.color }}
                    aria-hidden
                  />
                  {meta.label} {pctOf(a.tokens)}%
                </span>
              );
            })}
            {restAgents.length > 0 && (
              <span className="p-prow__legendmore" title={restTitle}>
                +{restAgents.length}
              </span>
            )}
          </div>
        </>
      )}
    </button>
  );
}

/** 会话列表的一行：时间 + 来源（品牌块 + 名字）/ 模型胶囊 / 指标细点行 */
function SessionRow({
  session,
  currency,
  fxRate,
}: {
  session: SessionSummary;
  currency: Currency;
  fxRate: number;
}) {
  const { t } = useI18n();
  const shownModels = session.models.slice(0, 3);
  const hiddenModels = session.models.length - shownModels.length;
  const brand: BrandIconName | undefined = SOURCE_BRAND[session.source];
  const meta = sourceMeta(session.source);

  // 第三行指标（灰色细点隔开、可折行不截断）：输入 / 输出 / 缓存读 /
  // 缓存写 / 请求 / 速度（近似口径带 ≈）/ 首字，与改版前同一份口径
  const metrics: { label: string; value: string; title: string }[] = [
    {
      label: t("projects.in"),
      value: formatTokens(session.input_tokens),
      title: t("projects.in"),
    },
    {
      label: t("projects.out"),
      value: formatTokens(session.output_tokens),
      title: t("projects.out"),
    },
    ...(session.cache_read_tokens > 0
      ? [
          {
            label: t("projects.cacheRead"),
            value: formatTokens(session.cache_read_tokens),
            title: t("projects.cacheRead"),
          },
        ]
      : []),
    ...(session.cache_write_tokens > 0
      ? [
          {
            label: t("projects.cacheWrite"),
            value: formatTokens(session.cache_write_tokens),
            title: t("projects.cacheWrite"),
          },
        ]
      : []),
    {
      label: t("common.requests"),
      value: formatTokens(session.requests),
      title: t("common.requests"),
    },
    ...(session.speed_tps != null
      ? [
          {
            label: t("projects.speed"),
            // request_average 为请求平均近似值：与主面板/汇总页同款
            // ≈ 前缀风格（generation 口径不带）
            value: `${session.speed_quality === "request_average" ? "≈" : ""}${formatTps(session.speed_tps)} t/s`,
            title: t("common.avgSpeed"),
          },
        ]
      : []),
    ...(session.ttft_ms != null
      ? [
          {
            label: t("projects.ttft"),
            value: formatMs(session.ttft_ms),
            title: t("common.ttft"),
          },
        ]
      : []),
  ];

  return (
    <div className="p-sessrow">
      <div className="p-sessrow__top">
        <span className="p-sessrow__time num" title={session.session_id}>
          {sessionTimeText(session.first_at, session.last_at)}
        </span>
        <span className="p-sessrow__src" title={meta.label}>
          {brand ? (
            <BrandTile brand={brand} color={meta.color} size={14} />
          ) : (
            <span className="p-sessrow__srcnone" aria-hidden />
          )}
          <span className="p-sessrow__srclabel">{meta.label}</span>
        </span>
        <span className="p-sessrow__end">
          {session.wall_duration_ms > 0 && (
            <span className="p-sessrow__dur num" title={t("projects.duration")}>
              {formatMs(session.wall_duration_ms)}
            </span>
          )}
          <CostCell usd={session.cost_usd} currency={currency} fxRate={fxRate} size="xs" />
        </span>
      </div>
      <div className="p-sessrow__models">
        {shownModels.map((m) => (
          <span key={m} className="p-sessrow__model" title={m}>
            {m}
          </span>
        ))}
        {hiddenModels > 0 && (
          <span className="p-sessrow__modelmore">+{hiddenModels}</span>
        )}
      </div>
      <div className="p-sessrow__metrics">
        {metrics.map((it, i) => (
          <Fragment key={it.label}>
            {i > 0 && <i aria-hidden />}
            <span title={it.title}>
              {it.label} <b className="num">{it.value}</b>
            </span>
          </Fragment>
        ))}
      </div>
    </div>
  );
}

/**
 * 项目 / 会话浏览器（统计面板「项目」标签页）。
 *
 * 数据不进 DataCache 30s 轮询：进入标签页（组件挂载）或范围变化时按需拉取
 * get_projects；下钻会话列表分页拉 get_project_sessions。
 */
export function ProjectsPanel({ preset, custom, currency, fxRate }: Props) {
  const { t } = useI18n();
  const [fromMs, toMs] = resolveRange(preset, custom);

  // ===== 项目列表 =====
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projectsReqId = useRef(0);

  const loadProjects = () => {
    const reqId = ++projectsReqId.current;
    setLoading(true);
    setError(null);
    getProjects(fromMs, toMs)
      .then((list) => {
        if (reqId !== projectsReqId.current) return;
        // 已知项目按花费降序，未知项目置底
        const sorted = [...list].sort(
          (a, b) =>
            Number(a.is_unknown) - Number(b.is_unknown) ||
            b.cost_usd - a.cost_usd
        );
        setProjects(sorted);
      })
      .catch((e) => {
        if (reqId !== projectsReqId.current) return;
        setError(String(e));
      })
      .finally(() => {
        if (reqId === projectsReqId.current) setLoading(false);
      });
  };

  // resolveRange 的 toMs 含 Date.now()，每次渲染都是新值，不可作为 effect 依赖；
  // 改用稳定的 preset/custom，loadProjects 闭包内的 fromMs/toMs 在触发时即最新值。
  useEffect(() => {
    loadProjects();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset, custom]);

  // ===== 会话下钻 =====
  const [sel, setSel] = useState<ProjectSummary | null>(null);
  const [sourceFilter, setSourceFilter] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const sessionsReqId = useRef(0);

  const openProject = (p: ProjectSummary) => {
    setSel(p);
    setSourceFilter(null);
    setSessions([]);
    setSessionTotal(0);
    setSessionsError(null);
  };

  const backToList = () => {
    setSel(null);
    setSessions([]);
    setSessionTotal(0);
    setSessionsError(null);
  };

  /** 拉取一页会话；append=false 时重置列表（筛选/翻首页） */
  const loadSessions = (offset: number, append: boolean) => {
    if (!sel) return;
    const reqId = ++sessionsReqId.current;
    if (append) setLoadingMore(true);
    else setSessionsLoading(true);
    setSessionsError(null);
    getProjectSessions(sel.key, fromMs, toMs, sourceFilter, offset, PAGE_SIZE)
      .then((page) => {
        if (reqId !== sessionsReqId.current) return;
        setSessionTotal(page.total);
        setSessions((prev) => (append ? [...prev, ...page.items] : page.items));
      })
      .catch((e) => {
        if (reqId !== sessionsReqId.current) return;
        setSessionsError(String(e));
      })
      .finally(() => {
        if (reqId !== sessionsReqId.current) return;
        setSessionsLoading(false);
        setLoadingMore(false);
      });
  };

  // 下钻页/筛选/范围变化 → 重新拉第一页
  useEffect(() => {
    if (sel) loadSessions(0, false);
    // sel 变化由 openProject 触发；此处响应 sel/sourceFilter/范围
    // resolveRange 的 toMs 含 Date.now()，不可作为 effect 依赖，改用稳定的 preset/custom
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, sourceFilter, preset, custom]);

  const hasMore = sel != null && sessions.length < sessionTotal;
  // 该项目出现过的 Agent 来源（按 tokens 降序），作为筛选下拉选项
  const filterOptions = sel
    ? [...sel.by_agent]
        .filter((a) => a.sessions > 0)
        .sort((a, b) => b.tokens - a.tokens)
        .map((a) => a.source)
    : [];
  const selName = sel
    ? sel.is_unknown
      ? t("projects.unknown")
      : sel.display_path ?? sel.key
    : "";

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* 下钻页工具行：返回 + 项目名 + Agent 筛选（列表页无工具行，范围用
          外壳共享时间范围行）。窄容器放不下「{name} 的会话」整句时只显示
          项目名（两个 span 由 CSS 容器查询切换），完整文案进 title */}
      {sel && (
        <div className="p-sesshead">
          <button type="button" onClick={backToList} className="p-sesshead__back">
            {ICON_BACK}
            {t("projects.back")}
          </button>
          <span
            className="p-sesshead__name"
            title={`${t("projects.sessionsOf", { name: selName })} · ${selName}`}
          >
            <span className="p-sesshead__namefull">
              {t("projects.sessionsOf", { name: selName })}
            </span>
            {/* 短名按项目列表行同款规则拆段：不在词中间断开（1.4） */}
            <span className="p-sesshead__nameshort">
              {sel.is_unknown ? selName : <PathSplit path={selName} />}
            </span>
          </span>
          {/* 会话来源筛选：共用 DropdownMenu（与外壳设备筛选同款胶囊观感，
              作用域见 index.css 的 .p-sesshead .p-device）；空值哨兵沿用
              原 select 语义（"" = 全部 → 回写 null），align=end 让弹层贴
              行尾右缘，窄面板内不探出边界 */}
          <DropdownMenu
            className="p-device p-sesshead__filter"
            align="end"
            title={t("projects.agentFilter")}
            ariaLabel={t("projects.agentFilter")}
            options={[
              { value: "", label: t("projects.all") },
              ...filterOptions.map((s) => ({
                value: s,
                label: sourceMeta(s).label,
              })),
            ]}
            value={sourceFilter ?? ""}
            onChange={(next) => setSourceFilter(next || null)}
          />
        </div>
      )}

      <div className="panel-body">
        {/* ===== 项目列表页 ===== */}
        {!sel &&
          (loading || projects === null ? (
            <LoadingState />
          ) : error ? (
            <EmptyState title={t("projects.loadFail", { msg: error })} />
          ) : projects.length === 0 ? (
            <EmptyState
              title={t("projects.empty")}
              hint={t("projects.emptyHint")}
            />
          ) : (
            <>
              <section className="p-card--frame p-plist">
                <CardHead
                  title={t("projects.tab")}
                  end={
                    <span className="p-plist__count num">
                      {t("projects.count", { n: projects.length })}
                    </span>
                  }
                />
                <div className="p-plist__rows">
                  {projects.map((p) => (
                    <ProjectRow
                      key={p.key}
                      project={p}
                      currency={currency}
                      fxRate={fxRate}
                      onOpen={() => openProject(p)}
                    />
                  ))}
                </div>
              </section>
              <div className="flex justify-center">
                <BtnSecondary onClick={loadProjects} className="text-[10px]!">
                  {t("common.refresh")}
                </BtnSecondary>
              </div>
            </>
          ))}

        {/* ===== 会话列表页 ===== */}
        {sel &&
          (sessionsLoading ? (
            <LoadingState />
          ) : sessions.length === 0 ? (
            sessionsError ? (
              <EmptyState
                title={t("projects.sessionsLoadFail", { msg: sessionsError })}
              />
            ) : (
              <EmptyState title={t("projects.sessionsEmpty")} />
            )
          ) : (
            <>
              {/* 加载更多失败但已有数据：红色小字（title 完整原因），
                  已加载的列表照常展示 */}
              {sessionsError && (
                <div className="p-snote p-snote--danger" title={sessionsError}>
                  {t("projects.sessionsLoadFail", { msg: sessionsError })}
                </div>
              )}
              <section className="p-card--frame">
                <div className="p-sesslist">
                  {sessions.map((s) => (
                    <SessionRow
                      key={s.session_id + s.first_at}
                      session={s}
                      currency={currency}
                      fxRate={fxRate}
                    />
                  ))}
                </div>
              </section>
              {hasMore ? (
                <div className="flex justify-center">
                  <BtnSecondary
                    onClick={() => loadSessions(sessions.length, true)}
                    disabled={loadingMore}
                    className="text-[10px]!"
                  >
                    {loadingMore
                      ? t("projects.loadingMore")
                      : t("projects.loadMore", {
                          loaded: sessions.length,
                          total: sessionTotal,
                        })}
                  </BtnSecondary>
                </div>
              ) : (
                <div className="p-sesslist__end">{t("projects.noMore")}</div>
              )}
            </>
          ))}
      </div>
    </div>
  );
}
