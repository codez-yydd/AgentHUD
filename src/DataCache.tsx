import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import type {
  AgentQuotaDeltaMap,
  AgentQuotaSnapshot,
  AccountQuotaEntry,
  ClaudeSnapshot,
  CostResult,
  CodexSnapshot,
  CursorSnapshot,
  DeviceInfo,
  DshSnapshot,
  LocalUsageSnapshot,
  KimiSnapshot,
  MinimaxcodeSnapshot,
  ModelStat,
  OverallStat,
  OpencodeSnapshot,
  PricingConfig,
  ProviderCredentialMeta,
  ProviderQuotaEntry,
  QuotaResult,
  QuotaSnapshot,
  RangePreset,
  RemoteUsage,
  Stats,
  SyncConfig,
  TrendBucket,
  TrendPoint,
} from "./types";
import {
  accountQuotas as fetchAccountQuotas,
  computeCost,
  fetchClaudeUsage,
  fetchCodexUsage,
  fetchCursorUsage,
  fetchDshUsage,
  fetchCopilotUsage,
  fetchGeminiUsage,
  fetchKimiUsage,
  fetchMinimaxcodeUsage,
  fetchOpencodeUsage,
  fetchQuota,
  getAgentQuotaHistory,
  fetchStats,
  fetchTrend,
  loadFxRate,
  getQuotaHistory,
  getTodayDelta,
  fetchProviderQuota,
  listProviderCredentials,
  remoteUsage,
  remoteSnapshots,
  showNotification,
  switchAccount,
} from "./api";
import {
  AUTO_SWITCH_DONE_EVENT,
  pickAutoSwitchTarget,
  readAutoSwitchEnabled,
  writeAutoSwitchLog,
} from "./autoSwitch";
import { resolveRange } from "./RangePicker";
import { defaultCustomRange } from "./format";
import {
  computeRemoteCost,
  hasRemoteUsage,
  mergeCost,
  mergeStats,
  mergeTrend,
  remoteToStats,
  remoteTrendToLocal,
} from "./merge";
import { loadCache, saveCache, removeCache, loadCacheByPrefix } from "./cache";
import { useI18n } from "./i18n";
import {
  CREDENTIALS_CHANGED_EVENT,
  PROVIDER_HISTORY_UPDATED,
  RESUME_PRESENCE_PROVIDERS,
} from "./agentVisibility";
import {
  ANCHOR_MAX_AGE_MS,
  agentQuotaRequestBounds,
  calculateAgentQuotaDeltas,
  currentLoginDeltas,
  hasValidPercentageQuota,
  isAgentQuotaDayCurrent,
  mergeAgentQuotaSnapshots,
  latestQuotaAnchors,
  nextLocalDayStartMs,
  todayStartMs,
} from "./agentQuota";
import {
  acceptAccountQuotasForDay,
  clearAccountTodayDeltas,
  datedTodayDeltaPayload,
  parseDatedTodayDelta,
} from "./todayDeltaCache";
import { foldByModelStats, foldCursorModelRows } from "./modelName";
import {
  compareRemotePlan,
  isRemoteSyncUsable,
  remoteDeviceListIdentity,
  syncBaseIdentity,
} from "./dashboard/remoteScope";
import {
  canQueryRemoteScope,
  requestRemoteDevices,
  selectableRemoteDeviceExists,
} from "./dashboard/remoteDevices";
import {
  readSyncConfigCached,
  subscribeSyncConfigInvalidated,
} from "./dashboard/syncConfig";

/**
 * 全局数据缓存层（v2：按范围缓存 + 后台定时刷新 + 展示只读）。
 *
 * 核心思路：
 *  - 展示层「只读缓存」：切换时间范围 = 改当前 key → 直接读对应缓存条目，
 *    零请求、秒显。stats/cost/trend/codex/claude/cursor 全部取自当前 key 的缓存。
 *  - 后台独立定时任务：定期把各预设范围（today/1d/7d/30d）的数据刷新进缓存，
 *    与范围切换完全解耦——切回来时数据已在缓存里；用户停留在自定义视图时，
 *    当前 custom 范围（z.ai + Codex + Claude + Cursor）也顺带刷新，保证 lastUpdate 常新。
 *  - 按需补刷：切到无缓存或过期的日期范围时加载，首显与配置变更由定时任务负责。
 *  - 刷新期间不清空旧值（只设 refreshing），新数据到达后平滑替换 → 无闪烁。
 *  - pricing 未就绪时保留旧 cost，避免空价格表把花费覆盖成 0。
 *  - 仅持久化可跨登录复用的范围数据。Cursor 快照和 Gemini 订阅读数只存内存。
 */

// 需要后台持续刷新的预设范围（custom 无法预缓存，仅当用户停留在自定义视图时
// 由后台 tick / visibilitychange 顺带刷新当前 custom 范围）
const PRESET_RANGES: RangePreset[] = ["today", "1d", "7d", "30d"];

// custom 缓存条目上限：超过则按 ts 淘汰最老的，避免长期累积撑爆 localStorage
const MAX_CUSTOM_ENTRIES = 8;

/** 由 preset 派生趋势分桶：今日/24h 按小时，更长范围按日 */
function bucketOf(preset: RangePreset): TrendBucket {
  return preset === "today" || preset === "1d" ? "hour" : "day";
}

/** 范围缓存 key：预设用 preset 名，custom 用日期区间 */
function rangeKey(
  preset: RangePreset,
  custom: { from: string; to: string }
): string {
  return preset === "custom" ? `custom:${custom.from}~${custom.to}` : preset;
}

/** 价格表是否为空（未加载占位）——空时不覆盖 cost，避免把花费算成 0 */
function isPricingEmpty(p: PricingConfig): boolean {
  return Object.keys(p.usd).length === 0;
}

/**
 * 淘汰超额的 custom 缓存条目（按 ts 升序删除最老的）。
 * key 形如 `${df}|custom:...` 或 `custom:...`，均含 "custom:"。
 * 预设范围 key（today/1d/7d/30d）固定 4 个，不参与淘汰。
 */
function trimCustomEntries<T extends { ts: number }>(
  map: Record<string, T>,
  max: number
): Record<string, T> {
  const customKeys = Object.keys(map).filter((k) => k.includes("custom:"));
  if (customKeys.length <= max) return map;
  customKeys.sort((a, b) => map[a].ts - map[b].ts);
  const next = { ...map };
  for (const k of customKeys.slice(0, customKeys.length - max)) delete next[k];
  return next;
}

// 缓存过期阈值：超过则按需补刷（略大于后台刷新间隔，避免边界抖动）
const ZAI_STALE_MS = 60_000;
const CURSOR_STALE_MS = 240_000;
const CODEX_STALE_MS = 60_000;
const CLAUDE_STALE_MS = 60_000;
const KIMI_STALE_MS = 60_000;
const DSH_STALE_MS = 60_000;
const OPENCODE_STALE_MS = 60_000;
const MINIMAXCODE_STALE_MS = 60_000;

// ===== 速度口径缓存迁移（V24.1 契约：可加总分子/分母 + speedQuality 标记）=====
// 旧缓存（无版本标记）的 avg_tps/max_tps 由旧算法聚合（逐行速度算术平均、
// 500 t/s 封顶），缺新契约字段时不能冒充 generation 口径。冷启动恢复时对
// zai/claude/kimi 三个含速度的缓存做**针对性失效**：剥离旧口径速度字段
//（TTFT 口径未变，保留 avg_ttft_ms/ttftSampleCount）并把条目 ts 归零，
// 按需补刷与后台 500ms 首刷会立即重拉；trend/cost/token 等无关统计保留，
// 期间速度显示 —（宁缺毋滥，不用旧值顶替）。codex/cursor 无速度字段不涉及。
// 迁移结果落盘后（版本标记 effect 置于各持久化 effect 之后）写入版本标记，
// 下次冷启动不再重复处理。
//
// V3（本机速度权重快照）：V2 时代 mergeStats 合并远端 Token 时未冻结
// localSpeedWeightTokens，合并结果（持久缓存存的就是合并结果）里
// request_average 行的 output_tokens 已混入远端 Token——折叠加权会被远端
// 设备用量污染（远端输出越多，本机 avg_tps 被拉得越偏）。对带
// request_average 速度但无权重快照的 by_model 行剥离速度字段并 ts 归零
// 触发重刷；重刷后的行由 mergeStats 写入快照，本迁移不再命中。overall 行
// 无折叠权重问题、TTFT 族为纯本机口径，均不受污染，不剥离。版本升级为
// 一次性迁移：V2 已处理过的旧口径行（无速度值）对新判定是无操作，幂等。
// V4: observed reasoning streams and homogeneous speed pools. Recompute cached rates.
const SPEED_CONTRACT_VERSION = 5;
const SPEED_VERSION_CACHE_KEY = "zbar-speed-cache-version";

/** Clear rates from previous timing contracts; retain tokens and TTFT. */
function stripLegacySpeedRow<T extends ModelStat | OverallStat>(row: T): T {
  const {
    avg_tps: _avgTps,
    max_tps: _maxTps,
    speedOutputTokens: _num,
    speedGenerationMs: _den,
    speedSampleCount: _cnt,
    speedQuality: _q,
    ...rest
  } = row;
  return rest as T;
}

/** V4 recomputes every cached speed using the source timing and selected pool. */
function migrateLegacySpeedStats<S extends Stats>(s: S): S {
  return {
    ...s,
    overall: stripLegacySpeedRow(s.overall),
    by_model: s.by_model.map((row) =>
      stripLegacySpeedRow(row)
    ),
  };
}

/** 缓存条目迁移：剥离旧速度并把 ts 归零（触发按需补刷立即重拉） */
function migrateSpeedEntries<
  T extends { ts: number } & (
    | { stats?: Stats | null }
    | { snapshot?: { stats: Stats } | null }
  ),
>(map: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, e] of Object.entries(map)) {
    if ("stats" in e && e.stats != null) {
      out[k] = { ...e, stats: migrateLegacySpeedStats(e.stats), ts: 0 };
    } else if ("snapshot" in e && e.snapshot?.stats != null) {
      out[k] = {
        ...e,
        snapshot: { ...e.snapshot, stats: migrateLegacySpeedStats(e.snapshot.stats) },
        ts: 0,
      };
    } else {
      out[k] = e;
    }
  }
  return out;
}

/** 模块级一次性判断：当前 localStorage 缓存是否为速度契约升级前的旧数据 */
const LEGACY_SPEED_CACHE =
  (loadCache<number>(SPEED_VERSION_CACHE_KEY) ?? 1) < SPEED_CONTRACT_VERSION;

/** 迁移轮同步写开关：模块加载时判定为旧契约缓存时置 true，版本标记 effect
 *  写完标记后复位。挂载轮的 zai/claude/kimi 持久化 effect 据此改用同步
 *  saveCache，维持「迁移后的缓存先落盘 → 版本标记后落盘」的时序语义（进程
 *  中途被杀时靠「版本=旧 + 缓存=已剥离」幂等重跑迁移，见版本标记 effect 注释）。
 *  标记落盘后本会话的后续更新即恢复防抖异步写；正常路径（版本已最新）恒为
 *  false，不受影响。 */
let speedMigrationSyncWrite = LEGACY_SPEED_CACHE;

/** provider 额度缓存老化阈值（与 120s 通用轮询同频）：面板挂载补刷判定
 *  「无缓存或缓存已老化」用（冷启动 localStorage 恢复的旧缓存也视为旧）。 */
export const PROVIDER_QUOTA_STALE_MS = 120_000;

interface ZaiEntry {
  stats: Stats | null;
  cost: CostResult | null;
  trend: TrendPoint[];
  error: string | null;
  refreshing: boolean;
  ts: number;
}

interface CursorEntry {
  snapshot: CursorSnapshot | null;
  error: string | null;
  refreshing: boolean;
  ts: number;
}

// Live limits are login-specific, while stats and trends are date-specific.
// Publish only the newest local request and never persist its subscription.
function useLoginUsage<T extends CodexSnapshot | ClaudeSnapshot | KimiSnapshot>(
  fetchUsage: (from: number, to: number, bucket: TrendBucket) => Promise<T>
) {
  const [live, setLive] = useState<Pick<T, "rate_limits" | "rate_limits_error"> | null>(null);
  const request = useRef(0);
  const fetchLocal = useCallback(async (from: number, to: number, bucket: TrendBucket): Promise<T> => {
    const id = ++request.current;
    try {
      const snapshot = await fetchUsage(from, to, bucket);
      if (id === request.current) {
        setLive({ rate_limits: snapshot.rate_limits, rate_limits_error: snapshot.rate_limits_error ?? null });
      }
      return { ...snapshot, rate_limits: null, rate_limits_error: null };
    } catch (error) {
      if (id === request.current) setLive(null);
      throw error;
    }
  }, [fetchUsage]);
  return [live, fetchLocal] as const;
}

/** Codex / Claude 快照的公共形状（两者结构完全一致，TS 结构化类型互通，
 *  各自的名义类型可直接赋给本接口）。 */
interface AgentSnapshot {
  no_local_logs?: boolean;
  stats: Stats;
  trend: TrendPoint[];
  rate_limits: {
    plan_type: string | null;
    primary_pct: number | null;
    primary_reset_at: number | null;
    secondary_pct: number | null;
    secondary_reset_at: number | null;
  } | null;
}

interface AgentEntry {
  snapshot: AgentSnapshot | null;
  error: string | null;
  refreshing: boolean;
  ts: number;
}

// Discard legacy login readings. Persist only the date-specific ledger.
function restoreAgentCache(key: string) {
  const raw = stripRefreshing(
    migrateSplitCacheKey<AgentEntry>(key) ?? loadCacheByPrefix<AgentEntry>(key + "|")
  );
  for (const entry of Object.values(raw)) {
    if (!entry.snapshot) continue;
    const { stats, trend } = entry.snapshot;
    entry.snapshot = entry.snapshot.no_local_logs ? null : { stats, trend, rate_limits: null };
    entry.ts = 0;
  }
  return raw;
}

/** 「本地采集 + 远端合并」四源（Kimi / DSH / OpenCode / MiniMax Code）的
 *  公共快照形状：只有 stats / trend，**不含**订阅额度窗口（各自的额度走
 *  独立链路，见各来源注释）。 */
interface LocalCollectSnapshot {
  stats: Stats;
  trend: TrendPoint[];
}

/** 四源缓存条目：四个来源结构完全同构，只有快照类型不同（Kimi 另带
 *  rate_limits / rate_limits_error），故共用同一泛型条目——刷新逻辑也
 *  统一走 refreshLocalCollectRange，新增同类来源只需再写一个类型别名。 */
interface LocalCollectEntry<T extends LocalCollectSnapshot> {
  snapshot: T | null;
  error: string | null;
  refreshing: boolean;
  ts: number;
}

/** 空条目工厂：泛型函数内引用不到某一源的 EMPTY_* 常量，统一由这里构造
 *  （形状与各 EMPTY_* 完全一致）。 */
function emptyLocalCollectEntry<
  T extends LocalCollectSnapshot,
>(): LocalCollectEntry<T> {
  return { snapshot: null, error: null, refreshing: false, ts: 0 };
}

/** 一个「本地采集型」来源的取数与缓存句柄（refreshLocalCollectRangeImpl 用）。
 *  四源共用：新增同类来源只需在 DataCache 里再声明一次这组字段。 */
interface LocalCollectAgent<T extends LocalCollectSnapshot> {
  /** 远端同步协议里的来源名（server 白名单同值，**不是** UI 侧 AgentId） */
  source: "kimi" | "dsh" | "opencode" | "minimaxcode" | null;
  /** 完全无数据时的错误文案填充名（与各 EMPTY_* 的展示名一致） */
  label: string;
  fetchLocal: (from: number, to: number, bucket: TrendBucket) => Promise<T>;
  inflight: Set<string>;
  setCache: React.Dispatch<
    React.SetStateAction<Record<string, LocalCollectEntry<T>>>
  >;
  /** 仅远端有数据（本机未安装 / 无会话）时构造快照：额度字段按各源语义
   *  置空（Kimi 的 rate_limits 是本机 OAuth 查询结果；DSH 无额度窗口；
   *  OpenCode / MiniMax Code 的套餐额度走 providerQuota 另一条链路——
   *  远端只有明细，本来就没有这些数据）。 */
  makeRemoteOnly?: (
    remote: RemoteUsage,
    pricing: PricingConfig,
    fxRate: number,
    bucket: TrendBucket
  ) => T;
  /** 成功后是否重读 Agent 额度增量（只有带额度窗口的 Kimi 需要） */
  reloadAgentQuota: boolean;
}

/** refreshLocalCollectRangeImpl 需要的外部依赖（组件闭包里的同步状态）。 */
interface LocalCollectCtx {
  syncConfig: SyncConfig | null;
  /** 发起时的同步身份世代；await 后不一致则不得回填缓存。 */
  scopeEpoch: number;
  isCurrent: () => boolean;
  remoteUsage: (
    from: number,
    to: number,
    bucket: TrendBucket,
    df: string,
    source: string | null
  ) => Promise<RemoteUsage | null>;
  pricing: PricingConfig;
  fxRate: number;
  /** 无数据错误文案（key + 名称 → 本地化文本） */
  noDataText: (label: string) => string;
  /** 查询收尾钩子（Kimi 用它重读 Agent 额度增量） */
  onSettled: () => void;
}

/**
 * 刷新单个「本地采集型」来源的范围（Kimi / DSH / OpenCode / MiniMax Code 四源
 * 同构：快照只有 stats / trend）。这四个来源的明细都已在 sync.rs 里按各自的
 * source 名上传（server 白名单同值），故取数与合并口径与 refreshAgentRange
 * 完全一致：
 * - df === "all"：本机 + 远端其他设备（exclude_device = 本机设备）；
 * - df === "local"：仅本机，不发远端请求；
 * - df === <device_id>：仅远端该设备（本机命令不发）。
 * 合并时 spread 本机快照以保留其额外字段（Kimi 的 rate_limits /
 * rate_limits_error；其余三源只有 stats / trend）。本机命令失败（未安装 /
 * 无会话）不整体失败：远端有数据仍展示远端，完全无数据才把本机错误透出
 * ——与 refreshAgentRange 同款软失败语义。
 * 定义为模块级 async 函数而非组件内泛型回调：泛型箭头不能声明 async
 * （返回类型会变成 Promise，与刷新函数签名不符），且重入保护 / refreshing
 * 置位 / 异常兜底全部同步执行到第一个 await 之前，语义与组件内写法一致。
 */
