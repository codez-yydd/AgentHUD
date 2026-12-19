/**
 * 用量总览页取数 hook：并发拉取全部 Agent 的按日用量和 CLI 额度快照，同步开启时再读取全设备用量
 * （数据范围见 OverviewScope）。
 *
 * 设计要点：
 *  - 本地 SQLite 型来源一次取满 365 天（热力图要铺满 52 周）；指标卡 /
 *    Cursor 仍查询近 90 天，同步历史可随自定义范围扩展。
 *    （见 model.ts 的窗口常量）——切换页头时间范围只重新聚合、不重新取数；
 *  - 用量与菜单栏标题同口径，不按展示开关过滤（未安装的 CLI 静默
 *    回落 0，不占表行），本机 = 全部 USAGE_AGENT_IDS；「全部设备」包含已同步历史和本机待上传记录，
 *    成本一律按本机价格表折算；
 *  - 远端取数按 source 逐源请求（服务端 by_model 带 source、趋势桶不带，
 *    只能按来源分请求）；一律用 hour 桶再归到本地自然日——服务端 day 桶是
 *    UTC 零点对齐，非 UTC 时区会与「本地自然日」错位，无法与菜单栏对齐
 *    （见 model.addRemoteTrendDays 注释）；
 *  - 各 Agent 独立容错：「未安装 / 未登录」类错误静默按 0（不占表行、不进
 *    失败清单），其余错误只影响该 Agent 自己，其余照常渲染，失败清单在页面
 *    上以提示条列出；远端单源失败只是少了该源的远端贡献 + 置 remoteDegraded
 *    （弱提示条），不清空本机数据、不报错；
 *  - 不展示额度时，Codex、Claude 和 Kimi 只读取本机用量。Cursor 的用量本身依赖在线事件。
 *  - 额度快照固定近 8 天窗口（get_quota_history 是文件全量读，不该随页面
 *    范围放大），只取「当前」额度剩余，取不到则单元格回落 "--"；额度不合并
 *    远端（额度对比属于对比页的口径）。智谱、OpenCode Go 和 MiniMax 额度由独立 hook 读取，
 *    仅在表格和对应来源开启时更新，不进入用量缓存。
 *  - 缓存只恢复按来源统计的用量。账号额度、Cursor 明细和包含它的合计
 *    在每次进入页面时重新核对，避免其他登录的额度或用量短暂上屏。
 *  - 模型用量表的数据来源：各 Agent 日聚合的 by_model（本机 + 远端逐日已合并
 *    进 DayAgg.byModel）、Cursor 的按「日 + 模型」聚合旁路
 *    （cursorByModelByDay）与本机价格表（pricing，统一折算模型成本，与远端
 *    合并共用）；时间范围切换同样是纯切片，不重新取数；
 *  - 发布节奏分两种：已有可显示数据（快照命中 / 手动刷新）时一次性发布——
 *    本机数据、远端合并**全部就绪后才发布**，不再先出「仅
 *    本机」的较小数值、等远端到了再翻倍（用户可感知的数字从少到多跳变）；
 *    首载无快照时本机慢来源允许分批显示，明确标出仍在等待的来源（partial，
 *    只上屏、不缓存、不记更新时间，remotePending 保持 true）缩短骨架时间，
 *    完整结果到了整份替换。有上一次完整快照时先上屏旧值、后台静默刷新，
 *    完成后整份替换；请求序号守卫保证旧请求的结果不覆盖新数据；
 *  - 同步配置与本地取数并行发起，只有远端合并等待配置（避免「先按未启用同步
 *    的本机口径取一遍、拿到设备配置后又全量重取」的双取）；读取走两页共享
 *    缓存（../syncConfig，每次取数 refresh 强制重读），失败或超时按未启用
 *    同步处理，不卡首屏；
 *  - 数据范围（本机 / 全部设备）是纯视图切换：远端数据在同步开启时随加载
 *    一并取回，切范围不重新取数、不进入加载态（loading 只在首载与手动刷新
 *    出现）。
 */
import type { AgentVisibility } from "../../agentVisibility";
import { useAccountQuota } from "./useAccountQuota";
import { hasIndependentHistory, useLocalQuotaHistory } from "../useLocalQuotaHistory";
import { useLoginChange } from "../useLoginChange";
import {
  currentQuotaKey,
  dashboardQuotaKind,
  isValidCursorWeek,
  type DashboardQuotaKind,
  type OpencodeGoOrigin,
} from "../../agentQuota";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type {
  AgentQuotaSource,
  AgentQuotaWindowKey,
  AgentQuotaSnapshot,
  CodexRateLimits,
  PricingConfig,
  SyncConfig,
  TrendBucket,
} from "../../types";
import {
  fetchClaudeUsage,
  fetchCodexUsage,
  fetchCursorUsage,
  fetchCursorUsageEvents,
  fetchCopilotUsage,
  fetchGeminiUsage,
  fetchDshUsage,
  fetchKimiUsage,
  fetchMinimaxcodeUsage,
  fetchOpencodeUsage,
  fetchPricing,
  fetchTrend,
  getAgentQuotaHistory,
  loadFxRate,
} from "../../api";
import { remoteSourceOf } from "../compare/model";
import { compareRemotePlan, isRemoteSyncUsable, remoteDeviceListIdentity } from "../remoteScope";
import {
  peekSyncConfigCached,
  readSyncConfigCached,
  subscribeSyncConfigInvalidated,
} from "../syncConfig";
import {
  QUOTA_LOOKBACK_DAYS,
  USAGE_AGENT_IDS,
  USAGE_WINDOW_DAYS,
  WINDOW_DAYS,
  addCursorDays,
  addLocalDays,
  addRemoteTrendDays,
  addTrendDays,
  agentLabel,
  buildDayKeys,
  dayKeyOf,
  emptyDay,
  loadOverviewScope,
  mergeDayMaps,
  overviewRemoteStart,
  saveOverviewScope,
  startOfLocalDay,
  type DayAgg,
  type OverviewScope,
  type UsageAgentId,
} from "./model";
import { collectRemoteSources, retryUsageSources, loadSynchronizedUsage, settleUsage, trackUsageRetries, type RetryResults, type UsageFailure, type UsageRetry } from "../../remoteUsageRange";

/** 日桶粒度（趋势/热力图/指标卡共用；不随范围切换，避免重复取数） */
const TREND_BUCKET: TrendBucket = "day";

/** 页面之间只复用已去除账号额度和 Cursor 明细的用量。 */
let overviewCache: { data: OverviewRaw; at: number } | null = null;

