import {
  activeCursorWeek,
  claudeModelWindows,
  claudeSpending,
  codexSampleInfo,
  cursorTotalOnly,
  MINIMAX_WEEKLY_UNLIMITED_KEY,
  opencodeGoCredentialSource,
  opencodeGoQuotaBadge,
  preferredPlanEntry,
} from "./agentQuota";
import type {
  AccountQuotaEntry,
  AgentQuotaDelta,
  AgentQuotaDeltaMap,
  ClaudeSnapshot,
  CodexSnapshot,
  CostResult,
  Currency,
  CurrentModel,
  CursorSnapshot,
  DshSnapshot,
  LocalUsageSnapshot,
  KimiSnapshot,
  MinimaxcodeSnapshot,
  ModelStat,
  OpencodeSnapshot,
  OverallStat,
  PricingConfig,
  ProviderQuotaEntry,
  SpeedQuality,
  Stats,
  TrendPoint,
} from "./types";
import { formatCodexPlan, formatCost, formatCountdownCore, formatMs, formatResetStamp, formatTokens, formatTps, levelLabel } from "./format";
import { modelCost } from "./merge";
import {
  canonicalModelId,
  displayModelName,
  hasPositivePrice,
  type FoldedModelStat,
} from "./modelName";
import {
  TrendChart,
} from "./widgets";
import { useDataCache } from "./DataCache";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n, type TFn } from "./i18n";
import { useNow } from "./nowClock";
import { ModelUsageExportModal } from "./ModelUsageExport";
import {
  percentageQuotaWindows,
  summaryQuotaHasContent,
  summaryQuotaShowsEmpty,
} from "./dashboard/summaryQuota";
import type { AgentId, AgentVisibility } from "./agentVisibility";
import { AGENT_COLOR } from "./agentVisibility";
import { useResetDisplay } from "./resetDisplay";
import { QuotaEntryCard } from "./QuotaEntryCard";
import { CardFrame } from "./cardFrame";
import { LAYOUT_EDIT_REQUEST_EVENT } from "./layoutEditor";
import {
  SwitchAccountButton,
  SwitchConfirmOverlay,
  useAccountSwitch,
} from "./accountSwitch";
import { SectionCard, SortToggle } from "./layout";
import {
  LayoutEditorBar,
  LayoutEntryButton,
  PageLayoutEditProvider,
  usePageLayoutEditor,
} from "./layoutEditor";
import { AGENT_BRAND, SimpleSpeedCard, SimpleUsageCard } from "./SimpleSummaryCards";
import { BrandTile } from "./BrandTile";
import { ModelRows, QuotaLine, resetParts, splitMoney } from "./panelCards";

interface Props {
  stats: Stats | null;
  cost: CostResult | null;
  trend: TrendPoint[];
  codex: CodexSnapshot | null;
  claude: ClaudeSnapshot | null;
  cursor: CursorSnapshot | null;
  kimi: KimiSnapshot | null;
  /** DSH（DeepSeek Harness）：纯本地采集型，快照无订阅额度窗口 */
  copilot: LocalUsageSnapshot | null;
  gemini: LocalUsageSnapshot | null;
  dsh: DshSnapshot | null;
  /** OpenCode（本地 opencode.db 采集型）：快照同样只有 stats/trend，
   *  Go 套餐额度不在快照里（走 providerQuota["opencodego"] 另一条链路） */
  opencode: OpencodeSnapshot | null;
  /** MiniMax Code（本地 ~/.minimax 采集型）：快照只有 stats/trend，
   *  套餐额度不在快照里（走 providerQuota["minimax"] 另一条链路） */
  minimaxcode: MinimaxcodeSnapshot | null;
  currency: Currency;
  bucket: "hour" | "day";
  fxRate: number;
  pricing: PricingConfig;
  agentVisibility: AgentVisibility;
  /** 当前时间范围文案（简洁用量卡副标题；由 StatsPanel 传入） */
  rangeLabel?: string;
  /** 当前设备筛选文案（完整导出图片头部用） */
  deviceLabel?: string;
}

/** 缓存命中率：input 含 cache_read 口径（ZCode / Codex） */
function cacheHitPctIncluded(
  overall: Pick<OverallStat, "input_tokens" | "cache_read_tokens"> | null | undefined
): number | null {
  if (!overall || overall.input_tokens <= 0) return null;
  return (overall.cache_read_tokens / overall.input_tokens) * 100;
}

/** 缓存命中率：Anthropic separate 口径（Claude） */
function cacheHitPctSeparate(overall: OverallStat | null | undefined): number | null {
  if (!overall) return null;
  const inputSideTotal =
    overall.input_tokens +
    overall.cache_read_tokens +
    overall.cache_write_tokens;
  if (inputSideTotal <= 0) return null;
  return (overall.cache_read_tokens / inputSideTotal) * 100;
}

/** 缓存命中率：Cursor events 口径 */
function cacheHitPctCursor(
  events: { input_tokens: number; cache_read_tokens: number } | null | undefined
): number | null {
  if (!events) return null;
  const total = events.input_tokens + events.cache_read_tokens;
  if (total <= 0) return null;
  return (events.cache_read_tokens / total) * 100;
}

/** 单个 agent 在汇总页的展示单元。以后加新 agent 往数组里追加一项即可。 */
interface AgentSummary {
  id: AgentId;
  name: string;
  /** 占比条 / 圆点颜色（hex，避免 Tailwind 动态类名失效） */
  color: string;
  /** 卡片浅色背景 tint */
  tintBg: string;
  nameClass: string;
  badge?: string | null;
  /** Local OpenCode Go badge keeps the cross-account hint in its tooltip. */
  badgeTitle?: string | null;
  badgeClass: string;
  cost: number;
  tokens: number;
  /** 数据源已有结论（快照到达或确认报错）为 true，加载中为 false；用于隐藏零消耗卡片 */
  loaded: boolean;
  /** MiniMax 周额度不限量：没有百分比也要保留额度区这一行，且不显示无数据占位 */
  weeklyUnlimited?: boolean;
  /** 最近使用的模型（额度区标题行展示） */
  currentModel?: CurrentModel | null;
  /** 平均输出速度 tok/s（数据源带耗时的 Agent 才有：ZCode/Claude/Kimi） */
  avgTps?: number | null;
  /** 速度口径：request_average（仅请求总耗时的近似）时卡片数值带 ≈ 前缀 */
  speedQuality?: SpeedQuality | null;
  /** 平均首字延迟 ms（仅 ZCode，悬浮提示展示） */
  avgTtftMs?: number | null;
  /** 缓存命中率（有 cache_read 数据时展示） */
  cacheHitPct?: number | null;
  metrics: {
    label: string;
    title?: string;
    note?: string;
    usedPct: number;
    resetAt?: number | null;
    delta?: AgentQuotaDelta;
  }[];
  empty?: string;
  /** 套餐级重置时间（Cursor 计费周期结束），显示在标题行 */
  cycleResetAt?: number | null;
  cycleResetDate?: string | null;
  /** badge 是最近使用的模型名（DSH 无 plan_type 可作徽标时的退路）：
   *  「套餐余量」块头不再重复显示 currentModel（同一个 id），来源行
   *  标题放不下时胶囊折行完整显示（不截断） */
  badgeIsModel?: boolean;
}

/** 来源行（设计稿 source_row / spec/mock.css 的 .row.src）：32px 品牌块 +
 *  名称/套餐胶囊 + Token + 右上角花费/右下角占比 + 第三行缓存/速度胶囊。
 *  品牌色只出现在品牌块上；每行的花费占比同时画在汇总页英雄卡的占比环里。 */
function SourceRow({
  agent,
  currency,
  costPct,
  speedLocal,
}: {
  agent: AgentSummary;
  currency: Currency;
  costPct: number;
  /** 设备筛选合并了远端数据时为 true：速度字段只来自本机，标签用简称并在
   *  悬浮提示里写全称（与改版前一致） */
  speedLocal?: boolean;
}) {
  const { t } = useI18n();
  const brand = AGENT_BRAND[agent.id] ?? null;
  const speedCell =
    agent.avgTps != null
      ? `${agent.speedQuality === "request_average" ? "≈" : ""}${formatTps(agent.avgTps)} t/s`
      : null;
  // 行内用简称（合并远端时「本机均速」，否则「平均速度」）；全称 + TTFT 提示进 title
  const speedLine = speedCell
    ? `${speedLocal ? t("common.avgSpeedLocalShort") : t("common.avgSpeed")} ${speedCell}`
    : null;
  const speedTitle =
    speedLine == null
      ? undefined
      : agent.avgTtftMs != null
        ? `${speedLocal ? t("common.avgSpeedLocal") : t("common.avgSpeed")} ${speedCell} · ${t("common.ttft")} ${formatMs(agent.avgTtftMs)}`
        : `${speedLocal ? t("common.avgSpeedLocal") : t("common.avgSpeed")} ${speedCell}`;
  const cacheText =
    agent.cacheHitPct != null && agent.cacheHitPct > 0
      ? t("common.cacheHit", { pct: `${Math.round(agent.cacheHitPct)}%` })
      : null;
  const costText = formatCost(agent.cost, currency);
  const tokenText = formatTokens(agent.tokens);

  return (
    <div className="p-srow">
      <div className="p-srow__top">
        {brand && <BrandTile brand={brand} color={agent.color} size={32} />}
        <div className="p-srow__main">
          <div className="p-srow__title">
            <span className="p-srow__name" title={agent.name}>
              {agent.name}
            </span>
            {agent.badge && (
              <span className="p-tag" title={agent.badgeTitle ?? agent.badge}>
                {agent.badge}
              </span>
            )}
          </div>
          <div className="p-srow__sub num" title={`${tokenText} Token`}>
            {tokenText} Token
          </div>
        </div>
        <div className="p-srow__end">
          <div className="p-srow__cost num" title={costText}>
            {costText}
          </div>
          <div className="p-srow__share num">
            {Math.round(costPct * 100)}%
          </div>
        </div>
      </div>
      {/* 第三行：缓存命中 / 速度两个胶囊，细分隔点隔开；≤280 窄容器允许折行 */}
      {(cacheText || speedLine) && (
        <div className="p-srow__chips">
          {cacheText && <span title={cacheText}>{cacheText}</span>}
          {speedLine && <span title={speedTitle}>{speedLine}</span>}
        </div>
      )}
    </div>
  );
}

