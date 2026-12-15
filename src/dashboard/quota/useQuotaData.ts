/**
 * 额度驾驶舱页取数 hook：纯本地历史读取 + 手动 live 刷新。
 *
 * 零自动 HTTP 铁律：页面加载只读三张本地历史表（zai / CLI 通道 / provider
 * 通道，最新快照即「当前值」，快照时间随行标注让用户知道新鲜度），
 * 不发任何网络请求；页头「刷新」按钮触发历史源 live 查询，Copilot 由独立卡片管理
 * （fetchQuota / refreshCliQuota / refreshCursorQuota / fetchProviderQuota，Rust 侧均有 TTL 缓存，
 * 直接调安全），live 成功自然写入历史采样，完成后重读本地历史刷新整页。
 *
 * 容错与守卫（照 SyncPage 先例）：
 * - loadReqId 请求序号守卫：快速连点刷新 / 卸载后，旧请求的响应不写 state；
 * - 三路历史各自独立容错：单路失败只落 partialFailures 弱提示（该通道展示
 *   「暂无历史数据」），不拖垮其他通道；已开启的通道全部失败才是整页
 *   硬错误（db-errorstate 重试态）；
 * - live 刷新逐源容错：失败源名收进 refreshFailures 弱提示，其余源照常；
 *   失败时保留已有本地历史及其采样时间，成功重试后清除失败提示；
 * - 账号列表（zai 系列命名用）读取失败静默：系列标签退化为指纹前 6 位。
 *
 * 历史、展示和手动刷新共用设置里开启的来源。凭证型查询前再次检查本机凭证或登录数据。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { AgentQuotaSnapshot, CodexQuotaAnalysis, ProviderQuotaEntry } from "../../types";
import {
  refreshCliQuota,
  refreshCursorQuota,
  fetchProviderQuota,
  fetchQuota,
  getAgentQuotaHistory,
  getCodexQuotaAnalysis,
  getProviderQuotaHistory,
  getQuotaHistory,
  hasDshPlatformGrant,
  hasProviderCredentials,
  listAccounts,
} from "../../api";
import { CREDENTIALS_CHANGED_EVENT, PROVIDER_HISTORY_UPDATED } from "../../agentVisibility";
import {
  isExpiredProviderQuotaWindow,
  MINIMAX_UNAVAILABLE_KEY,
  MINIMAX_WEEKLY_UNLIMITED_KEY,
} from "../../agentQuota";
import { useLoginChange } from "../useLoginChange";
import { type TFn, useI18n } from "../../i18n";
import {
  type QuotaScope,
  buildCockpitSeries,
  sourceLabelOf,
  type CockpitSeries,
  type QuotaCockpitSource,
  validDeepSeekPlatformBalance,
} from "./model";

/** 历史取数窗口：与对比页 COMPARE_HISTORY_DAYS 一致（快照保留期即 90 天） */
export const QUOTA_COCKPIT_DAYS = 90;

/** OpenCode Go 的序列标签必须带可读来源，并避免把后端本地估算标签带进英文界面。 */
export function localizeCockpitSeries(
  series: CockpitSeries[],
  t: TFn
): CockpitSeries[] {
  return series.map((item) => {
    if (item.source !== "opencodego" || !item.opencodeOrigin) return item;
    const origin = t(
      item.opencodeOrigin === "local"
        ? "summary.opencodeEstimated"
        : "summary.opencodeOfficial"
    );
    return {
      ...item,
      label: `${item.displayName} · ${origin}`,
    };
  });
}

/** Commands can succeed while one credential fails. Report only the service name.
 *  A Grok window already at or past its reset boundary cannot confirm a fresh reading. */