/** 缓存新鲜期：超过则在后台静默刷新（不阻塞界面，完成后替换数据） */
const CACHE_FRESH_MS = 60_000;

// ===== 持久化快照（localStorage）=====
// 只恢复当天的分来源统计。旧版本包含登录相关数据，不再载入。
const OVERVIEW_CACHE_KEY = "zbar-dashboard-overview-cache";
const OVERVIEW_CACHE_VERSION = 6;
/** Map → 可 JSON 序列化的标记键（OverviewRaw 里 merged/quotas/byModel 都是 Map） */
const MAP_MARK = "__zbarMap";

function overviewReplacer(_key: string, value: unknown): unknown {
  return value instanceof Map ? { [MAP_MARK]: Array.from(value.entries()) } : value;
}

function overviewReviver(_key: string, value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    Array.isArray((value as Record<string, unknown>)[MAP_MARK])
  ) {
    return new Map(
      (value as Record<string, unknown>)[MAP_MARK] as [unknown, unknown][]
    );
  }
  return value;
}

/** 读取当天持久化快照；解析失败 / 结构不符 / 跨天一律返回 null（静默降级） */
function loadPersistedOverview(): { data: OverviewRaw; at: number } | null {
  try {
    const raw = localStorage.getItem(OVERVIEW_CACHE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw, overviewReviver) as {
      version?: number;
      at?: number;
      data?: OverviewRaw;
    };
    if (saved?.version !== OVERVIEW_CACHE_VERSION) {
      localStorage.removeItem(OVERVIEW_CACHE_KEY);
      return null;
    }
    if (
      typeof saved.at !== "number" ||
      !saved.data
    ) {
      return null;
    }
    const data = saved.data;
    const expectedStart = startOfLocalDay(
      addLocalDays(Date.now(), -(WINDOW_DAYS - 1))
    );
    if (
      data.windowStartMs !== expectedStart ||
      !Array.isArray(data.dayKeys) ||
      !(data.merged instanceof Map) ||
      !(data.quotas instanceof Map) ||
      !(data.cursorByModelByDay instanceof Map) ||
      !Array.isArray(data.perAgent) ||
      !Array.isArray(data.remotePerAgent) ||
      !Array.isArray(data.failures)
    ) {
      return null;
    }
    return { data: overviewLedger(data), at: saved.at };
  } catch {
    return null;
  }
}

/** Recompute the combined heatmap as well. Dropping just the Cursor row would
 * still leave the previous account's totals in the summary and chart.
 * 缓存投影同时剥离远端合并与旧降级态：跨页/磁盘旧缓存只能恢复本机口径。 */
export function overviewLedger(data: OverviewRaw): OverviewRaw {
  const perAgent = data.perAgent.filter(row => row.id !== "cursor");
  return {
    ...data,
    perAgent,
    remotePerAgent: [],
    pendingRemote: undefined,
    failedRemoteAgents: [],
    remoteFailureReasons: undefined,
    merged: mergeDayMaps(perAgent.map(row => row.days)),
    cursorByModelByDay: new Map(),
    cursorIncomplete: false,
    quotas: new Map(),
    failures: [],
    remoteDegraded: false,
  };
}

function savePersistedOverview(data: OverviewRaw, at: number): void {
  try {
    localStorage.setItem(
      OVERVIEW_CACHE_KEY,
      JSON.stringify(
        { version: OVERVIEW_CACHE_VERSION, at, data },
        overviewReplacer
      )
    );
  } catch {
    // 忽略：QuotaExceededError / 隐私模式 / 序列化失败
  }
}

/** 5 小时窗口剩余（无该窗口的 Agent 为 null） */
export interface Hour5Info {
  /** 剩余百分比 0-100（= 100 - 已用） */
  remainingPct: number;
  /** 下次重置时间（毫秒，可能为 null） */
  resetAt: number | null;
}

/** 月额度窗口剩余（provider 通道的 key="monthly" 窗口；快照体系没有月窗口，
 *  对应 Agent 的 QuotaInfo.monthly 恒为 null）。形状与 Hour5Info 一致。 */
export type MonthlyInfo = Hour5Info;

/** 单条额度结论（周额度剩余，Cursor 为账单周期） */
export interface QuotaInfo {
  /** 剩余百分比 0-100（= 100 - 已用）；仅“周额度不限量”说明时为 null */
  remainingPct: number | null;
  /** 下次重置时间（毫秒，可能为 null） */
  resetAt: number | null;
  /** 窗口语义：weekly = 周额度；billing = 账单周期（Cursor） */
  window: DashboardQuotaKind;
  localEstimate?: boolean;
  /** OpenCode Go selected live credential source; null for every other source. */
  opencodeOrigin?: OpencodeGoOrigin | null;
  /** MiniMax weekly placeholder is unlimited, not a percentage. */
  weeklyUnlimited?: boolean;
  codexSample?: Pick<CodexRateLimits, "origin" | "observed_at">;
  /** 5 小时窗口剩余（快照 / provider quota 有该窗口时给出，否则 null） */
  hour5?: Hour5Info | null;
  /** Additional allowance shown beneath the primary quota. */
  fixed30?: Hour5Info | null;
  monthly: MonthlyInfo | null;
}

/** 单 Agent 的按日聚合（本机或远端一份） */
export interface AgentDays {
  id: UsageAgentId;
  days: Map<string, DayAgg>;
  pendingDays?: Map<string, DayAgg> | null;
  pendingIncomplete?: boolean;
  lastSyncAt?: number;
}

/** Cursor 单日按模型的聚合（后端 events 按日拆分，不并入 DayAgg.byModel，
 *  单独一条旁路给模型用量表）；成本用 Cursor 后端算好的 cost_usd（美元），
 *  人民币由展示层乘汇率折算，不重新按价格表折算。 */
export interface CursorModelAgg {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  total: number;
  costUsd: number;
}

/** 单 Agent 本地取数结果：按日聚合 + Cursor 专有的范围内模型聚合旁路 */
interface AgentLocalLoad {
  cursorIncomplete?: boolean;
  codexRate?: CodexRateLimits | null;
  days: Map<string, DayAgg>;
  /** 仅 Cursor 非空：日键 → 该日按模型聚合（其余 Agent 的 by_model 已逐日
   *  并入 days 的 DayAgg.byModel） */
  cursorModelsByDay: Map<string, Map<string, CursorModelAgg>>;
}

