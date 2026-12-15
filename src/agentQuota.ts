import { formatResetStamp } from "./format";
import type { TFn } from "./i18n";
import type {
  AgentQuotaDelta,
  AgentQuotaDeltaMap,
  AgentQuotaSource,
  AgentQuotaSnapshot,
  AgentQuotaWindow,
  AgentQuotaWindowKey,
  ClaudeRateLimits,
  CodexRateLimits,
  CursorPlanInfo,
  ProviderQuotaEntry,
  ProviderQuotaWindow,
} from "./types";

const CURSOR_WEEK_MAX_FUTURE_MS =
  7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000;

/** Cursor's unified weekly pool uses the same strict bounds for cached
 *  projections and local history samples. */
export function isValidCursorWeek(
  usedPct: number | null | undefined,
  resetAt: number | null | undefined,
  atMs = Date.now()
): boolean {
  return (
    Number.isFinite(atMs) &&
    usedPct != null &&
    isValidUsedPct(usedPct) &&
    resetAt != null &&
    Number.isSafeInteger(resetAt) &&
    resetAt > atMs &&
    resetAt <= atMs + CURSOR_WEEK_MAX_FUTURE_MS
  );
}

/** Cached windows stop being current at their known reset boundary. OpenCode
 * Go, MiniMax Code (local and manual) and Grok expire; other providers keep
 * their own currentness rules. */
export function isExpiredProviderQuotaWindow(
  provider: string | undefined,
  resetAt: number | null | undefined,
  nowMs: number
): boolean {
  return (
    (provider === "grok" || provider === "opencodego" || provider === "minimax") &&
    resetAt != null &&
    Number.isFinite(resetAt) &&
    Number.isFinite(nowMs) &&
    nowMs >= resetAt
  );
}

/** Identical wire keys can refer to different credit pools and billing periods. */
export function providerWindowLabel(t: TFn, source: string | undefined, key: string) {
  if (source === "stepfun" && key === "credits") return t("credentials.stepfun.combined");
  if (source !== "alibabatoken") return null;
  switch (key) {
    case "monthly": return t("credentials.tokenPlan.monthly");
    case "weekly": return t("credentials.tokenPlan.weekly");
    case "credits": return t("credentials.tokenPlan.team");
    default: return null;
  }
}

/** A cached response keeps the original sample time. Missing metadata must
 * not be interpreted as a fresh observation. */
export function codexSampleInfo(
  rate: Pick<CodexRateLimits, "observed_at" | "origin"> | null | undefined, t: TFn
) {
  if (!rate || (rate.origin !== "rollout" && rate.origin !== "live")) return null;
  const at = rate.observed_at;
  const time = at && at > 0 && Number.isFinite(new Date(at).getTime()) ? formatResetStamp(at) : "";
  if (rate.origin === "live") {
    return time ? { label: t("stats.codexSample", { time }), warning: null } : null;
  }
  return {
    label: time ? t("stats.codexLocalSample", { time }) : t("stats.codexLocalOnly"),
    warning: time ? t("stats.codexFallback", { time }) : t("stats.codexFallbackUnknown"),
  };
}

export type OpencodeGoOrigin = "local" | "official";

/** MiniMax synthetic no-number windows. They are not percentages and must not
 * become timestamps, history samples or fake 0/100 readings. */
export const MINIMAX_WEEKLY_UNLIMITED_KEY = "minimax_weekly_unlimited";
export const MINIMAX_UNAVAILABLE_KEY = "minimax_unavailable";

/** OpenCode Go live credential provenance. IDs are never inferred from labels,
 * messages or their shape; edge whitespace and missing IDs are untrusted. */
export function opencodeGoCredentialSource(credentialId: unknown): OpencodeGoOrigin | null {
  if (credentialId === "local") return "local";
  if (typeof credentialId !== "string" || credentialId.length === 0) return null;
  if (credentialId.trim() !== credentialId) return null;
  return "official";
}

/** Reuse the same source labels and local cross-account hint everywhere. */
export function opencodeGoQuotaBadge(
  origin: OpencodeGoOrigin | null | undefined,
  t: TFn
): { label: string; title: string | null } | null {
  if (origin !== "local" && origin !== "official") return null;
  return {
    label: t(origin === "local" ? "summary.opencodeEstimated" : "summary.opencodeOfficial"),
    title: origin === "local" ? t("summary.opencodeLocalRisk") : null,
  };
}

