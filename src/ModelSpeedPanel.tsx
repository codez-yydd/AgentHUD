import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ModelSpeedStat, RangePreset } from "./types";
import { getModelSpeed } from "./api";
import { rangeToMs, formatSeconds, formatTokens, formatTps } from "./format";
import { displayModelName } from "./modelName";
import { useI18n } from "./i18n";
import { useNow } from "./nowClock";
import type { MessageKey } from "./i18n";
import { sourceMeta } from "./agentVisibility";
import { BrandTile } from "./BrandTile";
import { BtnSecondary, EmptyState, LoadingState } from "./layout";
import { CardHead } from "./panelCards";
import type { BrandIconName } from "./BrandIcon";

/** 数据口径（与后端 scope 参数一致：local = 仅本机；all = 全部设备，并入
 *  同步服务端上其他设备的明细——远端行只进近似口径样本池，见后端模块头）。
 *  状态在外壳 StatsPanel（口径开关在外壳第二行的 trailing 槽），经 props 传入 */
export type SpeedScope = "local" | "all";

/** 后端来源名 → 品牌图标（速度页需要的正向映射；label 与品牌色统一走
 *  agentVisibility 的 sourceMeta——那里同时登记了 opencode / minimaxcode
 *  两个后端异名，与项目页会话来源、报告图例同一份口径。compare/model.ts
 *  的 AGENT_META 是反向映射且无 brand 字段，不改它的公共结构）。
 *  导出给项目页会话行复用（同一份后端来源命名空间） */
export const SOURCE_BRAND: Partial<Record<string, BrandIconName>> = {
  zcode: "zai",
  codex: "codex",
  claude: "claude",
  kimi: "kimi",
  dsh: "dsh",
  opencode: "opencodego",
  minimaxcode: "minimax",
};

function sortByP50(rows: ModelSpeedStat[]): ModelSpeedStat[] {
  return [...rows].sort((a, b) => {
    if (a.p50Tps == null && b.p50Tps == null) {
      return b.requests - a.requests || a.modelId.localeCompare(b.modelId);
    }
    if (a.p50Tps == null) return 1;
    if (b.p50Tps == null) return -1;
    return b.p50Tps - a.p50Tps || b.requests - a.requests;
  });
}

function tps(value: number | null): string {
  return value == null ? "—" : formatTps(value);
}

function seconds(value: number | null): string {
  return value == null ? "—" : formatSeconds(value);
}

function percent(value: number | null): string {
  return value == null ? "—" : `${Math.round(value * 100)}%`;
}

/** 数据口径切换（本机 / 全部）：外壳第二行 trailing 槽的小分段（设计稿
 *  .seg.mini.scope），样式见 index.css 的 .p-scope；由 StatsPanel 挂在
 *  速度页那一档的时间范围行右侧 */
export function SpeedScopeToggle({
  scope,
  onChange,
}: {
  scope: SpeedScope;
  onChange: (scope: SpeedScope) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="p-scope" role="tablist" aria-label={t("speed.scopeLabel")}>
      {(["local", "all"] as const).map((item) => (
        <button
          key={item}
          type="button"
          role="tab"
          aria-selected={scope === item}
          title={item === "all" ? t("speed.scopeAllTitle") : undefined}
          className="p-scope__item"
          onClick={() => onChange(item)}
        >
          {item === "local" ? t("speed.scopeLocal") : t("speed.scopeAll")}
        </button>
      ))}
    </div>
  );
}

/** 模型排行里的一段（设计稿 .mrow）：排名 + 模型名 + 主数值 / 来源行 /
 *  相对最快条 / 慢·平均·快·首字四格 / 输入输出耗时请求四行明细 */