/** 页面一次性取数结果（范围/数据范围切换时只读它做切片聚合） */
export interface OverviewRaw {
  cursorIncomplete: boolean;
  /** 取数窗口日键（365 天，升序，"MM-DD"，末位为今天）；指标卡/趋势/表格
   *  按 90 天切片、热力图取最近 52 周 */
  dayKeys: string[];
  /** 窗口起始日 0 点（热力图列对齐用） */
  windowStartMs: number;
  /** 本机跨 Agent 合并的按日聚合（缺失日期视为 0） */
  merged: Map<string, DayAgg>;
  /** 本机各 Agent 的按日聚合（Agent 表与透视用） */
  perAgent: AgentDays[];
  /** Cursor 按「日 + 模型」聚合（Cursor events 口径，固定 90 天取数窗口；
   *  未登录 / 取数失败为空表）——模型用量表按所选日键切片，避免 90 天
   *  历史模型出现在今日视图 */
  cursorByModelByDay: Map<string, Map<string, CursorModelAgg>>;
  /** 同步覆盖范围内各 Agent 去重后的按日用量。 */
  remotePerAgent: AgentDays[];
  usageToMs?: number;
  pendingLocal?: UsageAgentId[];
  pendingRemote?: UsageAgentId[];
  failedRemoteAgents?: UsageAgentId[];
  remoteFailureReasons?: Partial<Record<UsageAgentId, UsageFailure>>;
  /** 各 Agent 的当前额度剩余（取不到则无键；额度不合并远端） */
  quotas: Map<UsageAgentId, QuotaInfo>;
  /** USD→CNY 汇率（本机配置，用于 Cursor 与远端成本的按日人民币折算） */
  fxRate: number;
  /** 本机价格表（模型用量表折算模型成本用；读取失败为 null，成本按 0）。
   *  与远端合并共用同一份，不重复请求。 */
  pricing: PricingConfig | null;
  /** 取数失败的 Agent 展示名（部分失败提示用，不阻断其余数据） */
  failures: string[];
  /** 「全部设备」下远端单源取数失败（弱提示条用，已降级为本机口径） */
  remoteDegraded: boolean;
}

/** 一次完整发布的载荷：本机 + 远端全部就绪后才发布 */
interface OverviewPublish {
  retryResults?: RetryResults<UsageAgentId>;
  retryFailed?: UsageRetry;
  manualRetry?: boolean;
  data: OverviewRaw;
  /** 全部 Agent 失败时的错误串（随唯一一次发布给出，否则 null） */
  fatalError: string | null;
  /** true = 本机、远端或额度的中间态，只在
   *  当前没有任何可显示数据的首载时先行发布，消费方只上屏（骨架 → 内容），
   *  不写缓存、不记更新时间；false = 完整口径（含全失败的错误态发布） */
  partial: boolean;
}

export interface OverviewDataState {
  data: OverviewRaw | null;
  loading: boolean;
  /** 全部 Agent 都失败时的错误信息（部分失败走 failures 提示） */
  error: string | null;
  lastUpdatedAt: number | null;
  reload: () => void;
  /** 当前数据范围偏好（「全部设备」= 本机 + 其他设备） */
  scope: OverviewScope;
  setScope: (scope: OverviewScope) => void;
  /** 多设备同步是否已启用（未启用时范围控件禁用并脚注说明） */
  syncEnabled: boolean;
  syncIdentity: string | null;
  lastSyncAt?: number;
  /** 同步配置是否已读到（或已超时回退）：未就绪前不闪「未启用同步」提示 */
  syncReady: boolean;
  /** 全设备用量仍在加载（页头标记用）。 */
  remotePending: boolean;
  retryingRemote: UsageAgentId[];
  retryResults?: RetryResults<UsageAgentId>;
  retryFailed?: UsageRetry;
}

/** 错误信息截断（后端错误可能是长串中文提示，提示条只展示摘要） */
function shortError(error: unknown): string {
  const text = String(error).replace(/^Error:\s*/, "");
  return text.length > 120 ? text.slice(0, 117) + "…" : text;
}

/**
 * 「未安装 / 未登录 / 未使用过」类取数错误的识别。
 *
 * 正则匹配 Rust 后端返回的中文错误串（未找到 / 未安装 / 会话目录），只做布尔
 * 分支、不参与翻译——与面板 SummaryTab 的同款判定逐条对齐。总览按「全部
 * USAGE_AGENT_IDS 无条件取数」后，未安装的 CLI 会返回「未找到 xxx 会话目录」
 * 这类提示：它们不是取数失败，静默按 0 处理（不占表行、不进失败清单），
 * 否则每台机器都会常驻一条「部分 Agent 取数失败」的噪声提示。
 * 其余错误（数据库损坏、解析失败、Cursor 登录过期、网络失败）仍照常登记。
 */
const MISSING_INSTALL_RE = /未找到|未安装|会话目录/;

/** 该错误是否属于「未安装 / 未登录」的静默降级情形 */
function isMissingInstall(error: string | null): boolean {
  return error != null && MISSING_INSTALL_RE.test(error);
}

/** 单任务容错：失败返回 error 而不抛，保证 Promise.all 整体不中断 */
async function settle<T>(task: () => Promise<T>): Promise<{ value: T | null; error: string | null }> {
  try {
    return { value: await task(), error: null };
  } catch (e) {
    return { value: null, error: shortError(e) };
  }
}

/**
 * 单 Agent 的本地按日用量（各 usage 命令的 trend 已由后端按定价折算成本）。
 * 窗口：SQLite 型来源取满 365 天（热力图 52 周需要一年，单查询成本低）；
 * Cursor 维持 90 天（events 全年分页拉取太慢，90 天之前的热力格子 = 纯本机
 * 口径中不含 Cursor 的部分）。
 *
 * 除按日聚合外，Cursor 额外带出范围内按模型聚合（其 events 无按日拆分），
 * 供模型用量表使用，见 AgentLocalLoad。
 */