/** Complete percentage cache gate used by the startup dedupe. OpenCode Go
 * entries additionally need a trusted local/manual provenance. */
export function hasValidPercentageQuota(
  provider: "opencodego" | "minimax",
  entries: ProviderQuotaEntry[] = [],
  nowMs = Date.now()
): boolean {
  return entries.length > 0 && entries.every((entry) => {
    if (
      provider === "opencodego" &&
      opencodeGoCredentialSource(entry.credentialId) === null
    ) {
      return false;
    }
    return entry.status === "ok" && entry.windows.length > 0 &&
      entry.windows.every((window) => {
        if (
          provider === "minimax" &&
          (window.key === MINIMAX_WEEKLY_UNLIMITED_KEY ||
            window.key === MINIMAX_UNAVAILABLE_KEY)
        ) {
          return true;
        }
        return window.usedPercent != null && isValidUsedPct(window.usedPercent) &&
          !isExpiredProviderQuotaWindow(provider, window.resetsAt, nowMs);
      });
  });
}

/** OpenCode may return local estimates before the official Go reading.
 * Keep the selected account's windows together, even if another has more. */
export function preferredPlanEntry(
  provider: "opencodego" | "minimax",
  entries: ProviderQuotaEntry[] = [],
  nowMs = Date.now()
) {
  const keys = provider === "opencodego" ? ["hour5", "weekly", "monthly"] : ["interval", "weekly"];
  let local;
  let unlimitedManual;
  let unlimitedLocal;
  for (const entry of entries) {
    if (entry.status !== "ok") continue;
    const windows = entry.windows.filter((w): w is ProviderQuotaWindow & { usedPercent: number } =>
      keys.includes(w.key) && w.usedPercent != null && isValidUsedPct(w.usedPercent) &&
      !isExpiredProviderQuotaWindow(provider, w.resetsAt, nowMs));
    if (provider === "opencodego") {
      if (!windows.length) continue;
      const origin = opencodeGoCredentialSource(entry.credentialId);
      if (!origin) continue;
      if (origin === "official") return { ...entry, windows };
      local ??= { ...entry, windows };
      continue;
    }
    const unlimited = entry.windows.find(
      (window) => window.key === MINIMAX_WEEKLY_UNLIMITED_KEY
    );
    if (!windows.length && !unlimited) continue;
    const candidate = {
      ...entry,
      windows: unlimited ? [...windows, unlimited] : windows,
    };
    if (windows.length) {
      if (entry.credentialId !== "local") return candidate;
      local ??= candidate;
    } else if (entry.credentialId !== "local") {
      unlimitedManual ??= candidate;
    } else {
      unlimitedLocal ??= candidate;
    }
  }
  return local ?? unlimitedManual ?? unlimitedLocal;
}

/** Return the verified unified weekly pool while it is still current. */
export function activeCursorWeek(
  plan?: CursorPlanInfo | null,
  nowMs = Date.now()
): NonNullable<CursorPlanInfo["weekly"]> | null {
  const weekly = plan?.weekly;
  if (
    !plan ||
    plan.enabled === false ||
    !weekly ||
    !isValidCursorWeek(weekly.used_pct, weekly.reset_at, nowMs)
  ) {
    return null;
  }
  return weekly;
}

/** Never combine a plan-wide reading with the Auto or API pool. */
export function cursorTotalOnly(plan?: CursorPlanInfo | null): number | null {
  if (
    !plan ||
    plan.enabled === false ||
    plan.weekly != null ||
    plan.auto_pct != null ||
    plan.api_pct != null
  ) {
    return null;
  }
  return plan.total_pct != null && isValidUsedPct(plan.total_pct) ? plan.total_pct : null;
}