async function refreshLocalCollectRangeImpl<T extends LocalCollectSnapshot>(
  agent: LocalCollectAgent<T>,
  df: string,
  key: string,
  from: number,
  to: number,
  bucket: TrendBucket,
  ctx: LocalCollectCtx
): Promise<void> {
  const {
    source,
    label,
    fetchLocal,
    inflight,
    setCache,
    makeRemoteOnly,
    reloadAgentQuota,
  } = agent;
  // 同步段（await 之前）：同 key 已在刷新则直接返回，并立刻置 refreshing
  const inflightKey = `${ctx.scopeEpoch}|${key}`;
  if (inflight.has(inflightKey)) return;
  inflight.add(inflightKey);
  if (!ctx.isCurrent()) {
    inflight.delete(inflightKey);
    return;
  }
  setCache((prev) => ({
    ...prev,
    [key]: {
      ...(prev[key] ?? emptyLocalCollectEntry<T>()),
      refreshing: true,
    },
  }));

  // 本机命令错误单独记录（未安装等）：远端有数据时仍可展示，不整体失败
  let localError: string | null = null;
  // 用对象盒子承接 then 回调里的赋值：回调内赋值不参与控制流分析，
  // 直接用 let 会被 TS 收窄成初始 null，后面无法安全解引用
  const localBox: { snapshot: T | null } = { snapshot: null };
  try {
    let remote: RemoteUsage | null = null;

    const wantLocal = df === "all" || df === "local";
    const wantRemote = compareRemotePlan(ctx.syncConfig, df).useRemote;

    const tasks: Promise<unknown>[] = [];
    if (wantLocal) {
      tasks.push(
        fetchLocal(from, to, bucket)
          .then((s) => (localBox.snapshot = s))
          .catch((e) => {
            localError = String(e);
          })
      );
    }
    if (source && makeRemoteOnly && wantRemote && ctx.syncConfig) {
      const isSpecificRemote = df !== "all";
      tasks.push(
        ctx.remoteUsage(from, to, bucket, df, source)
          .then((r) => (remote = r))
          .catch((e) => {
            if (isSpecificRemote) throw e;
            // "全部"模式：远端失败静默，仅用本地数据
          })
      );
    }

    await Promise.all(tasks);
    if (!ctx.isCurrent()) return;
    const local = localBox.snapshot;

    // 合并本地 + 远端（与 refreshAgentRange 同款三分支；spread 本机快照以
    // 保留 rate_limits 等非合并字段）
    let snapshot: T | null;
    if (df === "local") {
      snapshot = local;
    } else if (remote && !local && makeRemoteOnly) {
      snapshot = makeRemoteOnly(remote, ctx.pricing, ctx.fxRate, bucket);
    } else if (local && remote) {
      snapshot = {
        ...local,
        ...(agent.source === "kimi" && hasRemoteUsage(remote) ? { no_local_logs: false } : {}),
        stats: mergeStats(local.stats, remote),
        trend: mergeTrend(
          local.trend,
          remote,
          ctx.pricing,
          ctx.fxRate,
          bucket
        ),
      };
    } else {
      snapshot = local;
    }

    if (ctx.isCurrent()) setCache((prev) =>
      trimCustomEntries(
        {
          ...prev,
          [key]: {
            snapshot,
            // 有数据（含仅远端）即清错误；完全无数据时透出本机错误
            error: snapshot ? null : localError ?? ctx.noDataText(label),
            refreshing: false,
            ts: Date.now(),
          },
        },
        MAX_CUSTOM_ENTRIES
      )
    );
  } catch (e) {
    if (ctx.isCurrent()) setCache((prev) =>
      trimCustomEntries(
        {
          ...prev,
          [key]: {
            ...(prev[key] ?? emptyLocalCollectEntry<T>()),
            error: String(e),
            refreshing: false,
            ts: Date.now(),
          },
        },
        MAX_CUSTOM_ENTRIES
      )
    );
  } finally {
    inflight.delete(inflightKey);
    if (reloadAgentQuota) ctx.onSettled();
  }
}

/** Kimi 快照条目：与 AgentEntry 同款形状，但 snapshot 携带加油包余额与
 *  额度失败原因（rate_limits_error），展示层需要这两个字段。 */
type KimiEntry = LocalCollectEntry<KimiSnapshot>;

const EMPTY_AGENT: AgentEntry = {
  snapshot: null,
  error: null,
  refreshing: false,
  ts: 0,
};

const EMPTY_ZAI: ZaiEntry = {
  stats: null,
  cost: null,
  trend: [],
  error: null,
  refreshing: false,
  ts: 0,
};

const EMPTY_CURSOR: CursorEntry = {
  snapshot: null,
  error: null,
  refreshing: false,
  ts: 0,
};

const EMPTY_CODEX: AgentEntry = EMPTY_AGENT;
const EMPTY_CLAUDE: AgentEntry = EMPTY_AGENT;
const EMPTY_KIMI: KimiEntry = emptyLocalCollectEntry();

/** DSH（DeepSeek Harness）快照条目：快照**不含** rate_limits（本地采集型
 *  无订阅额度窗口），故不能复用 AgentEntry（其 snapshot 类型要求
 *  rate_limits 字段）。 */
type DshEntry = LocalCollectEntry<DshSnapshot>;

const EMPTY_LOCAL_USAGE: DshEntry = emptyLocalCollectEntry();

/** OpenCode 快照条目：与 DshEntry 同款形状同款理由——本地采集型快照
 *  **不含** rate_limits（Go 套餐额度是并列的另一条来源，走 providerQuota），
 *  故不能复用 AgentEntry（其 snapshot 类型要求 rate_limits 字段）。 */
type OpencodeEntry = LocalCollectEntry<OpencodeSnapshot>;

const EMPTY_OPENCODE: OpencodeEntry = emptyLocalCollectEntry();

/** MiniMax Code 快照条目：与 OpencodeEntry 同款形状同款理由——本地采集型
 *  快照**不含** rate_limits（套餐额度是并列的另一条来源，走 providerQuota
 *  的 minimax 条目），故不能复用 AgentEntry（其 snapshot 类型要求
 *  rate_limits 字段）。 */
type MinimaxcodeEntry = LocalCollectEntry<MinimaxcodeSnapshot>;

const EMPTY_MINIMAXCODE: MinimaxcodeEntry = emptyLocalCollectEntry();

/** 通用 provider 额度缓存条目（provider → {entries, refreshing, ts}）。
 *  entries 为每条凭证一个 ProviderQuotaEntry（单凭证失败以条目内
 *  status/message 表达，无全局 error）；仅在当前进程内保留。 */
export interface ProviderQuotaCacheEntry {
  entries: ProviderQuotaEntry[];
  refreshing: boolean;
  ts: number;
}

/** provider 额度查询整体失败（get_provider_quota 返回 Err）的错误记录：
 *  command 级失败时后端读不到任何条目（典型：凭证文件损坏成全 NUL，第一步
 *  读凭证就 Err），旧缓存值照常保留展示（保旧不丢数据），但必须叠加本错误
 *  提示——否则每轮轮询都静默失败，用户对着陈旧额度毫无感知（2026-11-03
 *  opencodego 凭证损坏事故）。message 为后端错误原文，ts 为最近一次失败
 *  时刻。仅运行时状态不持久化：冷启动后会立即重新查询，持久化旧错误反而
 *  会在故障已自愈（如用户已重置凭证文件）时误报。 */
export interface ProviderQuotaErrorInfo {
  message: string;
  ts: number;
}

/** 冷启动加载缓存时清掉可能被持久化的 refreshing 标志（崩溃恢复场景）。 */
function stripRefreshing<T extends { refreshing: boolean }>(
  map: Record<string, T>
): Record<string, T> {
  for (const k of Object.keys(map)) map[k] = { ...map[k], refreshing: false };
  return map;
}

/** 冷启动缓存只保留本机/明确设备口径；旧 `all|` 合并结果可能来自不同
 *  同步身份或缺少本机 device_id，不能当本机缓存直接显示。 */
export function withoutAllScopedCacheEntries<T>(
  map: Record<string, T>
): Record<string, T> {
  let filtered: Record<string, T> | null = null;
  for (const key of Object.keys(map)) {
    if (!key.startsWith("all|")) continue;
    if (!filtered) filtered = { ...map };
    delete filtered[key];
  }
  return filtered ?? map;
}

/** 冷启动只恢复明确属于本机的范围缓存；all / 具体设备结果依赖同步身份与
 * 已验证清单，不能在身份未知时从磁盘复活。 */
export function localOnlyScopedCacheEntries<T>(
  map: Record<string, T>
): Record<string, T> {
  let filtered: Record<string, T> | null = null;
  for (const key of Object.keys(map)) {
    if (key.startsWith("local|")) continue;
    if (!filtered) filtered = { ...map };
    delete filtered[key];
  }
  return filtered ?? map;
}

/** 上一次持久化缓存所属同步口径：仅在明确无同步时允许恢复 all|（纯本机）缓存。 */
const SCOPED_CACHE_SCOPE_KEY = "zbar-cache-sync-scope";

/** 冷启动只恢复可安全复用的范围缓存：有同步身份的会话仅保留 local|；明确
 * 无同步的上一次会话保留 all| + local|（都是纯本机结果），具体设备一律丢弃。 */
export function restoreScopedCacheEntries<T>(
  map: Record<string, T>
): Record<string, T> {
  const lastScope = loadCache<string>(SCOPED_CACHE_SCOPE_KEY);
  if (lastScope !== "local-only") return localOnlyScopedCacheEntries(map);
  let filtered: Record<string, T> | null = null;
  for (const key of Object.keys(map)) {
    if (key.startsWith("local|") || key.startsWith("all|")) continue;
    if (!filtered) filtered = { ...map };
    delete filtered[key];
  }
  return filtered ?? map;
}

/** 冷启动清理磁盘上的不可复用范围缓存子键（all / 具体设备可能属于旧身份）。 */
export function purgeRemoteScopedCacheKeys(
  baseKey: string,
  keepLocalOnlyAll = false
): void {
  const prefix = `${baseKey}|`;
  for (const key of Object.keys(loadCacheByPrefix(baseKey + "|"))) {
    if (
      key.startsWith("local|") ||
      (keepLocalOnlyAll && key.startsWith("all|"))
    ) continue;
    removeCache(prefix + key);
  }
}

export const SYNC_CONFIG_TIMEOUT_MS = 5_000;