async function loadAgentDays(
  id: UsageAgentId,
  nowMs: number,
  fxPromise: Promise<number>,
  usageOnly: boolean
): Promise<AgentLocalLoad> {
  const days = new Map<string, DayAgg>();
  const cursorModelsByDay = new Map<string, Map<string, CursorModelAgg>>();
  const toMs = nowMs;
  const windowDays = id === "cursor" ? USAGE_WINDOW_DAYS : WINDOW_DAYS;
  const fromMs = startOfLocalDay(addLocalDays(nowMs, -(windowDays - 1)));
  switch (id) {
    case "zai": {
      // ZCode 主统计：trend 即按日聚合（与 get_stats 同库同口径）
      addTrendDays(await fetchTrend(fromMs, toMs, TREND_BUCKET), days);
      break;
    }
    case "codex": {
      const snapshot = await fetchCodexUsage(fromMs, toMs, TREND_BUCKET, { withModes: true, usageOnly });
      addTrendDays(snapshot.trend, days);
      for (const { label, modes } of snapshot.mode_usage ?? []) {
        const day = days.get(label);
        if (day) day.codexModes = modes;
      }
      return { days, cursorModelsByDay, codexRate: snapshot.rate_limits };
    }
    case "claude": {
      addTrendDays((await fetchClaudeUsage(fromMs, toMs, TREND_BUCKET, { usageOnly })).trend, days);
      break;
    }
    case "kimi": {
      addTrendDays((await fetchKimiUsage(fromMs, toMs, TREND_BUCKET, { usageOnly })).trend, days);
      break;
    }
    case "copilot": {
      addTrendDays((await fetchCopilotUsage(fromMs, toMs, TREND_BUCKET)).trend, days);
      break;
    }
    case "gemini": {
      addTrendDays((await fetchGeminiUsage(fromMs, toMs, TREND_BUCKET)).trend, days);
      break;
    }
    case "dsh": {
      addTrendDays((await fetchDshUsage(fromMs, toMs, TREND_BUCKET)).trend, days);
      break;
    }
    case "opencodego": {
      // 本地取数命令是 get_opencode_usage（模块名 opencode 是后端来源名）
      addTrendDays((await fetchOpencodeUsage(fromMs, toMs, TREND_BUCKET)).trend, days);
      break;
    }
    case "minimax": {
      // 本地取数命令是 get_minimaxcode_usage（后端来源名 minimaxcode）
      addTrendDays((await fetchMinimaxcodeUsage(fromMs, toMs, TREND_BUCKET)).trend, days);
      break;
    }
    case "cursor": {
      // Cursor 走独立快照：daily 为按日明细，事件按请求范围后端已切片；
      // 人民币折算需要汇率，等同一份已发起的汇率读取（不额外串行）。
      // by_model_daily 为「日 + 模型」聚合，供模型用量表按所选范围切片。
      const snapshot = usageOnly
        ? await fetchCursorUsageEvents(fromMs, toMs)
        : await fetchCursorUsage(fromMs, toMs);
      addCursorDays(snapshot.daily, await fxPromise, days);
      // 后端按「日 + 模型」返回（完整日期），转成前端统一的 MM-DD 日键；
      // 同一天多个模型各占一条，后续 buildModelRows 按所选 range 的 keys 切片
      for (const model of snapshot.by_model_daily ?? []) {
        if (model.date.length < 10) continue;
        const dayKey = model.date.slice(5);
        if (!/^\d{2}-\d{2}$/.test(dayKey)) continue;
        const byModel =
          cursorModelsByDay.get(dayKey) ??
          (() => {
            const created = new Map<string, CursorModelAgg>();
            cursorModelsByDay.set(dayKey, created);
            return created;
          })();
        byModel.set(model.model, {
          requests: model.requests,
          input: model.input_tokens,
          output: model.output_tokens,
          cacheRead: model.cache_read_tokens,
          total: model.total_tokens,
          costUsd: model.cost_usd,
        });
      }
      return { days, cursorModelsByDay, cursorIncomplete: snapshot.events_incomplete };
    }
  }
  return { days, cursorModelsByDay };
}

/**
 * 单 Agent 的同步历史与待上传用量，按本地日聚合。
 * 来源名沿用对比页的域映射（remoteSourceOf：zai→zcode、opencodego→opencode、
 * minimax→minimaxcode，其余同名）；未登记远端来源的 Agent（Cursor 明细不上传）
 * 返回 null，调用方直接跳过。
 * 每段最多 90 天。自定义范围更长时，按相邻本地日期分段查询。
 * 价格表由调用方统一读取后传入（与模型用量表共用同一份，不重复请求）。
 */
async function loadRemoteAgentDays(
  id: UsageAgentId,
  fromMs: number,
  toMs: number,
  deviceId: string,
  pricing: PricingConfig | null,
  fxRate: number,
  windowKeys: Set<string>,
  isCurrent: () => boolean,
  onRetry?: (active: boolean) => void,
): Promise<{ days: Map<string, DayAgg>; pendingDays: Map<string, DayAgg> | null; lastSyncAt?: number; degraded: boolean } | null> {
  const source = remoteSourceOf(id);
  if (!source) return null;
  const days = new Map<string, DayAgg>();
  // A complete empty synced day also replaces the local projection.
  for (let day = startOfLocalDay(fromMs); day < toMs; day = addLocalDays(day, 1)) {
    const key = dayKeyOf(day);
    if (windowKeys.has(key)) days.set(key, emptyDay());
  }
  let codexModesUnavailable = false;
  const result = await loadSynchronizedUsage(source, fromMs, toMs, {
    allDeviceId: deviceId, retryTransient: !!onRetry, onRetry,
  }, isCurrent);
  for (const remote of result.chunks) {
    addRemoteTrendDays(remote, pricing, fxRate, windowKeys, days);
    if (id === "codex" && remote.codex_modes == null &&
        !remote.trend.some(bucket => bucket.codex_modes != null)) {
      codexModesUnavailable = true;
    }
  }
  if (codexModesUnavailable) {
    for (const day of days.values()) {
      if (day.requests > 0 || day.total > 0) day.codexModesUnavailableOnServer = true;
    }
  }
  const pendingDays = result.pending ? new Map<string, DayAgg>() : null;
  if (pendingDays && result.pending) {
    for (const chunk of result.pending) addRemoteTrendDays(chunk, null, fxRate, windowKeys, pendingDays);
  }
  return { days, pendingDays, lastSyncAt: result.lastSyncAt, degraded: result.pending_incomplete };
}

function clampPct(v: number): number {
  return Math.min(100, Math.max(0, v));
}

/** 各来源的默认窗口。当前读数优先，缺失时不推断额度。 */
const AGENT_QUOTA_WINDOW: Record<AgentQuotaSource, AgentQuotaWindowKey> = {
  codex: "weekly",
  claude: "weekly",
  kimi: "weekly",
  cursor: "cursor_auto",
  gemini: "pro",
};

/** 快照窗口 → 5 小时剩余（无该窗口 / 百分比非法为 null） */
function hour5From(snapshot: AgentQuotaSnapshot): Hour5Info | null {
  const window = snapshot.windows.find((w) => w.key === "hour5");
  if (!window || !Number.isFinite(window.used_pct)) return null;
  return {
    remainingPct: clampPct(100 - window.used_pct),
    resetAt: window.reset_at ?? null,
  };
}

