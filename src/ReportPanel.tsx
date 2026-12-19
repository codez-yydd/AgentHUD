import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import type {
  CacheHitComparison,
  ClaudeSnapshot,
  CodexSnapshot,
  Currency,
  CursorEventUsage,
  DeviceInfo,
  DshSnapshot,
  KimiSnapshot,
  MinimaxcodeSnapshot,
  OpencodeSnapshot,
  PricingConfig,
  RemoteUsage,
  Stats,
  SyncConfig,
  TrendBucket,
  TrendPoint,
} from "./types";
import {
  fetchClaudeUsage,
  fetchCodexUsage,
  fetchCopilotUsage,
  fetchCursorUsageEvents,
  fetchDshUsage,
  fetchGeminiUsage,
  fetchKimiUsage,
  fetchMinimaxcodeUsage,
  fetchOpencodeUsage,
  fetchStats,
  fetchReportCacheComparison,
  fetchTrend,
  loadFxRate,
  listRemoteDevices,
  saveReport,
  selectableRemoteDevices,
} from "./api";
import {
  formatCountLocale,
  formatCost,
  formatTokens,
  formatTokensLocale,
  formatTokensParts,
} from "./format";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  mergeByModel,
  mergeStats,
  mergeTrend,
  modelCost,
  remoteToStats,
} from "./merge";
import {
  collectRemoteSources, retryUsageSources, needsUsageRetry, loadSynchronizedUsageBuckets,
  settleUsage, trackUsageRetries, usageFailureText, usageIssueText, usageExportWarning,
  type RetryResults, type UsageFailure, type UsageIssue, type UsageRetry,
} from "./remoteUsageRange";
import { overviewRemoteStart } from "./dashboard/overview/model";
import { BrandIcon, type BrandIconName } from "./BrandIcon";
import {
  displayModelName,
  foldCursorModelRows,
  foldModelStatRows,
  hasPositivePrice,
} from "./modelName";
import {
  AGENT_COLOR,
  sourceMeta,
  type AgentVisibility,
} from "./agentVisibility";
import {
  PageBody,
  SectionCard,
  BtnPrimary,
  BtnSecondary,
  AlertBanner,
  LoadingState,
} from "./layout";
import { ShareCardModal } from "./ShareCard";
import { useI18n, type TFn } from "./i18n";
import { UsageRetryButton, UsageRetryFeedback } from "./UsageRetryButton";
import { dateLocale, type Locale } from "./i18n/locale";
import { loadCache, saveCache, removeCache } from "./cache";
import { DropdownMenu } from "./DropdownMenu";
import { useLoginChange } from "./dashboard/useLoginChange";
import {
  readSyncConfigCached,
  subscribeSyncConfigInvalidated,
} from "./dashboard/syncConfig";
import {
  CustomRangeMenu,
  formatRangeSummary,
  type CustomRangeValue,
} from "./dashboard/CustomRangeMenu";
import {
  RANGE_DAYS,
  WINDOW_DAYS,
  addLocalDays as addLocalCalendarDays,
  emptyDay,
  emptyModelAgg,
  localDaysBetween,
  type DayAgg,
  type UsageAgentId,
} from "./dashboard/overview/model";
import { buildModelRowsFromKeys, type ModelRow } from "./dashboard/overview/derive";
import { ModelTable } from "./dashboard/overview/ModelTable";
import type { CardFrameRef } from "./cardFrame";
import {
  compareRemotePlan,
  isRemoteSyncUsable,
  remoteDeviceListIdentity,
} from "./dashboard/remoteScope";
import {
  ReportCacheComparison,
  type CacheComparisonAgentMeta,
} from "./dashboard/ReportCacheComparisonCard";
import { ReportRequestOutcomes } from "./dashboard/ReportRequestOutcomesCard";
import { UsageSources } from "./dashboard/UsageSources";
import type { EvidenceRow } from "./usageEvidence";
import { ReportWeeklyReport } from "./dashboard/ReportWeeklyReport";
import {
  allowedCacheComparisonSources,
  reportComparisonPeriod,
} from "./dashboard/reportCacheComparison";

const EMPTY_PRICING: PricingConfig = { usd: {} };
const DEVICE_LIST_TIMEOUT_MS = 5_000;

interface Props {
  pricing: PricingConfig | null;
  currency: Currency;
  agentVisibility: AgentVisibility;
  /** 主窗口报告页启用时间范围菜单；其他宿主保持默认 90 天固定口径。 */
  showRangePicker?: boolean;
  /** 主窗口报告页才展示总览同款模型用量表，避免窄窗宿主多出卡片。 */
  showModelTable?: boolean;
}

interface CacheComparisonState {
  key: string;
  data: CacheHitComparison | null;
  loading: boolean;
  error: boolean;
}

/** 报告时间范围预设（与用量总览同一组档位；自定义区间另由 CustomRangeValue 承载）。 */
export type ReportRange = "today" | "7d" | "30d" | "90d";
const DEFAULT_REPORT_RANGE: ReportRange = "90d";
const REPORT_RANGE_LABEL_KEYS = {
  today: "dashboard.overview.range.today",
  "7d": "dashboard.overview.range.7d",
  "30d": "dashboard.overview.range.30d",
  "90d": "dashboard.overview.range.90d",
} as const;
const REPORT_RANGES: ReportRange[] = ["today", "7d", "30d", "90d"];
const REPORT_MODEL_FRAME: CardFrameRef = {
  window: "dashboard",
  page: "report",
  id: "report.models",
};

/** 分享卡片所需的报告页已聚合数据：分享卡不再自行拉取数据源
 *  （修复打开分享慢的问题），热力图/模型/Agent 区块直接复用本结构。
 *  bucket/fxRate 供模型切片聚合与花费折算（与页面同口径）。 */
export interface ShareReportData {
  warnings?: string[];
  fromMs: number;
  toMs: number;
  bucket: TrendBucket;
  fxRate: number;
  currency: Currency;
  agents: ReportAgent[];
  /** 范围内按本地日聚合的序列（dayMs 升序），热力图与活跃天数共用；
   *  成本随日携带（分享卡按币种切片汇总） */
  daily: {
    dayMs: number;
    tokens: number;
    requests: number;
    costCny: number;
    costUsd: number;
  }[];
}

interface ReportSource {
  stats: Stats;
  trend: TrendPoint[];
}

interface ReportModel {
  key: string;
  agentId: ReportAgentSourceId;
  model_id: string;
  provider_id: string;
  requests: number;
  total_tokens: number;
  cost_cny: number;
  cost_usd: number;
  priced: boolean;
}

export interface ReportAgent {
  id: ReportAgentSourceId;
  label: string;
  brand: BrandIconName;
  color: string;
  requests: number;
  total_tokens: number;
  cost_cny: number;
  cost_usd: number;
  trend: TrendPoint[];
  models: ReportModel[];
}

interface LoadedSource {
  source: ReportSource;
}

interface ReportData {
  // Only attached to the live result, never to the local cache or report export.
  evidence?: {
    rows: Partial<Record<ReportAgentSourceId, EvidenceRow | null>>;
    failures: Partial<Record<ReportAgentSourceId, UsageFailure>>;
    toMs: number;
  };
  from_ms: number;
  to_ms: number;
  bucket: TrendBucket;
  /** 装配时汇率（导出 Markdown / 分享卡切片成本折算用） */
  fxRate: number;
  agents: ReportAgent[];
  trend: TrendPoint[];
  warnings: string[];
  notes: string[];
}

/**
 * 报告页数据源注册表：id → 展示元数据 + 远端同步来源。新增 agent 数据源时
 * 在此登记（并在 load() 补对应本地加载分支），REPORT_AGENT_IDS 与 agent
 * 筛选行即自动扩展，无需再改筛选渲染。remoteSource 为远端同步协议里的
 * source 字符串（无远端支持的 agent 省略，如 Cursor 明细仅本机）。
 * 品牌色不在此登记：由 AGENT_COLOR[id] 统一取（dsh / opencodego / minimax
 * 已注册）。
 *
 * 键是 **UI 侧 AgentId**（agentVisibility / AGENT_COLOR / 筛选胶囊都用它），
 * 故 OpenCode 这里是 `opencodego`、MiniMax Code 是 `minimax`；而它们与后端
 * 交互的来源名分别是 "opencode" 与 "minimaxcode"
 * （见各条目的 remoteSource 与 load() 里的本地取数分支）。
 */
const REPORT_SOURCE_REGISTRY = {
  zai: { label: "Z.ai", brand: "zai", remoteSource: "zcode" },
  codex: { label: "Codex", brand: "codex", remoteSource: "codex" },
  claude: { label: "Claude", brand: "claude", remoteSource: "claude" },
  cursor: { label: "Cursor", brand: "cursor" },
  copilot: { label: "Copilot", brand: "copilot" },
  gemini: { label: "Gemini", brand: "gemini" },
  // Kimi Code（本地 ~/.kimi-code 会话采集型）：本地取数走 fetchKimiUsage，
  // remoteSource 是**后端来源名 "kimi"**（sync.rs 增量上传与 server 白名单
  // 同值）。订阅额度（rate_limits）只来自本机 OAuth 查询，报告页额度区块
  // 本就不含该源，合并的只有 stats/trend。
  kimi: { label: "Kimi Code", brand: "kimi", remoteSource: "kimi" },
  // 纯本地采集型（本地 ~/.dsh 会话数据）：取数走 fetchDshUsage（stats +
  // trend，无 rate_limits → 报告页额度区块本就不含该源）；remoteSource 是
  // **后端来源名 "dsh"**（sync.rs 增量上传与 server 白名单同值）。
  dsh: { label: "DeepSeek Harness", brand: "dsh", remoteSource: "dsh" },
  // OpenCode（本地 opencode.db 采集型，Go 套餐额度是并列的另一条链路）：
  // 本地取数走 fetchOpencodeUsage（get_opencode_usage）；remoteSource 是
  // **后端来源名 "opencode"**（sync.rs 增量上传与 server 白名单都用它），
  // 与 UI id `opencodego` 不同字面——写成 opencodego 会拉不到远端数据。
  opencodego: {
    label: "OpenCode",
    brand: "opencodego",
    remoteSource: "opencode",
  },
  // MiniMax Code（本地 ~/.minimax 采集型，套餐额度是并列的另一条链路）：
  // 本地取数走 fetchMinimaxcodeUsage（get_minimaxcode_usage）；remoteSource 是
  // **后端来源名 "minimaxcode"**（sync.rs 增量上传与 server 白名单都用它），
  // 与 UI id `minimax` 不同字面——写成 minimax 会拉不到远端数据。
  // 键是 UI 侧 agent id `minimax`，与 OpenCode 同款的两个域异名。
  minimax: {
    label: "MiniMax Code",
    brand: "minimax",
    remoteSource: "minimaxcode",
  },
} as const satisfies Record<
  string,
  { label: string; brand: BrandIconName; remoteSource?: string }
>;

/** 有本地数据源的报告 agent id。 */
type ReportAgentSourceId = keyof typeof REPORT_SOURCE_REGISTRY;

/** 报告统计的 agent 集合：由数据源注册表派生（不硬编码列表）。 */
const REPORT_AGENT_IDS = Object.keys(
  REPORT_SOURCE_REGISTRY
) as ReportAgentSourceId[];

const reportAgentLabel = (id: ReportAgentSourceId) => REPORT_SOURCE_REGISTRY[id].label;

/** 缓存命中率对比复用报告来源标签、品牌图标与品牌色，避免另维护一套。 */
const REPORT_CACHE_COMPARISON_META = Object.fromEntries(
  REPORT_AGENT_IDS.map((id) => [
    id,
    {
      label: REPORT_SOURCE_REGISTRY[id].label,
      brand: REPORT_SOURCE_REGISTRY[id].brand,
      color: AGENT_COLOR[id],
    },
  ])
) as Record<ReportAgentSourceId, CacheComparisonAgentMeta>;

/** 图例前缀用的来源名：优先取同步协议 provider 的注册名，未登记的 provider
 *  （dsh 的 provider_id 是自由字符串，如 "deepseek-account" / 第三方）回退到
 *  该模型所属报告 agent 的注册名，避免图例出现 "Unknown xxx"。
 *  OpenCode 的 provider_id 通常就是 "opencode"（sourceMeta 已登记 → 显示
 *  "OpenCode"），第三方路由才回退到注册表标签，两条路径都不会出 Unknown。
 *  MiniMax Code 同理（provider_id 通常是 "minimaxcode"，sourceMeta 已登记）。 */
function sourcePrefixOf(
  agentId: ReportAgentSourceId,
  providerId: string
): string {
  const label = sourceMeta(providerId).label;
  return label === "Unknown" ? REPORT_SOURCE_REGISTRY[agentId].label : label;
}

/** 本地日期 YYYY-MM-DD，避免 UTC 偏移。 */
function localDateStr(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + day;
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 日均请求的展示：四舍五入到一位小数以内（本身是整数不带小数位），
 *  千分位 / 数量级跟随语言，与 KPI 的请求数同口径。 */
function formatDailyRequests(value: number, locale: "zh" | "en"): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded)
    ? formatCountLocale(rounded, locale)
    : rounded.toFixed(1);
}

/** 解析 YYYY-MM-DD 为本地当天 0 点，格式非法时返回 NaN。 */
function parseLocalDate(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1).getTime();
}

/** 报告内部统一采用本地自然日半开区间 [fromMs, toMs)：
 *  fromMs = 首日 0 点，toMs = 结束日次日 0 点（结束日整天都包含）。
 *  展示结束日期时统一倒退 1ms 取自然日，不能直接把 toMs 当结束日。 */
function reportEndDayStart(toMs: number): number {
  return startOfLocalDay(toMs - 1);
}

/** 自定义日历可选范围：最近 365 个本地自然日（含今天）。 */
export function reportRangeBounds(nowMs = Date.now()): {
  minMs: number;
  maxMs: number;
} {
  const today = startOfLocalDay(nowMs);
  return {
    minMs: startOfLocalDay(addLocalCalendarDays(today, -(WINDOW_DAYS - 1))),
    maxMs: today,
  };
}

/** 预设档对应的本地自然日区间：含今天在内的 N 天，转换为 [from, to)。 */
export function reportRangeForPreset(
  range: ReportRange,
  nowMs = Date.now()
): { fromMs: number; toMs: number; bucket: TrendBucket } {
  const today = startOfLocalDay(nowMs);
  return {
    fromMs: addLocalCalendarDays(today, -(RANGE_DAYS[range] - 1)),
    toMs: addLocalCalendarDays(today, 1),
    bucket: "day",
  };
}

/** 解析当前报告范围并夹取到最近 365 天内；自定义起止无效时回退预设档。
 *  用 Date 的日历运算加减天数，跨年/闰日/夏令时均按本地自然日。 */
export function resolveReportRange(
  range: ReportRange,
  custom: CustomRangeValue | null,
  nowMs = Date.now()
): { fromMs: number; toMs: number; bucket: TrendBucket } {
  if (custom) {
    const bounds = reportRangeBounds(nowMs);
    const fromMs = Math.max(startOfLocalDay(custom.fromMs), bounds.minMs);
    const toMs = Math.min(
      startOfLocalDay(custom.toMs),
      addLocalCalendarDays(bounds.maxMs, 1)
    );
    if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs) {
      return { fromMs, toMs, bucket: "day" };
    }
  }
  return reportRangeForPreset(range, nowMs);
}

/** 报告范围内本地自然日键（"MM-DD"，与后端日桶标签一致）。 */
function reportDayKeys(fromMs: number, toMs: number): string[] {
  const keys: string[] = [];
  const cursor = new Date(startOfLocalDay(fromMs));
  const end = reportEndDayStart(toMs);
  while (cursor.getTime() <= end && keys.length < 400) {
    keys.push(localDateStr(cursor.getTime()).slice(5));
    cursor.setDate(cursor.getDate() + 1);
  }
  return keys;
}

/** 报告范围展示用的结束日（含首尾，toMs 为半开端点）。 */
export function reportRangeText(fromMs: number, toMs: number): string {
  return localDateStr(fromMs) + "~" + localDateStr(reportEndDayStart(toMs));
}

function shortError(error: unknown): string {
  const text = String(error).replace(/^Error:\s*/, "");
  return text.length > 90 ? text.slice(0, 87) + "…" : text;
}