/** Claude can report a model-specific window without an overall weekly cap. */
export function claudeModelWindows(rate: Pick<ClaudeRateLimits,
  "opus_weekly_pct" | "opus_weekly_reset_at" | "sonnet_weekly_pct" | "sonnet_weekly_reset_at"
>) {
  return [
    { key: "opus-weekly", title: "stats.claudeOpusWeekly", pct: rate.opus_weekly_pct, reset: rate.opus_weekly_reset_at },
    { key: "sonnet-weekly", title: "stats.claudeSonnetWeekly", pct: rate.sonnet_weekly_pct, reset: rate.sonnet_weekly_reset_at },
  ] as const;
}

/** Keep monetary budgets separate from the time-based subscription windows. */
export function claudeSpending(rate: Pick<ClaudeRateLimits, "extra_used" | "extra_limit" | "extra_pct">, t: TFn) {
  const money = (v?: number | null) => v != null && Number.isFinite(v) && v >= 0 ? v : null;
  const used = money(rate.extra_used);
  const limit = money(rate.extra_limit);
  const pct = rate.extra_pct != null && isValidUsedPct(rate.extra_pct) ? rate.extra_pct
    : used != null && limit != null && limit > 0 ? Math.min(100, used / limit * 100) : null;
  if (pct == null && used == null && limit == null) return null;
  const usd = (value: number) => `$${value.toFixed(2)}`;
  const text = used != null
    ? limit != null ? t("quota.extraUsedOf", { used: usd(used), limit: usd(limit) })
      : t("quota.extraUsedOnly", { used: usd(used) })
    : limit != null ? t("quota.extraLimitOnly", { limit: usd(limit) }) : null;
  return { pct, text };
}