/** Codex / Claude / Cursor / Kimi 额度快照 → 各来源最新一条有效窗口 */
export function agentQuotasFrom(
  snapshots: AgentQuotaSnapshot[],
  nowMs = Date.now()
): Map<UsageAgentId, QuotaInfo> {
  const latestBySource = new Map<AgentQuotaSource, AgentQuotaSnapshot>();
  for (const snapshot of snapshots) {
    const previous = latestBySource.get(snapshot.source);
    if (!previous || snapshot.ts >= previous.ts) latestBySource.set(snapshot.source, snapshot);
  }
  const out = new Map<UsageAgentId, QuotaInfo>();
  for (const [source, snapshot] of latestBySource) {
    const windowKey = currentQuotaKey([snapshot], AGENT_QUOTA_WINDOW[source], nowMs);
    const window = snapshot.windows.find((w) =>
      w.key === windowKey &&
      (source === "cursor" && windowKey === "weekly"
        ? isValidCursorWeek(w.used_pct, w.reset_at, nowMs)
        : true)
    );
    if (!window || !Number.isFinite(window.used_pct)) continue;
    const extra = source === "codex" && windowKey === "weekly"
      ? snapshot.windows.find((w) => w.key === "codex_30d")
      : undefined;
    const month = source === "kimi" && windowKey === "weekly"
      ? snapshot.windows.find((w) => w.key === "monthly" && Number.isFinite(w.used_pct))
      : undefined;
    out.set(source, {
      remainingPct: clampPct(100 - window.used_pct),
      resetAt: window.reset_at ?? null,
      window: dashboardQuotaKind(windowKey),
      fixed30: extra ? { remainingPct: clampPct(100 - extra.used_pct), resetAt: extra.reset_at } : null,
      hour5: source === "cursor" && windowKey === "weekly" ? null : hour5From(snapshot),
      monthly: month ? { remainingPct: clampPct(100 - month.used_pct), resetAt: month.reset_at } : null,
    });
  }
  return out;
}

/** Project the current reading without recording a fallback as a new sample. */
export function codexQuotaFromRate(rate: CodexRateLimits): QuotaInfo | null {
  const allowance = (pct?: number | null, reset?: number | null) =>
    pct != null && Number.isFinite(pct) && pct >= 0 && pct <= 100
      ? { remainingPct: 100 - pct, resetAt: reset ?? null } : null;
  const weekly = allowance(rate.secondary_pct, rate.secondary_reset_at);
  const fixed = allowance(rate.thirty_day_pct, rate.thirty_day_reset_at);
  const hour5 = allowance(rate.primary_pct, rate.primary_reset_at);
  const main = weekly ?? fixed ?? hour5;
  if (!main) return null;
  return {
    ...main,
    window: weekly ? "weekly" : fixed ? "codex_30d" : "hour5",
    hour5,
    fixed30: weekly ? fixed : null,
    monthly: null,
    codexSample: { origin: rate.origin, observed_at: rate.observed_at },
  };
}

// ===== 取数主流程 =====

function quotaStart(now: number) {
  return startOfLocalDay(addLocalDays(now, -QUOTA_LOOKBACK_DAYS));
}

/**
 * 拉取全部数据并按发布节奏分两种：
 *
 * - 本机阶段：SQLite 日桶与汇率并行，导入完成后并行读取额度历史和同步用量；任一 Agent 失败只登记
 *   failures，全部失败时通过 fatalError 交给页面展示错误态；
 * - 启用同步时，读取同步历史及本机待上传用量；
 * - 已有可显示数据（快照命中 / 手动刷新）时维持一次性发布——两者都结束后
 *   才 publish 完整口径，不发布「仅本机」中间态，避免指标卡 / 额度从少到多
 *   跳一次；当天首载无任何可显示数据（eager = true）时，本机阶段一到就先
 *   发布本机用量（partial: true），额度就绪后可补充一次，最终整份替换。中间态不写缓存、不记更新
 *   时间（消费侧见 hook 的 publish 回调）；
 * - 首屏速度由调用方的持久化快照兜底：有上次完整结果时先上屏旧值，这里只做
 *   后台刷新；没有快照时靠 eager 中间态缩短骨架时间。
 */
