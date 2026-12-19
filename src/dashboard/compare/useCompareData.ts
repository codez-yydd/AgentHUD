/**
 * 周额度对比页取数 hook：渐进式拉取「本机 + 远端（可选设备）」的额度采样与
 * Token 用量，并交给 compare/model 按窄窗同一口径合并。
 *
 * 设计要点（对齐窄窗 ComparePanel 的数据流）：
 *  - 额度历史固定取近 90 天（COMPARE_HISTORY_DAYS）：矩阵的「当前剩余」
 *    不随页头范围缩水，范围切换只重新切片折线；该窗口也是自定义区间的可选
 *    最早日期（更早没有额度数据，页面侧限制）；
 *  - 分级加载（页面不再整页转圈）：
 *      ① 本地额度快照就绪即发布，不等待 Token——矩阵卡与趋势卡先出本机部分
 *         （本地 Token 一次取回全部预设档窗口 + 当前自定义区间）；
 *      ② 远端快照 / 远端 Agent 快照到达后补全矩阵与趋势；
 *      ③ Token 对比卡的远端部分按窗口懒取——首载只取当前选中窗口的
 *         远端 usage（hour 桶），切到未取过的窗口才取该窗口并缓存，
 *         已有窗口不重取；
 *    各卡据此展示独立骨架，页面级 loading 只在首个结果到达前出现；
 *  - 自定义区间是代际输入（customKey 进依赖）：变化即重建代际重取本机 / 远端
 *    Token（本机仅补查未命中窗口，窗口键含起止毫秒）；预设档切换不重建代际；
 *  - 同步配置与本地取数并行发起，只有远端部分等待配置（避免「先按未启用同步
 *    的本地口径取一遍、拿到设备配置后又全量重取」的双取）；getSyncConfig 失败
 *    或超时（SYNC_CONFIG_TIMEOUT_MS）按未启用同步处理，不卡首屏；
 *  - 设备筛选沿用窄窗语义：all = 本机 + 其他设备（排除本机自身）、
 *    local = 仅本机、具体 device_id = 仅该设备；同步未启用时强制回落本机；
 *  - 各来源独立容错：单个 Agent 的 Token 取数失败按 0 处理（矩阵与折线不受影响），
 *    远端历史在汇总模式下降级为「仅本机」并置 remoteDegraded（弱提示条），
 *    指定设备时明确报错；
 *  - 跨页面只复用同日同区间的本机 Token 汇总。账号额度与 Cursor 明细每次重读。
 *    generation 序号守卫：筛选变化 / 刷新 / 卸载后的旧结果一律丢弃。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AccountMeta,
  AgentQuotaSnapshot,
  DeviceInfo,
  QuotaSnapshot,
  RemoteSnapshot,
  RemoteUsage,
  SyncConfig,
} from "../../types";
import {
  getCompareTokensForAgent,
  getQuotaHistory,
  listAccounts,
  remoteSnapshots,
  remoteUsage,
} from "../../api";
import type { AgentVisibility } from "../../agentVisibility";
import { hasIndependentHistory, useLocalQuotaHistory } from "../useLocalQuotaHistory";
import { useLoginChange } from "../useLoginChange";
import { mergeAgentQuotaSnapshots } from "../../agentQuota";
import { useI18n } from "../../i18n";
import type { CustomRangeValue } from "../CustomRangeMenu";
import {
  isRemoteSyncUsable,
  remoteDeviceListIdentity,
  syncBaseIdentity,
} from "../remoteScope";
import {
  requestRemoteDevices,
  selectableRemoteDeviceExists,
} from "../remoteDevices";
import {
  peekSyncConfigCached,
  readSyncConfigCached,
  subscribeSyncConfigInvalidated,
} from "../syncConfig";
import {
  COMPARE_AGENTS,
  LOCAL_COMPARE_SOURCE,
  agentColorOf,
  agentLabelOf,
  bucketTotalsByWindow,
  buildQuotaTimelines,
  compareRemotePlan,
  compareWindows,
  historyStartMs,
  mergeQuotaSnapshots,
  selectedWindow,
  remoteSourceOf,
  sumRemoteUsageIn,
  toQuotaSnapshot,
  windowKeyOf,
  type CompareAgent,
  type ComparePresetRange,
  type CompareRange,
  type CompareWindow,
  type QuotaTimeline,
  type TokenComparison,
} from "./model";

/** 缓存新鲜期：超过则在后台静默刷新（不阻塞界面，完成后替换数据） */
const CACHE_FRESH_MS = 60_000;