function SpeedModelRow({
  model,
  rank,
  maxP50,
}: {
  model: ModelSpeedStat;
  rank: number;
  maxP50: number;
}) {
  const { t } = useI18n();
  // 近似口径（导入库 request_average：按请求总耗时折算、含首字延迟）：
  // ≈ 标记放在 label 侧（"≈P50"/"≈慢" 等，label 文本小放得下）而不是数值
  // 本体——260px 窄窗的格子 value 仅约 20px，"≈53.4" 会被截成 "≈5…"
  //（对齐日志页 LogTable 的 ≈ 约定，但位置随窄窗形态挪到 label）；
  // title 挂口径说明；generation（zcode 精确）与 null（无样本 → —）不加
  const approximate = model.speedQuality === "request_average";
  const approxTitle = t(approximate ? "speed.approxHint" : "speed.streamHint");
  const speedLabel = (key: MessageKey) => (approximate ? `≈${t(key)}` : t(key));
  const primarySpeed = model.p50Tps ?? model.avgTps;
  const ratio = model.p50Tps != null && maxP50 > 0 ? model.p50Tps / maxP50 : 0;
  const lowSuccess = model.successRate != null && model.successRate < 0.95;
  // 模型名旁标注速度合格样本数（≠总请求数：无可信生成区间的请求不产生
  // 速度样本）；总请求数在明细区「请求」行展示
  const sampleText =
    model.speedSampleCount == null
      ? t("speed.samplesNone")
      : t("speed.speedSamples", { n: formatTokens(model.speedSampleCount) });
  // 来源品牌块 + 来源名 + 渠道胶囊：来源行放不下时折行不截断（设计稿为
  // 单行省略，窄窗会挤压出省略号，改为换行保住全部信息；title 给全量）
  const brand = SOURCE_BRAND[model.source];
  const sourceLabel = brand ? sourceMeta(model.source).label : t("speed.sourceUnknown");
  const sourceTitle = model.provider ? `${sourceLabel} · ${model.provider}` : sourceLabel;

  return (
    <article className="p-sprow">
      <div className="p-sprow__top">
        <span className="p-sprow__rank num">{rank + 1}</span>
        <span className="p-sprow__name" title={model.modelId}>
          {displayModelName(model.modelId)}
        </span>
        {lowSuccess && <span className="p-sprow__warndot" title={t("speed.lowSuccessTip")} />}
        <span className="p-sprow__val num" title={approxTitle}>
          {tps(primarySpeed)}
          <small>t/s</small>
        </span>
      </div>

      <div className="p-sprow__src">
        {brand ? (
          <BrandTile brand={brand} color={sourceMeta(model.source).color} size={14} />
        ) : (
          <span className="p-sprow__srcnone" aria-hidden />
        )}
        <b className="p-sprow__srcname" title={sourceTitle}>
          {sourceLabel}
        </b>
        {model.provider && (
          <span className="p-sprow__prov" title={model.provider}>
            {model.provider}
          </span>
        )}
        <span className="p-sprow__samples" title={sampleText}>
          {sampleText}
        </span>
      </div>

      {/* 相对最快：条只表达「相对最快」这一件事（主数值就在本段右上角，
          不再按绝对速度染绿/黄/红），长度 = 相对最快的百分比 */}
      <div
        className="p-sprow__bar"
        aria-label={t("speed.relativeSpeed", { pct: Math.round(ratio * 100) })}
      >
        <span className="p-sprow__barlabel">{t("speed.relativeLabel")}</span>
        <span className="p-qbar">
          <i
            style={{
              width: `${Math.min(Math.max(ratio * 100, 0), 100)}%`,
              background: "var(--p-accent)",
            }}
          />
        </span>
        <span className="p-sprow__barpct num">{Math.round(ratio * 100)}%</span>
      </div>

      <div className="p-sprow__mm">
        <div>
          <span>{speedLabel("speed.p10")}</span>
          <b className="num" title={approxTitle}>
            {tps(model.p10Tps)}
          </b>
        </div>
        <div>
          <span>{speedLabel("speed.p50")}</span>
          <b className="num" title={approxTitle}>
            {tps(model.p50Tps)}
          </b>
        </div>
        <div>
          <span>{speedLabel("speed.p90")}</span>
          <b className="num" title={approxTitle}>
            {tps(model.p90Tps)}
          </b>
        </div>
        <div>
          <span>{t("speed.ttft")}</span>
          <b className="num">{seconds(model.ttftAvgMs)}</b>
        </div>
      </div>

      {/* 四行明细（设计稿 .sdetail）：两列文字、可折行、不截断 */}
      <div className="p-sprow__detail">
        <div>
          <span>{t("speed.inputShort")}</span>
          <b className="num">
            {t("speed.averagePeak", {
              avg: formatTokens(model.inAvg),
              max: formatTokens(model.inMax),
            })}
          </b>
        </div>
        <div>
          <span>{t("speed.outputShort")}</span>
          <b className="num">
            {t("speed.averagePeak", {
              avg: formatTokens(model.outAvg),
              max: formatTokens(model.outMax),
            })}
          </b>
        </div>
        <div>
          <span>{t("speed.latencyShort")}</span>
          <b className="num">
            {t("speed.averageSlower", {
              avg: seconds(model.durAvgMs),
              slow: seconds(model.durP90Ms),
            })}
          </b>
        </div>
        <div className={lowSuccess ? "p-sprow__dline--warn" : undefined}>
          <span>{t("speed.samplesShort")}</span>
          <b className="num">
            {t("speed.requestSummary", {
              n: String(model.requests),
              pct: percent(model.successRate),
            })}
          </b>
        </div>
      </div>
    </article>
  );
}