export function todayStartMs(nowMs = Date.now()): number {
  const date = new Date(nowMs);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Agent 今日增量请求的上下界必须取自同一个时刻。 */
export function agentQuotaRequestBounds(nowMs = Date.now()): { from: number; to: number } {
  return { from: todayStartMs(nowMs), to: nowMs + 1 };
}

/** 请求完成时用它核对：响应所属的本地自然日是否仍是当前自然日。 */
export function isAgentQuotaDayCurrent(dayStartMs: number, nowMs = Date.now()): boolean {
  return dayStartMs === todayStartMs(nowMs);
}

/** 下一个本地自然日 0 点，按日历推进（夏令时切换日不固定为 24 小时）。 */
export function nextLocalDayStartMs(nowMs = Date.now()): number {
  const date = new Date(nowMs);
  date.setDate(date.getDate() + 1);
  return todayStartMs(date.getTime());
}

/** 锚点最大年龄：今日首条采样与零点前锚点的时间差超过此值即不外推——好几天
 *  没采样时无法区分空档内的消耗归属，宁可漏算也不把多日消耗堆到恢复采样的
 *  那一天。与 Rust 端 quota_history::ANCHOR_MAX_AGE_MS 同值，前后端勿单独改动。 */
export const ANCHOR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const AGENT_QUOTA_WINDOWS: Record<AgentQuotaSource, ReadonlySet<AgentQuotaWindowKey>> = {
  codex: new Set(["hour5", "weekly", "codex_30d"]),
  claude: new Set(["hour5", "weekly", "opus_weekly", "sonnet_weekly", "claude_budget"]),
  cursor: new Set(["weekly", "cursor_auto", "cursor_api", "cursor_total"]),
  kimi: new Set(["hour5", "weekly", "monthly"]),
  gemini: new Set(["pro", "flash", "flash_lite"]),
};

/** Pick one series for the selected period. Never splice a previous
 *  plan's Auto or weekly history onto a total or fixed 30-day series.
 *  Omit nowMs for historical selection at the latest sample's timestamp. */
export function currentQuotaKey(
  snapshots: AgentQuotaSnapshot[],
  fallback: AgentQuotaWindowKey,
  nowMs?: number
) {
  if (snapshots.length === 0) return fallback;
  const latest = snapshots.reduce((a, b) => a.ts > b.ts ? a : b);
  const atMs = nowMs ?? latest.ts;
  const has = (key: AgentQuotaWindowKey) =>
    latest.windows.some((w) => w.key === key && isValidWindow(latest.source, w, atMs));
  if (latest.source === "gemini") {
    const models = ["pro", "flash", "flash_lite"] as const;
    return models.find(key => latest.windows.some(w => w.key === key && w.used_pct === 100))
      ?? models.find(has) ?? fallback;
  }
  if (latest.source === "cursor") {
    if (has("weekly")) return "weekly";
    if (!has("cursor_auto")) {
      if (has("cursor_api")) return "cursor_api";
      if (has("cursor_total")) return "cursor_total";
    }
  }
  if (latest.source === "codex" && has("codex_30d") && !has("weekly")) return "codex_30d";
  if (latest.source === "kimi" && has("monthly") && !has("weekly")) return "monthly";
  if (!has("weekly") && has("hour5")) return "hour5";
  return fallback;
}

/** Keep model quotas distinct from time-based windows throughout the dashboard. */
export function dashboardQuotaKind(key?: AgentQuotaWindowKey) {
  switch (key) {
    case "pro": case "flash": case "flash_lite": case "codex_30d": case "monthly": case "hour5":
      return key;
    case "cursor_total": case "cursor_auto": case "cursor_api":
      return "billing";
    default:
      return "weekly";
  }
}

export type DashboardQuotaKind = ReturnType<typeof dashboardQuotaKind>;

export function isGeminiModel(key: DashboardQuotaKind) {
  return key === "pro" || key === "flash" || key === "flash_lite";
}

function isAgentQuotaSource(value: string): value is AgentQuotaSource {
  return (
    value === "codex" || value === "claude" || value === "cursor" || value === "kimi" || value === "gemini"
  );
}

function isValidUsedPct(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

function isValidWindow(
  source: string,
  window: AgentQuotaWindow,
  atMs: number
): window is AgentQuotaWindow {
  return (
    isAgentQuotaSource(source) &&
    AGENT_QUOTA_WINDOWS[source].has(window.key) &&
    (source === "cursor" && window.key === "weekly"
      ? isValidCursorWeek(window.used_pct, window.reset_at, atMs)
      : isValidUsedPct(window.used_pct))
  );
}

const scopedSources = ["codex", "claude", "kimi", "cursor", "gemini"] as const;
type ScopedSource = typeof scopedSources[number];
export function usesLoginPeriod(source?: string): source is ScopedSource {
  return scopedSources.some(id => id === source);
}

// Legacy or remote snapshots cannot establish a continuous local login.
export function currentLoginHistory(rows: AgentQuotaSnapshot[]): AgentQuotaSnapshot[] {
  const latest: Partial<Record<ScopedSource, AgentQuotaSnapshot>> = {};
  for (const row of rows) {
    if ("device_id" in row || !usesLoginPeriod(row.source) || !row.login_period || !Number.isFinite(row.ts)) continue;
    const prior = latest[row.source];
    if (!prior || row.ts >= prior.ts) latest[row.source] = row;
  }
  return rows.filter(row => {
    if ("device_id" in row) return false;
    if (!usesLoginPeriod(row.source)) return true;
    const current = latest[row.source];
    return current && row.login_period === current.login_period && row.plan_type === current.plan_type;
  });
}

/** Also guard the render between a live refresh and the next history reload. */
export function currentLoginDeltas(
  deltas: AgentQuotaDeltaMap, periods: Partial<Record<ScopedSource, string | undefined>>
): AgentQuotaDeltaMap {
  const copy = { ...deltas };
  for (const source of scopedSources) {
    const rows = deltas[source];
    if (rows && (!periods[source] || Object.values(rows).some(d => d.login_period !== periods[source]))) {
      delete copy[source];
    }
  }
  return copy;
}

function isKnownQuotaReset(resetAt: number | null | undefined): resetAt is number {
  return typeof resetAt === "number" && Number.isFinite(resetAt) && resetAt > 0;
}

function preferCursorBillingWindow(
  old: AgentQuotaWindow,
  candidate: AgentQuotaWindow
): boolean {
  const oldReset = isKnownQuotaReset(old.reset_at) ? old.reset_at : null;
  const candidateReset = isKnownQuotaReset(candidate.reset_at) ? candidate.reset_at : null;
  if (oldReset !== candidateReset) {
    if (oldReset === null) return true;
    if (candidateReset === null) return false;
    return candidateReset > oldReset;
  }
  return candidate.used_pct > old.used_pct;
}

/** Deduplicate verified local samples taken in the same second. */
export function mergeAgentQuotaSnapshots(local: AgentQuotaSnapshot[]): AgentQuotaSnapshot[] {
  const byKey = new Map<string, AgentQuotaSnapshot>();
  for (const snapshot of currentLoginHistory(local)) {
    if (!Number.isFinite(snapshot.ts) || !isAgentQuotaSource(snapshot.source)) continue;
    const validWindows = snapshot.windows.filter((window) =>
      isValidWindow(snapshot.source, window, snapshot.ts)
    );
    if (validWindows.length === 0) continue;
    // 同一轮采样时间可能相差几毫秒，按本地同秒去重口径合并。
    const key = `${snapshot.source}:${Math.floor(snapshot.ts / 1000)}`;
    const previous = byKey.get(key);
    if (!previous) {
      byKey.set(key, {
        source: snapshot.source,
        ts: snapshot.ts,
        plan_type: snapshot.plan_type,
        ...(usesLoginPeriod(snapshot.source) ? { login_period: snapshot.login_period } : {}),
        windows: validWindows.map((window) => ({ ...window })),
      });
      continue;
    }

    const windowMap = new Map<AgentQuotaWindowKey, AgentQuotaWindow>();
    for (const window of previous.windows) windowMap.set(window.key, { ...window });
    for (const window of validWindows) {
      const old = windowMap.get(window.key);
      const replace = !old
        || (window.key === "cursor_auto" || window.key === "cursor_api"
          ? preferCursorBillingWindow(old, window)
          : window.used_pct > old.used_pct);
      if (replace) {
        windowMap.set(window.key, { ...window });
      }
    }
    previous.windows = [...windowMap.values()];
    previous.plan_type ||= snapshot.plan_type;
    previous.ts = Math.min(previous.ts, snapshot.ts);
  }
  return [...byKey.values()].sort((a, b) => a.ts - b.ts);
}

function sameResetAt(a: number | null, b: number | null): boolean {
  return (a ?? null) === (b ?? null);
}

/** 合并后只缓存零点前每个来源、每个有效窗口的最新样本。
 * 同一来源的不同窗口可能在不同时间采样，不能只取最后一条快照。 */
export function latestQuotaAnchors(snapshots: AgentQuotaSnapshot[], dayStartMs: number) {
  const anchors = new Map<string, AgentQuotaSnapshot>();
  for (const snapshot of snapshots) {
    if (snapshot.ts >= dayStartMs || !isAgentQuotaSource(snapshot.source)) continue;
    for (const window of snapshot.windows) {
      if (!isValidWindow(snapshot.source, window, snapshot.ts)) continue;
      const key = `${snapshot.source}:${window.key}`;
      const previous = anchors.get(key);
      if (!previous || snapshot.ts > previous.ts) {
        anchors.set(key, { ...snapshot, windows: [window] });
      }
    }
  }
  return anchors;
}

/**
 * 计算“今日首个快照到今日峰值”的增量。
 * 每个来源/窗口独立处理；reset_at 变化时分段重新起算，并汇总当天各段的正增量。
 * 锚点（零点空档归属修复）：ts < dayStartMs 的快照按分组键（source:windowKey）
 * 各取 ts 最大的一条作锚点候选，仅当 今日首条.ts − 锚点.ts <= ANCHOR_MAX_AGE_MS
 * 时前置到该组序列开头再走现有切段逻辑，把“零点 ~ 今日首条采样”空档的消耗
 * 归入今天；超过 24 小时不外推，避免把多日消耗堆到恢复采样的那一天。若空档内
 * 发生过重置（锚点与首条 reset_at 不同），sameResetAt 会把锚点单独成段、
 * 段长 < 2 贡献 0，天然正确。另一个守卫：锚点 used_pct 高于今日首条（空档内
 * 发生过重置但两端 reset_at 同值，例如双方都是 null）时不前置——前置会让首段
 * 从更高的锚点值起算，结果比不前置还少；不前置则与无锚点完全一致（Rust 端
 * 同场景下锚点单独成段贡献 0，两端结果仍同口径）。samples 为含锚点后的条数。
 * Cursor 例外：cursor_auto/cursor_api 排序后的首条今日记录若落在 dayStartMs
 * 所在首秒（合成的零点基线，含 +999ms），说明今日已有起点，不前置昨日锚点，
 * samples 也不计该锚点；没有这条基线或下一格才开始今日记录时仍沿用跨日空档规则。
 * 已知取舍：跨零点空档内的消耗无法区分发生在零点前还是零点后，统一归到恢复
 * 采样的这一天。
 * 与 Rust 端 quota_history::today_deltas_from 的锚点规则同口径，两端勿单独改动。
 */
export function calculateAgentQuotaDeltas(
  snapshots: AgentQuotaSnapshot[],
  dayStartMs: number,
  nowMs = Date.now()
): AgentQuotaDeltaMap {
  const grouped = new Map<string, { ts: number; window: AgentQuotaWindow }[]>();
  // Cached pre-midnight anchors may belong to a previous login. Restrict
  // them together with today's readings before picking a per-window baseline.
  const eligible = currentLoginHistory(snapshots.filter(s => s.ts <= nowMs));
  const anchors = latestQuotaAnchors(eligible, dayStartMs);
  const periods: Partial<Record<ScopedSource, string>> = {};
  for (const snapshot of eligible) {
    if (snapshot.ts < dayStartMs || !isAgentQuotaSource(snapshot.source)) continue;
    if (usesLoginPeriod(snapshot.source)) periods[snapshot.source] = snapshot.login_period;
    for (const window of snapshot.windows) {
      if (!isValidWindow(snapshot.source, window, snapshot.ts)) continue;
      // A spending ratio has neither a reliable reset nor a fixed denominator.
      if (window.key === "claude_budget") continue;
      const key = `${snapshot.source}:${window.key}`;
      const items = grouped.get(key) ?? [];
      items.push({ ts: snapshot.ts, window });
      grouped.set(key, items);
    }
  }

  const result: AgentQuotaDeltaMap = {};
  for (const [key, items] of grouped) {
    items.sort((a, b) => a.ts - b.ts);
    const [source, windowKey] = key.split(":") as [AgentQuotaSource, AgentQuotaWindowKey];
    // 锚点前置：锚点 ts 已保证早于今日 0 点（必然早于今日首条），
    // 只需再校验 24h 年龄上限；samples 取含锚点后的 items.length。
    // 值守卫：锚点 used_pct 高于今日首条（空档内重置过但 reset_at 同值，
    // 含双方都是 null）时不前置——前置会让首段从更高值起算、结果偏少；
    // 不前置与无锚点时完全一致。
    // Cursor 合成零点基线（今日首条落在 dayStartMs 所在首秒）自带起点，
    // 既不前置昨日锚点，也不把锚点计入 samples；锚点缓存本身保留给其他池。
    const anchor = anchors.get(key);
    const anchorPct = anchor?.windows[0]?.used_pct ?? 0;
    const firstPct = items[0].window.used_pct;
    const cursorDayBaseline = source === "cursor"
      && (windowKey === "cursor_auto" || windowKey === "cursor_api")
      && items[0].ts >= dayStartMs
      && Math.floor(items[0].ts / 1000) === Math.floor(dayStartMs / 1000);
    if (
      anchor &&
      !cursorDayBaseline &&
      anchorPct <= firstPct &&
      items[0].ts - anchor.ts <= ANCHOR_MAX_AGE_MS
    ) {
      items.unshift({ ts: anchor.ts, window: anchor.windows[0] });
    }
    // 每段只需起点与峰值，不再复制整段窗口或展开为 Math.max 的参数。
    let start = items[0].window.used_pct;
    let peak = start;
    let deltaPct = 0;
    for (let i = 1; i < items.length; i++) {
      const current = items[i].window;
      if (!sameResetAt(items[i - 1].window.reset_at, current.reset_at)) {
        deltaPct += peak - start;
        start = current.used_pct;
        peak = start;
      } else {
        peak = Math.max(peak, current.used_pct);
      }
    }
    deltaPct += peak - start;
    if (deltaPct <= 0) continue;
    const sourceResult = result[source] ?? {};
    sourceResult[windowKey] = {
      pct: Math.round(deltaPct * 100) / 100,
      samples: items.length,
      ...(usesLoginPeriod(source) ? { login_period: periods[source] } : {}),
    } satisfies AgentQuotaDelta;
    result[source] = sourceResult;
  }
  return result;
}