export function providerRefreshFailed(
  entries: ProviderQuotaEntry[],
  expected: boolean,
  source?: QuotaCockpitSource,
  nowMs: number = Date.now()
) {
  if (!entries.length) return expected;
  return entries.some(entry => {
    if (entry.status !== "ok") return expected || entry.status !== "pending";
    // DeepSeek's platform balance is the only reading; a percentage window or
    // a blank/non-finite balance cannot confirm a fresh result.
    if (source === "deepseek") {
      return validDeepSeekPlatformBalance(entry.balance) == null;
    }
    if (!expected || Number.isFinite(entry.balance?.amount)) return false;
    // Fuel is supplemental. It cannot confirm that the main quota was refreshed.
    return !entry.windows.some(({
      key, usedPercent: pct, used, total, unit, resetsAt,
    }) => {
      const current = !isExpiredProviderQuotaWindow(source, resetsAt, nowMs);
      const pctReading = pct != null && Number.isFinite(pct) && pct >= 0 && pct <= 100;
      // Grok's legacy monthly bill has only a used dollar amount: no fake
      // denominator, and an expired reset boundary cannot confirm a new read.
      const grokAmount = source === "grok" && key === "monthly" && unit === "$" &&
        pct == null && total == null &&
        used != null && Number.isFinite(used) && used >= 0;
      const minimaxSynthetic = source === "minimax" &&
        (key === MINIMAX_WEEKLY_UNLIMITED_KEY || key === MINIMAX_UNAVAILABLE_KEY);
      return (source !== "longcat" || key === "quota") && current &&
        (pctReading || grokAmount || minimaxSynthetic);
    });
  });
}

// An unsuccessful sample still permits a retry, but never overrides visibility.
export async function providerRefreshTargets(
  scope: QuotaScope,
  history: ReadonlySet<QuotaCockpitSource>,
  probe: (source: QuotaCockpitSource) => Promise<boolean> = hasProviderCredentials,
  probeDshPlatformGrant: () => Promise<boolean> = hasDshPlatformGrant,
) {
  const checks = await Promise.allSettled(scope.providers.map(async source => {
    if (source !== "deepseek") return probe(source);
    const [key, grant] = await Promise.allSettled([
      Promise.resolve().then(() => probe(source)),
      Promise.resolve().then(() => probeDshPlatformGrant()),
    ]);
    const hasKey = key.status === "fulfilled" && key.value;
    const hasGrant = grant.status === "fulfilled" && grant.value;
    if (hasKey || hasGrant) return true;
    if (key.status === "rejected" || grant.status === "rejected") {
      throw new Error("DeepSeek presence probe failed");
    }
    return false;
  }));
  const failed: QuotaCockpitSource[] = [];
  const targets = scope.providers.flatMap((source, index) => {
    const result = checks[index];
    if (result.status === "rejected") {
      failed.push(source);
      return [];
    }
    // Old history cannot authorize a query after the last credential is removed.
    if (!result.value) return [];
    const known = history.has(source);
    // MiniMax and OpenCode presence can come solely from local usage.
    const expected = known || (source !== "minimax" && source !== "opencodego");
    return [{ source, expected }];
  });
  return { targets, failed };
}