/** 汇总页模型排行的一行（ZCode / Cursor 混排） */
interface ModelRankRow {
  key: string;
  name: string;
  source: string;
  color: string;
  barBg: string;
  requests: number;
  tokens: number;
  cost: number;
  hasPrice: boolean;
  /** 发生折叠合并时，被合并的原始写法明细（tooltip 用） */
  mergedNote?: string;
}

/** 折叠行的被合并写法明细（tooltip 用）；未发生合并返回 undefined */
function mergedNoteOf(m: ModelStat): string | undefined {
  const vs = (m as FoldedModelStat).variants;
  return vs && vs.length > 1
    ? vs.map((v) => `${v.model_id} ×${v.requests}`).join(" · ")
    : undefined;
}

/** 汇总页模型排行（ZCode / Cursor 等来源混排）。
 *
 * 全量口径：模型榜不接收「统计展示来源」开关（agentVisibility）——榜单
 * 合计必须与顶部总量卡片、合并趋势一致（见 SummaryTab 主体 totalCost
 * 处的口径说明），开关只控制来源卡片等明细位的显隐。 */
function buildModelRows(
  stats: Stats | null,
  cost: CostResult | null,
  codex: CodexSnapshot | null,
  claude: ClaudeSnapshot | null,
  cursor: CursorSnapshot | null,
  kimi: KimiSnapshot | null,
  copilot: LocalUsageSnapshot | null,
  gemini: LocalUsageSnapshot | null,
  dsh: DshSnapshot | null,
  opencode: OpencodeSnapshot | null,
  minimaxcode: MinimaxcodeSnapshot | null,
  pricing: PricingConfig,
  currency: Currency,
  fxRate: number
): ModelRankRow[] {
  const rows: ModelRankRow[] = [];

  // 花费按归一化模型名聚合：per_model 数组里可能仍含大小写/隐藏字符变体的多条目，
  // 折叠后的行要用同一归一键才能取到合计花费
  const costById = new Map<string, number>();
  const perModel =
    currency === "cny" ? cost?.per_model_cny : cost?.per_model_usd;
  perModel?.forEach((x) => {
    const k = canonicalModelId(x.model_id);
    costById.set(k, (costById.get(k) ?? 0) + x.cost);
  });

  for (const m of stats?.by_model ?? []) {
    const hasPrice = hasPositivePrice(m.model_id, pricing);
    rows.push({
      key: `zcode:${m.provider_id}:${m.model_id}`,
      name: m.model_id,
      source: "ZCode",
      color: AGENT_COLOR.zai,
      barBg: "bg-sky-500/10",
      requests: m.requests,
      tokens: m.total_tokens,
      cost: costById.get(canonicalModelId(m.model_id)) ?? 0,
      hasPrice,
      mergedNote: mergedNoteOf(m),
    });
  }

  // Codex：后端无按模型花费命令，前端按价格表自算（与 zcode 行同款口径）
  for (const m of codex?.stats.by_model ?? []) {
    const hasPrice = hasPositivePrice(m.model_id, pricing);
    rows.push({
      key: `codex:${m.provider_id}:${m.model_id}`,
      name: m.model_id,
      source: "Codex",
      color: AGENT_COLOR.codex,
      barBg: "bg-emerald-500/10",
      requests: m.requests,
      tokens: m.total_tokens,
      cost: modelCost(
        m.model_id,
        m.input_tokens,
        m.output_tokens,
        m.cache_read_tokens,
        pricing,
        currency,
        fxRate, "codex", m.cache_write_tokens
      ),
      hasPrice,
      mergedNote: mergedNoteOf(m),
    });
  }

  // Claude：与 Codex 行同款（Anthropic 品牌橙）
  for (const m of claude?.stats.by_model ?? []) {
    const hasPrice = hasPositivePrice(m.model_id, pricing);
    rows.push({
      key: `claude:${m.provider_id}:${m.model_id}`,
      name: m.model_id,
      source: "Claude",
      color: AGENT_COLOR.claude,
      barBg: "bg-orange-500/10",
      requests: m.requests,
      tokens: m.total_tokens,
      cost: modelCost(
        m.model_id,
        m.input_tokens,
        m.output_tokens,
        m.cache_read_tokens,
        pricing,
        currency,
        fxRate, "claude", m.cache_write_tokens
      ),
      hasPrice,
      mergedNote: mergedNoteOf(m),
    });
  }

  for (const m of cursor?.by_model ?? []) {
    rows.push({
      key: `cursor:${m.model}`,
      name: m.model,
      source: "Cursor",
      color: AGENT_COLOR.cursor,
      barBg: "bg-violet-500/10",
      requests: m.requests,
      tokens: m.total_tokens,
      cost: currency === "cny" ? m.cost_usd * fxRate : m.cost_usd,
      hasPrice: true,
    });
  }

  // Kimi：与 Codex/Claude 行同款（indigo 品牌色）
  for (const m of kimi?.stats.by_model ?? []) {
    const hasPrice = hasPositivePrice(m.model_id, pricing);
    rows.push({
      key: `kimi:${m.provider_id}:${m.model_id}`,
      name: m.model_id,
      source: "Kimi Code",
      color: AGENT_COLOR.kimi,
      barBg: "bg-indigo-500/10",
      requests: m.requests,
      tokens: m.total_tokens,
      cost: modelCost(
        m.model_id,
        m.input_tokens,
        m.output_tokens,
        m.cache_read_tokens,
        pricing,
        currency,
        fxRate, "kimi", m.cache_write_tokens
      ),
      hasPrice,
      mergedNote: mergedNoteOf(m),
    });
  }

  // DSH（DeepSeek Harness）：与 Codex/Claude/Kimi 行同款（DeepSeek 蓝）。
  // 其 provider 是自由字符串（deepseek-account / 第三方路由），故 key 带
  // provider_id 避免同名模型跨 provider 撞行。
  for (const [source, label, snapshot] of [
    ["dsh", "DeepSeek Harness", dsh],
    ["copilot", "GitHub Copilot CLI", copilot],
    ["gemini", "Gemini CLI", gemini],
  ] as const) {
    for (const m of snapshot?.stats.by_model ?? []) {
      const hasPrice = hasPositivePrice(m.model_id, pricing);
      rows.push({
        key: `${source}:${m.provider_id}:${m.model_id}`,
        name: m.model_id,
        source: label,
        color: AGENT_COLOR[source],
        barBg: source === "copilot" ? "bg-violet-500/10" : "bg-blue-500/10",
        requests: m.requests,
        tokens: m.total_tokens,
        cost: modelCost(
          m.model_id,
          m.input_tokens,
          m.output_tokens,
          m.cache_read_tokens,
          pricing,
          currency,
          fxRate, source, m.cache_write_tokens
        ),
        hasPrice,
        mergedNote: mergedNoteOf(m),
      });
    }
  }

  // OpenCode：与 Codex/Claude/Kimi 行同款（orange 品牌色，同面板主题色）。
  // key 用 UI 侧 agent id `opencodego`（与其余行一致，按 agent 命名空间隔离），
  // provider_id 也带进 key——opencode.db 里 provider 可以是任意路由，不能只按
  // model_id 归并。
  for (const m of opencode?.stats.by_model ?? []) {
    const hasPrice = hasPositivePrice(m.model_id, pricing);
    rows.push({
      key: `opencodego:${m.provider_id}:${m.model_id}`,
      name: m.model_id,
      source: "OpenCode",
      color: AGENT_COLOR.opencodego,
      barBg: "bg-orange-500/10",
      requests: m.requests,
      tokens: m.total_tokens,
      cost: modelCost(
        m.model_id,
        m.input_tokens,
        m.output_tokens,
        m.cache_read_tokens,
        pricing,
        currency,
        fxRate, "opencode", m.cache_write_tokens
      ),
      hasPrice,
      mergedNote: mergedNoteOf(m),
    });
  }

  // MiniMax Code：与 OpenCode 行同款（MiniMax 绿，同面板主题色）。key 用 UI 侧
  // agent id `minimax`（后端来源名是 minimaxcode，两个域不同字面），provider_id
  // 同样带进 key——本地库里 provider 可以是任意路由，不能只按 model_id 归并。
  for (const m of minimaxcode?.stats.by_model ?? []) {
    const hasPrice = hasPositivePrice(m.model_id, pricing);
    rows.push({
      key: `minimax:${m.provider_id}:${m.model_id}`,
      name: m.model_id,
      source: "MiniMax Code",
      color: AGENT_COLOR.minimax,
      barBg: "bg-emerald-500/10",
      requests: m.requests,
      tokens: m.total_tokens,
      cost: modelCost(
        m.model_id,
        m.input_tokens,
        m.output_tokens,
        m.cache_read_tokens,
        pricing,
        currency,
        fxRate, "minimaxcode", m.cache_write_tokens
      ),
      hasPrice,
      mergedNote: mergedNoteOf(m),
    });
  }

  return rows;
}

function cycleEndMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** Cursor quota presentation for the summary card. Unified weekly readings
 * replace the monthly Auto/API/total pool and use only their own reset time. */
export function cursorSummaryQuota(
  cursor: CursorSnapshot | null,
  deltas: AgentQuotaDeltaMap,
  t: TFn,
  nowMs = Date.now()
): Pick<AgentSummary, "metrics" | "cycleResetAt" | "cycleResetDate"> & {
  empty: string | null;
} {
  const plan = cursor?.plan;
  if (plan?.weekly != null) {
    const weekly = activeCursorWeek(plan, nowMs);
    return {
      metrics: weekly
        ? [
            {
              label: t("cursor.sharedWeekly"),
              title: t("cursor.sharedWeeklyNote"),
              note: t("cursor.sharedWeeklyWithGrok"),
              usedPct: weekly.used_pct,
              resetAt: weekly.reset_at,
              delta: deltas.cursor?.weekly,
            },
          ]
        : [],
      empty: weekly ? null : t("cursor.sharedWeeklyUnavailable"),
      cycleResetAt: null,
      cycleResetDate: null,
    };
  }

  const total = cursorTotalOnly(plan);
  return {
    metrics: [
      ...(total != null
        ? [
            {
              label: t("cursor.planTotal"),
              usedPct: total,
              delta: deltas.cursor?.cursor_total,
            },
          ]
        : []),
      ...(plan?.auto_pct != null
        ? [
            {
              label: "Auto",
              usedPct: plan.auto_pct,
              delta: deltas.cursor?.cursor_auto,
            },
          ]
        : []),
      ...(plan?.api_pct != null
        ? [
            {
              label: "API",
              usedPct: plan.api_pct,
              delta: deltas.cursor?.cursor_api,
            },
          ]
        : []),
    ],
    empty: null,
    cycleResetAt: cycleEndMs(cursor?.billing_cycle_end),
    cycleResetDate: cursor?.billing_cycle_end
      ? cursor.billing_cycle_end.slice(0, 10)
      : null,
  };
}