export async function loadOverview(
  syncPromise: Promise<SyncConfig | null>,
  publish: (payload: OverviewPublish) => void,
  eager: boolean,
  quotaSources: ReadonlySet<UsageAgentId>,
  reusable?: OverviewRaw,
  readHistory: (fromMs: number, toMs: number) => Promise<AgentQuotaSnapshot[]> =
    (fromMs, toMs) => getAgentQuotaHistory(fromMs, toMs, "latestPerSource"),
  requestedFromMs?: number,
  isCurrent: () => boolean = () => true,
  onRetries: (ids: UsageAgentId[]) => void = () => {},
  onManualBusy: (ids: UsageAgentId[]) => void = () => {},
): Promise<void> {
  const now = Date.now();
  const toMs = now;
  const windowStartMs = startOfLocalDay(addLocalDays(now, -(WINDOW_DAYS - 1)));
  const dayKeys = buildDayKeys(windowStartMs, WINDOW_DAYS);
  // 指标卡 / 趋势 / 表格与远端合并共用的 90 天切片（口径与改动前一致）
  const usageKeySet = new Set(dayKeys);
  const remoteStartMs = overviewRemoteStart(now, requestedFromMs);

  // 汇率仅用于 Cursor / 远端成本的按日人民币折算（其余来源的成本由后端算好）
  const fxPromise = loadFxRate().catch(() => 7.2);

  // 价格表：模型用量表要按模型折算本机 + 远端成本（与菜单栏标题 / 面板汇总页
  // 同款口径），远端合并也复用同一份，因此提到主流程统一读取（失败按 null，
  // 成本列回落 0，token 照常统计）。读取是本地文件命令，与前述请求并行发起。
  const pricingPromise = fetchPricing().catch(() => null as PricingConfig | null);

  // CLI 额度快照在用量查询之后读取。
  const quotaFromMs = quotaStart(now);
  type LocalResult = { id: UsageAgentId; value: AgentLocalLoad | null; error: string | null };
  const costs = Promise.all([fxPromise, pricingPromise]);
  const completed = new Map<UsageAgentId, LocalResult>();
  let preview: ReturnType<typeof setTimeout> | undefined;
  let localShown = false;

  // 构建独立快照，保证迟到的结果不修改已经显示的合计，顺序始终跟随来源列表。
  function snapshot(results: LocalResult[], [fxRate, pricing]: Awaited<typeof costs>) {
    const perAgent: AgentDays[] = [];
    const failures: string[] = [];
    let firstError: string | null = null;
    // Cursor 的按日模型旁路：只有 Cursor 会填充
    const cursorByModelByDay = new Map<
      string,
      Map<string, CursorModelAgg>
    >();
    for (const { id, value, error } of results) {
      if (value) {
        perAgent.push({ id, days: value.days });
        for (const [dayKey, byModel] of value.cursorModelsByDay) {
          cursorByModelByDay.set(dayKey, byModel);
        }
      } else if (!isMissingInstall(error)) {
        failures.push(agentLabel(id));
        firstError ??= error;
      }
    }
    const state: OverviewRaw = {
      usageToMs: toMs,
      dayKeys,
      windowStartMs,
      merged: mergeDayMaps(perAgent.map((entry) => entry.days)),
      perAgent,
      cursorByModelByDay,
      cursorIncomplete: results.some(row => row.value?.cursorIncomplete),
      remotePerAgent: [],
      quotas: new Map(),
      fxRate,
      pricing,
      failures,
      remoteDegraded: false,
    };
    return { state, firstError };
  }

  // 仅无快照首载合并短时间内的返回，正常快速查询不额外渲染。
  function schedulePreview() {
    if (preview !== undefined || !isCurrent()) return;
    preview = setTimeout(async () => {
      const prices = await costs;
      preview = undefined;
      if (!isCurrent() || completed.size === USAGE_AGENT_IDS.length) return;
      const rows = USAGE_AGENT_IDS.flatMap(id => completed.get(id) ?? []);
      const { state } = snapshot(rows, prices);
      if (!state.merged.size) return;
      localShown = true;
      state.pendingLocal = USAGE_AGENT_IDS.filter(id => !completed.has(id));
      publish({ data: state, fatalError: null, partial: true });
    }, localShown ? 120 : 60);
  }

  const results = await Promise.all(USAGE_AGENT_IDS.map(async id => {
    const result = await settle(async (): Promise<AgentLocalLoad> => {
      // These sources also validate the active login during their usage query.
      const cached = !["codex", "claude", "kimi", "cursor"].includes(id)
        ? reusable?.perAgent.find(row => row.id === id) : undefined;
      return cached ? { days: cached.days, cursorModelsByDay: new Map() }
        : loadAgentDays(id, now, fxPromise, !quotaSources.has(id));
    });
    const row = { id, ...result };
    if (eager) {
      completed.set(id, row);
      schedulePreview();
    }
    return row;
  }));
  clearTimeout(preview);
  if (!isCurrent()) return;

  // 额度历史及跨设备核对仍等所有本机导入完成。
  const historyPromise = quotaSources.size
    ? readHistory(quotaFromMs, Date.now() + 1).catch(() => [])
    : Promise.resolve([]);
  const orderOf = (id: UsageAgentId) => USAGE_AGENT_IDS.indexOf(id);
  const prices = await costs;
  if (!isCurrent()) return;
  const [fxRate, pricing] = prices;
  const { state, firstError } = snapshot(results, prices);
  const fatalError = !state.perAgent.length && state.failures.length
    ? firstError ?? "数据加载失败"
    : null;

  // 所有来源加载失败时直接发布错误。
  if (fatalError) {
    publish({ data: { ...state }, fatalError, partial: false });
    return;
  }

  // 初次打开时先显示本机用量。后续整体替换额度和远端字段，不改写已发布的快照。
  if (eager) {
    publish({ data: { ...state }, fatalError: null, partial: true });
  }

  let retryFailed: UsageRetry | undefined;
  let retryResults: RetryResults<UsageAgentId> | undefined;
  let remoteDone = false;
  let historyDone = false;
  let remotePreview: ReturnType<typeof setTimeout> | undefined;
  const remoteTask = (async () => {
    const config = await syncPromise;
    if (!isCurrent()) return;
    const remotePlan = compareRemotePlan(config, "all");
    if (!remotePlan.useRemote) {
      remoteDone = true;
      state.remotePerAgent = [];
      state.remoteDegraded = remotePlan.degraded;
      return;
    }
    if (!config) return;
    const deviceId = config.device_id;
    const ids = USAGE_AGENT_IDS.filter(id => remoteSourceOf(id));
    const track = trackUsageRetries(isCurrent, onRetries);
    const read = (id: UsageAgentId, manual = false) => settleUsage(() => loadRemoteAgentDays(
      id, remoteStartMs, toMs, deviceId, pricing, fxRate, usageKeySet, isCurrent, manual ? undefined : track(id),
    ), { config, device: "all", source: id, current: isCurrent });
    const apply = (results: ReadonlyMap<UsageAgentId, Awaited<ReturnType<typeof read>>>) => {
      // 远端结果：只有真正带来数据的 Agent 才登记（远端无该来源数据时不算失败，
      // Cursor 未登记远端来源直接跳过）；任一源请求失败即置 remoteDegraded
      const remotePerAgent: AgentDays[] = [];
      const failed: UsageAgentId[] = [];
      const reasons: Partial<Record<UsageAgentId, UsageFailure>> = {};
      let remoteDegraded = false;
      for (const id of ids) {
        const row = results.get(id);
        if (!row) continue;
        const { value, error } = row;
        if (error) reasons[id] = error;
        if (value == null) {
          // 请求失败（error 有值）→ 降级弱提示；未登记远端来源的 Agent（Cursor）
          // 返回 null 且无错误，不是失败
          if (error) { remoteDegraded = true; failed.push(id); }
          continue;
        }
        remoteDegraded ||= value.degraded;
        if (value.days.size > 0) remotePerAgent.push({
          id, days: value.days, pendingDays: value.pendingDays, pendingIncomplete: value.degraded,
          lastSyncAt: value.lastSyncAt,
        });
      }
      remotePerAgent.sort((a, b) => orderOf(a.id) - orderOf(b.id));
      state.failedRemoteAgents = failed;
      state.remoteFailureReasons = reasons;
      state.remotePerAgent = remotePerAgent;
      state.remoteDegraded = remoteDegraded;
    };
    const results = await collectRemoteSources(ids, read, isCurrent, eager ? (rows, pending) => {
      apply(rows);
      state.pendingRemote = pending;
      publish({ data: { ...state }, fatalError: null, partial: true });
    } : undefined);
    remoteDone = true;
    if (!isCurrent()) return;
    state.pendingRemote = undefined;
    apply(results);
    // 额度历史落后时，先显示已经核对完的全部来源。快速返回时合并到最终帧。
    if (eager && !historyDone && (state.remotePerAgent.length || state.remoteDegraded)) {
      remotePreview = setTimeout(() => {
        if (isCurrent() && !historyDone) {
          publish({ data: { ...state }, fatalError: null, partial: true });
        }
      }, 80);
    }
    retryResults = track.results(results);
    if (state.remoteDegraded) {
      retryFailed = retryUsageSources(results, id => read(id, true), isCurrent,
        pending => {
          track.manual(pending);
          onManualBusy(pending);
        }, rows => {
          apply(rows);
          publish({ data: { ...state }, fatalError: null, partial: false, manualRetry: true,
            retryResults: track.results(rows),
            retryFailed: state.remoteDegraded ? retryFailed : undefined });
        });
    }
  })();

  const remoteComplete = remoteTask.catch(() => { state.remoteDegraded = true; });
  const history = await historyPromise;
  historyDone = true;
  clearTimeout(remotePreview);
  if (!isCurrent()) return;
  const quotas = agentQuotasFrom(history.filter(row => quotaSources.has(row.source)));

  // An old historical row cannot stand in for the current login's live response.
  quotas.delete("codex");
  const codex = results.find(row => row.id === "codex")?.value?.codexRate;
  if (quotaSources.has("codex") && (codex?.origin === "rollout" ||
    (codex?.origin === "live" && codex.login_period &&
      history.some(row => row.source === "codex" && row.login_period === codex.login_period)))) {
    const info = codexQuotaFromRate(codex);
    if (info) quotas.set("codex", info);
  }

  state.quotas = quotas;
  // Slow sync must not delay available account readings on a cold start.
  if (eager && !remoteDone && quotas.size > 0) {
    publish({ data: { ...state }, fatalError: null, partial: true });
  }
  await remoteComplete;
  if (!isCurrent()) return;
  publish({ data: { ...state }, fatalError: null, partial: false, retryFailed, retryResults });
}

