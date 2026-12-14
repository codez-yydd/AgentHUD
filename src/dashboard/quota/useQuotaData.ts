/**
 * 额度驾驶舱页取数 hook：纯本地历史读取 + 手动 live 刷新。
 *
 * 零自动 HTTP 铁律：页面加载只读三张本地历史表（zai / CLI 通道 / provider
 * 通道，最新快照即「当前值」，快照时间随行标注让用户知道新鲜度），
 * 不发任何网络请求；页头「刷新」按钮触发历史源 live 查询，Copilot 由独立卡片管理
 * （fetchQuota / fetch*Usage / fetchProviderQuota，Rust 侧均有 TTL 缓存，
 * 直接调安全），live 成功自然写入历史采样，完成后重读本地历史刷新整页。
 *
 * 容错与守卫（照 SyncPage 先例）：
 * - loadReqId 请求序号守卫：快速连点刷新 / 卸载后，旧请求的响应不写 state；
 * - 三路历史各自独立容错：单路失败只落 partialFailures 弱提示（该通道展示
 *   「暂无历史数据」），不拖垮其他通道；三路全部失败且无任何数据才是整页
 *   硬错误（db-errorstate 重试态）；
 * - live 刷新逐源容错：失败源名收进 refreshFailures 弱提示，其余源照常；
 * - 账号列表（zai 系列命名用）读取失败静默：系列标签退化为指纹前 6 位。
 *
 * live 目标集合：
 * - zai + codex/claude/cursor/kimi/gemini：按 agent 展示开关过滤（用户隐藏的源
 *   不主动查询，尊重设置语义）；
 * - 凭证型 provider：历史里出现过的源 ∪ 本机有凭证的源
 *   （hasProviderCredentials 逐源探测，均为本地文件检查）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { AccountMeta, AgentQuotaSnapshot, CodexQuotaAnalysis, ProviderQuotaEntry } from "../../types";
import {
  fetchClaudeUsage,
  fetchCodexUsage,
  fetchCursorUsage,
  fetchKimiUsage,
  fetchProviderQuota,
  fetchQuota,
  getAgentQuotaHistory,
  getCodexQuotaAnalysis,
  getProviderQuotaHistory,
  getQuotaHistory,
  hasProviderCredentials,
  listAccounts,
} from "../../api";
import { CREDENTIALS_CHANGED_EVENT, PROVIDER_HISTORY_UPDATED, loadAgentVisibility, type AgentId } from "../../agentVisibility";
import { useLoginChange } from "../useLoginChange";
import { useI18n } from "../../i18n";
import {
  QUOTA_COCKPIT_SOURCES,
  buildCockpitSeries,
  sourceLabelOf,
  type CockpitSeries,
  type QuotaCockpitSource,
} from "./model";

/** 历史取数窗口：与对比页 COMPARE_HISTORY_DAYS 一致（快照保留期即 90 天） */
export const QUOTA_COCKPIT_DAYS = 90;

/** provider 通道的 live 查询目标全集（与 Rust is_provider_snapshot_source 同集） */
const PROVIDER_LIVE_SOURCES: readonly QuotaCockpitSource[] =
  QUOTA_COCKPIT_SOURCES.filter(
    (s) => s !== "zai" && !["codex", "claude", "cursor", "kimi", "gemini"].includes(s)
  );

/** Commands can succeed while one credential fails. Report only the service name. */
export function providerRefreshFailed(
  entries: ProviderQuotaEntry[], expected: boolean, source?: QuotaCockpitSource
) {
  if (!entries.length) return expected;
  return entries.some(entry => {
    if (entry.status !== "ok") return expected || entry.status !== "pending";
    if (!expected || Number.isFinite(entry.balance?.amount)) return false;
    // Fuel is supplemental. It cannot confirm that the main quota was refreshed.
    return !entry.windows.some(({ key, usedPercent: pct }) =>
      (source !== "longcat" || key === "quota") &&
      pct != null && Number.isFinite(pct) && pct >= 0 && pct <= 100
    );
  });
}