/** N 天前（含今天共 N 天）的本地自然日 0 点（与对比页 startOfDaysAgo 同口径） */
function startOfDaysAgo(days: number, nowMs: number): number {
  const d = new Date(nowMs);
  d.setDate(d.getDate() - (days - 1));
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export interface QuotaCockpitRaw {
  displayedPeriods: Partial<Record<AgentQuotaSnapshot["source"], string>>;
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
  /** 整页硬错误：所有已开启的历史通道读取失败。 */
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

export function useQuotaData(scope: QuotaScope): QuotaCockpitState {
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
  /** 当前账号已有读数的来源，供刷新时判断是否缺少预期额度。 */
  const historySourcesRef = useRef<Set<QuotaCockpitSource>>(new Set());
  const loadCodex = useCallback((reqId: number) => {
    const isCurrent = () => reqId === loadReqId.current;
    if (!scope.cli.includes("codex")) {
      setCodexAnalysisStatus("hidden");
      setCodexAnalysis(null);
    } else if (!codexReading.current?.login_period || !codexReading.current.plan_type) {
      // Without a matching sample the result would be discarded by matchingCodexAnalysis.
      setCodexAnalysisStatus("loaded");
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
  }, [scope]);

  /** 纯本地读取：三路历史 + 账号列表并行，各路独立容错 */
  const loadLocal = useCallback(async () => {
    const reqId = ++loadReqId.current;
    const isCurrent = () => reqId === loadReqId.current;
    setRefreshing(false);
    const nowMs = Date.now();
    const fromMs = startOfDaysAgo(QUOTA_COCKPIT_DAYS, nowMs);
    setCodexAnalysis(null);
    setCodexAnalysisStatus(!scope.cli.includes("codex") ? "hidden" : "loading");

    const [zaiRes, agentRes, providerRes, accountsRes] = await Promise.allSettled([
      scope.zai ? getQuotaHistory(true, fromMs) : [],
      scope.cli.length ? getAgentQuotaHistory(fromMs, nowMs + 1) : [],
      scope.providers.length ? getProviderQuotaHistory(fromMs, nowMs + 1) : [],
      scope.zai ? listAccounts() : null,
    ]);
    if (!isCurrent()) return;

    const zai = zaiRes.status === "fulfilled" ? zaiRes.value : [];
    const agent = agentRes.status === "fulfilled"
      ? agentRes.value.filter(row => scope.cli.includes(row.source)) : [];
    const provider = providerRes.status === "fulfilled"
      ? providerRes.value.filter(row => scope.providers.includes(row.source as QuotaCockpitSource)) : [];
    const accounts = accountsRes.status === "fulfilled" ? accountsRes.value : null;
    // History is ordered oldest first. Use the latest sample as the plan guard.
    codexReading.current = undefined;
    const displayedPeriods: QuotaCockpitRaw["displayedPeriods"] = {};
    for (const row of agent) {
      if (row.source === "codex") codexReading.current = row;
      if (row.login_period) displayedPeriods[row.source] = row.login_period;
    }
    loadCodex(reqId);
    // Skipped channels cannot hide a failure of the only enabled channel.
    const channels = [
      { active: scope.zai, result: zaiRes, name: t("dashboard.quota.channelZai") },
      { active: scope.cli.length > 0, result: agentRes, name: scope.cli.map(sourceLabelOf).join(" / ") },
      { active: scope.providers.length > 0, result: providerRes, name: t("dashboard.quota.channelProvider") },
    ].filter(channel => channel.active);
    const failures = channels.filter(({ result }) => result.status === "rejected");
    setPartialFailures(failures.length ? failures.map(channel => channel.name) : null);
    const first = failures[0]?.result;
    if (first?.status === "rejected" && failures.length === channels.length) {
      historySourcesRef.current.clear();
      setError(shortError(first.reason));
      setData(null);
      setLoading(false);
      return;
    }
    setError(null);

    const series = localizeCockpitSeries(
      buildCockpitSeries({
        zai, agent, provider,
        accounts: accounts?.accounts ?? null,
        currentFingerprint: accounts?.current?.fingerprint ?? null,
      }),
      t
    );
    const sourcesWithData = new Set<QuotaCockpitSource>(series.map((s) => s.source));
    // A failed last sample hides the gauge, but must not prevent the next retry.
    historySourcesRef.current = new Set(sourcesWithData);
    for (const row of provider) {
      historySourcesRef.current.add(row.source as QuotaCockpitSource);
    }
    setData({ series, sourcesWithData, displayedPeriods });
    setLoading(false);
  }, [scope, t, loadCodex]);

  /** live 刷新：按可见性与凭证探测确定目标源，逐源容错并行查询，
   *  全部结束后重读本地历史（live 成功的源已把新采样写进历史表） */
  const refreshLive = useCallback(async () => {
    const reqId = ++loadReqId.current;
    setRefreshing(true);
    setCodexAnalysis(null);
    setCodexAnalysisStatus(!scope.cli.includes("codex") ? "hidden" : "loading");
    setData(null);
    setLoading(true);
    setRefreshFailures(null);
    const failures: string[] = [];
    setError(null);
    setPartialFailures(null);

    const tasks: { name: string; run: () => Promise<boolean> }[] = [];
    const hadReading = (source: QuotaCockpitSource) => historySourcesRef.current.has(source);
    const queryProvider = async (source: QuotaCockpitSource, expected: boolean) =>
      !providerRefreshFailed(await fetchProviderQuota(source), expected, source);
    if (scope.zai) {
      tasks.push({ name: sourceLabelOf("zai"), run: async () => { await fetchQuota(); return true; } });
    }
    for (const source of ["codex", "claude", "kimi"] as const) {
      if (!scope.cli.includes(source)) continue;
      tasks.push({
        name: sourceLabelOf(source),
        run: async () => {
          const received = await refreshCliQuota(source);
          // Codex forecasts always need a verified live reading.
          return received || (source !== "codex" && !hadReading(source));
        },
      });
    }
    if (scope.cli.includes("cursor")) {
      tasks.push({
        name: sourceLabelOf("cursor"),
        run: async () => (await refreshCursorQuota()) || !hadReading("cursor"),
      });
    }
    if (scope.cli.includes("gemini")) {
      tasks.push({
        name: sourceLabelOf("gemini"),
        run: () => queryProvider("gemini", hadReading("gemini")),
      });
    }
    const { targets, failed } = await providerRefreshTargets(scope, historySourcesRef.current);
    if (reqId !== loadReqId.current) return;
    failures.push(...failed.map(sourceLabelOf));
    for (const { source, expected } of targets) {
      tasks.push({
        name: sourceLabelOf(source),
        run: () => queryProvider(source, expected),
      });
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
    if (reqId !== loadReqId.current) return;
    setRefreshFailures(failures.length > 0 ? failures : null);
    // 历史表已被 live 查询自然更新：重读本地（loadReqId 再 +1，本轮作废）
    await loadLocal();
  }, [loadLocal, scope]);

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

  // Invalidate pending probes and reads before rendering a new selection or owner.
  const resetAndRead = useCallback(() => {
    historySourcesRef.current.clear();
    setData(null);
    setError(null);
    setLoading(true);
    setRefreshFailures(null);
    setPartialFailures(null);
    void loadLocal();
  }, [loadLocal]);

  useLayoutEffect(() => {
    resetAndRead();
    return () => { loadReqId.current++; };
  }, [resetAndRead]);

  useLoginChange(
    resetAndRead,
    scope.cli.length > 0 || scope.providers.length > 0,
    "quota",
    data?.displayedPeriods,
  );

  useEffect(() => {
    let timer: number | undefined;
    let disposed = false;
    const changed = (event: Event) => {
      const source = (event as CustomEvent).detail?.provider;
      if (!scope.sources.includes(source)) return;
      window.clearTimeout(timer);
      resetAndRead();
    };
    window.addEventListener(CREDENTIALS_CHANGED_EVENT, changed);
    const history = listen<{ provider: QuotaCockpitSource }>(PROVIDER_HISTORY_UPDATED, ({ payload }) => {
      // Gemini refreshes through the provider API but writes CLI history.
      if (disposed || refreshing || !scope.sources.includes(payload?.provider)) return;
      window.clearTimeout(timer);
      const id = loadReqId.current;
      timer = window.setTimeout(() => {
        if (id === loadReqId.current) void loadLocal();
      }, 150);
    });
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      window.removeEventListener(CREDENTIALS_CHANGED_EVENT, changed);
      void history.then(stop => stop()).catch(() => {});
    };
  }, [scope, resetAndRead, loadLocal, refreshing]);

  useEffect(() => {
    if (!scope.zai) return;
    let disposed = false;
    const subscription = listen("zbar://account-changed", () => {
      if (!disposed) resetAndRead();
    });
    return () => {
      disposed = true;
      void subscription.then(stop => stop()).catch(() => {});
    };
  }, [scope.zai, resetAndRead]);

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