/** 某来源在某范围下的 Token 合计（本机 / 远端各一份） */
interface TokenTotals {
  localTokens: number;
  localRequests: number;
  remoteTokens: number;
  remoteRequests: number;
}

/** 页面取数结果 */
export interface CompareRaw {
  /** 各额度系列的采样时间线（近 90 天，范围切片在视图层做；远端到达后补全） */
  timelines: QuotaTimeline[];
  /** 各范围下的 Agent Token 对比（本机部分一次取全预设档 + 当前自定义区间；
   *  远端按窗口懒取，未取过的窗口可能缺键） */
  tokensByRange: Partial<Record<CompareRange, TokenComparison[]>>;
}

export interface CompareDataState {
  data: CompareRaw | null;
  /** 首个结果（本地额度历史）到达前的整页加载态 */
  loading: boolean;
  /** 额度矩阵 / 趋势的本机数据未就绪（卡片骨架用） */
  quotaPending: boolean;
  /** 当前范围的 Token 数据未就绪（卡片骨架用） */
  tokensPending: boolean;
  /** 远端快照仍在合并（弱标记用） */
  remotePending: boolean;
  /** 致命错误（全部数据都拿不到）：远端历史读取失败 / 本机取数抛错 */
  error: string | null;
  /** 汇总模式下远端历史失败：已降级为仅本机口径（弱提示条用） */
  remoteDegraded: boolean;
  lastUpdatedAt: number | null;
  /** 同步配置（null = 尚未读到；页面据此决定是否展示设备筛选） */
  syncConfig: SyncConfig | null;
  /** 可选的远端设备（排除本机自身） */
  devices: DeviceInfo[];
  /** 当前设备筛选：all / local / 具体 device_id */
  deviceFilter: string;
  setDeviceFilter: (value: string) => void;
  reload: () => void;
}

/**
 * 单 generation 的中间结果：本地与远端各阶段往里累加，发布时整体重建视图。
 * generation 切换（筛选变化 / 手动刷新 / 卸载）后旧对象的后续写入不再被读取。
 */
interface Generation {
  gen: number;
  nowMs: number;
  historyFromMs: number;
  enabledAgents: CompareAgent[];
  wantLocal: boolean;
  deviceFilter: string;
  /** 本次代际覆盖的全部窗口（预设档 + 可选自定义区间）：Token 聚合按窗口键取值 */
  windows: { key: CompareRange; win: CompareWindow }[];
  /** 本次代际生效的自定义区间（未选自定义为 null）：缓存复用判定用它的键 */
  custom: CustomRangeValue | null;
  zaiHistory: QuotaSnapshot[];
  remoteHistory: RemoteSnapshot[];
  agentHistory: AgentQuotaSnapshot[];
  accounts: AccountMeta[] | null;
  /** 本机各 Agent：窗口键（`${起点}|${终点}`）→ 合计（一次请求带回全部窗口） */
  localTotals: Map<
    CompareAgent,
    Map<string, { tokens: number; requests: number }>
  >;
  /** 远端 usage 缓存：`${agent}|${窗口键}` → 响应（overall 精确合计 + 桶，懒取不重取） */
  remoteUsage: Map<string, RemoteUsage>;
  /** 在途的远端窗口请求（去重，避免同一窗口并发重复请求） */
  remoteInflight: Map<string, Promise<void>>;
  timelines?: QuotaTimeline[];
  syncConfig: SyncConfig | null;
  degraded: boolean;
  /** 该 generation 是否还需要远端数据（同步开启且筛选含远端） */
  remoteWanted: boolean;
  /** 清理定时器（配置读取超时兜底） */
  cleanup: (() => void) | null;
}