const CLI_QUOTA_SOURCES: readonly AgentQuotaSource[] = ["codex", "claude", "kimi", "cursor", "gemini"];

export function overviewQuotaSources(visibility: AgentVisibility, showQuota: boolean) {
  return new Set<UsageAgentId>(showQuota ? CLI_QUOTA_SOURCES.filter(id => visibility[id]) : []);
}

export function useOverviewData(
  visibility: AgentVisibility,
  showQuota: boolean,
  customFromMs?: number,
): OverviewDataState {
  const cliSources = useMemo(() => overviewQuotaSources(visibility, showQuota), [visibility, showQuota]);
  const requested = useRef(cliSources);
  const subscriptions = useLocalQuotaHistory(
    { kimi: cliSources.has("kimi"), gemini: cliSources.has("gemini") }, quotaStart, "latestPerSource",
  );
  const zai = useAccountQuota("zai", showQuota && visibility.zai);
  const go = useAccountQuota("opencodego", showQuota && visibility.opencodego);
  const mini = useAccountQuota("minimax", showQuota && visibility.minimax);
  // 首帧仅恢复按来源汇总的用量。账号相关字段须等本次查询完成。
  // 模块缓存还在时直接复用、不重复解析 localStorage；跨天 / 结构不符时
  // loadPersistedOverview 返回 null，退回正常首载流程
  const initial = useRef<ReturnType<typeof loadPersistedOverview> | undefined>(undefined);
  if (initial.current === undefined) {
    const expected = startOfLocalDay(addLocalDays(Date.now(), -(WINDOW_DAYS - 1)));
    if (overviewCache?.data.windowStartMs !== expected) overviewCache = null;
    initial.current = overviewCache ?? loadPersistedOverview();
  }
  const persisted = initial.current;
  const [data, setData] = useState<OverviewRaw | null>(
    persisted?.data ?? null
  );
  const [loading, setLoading] = useState(persisted == null);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(
    persisted?.at ?? null
  );
  const [remotePending, setRemotePending] = useState(false);
  const [retryingRemote, setRetryingRemote] = useState<UsageAgentId[]>([]);
  const [retryFailed, setRetryFailed] = useState<UsageRetry>();
  const [retryResults, setRetryResults] = useState<RetryResults<UsageAgentId>>();
  // data 的 ref 镜像：取数 effect 只依赖 nonce，判断「当前是否已有内容可显示」
  // 必须读最新值（手动刷新时 data 仍在，不能误判为首载而切回骨架）
  const dataRef = useRef(data);
  dataRef.current = data;
  // 同步配置初值取共享模块级记忆（本次会话上次读到的有效配置，两页共用）：
  // 重进页面时不闪「未启用同步」、范围控件不短暂禁用；随后仍会重读刷新
  const [syncConfig, setSyncConfig] = useState<SyncConfig | null>(
    () => peekSyncConfigCached()
  );
  const [syncReady, setSyncReady] = useState(
    () => peekSyncConfigCached() != null
  );
  const [nonce, setNonce] = useState(0);
  const [scope, setScopeState] = useState<OverviewScope>(() => loadOverviewScope());
  const remoteFromMs = scope === "all" ? customFromMs : undefined;
  // 请求序号：并发触发时只应用最新一次请求的结果
  const reqIdRef = useRef(0);
  // 手动刷新标记：手动刷新永远强制重取（跳过缓存），并让刷新按钮转圈
  const manualRef = useRef(false);

  const syncEnabled = isRemoteSyncUsable(syncConfig);

  // 其他桌面端更新价格表后，后端会写回本地并广播；这里递增 nonce 触发
  // 重新取数（概览的花费/趋势依赖 pricing/fxRate 快照）。
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    listen("zbar://pricing-updated", () => setNonce((n) => n + 1))
      .then((unlisten) => {
        if (cancelled) unlisten();
        else dispose = unlisten;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  // 同步配置保存/注册/断开/设备管理写入后：立即去掉旧身份的远端合并
  // （保留本机聚合），作废在途请求并重读一次共享配置；只响应显式失效事件。
  useEffect(() => subscribeSyncConfigInvalidated(() => {
    reqIdRef.current++;
    setSyncConfig(null);
    setRetryResults(undefined);
    setRetryFailed(undefined);
    setSyncReady(false);
    setData((previous) => (previous ? overviewLedger(previous) : previous));
    setRemotePending(false);
    setError(null);
    setNonce((n) => n + 1);
  }), []);

  // 每次挂载和手动刷新重新核对登录。范围切换只做视图切片。
  useEffect(() => {
    const reqId = ++reqIdRef.current;
    let cancelled = false;
    const isCurrent = () => !cancelled && reqId === reqIdRef.current;
    const manual = manualRef.current;
    manualRef.current = false;

    // 缓存命中：立即用旧数据渲染（无加载态）。模块缓存优先，其次持久化快照
    const cached = manual ? null : (overviewCache ?? initial.current);
    if (cached) {
      setData(cached.data);
      setLastUpdatedAt(cached.at);
      setError(null);
    }
    // 已有内容（缓存或当前 state）时刷新只静默替换，绝不退回骨架
    const hasVisible = dataRef.current != null || cached != null;

    // 同步配置与本地取数并行发起：仅远端合并等待它（读取失败 / 超时在共享
    // 读取内部按「未启用同步」处理，本地文件读通常毫秒级，超时兜底不卡首屏）。
    // 命中缓存也强制重读（refresh）：面板里刚改过同步开关的话，范围控件
    // 不该停在旧状态。同一份 promise 复用给远端合并，保证状态更新与远端
    // 等待看到同一次读取结果（不重复发 IPC）
    const syncRead = readSyncConfigCached({ refresh: true });
    syncRead.then((config) => {
      if (!isCurrent()) return;
      setSyncConfig(config);
      setSyncReady(true);
    });

    if (!cached && dataRef.current) setData(overviewLedger(dataRef.current));
    const reusable = cached && Date.now() >= cached.at && Date.now() - cached.at < CACHE_FRESH_MS &&
      cached.data.windowStartMs === startOfLocalDay(addLocalDays(Date.now(), -(WINDOW_DAYS - 1)))
      ? cached : null;

    // 无任何可显示数据时才有骨架；手动刷新要转圈，但已有内容不遮挡
    if (!hasVisible || manual) setLoading(true);
    setRetryingRemote([]);
    setRetryResults(undefined);
    setRetryFailed(undefined);
    setRemotePending(true);

    (async () => {
      try {
        // StrictMode 首挂载会马上清理并重跑 effect，避免为已作废的首轮再查一年数据。
        await Promise.resolve();
        if (!isCurrent()) return;
        await loadOverview(syncRead, (payload) => {
          // 序号守卫：旧请求的结果一律丢弃
          if (!isCurrent()) return;
          setError(payload.fatalError);
          setRetryFailed(() => payload.retryFailed);
          setRetryResults(payload.retryResults);
          if (payload.manualRetry) {
            // Keep the original local snapshot and its timestamp.
            setData(payload.data);
            return;
          }
          // 全失败时不要用空壳覆盖已有缓存（保留上次完整数据，只挂错误提示）
          if (payload.fatalError) {
            if (dataRef.current == null) setData(payload.data);
          } else if (payload.partial) {
            // 分阶段首屏预览只上屏，不写模块缓存 /
            // 持久化快照、不记 lastUpdatedAt（三者只属于完整结果），
            // remotePending 保持 true——页头「远端合并中…」一直亮到完整发布
            setData(payload.data);
            setLoading(!!payload.data.pendingLocal?.length);
            return;
          } else {
            setData(payload.data);
            const at = Date.now();
            setLastUpdatedAt(at);
            const ledger = overviewLedger(payload.data);
            // Do not extend the lifetime of the cached totals on each page visit.
            overviewCache = { data: ledger, at: reusable?.at ?? at };
            // 完整结果替换旧快照后，不再保留首屏那份全年数据。
            initial.current = null;
            savePersistedOverview(ledger, overviewCache.at);
          }
          setRemotePending(false);
          setLoading(false);
        }, !hasVisible, requested.current, reusable?.data, subscriptions.readHistory, remoteFromMs, isCurrent,
        setRetryingRemote, ids => {
          setRemotePending(ids.length > 0);
          setRetryingRemote(ids);
        });
      } catch (e) {
        if (isCurrent()) {
          setError(shortError(e));
          setRemotePending(false);
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [nonce, subscriptions.readHistory, remoteFromMs]);

  const reloadUsage = useCallback(() => {
    reqIdRef.current++;
    manualRef.current = true;
    setNonce(n => n + 1);
  }, []);

  // Closing a card never starts a new request. Reopening it must verify the login
  // before any previously hidden reading can be shown again.
  useLayoutEffect(() => {
    const added = [...cliSources].filter(id => !requested.current.has(id));
    requested.current = cliSources;
    if (added.some(id => id !== "gemini")) {
      setData(previous => previous && { ...previous, quotas: new Map() });
      reloadUsage();
    } else if (added.includes("gemini")) {
      subscriptions.refresh("gemini");
    }
  }, [cliSources, reloadUsage, subscriptions.refresh]);

  const reload = useCallback(() => {
    reloadUsage();
    zai.refresh();
    go.refresh();
    mini.refresh();
  }, [reloadUsage, zai.refresh, go.refresh, mini.refresh]);

  useLoginChange(changed => {
    // Cursor totals are tied to the signed-in account even when its quota is hidden.
    const full = !changed || changed.has("cursor_usage") ||
      [...cliSources].some(id => !hasIndependentHistory(id) && changed.has(id));
    subscriptions.recheck(changed, full);
    if (!changed) return reload();
    if (changed.has("opencodego")) go.refresh();
    if (changed.has("minimax")) mini.refresh();
    if (full) reloadUsage();
  }, true, "overview", subscriptions.displayed);

  // Overlay only for rendering. Neither the module cache nor localStorage receives these values.
  const display = useMemo(() => {
    if (!data) return null;
    const quotas = new Map<UsageAgentId, QuotaInfo>();
    if (showQuota) {
      for (const [source, reading] of data.quotas) {
        if (visibility[source]) quotas.set(source, reading);
      }
      for (const [source, reading] of agentQuotasFrom(subscriptions.rows)) {
        quotas.set(source, reading);
      }
      if (zai.quota) quotas.set("zai", zai.quota);
      if (go.quota) quotas.set("opencodego", go.quota);
      if (mini.quota) quotas.set("minimax", mini.quota);
    }
    return { ...data, quotas };
  }, [data, showQuota, visibility, zai.quota, go.quota, mini.quota, subscriptions.rows]);

  // 数据范围切换是纯视图选择（远端数据随加载一并取回），只持久化偏好
  const setScope = useCallback((next: OverviewScope) => {
    setScopeState(next);
    saveOverviewScope(next);
  }, []);

  return {
    data: display,
    loading: loading || zai.pending || go.pending || mini.pending,
    error,
    lastUpdatedAt,
    reload,
    scope,
    setScope,
    syncEnabled,
    syncIdentity: remoteDeviceListIdentity(syncConfig),
    lastSyncAt: syncConfig?.last_sync_at,
    syncReady,
    remotePending,
    retryingRemote,
    retryResults,
    retryFailed,
  };
}