/** 配置读取兜底：超时/失败/迟到结果只完成一次，卸载后不再回调或产生副作用。 */
export function waitForSyncConfig(
  read: () => Promise<SyncConfig>,
  onReady: (config: SyncConfig | null) => void,
  timeoutMs = SYNC_CONFIG_TIMEOUT_MS
): () => void {
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (config: SyncConfig | null) => {
    if (!active) return;
    active = false;
    if (timer !== undefined) clearTimeout(timer);
    onReady(config);
  };
  timer = setTimeout(() => finish(null), timeoutMs);
  read().then(
    (config) => finish(config),
    () => finish(null)
  );
  return () => {
    active = false;
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** 同步不可用时具体设备筛选回落本机；有效缺 ID 时明确远端设备仍可用。 */
export function normalizeDeviceFilterForConfig(
  config: SyncConfig | null | undefined,
  deviceFilter: string
): string {
  return compareRemotePlan(config, deviceFilter).resetToLocal
    ? "local"
    : deviceFilter;
}

export interface DataCacheValue {
  // ===== 查询参数（UI 可修改，变化时只切当前 key，不触发请求）=====
  preset: RangePreset;
  custom: { from: string; to: string };
  /** 由 preset 派生：今日/24h 按小时，更长范围按日 */
  trendBucket: TrendBucket;
  deviceFilter: string;
  setPreset: (p: RangePreset) => void;
  setCustom: (c: { from: string; to: string }) => void;
  setDeviceFilter: (d: string) => void;

  // ===== z.ai 数据（当前范围，读缓存）=====
  stats: Stats | null;
  cost: CostResult | null;
  trend: TrendPoint[];

  // ===== Codex 数据（当前范围，读缓存；stats/trend 与 z.ai 同构）=====
  codex: CodexSnapshot | null;
  /** Codex 错误信息（如未安装，不阻塞其他来源展示） */
  codexError: string | null;

  // ===== Claude 数据（当前范围，读缓存；stats/trend 与 z.ai 同构）=====
  claude: ClaudeSnapshot | null;
  /** Claude 错误信息（如未安装，不阻塞其他来源展示） */
  claudeError: string | null;

  // ===== Kimi 数据（当前范围，读缓存；stats/trend 与 z.ai 同构）=====
  kimi: KimiSnapshot | null;
  /** Kimi 错误信息（如未安装，不阻塞其他来源展示） */
  kimiError: string | null;

  // ===== DSH（DeepSeek Harness）数据（当前范围，读缓存；纯本地采集型，
  //      快照只有 stats/trend，无订阅额度窗口）=====
  dsh: DshSnapshot | null;
  /** DSH 错误信息（如未安装 / 无 ~/.dsh 会话目录，不阻塞其他来源展示） */
  dshError: string | null;
  copilot: LocalUsageSnapshot | null;
  gemini: LocalUsageSnapshot | null;
  copilotError: string | null;
  geminiError: string | null;

  // ===== OpenCode 数据（当前范围，读缓存；纯本地采集型，快照只有
  //      stats/trend；Go 套餐额度在 providerQuota["opencodego"] 里）=====
  opencode: OpencodeSnapshot | null;
  /** OpenCode 错误信息（如未安装 / 本地库无数据，不阻塞其他来源展示） */
  opencodeError: string | null;

  // ===== MiniMax Code 数据（当前范围，读缓存；与 OpenCode 同款本地采集型，
  //      快照只有 stats/trend；套餐额度在 providerQuota["minimax"] 里，
  //      agent id 仍是 UI 侧的 minimax）=====
  minimaxcode: MinimaxcodeSnapshot | null;
  /** MiniMax Code 错误信息（如未安装 / 本地库无数据，不阻塞其他来源展示） */
  minimaxcodeError: string | null;

  // ===== Cursor 数据（当前范围，读缓存）=====
  cursor: CursorSnapshot | null;
  cursorError: string | null;
  /** USD→CNY 汇率（汇总页合并花费用） */
  fxRate: number;

  // ===== Quota 数据（与范围无关）=====
  quota: QuotaResult | null;
  /** 当前账号今日增量 [增量百分比, 采样数]（本机+远端多端合并口径） */
  todayDelta: [number, number] | null;
  /** Codex / Claude / Cursor 今日额度增量，按来源和窗口索引。 */
  agentQuotaDeltas: AgentQuotaDeltaMap;
  quotaError: string | null;
  /** 全部账号快照的订阅额度（当前账号条目已用 30s live quota 覆盖，见 value 派生） */
  accountQuotas: AccountQuotaEntry[];
  /** 手动刷新多账号额度（账号捕获/切换/删除/重命名后调用） */
  refreshAccountQuotas: () => void;

  // ===== 同步配置（启动时加载一次）=====
  syncConfig: SyncConfig | null;
  remoteDevices: DeviceInfo[];
  syncEnabled: boolean;

  // ===== 通用凭证缓存（provider → 元数据列表；不落盘、不轮询，
  //      仅按需加载 + 凭证增删改事件后失效刷新）=====
  credentials: Record<string, ProviderCredentialMeta[]>;
  /** 拉取某 provider 的凭证列表（CredentialsCard 首挂与操作后刷新共用） */
  refreshCredentials: (provider: string) => Promise<void>;

  // ===== 通用 provider 额度缓存（provider → {entries, refreshing, ts}；
  //      120s 轮询仅覆盖已有凭证的 provider，手动刷新不受此限制）=====
  providerQuota: Record<string, ProviderQuotaCacheEntry>;
  /** 各 provider 额度查询的整体失败记录（provider → {message, ts}）：
   *  command 级 Err（如凭证文件损坏）时后端读不到任何条目，面板据此在旧值
   *  上方叠加错误提示、无旧值时替代「查询中」占位；查询成功即清除 */
  providerQuotaErrors: Record<string, ProviderQuotaErrorInfo>;
  /** 手动刷新某 provider 的额度（面板刷新按钮用；force 供凭证增删改事件
   *  路径使用：inflight 存在时登记补刷而非丢弃）；查询结果不含 secret，
   *  完成后顺带刷新该 provider 凭证列表以同步 last_check 徽章 */
  refreshProviderQuota: (
    provider: string,
    opts?: { force?: boolean }
  ) => Promise<void>;

  // ===== 元信息 =====
  /** 当前各数据源中最旧一次成功刷新的时间（最保守的新鲜度下限） */
  lastUpdate: number;
  /** 当前范围是否在后台拉取（仅用于刷新按钮转圈，不阻塞渲染） */
  refreshing: boolean;
  /** z.ai 错误信息（不阻塞已有数据展示） */
  error: string | null;
  /** 手动强制刷新当前范围（z.ai + Codex + Claude + Cursor） */
  refresh: () => void;
  /** 手动强制刷新 Coding Plan 额度 */
  refreshQuota: () => void;
}

// ===== 大缓存写盘防抖调度器 =====
// 后台 30s 刷新轮里 zai/codex/claude/kimi/dsh/opencode/minimaxcode/cursor/accountQuotas/providerQuota
// 等大缓存陆续到达，若各自 state 变化即同步 JSON.stringify 全量写 localStorage，
// 主线程会被反复阻塞（挂载/窗口返回时卡顿的来源之一）。这里把写盘请求合并进
// pending Map（同 key 只保留最新值），500ms 防抖后在 requestIdleCallback 空闲期
// 逐项落盘；页面隐藏/关闭与组件卸载时同步刷写全部 pending，保证进程被杀前
// 不丢最近一次更新。序列化仍走 saveCache（配额超限等静默降级，行为不变），
// 读路径不经过本调度器，恢复逻辑不受影响。
const PERSIST_DEBOUNCE_MS = 500;

const persistPending = new Map<string, unknown>();
let persistDebounceTimer: number | null = null;
let persistIdleHandle: number | null = null;

/** 立即同步刷写全部 pending 写盘请求（兜底：hidden / beforeunload / 卸载） */
function flushPersistNow(): void {
  if (persistDebounceTimer !== null) {
    clearTimeout(persistDebounceTimer);
    persistDebounceTimer = null;
  }
  if (persistIdleHandle !== null) {
    window.cancelIdleCallback(persistIdleHandle);
    persistIdleHandle = null;
  }
  if (persistPending.size === 0) return;
  const entries = Array.from(persistPending.entries());
  persistPending.clear();
  for (const [key, value] of entries) {
    saveCache(key, value);
  }
}

/** 大缓存写盘调度入口：500ms 防抖合并（同 key 只保留最新值），空闲期落盘 */
function schedulePersist(key: string, value: unknown): void {
  persistPending.set(key, value);
  // 已有待触发的防抖定时器时只合并值，不重建定时器
  if (persistDebounceTimer !== null) return;
  persistDebounceTimer = window.setTimeout(() => {
    persistDebounceTimer = null;
    if (typeof window.requestIdleCallback === "function") {
      persistIdleHandle = window.requestIdleCallback(
        () => {
          persistIdleHandle = null;
          flushPersistNow();
        },
        // 主线程持续繁忙（如后台刷新轮的响应解析处理）时 idle 回调可能长期
        // 不触发，timeout 保证至多 2s 强制执行一次，pending 不再完全依赖
        // hidden/beforeunload 兜底落盘
        { timeout: 2000 }
      );
    } else {
      // 不支持 requestIdleCallback 的环境退化为宏任务，同样不阻塞渲染
      window.setTimeout(flushPersistNow, 0);
    }
  }, PERSIST_DEBOUNCE_MS);
}

/** 取消某 key 尚未落盘的 pending 写入，并删除已有的本地缓存。 */
function discardPersisted(key: string): void {
  persistPending.delete(key);
  removeCache(key);
}

// ===== 大缓存拆 key 持久化（内存压降专项） =====
// 原方案：每个来源整键全量 stringify（如 zbar-zai-cache = 全部 range 条目
// 一次 JSON.stringify），30s 刷新轮每拍都有数个 range 条目更新，整键反复
// 全量序列化（trend 数组占大头），CPU 浪费明显。新方案：条目按
// `{baseKey}|{entryKey}` 子键独立落盘（{source}|{range} 粒度），只写实际
// 变化的条目（对象引用对比，未变零序列化）；冷启动由 loadCacheByPrefix 按
// 前缀聚合恢复（见 cache.ts），旧整键在首次 useState 初始化时一次性同步
// 拆写并删除（幂等迁移，见 migrateSplitCacheKey）。
// localStorage 键结构变更（V-split 迁移）：旧键读出 → 逐条目写子键 →
// removeCache 旧键。进程中途被杀最坏残留「旧键 + 部分子键」，下次冷启动
// 旧键仍在则重跑拆分（子键被同值覆盖），幂等无害。

/**
 * 冷启动拆 key 迁移：旧整键存在时同步拆写子键并删除旧键，返回旧数据供
 * useState 恢复；旧键不存在（新结构或已迁移）返回 null，调用方走
 * loadCacheByPrefix 聚合。同步执行发生在首帧渲染前，秒显路径不受影响。
 */
function migrateSplitCacheKey<T>(baseKey: string): Record<string, T> | null {
  const legacy = loadCache<Record<string, T>>(baseKey);
  if (!legacy) return null;
  for (const [k, v] of Object.entries(legacy)) {
    saveCache(`${baseKey}|${k}`, v);
  }
  removeCache(baseKey);
  return legacy;
}

/**
 * 拆 key 写盘：对比 prev/current 逐条目写变化项（引用对比，未变跳写）。
 * - syncWrite=true（速度契约迁移轮挂载首写）：同步 saveCache，维持
 *   「迁移后的缓存先落盘 → 版本标记后落盘」时序契约（见版本标记 effect）；
 * - 条目被淘汰（trimCustomEntries）：从 pending 移除防旧值回写 + 同步删子键
 *   （低频事件，直接删不防抖）。
 */
function persistSplitCache<T>(
  baseKey: string,
  cache: Record<string, T>,
  prev: Record<string, T> | null,
  syncWrite: boolean
): void {
  const prefix = `${baseKey}|`;
  for (const [k, v] of Object.entries(cache)) {
    // 引用未变（未参与本轮 setCache 的新对象）→ 内容必未变，跳过序列化
    if (prev && prev[k] === v) continue;
    if (syncWrite) saveCache(prefix + k, v);
    else schedulePersist(prefix + k, v);
  }
  if (prev) {
    for (const k of Object.keys(prev)) {
      if (k in cache) continue;
      persistPending.delete(prefix + k);
      removeCache(prefix + k);
    }
  }
}

/** 窗口隐藏判定（刷新轮跳 tick 用）：WebView2 在宿主窗口隐藏时会把
 *  visibilityState 置 hidden（项目既有 background_throttling 行为依赖
 *  该事实，见 hud_bar 等模块注释）。 */
function isDocHidden(): boolean {
  return document.visibilityState === "hidden";
}

/**
 * 隐藏感知的定时刷新轮（内存压降专项）：隐藏态跳过 tick，变可见时立即补
 * 一轮。隐藏窗口里照常发起 IPC 拉取 + 解析 + 写盘是纯浪费；且隐藏页的
 * interval 被浏览器节流，恢复后最长要等一个周期才有新数据，故监听
 * visibilitychange 在变可见时主动补一次（无既有补刷 effect 的轮次用：
 * quota / accountQuotas / accountTodayDeltas / agentQuotaDeltas /
 * providerQuota 120s 轮；zai/cursor 范围轮已由挂载层 visibilitychange
 * 全量补刷覆盖，不重复挂监听）。
 */
function useHiddenAwareTimer(
  tick: () => void,
  intervalMs: number,
  firstDelayMs: number
): void {
  useEffect(() => {
    const run = () => {
      if (isDocHidden()) return;
      tick();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    const first = setTimeout(run, firstDelayMs);
    const timer = setInterval(run, intervalMs);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // tick 由调用方保证随依赖重建（与原各 effect 依赖数组等价），intervalMs
    // / firstDelayMs 是调用点常量
  }, [tick, intervalMs, firstDelayMs]);
}

/**
 * 大缓存拆 key 持久化挂载点：effect 首跑（prev=null）全量拆写挂载时缓存
 * （覆盖迁移残留 / 补齐缺失子键），后续仅写引用变化的条目（见
 * persistSplitCache）。syncWrite 透传迁移轮同步写开关。
 */
function useSplitCachePersist<T>(
  baseKey: string,
  cache: Record<string, T>,
  syncWrite: boolean
): void {
  const prevRef = useRef<Record<string, T> | null>(null);
  useEffect(() => {
    persistSplitCache(baseKey, cache, prevRef.current, syncWrite);
    prevRef.current = cache;
  }, [cache, baseKey, syncWrite]);
}

/** 今日增量回落切段上限（与后端 quota_history::MAX_DROP_SEGMENTS 同值）：
 *  回落次数超过它即判定该账号今日序列数据源异常，整体回退"峰值 − 首条"。
 *  真实重置（自然周重置 + 少量重置券/补差价）一天至多 1-3 次，5 已宽裕；
 *  前后端两个常量必须同值，两侧勿单独改动。 */
const MAX_DROP_SEGMENTS = 5;

const Ctx = createContext<DataCacheValue | null>(null);

// 同一窗口里同时启动 4 个范围会让多份 SQLite 聚合结果和 IPC 响应一起驻留。
// 当前范围优先，其余范围错开预取。隐藏或切换设备时取消尚未开始的批次。
function useRangeRefresh(
  enabled: boolean,
  current: () => RangePreset,
  refresh: (range: RangePreset) => void,
  intervalMs: number,
  firstDelayMs: number,
) {
  useEffect(() => {
    if (!enabled) return;
    const pending: number[] = [];
    const cancelPending = () => {
      pending.forEach(id => window.clearTimeout(id));
      pending.length = 0;
    };
    const tick = () => {
      cancelPending();
      if (isDocHidden()) return;
      const active = current();
      refresh(active);
      PRESET_RANGES.filter(p => p !== active).forEach((range, i) => {
        pending.push(window.setTimeout(() => {
          if (!isDocHidden()) refresh(range);
        }, (i + 1) * 1200));
      });
      // 从本轮开始计时，避免重新显示时补刷与旧定时器连续触发。
      pending.push(window.setTimeout(tick, intervalMs));
    };
    if (!isDocHidden()) pending.push(window.setTimeout(tick, firstDelayMs));
    document.addEventListener("visibilitychange", tick);
    return () => {
      cancelPending();
      document.removeEventListener("visibilitychange", tick);
    };
  }, [enabled, current, refresh, intervalMs, firstDelayMs]);
}

interface ProviderProps {
  /** 不影响后台账号、额度与更新服务，只延迟用量范围查询。 */
  rangesEnabled: boolean;
  /** 价格表（合并远程花费时需要） */
  pricing: PricingConfig;
  /** 凭证驱动 provider 的「已有凭证」状态（App 层探测；120s 额度轮询
   *  只查 presence 为 true 的 provider，经 ref 读取避免定时器重建） */
  credentialPresence: Record<string, boolean>;
  children: ReactNode;
}

export function DataProvider({ pricing, credentialPresence, rangesEnabled, children }: ProviderProps) {
  // ===== i18n：t 走 ref 镜像读取，避免把 t 列进刷新回调依赖导致
  //      语言切换重建全部定时器 / 触发全范围刷新 =====
  const { t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  // ===== 查询参数（持久化，冷启动恢复上次视图，与上次缓存匹配）=====
  const [preset, setPreset] = useState<RangePreset>(
    () => loadCache<RangePreset>("zbar-preset") ?? "today"
  );
  const [custom, setCustom] = useState<{ from: string; to: string }>(() => {
    const saved = loadCache<{ from: string; to: string }>("zbar-custom");
    if (saved) return saved;
    // 默认最近七天（含今天）：同一 now 快照按本地日历回退 6 天
    return defaultCustomRange(Date.now());
  });
  const [deviceFilter, setDeviceFilter] = useState<string>(
    () => loadCache<string>("zbar-device") ?? "all"
  );

  const trendBucket = bucketOf(preset);

  // ===== 按范围缓存（持久化，key: zai/codex=`${df}|${rangeKey}`，cursor=rangeKey）=====
  // zai/claude/kimi 含速度数据：旧契约缓存冷启动恢复时先剥离旧口径速度字段
  // 并把 ts 归零（详见 migrateSpeedEntries 注释），刷新到达后自动恢复新口径。
  // 存储：拆 key 子键（`zbar-{源}-cache|{条目key}`，见 persistSplitCache），
  // 冷启动先试旧整键一次性迁移、否则按前缀聚合恢复（秒显路径不变）。
  const [zaiCache, setZaiCache] = useState<Record<string, ZaiEntry>>(
    () => {
      const raw = stripRefreshing(
        migrateSplitCacheKey<ZaiEntry>("zbar-zai-cache") ??
          loadCacheByPrefix<ZaiEntry>("zbar-zai-cache|")
      );
      const migrated = LEGACY_SPEED_CACHE ? migrateSpeedEntries(raw) : raw;
      return restoreScopedCacheEntries(migrated);
    }
  );
  // Every field, including event totals, belongs to a specific Cursor login.
  const [cursorCache, setCursorCache] = useState<Record<string, CursorEntry>>({});
  useEffect(() => {
    removeCache("zbar-cursor-cache");
    for (const key of Object.keys(loadCacheByPrefix("zbar-cursor-cache|"))) {
      removeCache("zbar-cursor-cache|" + key);
    }
  }, []);
  const [codexCache, setCodexCache] = useState<Record<string, AgentEntry>>(
    () => restoreScopedCacheEntries(restoreAgentCache("zbar-codex-cache"))
  );
  const [claudeCache, setClaudeCache] = useState<Record<string, AgentEntry>>(
    () => {
      const raw = restoreAgentCache("zbar-claude-cache");
      const migrated = LEGACY_SPEED_CACHE ? migrateSpeedEntries(raw) : raw;
      return restoreScopedCacheEntries(migrated);
    }
  );
  const [kimiCache, setKimiCache] = useState<Record<string, KimiEntry>>(
    () => {
      const raw = stripRefreshing(
        migrateSplitCacheKey<KimiEntry>("zbar-kimi-cache") ??
          loadCacheByPrefix<KimiEntry>("zbar-kimi-cache|")
      );
      for (const entry of Object.values(raw)) {
        if (!entry.snapshot) continue;
        const { stats, trend } = entry.snapshot;
        entry.snapshot = entry.snapshot.no_local_logs ? null : { stats, trend, rate_limits: null, rate_limits_error: null };
        entry.ts = 0;
      }
      const migrated = LEGACY_SPEED_CACHE ? migrateSpeedEntries(raw) : raw;
      return restoreScopedCacheEntries(migrated);
    }
  );
  // dsh 缓存：速度契约迁移不适用——zbar-dsh-cache 是本版本全新引入的键，
  // 磁盘上不可能存在旧口径速度条目（其余处理与 claude/kimi 完全一致）
  const [dshCache, setDshCache] = useState<Record<string, DshEntry>>(
    () =>
      restoreScopedCacheEntries(
        stripRefreshing(
          migrateSplitCacheKey<DshEntry>("zbar-dsh-cache") ??
            loadCacheByPrefix<DshEntry>("zbar-dsh-cache|")
        )
      )
  );
  // opencode 缓存：与 dsh 同款（zbar-opencode-cache 同为全新键，无旧口径速度
  // 条目需要迁移，速度字段照旧由后端下发）
  const [opencodeCache, setOpencodeCache] = useState<Record<string, OpencodeEntry>>(
    () =>
      restoreScopedCacheEntries(
        stripRefreshing(
          migrateSplitCacheKey<OpencodeEntry>("zbar-opencode-cache") ??
            loadCacheByPrefix<OpencodeEntry>("zbar-opencode-cache|")
        )
      )
  );
  // minimaxcode 缓存：与 opencode 同款（zbar-minimaxcode-cache 同为全新键，
  // 无旧口径速度条目需要迁移，速度字段照旧由后端下发）
  const [minimaxcodeCache, setMinimaxcodeCache] = useState<
    Record<string, MinimaxcodeEntry>
  >(
    () =>
      restoreScopedCacheEntries(
        stripRefreshing(
          migrateSplitCacheKey<MinimaxcodeEntry>("zbar-minimaxcode-cache") ??
            loadCacheByPrefix<MinimaxcodeEntry>("zbar-minimaxcode-cache|")
        )
      )
  );

  // 冷启动也清掉磁盘上的 all / 具体设备旧子键：状态只恢复 local，这里把
  // 磁盘同样收口，避免后续换身份时这些旧结果再被任何路径读到。
  useEffect(() => {
    const keepLocalOnlyAll =
      loadCache<string>(SCOPED_CACHE_SCOPE_KEY) === "local-only";
    for (const base of [
      "zbar-zai-cache",
      "zbar-codex-cache",
      "zbar-claude-cache",
      "zbar-kimi-cache",
      "zbar-dsh-cache",
      "zbar-opencode-cache",
      "zbar-minimaxcode-cache",
    ]) {
      purgeRemoteScopedCacheKeys(base, keepLocalOnlyAll);
    }
  }, []);

  // ===== 其他数据（持久化）=====
  const [fxRate, setFxRate] = useState<number>(
    () => loadCache<number>("zbar-fxrate") ?? 7.2
  );

  // 服务端价格表同步可能同时带回新的 USD→CNY 汇率；收到广播立即重读，
  // 避免等下一个 180s 定时刷新。无服务端时事件不会触发。
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    listen("zbar://pricing-updated", () => {
      loadFxRate().then(setFxRate).catch(() => {});
    })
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
  const [quota, setQuota] = useState<QuotaResult | null>(
    () => loadCache<QuotaResult>("zbar-quota")
  );
  // 今日增量（本机 30s 路径的全局值；多端合并值在下方派生层优先覆盖）。
  // state 连数据归属日一起保存：恢复只接受本地当天缓存，落盘日期也取它，
  // 避免旧版无日期裸数组/昨日值被当成今天展示，或被延迟写盘重贴今天日期。
  const [todayDeltaState, setTodayDeltaState] = useState(() =>
    parseDatedTodayDelta(loadCache<unknown>("zbar-today-delta"))
  );
  const todayDelta = todayDeltaState?.delta ?? null;
  const [agentQuotaDeltas, setAgentQuotaDeltas] = useState<AgentQuotaDeltaMap>({});
  const [quotaError, setQuotaError] = useState<string | null>(null);
  // 多账号额度（低频 60s 一轮 + 账号操作后手动刷，持久化供冷启动秒显）。
  // 恢复时规范化：旧版本缓存条目无 fingerprint，补空串默认值；
  // today_delta 无日期戳、跨天会残留，一律清掉（见下）
  const [accountQuotas, setAccountQuotas] = useState<AccountQuotaEntry[]>(
    () =>
      (loadCache<AccountQuotaEntry[]>("zbar-account-quotas") ?? []).map((e) => ({
        ...e,
        fingerprint: e.fingerprint ?? "",
        // 今日增量只是展示加速字段（下一轮 60s 多端合并会重算），冷启动一律
        // 清掉：缓存里该值无日期戳，跨天残留会把昨日增量显示在账号行上；
        // 清掉最多让账号行今日徽标晚一轮（60s）出现
        today_delta: null,
      }))
  );
  // 各账号今日增量（fingerprint → [增量百分比, 采样数]）：本机全部快照 +
  // 远端其他设备快照合并计算（覆盖本机离线时段其他设备的消耗）
  const [accountTodayDeltas, setAccountTodayDeltas] = useState<
    Record<string, [number, number]>
  >({});

  // ===== 同步配置 =====
  const [syncConfig, setSyncConfig] = useState<SyncConfig | null>(null);
  const [syncConfigReady, setSyncConfigReady] = useState(false);
  const [remoteDevices, setRemoteDevices] = useState<DeviceInfo[]>([]);
  const [deviceListRevision, setDeviceListRevision] = useState(0);
  const syncEnabled = isRemoteSyncUsable(syncConfig);
  const pendingManualRefreshRef = useRef(false);
  const manualConfigRetryRef = useRef(false);
  /** 当前同步配置的同步镜像，供异步刷新在 await 后核对。 */
  const syncConfigRef = useRef<SyncConfig | null>(null);
  /** 配置失效 / 设备筛选切换时递增；旧世代响应不得回填缓存。 */
  const remoteEpochRef = useRef(0);
  const syncReadReqIdRef = useRef(0);

  const clearRemoteScopedCaches = useCallback(() => {
    setZaiCache((prev) => localOnlyScopedCacheEntries(prev));
    setCodexCache((prev) => localOnlyScopedCacheEntries(prev));
    setClaudeCache((prev) => localOnlyScopedCacheEntries(prev));
    setKimiCache((prev) => localOnlyScopedCacheEntries(prev));
    setDshCache((prev) => localOnlyScopedCacheEntries(prev));
    setOpencodeCache((prev) => localOnlyScopedCacheEntries(prev));
    setMinimaxcodeCache((prev) => localOnlyScopedCacheEntries(prev));
    setCopilotCache((prev) => localOnlyScopedCacheEntries(prev));
    setGeminiCache((prev) => localOnlyScopedCacheEntries(prev));
    // 同步身份变化立刻作废依赖远端合并的增量请求，不能让事件与 React
    // 重渲染之间到达的旧响应再写回状态。
    accountTodayDeltasReqId.current += 1;
    accountTodayDeltasDayStartRef.current = null;
    accountAnchorsRef.current = null;
    setAccountTodayDeltas({});
    agentQuotaReqId.current += 1;
    agentQuotaDayStartRef.current = null;
    setAgentQuotaDeltas({});
  }, []);

  const applySyncConfig = useCallback((cfg: SyncConfig | null) => {
    syncConfigRef.current = cfg;
    // 成功后清零手动重试标记；失败/超时保留标记，避免手动刷新后反复重读。
    if (cfg) manualConfigRetryRef.current = false;
    setSyncConfig(cfg);
    setSyncConfigReady(true);
    setDeviceFilter((previous) =>
      normalizeDeviceFilterForConfig(cfg, previous)
    );
  }, []);

  const readSyncConfig = useCallback((): Promise<SyncConfig | null> => {
    const requestId = ++syncReadReqIdRef.current;
    return readSyncConfigCached({ refresh: true }).then((cfg) => {
      if (requestId !== syncReadReqIdRef.current) return null;
      const result = cfg ?? null;
      applySyncConfig(result);
      return result;
    });
  }, [applySyncConfig]);

  // 记录本次缓存口径供下一次冷启动判定能否安全恢复 all| 本机缓存。
  useEffect(() => {
    if (!syncConfigReady) return;
    saveCache(
      SCOPED_CACHE_SCOPE_KEY,
      isRemoteSyncUsable(syncConfigRef.current) ? "sync" : "local-only"
    );
  }, [syncConfigReady, syncConfig]);


  /** 所有范围刷新共用的远端查询闸门：all/local 不等待清单；具体设备先等
   * 当前身份清单（最多 5 秒）并用 selectableRemoteDevices 验证，未通过不
   * 发 remote_usage。epoch 变化后旧等待结果/响应全部作废。 */
  const queryRemoteUsage = useCallback(
    async (
      config: SyncConfig | null,
      df: string,
      epoch: number,
      from: number,
      to: number,
      bucket: TrendBucket,
      source?: string
    ): Promise<RemoteUsage | null> => {
      if (!config || epoch !== remoteEpochRef.current) return null;
      const allowed = await canQueryRemoteScope(config, df);
      if (epoch !== remoteEpochRef.current) return null;
      if (!allowed) return null;
      const opts =
        df === "all"
          ? { excludeDevice: config.device_id, ...(source ? { source } : {}) }
          : { devices: df, ...(source ? { source } : {}) };
      return remoteUsage(from, to, bucket, opts);
    },
    []
  );

  // ===== 通用凭证缓存（挂点：内存缓存 + 事件失效刷新，不实现轮询）=====
  // 只缓存掩码元数据且不进 localStorage——凭证属敏感数据，按需从后端拉取。
  const [credentials, setCredentials] = useState<
    Record<string, ProviderCredentialMeta[]>
  >({});
  // 同一服务并发读取共用结果和失败原因，避免凭据库锁定时后来的调用误判为成功。
  const credentialsInflight = useRef(new Map<string, Promise<void>>());

  const refreshCredentials = useCallback((provider: string): Promise<void> => {
    const pending = credentialsInflight.current.get(provider);
    if (pending) return pending;
    const request = listProviderCredentials(provider)
      .then((entries) => {
        if (credentialsInflight.current.get(provider) === request) {
          setCredentials((prev) => ({ ...prev, [provider]: entries }));
        }
      })
      .finally(() => {
        if (credentialsInflight.current.get(provider) === request) {
          credentialsInflight.current.delete(provider);
        }
      });
    credentialsInflight.current.set(provider, request);
    return request;
  }, []);

  // ===== 通用 provider 额度缓存（120s 独立轮询 + 手动刷新）=====
  // Never restore readings before the vault confirms this installation's credentials.
  const [providerQuota, setProviderQuota] = useState<Record<string, ProviderQuotaCacheEntry>>({});
  useEffect(() => { removeCache("zbar-provider-quota"); }, []);
  // 各 provider 额度查询的整体失败记录（provider → {message, ts}）：查询
  // 成功即清除该 provider 的记录。仅运行时状态不落盘，理由见
  // ProviderQuotaErrorInfo 注释
  const [providerQuotaErrors, setProviderQuotaErrors] = useState<
    Record<string, ProviderQuotaErrorInfo>
  >({});
  const providerQuotaInflight = useRef<Set<string>>(new Set());
  // 事件驱动 force 刷新的补刷登记：inflight 存在时登记，当前查询完成后
  // 每次合并同一轮内的变更，丢弃旧响应后用新凭证补刷。
  const providerQuotaPendingForce = useRef<Set<string>>(new Set());
  // providerQuota 的 ref 镜像：presence 补刷判断"是否已有缓存"用
  const providerQuotaRef = useRef(providerQuota);
  useEffect(() => {
    providerQuotaRef.current = providerQuota;
  }, [providerQuota]);
  const providerQuotaErrorsRef = useRef(providerQuotaErrors);
  useEffect(() => {
    providerQuotaErrorsRef.current = providerQuotaErrors;
  }, [providerQuotaErrors]);
  // credentialPresence 的 ref 镜像：120s 定时器 / visibilitychange 读最新值，
  // 避免把 presence 列入依赖导致定时器反复重建
  const credentialPresenceRef = useRef(credentialPresence);
  useEffect(() => {
    credentialPresenceRef.current = credentialPresence;
  }, [credentialPresence]);
  // 恢复来源上一次的 presence：用于识别「原本无来源 → 现在有来源」的迁移，
  // 只在迁移时补查空缓存，避免其他 provider 的状态变化误触发重复查询。
  const previousPresenceRef = useRef<Record<string, boolean>>({});

  /** 刷新某 provider 的额度（120s 轮询与手动刷新共用）：inflight 去重，
   *  刷新期间保留旧 entries（不清空、无闪烁）；command 整体失败保留旧值并
   *  记录整体错误（providerQuotaErrors，供面板叠加 ⚠ 提示；单凭证失败仍只
   *  在条目 status/message 里表达，不算整体失败）。查询成功即清除整体错误。
   *  完成后顺带刷新该 provider 凭证列表，让凭证卡的 last_check 徽章
   *  与本轮回写结论同步。
   *  force（事件驱动路径专用）：inflight 存在时不丢弃本次刷新——飞行中的
   *  旧查询持有删除/新增前的凭证列表快照，直接丢弃会短暂留下幽灵额度卡
   *  （≤120s）；改为登记补刷，当前查询完成后再补一轮（每轮只消费一次登记）。 */
  const refreshProviderQuota = useCallback(
    (provider: string, opts?: { force?: boolean }): Promise<void> => {
      // Copilot 只检测 CLI 或会话目录，账号额度由用户手动查询。
      if (provider === "copilot") return Promise.resolve();
      if (opts?.force) {
        setProviderQuotaErrors(prev => {
          if (!(provider in prev)) return prev;
          const next = { ...prev };
          delete next[provider];
          return next;
        });
        setProviderQuota(prev => ({ ...prev, [provider]: { entries: [], refreshing: true, ts: 0 } }));
      }
      // A CLI may switch accounts outside the app. Keep only saved credentials
      // while rechecking the current login, including on IPC failure.
      const previous = providerQuotaRef.current[provider];
      let notify = !previous || !!opts?.force || previous.entries.some(e => e.credentialId === "local");
      const runRound = (): Promise<void> => {
        providerQuotaInflight.current.add(provider);
        setProviderQuota((prev) => ({
          ...prev,
          [provider]: {
            entries: provider === "gemini" ? [] : prev[provider]?.entries.filter(e => e.credentialId !== "local") ?? [],
            refreshing: true,
            ts: prev[provider]?.ts ?? 0,
          },
        }));
        return fetchProviderQuota(provider)
          .then((entries) => {
            if (providerQuotaPendingForce.current.has(provider)) return;
            // Saved accounts also append history, including failures that
            // invalidate an older gauge in an already-open dashboard.
            notify ||= entries.length > 0;
            // 成功即清除整体失败记录：空数组是后端的正常结论（凭证被清空
            // / 未接入），不是查询失败，同样要清错
            setProviderQuotaErrors((prev) => {
              if (!(provider in prev)) return prev;
              const next = { ...prev };
              delete next[provider];
              return next;
            });
            setProviderQuota((prev) => ({
              ...prev,
              [provider]: { entries, refreshing: false, ts: Date.now() },
            }));
          })
          .catch((e) => {
            if (providerQuotaPendingForce.current.has(provider)) return;
            // 整体失败时保留手动条目
            // （保旧不丢数据），同时记录错误让面板叠加 ⚠ 提示。ts 记最近
            // 一次失败时刻，连续失败时时间随之更新，用户可判断故障是否持续
            setProviderQuotaErrors((prev) => ({
              ...prev,
              [provider]: { message: String(e), ts: Date.now() },
            }));
            setProviderQuota((prev) => ({
              ...prev,
              [provider]: {
                entries: provider === "gemini" ? [] : prev[provider]?.entries.filter(e => e.credentialId !== "local") ?? [],
                refreshing: false,
                ts: prev[provider]?.ts ?? 0,
              },
            }));
          })
          .finally(() => {
            // 后端查询完成时已回写 last_check，同步凭证列表（本地文件读，开销可忽略）
            refreshCredentials(provider).catch(() => {});
          });
      };
      if (providerQuotaInflight.current.has(provider)) {
        if (opts?.force === true) {
          providerQuotaPendingForce.current.add(provider);
        }
        return Promise.resolve();
      }
      return (async () => {
        try {
          await runRound();
          while (providerQuotaPendingForce.current.delete(provider)) {
            notify = true;
            await runRound();
          }
        } finally {
          providerQuotaInflight.current.delete(provider);
        }
        if (notify) void emit(PROVIDER_HISTORY_UPDATED, { provider }).catch(() => {});
      })();
    },
    [refreshCredentials]
  );

  // presence 变化补刷：某 provider 首次探测到有凭证（启动探测完成 / 添加
  // 首条凭证）时立即查一轮，不等下一个 120s tick
  useEffect(() => {
    const previous = previousPresenceRef.current;
    for (const [provider, has] of Object.entries(credentialPresence)) {
      const cached = providerQuotaRef.current[provider];
      const entries = cached?.entries;
      const tracked = RESUME_PRESENCE_PROVIDERS.includes(provider);
      const becamePresent = tracked && has && !previous[provider];
      if (!has && (provider === "gemini" ? entries?.length : entries?.some(e => e.credentialId === "local"))) {
        void refreshProviderQuota(provider, { force: true });
      } else if (
        has &&
        (!cached ||
          // 恢复来源可能在空结果之后才被发现：已有缓存但
          // 没有条目时也要补一轮，否则会一直显示无账号。
          (becamePresent && entries?.length === 0))
      ) {
        void refreshProviderQuota(provider);
      }
    }
    previousPresenceRef.current = Object.fromEntries(
      RESUME_PRESENCE_PROVIDERS.map((provider) => [
        provider,
        !!credentialPresence[provider],
      ])
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [credentialPresence, refreshProviderQuota]);

  // 凭证增删改事件 → 失效刷新该 provider（App 层另行处理 visibility 联动）；
  // 额度同步补刷一轮：添加凭证后立即可见查询结果，形成操作闭环。
  // 事件路径带 force：触发时恰有飞行中的旧查询（持有旧凭证列表快照）时，
  // 完成后补一轮，删除的凭证不会残留幽灵额度卡
  useEffect(() => {
    const onCredentialsChanged = (e: Event) => {
      const provider = (e as CustomEvent<{ provider: string }>).detail?.provider;
      if (typeof provider === "string" && provider) {
        credentialsInflight.current.delete(provider);
        setCredentials(prev => ({ ...prev, [provider]: [] }));
        refreshCredentials(provider).catch(() => {});
        void refreshProviderQuota(provider, { force: true });
      }
    };
    window.addEventListener(CREDENTIALS_CHANGED_EVENT, onCredentialsChanged);
    return () =>
      window.removeEventListener(CREDENTIALS_CHANGED_EVENT, onCredentialsChanged);
  }, [refreshCredentials, refreshProviderQuota]);

  // ===== 并发保护：同范围正在刷新则跳过，避免重复请求 =====
  const zaiInflight = useRef<Set<string>>(new Set());
  const cursorInflight = useRef<Set<string>>(new Set());
  const codexInflight = useRef<Set<string>>(new Set());
  const claudeInflight = useRef<Set<string>>(new Set());
  const kimiInflight = useRef<Set<string>>(new Set());
  const [copilotCache, setCopilotCache] = useState<
    Record<string, LocalCollectEntry<LocalUsageSnapshot>>
  >({});
  const copilotInflight = useRef<Set<string>>(new Set());
  const copilotCacheRef = useRef(copilotCache);
  useEffect(() => { copilotCacheRef.current = copilotCache; }, [copilotCache]);
  const [geminiCache, setGeminiCache] = useState<
    Record<string, LocalCollectEntry<LocalUsageSnapshot>>
  >({});
  const geminiInflight = useRef<Set<string>>(new Set());
  const geminiCacheRef = useRef(geminiCache);
  useEffect(() => { geminiCacheRef.current = geminiCache; }, [geminiCache]);
  const dshInflight = useRef<Set<string>>(new Set());
  const opencodeInflight = useRef<Set<string>>(new Set());
  const minimaxcodeInflight = useRef<Set<string>>(new Set());
  const quotaReqId = useRef(0);
  const accountQuotasReqId = useRef(0);
  const accountTodayDeltasReqId = useRef(0);
  const accountQuotasDayStartRef = useRef<number | null>(null);
  const accountTodayDeltasDayStartRef = useRef<number | null>(null);
  const accountTodayScopeRef = useRef("");
  // 两路额度数据各自的最近成功时刻：切换账号后 refreshQuota（live，读 ~/.zcode
  // 实时凭证）与 refreshAccountQuotas（读快照 + 实时指纹）并行、到达顺序不定，
  // 合并时只允许较新一路覆盖当前账号条目，避免把旧账号额度贴到新账号名下
  const quotaTsRef = useRef(0);
  const accountQuotasTsRef = useRef(0);
  const agentQuotaReqId = useRef(0);
  const agentQuotaDayStartRef = useRef<number | null>(null);
  const agentQuotaActiveRef = useRef(true);
  const agentQuotaDeltaRefreshRef = useRef<() => void>(() => {});
  const agentQuotaReloadTimer = useRef<number | null>(null);
  const agentQuotaManualReloadTimer = useRef<number | null>(null);

  // ===== 额度用满自动切换（无人值守）=====
  // loadQuota 的 useCallback([]) 闭包无法直接引用后定义的检查函数，走 ref 转发
  // （与 agentQuotaDeltaRefreshRef 同模式）
  const maybeAutoSwitchRef = useRef<(q: QuotaResult) => void>(() => {});
  // 切换执行中标志：切换含退出/重启 ZCode 的长事务（约 8-15s），期间 30s 一轮
  // 的 loadQuota 可能再进成功回调，重入直接跳过
  const autoSwitchingRef = useRef(false);
  // 检查冷却截止时间戳：无可用目标/切换失败后一段时间内不再重复检查与通知，
  // 避免额度轮询每 30s 反复打扰；切换成功后也短暂冷却（见下方注释）
  const autoSwitchCooldownUntilRef = useRef(0);
  // "无可切换账号"类通知的上次发出时间：满额窗口可持续约 5h，30 分钟冷却
  // 一轮仍会重复通知约 10 次，该类通知单独 2 小时节流（检查冷却不受影响）
  const lastNoTargetNotifyTsRef = useRef(0);
  // accountQuotasMerged 的 ref 镜像：检查触发时读最新值，避免闭包拿到旧列表
  const accountQuotasMergedRef = useRef<AccountQuotaEntry[]>([]);

  // 各 Agent 的额度查询完成后立即重读历史，避免网络较慢时首轮 3 秒读取
  // 先于快照写入，用户要等到下一轮 30 秒定时器才看到今日增量。
  const scheduleAgentQuotaReload = useCallback(() => {
    if (!agentQuotaActiveRef.current || agentQuotaReloadTimer.current != null) return;
    agentQuotaReloadTimer.current = window.setTimeout(() => {
      agentQuotaReloadTimer.current = null;
      if (!agentQuotaActiveRef.current) return;
      agentQuotaDeltaRefreshRef.current();
    }, 200);
  }, []);

  // 卸载后取消两条延迟重读，并让晚到的查询完成回调不再排新定时器；
  // StrictMode 会清理后重建 effect，setup 必须把 active 复位为 true。
  useEffect(() => {
    agentQuotaActiveRef.current = true;
    return () => {
      agentQuotaActiveRef.current = false;
      if (agentQuotaReloadTimer.current != null) {
        window.clearTimeout(agentQuotaReloadTimer.current);
        agentQuotaReloadTimer.current = null;
      }
      if (agentQuotaManualReloadTimer.current != null) {
        window.clearTimeout(agentQuotaManualReloadTimer.current);
        agentQuotaManualReloadTimer.current = null;
      }
    };
  }, []);

  // ===== refs：按需补刷 effect 读取最新缓存，避免闭包过期 / 反复触发 =====
  const zaiCacheRef = useRef(zaiCache);
  useEffect(() => {
    zaiCacheRef.current = zaiCache;
  }, [zaiCache]);
  const cursorCacheRef = useRef(cursorCache);
  useEffect(() => {
    cursorCacheRef.current = cursorCache;
  }, [cursorCache]);
  const codexCacheRef = useRef(codexCache);
  useEffect(() => {
    codexCacheRef.current = codexCache;
  }, [codexCache]);
  const claudeCacheRef = useRef(claudeCache);
  useEffect(() => {
    claudeCacheRef.current = claudeCache;
  }, [claudeCache]);
  const kimiCacheRef = useRef(kimiCache);
  useEffect(() => {
    kimiCacheRef.current = kimiCache;
  }, [kimiCache]);
  const dshCacheRef = useRef(dshCache);
  useEffect(() => {
    dshCacheRef.current = dshCache;
  }, [dshCache]);
  const opencodeCacheRef = useRef(opencodeCache);
  useEffect(() => {
    opencodeCacheRef.current = opencodeCache;
  }, [opencodeCache]);
  const minimaxcodeCacheRef = useRef(minimaxcodeCache);
  useEffect(() => {
    minimaxcodeCacheRef.current = minimaxcodeCache;
  }, [minimaxcodeCache]);

  // ===== refs：后台 tick 读取最新 preset/custom（用户停留在自定义视图时把当前
  //      custom 范围纳入刷新用）。经 ref 读取而不是列入定时器 effect 依赖，
  //      避免每次切换范围都重建 30s 定时器 =====
  const presetRef = useRef(preset);
  useEffect(() => {
    presetRef.current = preset;
  }, [preset]);
  const customRef = useRef(custom);
  useEffect(() => {
    customRef.current = custom;
  }, [custom]);

  /**
   * 刷新单个 z.ai 范围（范围无关，参数化 df/from/to/bucket）。
   * 保留原 local/remote/merge 合并逻辑；刷新期间不清空旧值，只设 refreshing。
   * pricing 未就绪时保留旧 cost，避免空价格表把花费覆盖成 0（冷启动保护）。
   */
  const refreshZaiRange = useCallback(
    async (
      df: string,
      key: string,
      from: number,
      to: number,
      bucket: TrendBucket
    ) => {
      if (!syncConfigReady) return;
      const epoch = remoteEpochRef.current;
      const config = syncConfig;
      const remotePlan = compareRemotePlan(config, df);
      if (remotePlan.resetToLocal) return;
      const inflightKey = `${epoch}|${key}`;
      if (zaiInflight.current.has(inflightKey)) return; // 同范围已在刷新，跳过
      zaiInflight.current.add(inflightKey);
      setZaiCache((prev) => ({
        ...prev,
        [key]: { ...(prev[key] ?? EMPTY_ZAI), refreshing: true },
      }));

      try {
        let localStats: Stats | null = null;
        let localCost: CostResult | null = null;
        let localTrend: TrendPoint[] = [];
        let remote: RemoteUsage | null = null;

        const wantLocal = df === "all" || df === "local";
        // all 或指定远端设备时拉远程数据；选 local 时不拉
        const wantRemote = remotePlan.useRemote;

        const tasks: Promise<unknown>[] = [];
        if (wantLocal) {
          tasks.push(
            fetchStats(from, to).then((s) => (localStats = s)),
            computeCost(from, to).then((c) => (localCost = c)),
            fetchTrend(from, to, bucket).then((t) => (localTrend = t))
          );
        }
        if (wantRemote && config) {
          // source 固定 zcode：服务端不传 source 会合并全部来源，
          // 其他设备上传的 Codex 数据会混入 Z.ai 口径并在汇总页重复计数
          const isSpecificRemote = df !== "all";
          tasks.push(
            queryRemoteUsage(config, df, epoch, from, to, bucket, "zcode")
              .then((r) => (remote = r))
              .catch((e) => {
                if (isSpecificRemote) throw e;
                // "全部"模式：远端失败静默，仅用本地数据
              })
          );
        }

        await Promise.all(tasks);
        if (epoch !== remoteEpochRef.current) return;

        // 合并本地 + 远端
        let stats: Stats | null;
        let cost: CostResult | null;
        let trend: TrendPoint[];
        if (df === "local") {
          stats = localStats;
          cost = localCost;
          trend = localTrend;
        } else if (remote && !localStats) {
          stats = remoteToStats(remote);
          cost = computeRemoteCost(remote, pricing, fxRate);
          trend = remoteTrendToLocal(remote, pricing, fxRate, bucket);
        } else if (localStats && remote) {
          stats = mergeStats(localStats, remote);
          cost = mergeCost(localCost, remote, pricing, fxRate);
          trend = mergeTrend(localTrend, remote, pricing, fxRate, bucket);
        } else {
          stats = localStats;
          cost = localCost;
          trend = localTrend;
        }

        if (epoch === remoteEpochRef.current) setZaiCache((prev) =>
          trimCustomEntries(
            {
              ...prev,
              [key]: {
                stats,
                // pricing 未就绪时保留旧 cost，避免空价格表覆盖成 0
                cost: isPricingEmpty(pricing) ? (prev[key]?.cost ?? null) : cost,
                trend,
                error: null,
                refreshing: false,
                ts: Date.now(),
              },
            },
            MAX_CUSTOM_ENTRIES
          )
        );
      } catch (e) {
        if (epoch === remoteEpochRef.current) setZaiCache((prev) =>
          trimCustomEntries(
            {
              ...prev,
              [key]: {
                ...(prev[key] ?? EMPTY_ZAI),
                error: String(e),
                refreshing: false,
                ts: Date.now(),
              },
            },
            MAX_CUSTOM_ENTRIES
          )
        );
      } finally {
        zaiInflight.current.delete(inflightKey);
      }
    },
    // 注意不含 currency：花费是双货币一次算齐的，切货币只需展示层换字段，
    // 不需要重刷数据；若把 currency 列进依赖会导致切货币触发全范围刷新风暴（UI 卡顿）
    [syncConfig, syncConfigReady, pricing, fxRate, queryRemoteUsage]
  );

  // Ranges may complete out of order. Only a newer request may change the
  // current login. A late result from an older login cannot restore its rows.
  const cursorSequence = useRef(0);
  const cursorAccepted = useRef({ sequence: 0, period: "" });
  const refreshCursorRange = useCallback((key: string, from: number, to: number) => {
    const epoch = remoteEpochRef.current;
    const inflightKey = `${epoch}|${key}`;
    if (cursorInflight.current.has(inflightKey)) return;
    cursorInflight.current.add(inflightKey);
    const sequence = ++cursorSequence.current;
    setCursorCache(prev => ({
      ...prev, [key]: { ...(prev[key] ?? EMPTY_CURSOR), refreshing: true },
    }));
    const finish = (snapshot: CursorSnapshot | null, error: string | null) => {
      if (epoch !== remoteEpochRef.current) return;
      const period = snapshot?.login_period ?? "";
      const accepted = cursorAccepted.current;
      if (sequence < accepted.sequence && period !== accepted.period) return;
      const reset = !period || accepted.period !== period;
      cursorAccepted.current = { sequence: Math.max(accepted.sequence, sequence), period };
      setCursorCache(prev => trimCustomEntries({
        ...(reset ? {} : prev),
        [key]: { snapshot, error, refreshing: false, ts: Date.now() },
      }, MAX_CUSTOM_ENTRIES));
    };
    fetchCursorUsage(from, to)
      .then(data => finish(data, null), e => finish(null, String(e)))
      .finally(() => {
        cursorInflight.current.delete(inflightKey);
        scheduleAgentQuotaReload();
      });
  }, [scheduleAgentQuotaReload]);

  /**
   * 刷新单个派生来源（Codex / Claude）范围。两者数据链路完全同构，仅数据源
   * 不同，抽成参数化实现（fetchLocal + 远端 source 参数 + 各自缓存）。
   * 复用 z.ai 的 Stats/RemoteUsage 合并函数——快照的 stats/trend 与 z.ai 同构。
   * 远端合并开关与 z.ai 一致：syncEnabled 且设备筛选非 "local" 时拉
   * remote_usage(source=...)；本地未安装时软失败，远端有数据仍展示远端；
   * 完全无数据才记录 error。rate_limits 始终保持本地值。
   */
  const refreshAgentRange = useCallback(
    async (
      agent: {
        source: "codex" | "claude";
        label: string;
        fetchLocal: (
          from: number,
          to: number,
          bucket: TrendBucket
        ) => Promise<AgentSnapshot>;
        inflight: Set<string>;
        setCache: React.Dispatch<
          React.SetStateAction<Record<string, AgentEntry>>
        >;
      },
      df: string,
      key: string,
      from: number,
      to: number,
      bucket: TrendBucket
    ) => {
      const { source, label, fetchLocal, inflight, setCache } = agent;
      if (!syncConfigReady) return;
      const epoch = remoteEpochRef.current;
      const config = syncConfig;
      const remotePlan = compareRemotePlan(config, df);
      if (remotePlan.resetToLocal) return;
      const inflightKey = `${epoch}|${key}`;
      if (inflight.has(inflightKey)) return;
      inflight.add(inflightKey);
      setCache((prev) => ({
        ...prev,
        [key]: { ...(prev[key] ?? EMPTY_AGENT), refreshing: true },
      }));

      // 本地命令错误单独记录（未安装等）：远端有数据时仍可展示，不整体失败
      let localError: string | null = null;
      // 用对象盒子承接 then 回调里的赋值：回调内赋值不参与控制流分析，
      // 直接用 let 会被 TS 收窄成初始 null，后面无法安全解引用 stats/trend
      const localBox: { snapshot: AgentSnapshot | null } = { snapshot: null };
      try {
        let remote: RemoteUsage | null = null;

        const wantLocal = df === "all" || df === "local";
        const wantRemote = remotePlan.useRemote;

        const tasks: Promise<unknown>[] = [];
        if (wantLocal) {
          tasks.push(
            fetchLocal(from, to, bucket)
              .then((s) => (localBox.snapshot = s))
              .catch((e) => {
                localError = String(e);
              })
          );
        }
        if (wantRemote && config) {
          const isSpecificRemote = df !== "all";
          tasks.push(
            queryRemoteUsage(config, df, epoch, from, to, bucket, source)
              .then((r) => (remote = r))
              .catch((e) => {
                if (isSpecificRemote) throw e;
                // "全部"模式：远端失败静默，仅用本地数据
              })
          );
        }

        await Promise.all(tasks);
        if (epoch !== remoteEpochRef.current) return;
        const local = localBox.snapshot;

        // 合并本地 + 远端（与 z.ai 同款三分支）
        let snapshot: AgentSnapshot | null;
        if (df === "local") {
          snapshot = local;
        } else if (remote && !local) {
          snapshot = {
            stats: remoteToStats(remote),
            trend: remoteTrendToLocal(remote, pricing, fxRate, bucket),
            rate_limits: null,
          };
        } else if (local && remote) {
          snapshot = {
            no_local_logs: local.no_local_logs && !hasRemoteUsage(remote),
            stats: mergeStats(local.stats, remote),
            trend: mergeTrend(local.trend, remote, pricing, fxRate, bucket),
            rate_limits: local.rate_limits,
          };
        } else {
          snapshot = local;
        }

        if (epoch === remoteEpochRef.current) setCache((prev) =>
          trimCustomEntries(
            {
              ...prev,
              [key]: {
                snapshot,
                // 有数据（含仅远端）即清错误；完全无数据时透出本地错误
                error: snapshot
                  ? null
                  : localError ?? tRef.current("stats.noDataFor", { name: label }),
                refreshing: false,
                ts: Date.now(),
              },
            },
            MAX_CUSTOM_ENTRIES
          )
        );
      } catch (e) {
        if (epoch === remoteEpochRef.current) setCache((prev) =>
          trimCustomEntries(
            {
              ...prev,
              [key]: {
                ...(prev[key] ?? EMPTY_AGENT),
                error: String(e),
                refreshing: false,
                ts: Date.now(),
              },
            },
            MAX_CUSTOM_ENTRIES
          )
        );
      } finally {
        inflight.delete(inflightKey);
        scheduleAgentQuotaReload();
      }
    },
    [syncConfig, syncConfigReady, pricing, fxRate, scheduleAgentQuotaReload, queryRemoteUsage]
  );

  const [codexLive, fetchLocalCodex] = useLoginUsage(fetchCodexUsage);
  const refreshCodexRange = useCallback(
    (
      df: string,
      key: string,
      from: number,
      to: number,
      bucket: TrendBucket
    ) =>
      refreshAgentRange(
        {
          source: "codex",
          label: "Codex",
          fetchLocal: fetchLocalCodex,
          inflight: codexInflight.current,
          setCache: setCodexCache,
        },
        df,
        key,
        from,
        to,
        bucket
      ),
    [refreshAgentRange, fetchLocalCodex]
  );

  const [claudeLive, fetchLocalClaude] = useLoginUsage(fetchClaudeUsage);
  const [kimiLive, fetchLocalKimi] = useLoginUsage(fetchKimiUsage);

  // The primary Kimi card is updated by the CLI usage request. Notify other
  // windows on changes, including sign-out, without broadcasting account data.
  const lastKimiReading = useRef<string>("null");
  useEffect(() => {
    const reading = JSON.stringify(kimiLive?.rate_limits ?? null);
    if (lastKimiReading.current === reading) return;
    lastKimiReading.current = reading;
    void emit(PROVIDER_HISTORY_UPDATED, { provider: "kimi" }).catch(() => {});
  }, [kimiLive]);

  const refreshClaudeRange = useCallback(
    (
      df: string,
      key: string,
      from: number,
      to: number,
      bucket: TrendBucket
    ) =>
      refreshAgentRange(
        {
          source: "claude",
          label: "Claude",
          fetchLocal: fetchLocalClaude,
          inflight: claudeInflight.current,
          setCache: setClaudeCache,
        },
        df,
        key,
        from,
        to,
        bucket
      ),
    [refreshAgentRange, fetchLocalClaude]
  );

  /**
   * 刷新单个「本地采集型」来源的范围（Kimi / DSH / OpenCode / MiniMax Code
   * 四源同构：快照只有 stats / trend）。主体是模块级
   * refreshLocalCollectRangeImpl（异步泛型函数不能直接当 useCallback 回调），
   * 这里只负责把当前闭包里的同步配置/价格/汇率/文案绑进去。
   * 取数与合并口径与 refreshAgentRange 完全一致：
   * - df === "all"：本机 + 远端其他设备（exclude_device = 本机设备）；
   * - df === "local"：仅本机，不发远端请求；
   * - df === <device_id>：仅远端该设备（本机命令不发）。
   * 这四个来源的明细都已在 sync.rs 里按各自的 source 名上传（server 白名单
   * 同值）：kimi / dsh / opencode / minimaxcode——后两个与 UI 侧 AgentId
   * （opencodego / minimax）异名，别写错。
   */
  const refreshLocalCollectRange = useCallback(
    <T extends LocalCollectSnapshot,>(
      agent: LocalCollectAgent<T>,
      df: string,
      key: string,
      from: number,
      to: number,
      bucket: TrendBucket
    ) => {
      if (!syncConfigReady) return;
      const epoch = remoteEpochRef.current;
      const config = syncConfig;
      if (compareRemotePlan(config, df).resetToLocal) return;
      void refreshLocalCollectRangeImpl(agent, df, key, from, to, bucket, {
        syncConfig: config,
        scopeEpoch: epoch,
        isCurrent: () => epoch === remoteEpochRef.current,
        remoteUsage: (f, t, b, targetDf, source) =>
          queryRemoteUsage(config, targetDf, epoch, f, t, b, source ?? undefined),
        pricing,
        fxRate,
        noDataText: (label) =>
          tRef.current("stats.noDataFor", { name: label }),
        onSettled: scheduleAgentQuotaReload,
      });
    },
    [syncConfig, syncConfigReady, pricing, fxRate, scheduleAgentQuotaReload, queryRemoteUsage]
  );

  /**
   * 刷新单个 Kimi 范围：本机 ~/.kimi-code 会话 + 远端同来源（source="kimi"）
   * 合并，形态与 refreshAgentRange 一致。key 带 df 前缀（与 codex/claude
   * 同款调用），df 同时决定远端取数语义（见 refreshLocalCollectRange）。
   * 成功后照旧重读 Agent 额度增量：Kimi 是四个来源里唯一有额度窗口
   * （rate_limits）的，其余三源该参数为 false。
   */
  const refreshKimiRange = useCallback(
    (
      df: string,
      key: string,
      from: number,
      to: number,
      bucket: TrendBucket
    ) =>
      refreshLocalCollectRange(
        {
          source: "kimi",
          label: "Kimi Code",
          fetchLocal: fetchLocalKimi,
          inflight: kimiInflight.current,
          setCache: setKimiCache,
          // 订阅额度来自本机 OAuth 查询（远端只有明细）→ 仅远端时置空
          makeRemoteOnly: (remote, pricing, fxRate, bucket) => ({
            stats: remoteToStats(remote),
            trend: remoteTrendToLocal(remote, pricing, fxRate, bucket),
            rate_limits: null,
            rate_limits_error: null,
          }),
          reloadAgentQuota: true,
        },
        df,
        key,
        from,
        to,
        bucket
      ),
    [refreshLocalCollectRange, fetchLocalKimi]
  );

  /**
   * 刷新单个 DSH（DeepSeek Harness）范围：本机 ~/.dsh 会话 + 远端同来源
   * （source="dsh"）合并，形态与 refreshKimiRange 完全一致（走同一个
   * refreshLocalCollectRange），df 同时决定远端取数语义。
   * 与 Kimi 的唯一差异：reloadAgentQuota 为 false——dsh 没有任何额度窗口
   * （无 rate_limits），其查询不写入 agent 额度快照，重读历史纯属空转。
   */
  const refreshDshRange = useCallback(
    (
      df: string,
      key: string,
      from: number,
      to: number,
      bucket: TrendBucket
    ) =>
      refreshLocalCollectRange(
        {
          source: "dsh",
          label: "DeepSeek Harness",
          fetchLocal: fetchDshUsage,
          inflight: dshInflight.current,
          setCache: setDshCache,
          // 无额度字段可保留：仅远端时就是纯 stats/trend 快照
          makeRemoteOnly: (remote, pricing, fxRate, bucket) => ({
            stats: remoteToStats(remote),
            trend: remoteTrendToLocal(remote, pricing, fxRate, bucket),
          }),
          reloadAgentQuota: false,
        },
        df,
        key,
        from,
        to,
        bucket
      ),
    [refreshLocalCollectRange]
  );

  // Copilot usage stays local. Range refreshes must never start the CLI.
  const refreshCopilotRange = useCallback(
    (df: string, key: string, from: number, to: number, bucket: TrendBucket) =>
      refreshLocalCollectRange(
        {
          source: null,
          label: "GitHub Copilot CLI",
          fetchLocal: fetchCopilotUsage,
          inflight: copilotInflight.current,
          setCache: setCopilotCache,
          reloadAgentQuota: false,
        },
        df, key, from, to, bucket
      ),
    [refreshLocalCollectRange]
  );

  const refreshGeminiRange = useCallback(
    (df: string, key: string, from: number, to: number, bucket: TrendBucket) =>
      refreshLocalCollectRange(
        {
          source: null,
          label: "Gemini CLI",
          fetchLocal: fetchGeminiUsage,
          inflight: geminiInflight.current,
          setCache: setGeminiCache,
          reloadAgentQuota: false,
        },
        df, key, from, to, bucket
      ),
    [refreshLocalCollectRange]
  );

  /**
   * 刷新单个 OpenCode 范围：本机 opencode.db + 远端同来源（source="opencode"，
   * 注意不是 UI 侧 AgentId `opencodego`）合并，形态与 refreshDshRange 完全一致
   * （走同一个 refreshLocalCollectRange）。reloadAgentQuota 为 false：本地用量
   * 查询不写 agent 额度快照（Go 套餐额度走 providerQuota 那条独立链路）。
   */
  const refreshOpencodeRange = useCallback(
    (
      df: string,
      key: string,
      from: number,
      to: number,
      bucket: TrendBucket
    ) =>
      refreshLocalCollectRange(
        {
          source: "opencode",
          label: "OpenCode",
          fetchLocal: fetchOpencodeUsage,
          inflight: opencodeInflight.current,
          setCache: setOpencodeCache,
          makeRemoteOnly: (remote, pricing, fxRate, bucket) => ({
            stats: remoteToStats(remote),
            trend: remoteTrendToLocal(remote, pricing, fxRate, bucket),
          }),
          reloadAgentQuota: false,
        },
        df,
        key,
        from,
        to,
        bucket
      ),
    [refreshLocalCollectRange]
  );

  /**
   * 刷新单个 MiniMax Code 范围：本机 ~/.minimax + 远端同来源
   * （source="minimaxcode"）合并，形态与 refreshOpencodeRange 完全一致（走同一
   * 个 refreshLocalCollectRange）。reloadAgentQuota 为 false：本地用量查询不写
   * agent 额度快照（套餐额度走 providerQuota["minimax"] 那条独立链路）。
   */
  const refreshMinimaxcodeRange = useCallback(
    (
      df: string,
      key: string,
      from: number,
      to: number,
      bucket: TrendBucket
    ) =>
      refreshLocalCollectRange(
        {
          source: "minimaxcode",
          label: "MiniMax Code",
          fetchLocal: fetchMinimaxcodeUsage,
          inflight: minimaxcodeInflight.current,
          setCache: setMinimaxcodeCache,
          makeRemoteOnly: (remote, pricing, fxRate, bucket) => ({
            stats: remoteToStats(remote),
            trend: remoteTrendToLocal(remote, pricing, fxRate, bucket),
          }),
          reloadAgentQuota: false,
        },
        df,
        key,
        from,
        to,
        bucket
      ),
    [refreshLocalCollectRange]
  );

  // Z.ai 今日增量有三处展示/回退：loadQuota 的 todayDelta、account_quotas
  // 条目里的 today_delta、loadAccountTodayDeltas 的合并值。各自记录数据归属日，
  // 跨日只清增量，不清账号信息、可用套餐与剩余额度，也不碰自动切换。
  const expireStaleZaiTodayDeltas = useCallback(() => {
    const nowDay = todayStartMs();
    setTodayDeltaState(prev => (
      prev && prev.dayStart !== nowDay ? null : prev
    ));
    if (
      accountQuotasDayStartRef.current !== null
      && accountQuotasDayStartRef.current !== nowDay
    ) {
      accountQuotasDayStartRef.current = null;
      setAccountQuotas(prev => clearAccountTodayDeltas(prev));
    }
    if (
      accountTodayDeltasDayStartRef.current !== null
      && accountTodayDeltasDayStartRef.current !== nowDay
    ) {
      accountTodayDeltasDayStartRef.current = null;
      setAccountTodayDeltas(prev => (Object.keys(prev).length ? {} : prev));
    }
  }, []);

  // Quota 数据加载（与范围无关，每次调用会采样写入 quota_history）。
  const loadQuota = useCallback(() => {
    const reqId = ++quotaReqId.current;
    expireStaleZaiTodayDeltas();
    fetchQuota()
      .then((r) => {
        expireStaleZaiTodayDeltas();
        if (reqId !== quotaReqId.current) return;
        quotaTsRef.current = Date.now();
        setQuota(r);
        setQuotaError(null);
        // 额度刷新成功后顺带读今日增量（快照由 fetch_quota 采样写入）
        // 归属日取实际发起 getTodayDelta 的时刻，而不是 fetchQuota 发起时刻。
        const deltaDayStart = todayStartMs();
        getTodayDelta().then((delta) => {
          expireStaleZaiTodayDeltas();
          if (
            reqId !== quotaReqId.current
            || !isAgentQuotaDayCurrent(deltaDayStart)
          ) return;
          setTodayDeltaState({ delta, dayStart: deltaDayStart });
        }).catch(() => { expireStaleZaiTodayDeltas(); });
        // 额度用满自动切换只挂在成功路径：自动切换执行期间（约 8-15s）live
        // 查询可能超时失败，失败路径不检查，天然不会误触发
        maybeAutoSwitchRef.current(r);
      })
      .catch((e) => {
        expireStaleZaiTodayDeltas();
        if (reqId !== quotaReqId.current) return;
        setQuotaError(String(e));
      });
  }, [expireStaleZaiTodayDeltas]);

  // 多账号额度加载（读各账号快照里的凭证并行查询，查询成功会写带指纹的
  // 历史采样——各账号"今日增量"的数据源，读路径按指纹过滤互不污染）。
  // 失败静默保留旧值：账号级失败原因在各条目 error 字段里，不设全局 error。
  const loadAccountQuotas = useCallback(() => {
    const reqId = ++accountQuotasReqId.current;
    const dayStart = todayStartMs();
    expireStaleZaiTodayDeltas();
    fetchAccountQuotas()
      .then((r) => {
        expireStaleZaiTodayDeltas();
        if (reqId !== accountQuotasReqId.current) return;
        const accepted = acceptAccountQuotasForDay(r, dayStart);
        if (accepted.current) {
          accountQuotasTsRef.current = Date.now();
          accountQuotasDayStartRef.current = dayStart;
        } else {
          accountQuotasDayStartRef.current = null;
        }
        setAccountQuotas(accepted.entries);
      })
      .catch(() => { expireStaleZaiTodayDeltas(); });
  }, [expireStaleZaiTodayDeltas]);

  useEffect(() => {
    const subscription = listen("zbar://account-changed", () => {
      ++quotaReqId.current;
      ++accountQuotasReqId.current;
      ++accountTodayDeltasReqId.current;
      quotaTsRef.current = 0;
      accountQuotasDayStartRef.current = null;
      accountTodayDeltasDayStartRef.current = null;
      setQuota(null);
      // 切号后今天的全局增量归新账号；清掉旧账号的待写盘值和已有缓存，
      // 否则 B 刷新失败/隐藏/重启时 A 的 zbar-today-delta 会复活。
      discardPersisted("zbar-today-delta");
      setTodayDeltaState(null);
      setAccountQuotas([]);
      setAccountTodayDeltas({});
      loadQuota();
      loadAccountQuotas();
    });
    return () => { void subscription.then((unlisten) => unlisten()); };
  }, [loadQuota, loadAccountQuotas]);

  /**
   * 额度用满自动切换检查（无人值守，只在 loadQuota 成功路径调用）：
   * 当前账号 5h 额度用满 → 按算法挑一个「立即可用」的其他账号切换并系统通知。
   * 防抖：autoSwitching 重入保护 + 冷却时间戳 + 多账号数据未就绪直接跳过
   * （不算失败、不进冷却）。与 AccountsCard 手动切换的并发靠事务内前提校验
   * 兜底：请求携带触发时的当前指纹（expectFingerprint），等锁期间用户先手动
   * 切换了账号则后端取消本次自动切换，不会覆盖用户的选择。
   */
  const maybeAutoSwitch = useCallback(
    (fresh: QuotaResult) => {
      // 开关现读（不缓存）：设置页切换开关后即时生效，与 locale 读取同模式
      if (!readAutoSwitchEnabled()) return;
      if (autoSwitchingRef.current) return;
      // 5h 窗口缺失（接口异常）或未用满（<100%）不触发
      const h5 = fresh.hour5;
      if (!h5 || h5.percentage < 100) return;
      // 多账号额度未就绪（冷启动首轮未跑，ts=0）或数据已过期（面板长期隐藏、
      // 轮询被节流）：直接返回，不算失败不冷却——拿旧数据挑目标会误切
      if (
        accountQuotasMergedRef.current.length === 0 ||
        accountQuotasTsRef.current === 0 ||
        Date.now() - accountQuotasTsRef.current > 5 * 60_000
      ) {
        return;
      }
      if (Date.now() < autoSwitchCooldownUntilRef.current) return;

      // 无人值守只切「立即可用」账号（readyOnly）：切过去还要等 5h 重置没有意义
      const pick = pickAutoSwitchTarget(accountQuotasMergedRef.current, {
        readyOnly: true,
      });
      if (!pick) {
        autoSwitchCooldownUntilRef.current = Date.now() + 30 * 60_000;
        writeAutoSwitchLog({
          ts: Date.now(),
          to: null,
          ok: false,
          reasonKey: "quotaFull",
        });
        window.dispatchEvent(new Event(AUTO_SWITCH_DONE_EVENT));
        // 通知单独 2 小时节流（见 lastNoTargetNotifyTsRef 注释）；冷却仍 30
        // 分钟，继续挡住 30s 轮询的重复触发
        if (Date.now() - lastNoTargetNotifyTsRef.current >= 2 * 3_600_000) {
          lastNoTargetNotifyTsRef.current = Date.now();
          void showNotification(
            "AgentHUD",
            tRef.current("settings.accountsAutoNotifyFail")
          ).catch(() => {});
        }
        return;
      }

      // 触发时观察到的当前登录指纹：随请求带给后端做事务内前提校验。找不到
      // 当前账号条目（数据异常）时不传，退化为无前提校验的普通切换
      const expectFingerprint =
        accountQuotasMergedRef.current.find((e) => e.is_current)
          ?.fingerprint ?? null;

      autoSwitchingRef.current = true;
      void (async () => {
        try {
          await switchAccount(
            pick.entry.id,
            expectFingerprint ?? undefined
          );
          // 成功后短暂冷却：给刚触发的 loadAccountQuotas 一点时间刷新各条目
          // is_current，避免下一轮 30s 检查在未更新的列表里把刚切走的旧账号
          // 又当成候选目标
          autoSwitchCooldownUntilRef.current = Date.now() + 90_000;
          writeAutoSwitchLog({
            ts: Date.now(),
            to: pick.entry.display_name,
            ok: true,
            reasonKey: "quotaFull",
          });
          window.dispatchEvent(new Event(AUTO_SWITCH_DONE_EVENT));
          void showNotification(
            "AgentHUD",
            tRef.current("settings.accountsAutoNotifyOk", {
              name: pick.entry.display_name,
            })
          ).catch(() => {});
          // 立即刷新多账号额度（新当前账号条目与 is_current 标记）
          loadAccountQuotas();
        } catch (e) {
          const msg = String(e);
          if (msg.includes("登录态已变化")) {
            // 前提校验取消：本请求等锁期间登录态已被其他切换（多为用户手动
            // 切换）改变，本次自动切换作废——不通知、不写失败日志、不冷却。
            // 文案判断与 Rust 侧 accounts.rs switch_account 的固定错误文案
            // 约定，两侧勿单独改动
            return;
          }
          autoSwitchCooldownUntilRef.current = Date.now() + 30 * 60_000;
          writeAutoSwitchLog({
            ts: Date.now(),
            to: null,
            ok: false,
            reasonKey: "quotaFull",
          });
          window.dispatchEvent(new Event(AUTO_SWITCH_DONE_EVENT));
          // 通知直接透传后端错误（多为中文事务错误），比固定文案更可诊断
          void showNotification("AgentHUD", msg).catch(() => {});
        } finally {
          autoSwitchingRef.current = false;
        }
      })();
    },
    [loadAccountQuotas]
  );
  maybeAutoSwitchRef.current = maybeAutoSwitch;

  /** 账号锚点缓存：每个本地日只取一次"今日 0 点前 ANCHOR_MAX_AGE_MS 窗口"的
   *  采样作为锚点候选（60s 轮询主查询只查今日，锚点窗口若每轮都拉，晚间一天
   *  数千条采样再多拉一整天的量不可接受；跨天运行时 dayStart 变化自然触发
   *  重取）。scope 绑定同步身份，同步开关/设备变化时自动失效重取。
   *  anchors 供合并序列使用、localAnchors 供"换本机源"分支使用——锚点必须与
   *  所在序列同源（合并锚点含远端设备、本机锚点仅本机），口径才不混。 */
  const accountAnchorsRef = useRef<{
    dayStart: number;
    scope: string;
    promise: Promise<{
      anchors: Map<string, QuotaSnapshot & { account: string }>;
      localAnchors: Map<string, QuotaSnapshot & { account: string }>;
    }>;
  } | null>(null);

  /** 各账号今日增量（多端合并）：本机全部账号快照 + 远端其他设备的快照
   *  （排除本机设备防重复），按账号指纹分组、时间升序分段累计今日增量——
   *  遇 weekly_pct 回落（周重置/重置券/补差价等重置事件）即结算当前段并开
   *  新段，增量 = Σ(段末 − 段首)，多段累计可超过 100。之所以不用"峰值 −
   *  首条"：回落会让峰值冻结在重置前的最高点，用到 100% 后用重置券后徽标
   *  从此恒定不动；当天周重置还会让首条与峰值分属两个额度周期。
   *  额度百分比是账号服务端总量而非设备增量，多设备采样互补合并后
   *  分段语义仍正确——本机离线时段其他设备的消耗由此补全。
   *  数据源异常防护：回落次数超过 MAX_DROP_SEGMENTS 的账号判定多设备数据
   *  打架（"回落 = 重置"只在数据源可信时成立），此时**改用仅本机序列重算**；
   *  本机今天没采样该账号才退回合并序列"峰值 − 首条"有界兜底。取舍：有界
   *  回退的峰值同样可能取自脏值（线上实测：本机实际已用 43%，合并序列的
   *  脏峰值却给出 87%），所以正确做法是换数据源而不是换公式——本机是用户
   *  当前查看的设备、凭证链路已在 1.5.5 收紧，可信度高于来源不明的远端
   *  批量数据；本机恰是脏源时不完美，属可接受取舍（详见循环内说明）。
   *  锚点：每个本地日取一次"今日 0 点前 24h 窗口"的采样（合并序列与仅本机
   *  序列各有各的锚点，同源才不混口径），满足 24h 年龄上限的账号把锚点前置
   *  到今日序列开头再走上述算法，修复"零点 ~ 今日首条采样"空档消耗两边都
   *  不算的漏账（与后端 quota_history::ANCHOR_MAX_AGE_MS 同值，两端勿单独改动；
   *  已知取舍：跨零点空档内的消耗无法区分发生在零点前还是零点后，统一归到
   *  恢复采样的这一天）。
   *  与后端 quota_history::today_deltas_from 同口径（同一分段算法、同一
   *  回落上限）；差异：后端只读本机 quota_history、没有远端合并，前端在
   *  异常路径多了"换回本机源"这一步，两端算法本身勿单独改动。
   *  失败静默保留旧值（后端 account_quotas 的本机 today_delta 仍在兜底）。 */
  const accountTodayScope = `${syncBaseIdentity(syncConfig) ?? ""}|${compareRemotePlan(syncConfig, "all").useRemote ? "1" : "0"}|${syncConfig?.device_id ?? ""}`;
  accountTodayScopeRef.current = accountTodayScope;
  const loadAccountTodayDeltas = useCallback(() => {
    if (!syncConfigReady) return;
    const reqId = ++accountTodayDeltasReqId.current;
    const { from, to } = agentQuotaRequestBounds();
    expireStaleZaiTodayDeltas();
    const localPromise = getQuotaHistory(true, from);
    const wantRemote = compareRemotePlan(syncConfig, "all").useRemote;
    const remotePromise = wantRemote && syncConfig
      ? remoteSnapshots(from, to, {
          excludeDevice: syncConfig.device_id,
        }).catch(() => [])
      : Promise.resolve([]);
    // 锚点候选：每个本地日只取一次"今日 0 点前 ANCHOR_MAX_AGE_MS 窗口"的采样，
    // dayStart 变化（跨天运行）或同步身份变化（scope）时重新获取
    const scope = accountTodayScope;
    const cachedAnchors = accountAnchorsRef.current;
    let anchorsPromise: Promise<{
      anchors: Map<string, QuotaSnapshot & { account: string }>;
      localAnchors: Map<string, QuotaSnapshot & { account: string }>;
    }>;
    if (cachedAnchors && cachedAnchors.dayStart === from && cachedAnchors.scope === scope) {
      anchorsPromise = cachedAnchors.promise;
    } else {
      const anchorFrom = from - ANCHOR_MAX_AGE_MS;
      const anchorLocalPromise = getQuotaHistory(true, anchorFrom);
      const anchorRemotePromise = wantRemote && syncConfig
        ? remoteSnapshots(anchorFrom, from - 1, {
            excludeDevice: syncConfig.device_id,
          }).catch(() => [])
        : Promise.resolve([]);
      anchorsPromise = Promise.all([anchorLocalPromise, anchorRemotePromise])
        .then(([local, remote]) => {
          // 锚点必须严格早于今日 0 点（本机查询窗口含今日数据，需过滤掉）
          const isAnchorOfAccount = (
            s: QuotaSnapshot
          ): s is QuotaSnapshot & { account: string } =>
            typeof s.account === "string" && !!s.account && s.ts < from;
          // 本机锚点：后端 load_all 按 ts 升序返回，遍历覆盖写 = 每账号 0 点前最后一条
          const localAnchors = new Map<
            string,
            QuotaSnapshot & { account: string }
          >();
          for (const s of local) {
            if (isAnchorOfAccount(s)) localAnchors.set(s.account, s);
          }
          // 合并锚点：本机 + 远端其他设备，按 (ts, account) 去重、时间升序后
          // 覆盖写 = 每账号最后一条（去重/排序/本机优先口径与主查询的合并序列一致）
          const seen = new Set<string>();
          const anchors = new Map<
            string,
            QuotaSnapshot & { account: string }
          >();
          for (const s of [...local, ...remote]
            .filter(isAnchorOfAccount)
            .sort((a, b) => a.ts - b.ts)) {
            const key = `${s.ts}|${s.account}`;
            if (seen.has(key)) continue;
            seen.add(key);
            anchors.set(s.account, s);
          }
          return { anchors, localAnchors };
        })
        // 锚点获取失败按空处理：增量退回"今日首条起算"的旧口径，不影响主查询；
        // 同时把锚点缓存重置回 null（仅当缓存仍指向本轮 promise），空结果
        // 不按 {dayStart, scope} 键控缓存一整天，下一轮轮询可以重试
        .catch(() => {
          if (accountAnchorsRef.current?.promise === anchorsPromise) {
            accountAnchorsRef.current = null;
          }
          return {
            anchors: new Map<string, QuotaSnapshot & { account: string }>(),
            localAnchors: new Map<string, QuotaSnapshot & { account: string }>(),
          };
        });
      accountAnchorsRef.current = { dayStart: from, scope, promise: anchorsPromise };
    }
    Promise.all([localPromise, remotePromise, anchorsPromise])
      .then(([local, remote, { anchors, localAnchors }]) => {
        expireStaleZaiTodayDeltas();
        if (
          reqId !== accountTodayDeltasReqId.current
          || scope !== accountTodayScopeRef.current
          || !isAgentQuotaDayCurrent(from)
        ) return;
        // 只取今日 + 带账号指纹的采样（无指纹的旧版快照归属不明，不参与）
        const isTodayOfAccount = (
          s: QuotaSnapshot
        ): s is QuotaSnapshot & { account: string } =>
          typeof s.account === "string" && !!s.account && s.ts >= from && s.ts < to;
        // 本机序列：独立保留、不与远端 concat（合并序列数据源打架时要用它
        // 重算）。后端 load_all 已按 ts 升序返回，过滤不改变顺序，可直接计算
        const localList = local.filter(isTodayOfAccount);
        // 合并序列：本机 + 远端其他设备，按 (ts, account) 去重后时间升序
        const seen = new Set<string>();
        const mergedList = [...local, ...remote]
          .filter(isTodayOfAccount)
          .sort((a, b) => a.ts - b.ts)
          .filter((s) => {
            const key = `${s.ts}|${s.account}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        // 两个序列各自按账号分组（组内已按 ts 升序）
        const groupByAccount = (
          list: (QuotaSnapshot & { account: string })[]
        ) => {
          const groups = new Map<
            string,
            (QuotaSnapshot & { account: string })[]
          >();
          for (const s of list) {
            const g = groups.get(s.account);
            if (g) g.push(s);
            else groups.set(s.account, [s]);
          }
          return groups;
        };
        const mergedGroups = groupByAccount(mergedList);
        const localGroups = groupByAccount(localList);
        // 回落统计（回落 = cur < prev）：回落次数判定与峰值回退共用一次遍历
        const statsOf = (snaps: (QuotaSnapshot & { account: string })[]) => {
          let drops = 0;
          const first = snaps[0].weekly_pct;
          let peak = first;
          for (let i = 1; i < snaps.length; i += 1) {
            const pct = snaps[i].weekly_pct;
            if (pct < snaps[i - 1].weekly_pct) drops += 1;
            if (pct > peak) peak = pct;
          }
          return { drops, first, peak };
        };
        // 分段累计：segStart = 当前段首值，last = 上一条值。
        // 低于上一条 = 一次回落（调用方已保证回落次数 ≤ MAX_DROP_SEGMENTS，
        // 即每次回落都可信为真实重置事件）：先结算上一段再从此条开新段；
        // 段内单调不减，差值天然非负。遍历结束结算最后一段。
        const segmentedOf = (
          snaps: (QuotaSnapshot & { account: string })[]
        ): [number, number] => {
          let segStart = snaps[0].weekly_pct;
          let last = segStart;
          let total = 0;
          for (let i = 1; i < snaps.length; i += 1) {
            const pct = snaps[i].weekly_pct;
            if (pct < last) {
              total += Math.max(0, last - segStart);
              segStart = pct;
            }
            last = pct;
          }
          // 单段序列即 末值 − 首值，与旧公式一致
          total += Math.max(0, last - segStart);
          return [Math.max(0, total), snaps.length];
        };
        // 锚点前置：构造扩展序列。仅当锚点属于该账号且 今日首条.ts − 锚点.ts
        // <= ANCHOR_MAX_AGE_MS 时前置（锚点 ts 已保证早于今日 0 点）；前置后
        // 原封不动走上方现有算法（回落统计、MAX_DROP_SEGMENTS 上限、分段累计）
        // ——若空档内发生过重置（首条值 < 锚点值），回落切段天然把锚点单独成段、
        // 贡献 0。与后端 quota_history::today_deltas_from 同口径，两端勿单独改动。
        const extOf = (
          snaps: (QuotaSnapshot & { account: string })[],
          anchorMap: Map<string, QuotaSnapshot & { account: string }>
        ) => {
          const anchor = anchorMap.get(snaps[0].account);
          if (!anchor || snaps[0].ts - anchor.ts > ANCHOR_MAX_AGE_MS) return snaps;
          return [anchor, ...snaps];
        };
        const out: Record<string, [number, number]> = {};
        for (const [acc, snaps] of mergedGroups) {
          // 合并序列可信（回落次数是真实重置量级）→ 用合并结果（含合并锚点），
          // 多设备互补语义不变
          const ext = extOf(snaps, anchors);
          const ms = statsOf(ext);
          if (ms.drops <= MAX_DROP_SEGMENTS) {
            out[acc] = segmentedOf(ext);
            continue;
          }
          // 数据源打架：合并序列不可信。有界 ≠ 正确——回退公式的峰值同样
          // 取自脏值（线上实测：本机实际已用 43%，合并序列的脏峰值给出 87%），
          // 正确做法是**换数据源**：改用仅本机序列重算（含该账号的本机锚点，
          // 与序列同源），同样走"回落统计 + 分段累计/超限回退"完整算法。
          // 取舍：本机是用户当前查看的设备、凭证链路已在 1.5.5 收紧，
          // 可信度高于来源不明的远端批量数据；本机恰是脏源时不完美，
          // 属可接受取舍（详见函数文档注释）
          const localSnaps = localGroups.get(acc);
          const extLocal = localSnaps ? extOf(localSnaps, localAnchors) : null;
          if (extLocal && extLocal.length >= 2) {
            const ls = statsOf(extLocal);
            if (ls.drops <= MAX_DROP_SEGMENTS) {
              out[acc] = segmentedOf(extLocal);
            } else {
              // 本机序列自己也异常：无更可信的源可用，只能取有界值
              out[acc] = [Math.max(0, ls.peak - ls.first), extLocal.length];
            }
            continue;
          }
          // 本机今天没采样该账号（非当前账号且 5 分钟轮询未覆盖等；或仅 1 条
          // 且无锚点可凑足 2 条）：退回合并序列"峰值 − 首条"有界兜底
          // （≤100，宁可少算不显示爆炸值）
          out[acc] = [Math.max(0, ms.peak - ms.first), ext.length];
        }
        accountTodayDeltasDayStartRef.current = from;
        setAccountTodayDeltas(out);
      })
      .catch(() => { expireStaleZaiTodayDeltas(); });
  }, [syncConfigReady, syncConfig, accountTodayScope, expireStaleZaiTodayDeltas]);

  // 同步身份变化后，旧请求不能再写合并值；清的是增量 map，不是账户/额度。
  useEffect(() => {
    accountTodayDeltasReqId.current += 1;
    accountTodayDeltasDayStartRef.current = null;
    setAccountTodayDeltas({});
  }, [accountTodayScope]);

  // Remote snapshots lack a verifiable login marker. Keep the midnight
  // baseline local and reload it when the active subscription changes.
  const agentQuotaAnchorsRef = useRef<{
    dayStart: number;
    scope: string;
    promise: Promise<AgentQuotaSnapshot[]>;
  } | null>(null);
  const quotaScope = JSON.stringify([
    codexLive?.rate_limits?.login_period, claudeLive?.rate_limits?.login_period,
    kimiLive?.rate_limits?.login_period, cursorCache[rangeKey(preset, custom)]?.snapshot?.login_period,
  ]);
  // 按“已展示值的归属日”清理，不看请求代号；今天的新结果写回后，旧请求的
  // 迟到回调或延迟的日界定时器都不会误清它。
  const expireStaleAgentQuotaDeltas = useCallback(() => {
    if (
      agentQuotaDayStartRef.current !== null
      && !isAgentQuotaDayCurrent(agentQuotaDayStartRef.current)
    ) {
      agentQuotaDayStartRef.current = null;
      setAgentQuotaDeltas({});
    }
  }, []);
  const loadAgentQuotaDeltas = useCallback(() => {
    if (!agentQuotaActiveRef.current) return;
    // 请求序号先行：旧回调从这一刻起不能再发布成功结果。
    const reqId = ++agentQuotaReqId.current;
    expireStaleAgentQuotaDeltas();
    if (deviceFilter !== "local" && deviceFilter !== "all") {
      agentQuotaDayStartRef.current = null;
      setAgentQuotaDeltas({});
      return;
    }
    const { from, to } = agentQuotaRequestBounds();
    const cached = agentQuotaAnchorsRef.current;
    if (!cached || cached.dayStart !== from || cached.scope !== quotaScope) {
      const promise: Promise<AgentQuotaSnapshot[]> = getAgentQuotaHistory(from - ANCHOR_MAX_AGE_MS, from)
        .then(rows => Array.from(latestQuotaAnchors(mergeAgentQuotaSnapshots(rows), from).values()))
        .catch(() => {
          if (agentQuotaAnchorsRef.current?.promise === promise) agentQuotaAnchorsRef.current = null;
          return [];
        });
      agentQuotaAnchorsRef.current = { dayStart: from, scope: quotaScope, promise };
    }
    Promise.all([getAgentQuotaHistory(from, to), agentQuotaAnchorsRef.current!.promise])
      .then(([local, anchors]) => {
        if (!agentQuotaActiveRef.current) return;
        expireStaleAgentQuotaDeltas();
        if (
          reqId !== agentQuotaReqId.current
          || !isAgentQuotaDayCurrent(from)
        ) return;
        agentQuotaDayStartRef.current = from;
        setAgentQuotaDeltas(calculateAgentQuotaDeltas(
          [...anchors, ...mergeAgentQuotaSnapshots(local)], from, to
        ));
      })
      .catch(() => {
        if (!agentQuotaActiveRef.current) return;
        expireStaleAgentQuotaDeltas();
        if (
          reqId === agentQuotaReqId.current
          && isAgentQuotaDayCurrent(from)
        ) {
          agentQuotaDayStartRef.current = null;
          setAgentQuotaDeltas({});
        }
      });
  }, [deviceFilter, expireStaleAgentQuotaDeltas, quotaScope]);

  // 刷新函数定义在数据源刷新函数之后，因此用 ref 让前面的完成回调
  // 能调用到最新的设备筛选与同步配置。
  agentQuotaDeltaRefreshRef.current = loadAgentQuotaDeltas;

  // 设备或同步身份切换时立即作废上一轮结果，避免新筛选器短暂显示旧设备的增量。
  useEffect(() => {
    agentQuotaReqId.current += 1;
    agentQuotaDayStartRef.current = null;
    setAgentQuotaDeltas({});
  }, [deviceFilter, syncConfig?.device_id, syncEnabled]);

  // 本地日界一次性定时器：旧 Agent 增量到点即隐藏，不等 30s 轮询成功。
  // 按下一个本地自然日 0 点重排（DST 日不是固定 24h），不做高频轮询；
  // 恢复可见/聚焦时补查，覆盖休眠、计时器节流和系统时钟跳变。
  useEffect(() => {
    let timer: number | null = null;
    const arm = () => {
      if (timer != null) window.clearTimeout(timer);
      const now = Date.now();
      timer = window.setTimeout(() => {
        timer = null;
        expireStaleAgentQuotaDeltas();
        expireStaleZaiTodayDeltas();
        arm();
      }, Math.max(1, nextLocalDayStartMs(now) - now));
    };
    const onResume = () => {
      if (document.visibilityState !== "visible") return;
      expireStaleAgentQuotaDeltas();
      expireStaleZaiTodayDeltas();
      arm();
    };
    expireStaleAgentQuotaDeltas();
    expireStaleZaiTodayDeltas();
    arm();
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    return () => {
      if (timer != null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
    };
  }, [expireStaleAgentQuotaDeltas, expireStaleZaiTodayDeltas]);

  // 初次加载读取共享同步配置；显式保存/注册/断开/设备管理失效通知到达
  // 时先丢弃旧身份的非本机缓存与在途结果，再重读一次（不轮询，不监听普通
  // 缓存命中/成功读取，避免刷新循环）。
  useEffect(() => {
    let disposed = false;
    const invalidateAndReload = () => {
      if (disposed) return;
      remoteEpochRef.current += 1;
      syncReadReqIdRef.current += 1;
      manualConfigRetryRef.current = false;
      syncConfigRef.current = null;
      clearRemoteScopedCaches();
      setRemoteDevices([]);
      setSyncConfig(null);
      setSyncConfigReady(false);
      readSyncConfig();
    };
    readSyncConfig();
    const unsubscribe = subscribeSyncConfigInvalidated(invalidateAndReload);
    return () => {
      disposed = true;
      unsubscribe();
      syncReadReqIdRef.current += 1;
      remoteEpochRef.current += 1;
    };
  }, [clearRemoteScopedCaches, readSyncConfig]);

  // 同步配置就绪/变更后：all/local 不等待设备清单；具体设备用当前身份的
  // selectableRemoteDevices 清单（最多 5 秒）验证，失败/超时或不存在则安全
  // 回落本机重跑，不向未验证设备发查询。
  useEffect(() => {
    if (!syncConfigReady) return;
    const normalized = normalizeDeviceFilterForConfig(syncConfig, deviceFilter);
    if (normalized !== deviceFilter) {
      setDeviceFilter(normalized);
      return;
    }
    if (!syncConfig || !isRemoteSyncUsable(syncConfig)) {
      setRemoteDevices((prev) => (prev.length ? [] : prev));
      return;
    }
    const identity = remoteDeviceListIdentity(syncConfig);
    if (!identity) return;
    let cancelled = false;
    const epoch = remoteEpochRef.current;
    void requestRemoteDevices(identity).then((list) => {
      if (cancelled || epoch !== remoteEpochRef.current) return;
      if (remoteDeviceListIdentity(syncConfigRef.current) !== identity) return;
      setRemoteDevices(list ?? []);
      if (
        deviceFilter !== "all" &&
        deviceFilter !== "local" &&
        !selectableRemoteDeviceExists(syncConfig, deviceFilter, list)
      ) {
        setDeviceFilter("local");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [syncConfig, syncConfigReady, deviceFilter, deviceListRevision]);

  const currentPreset = useCallback(() => presetRef.current, []);
  const refreshLocalPreset = useCallback((range: RangePreset) => {
    const customRange = customRef.current;
    const [from, to] = resolveRange(range, customRange);
    const key = `${deviceFilter}|${rangeKey(range, customRange)}`;
    const bucket = bucketOf(range);
    for (const refresh of [
      refreshZaiRange, refreshCodexRange, refreshClaudeRange, refreshKimiRange,
      refreshDshRange, refreshCopilotRange, refreshGeminiRange, refreshOpencodeRange, refreshMinimaxcodeRange,
    ]) {
      void refresh(deviceFilter, key, from, to, bucket);
    }
  }, [deviceFilter, refreshZaiRange, refreshCodexRange, refreshClaudeRange, refreshKimiRange,
    refreshDshRange, refreshCopilotRange, refreshGeminiRange, refreshOpencodeRange, refreshMinimaxcodeRange]);

  const refreshCursorPreset = useCallback((range: RangePreset) => {
    // 每轮只在当前范围读一次汇率。
    if (range === presetRef.current) {
      void loadFxRate().then(setFxRate).catch(() => {});
    }
    const customRange = customRef.current;
    const [from, to] = resolveRange(range, customRange);
    void refreshCursorRange(rangeKey(range, customRange), from, to);
  }, [refreshCursorRange]);

  const previousDeviceFilterRef = useRef(deviceFilter);
  useEffect(() => {
    if (previousDeviceFilterRef.current === deviceFilter) return;
    previousDeviceFilterRef.current = deviceFilter;
    // 设备口径切换立即让上一口径的在途响应失效，再刷新当前预设的全部来源。
    remoteEpochRef.current += 1;
    if (!syncConfigReady || isDocHidden()) return;
    refreshLocalPreset(currentPreset());
  }, [deviceFilter, syncConfigReady, refreshLocalPreset, currentPreset]);

  useRangeRefresh(rangesEnabled && syncConfigReady, currentPreset, refreshLocalPreset, 30_000, 500);
  useRangeRefresh(rangesEnabled, currentPreset, refreshCursorPreset, 180_000, 1_500);

  // Quota 定时 30s（与范围无关）。延后首刷（2.5s）错峰，避免与首屏渲染竞争。
  // 隐藏态跳 tick、恢复可见立即补一轮（useHiddenAwareTimer，内存压降专项）
  useHiddenAwareTimer(loadQuota, 30_000, 2_500);

  // 多账号额度定时 60s：非当前账号的额度查询兼今日增量采样，5 分钟一轮
  // 会漏掉轻度账号两次采样间的百分比变化（增量恒为 0 不显示）；当前账号
  // 条目展示时仍由 30s 的 quota 实时覆盖（见下方 value 派生）。
  // 延后首刷（3.5s）错峰。
  useHiddenAwareTimer(loadAccountQuotas, 60_000, 3_500);

  // 各账号今日增量（本机+远端合并）与多账号额度同频刷新；依赖 syncConfig，
  // 配置异步就绪后本函数重建、effect 重跑，远端部分自动生效。
  useHiddenAwareTimer(loadAccountTodayDeltas, 60_000, 4_000);

  // Agent 额度快照在各数据源首刷后读取，后续与额度查询同频刷新。
  useHiddenAwareTimer(loadAgentQuotaDeltas, 30_000, 3_000);

  // ===== 通用 provider 额度轮询（120s，独立于上面各循环）：只查已有凭证的
  //      provider（presence 经 ref 读最新值，定时器不因 presence 变化重建）。
  //      未接入的 provider 即使有凭证，后端也返回空数组不打网络，轮询无害。 =====
  useEffect(() => {
    const hasValidDeepSeekBalance = () => {
      const entries = providerQuotaRef.current.deepseek?.entries ?? [];
      return entries.length > 0 && entries.every((entry) => {
        const balance = entry.balance;
        return entry.status === "ok" && balance != null &&
          Number.isFinite(balance.amount) &&
          typeof balance.currency === "string" &&
          balance.currency.trim().length > 0;
      });
    };
    const tick = (initial = false) => {
      // 窗口隐藏时跳过本轮刷新（内存压降专项，恢复可见由下方补刷 effect 兜底）
      if (isDocHidden()) return;
      for (const [provider, has] of Object.entries(
        credentialPresenceRef.current
      )) {
        if (!has) continue;
        // 启动首轮只跳过启动期已经拿到的完整结果，避免与首次发现查询撞车；
        // 空列表、失败或不完整结果仍按原逻辑首刷。
        if (initial &&
          !providerQuotaErrorsRef.current[provider] &&
          (provider === "deepseek"
            ? hasValidDeepSeekBalance()
            : (provider === "minimax" || provider === "opencodego") &&
              hasValidPercentageQuota(provider, providerQuotaRef.current[provider]?.entries))) {
          continue;
        }
        void refreshProviderQuota(provider);
      }
    };
    // 延后首刷（5.5s）错峰：等 App 层 presence 批量探测完成，首轮才有目标
    const first = setTimeout(() => tick(true), 5_500);
    const timer = setInterval(tick, 120_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [refreshProviderQuota]);

  // 窗口恢复可见时补刷全部已有凭证的 provider 额度：隐藏期间 setInterval
  // 常被节流，恢复后立即补齐（与现有 visibilitychange 补刷同款思路，独立监听）
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      for (const [provider, has] of Object.entries(
        credentialPresenceRef.current
      )) {
        if (has) void refreshProviderQuota(provider);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refreshProviderQuota]);

  // 首显、恢复可见、设备和配置变更由上面的范围轮负责。这里只处理用户
  // 切换日期，避免首显时快速返回的查询在首轮定时器触发后又请求一遍。
  const previousRange = useRef(rangeKey(preset, custom));
  useEffect(() => {
    const cKey = rangeKey(preset, custom);
    if (previousRange.current === cKey) return;
    previousRange.current = cKey;
    if (!rangesEnabled || isDocHidden()) return;
    const [f, t] = resolveRange(preset, custom);
    const zKey = `${deviceFilter}|${cKey}`;
    const zEntry = zaiCacheRef.current[zKey];
    if (!zEntry || Date.now() - zEntry.ts > ZAI_STALE_MS) {
      refreshZaiRange(deviceFilter, zKey, f, t, trendBucket);
    }
    const cEntry = cursorCacheRef.current[cKey];
    if (!cEntry || Date.now() - cEntry.ts > CURSOR_STALE_MS) {
      refreshCursorRange(cKey, f, t);
    }
    const xEntry = codexCacheRef.current[zKey];
    if (!xEntry || Date.now() - xEntry.ts > CODEX_STALE_MS) {
      refreshCodexRange(deviceFilter, zKey, f, t, trendBucket);
    }
    const aEntry = claudeCacheRef.current[zKey];
    if (!aEntry || Date.now() - aEntry.ts > CLAUDE_STALE_MS) {
      refreshClaudeRange(deviceFilter, zKey, f, t, trendBucket);
    }
    const kEntry = kimiCacheRef.current[zKey];
    if (!kEntry || Date.now() - kEntry.ts > KIMI_STALE_MS) {
      refreshKimiRange(deviceFilter, zKey, f, t, trendBucket);
    }
    const cpEntry = copilotCacheRef.current[zKey];
    if (!cpEntry || Date.now() - cpEntry.ts > DSH_STALE_MS) {
      refreshCopilotRange(deviceFilter, zKey, f, t, trendBucket);
    }
    const geminiEntry = geminiCacheRef.current[zKey];
    if (!geminiEntry || Date.now() - geminiEntry.ts > DSH_STALE_MS) {
      refreshGeminiRange(deviceFilter, zKey, f, t, trendBucket);
    }
    const dEntry = dshCacheRef.current[zKey];
    if (!dEntry || Date.now() - dEntry.ts > DSH_STALE_MS) {
      refreshDshRange(deviceFilter, zKey, f, t, trendBucket);
    }
    const oEntry = opencodeCacheRef.current[zKey];
    if (!oEntry || Date.now() - oEntry.ts > OPENCODE_STALE_MS) {
      refreshOpencodeRange(deviceFilter, zKey, f, t, trendBucket);
    }
    const mEntry = minimaxcodeCacheRef.current[zKey];
    if (!mEntry || Date.now() - mEntry.ts > MINIMAXCODE_STALE_MS) {
      refreshMinimaxcodeRange(deviceFilter, zKey, f, t, trendBucket);
    }
  }, [rangesEnabled, preset, custom, deviceFilter, trendBucket, refreshZaiRange, refreshCursorRange, refreshCodexRange, refreshClaudeRange, refreshKimiRange, refreshDshRange, refreshCopilotRange, refreshGeminiRange, refreshOpencodeRange, refreshMinimaxcodeRange]);

  // ===== 持久化：小对象（体积小，序列化无感知）state 变化即同步落盘；
  //      大缓存（zai/cursor/codex/claude/kimi/dsh/opencode/minimaxcode/
  //      todayDelta/accountQuotas/providerQuota）走 500ms 防抖 + 空闲期写盘
  //      调度器（见 schedulePersist），
  //      避免后台刷新轮里陆续到达的各路数据反复全量序列化阻塞主线程。
  //      供下次冷启动各范围秒显 =====
  useEffect(() => {
    saveCache("zbar-preset", preset);
  }, [preset]);
  useEffect(() => {
    saveCache("zbar-custom", custom);
  }, [custom]);
  useEffect(() => {
    saveCache("zbar-device", deviceFilter);
  }, [deviceFilter]);
  // 大缓存防抖写盘（拆 key 子键，见 useSplitCachePersist / persistSplitCache）。
  // zai/claude/kimi 在速度契约迁移轮（speedMigrationSyncWrite）改用同步
  // saveCache 写子键：迁移结果必须先于下方版本标记落盘（同一次 commit 的
  // effect 按声明顺序同步执行，不受防抖影响），时序语义与既有约定一致；
  // 开关仅在迁移会话为 true 且写完标记即复位，正常路径恒走防抖调度器。
  useSplitCachePersist("zbar-zai-cache", zaiCache, speedMigrationSyncWrite);
  useSplitCachePersist("zbar-codex-cache", codexCache, false);
  useSplitCachePersist("zbar-claude-cache", claudeCache, speedMigrationSyncWrite);
  useSplitCachePersist("zbar-kimi-cache", kimiCache, speedMigrationSyncWrite);
  useSplitCachePersist("zbar-dsh-cache", dshCache, false);
  useSplitCachePersist("zbar-opencode-cache", opencodeCache, false);
  useSplitCachePersist("zbar-minimaxcode-cache", minimaxcodeCache, false);
  // 版本标记写入：必须位于 zai/claude/kimi 三个持久化 effect 之后。同一次
  // commit 的 effect 按声明顺序同步执行，挂载轮先落盘迁移后的缓存、再写
  // 版本标记；若两步之间进程被杀，只会残留「版本=旧 + 缓存=已剥离」，
  // 下次冷启动幂等重跑迁移（已更新版本的缓存不再迁移）。反之
  // 若先写标记，极端窗口会留下「版本=新 + localStorage 仍为旧口径速度
  // 条目」，旧 avg_tps 会被当新契约显示。
  // 大缓存改防抖异步写后该时序仍成立：迁移轮下三个缓存 effect 改用同步
  // saveCache（见上方各 effect），与本 effect 的先后顺序不受防抖影响；标记
  // 落盘后立即复位开关，本会话后续更新恢复防抖写（迁移时序使命已完成）。
  // 版本已最新时本 effect 幂等空操作（StrictMode 双跑无害）
  useEffect(() => {
    if (speedMigrationSyncWrite) {
      saveCache(SPEED_VERSION_CACHE_KEY, SPEED_CONTRACT_VERSION);
      speedMigrationSyncWrite = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    saveCache("zbar-fxrate", fxRate);
  }, [fxRate]);
  useEffect(() => {
    if (quota) saveCache("zbar-quota", quota);
  }, [quota]);
  useEffect(() => {
    // 带日期戳持久化：日期取数据归属日（不是落盘时刻），延迟刷盘也不会把
    // 昨日数据重贴成今天；冷启动由 parseDatedTodayDelta 校验。
    if (todayDeltaState) {
      schedulePersist("zbar-today-delta", datedTodayDeltaPayload(todayDeltaState));
    }
  }, [todayDeltaState]);
  useEffect(() => {
    schedulePersist("zbar-account-quotas", accountQuotas);
  }, [accountQuotas]);
  // 大缓存防抖写盘的兜底防丢：页面隐藏/关闭时同步刷写全部 pending（进程可能
  // 随即被挂起/杀死，空闲回调不再执行）；组件卸载同理。挂载轮的迁移同步写
  // 不经过 pending，不受影响。
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === "hidden") flushPersistNow();
    };
    const onBeforeUnload = () => flushPersistNow();
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("beforeunload", onBeforeUnload);
      // 卸载兜底：刷写尚未落盘的 pending
      flushPersistNow();
    };
  }, []);

  // 手动刷新：刷新当前范围（z.ai + Codex + Claude + Cursor + Kimi + DSH + OpenCode
  // + MiniMax Code）一次
  const refresh = useCallback(async () => {
    if (!syncConfigReady) {
      // 配置未就绪前先登记，避免把 all 误当本机写进缓存。
      pendingManualRefreshRef.current = true;
      return;
    }
    const startEpoch = remoteEpochRef.current;
    if (!syncConfig) {
      if (!manualConfigRetryRef.current) {
        // 每次手动刷新最多重试一次同步配置；重试期间保持 pending，成功后
        // 的状态变化会以新闭包再进 refresh 做完整刷新。
        manualConfigRetryRef.current = true;
        pendingManualRefreshRef.current = true;
        const recovered = await readSyncConfig();
        if (startEpoch !== remoteEpochRef.current) return;
        if (recovered) return;
        // 仍失败/超时：消费本次重试标记，不等 React（null→null 可能无重放），
        // 立即按当前本机口径继续刷新；下一次手动点击可再次重试配置。
        manualConfigRetryRef.current = false;
      } else {
        // 本次手动点击的重试已消费；继续安全本机，下次点击可再试。
        manualConfigRetryRef.current = false;
      }
    }
    pendingManualRefreshRef.current = false;
    // 手动刷新同时重试一次设备清单（失败/超时后共享请求已清掉在途条目）。
    setDeviceListRevision((n) => n + 1);
    const nextFilter = normalizeDeviceFilterForConfig(syncConfig, deviceFilter);
    if (nextFilter !== deviceFilter) {
      pendingManualRefreshRef.current = true;
      // 这次归一化本身就是本机 fallback，不能让后续 pending 再重读配置。
      if (!syncConfig) manualConfigRetryRef.current = true;
      setDeviceFilter(nextFilter);
      return;
    }
    const [f, t] = resolveRange(preset, custom);
    const zKey = `${deviceFilter}|${rangeKey(preset, custom)}`;
    refreshZaiRange(deviceFilter, zKey, f, t, trendBucket);
    refreshCodexRange(deviceFilter, zKey, f, t, trendBucket);
    refreshClaudeRange(deviceFilter, zKey, f, t, trendBucket);
    refreshKimiRange(deviceFilter, zKey, f, t, trendBucket);
    refreshCopilotRange(deviceFilter, zKey, f, t, trendBucket);
    refreshGeminiRange(deviceFilter, zKey, f, t, trendBucket);
    refreshDshRange(deviceFilter, zKey, f, t, trendBucket);
    refreshOpencodeRange(deviceFilter, zKey, f, t, trendBucket);
    refreshMinimaxcodeRange(deviceFilter, zKey, f, t, trendBucket);
    refreshCursorRange(rangeKey(preset, custom), f, t);
    for (const provider of ["gemini", "minimax", "deepseek", "opencodego", "grok"]) {
      if (credentialPresenceRef.current[provider] || providerQuotaRef.current[provider]?.entries.length) {
        void refreshProviderQuota(provider, { force: provider === "gemini" });
      }
    }
    // 额度采样由上述后台命令写入，稍后读取以覆盖本次手动刷新产生的快照。
    // 走 ref 取触发时最新的设备筛选闭包，避免切换设备后旧闭包写回本机额度。
    // 多次手动刷新合并为一个 1s 后读；200ms 的查询完成重读仍独立保留。
    if (agentQuotaManualReloadTimer.current != null) {
      window.clearTimeout(agentQuotaManualReloadTimer.current);
    }
    agentQuotaManualReloadTimer.current = window.setTimeout(() => {
      agentQuotaManualReloadTimer.current = null;
      if (!agentQuotaActiveRef.current) return;
      agentQuotaDeltaRefreshRef.current();
    }, 1_000);
  }, [preset, custom, deviceFilter, trendBucket, syncConfig, syncConfigReady, refreshZaiRange, refreshCodexRange, refreshClaudeRange, refreshKimiRange, refreshDshRange, refreshCopilotRange, refreshGeminiRange, refreshOpencodeRange, refreshMinimaxcodeRange, refreshCursorRange, refreshProviderQuota, readSyncConfig]);

  useEffect(() => {
    if (!syncConfigReady || !pendingManualRefreshRef.current) return;
    if (normalizeDeviceFilterForConfig(syncConfig, deviceFilter) !== deviceFilter) return;
    pendingManualRefreshRef.current = false;
    void refresh();
  }, [syncConfigReady, syncConfig, deviceFilter, refresh]);

  const refreshQuota = useCallback(() => loadQuota(), [loadQuota]);
  const refreshAccountQuotas = useCallback(
    () => loadAccountQuotas(),
    [loadAccountQuotas]
  );

  // ===== 当前范围数据（展示层只读这些）=====
  const curZaiKey = `${deviceFilter}|${rangeKey(preset, custom)}`;
  const curCursorKey = rangeKey(preset, custom);
  const curZai = zaiCache[curZaiKey] ?? EMPTY_ZAI;
  const curCursor = cursorCache[curCursorKey] ?? EMPTY_CURSOR;
  const curCodex = codexCache[curZaiKey] ?? EMPTY_CODEX;
  const curClaude = claudeCache[curZaiKey] ?? EMPTY_CLAUDE;
  const curKimi = kimiCache[curZaiKey] ?? EMPTY_KIMI;
  const curCopilot = copilotCache[curZaiKey] ?? EMPTY_LOCAL_USAGE;
  const curGemini = geminiCache[curZaiKey] ?? EMPTY_LOCAL_USAGE;
  const curDsh = dshCache[curZaiKey] ?? EMPTY_LOCAL_USAGE;
  const curOpencode = opencodeCache[curZaiKey] ?? EMPTY_OPENCODE;
  const curMinimaxcode = minimaxcodeCache[curZaiKey] ?? EMPTY_MINIMAXCODE;

  // lastUpdate 取当前范围各数据源里最旧的成功时间（保守的新鲜度下限）
  const updateTs = [
    curZai.ts,
    curCursor.ts,
    curCodex.ts,
    curClaude.ts,
    curKimi.ts,
    curDsh.ts,
    curCopilot.ts,
    curGemini.ts,
    curOpencode.ts,
    curMinimaxcode.ts,
  ].filter((t) => t > 0);
  const lastUpdate = updateTs.length ? Math.min(...updateTs) : 0;
  const refreshing =
    curZai.refreshing ||
    curCursor.refreshing ||
    curCodex.refreshing ||
    curClaude.refreshing ||
    curKimi.refreshing ||
    curDsh.refreshing ||
    curCopilot.refreshing ||
    curGemini.refreshing ||
    curOpencode.refreshing ||
    curMinimaxcode.refreshing;

  // 展示派生 1：各账号今日增量优先用"本机+远端合并"计算值（多端同步，
  // 覆盖本机离线时段），未就绪时退回后端 account_quotas 的本机计算值。
  // 展示派生 2：当前账号条目用 30s live quota 覆盖（用量实时变化，60s 一轮的
  // 多账号查询跟不上）。仅当 live 一路更新（时间戳较新）时才覆盖——切换账号后
  // 两路数据到达顺序不定，旧一路的额度可能是另一个账号的；live 查询失败
  // （quota=null 或时间戳较旧）时保留后端值，避免闪空或错配
  const accountQuotasMerged = useMemo(
    () =>
      accountQuotas.map((e) => {
        const delta = accountTodayDeltas[e.fingerprint] ?? e.today_delta ?? null;
        return e.is_current && quota && quotaTsRef.current >= accountQuotasTsRef.current
          ? { ...e, quota, today_delta: delta }
          : { ...e, today_delta: delta };
      }),
    [accountQuotas, quota, accountTodayDeltas]
  );

  // ref 镜像同步：自动切换检查（loadQuota 闭包）经 ref 读最新合并列表，
  // 避免闭包拿到旧值（accountQuotasMerged 定义在 loadQuota 之后，无法直接引用）
  useEffect(() => {
    accountQuotasMergedRef.current = accountQuotasMerged;
  }, [accountQuotasMerged]);

  // 当前账号今日增量：多端合并值优先（口径与各账号行一致），未就绪时退回
  // 本机 30s 路径的全局值（get_today_delta 按当前指纹过滤）
  const currentAccountFp =
    accountQuotas.find((e) => e.is_current)?.fingerprint ?? "";
  const todayDeltaMerged =
    (currentAccountFp ? accountTodayDeltas[currentAccountFp] : undefined) ??
    todayDelta;

  const value = useMemo<DataCacheValue>(
    () => ({
      preset,
      custom,
      trendBucket,
      deviceFilter,
      setPreset,
      setCustom,
      setDeviceFilter,
      // 展示前把仅大小写/不可见字符/provider 差异的模型行折叠为一行（fold 幂等）。
      // 必须在派生层做：本页数据含 localStorage 冷启动旧缓存，不经 mergeStats。
      stats: foldByModelStats(curZai.stats),
      cost: curZai.cost,
      trend: curZai.trend,
      error: curZai.error,
      codex: curCodex.snapshot
        ? {
            ...curCodex.snapshot,
            ...(deviceFilter === "all" || deviceFilter === "local" ? codexLive : null),
            stats: foldByModelStats(curCodex.snapshot.stats),
          }
        : curCodex.snapshot,
      codexError: curCodex.error,
      claude: curClaude.snapshot
        ? {
            ...curClaude.snapshot,
            ...(deviceFilter === "all" || deviceFilter === "local" ? claudeLive : null),
            stats: foldByModelStats(curClaude.snapshot.stats),
          }
        : curClaude.snapshot,
      claudeError: curClaude.error,
      kimi: curKimi.snapshot
        ? {
            ...curKimi.snapshot,
            ...(deviceFilter === "all" || deviceFilter === "local" ? kimiLive : null),
            stats: foldByModelStats(curKimi.snapshot.stats),
          }
        : curKimi.snapshot,
      kimiError: curKimi.error,
      dsh: curDsh.snapshot
        ? {
            ...curDsh.snapshot,
            stats: foldByModelStats(curDsh.snapshot.stats),
          }
        : curDsh.snapshot,
      dshError: curDsh.error,
      copilot: curCopilot.snapshot
        ? { ...curCopilot.snapshot, stats: foldByModelStats(curCopilot.snapshot.stats) }
        : null,
      copilotError: curCopilot.error,
      gemini: curGemini.snapshot
        ? { ...curGemini.snapshot, stats: foldByModelStats(curGemini.snapshot.stats) }
        : null,
      geminiError: curGemini.error,
      opencode: curOpencode.snapshot
        ? {
            ...curOpencode.snapshot,
            stats: foldByModelStats(curOpencode.snapshot.stats),
          }
        : curOpencode.snapshot,
      opencodeError: curOpencode.error,
      minimaxcode: curMinimaxcode.snapshot
        ? {
            ...curMinimaxcode.snapshot,
            stats: foldByModelStats(curMinimaxcode.snapshot.stats),
          }
        : curMinimaxcode.snapshot,
      minimaxcodeError: curMinimaxcode.error,
      cursor: curCursor.snapshot
        ? {
            ...curCursor.snapshot,
            by_model: foldCursorModelRows(curCursor.snapshot.by_model),
          }
        : curCursor.snapshot,
      cursorError: curCursor.error,
      fxRate,
      quota,
      todayDelta: todayDeltaMerged,
      agentQuotaDeltas: currentLoginDeltas(agentQuotaDeltas, {
        codex: codexLive?.rate_limits?.login_period,
        claude: claudeLive?.rate_limits?.login_period,
        kimi: kimiLive?.rate_limits?.login_period,
        cursor: curCursor.snapshot?.login_period,
      }),
      quotaError,
      accountQuotas: accountQuotasMerged,
      refreshAccountQuotas,
      syncConfig,
      remoteDevices,
      syncEnabled,
      credentials,
      refreshCredentials,
      providerQuota,
      providerQuotaErrors,
      refreshProviderQuota,
      lastUpdate,
      refreshing,
      refresh,
      refreshQuota,
    }),
    [
      preset,
      custom,
      trendBucket,
      deviceFilter,
      curZai,
      curCodex,
      codexLive,
      curClaude,
      claudeLive,
      kimiLive,
      curCursor,
      curKimi,
      curDsh,
      curCopilot,
      curGemini,
      curOpencode,
      curMinimaxcode,
      fxRate,
      quota,
      todayDeltaMerged,
      agentQuotaDeltas,
      quotaError,
      accountQuotasMerged,
      refreshAccountQuotas,
      syncConfig,
      remoteDevices,
      syncEnabled,
      credentials,
      refreshCredentials,
      providerQuota,
      providerQuotaErrors,
      refreshProviderQuota,
      lastUpdate,
      refreshing,
      refresh,
      refreshQuota,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** 读取全局数据缓存。必须在 <DataProvider> 内使用。 */
export function useDataCache(): DataCacheValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useDataCache must be used within a DataProvider");
  return v;
}