function makeAgent(
  id: ReportAgentSourceId,
  source: ReportSource,
  pricing: PricingConfig,
  fxRate: number
): ReportAgent {
  const meta = REPORT_SOURCE_REGISTRY[id];
  // 报告数据由本组件自拉自合（不经 DataCache），折叠在此处收口
  const models = foldModelStatRows(source.stats.by_model).map((model) => ({
    key: id + "|" + model.provider_id + "|" + model.model_id,
    agentId: id,
    model_id: model.model_id,
    provider_id: model.provider_id,
    requests: model.requests,
    total_tokens: model.total_tokens,
    cost_cny: modelCost(
      model.model_id,
      model.input_tokens,
      model.output_tokens,
      model.cache_read_tokens,
      pricing,
      "cny",
      fxRate, id, model.cache_write_tokens
    ),
    cost_usd: modelCost(
      model.model_id,
      model.input_tokens,
      model.output_tokens,
      model.cache_read_tokens,
      pricing,
      "usd",
      fxRate, id, model.cache_write_tokens
    ),
    priced: hasPositivePrice(model.model_id, pricing),
  }));

  return {
    id,
    label: meta.label,
    brand: meta.brand,
    color: AGENT_COLOR[id],
    requests: source.stats.overall.requests,
    total_tokens: source.stats.overall.total_tokens,
    cost_cny: models.reduce((sum, model) => sum + model.cost_cny, 0),
    cost_usd: models.reduce((sum, model) => sum + model.cost_usd, 0),
    trend: source.trend,
    models,
  };
}

/** Cursor 返回的是按日明细，转换成报告统一的 Agent 结构。 */
function makeCursorAgent(snapshot: CursorEventUsage, fxRate: number): ReportAgent {
  // The report covers at most 90 days, so MM-DD is unique even across New Year.
  const byDay = new Map<string, CursorEventUsage["by_model_daily"]>();
  for (const row of snapshot.by_model_daily) {
    const label = row.date.slice(-5);
    const rows = byDay.get(label) ?? [];
    rows.push(row);
    byDay.set(label, rows);
  }
  // Cursor 数据同理由本组件自拉，折叠在此处收口
  const models: ReportModel[] = foldCursorModelRows(snapshot.by_model).map((model) => ({
    key: "cursor|cursor|" + model.model,
    agentId: "cursor",
    model_id: model.model,
    provider_id: "cursor",
    requests: model.requests,
    total_tokens: model.total_tokens,
    cost_usd: model.cost_usd,
    cost_cny: model.cost_usd * fxRate,
    priced: true,
  }));
  const events = snapshot.events;
  return {
    id: "cursor",
    label: REPORT_SOURCE_REGISTRY.cursor.label,
    brand: REPORT_SOURCE_REGISTRY.cursor.brand,
    color: AGENT_COLOR.cursor,
    requests: events.requests,
    total_tokens: events.total_tokens,
    cost_cny: events.total_cost_usd * fxRate,
    cost_usd: events.total_cost_usd,
    trend: snapshot.daily.map((point) => ({
      label: point.date,
      total_tokens: point.total_tokens,
      requests: point.requests,
      cost_usd: point.cost_usd,
      cost_cny: point.cost_usd * fxRate,
      by_model: foldCursorModelRows(byDay.get(point.date.slice(-5)) ?? []).map(row => ({
        model_id: row.model,
        provider_id: "cursor",
        requests: row.requests,
        total_tokens: row.total_tokens,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        cache_read_tokens: row.cache_read_tokens,
        cost_usd: row.cost_usd,
      })),
    })),
    models,
  };
}

/** 来源在报告范围内是否有用量：stats 为查询口径，仍必须对 trend 逐点
 *  做范围切片后判断。 */
function hasUsageInRange(
  trend: TrendPoint[],
  fromMs: number,
  toMs: number,
  bucket: TrendBucket
): boolean {
  for (const point of trend) {
    const day = labelToDayStart(point.label, fromMs, toMs, bucket);
    if (
      day == null ||
      !Number.isFinite(day) ||
      day < startOfLocalDay(fromMs) ||
      day > reportEndDayStart(toMs)
    ) continue;
    if (point.total_tokens > 0 || point.requests > 0 || point.cost_cny > 0 || point.cost_usd > 0) return true;
  }
  return false;
}

/** 把本地来源和远端同来源数据合成一份，避免报告重复计算。 */
function combineSource(
  local: ReportSource | null,
  remote: RemoteUsage | null,
  pricing: PricingConfig,
  fxRate: number,
  bucket: TrendBucket
): ReportSource | null {
  if (local && remote) {
    return {
      stats: mergeStats(local.stats, remote),
      trend: mergeTrend(local.trend, remote, pricing, fxRate, bucket),
    };
  }
  if (local) return local;
  if (remote) {
    return {
      stats: remoteToStats(remote),
      trend: mergeTrend([], remote, pricing, fxRate, bucket),
    };
  }
  return null;
}

/** 生成排序基准的期望标签序列：day 桶逐日 "MM-DD"（跨年也按时间顺序），
 *  hour 桶仅单日、逐小时 "HH:00"，均与后端 db.rs 的标签格式一致。 */