interface Props {
  /** 底栏刷新按钮触发的重查令牌（全局 ↻ 时递增；速度页不在 DataCache 体系内） */
  refreshToken?: number;
  /** 与外壳共享的时间范围（StatsPanel 从 useDataCache() 取了传入；
   *  今日由后端以同一时刻取本地日界与上界，其余档位按 rangeToMs 折算） */
  preset: RangePreset;
  custom: { from: string; to: string };
  /** 数据口径（开关在外壳第二行，状态与持久化在 StatsPanel） */
  scope: SpeedScope;
}

/**
 * 模型速度统计页（统计面板「速度」标签页）。
 *
 * 本地库即席查询，不在 DataCache 缓存体系内：挂载 / 时间范围 / 口径变化 /
 * 底栏刷新令牌时按需重查，另有 30 秒静默自动刷新（不置 loading、失败保留
 * 旧数据）。时间范围用外壳第二行的全局控件，本页不再自管。
 */
export function ModelSpeedPanel({ refreshToken = 0, preset, custom, scope }: Props) {
  const { t } = useI18n();
  const [stats, setStats] = useState<ModelSpeedStat[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 远端拉取是否失败（仅"全部设备"口径下可能为 true；失败时本机数据照常，
  // 页面弱提示而非报错——对齐日志页 failed_sources 的容错精神）
  const [remoteFailed, setRemoteFailed] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  // 「xx 秒前」刷新时间显示用时钟：收敛为共享 context（内存压降专项 6）
  const now = useNow();

  // 请求序号（竞态守卫）：scope=all 含远端 HTTP（连接 2s / 总 5s 超时），
  // 本机 SQLite 亚秒返回——切口径 / 时间范围 / 底栏刷新可与在途请求并发，
  // 慢的旧响应后到会覆盖新数据（数据与切换钮相反）、污染 error。序号递增
  // 后，旧请求的 then / catch / finally 三条路径全部静默丢弃（setStats /
  // setRemoteFailed / setUpdatedAt / setError / setAutoFailMsg 五个 setter
  // 全被守卫覆盖）；页内不再有刷新按钮（底栏刷新联动 + 30 秒静默刷新），
  // 静默路径连 error 也不置——失败保留已展示数据，下一次刷新自愈
  const requestSeq = useRef(0);

  // 30 秒静默刷新最近一次失败的原因（成功即清）：不改 error / 不清数据，
  // 只在顶部卡底行弱提示——旧数据仍在展示，「数据截至 …」一直在变老但
  // 用户看不出查询已经失败
  const [autoFailMsg, setAutoFailMsg] = useState<string | null>(null);

  const load = useCallback(
    (resetError: boolean, silent = false) => {
      const seq = ++requestSeq.current;
      if (resetError) setError(null);
      // 今日不传显式窗口，让后端用同一个 now 确定本地日界和 now+1 上界；
      // 其余预设/自定义再由 rangeToMs 折算。rangeToMs 的 toMs 含
      // Date.now()，每次渲染都是新值，不可作为 effect 依赖——依赖写稳定的
      // preset/custom/scope，触发时取值即最新区间（ProjectsPanel 同款注释）
      const request =
        preset === "today"
          ? getModelSpeed(0, scope)
          : (() => {
              const [fromMs, toMs] = rangeToMs(preset, custom);
              return getModelSpeed(0, scope, { fromMs, toMs });
            })();
      request
        .then((resp) => {
          if (seq !== requestSeq.current) return;
          setStats(resp.stats);
          setRemoteFailed(resp.remoteFailed);
          setUpdatedAt(Date.now());
          setError(null);
          setAutoFailMsg(null);
        })
        .catch((e) => {
          if (seq !== requestSeq.current) return;
          if (!silent) {
            setError(String(e));
            return;
          }
          // 静默路径失败：底部行换成琥珀「自动刷新失败」（title 带原因），
          // 下一次刷新成功恢复绿点「每 30 秒自动更新」
          setAutoFailMsg(String(e));
        });
    },
    [preset, custom, scope]
  );

  // 首帧 + preset/custom/scope/refreshToken 变化即重查；30 秒静默自动刷新
  useEffect(() => {
    let cancelled = false;
    load(true);
    const timer = window.setInterval(() => {
      if (!cancelled) load(false, true);
    }, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [load, refreshToken]);

  const rows = useMemo(() => (stats ? sortByP50(stats) : []), [stats]);
  const maxP50 = rows.reduce((max, row) => Math.max(max, row.p50Tps ?? 0), 0);
  const overview = useMemo(() => {
    const requests = rows.reduce((sum, row) => sum + row.requests, 0);
    const availableSpeeds = rows.filter((row) => row.p50Tps != null);
    const streams = availableSpeeds.filter((row) => row.speedQuality === "generation");
    const speedRows = streams.length > 0 ? streams : availableSpeeds;
    const approximate = speedRows.some((row) => row.speedQuality === "request_average");
    const meanP50 = speedRows.length > 0
      ? speedRows.reduce((sum, row) => sum + (row.p50Tps ?? 0), 0) / speedRows.length
      : null;
    const successRows = rows.filter((row) => row.successRate != null);
    // 成功率权重用本机行数：后端 successRate 的分母只算本机行（远端行无
    // status 列），权重用 requests 会在全部设备口径下被远端行稀释失真；
    // 本机模式 localRequests == requests，行为不变
    const successRequests = successRows.reduce((sum, row) => sum + row.localRequests, 0);
    const success = successRequests > 0
      ? successRows.reduce((sum, row) => sum + row.localRequests * (row.successRate ?? 0), 0) / successRequests
      : null;
    return { requests, meanP50, success, approximate };
  }, [rows]);

  // 最快值取排序后首个有 p50 的行：该行可能来自 request_average 来源，
  // hero 的 ≈ 标记与该卡片保持一致（标签侧的同一形态），避免同一数字
  // 两处口径标记不同
  const fastestRow = rows.find((row) => row.p50Tps != null);
  const fastest = fastestRow?.p50Tps ?? null;
  const fastestApprox = fastestRow?.speedQuality === "request_average";
  const stamp = updatedAt == null ? "" : new Date(updatedAt).toTimeString().slice(0, 8);
  const ago = updatedAt == null ? 0 : Math.max(0, Math.round((now - updatedAt) / 1000));

  // 标签悬浮提示的三段说明：本页定位 + 口径范围 + 最快值的口径
  const heroTitle = fastestRow
    ? [
        t("speed.subtitle"),
        t("speed.fastestHint"),
        t(fastestApprox ? "speed.approxHint" : "speed.streamHint"),
      ].join("\n")
    : t("speed.subtitle");

  const content =
    stats === null ? (
      error ? (
        <EmptyState
          title={t("speed.loadFailed")}
          action={
            <>
              <div className="p-sstate__reason">{error}</div>
              <BtnSecondary onClick={() => load(true)} className="text-[10px]!">
                {t("speed.retry")}
              </BtnSecondary>
            </>
          }
        />
      ) : (
        <LoadingState />
      )
    ) : rows.length === 0 ? (
      <EmptyState
        title={t("speed.empty")}
        hint={t("speed.emptyHint")}
        action={
          <BtnSecondary onClick={() => load(true)} className="text-[10px]!">
            {t("speed.refresh")}
          </BtnSecondary>
        }
      />
    ) : (
      <section className="p-card--frame p-srank">
        <CardHead
          title={t("speed.ranking")}
          end={
            <span className="p-srank__count num">
              {t("speed.modelCount", { n: rows.length })}
            </span>
          }
        />
        <div className="p-srank__rows">
          {rows.map((row, index) => (
            // key 用三元组：同名模型跨来源 / 跨渠道是独立分组，modelId 会重复
            <SpeedModelRow
              key={`${row.source}:${row.provider}:${row.modelId}`}
              model={row}
              rank={index}
              maxP50={maxP50}
            />
          ))}
        </div>
      </section>
    );

  return (
    <div className="panel-body">
      {/* 顶部卡（设计稿 .shero）：左「最快平均速度」大数字 + 右 2×2 概览，
          底行左自动更新标识 / 右数据截至短句（完整句进 title） */}
      <section className="p-card--frame p-speedhero">
        <div className="p-speedhero__top">
          <div className="p-speedhero__main">
            <div className="p-speedhero__label" title={heroTitle}>
              {fastestApprox && <span aria-hidden>≈</span>}
              {t("speed.fastest")}
            </div>
            {/* 大数字单行截断兜底（260 窄窗 + 大字号档），单位 t/s 独立
                span 不参与截断 */}
            <div className="p-speedhero__value num" title={fastest == null ? undefined : tps(fastest)}>
              {tps(fastest)}
              <span className="p-speedhero__unit">t/s</span>
            </div>
            {/* 最快值所属模型（design .shero-sub）；title 给完整 id */}
            <div className="p-speedhero__sub" title={fastestRow ? fastestRow.modelId : undefined}>
              {fastestRow ? displayModelName(fastestRow.modelId) : "—"}
            </div>
          </div>
          <div className="p-speedhero__side">
            <div>
              <div className="p-speedhero__k">{t("speed.overviewModels")}</div>
              <div className="p-speedhero__v num">{rows.length}</div>
            </div>
            <div>
              <div className="p-speedhero__k">{t("speed.overviewRequests")}</div>
              <div className="p-speedhero__v num">{formatTokens(overview.requests)}</div>
            </div>
            <div>
              <div className="p-speedhero__k">{t("speed.overviewMean")}</div>
              <div
                className="p-speedhero__v num"
                title={t("speed.overviewMeanHint")}
              >
                {overview.meanP50 == null
                  ? "—"
                  : `${overview.approximate ? "≈" : ""}${formatTps(overview.meanP50)}`}
              </div>
            </div>
            <div>
              <div className="p-speedhero__k">{t("speed.overviewSuccess")}</div>
              <div className="p-speedhero__v num">{percent(overview.success)}</div>
            </div>
          </div>
        </div>
        <div className="p-speedhero__foot">
          {/* 静默自动刷新失败时绿点换琥珀点、文字转「自动刷新失败」，title
              带完整原因；下一次刷新成功即恢复（updatedAt / 文案照旧） */}
          <span
            className={`p-speedhero__live${
              autoFailMsg ? " p-speedhero__live--fail" : ""
            }`}
            title={autoFailMsg ?? undefined}
          >
            <i aria-hidden />
            {autoFailMsg ? (
              t("speed.autoRefreshFailed")
            ) : updatedAt == null ? (
              t("speed.waitingData")
            ) : (
              t("speed.autoRefresh")
            )}
          </span>
          {updatedAt != null && (
            <span
              className="p-speedhero__stamp num"
              title={t("speed.updatedAt", { time: stamp, ago: String(ago) })}
            >
              {t("speed.updatedShort", { time: stamp, ago: String(ago) })}
            </span>
          )}
        </div>
      </section>

      {/* 全部设备口径下远端拉取失败：本机数据照常，灰色弱提示（非报错色）。
          title 兜底英文长文案在窄窗的截断；整体刷新失败（error 非空）时
          让位给红错误行，不双条叠加 */}
      {scope === "all" && remoteFailed && stats !== null && !error && (
        <div className="p-snote" title={t("speed.remoteUnavailable")}>
          {t("speed.remoteUnavailable")}
        </div>
      )}
      {/* 刷新失败但还有旧数据：红色小字，title 完整原因 */}
      {error && stats !== null && (
        <div className="p-snote p-snote--danger" title={error}>
          {t("speed.fail", { msg: error })}
        </div>
      )}
      {content}
    </div>
  );
}