/** 账号分组的一个窗口行数据（QuotaLine 单行排法的输入） */
interface AccountQuotaRow {
  key: string;
  label: string;
  remaining: number;
  resetAt?: number | null;
  delta?: AgentQuotaDelta;
}

/** ZCode 多账号额度分组：快照 ≥2 时在「套餐余量」按账号逐组展示。
 *  每组子标题（账号名 + 当前徽标 + 等级徽标 + 非当前组的切换按钮）
 *  + 该账号的 5小时/每周/MCP 行（QuotaLine 单行排法）——各账号的 MCP 月度
 *  额度相互独立，均逐账号展示；每个账号的每周行挂各自的今日增量
 *  （entry.today_delta 来自该账号的带指纹采样；当前账号由 DataCache
 *  用 30s live 值覆盖，两路同账号采样已按 (ts, account) 防抖合流）。
 *  胶囊统一中性（不再按品牌 / 紫 / 天蓝染色），「当前」用强调色浅底区分。 */
function AccountQuotaGroup({
  entries,
  onSwitch,
  switchDisabled,
}: {
  entries: AccountQuotaEntry[];
  /** 非当前账号的切换回调（点击弹确认） */
  onSwitch: (e: AccountQuotaEntry) => void;
  switchDisabled?: boolean;
}) {
  const { t } = useI18n();
  const resetDisplay = useResetDisplay();
  const now = useNow();
  const resetAtLabel = t("common.resetAt", { time: "" });
  const buildReset = (at?: number | null) =>
    resetParts(at, now, resetDisplay, resetAtLabel);
  const deltaText = (d?: AgentQuotaDelta) =>
    d && d.samples >= 2 && d.pct > 0
      ? t("quota.todayDelta", { pct: Math.round(d.pct) })
      : null;
  return (
    <div className="p-qs__accts">
      {entries.map((e) => {
        const q = e.quota;
        const allRows: (AccountQuotaRow | null)[] = [
          q?.hour5
            ? {
                key: "hour5",
                label: t("common.hour5"),
                remaining: 100 - q.hour5.percentage,
                resetAt: q.hour5.nextResetTime,
              }
            : null,
          q?.weekly
            ? {
                key: "weekly",
                label: t("common.weekly"),
                remaining: 100 - q.weekly.percentage,
                resetAt: q.weekly.nextResetTime,
                delta: e.today_delta
                  ? { pct: e.today_delta[0], samples: e.today_delta[1] }
                  : undefined,
              }
            : null,
          q?.mcp
            ? {
                key: "mcp",
                label: "MCP",
                remaining: 100 - q.mcp.percentage,
                resetAt: q.mcp.nextResetTime,
              }
            : null,
        ];
        const rows: AccountQuotaRow[] = allRows.filter(
          (x): x is AccountQuotaRow => x != null
        );
        return (
          <div key={e.id} className="p-qs__acct">
            <div className="p-qs__acchead">
              <span className="p-qs__accname" title={e.display_name}>
                {e.display_name}
              </span>
              {e.is_current && (
                <span className="p-tag p-tag--accent">
                  {t("settings.accountsCurrent")}
                </span>
              )}
              {q?.level && <span className="p-tag">{levelLabel(q.level)}</span>}
              {!e.is_current && (
                <span className="p-qs__accswitch">
                  <SwitchAccountButton
                    onClick={() => onSwitch(e)}
                    disabled={switchDisabled}
                  />
                </span>
              )}
            </div>
            {q ? (
              <div className="p-qs__rows">
                {rows.map((row, i) => (
                  <QuotaLine
                    key={row.key}
                    label={row.label}
                    remaining={row.remaining}
                    reset={buildReset(row.resetAt)}
                    delta={deltaText(row.delta)}
                    last={i === rows.length - 1}
                  />
                ))}
              </div>
            ) : (
              <div className="p-qs__fail" title={e.error ?? undefined}>
                ⚠ {t("quota.quotaFail")}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Kimi 凭证体系额度分组：~/.agenthud/credentials/kimi.json 全部凭证
 *  （应用内网页登录 / 手动 API Key）逐条展示，含 error/expired 条目
 *  （失败原因由卡片内提示行表达）。与 zai 多账号分组的关键差异：Kimi 的
 *  CLI 登录态与凭证体系是两个独立来源，CLI 可用时上方指标行被 CLI 占用
 *  （直连或后端回退），凭证额度只有这里可见，故 1 条即分组（zai 需 ≥2）；
 *  仅 CLI 可用且无凭证时 entries 为空、不渲染。单条复用 Kimi 页
 *  「其他账号」区同款 QuotaEntryCard，不做账号切换（凭证在凭证页管理）。
 *  compact（任务 Q）：分组里不画环，标题行 + 单行窗口行，压高度。 */
function KimiCredentialGroup({ entries }: { entries: ProviderQuotaEntry[] }) {
  return (
    <div className="space-y-1.5 p-qs__creds">
      {entries.map((entry) => (
        <QuotaEntryCard key={entry.credentialId} entry={entry} accent={AGENT_COLOR.kimi} compact />
      ))}
    </div>
  );
}

export function SummaryTab({
  stats,
  cost,
  trend,
  codex,
  claude,
  cursor,
  kimi,
  copilot,
  gemini,
  dsh,
  opencode,
  minimaxcode,
  currency,
  bucket,
  fxRate,
  pricing,
  agentVisibility,
  rangeLabel,
  deviceLabel,
}: Props) {
  const { t } = useI18n();
  const resetDisplay = useResetDisplay();
  const editor = usePageLayoutEditor("panel", "summary");
  // 头部「更多 → 调整显示」在 StatsPanel 里派发窗口事件；页面挂载时监听并
  // 打开本页的编辑态（ref 保证监听只注册一次，不受 editor 身份变化影响）
  const editorRef = useRef(editor);
  editorRef.current = editor;
  useEffect(() => {
    const open = () => editorRef.current.openEditor();
    window.addEventListener(LAYOUT_EDIT_REQUEST_EVENT, open);
    return () => window.removeEventListener(LAYOUT_EDIT_REQUEST_EVENT, open);
  }, []);
  const [exportOpen, setExportOpen] = useState(false);
  const [trendMetric, setTrendMetric] = useState<"cost" | "token">("cost");
  const [sortBy, setSortBy] = useState<"cost" | "token" | "requests">("cost");
  // 倒计时显示用时钟：收敛为共享 context（内存压降专项 6，见 nowClock.tsx）
  const now = useNow();

  // ZCode 额度（与范围无关，读全局缓存，与 QuotaPanel 同源）
  const {
    quota,
    quotaError,
    todayDelta,
    codexError,
    claudeError,
    cursorError,
    kimiError,
    copilotError,
    geminiError,
    dshError,
    opencodeError,
    minimaxcodeError,
    error: zaiError,
    agentQuotaDeltas,
    accountQuotas,
    providerQuota,
    credentials,
    deviceFilter,
    syncEnabled,
  } = useDataCache();
  // 设备筛选「全部」且同步开启时，token/请求/花费合并了远端数据，但速度/
  // TTFT 字段仍只来自本机（远端无耗时数据）——卡片速度标签需显式标注本机；
  // 筛选仅远端设备时 stats 无速度字段，速度行自动不渲染
  const speedLocalLabel = deviceFilter === "all" && syncEnabled;
  // 额度监控区 ZCode 多账号分组的内嵌切换
  const sw = useAccountSwitch();
  const hour5 = quota?.hour5 ?? null;
  const weekly = quota?.weekly ?? null;
  const mcp = quota?.mcp ?? null;
  const planBadge = quota?.level ? levelLabel(quota.level) : null;
  const zcodeWeeklyDelta: AgentQuotaDelta | undefined = todayDelta
    ? { pct: todayDelta[0], samples: todayDelta[1] }
    : undefined;

  // z.ai 花费 & token
  const zaiCost =
    currency === "cny" ? (cost?.total_cny ?? 0) : (cost?.total_usd ?? 0);
  const zaiTokens = stats?.overall.total_tokens ?? 0;

  // Codex 花费 & token：花费对趋势桶求和（与后端口径一致）
  const codexRate = codex?.rate_limits ?? null;
  const codexSample = codexSampleInfo(codexRate, t);
  const codexCostRaw = (codex?.trend ?? []).reduce(
    (s, p) => s + (currency === "cny" ? p.cost_cny : p.cost_usd),
    0
  );
  const codexTokens = codex?.stats.overall.total_tokens ?? 0;

  // Claude 花费 & token（与 Codex 同款口径）
  const claudeRate = claude?.rate_limits ?? null;
  const claudeCostRaw = (claude?.trend ?? []).reduce(
    (s, p) => s + (currency === "cny" ? p.cost_cny : p.cost_usd),
    0
  );
  const claudeTokens = claude?.stats.overall.total_tokens ?? 0;

  // Kimi 花费 & token（与 Claude 同款口径）
  const kimiRate = kimi?.rate_limits ?? null;
  const kimiCostRaw = (kimi?.trend ?? []).reduce(
    (s, p) => s + (currency === "cny" ? p.cost_cny : p.cost_usd),
    0
  );
  const kimiTokens = kimi?.stats.overall.total_tokens ?? 0;

  // DSH（DeepSeek Harness）花费 & token（与 Codex/Claude/Kimi 同款口径：
  // 花费对趋势桶双货币求和）。无订阅额度窗口 → 无 rate_limits 可读。
  const dshCostRaw = (dsh?.trend ?? []).reduce(
    (s, p) => s + (currency === "cny" ? p.cost_cny : p.cost_usd),
    0
  );
  const dshTokens = dsh?.stats.overall.total_tokens ?? 0;

  // OpenCode 花费 & token（与 Codex/Claude/Kimi 同款口径：花费对趋势桶双货币
  // 求和；速度字段来自本地 opencode.db 归一化库）。Go 套餐额度是**并列**的
  // 另一条链路（providerQuota["opencodego"]，只给百分比），不进这里——
  // 否则同一份用量会被官方百分比与本地明细重复计入。
  const opencodeCostRaw = (opencode?.trend ?? []).reduce(
    (s, p) => s + (currency === "cny" ? p.cost_cny : p.cost_usd),
    0
  );
  const opencodeTokens = opencode?.stats.overall.total_tokens ?? 0;

  // MiniMax Code 花费 & token（与 OpenCode 同款口径：花费对趋势桶双货币求和；
  // 速度字段来自本地 ~/.minimax 归一化库）。套餐额度是**并列**的另一条链路
  // （providerQuota["minimax"]，只给百分比），不进这里——否则同一份订阅用量
  // 会被官方百分比与本地明细重复计入。
  const minimaxcodeCostRaw = (minimaxcode?.trend ?? []).reduce(
    (s, p) => s + (currency === "cny" ? p.cost_cny : p.cost_usd),
    0
  );
  const minimaxcodeTokens = minimaxcode?.stats.overall.total_tokens ?? 0;

  // Kimi 凭证体系条目（~/.agenthud/credentials/kimi.json，应用内网页登录）：
  // 全局 120s 轮询覆盖（与 Kimi 页「其他账号」区同源同频）；含 error/expired
  // 条目，失败原因在分组卡片内提示行表达
  const kimiCredentialEntries = providerQuota["kimi"]?.entries ?? [];

  // Cursor 花费 & token（events 口径）
  const cursorEvents = cursor?.events;
  const cursorCostRaw = cursorEvents?.total_cost_usd ?? 0;
  const cursorCost =
    currency === "cny" ? cursorCostRaw * fxRate : cursorCostRaw;
  const cursorTokens = cursorEvents?.total_tokens ?? 0;

  // Cursor 套餐进度：有效统一周额度优先，否则保留旧版 Auto / API / 总额度。
  const cursorQuota = cursorSummaryQuota(cursor, agentQuotaDeltas, t, now);

  // 注意：匹配 Rust 后端返回的中文错误串固定前缀（quota.rs），仅做布尔分支，不能翻译。
  // Z.ai 页已手动填过 API Key（凭证列表已加载且有条目）时空态改用弱化文案——
  // 额度并非缺失，只是来源换成了手动凭证；凭证列表未加载（undefined）维持
  // 原引导口径（与 QuotaPanel 的引导分支同一条件）。
  const zcodeEmpty = quotaError
    ? quotaError.includes("未找到 ZCode Coding Plan 凭证")
      ? (credentials["zai"]?.length ?? 0) > 0
        ? t("summary.noTokenManual")
        : t("summary.noToken")
      : t("summary.quotaFailed")
    : t("common.loading");

  const zcodeMetrics = [
    ...(hour5 != null
      ? [
          {
            label: t("common.hour5"),
            usedPct: hour5.percentage,
            resetAt: hour5.nextResetTime,
          },
        ]
      : []),
    ...(weekly != null
      ? [
          {
            label: t("common.weekly"),
            usedPct: weekly.percentage,
            resetAt: weekly.nextResetTime,
            delta: zcodeWeeklyDelta,
          },
        ]
      : []),
    ...(mcp != null
      ? [
          {
            label: "MCP",
            usedPct: mcp.percentage,
            resetAt: mcp.nextResetTime,
          },
        ]
      : []),
  ];

  // Codex 额度：本机会话解析（API 中转模式无 rate_limits → 空 metrics 走文案）
  const codexMetrics =
    codexRate
      ? [
          ...(codexRate.primary_pct != null
            ? [
                {
                  label: t("common.hour5"),
                  usedPct: codexRate.primary_pct,
                  resetAt: codexRate.primary_reset_at,
                },
              ]
            : []),
          ...(codexRate.thirty_day_pct != null
            ? [{
                label: t("stats.codex30d"),
                usedPct: codexRate.thirty_day_pct,
                resetAt: codexRate.thirty_day_reset_at,
                delta: agentQuotaDeltas.codex?.codex_30d,
              }]
            : []),
          ...(codexRate.secondary_pct != null
            ? [
                {
                  label: t("common.weekly"),
                  usedPct: codexRate.secondary_pct,
                  resetAt: codexRate.secondary_reset_at,
                  delta: agentQuotaDeltas.codex?.weekly,
                },
              ]
            : []),
        ]
      : [];
  // 注意：正则匹配 Rust 后端返回的中文错误串（未找到/未安装/会话目录），仅做布尔分支，不能翻译
  const codexEmpty = codexError
    ? /未找到|未安装|会话目录/i.test(codexError)
      ? t("stats.codexNotFound")
      : t("summary.loadFailed")
    : t("summary.noData");

  // Claude 额度：仅订阅登录机器上有实时值（中转模式 rate_limits 为 null → 空 metrics 走文案）
  const claudeMetrics =
    claudeRate
      ? [
          ...(claudeRate.primary_pct != null
            ? [
                {
                  label: t("common.hour5"),
                  usedPct: claudeRate.primary_pct,
                  resetAt: claudeRate.primary_reset_at,
                },
              ]
            : []),
          ...(claudeRate.secondary_pct != null
            ? [
                {
                  label: t("common.weekly"),
                  usedPct: claudeRate.secondary_pct,
                  resetAt: claudeRate.secondary_reset_at,
                  delta: agentQuotaDeltas.claude?.weekly,
                },
              ]
            : []),
          ...claudeModelWindows(claudeRate).flatMap((w) =>
            w.pct == null ? [] : [{ label: t(w.title), usedPct: w.pct, resetAt: w.reset ?? null }]
          ),
        ]
      : [];
  if (claudeRate && !claudeMetrics.length) {
    const spending = claudeSpending(claudeRate, t);
    if (spending?.pct != null) {
      claudeMetrics.push({ label: t("stats.claudeMonthlySpend"), usedPct: spending.pct, resetAt: null });
    }
  }
  // 注意：正则匹配 Rust 后端返回的中文错误串（未找到/未安装/会话目录），仅做布尔分支，不能翻译
  const claudeEmpty = claudeError
    ? /未找到|未安装|会话目录/i.test(claudeError)
      ? t("stats.claudeNotFound")
      : t("summary.loadFailed")
    : t("summary.noData");

  // Kimi 额度：配置 API Key 且接口成功才有实时值（未配置/失败 rate_limits 为 null → 空 metrics 走文案）
  const kimiMetrics =
    kimiRate &&
    (kimiRate.primary_pct != null ||
      kimiRate.secondary_pct != null ||
      kimiRate.monthly_pct != null)
      ? [
          ...(kimiRate.primary_pct != null
            ? [
                {
                  label: t("common.hour5"),
                  usedPct: kimiRate.primary_pct,
                  resetAt: kimiRate.primary_reset_at,
                },
              ]
            : []),
          ...(kimiRate.secondary_pct != null
            ? [
                {
                  label: t("common.weekly"),
                  usedPct: kimiRate.secondary_pct,
                  resetAt: kimiRate.secondary_reset_at,
                  delta: agentQuotaDeltas.kimi?.weekly,
                },
              ]
            : []),
          // 月总额度（totalQuota）：服务端当前普遍返回空对象，有值才追加
          ...(kimiRate.monthly_pct != null
            ? [
                {
                  label: t("stats.kimiMonthlyQuota"),
                  usedPct: kimiRate.monthly_pct,
                  resetAt: kimiRate.monthly_reset_at,
                  delta: agentQuotaDeltas.kimi?.monthly,
                },
              ]
            : []),
        ]
      : [];
  // 注意：正则匹配 Rust 后端返回的中文错误串（未找到/未安装/会话目录），仅做布尔分支，不能翻译
  const kimiEmpty = kimiError
    ? /未找到|未安装|会话目录/i.test(kimiError)
      ? t("stats.kimiNotFound")
      : t("summary.loadFailed")
    : t("summary.noData");

  // DSH：纯本地采集，无订阅额度窗口（metrics 恒为空 → 额度区固定走
  // summary.noQuotaData 空文案，无需按错误串分支），故不派生 empty 文案

  // 各 Agent 缓存命中率（口径与各详情页一致）
  const zaiCacheHitPct = cacheHitPctIncluded(stats?.overall);
  const codexCacheHitPct = cacheHitPctIncluded(codex?.stats.overall);
  const claudeCacheHitPct = cacheHitPctSeparate(claude?.stats.overall);
  const cursorCacheHitPct = cacheHitPctCursor(cursorEvents);
  const kimiCacheHitPct = cacheHitPctSeparate(kimi?.stats.overall);
  // DSH 缓存率：input 含 cache_read 的 included 口径（与 DshPanel 的
  // cacheRateMode="included" 一致）
  const dshCacheHitPct = cacheHitPctIncluded(dsh?.stats.overall);
  // DSH 无订阅额度窗口，额度区改用真实用量摘要：取趋势里「今天」的桶
  // （日桶标签为后端 bucket_label 的本地时间 %m-%d，与这里同口径）。
  const dshToday = (() => {
    const now = new Date();
    const label = `${String(now.getMonth() + 1).padStart(2, "0")}-${String(
      now.getDate()
    ).padStart(2, "0")}`;
    return (dsh?.trend ?? []).find((p) => p.label === label);
  })();
  // 三级摘要：① 有今日用量 → 用量文案；② 无用量但 deepseek 额度缓存里有
  // status=ok 且带余额的条目（DSH 本地登录回退，或手动 Key）→ 余额 + 累计消费；
  // ③ 都没有 → 暂无额度数据。金额沿用条目自带 currency 符号（与配额卡同口径）。
  const dshBalanceEntry = providerQuota["deepseek"]?.entries?.find(
    (e) => e.status === "ok" && e.balance != null
  );
  const dshUsageSummary = (() => {
    if (dshToday) {
      return t("summary.dshTodayUsage", {
        tokens: formatTokens(dshToday.total_tokens),
        cost: formatCost(
          currency === "cny" ? dshToday.cost_cny : dshToday.cost_usd,
          currency
        ),
      });
    }
    const balance = dshBalanceEntry?.balance;
    if (balance) {
      const sym = balance.currency;
      const money = (n: number) => `${sym}${n.toFixed(2)}`;
      const granted =
        balance.granted != null
          ? ` · ${t("credentials.balanceGranted", { amount: money(balance.granted) })}`
          : "";
      return t("summary.dshBalanceSummary", {
        balance: money(balance.amount),
        cost: balance.totalCost != null ? money(balance.totalCost) : "—",
        granted,
      });
    }
    return t("summary.noQuotaData");
  })();

  // OpenCode 缓存率：included 口径（本地库归一化把 cache_read 并进 input_tokens，
  // 与 OpencodePanel 的 cacheRateMode="included" 一致）。
  // 无 TTFT：后端该列恒 NULL（见 opencode.rs），速度口径是逐条 assistant 消息的
  // 请求平均（request_average），卡片上会自动带 ≈ 前缀。
  const opencodeCacheHitPct = cacheHitPctIncluded(opencode?.stats.overall);

  // MiniMax Code 缓存率：included 口径（本地库归一化把 cache_read 并进
  // input_tokens，与 MinimaxPanel 的 cacheRateMode="included" 一致）。
  // 无 TTFT：后端该列恒 NULL（见 minimaxcode.rs），速度口径是整次请求耗时的
  // 近似（request_average），卡片上会自动带 ≈ 前缀。
  const minimaxcodeCacheHitPct = cacheHitPctIncluded(
    minimaxcode?.stats.overall
  );

  // MiniMax 套餐额度（5h + 周窗口，由已存的 sk-cp- Key 查官方接口）。
  // 数据来自 providerQuota 通用缓存（后端 get_provider_quota 分发）。
  // 注意与其余 Agent 的差异：官方接口只给百分比 + 重置时间，**不含金额与
  // token**，故这里只喂额度监控区的 metrics；花费表与趋势图走的是并列的本地
  // 用量快照（minimaxcode，见上方 minimaxcodeCostRaw/minimaxcodeTokens），
  // 两条链路不混算。
  const geminiQuota = providerQuota.gemini?.entries.find((e) => e.status === "ok");
  const minimaxQuotaEntry = preferredPlanEntry("minimax", providerQuota.minimax?.entries, now);
  const opencodeQuotaEntry = preferredPlanEntry("opencodego", providerQuota.opencodego?.entries, now);
  const opencodeOrigin = opencodeQuotaEntry
    ? opencodeGoCredentialSource(opencodeQuotaEntry.credentialId)
    : null;
  const opencodeBadge = opencodeGoQuotaBadge(opencodeOrigin, t);
  const planMetrics = (entry: ReturnType<typeof preferredPlanEntry>): AgentSummary["metrics"] =>
    percentageQuotaWindows(entry).map(w => ({
      label: w.key === "hour5" ? t("common.hour5")
        : w.key === "weekly" ? t("common.weekly")
        : w.key === "monthly" ? t("dashboard.quota.win.monthly")
        : t("credentials.windowTitle.interval"),
      usedPct: w.usedPercent,
      resetAt: w.resetsAt ?? null,
    }));
  const minimaxMetrics = planMetrics(minimaxQuotaEntry);
  const minimaxWeeklyUnlimited = minimaxQuotaEntry?.windows.some(
    w => w.key === MINIMAX_WEEKLY_UNLIMITED_KEY
  ) ?? false;
  const opencodeMetrics = planMetrics(opencodeQuotaEntry);

  // 按 agent 组装。新增来源时在此追加，总览占比条 / 花费表 / 额度列表会一起跟上。
  const allAgents: AgentSummary[] = [
    {
      id: "zai",
      name: "ZCode",
      color: AGENT_COLOR.zai,
      tintBg: "rgba(14, 165, 233, 0.07)",
      nameClass: "text-sky-700",
      badge: planBadge,
      badgeClass: "bg-sky-500/12 text-sky-700",
      cost: zaiCost,
      tokens: zaiTokens,
      // null = 加载中或加载失败终态；有结论（数据或错误）即视为已加载
      loaded: stats != null || zaiError != null,
      currentModel: stats?.current_model ?? null,
      avgTps: stats?.overall.avg_tps ?? null,
      speedQuality: stats?.overall.speedQuality ?? null,
      avgTtftMs: stats?.overall.avg_ttft_ms ?? null,
      cacheHitPct: zaiCacheHitPct,
      metrics: zcodeMetrics,
      empty: zcodeEmpty,
    },
    {
      id: "codex",
      name: "Codex",
      color: AGENT_COLOR.codex,
      tintBg: "rgba(16, 163, 127, 0.07)",
      nameClass: "text-emerald-700",
      badge: formatCodexPlan(codexRate?.plan_type),
      badgeClass: "bg-emerald-500/12 text-emerald-700",
      cost: codexCostRaw,
      tokens: codexTokens,
      // 有 error 说明已确认未安装/失败，允许被隐藏
      loaded: codex != null || codexError != null,
      currentModel: codex?.stats.current_model ?? null,
      avgTps: codex?.stats.overall.avg_tps ?? null,
      cacheHitPct: codexCacheHitPct,
      metrics: codexMetrics,
      empty: codexEmpty,
    },
    {
      id: "claude",
      name: "Claude",
      color: AGENT_COLOR.claude,
      tintBg: "rgba(217, 119, 87, 0.07)",
      nameClass: "text-orange-700",
      badge: claudeRate?.plan_type ?? null,
      badgeClass: "bg-orange-500/12 text-orange-700 capitalize",
      cost: claudeCostRaw,
      tokens: claudeTokens,
      // 有 error 说明已确认未安装/失败，允许被隐藏
      loaded: claude != null || claudeError != null,
      currentModel: claude?.stats.current_model ?? null,
      avgTps: claude?.stats.overall.avg_tps ?? null,
      speedQuality: claude?.stats.overall.speedQuality ?? null,
      cacheHitPct: claudeCacheHitPct,
      metrics: claudeMetrics,
      empty: claudeEmpty,
    },
    {
      id: "cursor",
      name: "Cursor",
      color: AGENT_COLOR.cursor,
      tintBg: "rgba(139, 92, 246, 0.07)",
      nameClass: "text-violet-700",
      badge: cursor?.membership_type ?? null,
      badgeClass: "bg-violet-500/12 text-violet-700 capitalize",
      cost: cursorCost,
      tokens: cursorTokens,
      // 有 error 说明已确认未配置/未登录/加载失败，允许被隐藏
      loaded: cursor != null || cursorError != null,
      currentModel: cursor?.current_model ?? null,
      cacheHitPct: cursorCacheHitPct,
      metrics: cursorQuota.metrics,
      empty: cursor?.logged_in
        ? (cursorQuota.empty ?? t("summary.noQuotaData"))
        : t("summary.notLoggedIn"),
      cycleResetAt: cursorQuota.cycleResetAt,
      cycleResetDate: cursorQuota.cycleResetDate,
    },
    {
      id: "kimi",
      name: "Kimi Code",
      color: AGENT_COLOR.kimi,
      tintBg: "rgba(67, 56, 202, 0.07)",
      nameClass: "text-indigo-700",
      badge: kimiRate?.plan_type ?? null,
      badgeClass: "bg-indigo-500/12 text-indigo-700",
      cost: kimiCostRaw,
      tokens: kimiTokens,
      // 有 error 说明已确认未安装/失败，允许被隐藏
      loaded: kimi != null || kimiError != null,
      currentModel: kimi?.stats.current_model ?? null,
      avgTps: kimi?.stats.overall.avg_tps ?? null,
      speedQuality: kimi?.stats.overall.speedQuality ?? null,
      avgTtftMs: kimi?.stats.overall.avg_ttft_ms ?? null,
      cacheHitPct: kimiCacheHitPct,
      metrics: kimiMetrics,
      empty: kimiEmpty,
    },
    {
      id: "copilot",
      name: "GitHub Copilot CLI",
      color: AGENT_COLOR.copilot,
      tintBg: "rgba(115, 86, 215, 0.07)",
      nameClass: "text-violet-700",
      badge: copilot?.stats.current_model?.model_id ?? null,
      badgeClass: "bg-violet-600/12 text-violet-700",
      badgeIsModel: true,
      cost: (copilot?.trend ?? []).reduce(
        (sum, point) => sum + (currency === "cny" ? point.cost_cny : point.cost_usd), 0
      ),
      tokens: copilot?.stats.overall.total_tokens ?? 0,
      loaded: copilot != null || copilotError != null,
      currentModel: copilot?.stats.current_model ?? null,
      cacheHitPct: cacheHitPctIncluded(copilot?.stats.overall),
      metrics: [],
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      color: AGENT_COLOR.gemini,
      tintBg: "rgba(66, 133, 244, 0.07)",
      nameClass: "text-blue-700",
      badge: gemini?.stats.current_model?.model_id ?? null,
      badgeClass: "bg-blue-600/12 text-blue-700",
      badgeIsModel: true,
      cost: (gemini?.trend ?? []).reduce(
        (sum, point) => sum + (currency === "cny" ? point.cost_cny : point.cost_usd), 0
      ),
      tokens: gemini?.stats.overall.total_tokens ?? 0,
      loaded: gemini != null || geminiError != null,
      currentModel: gemini?.stats.current_model ?? null,
      cacheHitPct: cacheHitPctIncluded(gemini?.stats.overall),
      metrics: (geminiQuota?.windows ?? []).flatMap((w) =>
        w.usedPercent == null ? [] : [{
          label: w.title,
          usedPct: w.usedPercent,
          resetAt: w.resetsAt ?? null,
        }]
      ),
      empty: t("summary.noQuotaData"),
    },
    {
      // DSH（DeepSeek Harness）：纯本地采集型（~/.dsh 会话数据），与
      // claude/kimi 同级——有花费/token 与速度，但**没有订阅额度窗口**
      // （后端无 rate_limits 字段），故 metrics 恒为空数组。
      // 额度区那行改用**真实用量摘要**（今日 Token + 花费）而不是「暂无额度
      // 数据」空文案：DSH 确实没有额度上限，不能编造百分比给额度窗口
      // （它要画「剩余 %」进度条），但把今日实际用量摆出来对用户是有信息量的。
      // 因无 plan_type 可作徽标，徽标退回最近使用的模型名。
      id: "dsh",
      name: "DeepSeek Harness",
      color: AGENT_COLOR.dsh,
      tintBg: "rgba(77, 107, 254, 0.07)",
      nameClass: "text-blue-700",
      badge: dsh?.stats.current_model?.model_id ?? null,
      badgeClass: "bg-blue-600/12 text-blue-700",
      badgeIsModel: true,
      cost: dshCostRaw,
      tokens: dshTokens,
      // 有 error 说明已确认未安装/失败，允许被隐藏
      loaded: dsh != null || dshError != null,
      currentModel: dsh?.stats.current_model ?? null,
      avgTps: dsh?.stats.overall.avg_tps ?? null,
      // 后端置 generation（真生成窗口）→ 卡片不带 ≈ 前缀
      speedQuality: dsh?.stats.overall.speedQuality ?? null,
      avgTtftMs: dsh?.stats.overall.avg_ttft_ms ?? null,
      cacheHitPct: dshCacheHitPct,
      metrics: [],
      empty: dshUsageSummary,
    },
    {
      // OpenCode（双数据源）：花费/token 来自**本地** opencode.db 采集快照
      // （与 dsh 同款口径），额度监控区展示 Go 套餐 5小时/本周/本月三档
      // （providerQuota["opencodego"]，官方 API 或本地估算）。两条链路互不
      // 重叠：官方接口只给百分比、不透出金额，故额度不进 cost/tokens，
      // 用量也不进 metrics——分工与 OpencodePanel 一致。
      // 无 CLI 时本机没有会话日志可统计，cost/tokens 双 0 → 该卡片被
      // activeAgents 过滤掉（此时只剩额度区那一行展示套餐用量）。
      id: "opencodego",
      name: "OpenCode",
      color: AGENT_COLOR.opencodego,
      tintBg: "rgba(249, 115, 22, 0.07)",
      nameClass: "text-orange-700",
      // 官方口径与本地估算需区分：本地估算是推算值，不能冒充官方额度
      badge: opencodeBadge?.label ?? null,
      badgeTitle: opencodeBadge?.title ?? null,
      badgeClass: "bg-orange-500/12 text-orange-700",
      cost: opencodeCostRaw,
      tokens: opencodeTokens,
      // 有结论即算已加载：额度缓存写入（ts>0）或本地快照到达/确认报错
      //（无 CLI 且未配 API Key 时两者皆无 → 保持加载态，不被误判为「零用量」）
      loaded:
        (providerQuota["opencodego"]?.ts ?? 0) > 0 ||
        opencode != null ||
        opencodeError != null,
      currentModel: opencode?.stats.current_model ?? null,
      avgTps: opencode?.stats.overall.avg_tps ?? null,
      // 后端置 request_average（逐条 assistant 消息的平均，非真生成窗口）
      // → 卡片自动带 ≈ 前缀
      speedQuality: opencode?.stats.overall.speedQuality ?? null,
      cacheHitPct: opencodeCacheHitPct,
      metrics: opencodeMetrics,
      empty: t("summary.noQuotaData"),
    },
    {
      // MiniMax Code（合并口径，与 OpencodePanel 的分工一致）：花费/token 来自
      // **本地** ~/.minimax 采集快照（与 OpenCode 同款），额度监控区展示套餐
      // 5 小时 / 本周窗口（providerQuota["minimax"]，仍由已存的 sk-cp- Key 查询）。
      // 两条链路互不重叠：官方接口只给百分比、不透出金额，故额度不进 cost/tokens，
      // 用量也不进 metrics。既没存过 Key 也没有本地用量时 cost/tokens 双 0 →
      // 该卡片被 activeAgents 过滤掉，只剩额度区那一行。
      id: "minimax",
      name: "MiniMax Code",
      color: AGENT_COLOR.minimax,
      tintBg: "rgba(0, 185, 107, 0.07)",
      nameClass: "text-emerald-700",
      badge: minimaxWeeklyUnlimited ? t("summary.minimaxWeeklyUnlimited") : null,
      weeklyUnlimited: minimaxWeeklyUnlimited,
      badgeClass: "bg-emerald-500/12 text-emerald-700",
      cost: minimaxcodeCostRaw,
      tokens: minimaxcodeTokens,
      // 有结论即算已加载：额度缓存写入（ts>0）或本地快照到达/确认报错。
      // 三者皆无 = 还在等首轮（没装 MiniMax Code 且没存过 Key 的机器），
      // 此时保持加载态，不被误判为「已加载且零用量」而闪出空卡片
      loaded:
        (providerQuota["minimax"]?.ts ?? 0) > 0 ||
        minimaxcode != null ||
        minimaxcodeError != null,
      currentModel: minimaxcode?.stats.current_model ?? null,
      avgTps: minimaxcode?.stats.overall.avg_tps ?? null,
      // 后端置 request_average（整次请求耗时的近似，无 TTFT）→ 卡片带 ≈ 前缀
      speedQuality: minimaxcode?.stats.overall.speedQuality ?? null,
      cacheHitPct: minimaxcodeCacheHitPct,
      metrics: minimaxMetrics,
      empty: t("summary.noQuotaData"),
    },
  ];

  /* 口径分界（本页统一）：总量类数字恒按「全量来源」汇总，与设置页的
     「统计展示来源」开关解耦——总花费/总 Token/合并趋势/模型 TOP 榜都
     计入全部 Agent（含被关闭展示的来源），开关只决定来源卡片等明细位的
     显隐；否则关掉任一来源后顶部总量与趋势/模型榜自相矛盾。此口径与
     主窗口总览页、菜单栏标题一致（均不按 loadAgentVisibility 过滤，见
     dashboard/overview/useOverviewData.ts 头注释），三处对齐后同一份
     数据在任意入口读到相同总量。 */
  const agents = allAgents.filter((agent) => agentVisibility[agent.id]);
  // 花费卡片只展示"加载中或有实际消耗"的 agent：已加载完成且 cost/tokens 双零的没有参考价值。
  // tokens>0 但 cost=0（缺价格）的必须保留。
  // 注：activeAgents 是展示明细（来源卡片列表），保持按展示开关过滤；
  // 「已加载完成且双零不展示」逻辑仍基于过滤后的 agents，语义不变。
  const activeAgents = agents.filter(
    (a) => !a.loaded || a.cost > 0 || a.tokens > 0
  );
  // 总量按全量来源求和（口径见上：不受展示开关影响）
  const totalCost = allAgents.reduce((s, a) => s + a.cost, 0);
  const totalTokens = allAgents.reduce((s, a) => s + a.tokens, 0);

  // 合并趋势：纳入全部来源并按各来源的 label 建立并集（全量口径，与
  // 顶部总量卡片一致；展示开关不参与，见上方口径说明）。
  const cursorDailyMap = new Map<
    string,
    { costCny: number; costUsd: number; tokens: number }
  >();
  (cursor?.daily ?? []).forEach((d) => {
    cursorDailyMap.set(d.date, {
      costCny: d.cost_usd * fxRate,
      costUsd: d.cost_usd,
      tokens: d.total_tokens,
    });
  });
  const zcodeTrendMap = new Map<string, TrendPoint>();
  trend.forEach((p) => zcodeTrendMap.set(p.label, p));
  // Codex / Claude / Kimi 趋势桶自带双货币花费，按 label 索引后直接相加（与 z.ai 桶格式一致）
  const codexTrendMap = new Map<string, TrendPoint>();
  (codex?.trend ?? []).forEach((p) => codexTrendMap.set(p.label, p));
  const claudeTrendMap = new Map<string, TrendPoint>();
  (claude?.trend ?? []).forEach((p) => claudeTrendMap.set(p.label, p));
  const kimiTrendMap = new Map<string, TrendPoint>();
  (kimi?.trend ?? []).forEach((p) => kimiTrendMap.set(p.label, p));
  // DSH 趋势桶同样自带双货币花费（后端 get_dsh_usage 用同一套 cost_for 折算）
  const copilotTrendMap = new Map((copilot?.trend ?? []).map((p) => [p.label, p]));
  const geminiTrendMap = new Map((gemini?.trend ?? []).map((p) => [p.label, p]));
  const dshTrendMap = new Map<string, TrendPoint>();
  (dsh?.trend ?? []).forEach((p) => dshTrendMap.set(p.label, p));
  // OpenCode 趋势桶同款（后端 get_opencode_usage 用同一套 cost_for 折算）
  const opencodeTrendMap = new Map<string, TrendPoint>();
  (opencode?.trend ?? []).forEach((p) => opencodeTrendMap.set(p.label, p));
  // MiniMax Code 趋势桶同款（后端 get_minimaxcode_usage 用同一套 cost_for 折算）
  const minimaxcodeTrendMap = new Map<string, TrendPoint>();
  (minimaxcode?.trend ?? []).forEach((p) =>
    minimaxcodeTrendMap.set(p.label, p)
  );

  const trendLabels: string[] = [];
  const trendLabelSet = new Set<string>();
  const addTrendLabel = (label: string) => {
    if (!trendLabelSet.has(label)) {
      trendLabelSet.add(label);
      trendLabels.push(label);
    }
  };
  // 趋势 label 并集与逐 label 合并均按全量来源（口径见上方 totalCost 处的
  // 说明）：展示开关只影响来源卡片等明细位，趋势与顶部总量必须同口径
  trend.forEach((p) => addTrendLabel(p.label));
  codexTrendMap.forEach((_point, label) => addTrendLabel(label));
  claudeTrendMap.forEach((_point, label) => addTrendLabel(label));
  cursorDailyMap.forEach((_point, label) => addTrendLabel(label));
  kimiTrendMap.forEach((_point, label) => addTrendLabel(label));
  copilotTrendMap.forEach((_point, label) => addTrendLabel(label));
  geminiTrendMap.forEach((_point, label) => addTrendLabel(label));
  dshTrendMap.forEach((_point, label) => addTrendLabel(label));
  opencodeTrendMap.forEach((_point, label) => addTrendLabel(label));
  minimaxcodeTrendMap.forEach((_point, label) => addTrendLabel(label));

  const mergedTrend: TrendPoint[] = trendLabels.map((label) => {
    const p =
      zcodeTrendMap.get(label) ??
      ({
        label,
        total_tokens: 0,
        requests: 0,
        cost_cny: 0,
        cost_usd: 0,
      } satisfies TrendPoint);
    const c = cursorDailyMap.get(label);
    const x = codexTrendMap.get(label);
    const a = claudeTrendMap.get(label);
    const k = kimiTrendMap.get(label);
    const cp = copilotTrendMap.get(label);
    const g = geminiTrendMap.get(label);
    const d = dshTrendMap.get(label);
    const o = opencodeTrendMap.get(label);
    const m = minimaxcodeTrendMap.get(label);
    return {
      label: p.label,
      total_tokens:
        p.total_tokens +
        (x?.total_tokens ?? 0) +
        (a?.total_tokens ?? 0) +
        (k?.total_tokens ?? 0) +
        (cp?.total_tokens ?? 0) +
        (g?.total_tokens ?? 0) +
        (d?.total_tokens ?? 0) +
        (o?.total_tokens ?? 0) +
        (m?.total_tokens ?? 0) +
        (c?.tokens ?? 0),
      requests:
        p.requests +
        (x?.requests ?? 0) +
        (a?.requests ?? 0) +
        (k?.requests ?? 0) +
        (cp?.requests ?? 0) +
        (g?.requests ?? 0) +
        (d?.requests ?? 0) +
        (o?.requests ?? 0) +
        (m?.requests ?? 0),
      cost_cny:
        p.cost_cny +
        (x?.cost_cny ?? 0) +
        (a?.cost_cny ?? 0) +
        (k?.cost_cny ?? 0) +
        (cp?.cost_cny ?? 0) +
        (g?.cost_cny ?? 0) +
        (d?.cost_cny ?? 0) +
        (o?.cost_cny ?? 0) +
        (m?.cost_cny ?? 0) +
        (c?.costCny ?? 0),
      cost_usd:
        p.cost_usd +
        (x?.cost_usd ?? 0) +
        (a?.cost_usd ?? 0) +
        (k?.cost_usd ?? 0) +
        (cp?.cost_usd ?? 0) +
        (g?.cost_usd ?? 0) +
        (d?.cost_usd ?? 0) +
        (o?.cost_usd ?? 0) +
        (m?.cost_usd ?? 0) +
        (c?.costUsd ?? 0),
    };
  });

  // 模型 TOP 榜同样按全量来源（口径见上方 totalCost 处说明）：展示开关
  // 只控制来源卡片等明细位，模型榜合计需与顶部总量/趋势一致
  const modelRows = buildModelRows(
    stats,
    cost,
    codex,
    claude,
    cursor,
    kimi,
    copilot,
    gemini,
    dsh,
    opencode,
    minimaxcode,
    pricing,
    currency,
    fxRate
  );
  const sortedModels = [...modelRows].sort((a, b) => {
    const av =
      sortBy === "cost" ? a.cost : sortBy === "token" ? a.tokens : a.requests;
    const bv =
      sortBy === "cost" ? b.cost : sortBy === "token" ? b.tokens : b.requests;
    return bv - av;
  });

  // 折叠态摘要 / 展开按钮所需的汇总数（只做展示，不改变任何统计口径）
  const modelTokenTotal = sortedModels.reduce((sum, m) => sum + m.tokens, 0);
  const trendTotalTokens = mergedTrend.reduce((sum, p) => sum + p.total_tokens, 0);
  const trendTotalCost = mergedTrend.reduce(
    (sum, p) => sum + (currency === "cny" ? p.cost_cny : p.cost_usd),
    0
  );
  const modelCardSummary = t("customize.summaryModels", {
    count: sortedModels.length,
    tokens: formatTokens(modelTokenTotal),
  });
  // 完整导出：全部模型行，保留当前排序；面板模型榜没有输入/输出拆分，
  // 画布会自动隐藏这两列，只展示请求 / 总 Token / 花费 / 占比
  const exportData =
    sortedModels.length > 0
      ? {
          rows: sortedModels.map((m) => ({
            key: m.key,
            name: displayModelName(m.name),
            source: m.source,
            requests: m.requests,
            input: null,
            output: null,
            tokens: m.tokens,
            cost: m.hasPrice ? m.cost : null,
            unpriced: !m.hasPrice,
            unsplit: false,
            share: modelTokenTotal > 0 ? m.tokens / modelTokenTotal : 0,
          })),
          currency,
          rangeLabel: rangeLabel ?? t("customize.usage.noRange"),
          filters: [
            deviceLabel ?? t("stats.deviceAll"),
            t("export.filterAllSources"),
          ],
        }
      : null;
  const trendCardSummary = t("customize.summaryTrend", {
    cost: formatCost(trendTotalCost, currency),
    tokens: formatTokens(trendTotalTokens),
  });
  const quotaCardSummary =
    hour5 != null || weekly != null
      ? t("customize.summaryQuota", {
          hour5: hour5 != null ? Math.round(100 - hour5.percentage) : "—",
          weekly: weekly != null ? Math.round(100 - weekly.percentage) : "—",
        })
      : t("customize.summaryQuotaFallback");
  const totalRequests = mergedTrend.reduce((sum, p) => sum + p.requests, 0);
  const heroCardSummary = `${formatCost(totalCost, currency)} · ${formatTokens(
    totalTokens
  )}`;
  // 英雄卡：金额拆「符号 + 数字」（符号小一号、轻一档、次要色）；金额连符号
  // 超过 5 个字符（如 ¥1286.40）时环缩小让位、数字降一档（设计稿 hero --long）
  const heroValue = formatCost(totalCost, currency);
  const heroLong = heroValue.length > 5;
  const heroMoney = splitMoney(heroValue);
  // 金额字号随可用宽度缩放（10A 第 7 条）：--hero-fit = 基准字号下的文字宽 /
  // 主列可用宽（下限 0.6），写在卡片元素上、CSS 里 font-size 乘它。只按「超过
  // 5 个字符」降档盖不住更长的金额（¥30169.55 会压到占比环上），自适应补足。
  // 量法：先把 --hero-fit 复位 1（读 scrollWidth 会同步强制布局），量完再写
  // 回；监听卡片宽度（字号一变 value 高度就变，监听 value 自己会反复触发）。
  const heroValueRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const val = heroValueRef.current;
    if (!val) return;
    const card = val.closest<HTMLElement>(".p-shero");
    if (!card) return;
    const apply = () => {
      card.style.setProperty("--hero-fit", "1");
      const need = val.scrollWidth; // 溢出被裁时仍是文字完整宽度
      const have = val.clientWidth;
      const fit =
        need > 0 && have > 0 && need > have ? Math.max(0.6, have / need) : 1;
      card.style.setProperty("--hero-fit", fit === 1 ? "1" : fit.toFixed(4));
    };
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(apply);
    ro.observe(card);
    return () => ro.disconnect();
  }, [heroValue]);
  // 环几何：84px / 线宽 8；--long（金额位数多）时 56px / 线宽 7（设计稿 ring()）
  const ringSize = heroLong ? 56 : 84;
  const ringStroke = heroLong ? 7 : 8;
  const ringR = (ringSize - ringStroke) / 2;
  const ringC = ringSize / 2;
  // 占比环：与改版前分布条同口径——全量来源里花费 > 0 的（不按展示开关过滤，
  // 否则隐藏高花费来源后环与列表占比分叉），按花费降序分段；环中心数字 =
  // 展示中的来源数（与原「N 来源」角标口径一致）
  const ringSegments = allAgents
    .filter((a) => a.cost > 0)
    .sort((a, b) => b.cost - a.cost)
    .map((a) => ({
      key: a.id,
      name: a.name,
      color: a.color,
      share: totalCost > 0 ? (a.cost / totalCost) * 100 : 0,
    }));
  // 「套餐余量」窗口行（QuotaLine）的重置时间 / 今日增量文案
  const resetAtLabel = t("common.resetAt", { time: "" });
  const buildReset = (at?: number | null) =>
    resetParts(at, now, resetDisplay, resetAtLabel);
  const deltaTextOf = (d?: AgentQuotaDelta) =>
    d && d.samples >= 2 && d.pct > 0
      ? t("quota.todayDelta", { pct: Math.round(d.pct) })
      : null;
  // 来源卡组不套单一卡片外框：单独读取注册表状态用于顺序 / 显隐
  const agentsCardState = editor.layout.cards["summary.agents"];
  const agentsOrder = editor.layout.order.indexOf("summary.agents");
  const speedAgents = agents.map((a) => ({
    id: a.id,
    name: a.name,
    color: a.color,
    currentModel: a.currentModel ?? null,
    avgTps: a.avgTps ?? null,
    speedQuality: a.speedQuality ?? null,
    avgTtftMs: a.avgTtftMs ?? null,
  }));

  return (
    <div className="panel-body">
      <PageLayoutEditProvider editor={editor}>
        {editor.editing && <LayoutEditorBar editor={editor} thumb />}
        {cursor?.events_incomplete && (
          <div className="p-pageerror" role="status">{t("cursor.eventsIncomplete")}</div>
        )}

        {editor.allHidden && !editor.editing && (
          <div className="card-base rounded-2xl px-4 py-6 text-center">
            <div className="text-[12px] font-semibold text-slate-700">
              {t("customize.noCardsTitle")}
            </div>
            <p className="p-allhidden__hint mt-1 text-[10px] leading-relaxed text-slate-500">
              {t("customize.noCardsHint")}
            </p>
            <div className="mt-3 flex justify-center gap-2">
              <button
                type="button"
                className="rounded-full bg-sky-500 px-3 py-1 text-[10px] font-medium text-white transition-colors hover:bg-sky-600"
                onClick={editor.restoreAllNow}
              >
                {t("customize.restoreAll")}
              </button>
              <LayoutEntryButton onClick={editor.openEditor} />
            </div>
          </div>
        )}

        <CardFrame
          frame={{ window: "panel", page: "summary", id: "summary.hero" }}
          className={`p-shero${heroLong ? " p-shero--long" : ""}`}
          summary={heroCardSummary}
          head={(controls) => (
            <div className="p-shero__head">
              <span className="p-shero__label">{t("summary.totalCost")}</span>
              {controls}
            </div>
          )}
        >
          <div className="p-shero__top">
            <div className="p-shero__main">
              <div ref={heroValueRef} className="p-shero__value num" title={heroValue}>
                {heroMoney.symbol !== "" && (
                  <span className="p-shero__cur">{heroMoney.symbol}</span>
                )}
                {heroMoney.num}
              </div>
              {/* 「· N 来源」只在最窄档显示（占比环藏起时补回环中心的来源
                  数，2.1；平时 display:none）；数字与环中心同源 */}
              <div
                className="p-shero__sub num"
                title={`${formatTokens(totalTokens)} Token · ${t("summary.sources", { count: activeAgents.length })}`}
              >
                {formatTokens(totalTokens)} Token
                <span className="p-shero__srcs">
                  {` · ${t("summary.sources", { count: activeAgents.length })}`}
                </span>
              </div>
            </div>
            {/* 占比环：绝对定位在卡片右上角、从标题行顶部开始（视觉与设计稿
                一致）。画法照 build-mock.py 的 ring()：段间留 1.3 的缝、
                每段悬浮提示「{来源名} {占比}%」 */}
            <div className="p-shero__ring">
              <svg viewBox={`0 0 ${ringSize} ${ringSize}`} aria-hidden="true">
                <circle
                  cx={ringC}
                  cy={ringC}
                  r={ringR}
                  fill="none"
                  stroke="var(--p-bar-track)"
                  strokeWidth={ringStroke}
                />
                {(() => {
                  let start = 0;
                  return ringSegments.map((seg) => {
                    const sweep = Math.max(seg.share - 1.3, 0.7);
                    const el = (
                      <circle
                        key={seg.key}
                        cx={ringC}
                        cy={ringC}
                        r={ringR}
                        fill="none"
                        stroke={seg.color}
                        strokeWidth={ringStroke}
                        pathLength={100}
                        strokeDasharray={`${sweep.toFixed(3)} ${(100 - sweep).toFixed(3)}`}
                        strokeDashoffset={(-start).toFixed(3)}
                        transform={`rotate(-90 ${ringC} ${ringC})`}
                      >
                        <title>{`${seg.name} ${Math.round(seg.share)}%`}</title>
                      </circle>
                    );
                    start += seg.share;
                    return el;
                  });
                })()}
              </svg>
              <div className="p-shero__ringcenter">
                <b className="num">{activeAgents.length}</b>
                <span>{t("summary.sourcesShort")}</span>
              </div>
            </div>
          </div>
        </CardFrame>

        <SimpleSpeedCard
          agents={speedAgents}
          speedLocal={speedLocalLabel}
          rangeLabel={rangeLabel ?? t("customize.usage.noRange")}
        />
        <SimpleUsageCard
          tokens={totalTokens}
          cost={totalCost}
          requests={totalRequests}
          currency={currency}
          rangeLabel={rangeLabel ?? t("customize.usage.noRange")}
        />

        {activeAgents.length > 0 && (
          <div
            className="p-scard"
            style={{
              order: agentsOrder >= 0 ? agentsOrder + 10 : undefined,
              display: agentsCardState?.hidden ? "none" : undefined,
            }}
          >
            {activeAgents.map((a) => (
              <SourceRow
                key={a.id}
                agent={a}
                currency={currency}
                costPct={totalCost > 0 ? a.cost / totalCost : 0}
                speedLocal={speedLocalLabel}
              />
            ))}
          </div>
        )}

      {agents.some(summaryQuotaHasContent) && (
        <SectionCard
          title={t("customize.card.quota")}
          card={{ window: "panel", page: "summary", id: "summary.quota" }}
          cardSummary={quotaCardSummary}
          className="p-card--frame p-sumcard"
        >
          <div className="p-qslist">
            {agents.map((a) => (
              <div
                key={a.id}
                className={`p-qs${a.id === "zai" ? " p-qs--anchor" : ""}`}
              >
                <div className="p-qs__head">
                  {(() => {
                    const brand = AGENT_BRAND[a.id] ?? null;
                    return brand ? (
                      <BrandTile brand={brand} color={a.color} size={18} />
                    ) : null;
                  })()}
                  <span className="p-qs__name" title={a.name}>
                    {a.name}
                  </span>
                  {a.badge && (
                    <span className="p-tag" title={a.badgeTitle ?? a.badge}>
                      {a.badge}
                    </span>
                  )}
                  {a.id === "codex" && codexSample && (
                    <span className="p-qs__meta num" title={codexSample.warning ?? codexSample.label}>
                      {codexSample.label}
                    </span>
                  )}
                  {/* 当前模型名不再显示（任务 Q：一行放不下，来源页的
                      「当前模型」卡里有；badge 是模型名时原本也不重复显示） */}
                  {a.cycleResetAt != null && a.cycleResetAt > now ? (
                    // Cursor 的 billing_cycle_end 只有日期精度：时间点仅出 MM-DD，
                    // 禁止显示由 ISO 日期解析出的假时分；双开「↻ 5d · 09-01」，
                    // 放不下省略时完整文字进悬浮提示
                    resetDisplay.datetime ? (
                      <span
                        className="p-qs__meta num"
                        title={`↻ ${formatCountdownCore(a.cycleResetAt - now)} · ${formatResetStamp(a.cycleResetAt, { withTime: false })}`}
                      >
                        ↻{" "}
                        {resetDisplay.countdown
                          ? `${formatCountdownCore(a.cycleResetAt - now)} · ${formatResetStamp(a.cycleResetAt, { withTime: false })}`
                          : formatResetStamp(a.cycleResetAt, { withTime: false })}
                      </span>
                    ) : resetDisplay.countdown ? (
                      <span
                        className="p-qs__meta num"
                        title={`↻ ${formatCountdownCore(a.cycleResetAt - now)}`}
                      >
                        ↻ {formatCountdownCore(a.cycleResetAt - now)}
                      </span>
                    ) : null
                  ) : a.cycleResetDate ? (
                    <span
                      className="p-qs__meta"
                      title={t("summary.resetDate", { date: a.cycleResetDate })}
                    >
                      {t("summary.resetDate", { date: a.cycleResetDate })}
                    </span>
                  ) : null}
                </div>
                {a.id === "zai" && accountQuotas.length >= 2 ? (
                  // 多账号：按账号分组展示（当前账号条目已由 DataCache 用 live quota 覆盖），
                  // 非当前账号组带切换按钮
                  <>
                    <AccountQuotaGroup
                      entries={accountQuotas}
                      onSwitch={(e) => sw.request(e)}
                      switchDisabled={sw.switching}
                    />
                    {sw.notice && (
                      <p
                        className={`p-qs__notice ${
                          sw.notice.kind === "ok"
                            ? "p-qs__notice--ok"
                            : "p-qs__notice--fail"
                        }`}
                      >
                        {sw.notice.text}
                      </p>
                    )}
                    {sw.confirming && (
                      <SwitchConfirmOverlay
                        account={sw.confirming}
                        switching={sw.switching}
                        onConfirm={sw.confirm}
                        onCancel={sw.cancel}
                      />
                    )}
                  </>
                ) : a.id === "kimi" && kimiCredentialEntries.length >= 1 ? (
                  // Kimi 凭证体系分组（1 条即分组）：CLI 链路失败时后端已回退
                  // 凭证体系，指标行与首条凭证同源；分组提供逐凭证明细。指标行
                  // 照常展示（CLI 直连或回退值），无值时只剩分组；仅 CLI 可用且
                  // 无凭证时 entries 为空，不进本分支、走原有指标/空文案
                  <>
                    {a.metrics.length > 0 && (
                      <div className="p-qs__rows">
                        {a.metrics.map((m, i) => (
                          <QuotaLine
                            key={m.label}
                            label={m.label}
                            title={m.title}
                            note={m.note}
                            remaining={100 - m.usedPct}
                            reset={buildReset(m.resetAt)}
                            delta={deltaTextOf(m.delta)}
                            last={i === a.metrics.length - 1}
                          />
                        ))}
                      </div>
                    )}
                    <KimiCredentialGroup entries={kimiCredentialEntries} />
                  </>
                ) : a.metrics.length > 0 ? (
                  <div className="p-qs__rows">
                    {a.metrics.map((m, i) => (
                      <QuotaLine
                        key={m.label}
                        label={m.label}
                        title={m.title}
                        note={m.note}
                        remaining={100 - m.usedPct}
                        reset={buildReset(m.resetAt)}
                        delta={deltaTextOf(m.delta)}
                        last={i === a.metrics.length - 1}
                      />
                    ))}
                  </div>
                ) : summaryQuotaShowsEmpty(a) ? (
                  <div className="p-qs__empty">{a.empty}</div>
                ) : null}
              </div>
            ))}
          </div>
        </SectionCard>
      )}

      {/* 合并趋势图 */}
      {mergedTrend.length > 0 && (
        <TrendChart
          points={mergedTrend}
          bucket={bucket}
          currency={currency}
          metric={trendMetric}
          onMetricChange={setTrendMetric}
          labelTarget={4}
          fill={sortedModels.length === 0}
          card={{ window: "panel", page: "summary", id: "summary.trend" }}
          cardSummary={trendCardSummary}
        />
      )}

      {/* 按模型排行 */}
      {sortedModels.length > 0 && (
        <SectionCard
          title={t("common.modelUsage")}
          card={{ window: "panel", page: "summary", id: "summary.models" }}
          cardSummary={modelCardSummary}
          className="p-card--frame p-sumcard"
          action={
            <div className="flex items-center gap-1">
              <SortToggle
                options={[
                  { key: "requests", label: t("common.requests") },
                  { key: "token", label: "Token" },
                  { key: "cost", label: t("common.cost") },
                ]}
                value={sortBy}
                onChange={setSortBy}
                accent="sky"
              />
              <button
                type="button"
                className="card-frame__control"
                title={t("export.entry")}
                aria-label={t("export.entry")}
                onClick={() => setExportOpen(true)}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-3 w-3"
                  aria-hidden
                >
                  <path d="M12 4v10" />
                  <path d="m8 11 4 4 4-4" />
                  <path d="M5 20h14" />
                </svg>
              </button>
            </div>
          }
        >
          <ModelRows
            rows={sortedModels.map((m) => ({
              key: m.key,
              name: displayModelName(m.name),
              title: m.mergedNote
                ? `${m.source} · ${m.name}（${m.mergedNote}）`
                : `${m.source} · ${m.name}`,
              sourceDot: m.color,
              sourceLabel: m.source,
              warn: m.hasPrice ? undefined : t("common.noPrice"),
              sub: `${t("common.requests")} ${formatTokens(m.requests)} · Token ${formatTokens(m.tokens)}`,
              cost: m.hasPrice ? formatCost(m.cost, currency) : "—",
              costMuted: !m.hasPrice,
            }))}
          />
        </SectionCard>
      )}
      </PageLayoutEditProvider>
      {exportOpen && exportData && (
        <ModelUsageExportModal
          data={exportData}
          onClose={() => setExportOpen(false)}
        />
      )}
    </div>
  );
}