// Keep only source-level local usage. The current login owns Cursor event
// totals, all quota timelines and the account list.
type LocalTotalsCache = {
  at: number;
  /** 服务地址 + 令牌指纹；跨同步身份不复用本机 Token 汇总缓存。 */
  identity: string;
  totals: Generation["localTotals"];
};
let localCache: LocalTotalsCache | null = null;

export function reusableLocalTotals(totals: Generation["localTotals"]) {
  const result = new Map(totals);
  result.delete("cursor");
  return result;
}

/** 错误信息截断（与总览页同款：长中文提示只展示摘要） */
function shortError(error: unknown): string {
  const text = String(error).replace(/^Error:\s*/, "");
  return text.length > 120 ? text.slice(0, 117) + "…" : text;
}

/** 自定义区间 → 缓存键（""=未选自定义） */
function customKeyOf(custom: CustomRangeValue | null): string {
  return custom ? windowKeyOf(custom) : "";
}

/** 远端 usage 缓存键：Agent + 窗口键（含起止毫秒） */
function remoteKeyOf(agent: CompareAgent, win: CompareWindow): string {
  return `${agent}|${windowKeyOf(win)}`;
}

/** 本机某 Agent 在全部窗口（预设档 + 可选自定义区间）下的 Token 合计
 *  （一次请求带回全部区间，按窗口键对号入座）。 */
export async function loadLocalTokenTotals(
  agent: CompareAgent,
  windows: CompareWindow[],
  cached?: Map<string, { tokens: number; requests: number }>
): Promise<Map<string, { tokens: number; requests: number }>> {
  // Every source counts overlapping windows independently. Send an identical
  // preset and custom interval only once so their shared key cannot double up.
  const unique = new Map(windows.map(win => [windowKeyOf(win), win]));
  const totals = new Map<string, { tokens: number; requests: number }>();
  const periods: [number, number][] = [];
  for (const [key, win] of unique) {
    const hit = cached?.get(key);
    if (hit) totals.set(key, hit);
    else periods.push([win.fromMs, win.toMs]);
  }
  if (!periods.length) return totals;
  const fresh = bucketTotalsByWindow(
    await getCompareTokensForAgent(LOCAL_COMPARE_SOURCE[agent], periods)
  );
  for (const [key, value] of fresh) totals.set(key, value);
  return totals;
}

/**
 * 页头时间范围选择：预设档 + 可选自定义区间（互斥，页面保证两者不同时生效）。
 *
 * 自定义区间一旦变化即重建代际：本机 Token 与远端 usage 都按窗口（含起止毫秒）
 * 取数并缓存，窗口键含起止毫秒，不同自定义区间不会互相命中；预设档切换不重建
 * 代际（本地一次取回全部预设窗口，远端按窗口懒取），与改动前一致。
 */