/** N 天前（含今天共 N 天）的本地自然日 0 点（与对比页 startOfDaysAgo 同口径） */
function startOfDaysAgo(days: number, nowMs: number): number {
  const d = new Date(nowMs);
  d.setDate(d.getDate() - (days - 1));
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export interface QuotaCockpitRaw {
  series: CockpitSeries[];
  /** 有历史数据的来源集合（「暂无历史数据」名单 = 全集 − 这份） */
  sourcesWithData: Set<QuotaCockpitSource>;
}

export interface QuotaCockpitState {
  data: QuotaCockpitRaw | null;
  codexAnalysis: CodexQuotaAnalysis | null;
  codexAnalysisStatus: "hidden" | "loading" | "loaded" | "error";
  /** 首载进行中（无任何数据可渲染时） */
  loading: boolean;
  /** 整页硬错误：三路历史全部失败且无任何数据（重试态用） */
  error: string | null;
  /** 弱提示：读取失败的本地历史通道名（单通道降级，不阻塞其他通道） */
  partialFailures: string[] | null;
  /** live 刷新进行中（刷新按钮禁用 + 旋转） */
  refreshing: boolean;
  /** live 刷新失败源名（弱提示；全部成功为 null） */
  refreshFailures: string[] | null;
  /** 纯本地重读（live 完成后 / 手动重试入口共用） */
  reload: () => void;
  /** live 查询全部目标源，完成后重读本地历史 */
  refreshLive: () => void;
}

/** 错误信息截断（与总览/对比页同款：长中文提示只展示摘要） */
function shortError(error: unknown): string {
  const text = String(error).replace(/^Error:\s*/, "");
  return text.length > 120 ? text.slice(0, 117) + "…" : text;
}

/** Separate requests can straddle a login or plan change. */
export function matchingCodexAnalysis(
  analysis: CodexQuotaAnalysis | null,
  reading?: Pick<AgentQuotaSnapshot, "login_period" | "plan_type">
) {
  if (!analysis?.login_period || analysis.login_period !== reading?.login_period) return null;
  return analysis.plan === reading.plan_type ? analysis : null;
}

export function useQuotaData(): QuotaCockpitState {
  const { t } = useI18n();
  const [data, setData] = useState<QuotaCockpitRaw | null>(null);
  const codexReading = useRef<AgentQuotaSnapshot | undefined>(undefined);
  const [codexAnalysis, setCodexAnalysis] = useState<CodexQuotaAnalysis | null>(null);
  const [codexAnalysisStatus, setCodexAnalysisStatus] = useState<QuotaCockpitState["codexAnalysisStatus"]>("loading");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [partialFailures, setPartialFailures] = useState<string[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailures, setRefreshFailures] = useState<string[] | null>(null);

  /** 请求序号守卫（照 SyncPage 的 loadReqId 先例）：旧请求的响应不写 state */
  const loadReqId = useRef(0);
  /** 上一轮 live 刷新时 provider 历史里出现过的来源（live 目标并集的一半） */
  const historySourcesRef = useRef<Set<QuotaCockpitSource>>(new Set());
  const loadCodex = useCallback((reqId: number) => {
    const isCurrent = () => reqId === loadReqId.current;
    if (loadAgentVisibility().codex === false) {
      setCodexAnalysisStatus("hidden");
      setCodexAnalysis(null);
    } else {
      void getCodexQuotaAnalysis().then(
        (analysis) => {
          if (!isCurrent()) return;
          setCodexAnalysis(matchingCodexAnalysis(analysis, codexReading.current));
          setCodexAnalysisStatus("loaded");
        },
        () => {
          if (!isCurrent()) return;
          setCodexAnalysis(null);
          setCodexAnalysisStatus("error");
        },
      );
    }
  }, []);

  /** 纯本地读取：三路历史 + 账号列表并行，各路独立容错 */
  const loadLocal = useCallback(async () => {
    const reqId = ++loadReqId.current;
    const isCurrent = () => reqId === loadReqId.current;
    const nowMs = Date.now();
    const fromMs = startOfDaysAgo(QUOTA_COCKPIT_DAYS, nowMs);
    setCodexAnalysis(null);
    setCodexAnalysisStatus(loadAgentVisibility().codex === false ? "hidden" : "loading");

    const [zaiRes, agentRes, providerRes, accountsRes] = await Promise.allSettled([
      getQuotaHistory(true, fromMs),
      getAgentQuotaHistory(fromMs, nowMs + 1),
      getProviderQuotaHistory(fromMs, nowMs + 1),
      listAccounts(),
    ]);
    if (!isCurrent()) return;

    const zai = zaiRes.status === "fulfilled" ? zaiRes.value : [];
    const agent = agentRes.status === "fulfilled" ? agentRes.value : [];
    // History is ordered oldest first. Use the latest sample as the plan guard.
    codexReading.current = undefined;
    for (const row of agent) {
      if (row.source === "codex") codexReading.current = row;
    }
    loadCodex(reqId);
    const provider = providerRes.status === "fulfilled" ? providerRes.value : [];
    const accounts: AccountMeta[] | null =
      accountsRes.status === "fulfilled" ? accountsRes.value.accounts : null;

    // 单通道失败：弱提示（该通道按「暂无历史数据」降级），不阻塞其他通道
    const failures: string[] = [];
    if (zaiRes.status === "rejected") failures.push(t("dashboard.quota.channelZai"));
    if (agentRes.status === "rejected") failures.push(t("dashboard.quota.channelAgent"));
    if (providerRes.status === "rejected") {
      failures.push(t("dashboard.quota.channelProvider"));
    }
    setPartialFailures(failures.length > 0 ? failures : null);

    // A failed reload cannot verify the owner of a previous subscription.
    if (zaiRes.status === "rejected" && agentRes.status === "rejected" && providerRes.status === "rejected") {
      setError(shortError(agentRes.reason));
      setData(null);
      setLoading(false);
      return;
    }
    setError(null);

    const series = buildCockpitSeries({ zai, agent, provider, accounts });
    const sourcesWithData = new Set<QuotaCockpitSource>(series.map((s) => s.source));
    // A failed last sample hides the gauge, but must not prevent the next retry.
    historySourcesRef.current = new Set(sourcesWithData);
    for (const row of provider) {
      if (PROVIDER_LIVE_SOURCES.includes(row.source as QuotaCockpitSource)) {
        historySourcesRef.current.add(row.source as QuotaCockpitSource);
      }
    }
    setData({ series, sourcesWithData });
    setLoading(false);
  }, [t, loadCodex]);

  /** live 刷新：按可见性与凭证探测确定目标源，逐源容错并行查询，
   *  全部结束后重读本地历史（live 成功的源已把新采样写进历史表） */
  const refreshLive = useCallback(async () => {
    const reqId = ++loadReqId.current;
    setRefreshing(true);
    setCodexAnalysis(null);
    setCodexAnalysisStatus(loadAgentVisibility().codex === false ? "hidden" : "loading");
    setData(null);
    setLoading(true);
    setRefreshFailures(null);
    const failures: string[] = [];
    const now = Date.now();
    const from = now - 3_600_000; // live 命令的统计窗口给最近 1 小时（轻量）
    const visibility = loadAgentVisibility();

    const tasks: { name: string; run: () => Promise<boolean> }[] = [];
    const hadReading = (source: QuotaCockpitSource) => historySourcesRef.current.has(source);
    const queryProvider = async (source: QuotaCockpitSource, expected: boolean) =>
      !providerRefreshFailed(await fetchProviderQuota(source), expected, source);
    const enabled = (id: AgentId) => visibility[id] !== false;
    if (enabled("zai")) {
      tasks.push({ name: sourceLabelOf("zai"), run: async () => { await fetchQuota(); return true; } });
    }
    if (enabled("codex")) {
      tasks.push({
        name: sourceLabelOf("codex"),
        run: async () => {
          const reading = await fetchCodexUsage(from, now, "day");
          // Local fallback and an empty result do not refresh historical samples.
          return reading.rate_limits?.origin === "live";
        },
      });
    }
    if (enabled("claude")) {
      tasks.push({
        name: sourceLabelOf("claude"),
        run: async () => {
          const reading = await fetchClaudeUsage(from, now, "day");
          return !!reading.rate_limits || !hadReading("claude");
        },
      });
    }
    if (enabled("cursor")) {
      tasks.push({
        name: sourceLabelOf("cursor"),
        run: async () => {
          const reading = await fetchCursorUsage(from, now);
          return !!reading.plan || !hadReading("cursor");
        },
      });
    }
    if (enabled("gemini")) {
      tasks.push({
        name: sourceLabelOf("gemini"),
        run: () => queryProvider("gemini", hadReading("gemini")),
      });
    }
    if (enabled("kimi")) {
      tasks.push({
        name: sourceLabelOf("kimi"),
        run: async () => {
          const reading = await fetchKimiUsage(from, now, "day");
          return !!reading.rate_limits || !hadReading("kimi");
        },
      });
    }
    // provider 目标 = 历史出现过的源 ∪ 本机有凭证的源（本地文件探测）
    const withCredentials = await Promise.all(
      PROVIDER_LIVE_SOURCES.map(async (source) => ({
        source,
        has: await hasProviderCredentials(source).catch(() => false),
      }))
    );
    if (reqId !== loadReqId.current) {
      // 本轮已被作废（并发触发了更新一轮 refreshLive / reload 前进了序号）：
      // refreshing 由本轮置起，退出前必须复位，否则在「页头刷新 × 错误卡
      // 重新加载」并发触发时它会永久卡在 true（按钮禁用、图标常转直到
      // 重挂载）。若前进源于新的一轮 refreshLive，其自身收尾会再管理该状态。
      setRefreshing(false);
      return;
    }
    for (const { source, has } of withCredentials) {
      if (has || hadReading(source)) {
        tasks.push({
          name: sourceLabelOf(source),
          run: () => queryProvider(source, true),
        });
      }
    }

    await Promise.all(
      tasks.map(async ({ name, run }) => {
        try {
          if (!await run()) failures.push(name);
        } catch {
          failures.push(name); // 单源失败不阻塞其他源
        }
      })
    );
    if (reqId !== loadReqId.current) {
      // 同上：作废退出也必须复位 refreshing，保证任何路径退出都收尾
      setRefreshing(false);
      return;
    }
    setRefreshFailures(failures.length > 0 ? failures : null);
    setRefreshing(false);
    // 历史表已被 live 查询自然更新：重读本地（loadReqId 再 +1，本轮作废）
    await loadLocal();
  }, [loadLocal]);

  // A live reading is held back until late request settlements can arrive.
  // Re-read local data once after that boundary without polling the provider.
  const pendingUntil = codexAnalysis?.changes_pending_until;
  useEffect(() => {
    if (!pendingUntil || refreshing) return;
    const reqId = loadReqId.current;
    const timer = window.setTimeout(() => {
      if (reqId === loadReqId.current) loadCodex(reqId);
    }, Math.max(0, pendingUntil - Date.now()) + 250);
    return () => window.clearTimeout(timer);
  }, [pendingUntil, refreshing, loadCodex]);

  useLoginChange(() => {
    setData(null);
    setLoading(true);
    setRefreshFailures(null);
    void loadLocal();
  });

  // Drop the previous credential immediately. The tray notifies us after its
  // queries and credential changes. The dashboard only rereads local history.
  useEffect(() => {
    let timer: number | undefined;
    const changed = (event: Event) => {
      if (!PROVIDER_LIVE_SOURCES.includes((event as CustomEvent).detail?.provider)) return;
      setData(null);
      setLoading(true);
      setRefreshFailures(null);
      void loadLocal();
    };
    window.addEventListener(CREDENTIALS_CHANGED_EVENT, changed);
    let disposed = false;
    const subscription = listen<{ provider: QuotaCockpitSource }>(PROVIDER_HISTORY_UPDATED, ({ payload }) => {
      if (disposed || refreshing || !PROVIDER_LIVE_SOURCES.includes(payload?.provider)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void loadLocal(), 150);
    });
    void subscription.catch(() => {});
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      window.removeEventListener(CREDENTIALS_CHANGED_EVENT, changed);
      void subscription.then(stop => stop()).catch(() => {});
    };
  }, [loadLocal, refreshing]);

  // 首载：纯本地读取（零 HTTP）
  useEffect(() => {
    const subscription = listen("zbar://account-changed", () => {
      loadReqId.current++;
      setCodexAnalysis(null);
      setCodexAnalysisStatus("loading");
      void fetchQuota().catch(() => {}).then(() => loadLocal());
    });
    return () => { void subscription.then((unlisten) => unlisten()); };
  }, [loadLocal]);

  useEffect(() => {
    void loadLocal();
    return () => {
      loadReqId.current += 1; // 卸载后作废在途请求
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    data,
    codexAnalysis,
    codexAnalysisStatus,
    loading,
    error,
    partialFailures,
    refreshing,
    refreshFailures,
    reload: () => void loadLocal(),
    refreshLive: () => void refreshLive(),
  };
}