function expectedTrendLabels(
  bucket: TrendBucket,
  fromMs: number,
  toMs: number
): Map<string, number> {
  const order = new Map<string, number>();
  if (bucket === "hour") {
    for (let h = 0; h < 24; h++) {
      order.set(String(h).padStart(2, "0") + ":00", h);
    }
    return order;
  }
  const cursor = new Date(startOfLocalDay(fromMs));
  const end = reportEndDayStart(toMs);
  while (cursor.getTime() <= end && order.size < 400) {
    const label =
      String(cursor.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(cursor.getDate()).padStart(2, "0");
    if (!order.has(label)) order.set(label, order.size);
    cursor.setDate(cursor.getDate() + 1);
  }
  return order;
}

function mergeReportTrends(
  agents: ReportAgent[],
  bucket: TrendBucket,
  fromMs: number,
  toMs: number
): TrendPoint[] {
  const byLabel = new Map<string, TrendPoint>();
  for (const agent of agents) {
    for (const point of agent.trend) {
      const previous = byLabel.get(point.label);
      if (!previous) {
        byLabel.set(point.label, { ...point });
      } else {
        previous.total_tokens += point.total_tokens;
        previous.requests += point.requests;
        previous.cost_cny += point.cost_cny;
        previous.cost_usd += point.cost_usd;
        previous.by_model = mergeByModel(previous.by_model, point.by_model);
      }
    }
  }
  // 按时间范围生成的期望序列排序，避免 "MM-DD" 标签跨年时按字典序错乱；
  // 序列外的标签（如 Cursor 的 "YYYY-MM-DD"）排在最后。
  const order = expectedTrendLabels(bucket, fromMs, toMs);
  const rank = (label: string) => order.get(label) ?? Number.MAX_SAFE_INTEGER;
  return [...byLabel.values()].sort((a, b) => rank(a.label) - rank(b.label));
}

function selectedCost(
  item: { cost_cny: number; cost_usd: number },
  currency: Currency
): number {
  return currency === "cny" ? item.cost_cny : item.cost_usd;
}

// ============================================================
// 本地秒显缓存（对齐 ComparePanel 的 zbar-compare-cache 模式）：
// 挂载时先渲染上次本机阶段快照（标注后台刷新中），load 完成后替换。
// 只存本机阶段原始数据（不存远端合并/手选设备结果），
// 重建时按当前 pricing 与缓存时汇率重算花费与派生结构。
// ============================================================

// Cursor is always reloaded from the current session, never persisted with the report.
export const REPORT_CACHE_KEY = "zbar-report-cache-v8";
/** 最多保留的范围口径数（超出滚动淘汰最旧）。 */
const REPORT_CACHE_LIMIT = 4;
/** 单条缓存序列化体积上限：超出先裁剪趋势点的按模型明细（体积大头），
 *  仍超限则放弃本条写入——避免大范围数据反复触发 QuotaExceededError
 *  被 saveCache 静默吞掉、缓存整体失效且每轮重复序列化拖慢加载。 */
const REPORT_CACHE_ENTRY_LIMIT = 500_000;

/** 报告页缓存条目。 */
interface ReportCacheEntry {
  from_ms: number;
  to_ms: number;
  bucket: TrendBucket;
  /** zai/codex/claude/kimi/dsh/opencodego/minimax 本机阶段来源（stats + trend） */
  sources: Partial<Record<Exclude<ReportAgentSourceId, "cursor">, ReportSource>>;
  /** 生成时的汇率（重建 cost_cny 用，刷新完成后自动纠正） */
  fxRate: number;
  ts: number;
}

type ReportCacheStore = Record<string, ReportCacheEntry>;

/** 每个自然日范围各自一条本机阶段缓存；范围切换时绝不读取其他范围快照。 */
export function reportCacheScope(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket
): string {
  return `${bucket}:${fromMs}:${toMs}`;
}

function readReportCache(scope: string): ReportCacheEntry | null {
  removeCache("zbar-report-cache-v4");
  removeCache("zbar-report-cache-v5");
  removeCache("zbar-report-cache-v6");
  const store = loadCache<ReportCacheStore>(REPORT_CACHE_KEY);
  const entry = store?.[scope];
  if (
    !entry ||
    !Number.isFinite(entry.ts) ||
    !Number.isFinite(entry.fxRate) ||
    !Number.isFinite(entry.from_ms) ||
    !Number.isFinite(entry.to_ms) ||
    entry.to_ms <= entry.from_ms
  ) {
    return null;
  }
  if (!entry.sources || typeof entry.sources !== "object") {
    return null;
  }
  // 半截/损坏结构防御：任何字段形状不符则整条作废（恢复在 effect 内，
  // 抛错会中断组件树，必须在这里全部拦下）
  for (const id of Object.keys(entry.sources) as Exclude<
    ReportAgentSourceId,
    "cursor"
  >[]) {
    const source = entry.sources[id];
    if (
      !source?.stats?.overall ||
      !Array.isArray(source.stats.by_model) ||
      !Array.isArray(source.trend)
    ) {
      return null;
    }
  }
  return entry;
}

/** 裁掉趋势点里的按模型明细（缓存条目的体积大头），只保留总量序列。 */
function slimCacheEntry(entry: ReportCacheEntry): ReportCacheEntry {
  const sources: ReportCacheEntry["sources"] = {};
  for (const [id, source] of Object.entries(entry.sources) as [
    Exclude<ReportAgentSourceId, "cursor">,
    ReportSource,
  ][]) {
    sources[id] = {
      stats: source.stats,
      trend: source.trend.map(({ by_model: _byModel, ...rest }) => rest),
    };
  }
  return { ...entry, sources };
}

function writeReportCache(scope: string, entry: ReportCacheEntry): void {
  const store = loadCache<ReportCacheStore>(REPORT_CACHE_KEY) ?? {};
  const next = { ...store, [scope]: entry };
  const keys = Object.keys(next);
  if (keys.length > REPORT_CACHE_LIMIT) {
    keys
      .sort((a, b) => next[a].ts - next[b].ts)
      .slice(0, keys.length - REPORT_CACHE_LIMIT)
      .forEach((key) => delete next[key]);
  }
  // 超限先降级为「无按模型明细」的瘦身条目；仍超限则主动跳过本条
  let payload: ReportCacheStore = next;
  if (JSON.stringify(entry).length > REPORT_CACHE_ENTRY_LIMIT) {
    const slim = slimCacheEntry(entry);
    if (JSON.stringify(slim).length > REPORT_CACHE_ENTRY_LIMIT) return;
    payload = { ...next, [scope]: slim };
  }
  saveCache(REPORT_CACHE_KEY, payload);
}

/** 缓存只属于默认全部视图的本机阶段；手选具体远端设备时不覆盖。 */
export function reportCacheWritable(deviceFilter: string): boolean {
  return deviceFilter === "all" || deviceFilter === "local";
}

/** 手选远端设备必须仍存在于当前同步身份的可用设备列表。 */
export function remoteDeviceOptionAvailable(
  devices: DeviceInfo[] | null,
  localDeviceId: string | undefined,
  deviceId: string
): boolean {
  return (
    !!devices &&
    selectableRemoteDevices(devices, localDeviceId).some(
      (device) => device.device_id === deviceId
    )
  );
}

/** 同一同步身份的在途/已确认设备列表请求跨轮复用，不被后续刷新重复发起。 */
export function getOrStartDeviceListRequest(
  requests: Map<string, Promise<DeviceInfo[] | null>>,
  identity: string,
  start: () => Promise<DeviceInfo[] | null>
): Promise<DeviceInfo[] | null> {
  const existing = requests.get(identity);
  if (existing) return existing;
  const promise = start();
  requests.set(identity, promise);
  return promise;
}

function syncConfigIdentity(config: SyncConfig | null): string | null {
  return remoteDeviceListIdentity(config, "report");
}

/** 缓存条目 → 两阶段装配的「本地」口径（花费在装配时按缓存汇率重算）。 */
function localResultsFromEntry(entry: ReportCacheEntry): LocalResults {
  const loaded = (id: Exclude<ReportAgentSourceId, "cursor">): LoadedSource | null => {
    const source = entry.sources[id];
    if (!source) return null;
    return { source };
  };
  return {
    zai: entry.sources.zai ?? null,
    codex: loaded("codex"),
    claude: loaded("claude"),
    kimi: loaded("kimi"),
    dsh: loaded("dsh"),
    opencodego: loaded("opencodego"),
    minimax: loaded("minimax"),
    copilot: loaded("copilot"),
    gemini: loaded("gemini"),
    cursor: null,
    fxRate: entry.fxRate,
  };
}

// ============================================================
// 两阶段装配：本地命令先渲染、远端返回后合并，两个阶段与缓存重建
// 共用同一段组装逻辑，保证三种来源口径一致。
// ============================================================

/** 本地阶段（含缓存重建）已就绪的数据：远端合并前的口径。 */
interface LocalResults {
  zai: ReportSource | null;
  codex: LoadedSource | null;
  claude: LoadedSource | null;
  kimi: LoadedSource | null;
  /** DSH（本地 ~/.dsh 会话数据）：取数走 fetchDshUsage，键是 UI 侧 agent id
   *  `dsh`（远端来源名同字面，见注册表 remoteSource） */
  dsh: LoadedSource | null;
  /** OpenCode（本地 opencode.db 采集型）：取数走 fetchOpencodeUsage，
   *  键是 UI 侧 agent id `opencodego`（远端来源名字面见注册表 remoteSource） */
  opencodego: LoadedSource | null;
  /** MiniMax Code（本地 ~/.minimax 采集型）：取数走 fetchMinimaxcodeUsage，
   *  键是 UI 侧 agent id `minimax`（后端来源名是 `minimaxcode`，两个域异名） */
  minimax: LoadedSource | null;
  copilot: LoadedSource | null;
  gemini: LoadedSource | null;
  cursor: CursorEventUsage | null;
  fxRate: number;
}

/** Only publish a temporary local snapshot when imports outlast the initial batch.
 * Always await every import before writing cache or reconciling uploaded rows. */
export async function collectLocalReport(
  jobs: { [K in keyof LocalResults]: Promise<LocalResults[K]> },
  preview?: (local: LocalResults, pending: ReportAgentSourceId[]) => void,
): Promise<LocalResults> {
  const local: LocalResults = {
    zai: null, codex: null, claude: null, cursor: null, kimi: null, dsh: null,
    opencodego: null, minimax: null, copilot: null, gemini: null, fxRate: 0,
  };
  const pending = new Set(REPORT_AGENT_IDS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let priced = false;
  async function accept<K extends keyof LocalResults>(id: K) {
    local[id] = await jobs[id];
    if (id === "fxRate") priced = true;
    else pending.delete(id);
    if (!preview || !priced || !pending.size || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (pending.size) preview?.({ ...local }, [...pending]);
    }, 120);
  }
  try {
    await Promise.all([accept("fxRate"), ...REPORT_AGENT_IDS.map(accept)]);
    return local;
  } finally {
    clearTimeout(timer);
  }
}

/** 远端阶段返回的数据（同步未启用 / 筛选仅本地时各字段为空）。
 *  仅登记有远端同步来源的 agent：Cursor 明细只在本机。 */
interface RemoteResults {
  zai: RemoteUsage | null;
  codex: RemoteUsage | null;
  claude: RemoteUsage | null;
  /** Kimi Code 明细已在 sync.rs 里按 source="kimi" 上传（server 白名单同值） */
  kimi: RemoteUsage | null;
  /** DSH 明细已在 sync.rs 里按 source="dsh" 上传（server 白名单同值） */
  dsh: RemoteUsage | null;
  /** OpenCode 明细已在 sync.rs 里按 source="opencode" 上传（server 白名单同值） */
  opencodego: RemoteUsage | null;
  /** MiniMax Code 明细已在 sync.rs 里按 source="minimaxcode" 上传（白名单同值） */
  minimax: RemoteUsage | null;
}

interface Assembled {
  data: ReportData;
  /** 缓存载荷：始终只含本机阶段来源（远端合并结果不落盘） */
  cache: {
    sources: Partial<Record<Exclude<ReportAgentSourceId, "cursor">, ReportSource>>;
  };
}

export function assembleReport(args: {
  fromMs: number;
  toMs: number;
  bucket: TrendBucket;
  pricing: PricingConfig;
  t: TFn;
  local: LocalResults;
  remote: RemoteResults | null;
  remoteIncludesLocal?: boolean;
}): Assembled {
  const { fromMs, toMs, bucket, pricing, t, local, remote, remoteIncludesLocal } =
    args;
  const fxRate = local.fxRate;
  const agents: ReportAgent[] = [];
  const cacheSources: Assembled["cache"]["sources"] = {};

  const addSourceAgent = (
    id: Exclude<ReportAgentSourceId, "cursor">,
    localSource: ReportSource | null,
    remoteUsageData: RemoteUsage | null
  ) => {
    const source = combineSource(
      remoteIncludesLocal && remoteUsageData ? null : localSource,
      remoteUsageData,
      pricing,
      fxRate,
      bucket
    );
    if (!source) return;
    if ((source.stats.overall.requests > 0 || source.stats.overall.total_tokens > 0) &&
        hasUsageInRange(source.trend, fromMs, toMs, bucket)) {
      agents.push(makeAgent(id, source, pricing, fxRate));
    }
    // 缓存载荷始终只投影本机阶段来源，远端合并结果不得落盘。
    if (localSource) cacheSources[id] = localSource;
  };

  addSourceAgent("zai", local.zai, remote?.zai ?? null);
  addSourceAgent("codex", local.codex?.source ?? null, remote?.codex ?? null);
  addSourceAgent("claude", local.claude?.source ?? null, remote?.claude ?? null);
  // Kimi：本机快照 + 远端（source="kimi"）；订阅额度仍只来自本机
  addSourceAgent("kimi", local.kimi?.source ?? null, remote?.kimi ?? null);
  // dsh（DeepSeek Harness）：本机快照 + 远端（source="dsh"），同款合并口径
  addSourceAgent("dsh", local.dsh?.source ?? null, remote?.dsh ?? null);
  // OpenCode：本机快照 + 远端（source="opencode"，与 zai/codex/claude 同款
  // 合并口径）；同步未启用时 remote 为 null，等价于纯本机
  addSourceAgent(
    "opencodego",
    local.opencodego?.source ?? null,
    remote?.opencodego ?? null
  );
  // MiniMax Code：本机快照 + 远端（source="minimaxcode"，与 zai/codex/claude/
  // opencodego 同款合并口径）；同步未启用时 remote 为 null，等价于纯本机。
  // 套餐额度走 providerQuota 另一条链路，报告页额度区块本就不含该源
  addSourceAgent(
    "minimax",
    local.minimax?.source ?? null,
    remote?.minimax ?? null
  );
  addSourceAgent("copilot", local.copilot?.source ?? null, null);
  addSourceAgent("gemini", local.gemini?.source ?? null, null);
  const cursorAgent = local.cursor ? makeCursorAgent(local.cursor, fxRate) : null;
  if (cursorAgent && hasUsageInRange(cursorAgent.trend, fromMs, toMs, bucket)) {
    agents.push(cursorAgent);
  }

  // Cursor 官方明细按日返回，小时桶趋势无法混入，需剔除并加说明；
  // 判断依据是 bucket 而非 kind（自定义短跨度同样走小时桶）。
  const trendAgents =
    bucket === "hour"
      ? agents.filter((agent) => agent.id !== "cursor")
      : agents;
  const notes: string[] = [];
  if (bucket === "hour" && cursorAgent) {
    notes.push(t("report.noteCursorDaily"));
  }

  return {
    data: {
      from_ms: fromMs,
      to_ms: toMs,
      bucket,
      fxRate,
      agents,
      trend: mergeReportTrends(trendAgents, bucket, fromMs, toMs),
      warnings: local.cursor?.events_incomplete
        ? [t("cursor.eventsIncomplete")] : [],
      notes,
    },
    cache: {
      sources: cacheSources,
    },
  };
}

// ============================================================
// 图表数据工具：日聚合（热力图 / KPI / 活跃度）与按模型日序列（趋势柱图）
// ============================================================

/** 单日聚合（本地时区自然日）。成本随日聚合，KPI / 活跃度按报告范围
 *  切片展示。 */
interface DayTotals {
  tokens: number;
  requests: number;
  costCny: number;
  costUsd: number;
}

/** 空聚合起点。 */
const emptyDayTotals = (): DayTotals => ({
  tokens: 0,
  requests: 0,
  costCny: 0,
  costUsd: 0,
});

/** 趋势点标签 → 所在自然日 0 点（本地时区）。
 *  - hour 桶标签 "HH:00" 无日期，全部归属范围起始日（hour 桶仅单日跨度）；
 *  - 日桶本地标签 "MM-DD" 不带年份，在范围内顺序定位（最多 365 天窗口内唯一）；
 *  - Cursor 明细为 "YYYY-MM-DD"，直接解析。无法识别返回 null。 */
function labelToDayStart(
  label: string,
  fromMs: number,
  toMs: number,
  bucket: TrendBucket
): number | null {
  if (bucket === "hour") return startOfLocalDay(fromMs);
  if (/^\d{4}-\d{2}-\d{2}$/.test(label)) {
    const day = parseLocalDate(label);
    return day >= startOfLocalDay(fromMs) && day <= reportEndDayStart(toMs)
      ? day
      : null;
  }
  if (/^\d{2}-\d{2}$/.test(label)) {
    const cursor = new Date(startOfLocalDay(fromMs));
    const end = reportEndDayStart(toMs);
    while (cursor.getTime() <= end) {
      if (localDateStr(cursor.getTime()).slice(5) === label) {
        return cursor.getTime();
      }
      cursor.setDate(cursor.getDate() + 1);
    }
    return null;
  }
  return null;
}

/** 连续活跃天数：逐自然日检查 tokens>0。
 *  current 从范围末日（≤今天）往前数（GitHub 口径：末日无消耗从倒数第二
 *  天起算），遇到断档即止；longest 为范围内最长。 */
export function computeStreaks(
  daily: Map<string, DayTotals>,
  fromMs: number,
  toMs: number
): { current: number; longest: number } {
  const startDay = startOfLocalDay(fromMs);
  const endDay = reportEndDayStart(toMs);
  const days: string[] = [];
  const cursor = new Date(startDay);
  while (cursor.getTime() <= endDay && days.length < 400) {
    days.push(localDateStr(cursor.getTime()));
    cursor.setDate(cursor.getDate() + 1);
  }
  let longest = 0;
  let run = 0;
  for (const day of days) {
    run = (daily.get(day)?.tokens ?? 0) > 0 ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  let current = 0;
  let start = days.length - 1;
  if (
    days.length > 0 &&
    (daily.get(days[days.length - 1])?.tokens ?? 0) <= 0
  ) {
    start = days.length - 2;
  }
  for (let i = start; i >= 0; i--) {
    if ((daily.get(days[i])?.tokens ?? 0) > 0) current += 1;
    else break;
  }
  return { current, longest };
}

/** ms 所在自然周（本地时区）的周一 0 点（与 ComparePanel 同款实现）。 */
function weekStartOf(ms: number): number {
  const d = new Date(ms);
  const day = d.getDay(); // 周日为 0，转换成周一基数
  d.setDate(d.getDate() - (day === 0 ? 6 : day - 1));
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 热力图一列（一个自然周）；cells 固定 7 槽（周一~周日），范围外为 null。 */
interface HeatColumn {
  startMs: number;
  cells: ({ dayMs: number; key: string; tokens: number; requests: number } | null)[];
}

/** 生成范围覆盖的热力图列：从范围起始日所在周的周一到末日，逐周推进。 */
function buildHeatColumns(fromMs: number, toMs: number): HeatColumn[] {
  const startDay = startOfLocalDay(fromMs);
  const endDay = reportEndDayStart(toMs);
  const columns: HeatColumn[] = [];
  const cursor = new Date(weekStartOf(startDay));
  while (cursor.getTime() <= endDay) {
    const colStart = cursor.getTime();
    const cells: HeatColumn["cells"] = [];
    for (let i = 0; i < 7; i++) {
      const day = new Date(colStart);
      day.setDate(day.getDate() + i);
      const dayMs = day.getTime();
      if (dayMs < startDay || dayMs > endDay) {
        cells.push(null);
      } else {
        cells.push({ dayMs, key: localDateStr(dayMs), tokens: 0, requests: 0 });
      }
    }
    columns.push({ startMs: colStart, cells });
    cursor.setDate(cursor.getDate() + 7);
  }
  return columns;
}

/** token 量 → 亮度档位（0 = 无数据空态，1~4 递亮）。
 *  相对窗口单日峰值的比例阈值：≥75% 峰值档、≥40% 高活、≥15% 日常、
 *  其余低活——比 P50 分位层次更分明（中档不再占大半图）。 */
function heatLevel(tokens: number, max: number): number {
  if (tokens <= 0 || max <= 0) return 0;
  if (tokens >= max * 0.75) return 4;
  if (tokens >= max * 0.4) return 3;
  if (tokens >= max * 0.15) return 2;
  return 1;
}

/** 模型系列色：ZCode usage-chart 六色板（CSS 类双主题：亮色 -600 深档、
 *  暗色 -400 亮档，见 index.css .series-color-*），按 token 量依序分配；
 *  「其他」固定中性灰。 */
const SERIES_CLASSES = [
  "series-color-0",
  "series-color-1",
  "series-color-2",
  "series-color-3",
  "series-color-4",
  "series-color-5",
] as const;
const OTHER_SERIES_CLASS = "series-color-other";

interface TrendSeries {
  key: string;
  label: string;
  colorCls: string;
  total: number;
}

interface TrendGroup {
  dayMs: number;
  key: string;
  values: Record<string, number>;
  total: number;
}

/** 热力图 / 趋势 tooltip 日期：zh "2026年10月5日"，en "Oct 5, 2026"。 */
function formatHeatDate(ms: number, locale: Locale): string {
  const d = new Date(ms);
  if (locale === "zh") {
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/** 热力图底部月份短标签：zh "10月"，en "Oct"。 */
function monthShortLabel(month: number, locale: Locale): string {
  if (locale === "zh") return `${month + 1}月`;
  return new Date(2020, month, 1).toLocaleString("en-US", { month: "short" });
}

/**
 * 用量报告内容区：供 ReportsPanel 壳按标签复用。内容区自成 ZCode 深色
 * 玻璃体系（固定深蓝→紫渐变底 + 白字透明度体系，不随应用亮暗主题变化），
 * 分区为 agent 筛选行、KPI 行、活跃度五项、Token 活动热力图与用量趋势。
 * 加载为两阶段：本地命令先并发先渲染，远端同步独立异步返回后合并。
 */
export function ReportContent({
  pricing: loadedPricing,
  currency,
  agentVisibility,
  showRangePicker = false,
  showModelTable,
}: Props) {
  const pricing = loadedPricing ?? EMPTY_PRICING;
  const { locale, t } = useI18n();
  const includeModelTable = showModelTable ?? showRangePicker;
  const [completeReport, setReport] = useState<ReportData | null>(null);
  const [previewFrame, setPreviewFrame] = useState<{
    reqId: number; data: ReportData; pending: ReportAgentSourceId[]; remote?: boolean;
  } | null>(null);
  // 分项加载状态：本地命令 / 远端同步分别提示（慢在哪个环节可见）
  const [localLoading, setLocalLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  // 当前展示的是否为缓存快照（后台刷新完成后自动解除）
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [doneFlash, setDoneFlash] = useState<string | null>(null);
  // 分享卡片弹层（默认生成近 7 天卡片，数据由弹层自拉）
  const [shareOpen, setShareOpen] = useState(false);

  // Agent 筛选（"all" = 现有合并口径）；切换纯前端 useMemo 过滤，不发请求
  const [agentScope, setAgentScope] = useState<"all" | ReportAgentSourceId>("all");
  const [reportRange, setReportRange] = useState<ReportRange>(DEFAULT_REPORT_RANGE);
  const [customRange, setCustomRange] = useState<CustomRangeValue | null>(null);
  const resolvedReportRange = resolveReportRange(reportRange, customRange);
  // 热力图粒度（每日 / 每周 / 累计）
  const [heatGranularity, setHeatGranularity] = useState<
    "day" | "week" | "cum"
  >("day");
  // 热力图横向滚动容器：挂载/粒度切换/数据就绪后默认滚到最右端（今天）
  const heatScrollRef = useRef<HTMLDivElement | null>(null);
  // 两侧渐隐遮罩可见性：按滚动位置条件渲染（滚到边即消失，不盖真实格子）
  const [heatCanLeft, setHeatCanLeft] = useState(false);
  const [heatCanRight, setHeatCanRight] = useState(false);
  // 用量趋势柱状图窗口（近 7 / 30 天，只影响本图表；全量数据末尾切片）
  const [trendWindow, setTrendWindow] = useState<number>(7);
  // 趋势图图例勾选（隐藏的系列 key）
  const [hiddenSeries, setHiddenSeries] = useState<Set<string>>(new Set());

  // undefined = loading, null = local only (including a failed or timed-out read).
  const [syncConfig, setSyncConfig] = useState<SyncConfig | null>();
  const [remoteDevices, setRemoteDevices] = useState<DeviceInfo[]>([]);
  const [deviceFilter, setDeviceFilter] = useState("all");
  const syncEnabled = isRemoteSyncUsable(syncConfig);
  const [remoteDegraded, setRemoteDegraded] = useState(false);
  const loadReqId = useRef(0);
  const [retryAction, setRetryAction] = useState<{ reqId: number; run: UsageRetry } | null>(null);
  const retryFailed = retryAction?.reqId === loadReqId.current ? retryAction.run : undefined;
  const [retryResults, setRetryResults] = useState<{ reqId: number; results: RetryResults<ReportAgentSourceId> }>();
  const [retryFrame, setRetryFrame] = useState<{ reqId: number; ids: ReportAgentSourceId[] } | null>(null);
  const retries = retryFrame?.reqId === loadReqId.current
    ? retryFrame.ids.filter(id => agentScope === "all" || id === agentScope) : [];
  const hasReport = useRef(false);
  hasReport.current = completeReport !== null;
  const preview = previewFrame?.reqId === loadReqId.current &&
    (previewFrame.remote ? syncing : !completeReport && localLoading) ? previewFrame : null;
  // Keep an existing source filter while its import is still outstanding.
  const report = preview
    ? (agentScope !== "all" && preview.pending.includes(agentScope)) || !preview.data.agents.length
      ? null : preview.data
    : completeReport;
  const displayedFilterRef = useRef(deviceFilter);
  const syncIdentityRef = useRef<string | null | undefined>(undefined);
  const deviceListIdentityRef = useRef<string | null | undefined>(undefined);
  const deviceListReqIdRef = useRef(0);
  const deviceListRequestsRef = useRef(
    new Map<string, Promise<DeviceInfo[] | null>>()
  );

  // 缓存命中率对比独立于报告导出/窄窗数据流：仅主窗口按需一次轻量 IPC。
  // key 同时绑定区间、设备、可见来源与手动刷新；切换后旧结果立即隐藏，防闪回。
  const comparisonPeriod = useMemo(
    () => reportComparisonPeriod(resolvedReportRange.fromMs, resolvedReportRange.toMs),
    [resolvedReportRange.fromMs, resolvedReportRange.toMs]
  );
  const allowedComparisonSources = useMemo(
    () => allowedCacheComparisonSources(agentVisibility, agentScope),
    [agentVisibility, agentScope]
  );
  const [cacheComparisonRefresh, setCacheComparisonRefresh] = useState(0);
  const [cacheComparisonState, setCacheComparisonState] =
    useState<CacheComparisonState | null>(null);
  const specificDeviceSelected = deviceFilter !== "all" && deviceFilter !== "local";
  const comparisonUsesLocal =
    deviceFilter === "local" ||
    (deviceFilter === "all" && syncConfig != null && !syncEnabled);
  // The same IPC also returns status/retry costs, so a pricing change must hide
  // the previous key's cost immediately (not briefly show an old estimate).
  const comparisonPricingKey = useMemo(
    () => JSON.stringify(loadedPricing?.usd ?? null),
    [loadedPricing]
  );
  const cacheComparisonKey = `${comparisonPeriod?.currentFromMs ?? ""}:${
    comparisonPeriod?.currentToMs ?? ""
  }:${deviceFilter}:${allowedComparisonSources.join(",")}:${cacheComparisonRefresh}:${comparisonPricingKey}`;

  useEffect(() => () => {
    deviceListReqIdRef.current++;
    deviceListRequestsRef.current.clear();
  }, []);

  // 口径固定为全量后缓存为单条目（scope 不再携带范围/设备/可见性指纹，
  // 重建时使用缓存里的所有本机来源，刷新后补齐新增数据）。
  useEffect(() => {
    const initial = resolveReportRange(DEFAULT_REPORT_RANGE, null);
    const entry = readReportCache(
      reportCacheScope(initial.fromMs, initial.toMs, initial.bucket)
    );
    if (entry) {
      setReport(
        assembleReport({
          fromMs: entry.from_ms,
          toMs: entry.to_ms,
          bucket: entry.bucket,
          pricing,
          t,
          local: localResultsFromEntry(entry),
          remote: null,
        }).data
      );
      setStale(true);
    } else {
      setReport(null);
      setStale(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 缓存快照仅在挂载时应用；刷新由 load 负责
  }, []);

  const load = useCallback(async () => {
    const reqId = ++loadReqId.current;
    setRetryResults(undefined);
    setRetryAction(null);
    const track = trackUsageRetries<ReportAgentSourceId>(
      () => reqId === loadReqId.current,
      ids => setRetryFrame(ids.length ? { reqId, ids } : null),
    );
    setPreviewFrame(null);
    const requestedFilter = deviceFilter;
    const filterChanged = displayedFilterRef.current !== requestedFilter;
    displayedFilterRef.current = requestedFilter;
    if (filterChanged) {
      // 设备口径切换：上一范围的数据不能留在新范围下展示。
      setReport(null);
      setStale(false);
      setRemoteDegraded(false);
    } else {
      // Never carry a previous account's model rows into another login.
      setReport(previous => previous?.warnings.length || previous?.agents.some(agent => agent.id === "cursor")
        ? null : previous);
    }
    setLocalLoading(true);
    setSyncing(requestedFilter !== "local");
    setError(null);
    // 查询仅覆盖所选日期，今天与总览一样取到刷新时刻。
    const { fromMs, toMs, bucket } = resolvedReportRange;
    const now = Date.now();
    const usageToMs = Math.min(toMs, now);
    const wantLocal = requestedFilter === "all" || requestedFilter === "local";
    const safe = async <T,>(task: () => Promise<T>): Promise<T | null> => {
      try {
        return await task();
      } catch {
        // 可选 Agent 未安装、未登录或没有会话时按空数据处理，不打扰页面。
        return null;
      }
    };

    // —— 本地阶段：本地命令先并发，先渲染（远端 10-15s 超时不再拖死首屏）——
    const localZaiPromise: Promise<ReportSource | null> =
      wantLocal
        ? safe(async () => {
            const [stats, trend] = await Promise.all([
              fetchStats(fromMs, usageToMs),
              fetchTrend(fromMs, usageToMs, bucket),
            ]);
            return { stats, trend };
          })
        : Promise.resolve(null);
    const localCodexPromise: Promise<LoadedSource | null> =
      wantLocal
        ? safe(async () => {
            const snapshot: CodexSnapshot = await fetchCodexUsage(
              fromMs,
              usageToMs,
              bucket,
              { usageOnly: true }
            );
            return { source: { stats: snapshot.stats, trend: snapshot.trend } };
          })
        : Promise.resolve(null);
    const localClaudePromise: Promise<LoadedSource | null> =
      wantLocal
        ? safe(async () => {
            const snapshot: ClaudeSnapshot = await fetchClaudeUsage(
              fromMs,
              usageToMs,
              bucket,
              { usageOnly: true }
            );
            return { source: { stats: snapshot.stats, trend: snapshot.trend } };
          })
        : Promise.resolve(null);
    const cursorFromMs = Math.max(fromMs, overviewRemoteStart(now));
    const localCursorPromise: Promise<CursorEventUsage | null> =
      wantLocal && cursorFromMs < usageToMs
        ? safe(() => fetchCursorUsageEvents(cursorFromMs, usageToMs))
        : Promise.resolve(null);
    // Kimi 本机快照（未安装时 safe 兜底为 null）；远端部分见下面的
    // remoteUsageFor（source="kimi"），额度字段不进报告页
    const localKimiPromise: Promise<LoadedSource | null> =
      wantLocal
        ? safe(async () => {
            const snapshot: KimiSnapshot = await fetchKimiUsage(
              fromMs,
              usageToMs,
              bucket,
              { usageOnly: true }
            );
            return { source: { stats: snapshot.stats, trend: snapshot.trend } };
          })
        : Promise.resolve(null);
    // dsh（DeepSeek Harness）本机快照（~/.dsh 会话数据，快照无 rate_limits）；
    // 未安装 / 无会话目录时 safe 兜底为 null，远端部分见 remoteUsageFor
    const localDshPromise: Promise<LoadedSource | null> =
      wantLocal
        ? safe(async () => {
            const snapshot: DshSnapshot = await fetchDshUsage(
              fromMs,
              usageToMs,
              bucket
            );
            return { source: { stats: snapshot.stats, trend: snapshot.trend } };
          })
        : Promise.resolve(null);
    // OpenCode：本地取数命令是 get_opencode_usage（模块名 "opencode"），
    // 快照只有 stats/trend（Go 套餐额度走 providerQuota 另一条链路，报告页
    // 不展示）；未安装 / 本地库无数据时 safe 兜底为 null
    const localOpencodePromise: Promise<LoadedSource | null> =
      wantLocal
        ? safe(async () => {
            const snapshot: OpencodeSnapshot = await fetchOpencodeUsage(
              fromMs,
              usageToMs,
              bucket
            );
            return { source: { stats: snapshot.stats, trend: snapshot.trend } };
          })
        : Promise.resolve(null);
    // MiniMax Code：本地取数命令是 get_minimaxcode_usage（后端来源名
    // "minimaxcode"，UI 侧 agent id 仍是 minimax），快照只有 stats/trend
    // （套餐额度走 providerQuota 另一条链路，报告页不展示）；未安装 / 本地库
    // 无数据时 safe 兜底为 null
    const localMinimaxPromise: Promise<LoadedSource | null> =
      wantLocal
        ? safe(async () => {
            const snapshot: MinimaxcodeSnapshot = await fetchMinimaxcodeUsage(
              fromMs,
              usageToMs,
              bucket
            );
            return { source: { stats: snapshot.stats, trend: snapshot.trend } };
          })
        : Promise.resolve(null);
    const localCopilotPromise = wantLocal
      ? safe(async () => {
          const { stats, trend } = await fetchCopilotUsage(fromMs, usageToMs, bucket);
          return { source: { stats, trend } };
        })
      : Promise.resolve(null);
    const localGeminiPromise = wantLocal
      ? safe(async () => {
          const { stats, trend } = await fetchGeminiUsage(fromMs, usageToMs, bucket);
          return { source: { stats, trend } };
        })
      : Promise.resolve(null);
    const fxRatePromise = loadFxRate().catch(() => 7.2);

    // 每次加载/手动刷新都重新核对同步配置；共享读取自带 5s 超时与失败兜底。
    const configPromise = readSyncConfigCached({ refresh: true });

    const startDeviceListFetch = (
      identity: string
    ): Promise<DeviceInfo[] | null> => {
      const listReqId = ++deviceListReqIdRef.current;
      return new Promise<DeviceInfo[] | null>((resolve) => {
        let settled = false;
        let timer: number | undefined;
        const finish = (devices: DeviceInfo[] | null, timedOut = false) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) window.clearTimeout(timer);
          if (timedOut) {
            if (deviceListReqIdRef.current === listReqId) {
              deviceListReqIdRef.current++;
              deviceListRequestsRef.current.delete(identity);
            }
            resolve(null);
            return;
          }
          if (devices === null) {
            if (deviceListReqIdRef.current === listReqId) {
              deviceListRequestsRef.current.delete(identity);
            }
            resolve(null);
            return;
          }
          if (
            deviceListReqIdRef.current !== listReqId ||
            deviceListIdentityRef.current !== identity
          ) {
            resolve(null);
            return;
          }
          setRemoteDevices(devices);
          resolve(devices);
        };
        timer = window.setTimeout(
          () => finish(null, true),
          DEVICE_LIST_TIMEOUT_MS
        );
        Promise.resolve()
          .then(() => listRemoteDevices())
          .then((devices) => finish(devices))
          .catch(() => finish(null));
      });
    };

    let localPublished = false;
    const localTask = (async () => {
      const localResults = await collectLocalReport({
        zai: localZaiPromise,
        codex: localCodexPromise,
        claude: localClaudePromise,
        cursor: localCursorPromise,
        kimi: localKimiPromise,
        dsh: localDshPromise,
        opencodego: localOpencodePromise,
        minimax: localMinimaxPromise,
        copilot: localCopilotPromise,
        gemini: localGeminiPromise,
        fxRate: fxRatePromise,
      }, wantLocal ? (local, pending) => {
        if (reqId !== loadReqId.current || hasReport.current) return;
        const { data } = assembleReport({ fromMs, toMs, bucket, pricing, t, local, remote: null });
        if (data.agents.length) setPreviewFrame({ reqId, data, pending });
      } : undefined);
      if (reqId !== loadReqId.current) return null;
      setPreviewFrame(null);
      const built = assembleReport({
        fromMs,
        toMs,
        bucket,
        pricing,
        t,
        local: localResults,
        remote: null,
      });
      // 缓存只存本机阶段数据；手选具体远端设备时不覆盖。
      if (reportCacheWritable(requestedFilter)) {
        writeReportCache(reportCacheScope(fromMs, toMs, bucket), {
          ...built.cache,
          from_ms: fromMs,
          to_ms: toMs,
          bucket,
          fxRate: localResults.fxRate,
          ts: Date.now(),
        });
      }
      if (built.data.agents.length > 0) {
        localPublished = true;
        setReport(built.data);
        setStale(false);
      }
      setLocalLoading(false);
      return { localResults, built };
    })();

    const configTask = (async () => {
      const config = await configPromise;
      if (reqId !== loadReqId.current) return null;
      setSyncConfig(config);
      const identity = syncConfigIdentity(config);
      const previousIdentity = syncIdentityRef.current;
      const identityChanged =
        previousIdentity !== undefined && previousIdentity !== identity;
      syncIdentityRef.current = identity;

      // 设备列表随同步身份隔离，旧服务列表/迟到响应不得保留。
      if (identity !== deviceListIdentityRef.current) {
        deviceListIdentityRef.current = identity;
        deviceListReqIdRef.current++;
        deviceListRequestsRef.current.clear();
        setRemoteDevices([]);
      }
      let deviceListPromise: Promise<DeviceInfo[] | null> =
        Promise.resolve(null);
      if (identity) {
        deviceListPromise = getOrStartDeviceListRequest(
          deviceListRequestsRef.current,
          identity,
          () => startDeviceListFetch(identity)
        );
      }
      if (identityChanged && !localPublished) {
        setReport(null);
        setStale(false);
      }
      const plan = compareRemotePlan(config, requestedFilter);
      const specific =
        requestedFilter !== "all" && requestedFilter !== "local";
      let deviceUnavailable = specific && !plan.useRemote;
      if (specific && plan.useRemote) {
        // 确认设备属于当前同步身份。清单不可用时保留筛选，等待用户重试。
        const devices = await deviceListPromise;
        if (reqId !== loadReqId.current) return null;
        deviceUnavailable = !remoteDeviceOptionAvailable(
          devices,
          config?.device_id,
          requestedFilter,
        );
      }
      const scope = specific
        ? { deviceId: requestedFilter }
        : { allDeviceId: config?.device_id ?? "" };
      /** 有远端同步来源的 agent 统一走这里（source 字符串取自注册表）。 */
      const remoteUsageFor = (
        id: "zai" | "codex" | "claude" | "kimi" | "dsh" | "opencodego" | "minimax",
        manual = false,
      ) =>
        settleUsage(() => loadSynchronizedUsageBuckets(
          REPORT_SOURCE_REGISTRY[id].remoteSource, fromMs, specific ? toMs : usageToMs, bucket,
          { ...scope, retryTransient: !manual, onRetry: track(id) },
          () => reqId === loadReqId.current,
        ), { config, device: requestedFilter, source: id, current: () => reqId === loadReqId.current });
      // Imports performed by the local usage commands must finish before the
      // all-device query scans for records that still need to be uploaded.
      if (plan.useRemote && requestedFilter === "all" && !(await localTask)) return null;
      if (reqId !== loadReqId.current) return null;
      const degraded = plan.degraded || (!config && requestedFilter === "all");
      return { plan, remoteUsageFor, deviceUnavailable, degraded };
    })();

    try {
      const localOutcome = await localTask;
      if (!localOutcome) return;
      const configOutcome = await configTask;
      if (!configOutcome) return;
      const { plan, deviceUnavailable, degraded } = configOutcome;
      if (deviceUnavailable) {
        setReport(null);
        setStale(false);
        setRemoteDegraded(false);
        setError(t("report.deviceUnavailable"));
        return;
      }
      const wantRemote = plan.useRemote;
      setRemoteDegraded(degraded);
      if (!wantRemote) {
        // 本地阶段即终态：miss ID 的 all 仅本机，并展示既有弱提示。
        if (!localPublished) {
          setReport(localOutcome.built.data);
          setStale(false);
        }
        setLocalLoading(false);
        setSyncing(false);
        return;
      }
      setSyncing(true);
      const ids = ["zai", "codex", "claude", "kimi", "dsh", "opencodego", "minimax"] as const;
      const read = configOutcome.remoteUsageFor;
      type Rows = ReadonlyMap<typeof ids[number], Awaited<ReturnType<typeof read>>>;
      const assemble = (rows: Rows) => assembleReport({
        fromMs, toMs, bucket, pricing, t,
        local: localOutcome.localResults,
        remoteIncludesLocal: requestedFilter === "all",
        remote: {
          zai: rows.get("zai")?.value?.usage ?? null,
          codex: rows.get("codex")?.value?.usage ?? null,
          claude: rows.get("claude")?.value?.usage ?? null,
          kimi: rows.get("kimi")?.value?.usage ?? null,
          dsh: rows.get("dsh")?.value?.usage ?? null,
          opencodego: rows.get("opencodego")?.value?.usage ?? null,
          minimax: rows.get("minimax")?.value?.usage ?? null,
        },
      });
      const current = () => reqId === loadReqId.current;
      const rows = await collectRemoteSources(ids, read, current, (completed, pending) => {
        // Never replace a previous device report with a partial refresh.
        if (!localPublished && hasReport.current) return;
        if (![...completed.values()].some(row => row.value)) return;
        const { data } = assemble(completed);
        setPreviewFrame({ reqId, data, pending, remote: true });
      });
      if (!current()) return;
      const publish = (rows: Rows) => {
        const results = track.results(rows);
        if (results) setRetryResults({ reqId, results });
        const failures: Partial<Record<ReportAgentSourceId, UsageFailure>> = {};
        for (const [id, row] of rows) if (row.error) failures[id] = row.error;
        const [rz, rc, rcl, rk, rd, ro, rm] = ids.map(id => rows.get(id)?.value ?? null);
        const remoteResults = [rz, rc, rcl, rk, rd, ro, rm];
        if (![...rows.values()].some(needsUsageRetry)) setRetryAction(null);
        if (!wantLocal && remoteResults.every((result) => result == null)) {
          setReport(null);
          setStale(false);
          setError(usageFailureText(t, ids.map(id => ({
            name: REPORT_SOURCE_REGISTRY[id].label, reason: failures[id] ?? "common.failedUsage",
          }))));
          return;
        }
        setError(null);
        setRemoteDegraded(remoteResults.some((result) => !result || result.degraded));
        const built = assemble(rows);
        const evidenceRow = (result: typeof rz): EvidenceRow | null => result && ({
          ...result.evidence,
          combined: { tokens: result.usage.overall.total_tokens, requests: result.usage.overall.requests },
        });
        setReport({ ...built.data, evidence: {
          failures,
          toMs: specificDeviceSelected ? toMs : usageToMs,
          rows: {
            zai: evidenceRow(rz), codex: evidenceRow(rc), claude: evidenceRow(rcl),
            kimi: evidenceRow(rk), dsh: evidenceRow(rd), opencodego: evidenceRow(ro), minimax: evidenceRow(rm),
          },
        } });
        setStale(false);
      };
      if ([...rows.values()].some(needsUsageRetry)) {
        const run = retryUsageSources(rows, id => read(id, true), current, pending => {
          track.manual(pending);
          setSyncing(pending.length > 0);
          setRetryFrame(pending.length ? { reqId, ids: pending } : null);
        }, publish);
        setRetryAction({ reqId, run });
      }
      publish(rows);
    } catch (e) {
      // 远端装配失败不推翻已渲染的本地数据，仅在本地无内容时提示
      if (reqId === loadReqId.current && !localPublished) {
        setError(shortError(e));
      }
      if (reqId === loadReqId.current) {
        setLocalLoading(false);
        setSyncing(false);
      }
    } finally {
      if (reqId === loadReqId.current) {
        setPreviewFrame(null);
        setSyncing(false);
        setLocalLoading(false);
      }
    }
  }, [
    deviceFilter,
    pricing,
    t,
    resolvedReportRange.fromMs,
    resolvedReportRange.toMs,
    resolvedReportRange.bucket,
  ]);

  useEffect(() => {
    // Pricing and sync settings arrive independently. Start one 90-day import
    // after local pricing is ready; each load re-reads sync config itself.
    if (loadedPricing == null) return;
    void load();
    return () => { loadReqId.current++; };
  }, [load, loadedPricing]);

  // 两期缓存对比在当前本地导入完成（localLoading=false）之后才读派生库，
  // 避免读到导入中的旧样本；本机导入/刷新会先清空 key 对应旧数据防闪回。
  useEffect(() => {
    if (!showRangePicker) return;
    if (
      !comparisonUsesLocal ||
      !comparisonPeriod ||
      allowedComparisonSources.length === 0
    ) {
      return;
    }
    if (loadedPricing == null || localLoading) return;
    let cancelled = false;
    setCacheComparisonState({
      key: cacheComparisonKey,
      data: null,
      loading: true,
      error: false,
    });
    fetchReportCacheComparison({
      from_ms: comparisonPeriod.currentFromMs,
      to_ms: comparisonPeriod.currentToMs,
      prev_from_ms: comparisonPeriod.previousFromMs,
      prev_to_ms: comparisonPeriod.previousToMs,
      sources: allowedComparisonSources,
    })
      .then((data) => {
        if (!cancelled) {
          setCacheComparisonState({
            key: cacheComparisonKey,
            data,
            loading: false,
            error: false,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCacheComparisonState({
            key: cacheComparisonKey,
            data: null,
            loading: false,
            error: true,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    showRangePicker,
    comparisonUsesLocal,
    comparisonPeriod,
    allowedComparisonSources,
    loadedPricing,
    localLoading,
    cacheComparisonKey,
  ]);

  useLoginChange(() => {
    if (loadedPricing == null) return;
    setShareOpen(false);
    void load();
  }, deviceFilter === "all" || deviceFilter === "local", "cursor");

  // 其他桌面窗口保存/注册/断开同步或增删设备后立即作废当前报告、设备名
  // 与在途响应，再按新身份重读一次。只响应显式失效事件，不监听普通缓存。
  useEffect(() => subscribeSyncConfigInvalidated(() => {
    loadReqId.current++;
    deviceListReqIdRef.current++;
    deviceListRequestsRef.current.clear();
    syncIdentityRef.current = undefined;
    deviceListIdentityRef.current = undefined;
    displayedFilterRef.current = deviceFilter;
    setReport(null);
    setStale(false);
    setRemoteDegraded(false);
    setSyncConfig(null);
    setRemoteDevices([]);
    setShareOpen(false);
    setError(null);
    setLocalLoading(true);
    setSyncing(deviceFilter !== "local");
    void load();
  }), [deviceFilter, load]);

  // ===== Agent 筛选（纯前端 useMemo，切换不发请求） =====
  // 筛选胶囊只显示本次加载实际有数据的来源。
  const activeReportAgents = useMemo(() => {
    if (!report) return [];
    return REPORT_AGENT_IDS.filter(
      (id) =>
        report.agents.some(
          (agent) => agent.id === id && agentHasDataInRange(agent)
        )
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- agentHasDataInRange 为组件内函数声明，随 report 闭包更新
  }, [report]);

  const filteredAgents = useMemo(() => {
    if (!report) return [];
    if (agentScope === "all") {
      return report.agents;
    }
    return report.agents.filter((agent) => agent.id === agentScope);
  }, [report, agentScope]);

  // 选中的来源在新范围没有数据时，回退「全部」。
  useEffect(() => {
    if (agentScope === "all" || !report || preview) return;
    const hasData = report.agents.some(
      (agent) => agent.id === agentScope && agentHasDataInRange(agent)
    );
    if (!hasData) {
      setAgentScope("all");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 同上
  }, [agentScope, report, preview]);

  // ===== 按日聚合（所选 agent，全部=合并） =====
  // dailyMap = 报告范围切片（KPI / 活跃度 / 热力图 / 趋势图共用同一范围）。
  const { dailyMap, displayed } = useMemo(() => {
    const map = new Map<string, DayTotals>();
    const displayed = new Map<ReportAgentSourceId, { tokens: number; requests: number }>();
    if (!report) return { dailyMap: map, displayed };
    const startDay = startOfLocalDay(report.from_ms);
    const endDay = reportEndDayStart(report.to_ms);
    for (const agent of filteredAgents) {
      for (const point of agent.trend) {
        const dayStart = labelToDayStart(
          point.label,
          report.from_ms,
          report.to_ms,
          report.bucket
        );
        if (dayStart == null || dayStart < startDay || dayStart > endDay) continue;
        const key = localDateStr(dayStart);
        const counts = displayed.get(agent.id) ?? { tokens: 0, requests: 0 };
        counts.tokens += point.total_tokens;
        counts.requests += point.requests;
        displayed.set(agent.id, counts);
        const previous = map.get(key) ?? emptyDayTotals();
        previous.tokens += point.total_tokens;
        previous.requests += point.requests;
        previous.costCny += point.cost_cny;
        previous.costUsd += point.cost_usd;
        map.set(key, previous);
      }
    }
    return { dailyMap: map, displayed };
  }, [report, filteredAgents]);

  /** 单 agent 在报告范围内是否有用量（胶囊过滤与回退共用，范围切片口径）。
   *  函数声明式：允许在先于定义的 useMemo 工厂内引用。 */
  function agentHasDataInRange(agent: ReportAgent): boolean {
    if (!report) return false;
    return agent.trend.some((point) => {
      const day = labelToDayStart(
        point.label,
        report.from_ms,
        report.to_ms,
        report.bucket
      );
      return day != null && (point.total_tokens > 0 || point.requests > 0);
    });
  }

  // ===== KPI 行（总量/花费一律从报告范围切片的日聚合求和） =====
  const kpi = useMemo(() => {
    let tokens = 0;
    let costCny = 0;
    let costUsd = 0;
    let requests = 0;
    let activeDays = 0;
    for (const totals of dailyMap.values()) {
      tokens += totals.tokens;
      costCny += totals.costCny;
      costUsd += totals.costUsd;
      requests += totals.requests;
      if (totals.tokens > 0) activeDays += 1;
    }
    return { tokens, costCny, costUsd, requests, activeDays };
  }, [dailyMap]);

  const evidenceRows: EvidenceRow[] = [];
  const issues: (UsageIssue & { id: ReportAgentSourceId })[] = [];
  const selectedMeta = agentScope === "all" ? null : REPORT_SOURCE_REGISTRY[agentScope];
  const selectedSource = selectedMeta && "remoteSource" in selectedMeta ? selectedMeta.remoteSource : undefined;
  for (const id of REPORT_AGENT_IDS) {
    if (agentScope !== "all" && id !== agentScope) continue;
    const row = report?.evidence?.rows[id];
    if (row === null || row?.incomplete) issues.push({
      id, name: reportAgentLabel(id), incomplete: !!row?.incomplete,
      reason: report?.evidence?.failures[id] ?? (row === null ? "common.failedUsage" : undefined),
    });
    if (row) {
      const visible = displayed.get(id);
      // Never describe a mismatch between an aggregate and its plotted buckets
      // as additional local usage.
      const matches = row.combined.tokens === (visible?.tokens ?? 0) &&
        row.combined.requests === (visible?.requests ?? 0);
      const meta = REPORT_SOURCE_REGISTRY[id];
      evidenceRows.push({ ...row, pending: matches ? row.pending : null, label: meta.label,
        source: "remoteSource" in meta ? meta.remoteSource : undefined });
    }
  }

  const failedCloud = issues.filter(row => !row.incomplete).map(row => row.name);
  const exportWarning = usageExportWarning(t, issues);

  // ===== 活跃度汇总（日均请求 / 峰值 / 日均 Token / 连续天数） =====
  const activity = useMemo(() => {
    let total = 0;
    let requests = 0;
    let activeDays = 0;
    let peak: { key: string; tokens: number } | null = null;
    for (const [key, totals] of dailyMap) {
      total += totals.tokens;
      requests += totals.requests;
      if (totals.tokens > 0) activeDays += 1;
      if (!peak || totals.tokens > peak.tokens) peak = { key, tokens: totals.tokens };
    }
    // 日均请求的分母是范围日历天数（首尾都算，没有数据的日子也在内），
    // 总请求数与 KPI 同一份 dailyMap 求和（替代与 KPI 重复的累计 Token）
    const rangeDays =
      report && report.to_ms > report.from_ms
        ? localDaysBetween(
            startOfLocalDay(report.from_ms),
            reportEndDayStart(report.to_ms)
          ) + 1
        : 0;
    const streaks = report
      ? computeStreaks(dailyMap, report.from_ms, report.to_ms)
      : { current: 0, longest: 0 };
    return {
      total,
      peak,
      dailyAvg: activeDays > 0 ? total / activeDays : 0,
      dailyRequests: rangeDays > 0 ? requests / rangeDays : 0,
      current: streaks.current,
      longest: streaks.longest,
    };
  }, [dailyMap, report]);

  // ===== Token 活动热力图：列覆盖当前报告范围（从起始日所在周到结束日），
  //       每日 / 每周 / 累计三档粒度都只使用该范围的数据与日期 =====
  const heat = useMemo(() => {
    if (!report) return null;
    const columns = buildHeatColumns(report.from_ms, report.to_ms);
    for (const column of columns) {
      for (const cell of column.cells) {
        if (!cell) continue;
        const totals = dailyMap.get(cell.key);
        cell.tokens = totals?.tokens ?? 0;
        cell.requests = totals?.requests ?? 0;
      }
    }
    // 每周粒度按 ISO 周（列）聚合列内求和
    const weekly = columns.map((column) => {
      let tokens = 0;
      let requests = 0;
      let firstDayMs = 0;
      for (const cell of column.cells) {
        if (!cell) continue;
        tokens += cell.tokens;
        requests += cell.requests;
        if (!firstDayMs) firstDayMs = cell.dayMs;
      }
      return { startMs: column.startMs, tokens, requests, firstDayMs };
    });
    // 累计粒度：每格 = 所选范围起始到该日的累计总量（单调递增）
    const cum = new Map<string, { tokens: number; requests: number }>();
    let accTokens = 0;
    let accRequests = 0;
    for (const column of columns) {
      for (const cell of column.cells) {
        if (!cell) continue;
        accTokens += cell.tokens;
        accRequests += cell.requests;
        cum.set(cell.key, { tokens: accTokens, requests: accRequests });
      }
    }
    const dayValues: number[] = [];
    const weekValues: number[] = [];
    const cumValues: number[] = [];
    for (const column of columns) {
      let weekTokens = 0;
      for (const cell of column.cells) {
        if (!cell) continue;
        if (cell.tokens > 0) dayValues.push(cell.tokens);
        weekTokens += cell.tokens;
        const cumulative = cum.get(cell.key);
        if (cumulative && cumulative.tokens > 0) cumValues.push(cumulative.tokens);
      }
      if (weekTokens > 0) weekValues.push(weekTokens);
    }
    // 相对峰值分档：max 取当前粒度的峰值（每日=单日、每周=单周、累计=累计值）
    const max =
      heatGranularity === "week"
        ? Math.max(0, ...weekValues)
        : heatGranularity === "cum"
          ? Math.max(0, ...cumValues)
          : Math.max(0, ...dayValues);
    return { columns, weekly, cum, max, hasData: dayValues.length > 0 };
  }, [dailyMap, heatGranularity, report]);
  const heatHasData = !!heat?.hasData;

  // 月份轴标签：月首列间隔不足 2 列时跳过防文字重叠
  // （列宽 14px < 标签宽），自然月距 4-5 周时首尾标签不受影响
  const monthLabels: (string | null)[] = (() => {
    const shown: (string | null)[] = heat
      ? heat.columns.map(() => null)
      : [];
    if (!heat) return shown;
    let lastShown = -3;
    heat.columns.forEach((_column, ci) => {
      const firstMs = heat.weekly[ci].firstDayMs;
      if (!firstMs) return;
      const month = new Date(firstMs).getMonth();
      const prevFirstMs = ci > 0 ? heat.weekly[ci - 1].firstDayMs : 0;
      const prevMonth = prevFirstMs ? new Date(prevFirstMs).getMonth() : -1;
      if (month !== prevMonth && ci - lastShown >= 2) {
        shown[ci] = monthShortLabel(month, locale);
        lastShown = ci;
      }
    });
    return shown;
  })();

  // 热力图横向滚动：挂载/数据就绪（含缓存秒显）/粒度切换后默认停在最右端
  // （今天），并按位置同步两侧遮罩；后台刷新不改变 hasData 时不打断用户
  // 当前滚动位置
  const updateHeatScroll = useCallback(() => {
    const el = heatScrollRef.current;
    if (!el) return;
    setHeatCanLeft(el.scrollLeft > 4);
    setHeatCanRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 4);
  }, []);
  useEffect(() => {
    const el = heatScrollRef.current;
    if (el) {
      el.scrollLeft = el.scrollWidth;
      updateHeatScroll();
    }
  }, [heatGranularity, heatHasData, updateHeatScroll]);

  // ===== 用量趋势：按模型 × 按日 token 序列（by_model 桶聚合） =====
  const modelDaily = useMemo(() => {
    const perDay = new Map<string, Map<string, number>>();
    // key → 模型/来源元数据（同 model_id 不同 provider 时图例需加前缀区分；
    // agentId 供 provider 未登记时回退来源名）
    const names = new Map<
      string,
      { modelId: string; providerId: string; agentId: ReportAgentSourceId }
    >();
    if (!report) return { perDay, names };
    const startDay = startOfLocalDay(report.from_ms);
    const endDay = reportEndDayStart(report.to_ms);
    for (const agent of filteredAgents) {
      for (const point of agent.trend) {
        if (!point.by_model || point.by_model.length === 0) continue;
        const dayStart = labelToDayStart(
          point.label,
          report.from_ms,
          report.to_ms,
          report.bucket
        );
        if (dayStart == null || dayStart < startDay || dayStart > endDay) continue;
        const dayKey = localDateStr(dayStart);
        let dayMap = perDay.get(dayKey);
        if (!dayMap) {
          dayMap = new Map();
          perDay.set(dayKey, dayMap);
        }
        for (const model of point.by_model) {
          const key = model.provider_id + "|" + model.model_id;
          dayMap.set(key, (dayMap.get(key) ?? 0) + model.total_tokens);
          if (!names.has(key)) {
            names.set(key, {
              modelId: model.model_id,
              providerId: model.provider_id,
              agentId: agent.id,
            });
          }
        }
      }
    }
    return { perDay, names };
  }, [report, filteredAgents]);

  const reportDayCount = report
    ? localDaysBetween(startOfLocalDay(report.from_ms), reportEndDayStart(report.to_ms)) + 1
    : 0;
  // 范围不足 30 天时趋势图直接显示完整所选范围，不拿「近 7/30 天」
  // 固定窗口误标；更长范围才在 7 / 30 天末尾切片间切换。
  const trendWindowForRange =
    report && reportDayCount <= 30 ? Math.max(1, reportDayCount) : trendWindow;

  // 趋势图窗口：报告范围内最后 N 天（切换只影响本图表）
  const trendDays = useMemo(() => {
    if (!report) return [];
    const start = startOfLocalDay(report.from_ms);
    const end = reportEndDayStart(report.to_ms);
    const days: number[] = [];
    const cursor = new Date(start);
    while (cursor.getTime() <= end && days.length < 400) {
      days.push(cursor.getTime());
      cursor.setDate(cursor.getDate() + 1);
    }
    return days.slice(-trendWindowForRange);
  }, [report, trendWindowForRange]);

  // 系列：窗口内 token 总量 Top N + 「其他」（7 日 Top6 / 30 日 Top3，
  // 窄窗下 30 天 × 多系列会把柱压成不可读的细丝）
  const trendSeries = useMemo<TrendSeries[]>(() => {
    if (!report || trendDays.length === 0) return [];
    const totals = new Map<string, number>();
    for (const dayMs of trendDays) {
      const dayMap = modelDaily.perDay.get(localDateStr(dayMs));
      if (!dayMap) continue;
      for (const [key, tokens] of dayMap) {
        totals.set(key, (totals.get(key) ?? 0) + tokens);
      }
    }
    const maxSeries = trendWindowForRange <= 7 ? 6 : 3;
    const top = [...totals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxSeries);
    const topKeys = new Set(top.map(([key]) => key));
    let otherTokens = 0;
    for (const [key, tokens] of totals) {
      if (!topKeys.has(key)) otherTokens += tokens;
    }
    // 同一 model_id 来自多个来源（如 zai 与 codex 都用 GLM-5.3）时图例
    // 会重名——重复的模型名加 agent 品牌前缀区分（Z.ai GLM-5.3 / Codex GLM-5.3）。
    // 按**展示名**统计：展示名已去掉第三方 CLI 拼进 id 的 provider 配置名前缀
    // （zhipuai-coding-plan/glm-5.3-flash → glm-5.3-flash），不同完整 id 也可能
    // 折叠成同一个标签，那种情况同样要靠来源前缀区分。
    const dupModels = new Set<string>();
    {
      const labelCounts = new Map<string, number>();
      for (const [key] of top) {
        const modelId = modelDaily.names.get(key)?.modelId ?? key;
        const label = displayModelName(modelId);
        labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
      }
      for (const [label, count] of labelCounts) {
        if (count > 1) dupModels.add(label);
      }
    }
    const series: TrendSeries[] = top.map(([key, total], index) => {
      const meta = modelDaily.names.get(key);
      const modelLabel = meta ? displayModelName(meta.modelId) : key;
      const label =
        meta && dupModels.has(modelLabel)
          ? `${sourcePrefixOf(meta.agentId, meta.providerId)} ${modelLabel}`
          : modelLabel;
      return {
        key,
        label,
        colorCls: SERIES_CLASSES[index % SERIES_CLASSES.length],
        total,
      };
    });
    if (otherTokens > 0) {
      series.push({
        key: "__other__",
        label: t("report.trend.other"),
        colorCls: OTHER_SERIES_CLASS,
        total: otherTokens,
      });
    }
    return series;
  }, [report, trendDays, trendWindowForRange, modelDaily, t]);
  const topModelKeys = useMemo(
    () =>
      new Set(
        trendSeries.filter((s) => s.key !== "__other__").map((s) => s.key)
      ),
    [trendSeries]
  );

  // 按可见系列展开每日分组数据（勾选图例即时重算，不发请求）
  const trend = useMemo(() => {
    const visible = trendSeries.filter((s) => !hiddenSeries.has(s.key));
    const visibleKeys = new Set(visible.map((s) => s.key));
    const groups: TrendGroup[] = trendDays.map((dayMs) => {
      const dayMap = modelDaily.perDay.get(localDateStr(dayMs));
      const values: Record<string, number> = {};
      let total = 0;
      for (const s of trendSeries) {
        if (!visibleKeys.has(s.key)) continue;
        let value = 0;
        if (s.key === "__other__") {
          if (dayMap) {
            for (const [key, tokens] of dayMap) {
              if (!topModelKeys.has(key)) value += tokens;
            }
          }
        } else {
          value = dayMap?.get(s.key) ?? 0;
        }
        values[s.key] = value;
        total += value;
      }
      return { dayMs, key: localDateStr(dayMs), values, total };
    });
    const maxValue = Math.max(
      1,
      ...groups.flatMap((group) => Object.values(group.values))
    );
    return { groups, visible, maxValue };
  }, [trendDays, trendSeries, hiddenSeries, modelDaily, topModelKeys]);

  // 分享卡所需的按日序列（dayMs 升序）：热力图与活跃天数共用同一聚合口径
  const dailySeries = useMemo(() => {
    const out: {
      dayMs: number;
      tokens: number;
      requests: number;
      costCny: number;
      costUsd: number;
    }[] = [];
    for (const [key, totals] of dailyMap) {
      const dayMs = parseLocalDate(key);
      if (Number.isFinite(dayMs)) {
        out.push({
          dayMs,
          tokens: totals.tokens,
          requests: totals.requests,
          costCny: totals.costCny,
          costUsd: totals.costUsd,
        });
      }
    }
    return out.sort((a, b) => a.dayMs - b.dayMs);
  }, [dailyMap]);

  const toggleSeries = (key: string) => {
    setHiddenSeries((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const rangeBounds = reportRangeBounds();
  const rangeLabel = customRange
    ? formatRangeSummary(
        resolvedReportRange.fromMs,
        resolvedReportRange.toMs,
        locale
      )
    : t(REPORT_RANGE_LABEL_KEYS[reportRange]);
  const reportModels = useMemo(
    () =>
      includeModelTable ? reportModelRows(report, filteredAgents, pricing) : [],
    [includeModelTable, report, filteredAgents, pricing]
  );
  const selectedAgentName =
    agentScope === "all" ? undefined : REPORT_SOURCE_REGISTRY[agentScope].label;
  const scopedReport = useMemo(() => {
    if (!report) return null;
    const warnings = exportWarning ? [...report.warnings, exportWarning] : report.warnings;
    if (agentScope === "all") return exportWarning ? { ...report, warnings } : report;
    return {
      ...report,
      warnings,
      agents: filteredAgents,
      trend: mergeReportTrends(
        filteredAgents,
        report.bucket,
        report.from_ms,
        report.to_ms
      ),
    };
  }, [report, agentScope, filteredAgents, exportWarning]);

  /** 切换范围：同步使旧请求失效、清空旧范围数据并阻止旧分享/导出残留，
   *  再按新范围读取本机阶段缓存（若存在）并交给 load effect 直接查询。 */
  const changeRange = (
    nextRange: ReportRange,
    nextCustom: CustomRangeValue | null
  ) => {
    const next = resolveReportRange(nextRange, nextCustom);
    if (
      next.fromMs === resolvedReportRange.fromMs &&
      next.toMs === resolvedReportRange.toMs &&
      next.bucket === resolvedReportRange.bucket
    ) {
      // 同一日期区间（包括自定义恰好等于预设档）：只更新控制器的选中
      // 状态，不使在途请求失效、不清数据、不重入加载态。
      if (nextRange !== reportRange) setReportRange(nextRange);
      if (nextCustom !== customRange) setCustomRange(nextCustom);
      return;
    }
    loadReqId.current++;
    setReportRange(nextRange);
    setCustomRange(nextCustom);
    setStale(false);
    setRemoteDegraded(false);
    setError(null);
    setDoneFlash(null);
    setShareOpen(false);
    setHiddenSeries(new Set());
    setTrendWindow(7);
    setLocalLoading(true);
    setSyncing(deviceFilter !== "local");
    const entry = reportCacheWritable(deviceFilter)
      ? readReportCache(reportCacheScope(next.fromMs, next.toMs, next.bucket))
      : null;
    if (entry) {
      setReport(
        assembleReport({
          fromMs: entry.from_ms,
          toMs: entry.to_ms,
          bucket: entry.bucket,
          pricing,
          t,
          local: localResultsFromEntry(entry),
          remote: null,
        }).data
      );
      setStale(true);
    } else {
      setReport(null);
    }
  };

  // 导出 Markdown（useMemo：不随无关渲染重复生成全文；当前已加载范围）
  const markdown = useMemo(
    () => localLoading || syncing ? "" : buildMarkdown(scopedReport, currency, pricing, t, locale),
    [localLoading, syncing, scopedReport, currency, pricing, t, locale]
  );
  // 文件名拼入实际数据范围（以已加载 report 为准；加载中退当前所选范围）
  const rangeFromMs = report?.from_ms ?? resolvedReportRange.fromMs;
  const rangeToMs = report?.to_ms ?? resolvedReportRange.toMs;
  const rangeText = reportRangeText(rangeFromMs, rangeToMs);
  const filename = t("report.file.custom") + rangeText + ".md";

  const handleCopy = async () => {
    try {
      await writeText(markdown);
      setDoneFlash(t("report.copied"));
      setTimeout(() => setDoneFlash(null), 1800);
    } catch (e) {
      setError(shortError(e));
    }
  };

  const handleSave = async () => {
    setError(null);
    try {
      await saveReport(markdown, filename);
      setDoneFlash(t("report.savedOpened"));
      setTimeout(() => setDoneFlash(null), 1800);
    } catch (e) {
      setError(shortError(e));
    }
  };

  const cacheComparisonKeyMatches =
    cacheComparisonState?.key === cacheComparisonKey;
  const cacheComparisonActive =
    showRangePicker &&
    comparisonUsesLocal &&
    comparisonPeriod !== null &&
    allowedComparisonSources.length > 0;
  const cacheComparisonWaiting =
    comparisonUsesLocal && (loadedPricing == null || localLoading);
  const cacheComparisonData =
    cacheComparisonActive &&
    cacheComparisonKeyMatches &&
    !cacheComparisonWaiting &&
    !cacheComparisonState?.error
      ? cacheComparisonState?.data ?? null
      : null;
  const cacheComparisonLoading =
    showRangePicker &&
    cacheComparisonActive &&
    (cacheComparisonWaiting ||
      !cacheComparisonKeyMatches ||
      cacheComparisonState?.loading === true);
  const cacheComparisonError =
    showRangePicker &&
    cacheComparisonActive &&
    cacheComparisonKeyMatches &&
    !cacheComparisonWaiting &&
    cacheComparisonState?.error === true;
  const reportAgentIds = report ? report.agents.map((agent) => agent.id) : [];
  const remoteDeviceOptions = selectableRemoteDevices(remoteDevices, syncConfig?.device_id).map(
    (device) => ({
      value: device.device_id,
      label: t("common.deviceOption", {
        name: device.device_name,
        id: device.device_id.slice(0, 6),
      }),
    }),
  );
  if (specificDeviceSelected && !remoteDeviceOptions.some((option) => option.value === deviceFilter)) {
    remoteDeviceOptions.push({ value: deviceFilter, label: t("report.unavailableDeviceOption") });
  }
  const cacheComparisonCard = showRangePicker ? (
    <ReportCacheComparison
      data={cacheComparisonData}
      loading={cacheComparisonLoading}
      error={cacheComparisonError}
      agentVisibility={agentVisibility}
      agentScope={agentScope}
      reportAgentIds={reportAgentIds}
      agentMeta={REPORT_CACHE_COMPARISON_META}
      deviceUnavailable={!comparisonUsesLocal}
      scopeNote={t(comparisonUsesLocal ? "report.cacheCompare.localScope" : "report.cacheCompare.localScopeRemote")}
      period={comparisonPeriod}
    />
  ) : null;
  const requestOutcomesCard = showRangePicker ? (
    <ReportRequestOutcomes
      data={cacheComparisonData}
      loading={cacheComparisonLoading}
      error={cacheComparisonError}
      agentVisibility={agentVisibility}
      agentScope={agentScope}
      reportAgentIds={reportAgentIds}
      agentMeta={REPORT_CACHE_COMPARISON_META}
      deviceUnavailable={!comparisonUsesLocal}
      scopeNote={t(comparisonUsesLocal ? "report.cacheCompare.localScope" : "report.cacheCompare.localScopeRemote")}
      period={comparisonPeriod}
      currency={currency}
    />
  ) : null;

  return (
    <div className="report-scope flex-1 min-h-0 flex flex-col">
      {/* 工具区：时间范围（主窗口）+ 设备筛选 + 分享/刷新；其他宿主不传
          showRangePicker 时保留默认 90 天口径。
          backdrop-blur 会创建独立层叠上下文，工具区整体置于报告内容之上，
          让设备和日期弹层盖住滚动区里的卡片。 */}
      <div className="relative z-30 px-3 pt-2.5 pb-2 border-b border-slate-900/8 shrink-0 bg-[rgb(var(--panel-bg)/0.92)] backdrop-blur-sm">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 flex-1 min-w-0 flex-wrap">
            <DropdownMenu
              className="flex-1 min-w-0"
              title={t("stats.deviceFilter")}
              ariaLabel={t("stats.deviceFilter")}
              options={[
                { value: "all", label: t("report.allDevices") },
                {
                  value: "local",
                  label: syncConfig?.device_name
                    ? t("stats.deviceLocalName", { name: syncConfig.device_name })
                    : t("stats.deviceLocal"),
                },
                ...remoteDeviceOptions,
              ]}
              value={deviceFilter}
              onChange={(next) => {
                if (next === deviceFilter) return;
                // 立即移除上一范围的展示，并使在途响应失效。
                loadReqId.current++;
                setReport(null);
                setStale(false);
                setError(null);
                setRemoteDegraded(false);
                setDeviceFilter(next);
              }}
            />
            {showRangePicker && (
              <CustomRangeMenu
                value={customRange}
                onChange={(next) => changeRange(reportRange, next)}
                minMs={rangeBounds.minMs}
                maxMs={rangeBounds.maxMs}
                triggerLabel={rangeLabel}
                ariaLabel={t("dashboard.overview.rangeLabel")}
                presets={REPORT_RANGES.map((preset) => ({
                  label: t(REPORT_RANGE_LABEL_KEYS[preset]),
                  active: customRange == null && reportRange === preset,
                  onClick: () => changeRange(preset, null),
                }))}
              />
            )}
          </div>
          <div className="flex items-center gap-0.5 shrink-0">
            {showRangePicker && (
              <ReportWeeklyReport
                agentVisibility={agentVisibility}
                agentScope={agentScope}
                currency={currency}
                ready={loadedPricing != null && !localLoading}
                refreshToken={cacheComparisonRefresh}
                pricingKey={comparisonPricingKey}
              />
            )}
            <button
              onClick={() => setShareOpen(true)}
              disabled={!report || localLoading || syncing}
              className="toolbar-btn"
              title={t("share.button")}
              aria-label={t("share.button")}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinejoin="round"
                className="h-3 w-3"
                aria-hidden
              >
                <path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2L12 3z" />
              </svg>
            </button>
            <button
              onClick={() => {
                setCacheComparisonRefresh((value) => value + 1);
                void load();
              }}
              disabled={localLoading || syncing}
              className="toolbar-btn"
              title={t("report.refresh")}
              aria-label={t("report.refresh")}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`h-3 w-3 ${localLoading ? "animate-spin" : ""}`}
                aria-hidden
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      <UsageRetryFeedback className="px-3 pt-2" filter={agentScope} label={reportAgentLabel}
        results={retryResults?.reqId === loadReqId.current ? retryResults.results : undefined}
        pending={retryFrame?.reqId === loadReqId.current ? retryFrame.ids : []} />
      {(error || (report?.warnings.length ?? 0) > 0) && (
        <div className="px-3 pt-2 space-y-1">
          {error && <AlertBanner>{error}
            {!report && retryFailed && (
              <UsageRetryButton retry={retryFailed} filter="all" ids={REPORT_AGENT_IDS} label={reportAgentLabel} className="ml-2" />
            )}
          </AlertBanner>}
          {report?.warnings.length ? (
            <AlertBanner type="warning">
              {report.warnings.join(locale === "zh" ? "；" : "; ")}
            </AlertBanner>
          ) : null}
        </div>
      )}
      {syncing && !retryFailed && !!retries.length && (
        <div className="px-3 pt-2">
          <div className="db-hintbar" role="status">
            {t("common.retryingUsage", { name: retries.map(id => REPORT_SOURCE_REGISTRY[id].label).join(" · ") })}
          </div>
        </div>
      )}
      {remoteDegraded && (!syncing || retryFailed) && !error && (agentScope === "all" || failedCloud.length > 0 ||
        evidenceRows.some(row => row.incomplete) || (!report?.evidence && selectedSource)) && (
        <div className="px-3 pt-2">
          <div className="db-hintbar" role="status">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
              {issues.length
                ? usageIssueText(t, issues.filter(source => !retries.includes(source.id)))
                : t("dashboard.overview.remoteDegraded")}
              {!!issues.length && retryFailed && (
                <UsageRetryButton retry={retryFailed} filter={agentScope} ids={REPORT_AGENT_IDS} label={reportAgentLabel}
                  incomplete={issues.some(row => row.incomplete)} />
              )}
            </div>
          </div>
        </div>
      )}

      <PageBody className="pb-3">
        {report === null && (localLoading || syncing) ? (
          <LoadingState
            text={
              localLoading
                ? t("report.loadingLocal")
                : t("report.loadingRemote")
            }
          />
        ) : error && report === null ? null : !report || report.agents.length === 0 ? (
          report?.warnings.length ? null : (
            <div className="page-stack">
              {cacheComparisonCard}
              {requestOutcomesCard}
              <SectionCard className="report-card">
                <div className="py-6 text-center">
                  <div className="text-sm text-slate-800/80">{t("report.emptyTitle")}</div>
                  <div className="text-[10px] report-sub leading-relaxed mt-1.5">{t("report.emptyHint")}</div>
                </div>
              </SectionCard>
            </div>
          )
        ) : (
          <div className="page-stack">
            {/* 分项加载提示：固定高度占位，状态出现/消失不引起下方内容跳动 */}
            <div className="min-h-[14px] flex items-center gap-2.5 flex-wrap text-[9px] report-status">
              {stale && <span>{t("report.cachedHint")}</span>}
              {localLoading && <span role="status">{preview
                ? t("common.loadingUsage", { name: preview.pending.map(id => REPORT_SOURCE_REGISTRY[id].label).join(" · ") })
                : t("report.loadingLocal")}</span>}
              {syncing && !localLoading && (
                <span className="flex items-center gap-1">
                  <span className="inline-block w-1 h-1 rounded-full bg-sky-500 animate-pulse" />
                  {t("report.loadingRemote")}
                  {preview?.remote && <span role="status">{preview.pending
                    .filter(id => !retries.includes(id) && (agentScope === "all" || agentScope === id))
                    .map(id => REPORT_SOURCE_REGISTRY[id].label).join(" · ")}</span>}
                </span>
              )}
            </div>

            {showRangePicker && (
              <UsageSources
                key={JSON.stringify([report.from_ms, report.evidence?.toMs, agentScope, deviceFilter, syncing, localLoading, loadReqId.current])}
                identity={remoteDeviceListIdentity(syncConfig)}
                total={kpi} rows={evidenceRows} from={report.from_ms} to={report.evidence?.toMs ?? report.to_ms}
                source={selectedSource} lastSyncAt={syncConfig?.last_sync_at}
                scope={specificDeviceSelected ? "device" : deviceFilter === "local" || !syncEnabled ||
                  (selectedMeta && !selectedSource) ? "local" : "all"}
                busy={syncing || localLoading} stale={stale || !!error}
                partial={!!report.warnings.length || !!issues.length || (remoteDegraded && (agentScope === "all" || !report.evidence)) ||
                  (deviceFilter !== "local" && syncEnabled && !report.evidence)}
                failed={failedCloud} reload={() => void load()}
              />
            )}
            {/* Agent 筛选行：仅列出实际有数据的 agent（0/1 个时筛选无意义隐藏）；
                纯前端过滤（useMemo），切换不发请求 */}
            {activeReportAgents.length > 1 && (
              <div className="flex items-center gap-0.5 flex-nowrap overflow-x-auto">
                <button
                  onClick={() => setAgentScope("all")}
                  aria-pressed={agentScope === "all"}
                  className={`shrink-0 px-1.5 py-0.5 rounded-full text-[9px] font-medium transition-all duration-150 ${
                    agentScope === "all"
                      ? "pill-active"
                      : "report-pill hover:text-slate-800 hover:bg-slate-900/5"
                  }`}
                >
                  {t("report.filter.all")}
                </button>
                {activeReportAgents.map((id) => {
                  const active = agentScope === id;
                  return (
                    <button
                      key={id}
                      onClick={() => setAgentScope(id)}
                      aria-pressed={active}
                      className={`shrink-0 flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[9px] font-medium transition-all duration-150 ${
                        active
                          ? "pill-active"
                          : "report-pill hover:text-slate-800 hover:bg-slate-900/5"
                      }`}
                    >
                      <BrandIcon
                        brand={REPORT_SOURCE_REGISTRY[id].brand}
                        className="h-2.5 w-2.5 shrink-0"
                        style={{ color: AGENT_COLOR[id] }}
                      />
                      {REPORT_SOURCE_REGISTRY[id].label}
                    </button>
                  );
                })}
              </div>
            )}

            {/* KPI 行：总消耗 Token / 总花费 / 总请求数 / 活跃天数（值加 title 展示完整值） */}
            <div className="grid grid-cols-4 gap-1.5">
              <KpiCard
                value={formatTokensParts(kpi.tokens, locale).num}
                unit={formatTokensParts(kpi.tokens, locale).unit}
                title={kpi.tokens.toLocaleString()}
                label={t("report.kpi.tokens")}
              />
              <KpiCard
                value={formatCost(
                  currency === "cny" ? kpi.costCny : kpi.costUsd,
                  currency
                )}
                title={formatCost(
                  currency === "cny" ? kpi.costCny : kpi.costUsd,
                  currency
                )}
                label={t("report.kpi.cost")}
              />
              <KpiCard
                value={formatCountLocale(kpi.requests, locale)}
                title={kpi.requests.toLocaleString()}
                label={t("report.kpi.requests")}
              />
              <KpiCard
                value={String(kpi.activeDays)}
                title={String(kpi.activeDays)}
                label={t("report.kpi.activeDays")}
              />
            </div>

            {/* 缓存命中率对比（仅主窗口；独立轻量只读汇总，不进导出/分享数据） */}
            {cacheComparisonCard}
            {requestOutcomesCard}

            {/* 活跃度汇总条：五项布局，1px 竖分隔线
                （首项为日均请求：累计 Token 与上方 KPI 的总消耗重复） */}
            <SectionCard className="report-card" title={t("report.activity")}>
              <div className="flex items-stretch">
                {[
                  {
                    label: t("report.act.dailyRequests"),
                    num: formatDailyRequests(activity.dailyRequests, locale),
                    unit: undefined,
                    tip: undefined,
                    info: false,
                  },
                  {
                    label: t("report.act.peakDay"),
                    num: formatTokensParts(activity.peak?.tokens ?? 0, locale)
                      .num,
                    unit: formatTokensParts(activity.peak?.tokens ?? 0, locale)
                      .unit,
                    tip: activity.peak
                      ? t("report.act.peakTip") +
                        " · " +
                        formatHeatDate(parseLocalDate(activity.peak.key), locale)
                      : undefined,
                    info: true,
                  },
                  {
                    label: t("report.act.dailyAvg"),
                    num: formatTokensParts(activity.dailyAvg, locale).num,
                    unit: formatTokensParts(activity.dailyAvg, locale).unit,
                    tip: undefined,
                    info: false,
                  },
                  {
                    label: t("report.act.streakCurrent"),
                    num: String(activity.current),
                    unit: t("report.act.daysUnit"),
                    tip: undefined,
                    info: false,
                  },
                  {
                    label: t("report.act.streakLongest"),
                    num: String(activity.longest),
                    unit: t("report.act.daysUnit"),
                    tip: undefined,
                    info: false,
                  },
                ].map((item, index) => (
                  <div
                    key={item.label}
                    title={item.tip}
                    className={`flex-1 min-w-0 text-center py-0.5 px-0.5 ${
                      index > 0 ? "border-l border-slate-900/8" : ""
                    }`}
                  >
                    <div className="flex items-baseline justify-center gap-px min-w-0">
                      <span className="num text-[13px] font-semibold text-slate-900/85 truncate">
                        {item.num}
                      </span>
                      {item.unit && (
                        <span className="num text-[10px] font-medium text-slate-900/60 shrink-0">
                          {item.unit}
                        </span>
                      )}
                      {item.info && (
                        <svg
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          className="h-2 w-2 shrink-0 report-sub"
                          aria-hidden
                        >
                          <circle cx="12" cy="12" r="9" />
                          <path strokeLinecap="round" d="M12 11v5M12 7.8v.2" />
                        </svg>
                      )}
                    </div>
                    <div className="text-[9px] report-sub mt-0.5 truncate">
                      {item.label}
                    </div>
                  </div>
                ))}
              </div>
            </SectionCard>

            {/* Token 活动热力图：列覆盖当前报告范围（列=周、行=周一~周日），
                窄窗横向滚动、默认停在最右侧；每日/每周/累计三档粒度 */}
            <SectionCard
              className="report-card"
              title={t("report.tokenActivity")}
              action={
                <div className="flex items-center gap-1.5">
                  {/* 热力图列与数据只覆盖当前所选范围——明示范围口径 */}
                  <span className="text-[10px] report-dim whitespace-nowrap">
                    {t("report.heat.window")} · {rangeLabel}
                  </span>
                  <Segmented<"day" | "week" | "cum">
                    options={[
                      { key: "day", label: t("report.heat.daily") },
                      { key: "week", label: t("report.heat.weekly") },
                      { key: "cum", label: t("report.heat.cum") },
                    ]}
                    value={heatGranularity}
                    onChange={setHeatGranularity}
                  />
                </div>
              }
            >
              {!heat || !heat.hasData ? (
                <div className="text-[10px] report-sub py-5 text-center">
                  {t("report.heat.empty")}
                </div>
              ) : (
                <>
                  {/* 横向滚动（隐藏滚动条），格网 + 月份轴一起滚；两侧渐隐
                      遮罩按滚动位置条件渲染（滚到边即消失，不盖真实格子） */}
                  <div className="relative">
                    <div
                      ref={heatScrollRef}
                      className="hide-scrollbar overflow-x-auto"
                      onScroll={updateHeatScroll}
                    >
                      <div className="w-max pr-2">
                        {/* 14px 小方格细密网格（53 列 ≈ 900px，初始视口
                            停在今天） */}
                        <div className="flex gap-[3px]">
                          {heat.columns.map((column, ci) => (
                            <div
                              key={column.startMs}
                              className="w-[14px] flex flex-col gap-[3px]"
                            >
                              {column.cells.map((cell, ri) => {
                                if (!cell) {
                                  return (
                                    <div
                                      key={ri}
                                      className="w-[14px] h-[14px]"
                                    />
                                  );
                                }
                                // 每周=列内合计统一分档；累计=一年窗口起始到该日的累计值
                                const weekly = heatGranularity === "week";
                                const view = weekly
                                  ? heat.weekly[ci]
                                  : heatGranularity === "cum"
                                    ? heat.cum.get(cell.key)!
                                    : cell;
                                const line1 = weekly
                                  ? t("report.heat.tooltipWeek", {
                                      date: formatHeatDate(
                                        heat.weekly[ci].firstDayMs,
                                        locale
                                      ),
                                    })
                                  : heatGranularity === "cum"
                                    ? t("report.heat.tooltipCum", {
                                        date: formatHeatDate(cell.dayMs, locale),
                                      })
                                    : formatHeatDate(cell.dayMs, locale);
                                return (
                                  <HeatCell
                                    key={cell.key}
                                    level={heatLevel(view.tokens, heat.max)}
                                    tokens={view.tokens}
                                    requests={view.requests}
                                    line1={line1}
                                    rowIndex={ri}
                                    scrollElRef={heatScrollRef}
                                  />
                                );
                              })}
                            </div>
                          ))}
                        </div>
                        {/* 底部月份轴：随列横向滚动，标签锚在月份首列内左侧 */}
                        <div className="flex gap-[3px] mt-1">
                          {heat.columns.map((column, ci) => (
                            <div
                              key={column.startMs}
                              className="w-[14px] text-[8px] num report-dim whitespace-nowrap text-left"
                            >
                              {monthLabels[ci] ?? ""}
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                    {/* 两侧渐隐遮罩：仅对应方向仍有可滚动内容时显示 */}
                    {heatCanLeft && (
                      <div className="heat-fade-left pointer-events-none absolute inset-y-0 left-0 w-4" />
                    )}
                    {heatCanRight && (
                      <div className="heat-fade-right pointer-events-none absolute inset-y-0 right-0 w-4" />
                    )}
                  </div>
                  <div className="flex items-center justify-end gap-1 mt-1.5 text-[9px] report-dim">
                    <span>{t("report.heat.less")}</span>
                    {[0, 1, 2, 3, 4].map((level) => (
                      <span
                        key={level}
                        className={`w-2 h-2 rounded-[2px] heat-level-${level} ${
                          level === 0 ? "heat-legend-empty" : ""
                        }`}
                      />
                    ))}
                    <span>{t("report.heat.more")}</span>
                  </div>
                </>
              )}
            </SectionCard>

            {/* 用量趋势：按天分组柱状图（每模型一柱）+ 可勾选图例（内联汇总值）；
                窗口档位在全量数据的末尾切片（近 7 / 30 天切换只影响本图表） */}
            <SectionCard
              className="report-card"
              title={t("common.usageTrend")}
              action={
                report && reportDayCount <= 30 ? (
                  <span className="text-[10px] report-dim whitespace-nowrap">
                    {rangeLabel}
                  </span>
                ) : (
                  <Segmented<number>
                    options={[
                      { key: 7, label: t("report.trend.days7") },
                      { key: 30, label: t("report.trend.days30") },
                    ]}
                    value={trendWindow}
                    onChange={setTrendWindow}
                  />
                )
              }
            >
              {trendSeries.length === 0 ? (
                <div className="text-[10px] report-sub py-5 text-center">
                  {modelDaily.perDay.size === 0 && kpi.tokens <= 0
                    ? t("report.noTrend")
                    : t("report.trend.noDaily")}
                </div>
              ) : trend.visible.length === 0 ? (
                /* 全部系列被取消勾选：给提示而不是留一块空白图区 */
                <div className="text-[10px] report-sub py-5 text-center">
                  {t("report.trend.allHidden")}
                </div>
              ) : (
                <>
                  <TrendGroupChart
                    groups={trend.groups}
                    series={trend.visible}
                    maxValue={trend.maxValue}
                    locale={locale}
                  />
                  <div className="flex flex-wrap gap-x-2.5 gap-y-1 mt-2">
                    {trendSeries.map((s) => {
                      const on = !hiddenSeries.has(s.key);
                      return (
                        <button
                          key={s.key}
                          onClick={() => toggleSeries(s.key)}
                          title={s.label}
                          role="checkbox"
                          aria-checked={on}
                          className={`flex items-center gap-1 text-[9px] min-w-0 report-sub ${
                            on ? "" : "opacity-75"
                          }`}
                        >
                          <span
                            className={`w-2 h-2 rounded-[3px] shrink-0 ${s.colorCls} ${
                              on ? "" : "opacity-30"
                            }`}
                          />
                          <span className="truncate">{s.label}</span>
                          <span className="num shrink-0">
                            : {formatTokensLocale(s.total, locale)} Token
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </SectionCard>

            {/* 模型用量表：复用总览 ModelTable / buildModelRows 的聚合与
                展示口径；frame 使用独立报告的 report.models 状态，折叠
                与展开全部不会改总览页 overview.models 的布局偏好。 */}
            {includeModelTable && (
              <div className="report-model-wrap">
                <ModelTable
                  rows={reportModels}
                  currency={currency}
                  rangeLabel={rangeLabel}
                  agentName={selectedAgentName}
                  frame={REPORT_MODEL_FRAME}
                />
              </div>
            )}

            {report.notes.map((note) => (
              <div
                key={note}
                className="text-[9px] report-sub leading-relaxed"
              >
                {note}
              </div>
            ))}
          </div>
        )}

        {/* 导出栏：随文档流渲染在滚动内容末尾（不用 PageShell 的固定底栏
            插槽）——滚动中间态不再被栏上缘横切内容；滚动到底时导出栏自然
            出现在趋势卡下方，无任何穿层遮挡 */}
        <div className="mt-2 pt-2 border-t border-slate-900/8 flex items-center justify-between gap-2 text-[10px]">
          <span className="report-footer-text truncate">{doneFlash || filename}</span>
          <div className="flex gap-1.5 shrink-0">
            <BtnSecondary onClick={handleCopy} disabled={!report || localLoading || syncing}>{t("report.copy")}</BtnSecondary>
            <BtnPrimary onClick={handleSave} disabled={!report || localLoading || syncing}>{t("common.save")}</BtnPrimary>
          </div>
        </div>
      </PageBody>

      {/* 生成分享卡片弹层：复用报告页已加载数据（不再自行拉取数据源） */}
      {shareOpen && report && scopedReport && (
        <ShareCardModal
          onClose={() => setShareOpen(false)}
          pricing={pricing}
          report={{
            warnings: scopedReport.warnings,
            fromMs: report.from_ms,
            toMs: report.to_ms,
            bucket: report.bucket,
            fxRate: report.fxRate,
            currency,
            agents: scopedReport.agents,
            daily: dailySeries,
          }}
        />
      )}
    </div>
  );
}

/** 热力图列 tooltip 水平对齐：首尾两列内收避免浮层溢出卡片。 */
function heatAlign(columnIndex: number, columnCount: number): "start" | "center" | "end" {
  if (columnIndex < 2) return "start";
  if (columnIndex >= columnCount - 2) return "end";
  return "center";
}

/** KPI 指标卡：大号粗体数值 + 小一档半透明的单位 + 下方小号灰字标签
 *  （title 悬浮展示完整值，窄窗内紧凑数值截断时不丢信息）。 */
function KpiCard({
  value,
  unit = "",
  label,
  title,
}: {
  value: string;
  unit?: string;
  label: string;
  title?: string;
}) {
  return (
    <div
      className="report-card px-1.5 py-2.5 text-center min-w-0"
      title={title}
    >
      <div className="flex items-baseline justify-center gap-px leading-none min-w-0">
        <span className="num text-[15px] font-bold text-slate-900/90 truncate">
          {value}
        </span>
        {unit && (
          <span className="num text-[12px] font-semibold text-slate-900/60 shrink-0">
            {unit}
          </span>
        )}
      </div>
      <div className="text-[9px] report-sub mt-1.5 truncate">{label}</div>
    </div>
  );
}

/** 胶囊分段控件：亮色 sky 实底白字、暗色白色磨砂（.pill-active 双主题），
 *  支持 disabled 档位（如范围不足 30 天时禁「近 30 日」）。 */
function Segmented<T extends string | number>({
  options,
  value,
  onChange,
}: {
  options: { key: T; label: string; disabled?: boolean }[];
  value: T;
  onChange: (next: T) => void;
}) {
  return (
    <div className="flex gap-0.5 p-0.5 rounded-full bg-slate-900/4 shrink-0">
      {options.map((option) => (
        <button
          key={String(option.key)}
          onClick={() => onChange(option.key)}
          disabled={option.disabled}
          aria-pressed={value === option.key}
          className={`px-2 py-0.5 rounded-full text-[9px] font-medium transition-all duration-150 whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
            value === option.key
              ? "pill-active"
              : "report-pill hover:text-slate-800"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** 热力图单元格：固定 14px 小方格、圆角 3px（细密数据格，与 ZCode 一致，
 *  不随卡片宽度拉伸）；分档色走 .heat-level-0~4 主题类；hover 深色气泡
 *  （紧凑两行；行在上半部时向下弹、下半部向上弹；水平方向按锚点在滚动
 *  容器可视区的左右半决定展开方向——右半向左展开、左半向右展开，跟随
 *  滚动位置，保证任何格子 hover 气泡都不越卡片边缘）。 */
function HeatCell({
  level,
  line1,
  tokens,
  requests,
  rowIndex,
  scrollElRef,
}: {
  level: number;
  line1: string;
  tokens: number;
  requests: number;
  /** 行号（0=周一 … 6=周日），决定 tooltip 垂直弹出方向 */
  rowIndex: number;
  /** 横向滚动容器 ref：测量可视区中线用 */
  scrollElRef: RefObject<HTMLDivElement | null>;
}) {
  const { t, locale } = useI18n();
  const [hover, setHover] = useState(false);
  // 第 1-3 行向下弹，第 4-7 行向上弹
  const flipDown = rowIndex <= 2;
  // 锚点在可视区右半 → 气泡向左展开（右缘贴格子右缘）
  const [flipLeft, setFlipLeft] = useState(false);
  const handleEnter = (event: ReactMouseEvent<HTMLDivElement>) => {
    const wrap = scrollElRef.current;
    if (wrap) {
      const cellRect = event.currentTarget.getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      const cellCenterX = cellRect.left + cellRect.width / 2;
      const viewMidX = wrapRect.left + wrapRect.width / 2;
      setFlipLeft(cellCenterX > viewMidX);
    }
    setHover(true);
  };
  return (
    <div
      className="relative w-[14px] h-[14px]"
      onMouseEnter={handleEnter}
      onMouseLeave={() => setHover(false)}
    >
      <div
        className={`h-full w-full rounded-[3px] heat-level-${level} ${
          hover ? "ring-1 ring-slate-900/30" : ""
        }`}
      />
      {hover && (
        <div
          className={`absolute z-20 whitespace-nowrap rounded-lg bg-[rgba(10,12,20,0.88)] px-1.5 py-1 text-[10px] leading-tight text-[#e5eaf0] pointer-events-none shadow-lg ${
            flipLeft ? "right-0" : "left-0"
          } ${flipDown ? "top-full mt-1" : "bottom-full mb-1"}`}
        >
          <div className="num font-medium">{line1}</div>
          <div className="num opacity-75">
            {t("report.heat.tooltipLine", {
              tokens: formatTokensLocale(tokens, locale),
              n: requests,
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/** 用量趋势分组柱状图：按天分组、每天并列多柱（每系列一柱），纯 CSS 实现。
 *  X 轴日期标签用 M/D 短格式（7 日逐日标，30 日隔约 5 日，首中尾恒显）。 */
function TrendGroupChart({
  groups,
  series,
  maxValue,
  locale,
}: {
  groups: TrendGroup[];
  series: TrendSeries[];
  maxValue: number;
  locale: Locale;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const n = groups.length;
  // 标签步长：目标约显示 6~8 个标签，避免文字重叠。
  const labelStep = n <= 8 ? 1 : Math.max(2, Math.ceil(n / 7));
  return (
    <div>
      <div className="flex items-end gap-px h-24">
        {groups.map((group, gi) => {
          const isHover = hoverIdx === gi;
          const align = heatAlign(gi, n);
          return (
            <div
              key={group.key}
              className="flex-1 h-full flex items-end justify-center gap-px min-w-0 relative"
              onMouseEnter={() => setHoverIdx(gi)}
              onMouseLeave={() => setHoverIdx(null)}
            >
              {isHover && (
                <div
                  className={`absolute top-0 z-20 whitespace-nowrap rounded-lg bg-[rgba(10,12,20,0.88)] px-1.5 py-1 text-[10px] leading-tight text-[#e5eaf0] pointer-events-none shadow-lg ${
                    align === "start"
                      ? "left-0"
                      : align === "end"
                        ? "right-0"
                        : "left-1/2 -translate-x-1/2"
                  }`}
                >
                  <div className="num font-medium">
                    {formatHeatDate(group.dayMs, locale)}
                  </div>
                  <div className="num">
                    {formatTokensLocale(group.total, locale)} Token
                  </div>
                  {series.map((s) => (
                    <div
                      key={s.key}
                      className="num opacity-75 flex items-center gap-1"
                    >
                      <span
                        className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${s.colorCls}`}
                      />
                      <span className="truncate max-w-[110px]">{s.label}</span>
                      <span>
                        {formatTokensLocale(group.values[s.key] ?? 0, locale)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {series.map((s) => {
                const value = group.values[s.key] ?? 0;
                const h = maxValue > 0 ? (value / maxValue) * 100 : 0;
                return (
                  <div
                    key={s.key}
                    className={`flex-1 min-w-px rounded-t-[2px] transition-all duration-300 ${s.colorCls}`}
                    style={{
                      height: `${Math.max(h, value > 0 ? 3 : 0)}%`,
                      maxWidth: n <= 8 ? "12px" : undefined,
                      opacity: isHover ? 1 : 0.88,
                    }}
                  />
                );
              })}
            </div>
          );
        })}
      </div>
      {/* X 轴日期标签：M/D 短格式，隔步显示，首尾恒显 */}
      <div className="flex gap-px mt-1">
        {groups.map((group, gi) => {
          const isFirst = gi === 0;
          const isLast = gi === n - 1;
          const farFromLast = n - 1 - gi >= Math.max(1, Math.ceil(labelStep / 2));
          const showLabel =
            isFirst || isLast || (gi % labelStep === 0 && farFromLast);
          // "YYYY-MM-DD" → "M/D"（去前导零，跟随数字习惯的本地化短格式）
          const [, mm, dd] = group.key.split("-");
          return (
            <span
              key={group.key}
              className={`flex-1 text-[8px] num min-w-0 whitespace-nowrap text-center ${
                isLast ? "text-sky-600 font-medium" : "report-dim"
              } ${showLabel ? "" : "invisible"}`}
            >
              {Number(mm)}/{Number(dd)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/** 报告范围内按模型切片聚合的 TOP 行（导出 Markdown 与分享卡共用；
 *  agents.trend 为查询口径，可能大于报告范围，必须逐点切片）。
 *  无有效价格的模型 cost 为 null（展示侧不标注花费）。 */
export interface RangeModelRow {
  agentId: ReportAgentSourceId;
  agentLabel: string;
  modelId: string;
  tokens: number;
  cost: number | null;
}

export function rangeModelRows(
  data: ShareReportData,
  pricing: PricingConfig,
  currency: Currency,
  limit: number
): RangeModelRow[] {
  const perModel = new Map<
    string,
    {
      agentId: ReportAgentSourceId;
      modelId: string;
      tokens: number;
      input: number;
      output: number;
      cacheRead: number;
      cursorUsd?: number;
    }
  >();
  for (const agent of data.agents) {
    for (const point of agent.trend) {
      const day = labelToDayStart(
        point.label,
        data.fromMs,
        data.toMs,
        data.bucket
      );
      if (day == null) continue;
      for (const m of point.by_model ?? []) {
        const key = m.provider_id + "|" + m.model_id;
        const existing = perModel.get(key);
        const cursorUsd = agent.id === "cursor" ? m.cost_usd : undefined;
        if (existing) {
          if (cursorUsd != null) existing.cursorUsd = (existing.cursorUsd ?? 0) + cursorUsd;
          existing.tokens += m.total_tokens;
          existing.input += m.input_tokens ?? 0;
          existing.output += m.output_tokens ?? 0;
          existing.cacheRead += m.cache_read_tokens ?? 0;
        } else {
          perModel.set(key, {
            cursorUsd,
            agentId: agent.id,
            modelId: m.model_id,
            tokens: m.total_tokens,
            input: m.input_tokens ?? 0,
            output: m.output_tokens ?? 0,
            cacheRead: m.cache_read_tokens ?? 0,
          });
        }
      }
    }
  }
  return [...perModel.values()]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, limit)
    .map((m) => {
      // Cursor reports the event cost. Applying a separate model tariff can disagree with the total.
      let cost: number | null = null;
      if (m.cursorUsd != null) {
        cost = m.cursorUsd * (currency === "cny" ? data.fxRate : 1);
      } else if (m.tokens > 0 && hasPositivePrice(m.modelId, pricing)) {
        cost = modelCost(m.modelId, m.input, m.output, m.cacheRead, pricing, currency, data.fxRate);
      }
      return {
        agentId: m.agentId,
        agentLabel: REPORT_SOURCE_REGISTRY[m.agentId].label,
        modelId: m.modelId,
        tokens: m.tokens,
        cost,
      };
    });
}

/** 报告范围内按 agent 切片聚合的用量行（分享卡 Agent 分布横条用）。 */
export interface RangeAgentRow {
  id: ReportAgentSourceId;
  name: string;
  color: string;
  tokens: number;
  /** 占报告范围 token 总量的比例 0~1 */
  share: number;
}

export function rangeAgentRows(data: ShareReportData): RangeAgentRow[] {
  const totalTokens = data.daily.reduce((s, d) => s + d.tokens, 0);
  return data.agents
    .map((agent) => {
      let tokens = 0;
      for (const point of agent.trend) {
        const day = labelToDayStart(
          point.label,
          data.fromMs,
          data.toMs,
          data.bucket
        );
        if (day == null) continue;
        tokens += point.total_tokens;
      }
      return {
        id: agent.id,
        name: agent.label,
        color: agent.color,
        tokens,
      };
    })
    .filter((row) => row.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .map((row) => ({
      ...row,
      share: totalTokens > 0 ? row.tokens / totalTokens : 0,
    }));
}

/** 报告正文模型用量表：仅使用本次已加载的报告趋势（已经过设备/Agent/范围
 *  切片），适配成总览的日聚合结构后复用 buildModelRowsFromKeys 的折叠、
 *  成本、占比与排序逻辑，不调用任何新接口或套餐接口。 */
export function reportModelRows(
  report: ReportData | null,
  agents: ReportAgent[],
  pricing: PricingConfig
): ModelRow[] {
  if (!report || agents.length === 0) return [];
  const startDay = startOfLocalDay(report.from_ms);
  const endDay = reportEndDayStart(report.to_ms);
  const inRange = (day: number | null): day is number =>
    day != null && Number.isFinite(day) && day >= startDay && day <= endDay;
  const perAgent: {
    id: UsageAgentId;
    days: Map<string, DayAgg>;
    remoteDays: null;
  }[] = [];
  const cursorByModelByDay = new Map<
    string,
    Map<
      string,
      {
        requests: number;
        input: number;
        output: number;
        cacheRead: number;
        total: number;
        costUsd: number;
      }
    >
  >();

  for (const agent of agents) {
    const days = new Map<string, DayAgg>();
    for (const point of agent.trend) {
      const dayMs = labelToDayStart(
        point.label,
        report.from_ms,
        report.to_ms,
        report.bucket
      );
      if (!inRange(dayMs)) continue;
      const dayKey = localDateStr(dayMs).slice(5);
      const day = days.get(dayKey) ?? emptyDay();
      day.total += point.total_tokens;
      day.requests += point.requests;
      day.costUsd += point.cost_usd;
      day.costCny += point.cost_cny;
      const models = point.by_model ?? [];
      if (agent.id === "cursor") {
        // Cursor 的 daily 没有输入/输出拆分：总 Token 计入 unsplit；
        // 模型行由独立的 cursorByModelByDay 旁路提供，避免重复。
        day.unsplit += point.total_tokens;
        if (models.length > 0) {
          let byModel = cursorByModelByDay.get(dayKey);
          if (!byModel) {
            byModel = new Map();
            cursorByModelByDay.set(dayKey, byModel);
          }
          for (const model of models) {
            const previous = byModel.get(model.model_id) ?? {
              requests: 0,
              input: 0,
              output: 0,
              cacheRead: 0,
              total: 0,
              costUsd: 0,
            };
            previous.requests += model.requests;
            previous.input += model.input_tokens ?? 0;
            previous.output += model.output_tokens ?? 0;
            previous.cacheRead += model.cache_read_tokens ?? 0;
            previous.total += model.total_tokens;
            previous.costUsd += model.cost_usd ?? 0;
            byModel.set(model.model_id, previous);
          }
        }
      } else {
        for (const model of models) {
          const agg = day.byModel.get(model.model_id) ?? emptyModelAgg();
          agg.requests += model.requests;
          agg.input += model.input_tokens ?? 0;
          agg.output += model.output_tokens ?? 0;
          agg.cacheRead += model.cache_read_tokens ?? 0;
          agg.cacheKnown &&= model.cache_read_tokens != null;
          agg.outputKnown &&= model.output_tokens != null;
          agg.total += model.total_tokens;
          day.byModel.set(model.model_id, agg);
        }
        if (models.length === 0 && point.total_tokens > 0) {
          day.unsplit += point.total_tokens;
        }
      }
      days.set(dayKey, day);
    }
    perAgent.push({ id: agent.id as UsageAgentId, days, remoteDays: null });
  }

  const keys = reportDayKeys(report.from_ms, report.to_ms);
  return buildModelRowsFromKeys(
    {
      perAgent,
      cursorByModelByDay,
      pricing,
      fxRate: report.fxRate,
    },
    keys
  );
}

/** 生成报告 Markdown 全文（模式 B：接收 t / locale，报告语言跟随 UI 语言；
 *  汇总全部基于当前已加载范围）。 */
function buildMarkdown(
  report: ReportData | null,
  currency: Currency,
  pricing: PricingConfig,
  t: TFn,
  locale: Locale
): string {
  const now = Date.now();
  const title = t("report.md.custom");
  if (!report || report.agents.length === 0) {
    if (report?.warnings.length) return report.warnings.join("\n");
    return (
      "📊 AgentHUD " + title + " · " + localDateStr(now) + "\n\n" + t("report.md.noData")
    );
  }

  const inRange = (point: TrendPoint) =>
    labelToDayStart(
      point.label,
      report.from_ms,
      report.to_ms,
      report.bucket
    ) != null;
  const rangePoints = report.trend.filter(inRange);
  const totalTokens = rangePoints.reduce((s, p) => s + p.total_tokens, 0);
  const totalRequests = rangePoints.reduce((s, p) => s + p.requests, 0);
  const totalCost = rangePoints.reduce(
    (s, p) => s + selectedCost(p, currency),
    0
  );

  const range = reportRangeText(report.from_ms, report.to_ms).replace("~", " ~ ");
  const models = rangeModelRows(
    {
      fromMs: report.from_ms,
      toMs: report.to_ms,
      bucket: report.bucket,
      fxRate: report.fxRate,
      currency,
      agents: report.agents,
      // rangeModelRows 不消费 daily，占位空数组即可
      daily: [],
    },
    pricing,
    currency,
    5
  ).filter((m) => m.tokens > 0);
  const lines: string[] = [];
  lines.push("📊 AgentHUD " + title + " · " + range);
  lines.push("");
  lines.push(
    t("report.md.summaryLine", {
      cost: formatCost(totalCost, currency),
      tokens: formatTokens(totalTokens),
      requests: totalRequests.toLocaleString(),
    })
  );
  lines.push("");
  lines.push(t("report.agentDist"));
  for (const agent of report.agents) {
    let agentTokens = 0;
    let agentRequests = 0;
    let agentCost = 0;
    for (const point of agent.trend) {
      if (!inRange(point)) continue;
      agentTokens += point.total_tokens;
      agentRequests += point.requests;
      agentCost += selectedCost(point, currency);
    }
    if (agentTokens <= 0 && agentRequests <= 0) continue;
    lines.push(
      "- " +
        t("report.md.agentLine", {
          label: agent.label,
          cost: formatCost(agentCost, currency),
          tokens: formatTokens(agentTokens),
          requests: agentRequests.toLocaleString(),
        })
    );
  }
  if (models.length > 0) {
    lines.push("");
    lines.push(t("report.md.top5"));
    for (const model of models) {
      lines.push(
        "- " +
          t("report.md.modelLine", {
            agent: model.agentLabel,
            model: displayModelName(model.modelId),
            cost:
              model.cost != null ? formatCost(model.cost, currency) : "—",
            tokens: formatTokens(model.tokens),
          })
      );
    }
  }
  if (rangePoints.length > 0) {
    const peak = rangePoints.reduce((best, point) =>
      point.total_tokens > best.total_tokens ? point : best
    );
    lines.push("");
    lines.push(
      t("report.md.tokenPeak", {
        label: peak.label,
        tokens: formatTokens(peak.total_tokens),
      })
    );
  }
  if (report.warnings.length > 0 || report.notes.length > 0) {
    lines.push("");
    lines.push(t("report.md.notes"));
    for (const note of [...report.notes, ...report.warnings]) {
      lines.push("- " + note);
    }
  }
  lines.push("");
  lines.push(
    "> " +
      t("report.md.footer", {
        date: new Date(now).toLocaleString(dateLocale(locale)),
      })
  );
  return lines.join("\n");
}