export function useCompareData(
  range: ComparePresetRange,
  custom: CustomRangeValue | null,
  visibility: AgentVisibility
): CompareDataState {
  const { t } = useI18n();
  const [data, setData] = useState<CompareRaw | null>(null);
  const [loading, setLoading] = useState(true);
  const [quotaPending, setQuotaPending] = useState(true);
  const [tokensPending, setTokensPending] = useState(true);
  const [remotePending, setRemotePending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remoteDegraded, setRemoteDegraded] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const [syncConfig, setSyncConfig] = useState<SyncConfig | null>(null);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [deviceFilter, setDeviceFilter] = useState<string>("all");
  const [nonce, setNonce] = useState(0);
  const local = deviceFilter === "all" || deviceFilter === "local";
  const subscriptions = useLocalQuotaHistory(
    { kimi: local && visibility.kimi, gemini: local && visibility.gemini }, historyStartMs, "all",
  );
  // 自定义区间键（""=未选自定义）：作为代际依赖与缓存复用判定，避免对象字面量
  // 每次渲染都变导致代际重建
  const customKey = customKeyOf(custom);

  // generation 守卫：筛选 / 刷新 / 卸载后旧结果一律丢弃
  const genRef = useRef(0);
  const genStateRef = useRef<Generation | null>(null);
  // 手动刷新标记：强制重取（跳过缓存）
  const manualRef = useRef(false);
  // 当前页头预设档（懒取远端 usage 用；避免把 range 塞进 generation 依赖）
  const rangeRef = useRef(range);
  // 当前自定义区间（generation 依赖只有 customKey 字符串；代际创建时从这里取
  // 快照，渲染期同步即可保证 run() 读到的是最新值）
  const customRef = useRef(custom);
  customRef.current = custom;
  /** 用当前 generation 的中间结果重建视图并发布（各阶段就绪即调用） */
  const publish = useCallback(
    (g: Generation) => {
      // Token 窗口补齐时复用同一批已排序的历史样本。
      const timelines = g.timelines ??= buildQuotaTimelines(
        mergeQuotaSnapshots(g.zaiHistory, g.remoteHistory.map(toQuotaSnapshot)),
        mergeAgentQuotaSnapshots(g.agentHistory),
        g.enabledAgents,
        g.accounts
      );

      // Token 口径沿用「按 Agent 实际用量」：本机按来源名聚合窗口，
      // 远端同窗口优先取 overall 精确合计，不吻合/子窗口回退桶重叠求和；
      // 两者相加即合并结果。
      // 窗口集合 = 预设档 + 当前自定义区间（自定义档只在其生效的代际里出现）
      const tokensByRange: Partial<Record<CompareRange, TokenComparison[]>> = {};
      for (const { key, win } of g.windows) {
        const rows: TokenComparison[] = [];
        for (const agent of g.enabledAgents) {
          const local = g.localTotals.get(agent)?.get(windowKeyOf(win)) ?? {
            tokens: 0,
            requests: 0,
          };
          const remote = g.remoteUsage.get(remoteKeyOf(agent, win));
          const remoteSum = remote
            ? sumRemoteUsageIn(remote, win.fromMs, win.toMs)
            : { tokens: 0, requests: 0 };
          const totals: TokenTotals = {
            localTokens: local.tokens,
            localRequests: local.requests,
            remoteTokens: remoteSum.tokens,
            remoteRequests: remoteSum.requests,
          };
          if (
            totals.localTokens + totals.remoteTokens > 0 ||
            totals.localRequests + totals.remoteRequests > 0
          ) {
            rows.push({
              agent,
              label: agentLabelOf(agent),
              color: agentColorOf(agent),
              ...totals,
            });
          }
        }
        rows.sort(
          (a, b) =>
            b.localTokens +
            b.remoteTokens -
            (a.localTokens + a.remoteTokens)
        );
        tokensByRange[key] = rows;
      }

      const next: CompareRaw = { timelines, tokensByRange };
      setData(next);
    },
    []
  );

  /**
   * 懒取某范围的远端 usage（hour 桶）：已取过的范围直接命中缓存不重取；
   * 未启用同步 / 该 Agent 未登记远端来源时无事发生。就绪后重建视图（补上该
   * 范围的远端贡献）。仅本机口径的筛选下，该范围的 Token 数据在远端到达前
   * 保持骨架态。
   */
  const ensureRemoteWindow = useCallback(
    async (win: CompareWindow): Promise<void> => {
      const g = genStateRef.current;
      if (!g || !g.remoteWanted || !g.syncConfig) return;
      const config = g.syncConfig;
      const targets = g.enabledAgents.filter((agent) => remoteSourceOf(agent));
      const pending = targets.filter(
        (agent) => !g.remoteUsage.has(remoteKeyOf(agent, win))
      );
      if (pending.length === 0) {
        if (!g.wantLocal) setTokensPending(false);
        return;
      }
      const windowKey = windowKeyOf(win);
      const existing = g.remoteInflight.get(windowKey);

      // 具体设备筛选下本机 Token 不取数：该窗口只能等远端到达，期间给骨架
      if (!g.wantLocal) setTokensPending(true);
      if (existing) return existing;
      const task = Promise.all(
        pending.map(async (agent) => {
          const key = remoteKeyOf(agent, win);
          try {
            const remote = await remoteUsage(win.fromMs, win.toMs, "hour", {
              excludeDevice:
                g.deviceFilter === "all" ? config.device_id : undefined,
              devices: g.deviceFilter === "all" ? undefined : g.deviceFilter,
              source: remoteSourceOf(agent),
            });
            if (genRef.current !== g.gen) return;
            g.remoteUsage.set(key, remote);
          } catch {
            // 远端没有该来源或服务暂不可用时，不影响其他 Agent 展示。
          }
        })
      ).then(() => {
        g.remoteInflight.delete(windowKey);
        if (genRef.current !== g.gen) return;
        publish(g);
        // 旧窗口的响应只填缓存，不能提前结束新窗口的加载态。
        if (windowKey === windowKeyOf(selectedWindow(rangeRef.current, g.custom, g.nowMs))) {
          setTokensPending(false);
        }
      });
      g.remoteInflight.set(windowKey, task);
      return task;
    },
    [publish]
  );

  // 主取数：本地阶段 + 远端阶段（配置就绪后），各自就绪即发布
  const run = useCallback(
    async (manual: boolean): Promise<void> => {
      const gen = ++genRef.current;
      genStateRef.current?.cleanup?.();
      const isCurrent = () => gen === genRef.current;

      const now = Date.now();
      // 同步配置与本地阶段并行读取；共享缓存自带 5 秒超时和失败兜底。
      const syncPromise = readSyncConfigCached({ refresh: true });
      const cacheIdentity = syncBaseIdentity(peekSyncConfigCached() ?? undefined) ?? "";
      const cached = !manual && (deviceFilter === "all" || deviceFilter === "local") &&
        localCache && localCache.identity === cacheIdentity &&
        now >= localCache.at && now - localCache.at < CACHE_FRESH_MS &&
        new Date(now).toDateString() === new Date(localCache.at).toDateString()
        ? localCache : null;
      // Reuse the original window endpoints for cached Token totals only.
      const nowMs = cached?.at ?? now;
      const historyFromMs = historyStartMs(now);
      // 本次代际覆盖的窗口：预设档 + 当前自定义区间（从 ref 取渲染期最新值）
      const custom = customRef.current;
      const windows = compareWindows(custom, nowMs);
      const enabledAgents = COMPARE_AGENTS.filter((agent) => visibility[agent]);
      const wantLocal = deviceFilter === "all" || deviceFilter === "local";
      const hasZai = enabledAgents.includes("zai");

      const g: Generation = {
        gen,
        nowMs,
        historyFromMs,
        enabledAgents,
        wantLocal,
        deviceFilter,
        windows,
        custom,
        zaiHistory: [],
        remoteHistory: [],
        agentHistory: [],
        accounts: null,
        localTotals: new Map(),
        remoteUsage: new Map(),
        remoteInflight: new Map(),
        syncConfig: null,
        degraded: false,
        remoteWanted: false,
        cleanup: null,
      };
      genStateRef.current = g;

      setData(null);
      setLastUpdatedAt(null);
      setDevices([]);
      setSyncConfig(null);
      setRemotePending(false);
      setLoading(true);
      setError(null);
      setRemoteDegraded(false);
      setQuotaPending(true);
      setTokensPending(true);


      // ===== ① 本地：额度历史（本机）+ 本地 Token（全部窗口一次取回）=====
      const quotaTasks: Promise<unknown>[] = [];
      const tokenTasks: Promise<unknown>[] = [];
      if (wantLocal) {
        // all=true：本机历史含全部账号的快照，按指纹分组正是要利用它
        if (hasZai) {
          quotaTasks.push(
            getQuotaHistory(true, historyFromMs).then((history) => {
              g.zaiHistory = history;
            })
          );
        }
        quotaTasks.push(
          subscriptions.readHistory(historyFromMs, now + 1)
            .then((history) => {
              g.agentHistory = history;
            })
            .catch(() => {
              // Agent 历史读取失败不应阻断其余订阅的对比。
            })
        );
        for (const agent of enabledAgents) {
          tokenTasks.push(
            loadLocalTokenTotals(
              agent,
              windows.map((item) => item.win),
              cached?.totals.get(agent)
            )
              .then((totals) => {
                g.localTotals.set(agent, totals);
              })
              .catch(() => {
                // 补查失败仍保留同一时段命中的预设档，未命中窗口下次重试。
                const previous = cached?.totals.get(agent);
                if (previous) g.localTotals.set(agent, previous);
              })
          );
        }
      }
      if (hasZai) {
        quotaTasks.push(
          listAccounts()
            .then((state) => {
              g.accounts = state.accounts;
            })
            .catch(() => {
              // 账号列表读取失败时系列标签退化为指纹前 6 位。
            })
        );
      }
      try {
        await Promise.all(quotaTasks);
        if (!isCurrent()) return;
        if (wantLocal && g.localTotals.size < enabledAgents.length) {
          publish(g);
          setQuotaPending(false);
        }
        await Promise.all(tokenTasks);
      } catch (e) {
        // 本机历史读取是整页数据的根基：失败即整页错误态（远端不必再取）
        if (isCurrent()) {
          setError(shortError(e));
          setLoading(false);
          setQuotaPending(false);
          setTokensPending(false);
          setRemotePending(false);
        }
        return;
      }
      if (!isCurrent()) return;
      publish(g);
      setLastUpdatedAt(Date.now());
      setQuotaPending(!wantLocal);
      setTokensPending(!wantLocal);
      setLoading(false);

      // ===== ②③ 远端：快照补全矩阵与趋势；当前窗口 remote usage 并行懒取 =====
      const config = await syncPromise;
      g.cleanup = null;
      if (!isCurrent()) return;
      setSyncConfig(config);
      const nowIdentity = syncBaseIdentity(config) ?? "";
      if (wantLocal) {
        localCache = {
          at: nowMs,
          identity: nowIdentity,
          totals: reusableLocalTotals(g.localTotals),
        };
      }

      const syncUsable = isRemoteSyncUsable(config);
      const listIdentity = syncUsable ? remoteDeviceListIdentity(config) : null;
      const specificFilter =
        deviceFilter !== "all" && deviceFilter !== "local" ? deviceFilter : null;
      if (listIdentity) {
        if (specificFilter) {
          // 具体设备必须先等当前身份清单，并用 selectableRemoteDevices 校验；
          // 失败/超时或新清单里已不存在时安全回落本机，不能沿用旧设备名/旧数据。
          const list = await requestRemoteDevices(listIdentity);
          if (!isCurrent()) return;
          if (list) setDevices(list);
          if (!selectableRemoteDeviceExists(config, specificFilter, list)) {
            setQuotaPending(true);
            setTokensPending(true);
            setDeviceFilter("local");
            return;
          }
        } else {
          // all/local 不等清单：下拉名称异步补全，不阻塞取数。
          void requestRemoteDevices(listIdentity).then((list) => {
            if (!isCurrent() || !list) return;
            if (remoteDeviceListIdentity(config) !== listIdentity) return;
            setDevices(list);
          });
        }
      }

      const remotePlan = compareRemotePlan(config, deviceFilter);
      if (remotePlan.resetToLocal) {
        // 同步不可用（禁用/读取失败/超时）：具体设备筛选不能按空的本机口径
        // 继续发布，也不能把其他设备结果冒充所选设备，安全切回本机重跑。
        setDeviceFilter("local");
        return;
      }
      if (!remotePlan.useRemote) {
        if (remotePlan.degraded) {
          g.degraded = true;
          setRemoteDegraded(true);
        }
        setQuotaPending(false);
        setTokensPending(false);
        setRemotePending(false);
        return;
      }
      if (!config) return;
      g.syncConfig = config;
      g.remoteWanted = true;
      const snapshotOpts =
        deviceFilter === "all"
          ? { excludeDevice: config.device_id }
          : { devices: deviceFilter };

      setRemotePending(true);
      const remoteTasks: Promise<unknown>[] = [];
      remoteTasks.push(
        remoteSnapshots(historyFromMs, now, snapshotOpts)
          .then((history) => {
            if (!isCurrent()) return;
            if (history.length) {
              g.remoteHistory = history;
              g.timelines = undefined;
              publish(g);
            }
            setQuotaPending(false);
          })
          .catch((e) => {
            // 汇总模式保留本机数据降级展示；具体设备筛选则明确提示失败。
            if (deviceFilter !== "all") {
              throw new Error(
                t("dashboard.compare.remoteHistoryFailed", {
                  msg: shortError(e),
                })
              );
            }
            g.degraded = true;
          })
      );
      // 当前选中窗口（预设档取本代际 nowMs / 自定义取所选区间）的远端 usage
      // 懒取（与快照并行，不额外串行）
      remoteTasks.push(
        ensureRemoteWindow(selectedWindow(rangeRef.current, custom, nowMs))
      );

      try {
        await Promise.all(remoteTasks);
      } catch (e) {
        if (isCurrent()) setError(shortError(e));
      }
      if (!isCurrent()) return;
      setRemoteDegraded(g.degraded);
      setQuotaPending(false);
      setRemotePending(false);
      setLastUpdatedAt(Date.now());
    },
    [customKey, deviceFilter, ensureRemoteWindow, publish, t, visibility, subscriptions.readHistory]
  );

  useEffect(() => {
    const manual = manualRef.current;
    manualRef.current = false;
    void run(manual);
    return () => {
      genRef.current += 1;
      genStateRef.current?.cleanup?.();
    };
  }, [nonce, run]);

  // 范围切换：未取过的窗口懒取远端 usage（已有窗口命中缓存不重取）。
  // 预设窗口的起止取本代际的 nowMs（与 run / publish 的窗口键一致，否则
  // 取回来的数据会在发布时命不中缓存位）；自定义区间用所选起止。
  useEffect(() => {
    rangeRef.current = range;
    const g = genStateRef.current;
    if (!g) return;
    void ensureRemoteWindow(selectedWindow(range, customRef.current, g.nowMs));
  }, [customKey, range, ensureRemoteWindow]);

  const reload = useCallback(() => {
    manualRef.current = true;
    setNonce((n) => n + 1);
  }, []);

  useLoginChange(changed => {
    const full = !changed || [...changed].some(id => !hasIndependentHistory(id));
    subscriptions.recheck(changed, full);
    if (full) reload();
  }, true, "quota", subscriptions.displayed);

  // 配置保存/注册/断开/设备管理写入后立即作废当前代际与界面数据，
  // 再重读一次配置；只响应显式失效广播，不监听普通缓存更新，避免刷新环。
  useEffect(() => subscribeSyncConfigInvalidated(() => {
    genRef.current += 1;
    genStateRef.current?.cleanup?.();
    genStateRef.current = null;
    localCache = null;
    setData(null);
    setDevices([]);
    setSyncConfig(null);
    setRemotePending(false);
    setRemoteDegraded(false);
    setError(null);
    setQuotaPending(true);
    setTokensPending(true);
    setLoading(true);
    setNonce((n) => n + 1);
  }), []);

  const base = data?.timelines;
  const timelines = useMemo(() => {
    if (!base || !local || !subscriptions.rows.length) return base;
    const extra = buildQuotaTimelines([], mergeAgentQuotaSnapshots(subscriptions.rows), ["kimi", "gemini"], null);
    return [...base, ...extra];
  }, [base, local, subscriptions.rows]);
  const display = data && timelines ? { ...data, timelines } : data;

  return {
    data: display,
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
  };
}
