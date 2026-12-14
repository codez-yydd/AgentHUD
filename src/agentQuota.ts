import type { TFn } from "./i18n";
import type {
  AgentQuotaDelta,
  AgentQuotaDeltaMap,
  AgentQuotaSource,
  AgentQuotaSnapshot,
  AgentQuotaWindow,
  AgentQuotaWindowKey,
  ClaudeRateLimits,
  CursorPlanInfo,
  RemoteAgentQuotaSnapshot,
} from "./types";

/** Never combine a plan-wide reading with the Auto or API pool. */
export function cursorTotalOnly(plan?: CursorPlanInfo | null): number | null {
  if (!plan || plan.enabled === false || plan.auto_pct != null || plan.api_pct != null) return null;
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

/** 锚点最大年龄：今日首条采样与零点前锚点的时间差超过此值即不外推——好几天
 *  没采样时无法区分空档内的消耗归属，宁可漏算也不把多日消耗堆到恢复采样的
 *  那一天。与 Rust 端 quota_history::ANCHOR_MAX_AGE_MS 同值，前后端勿单独改动。 */
export const ANCHOR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const AGENT_QUOTA_WINDOWS: Record<AgentQuotaSource, ReadonlySet<AgentQuotaWindowKey>> = {
  codex: new Set(["hour5", "weekly", "codex_30d"]),
  claude: new Set(["hour5", "weekly", "opus_weekly", "sonnet_weekly", "claude_budget"]),
  cursor: new Set(["cursor_auto", "cursor_api", "cursor_total"]),
  kimi: new Set(["hour5", "weekly", "monthly"]),
};

/** Pick one series for the selected period. Never splice a previous
 *  plan's Auto or weekly history onto a total or fixed 30-day series. */
export function currentQuotaKey(snapshots: AgentQuotaSnapshot[], fallback: AgentQuotaWindowKey) {
  if (snapshots.length === 0) return fallback;
  const latest = snapshots.reduce((a, b) => a.ts > b.ts ? a : b);
  const has = (key: AgentQuotaWindowKey) => latest.windows.some((w) => w.key === key);
  if (latest.source === "cursor" && has("cursor_total") && !has("cursor_auto") && !has("cursor_api")) return "cursor_total";
  if (latest.source === "codex" && has("codex_30d") && !has("weekly")) return "codex_30d";
  if (latest.source === "kimi" && has("monthly") && !has("weekly")) return "monthly";
  return fallback;
}

function isAgentQuotaSource(value: string): value is AgentQuotaSource {
  return (
    value === "codex" || value === "claude" || value === "cursor" || value === "kimi"
  );
}

function isValidUsedPct(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

function isValidWindow(
  source: string,
  window: AgentQuotaWindow
): window is AgentQuotaWindow {
  return (
    isAgentQuotaSource(source) &&
    AGENT_QUOTA_WINDOWS[source].has(window.key) &&
    isValidUsedPct(window.used_pct)
  );
}

type ScopedSource = "claude" | "kimi";
export function usesLoginPeriod(source?: string): source is ScopedSource {
  return source === "claude" || source === "kimi";
}

// Legacy or remote snapshots cannot establish a continuous local login.
export function currentLoginHistory(rows: AgentQuotaSnapshot[]): AgentQuotaSnapshot[] {
  const latest: Partial<Record<ScopedSource, AgentQuotaSnapshot>> = {};
  for (const row of rows) {
    if (!usesLoginPeriod(row.source) || !row.login_period || !Number.isFinite(row.ts)) continue;
    const prior = latest[row.source];
    if (!prior || row.ts >= prior.ts) latest[row.source] = row;
  }
  return rows.filter(row => {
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
  for (const source of ["claude", "kimi"] as const) {
    const rows = deltas[source];
    if (rows && (!periods[source] || Object.values(rows).some(d => d.login_period !== periods[source]))) {
      delete copy[source];
    }
  }
  return copy;
}

/** 同一时刻多设备采样合并：额度百分比不相加，取较高值避免低估。 */
export function mergeAgentQuotaSnapshots(
  local: AgentQuotaSnapshot[],
  remote: RemoteAgentQuotaSnapshot[]
): AgentQuotaSnapshot[] {
  const byKey = new Map<string, AgentQuotaSnapshot>();
  for (const snapshot of [...currentLoginHistory(local), ...remote.filter(s => !usesLoginPeriod(s.source))]) {
    if (!Number.isFinite(snapshot.ts) || !isAgentQuotaSource(snapshot.source)) continue;
    const validWindows = snapshot.windows.filter((window) =>
      isValidWindow(snapshot.source, window)
    );
    if (validWindows.length === 0) continue;
    // 各设备的同一轮采样时间可能相差几毫秒，按本地同秒去重口径合并。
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
      if (!old || window.used_pct > old.used_pct) {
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

/** 远端 Cursor 失真快照过滤的百分比容差（百分点）。
 *  旧版本设备会持续上传「美元/百分比两套口径混用」的合成快照（实测虚高约 37 点）。
 *  周期百分比是账户级单调值：任何设备任何时刻采到的真实值都不可能超过本机刚
 *  拉到的实时值，超出容差的必然是失真合成值；取 2 点既足以区分失真样本，
 *  也容忍锚点几分钟滞后期间的真实增长。 */
const INFLATED_CURSOR_TOLERANCE_PCT = 2.0;

/**
 * 用本机最近一次实时拉取的 Cursor plan 百分比作锚点，剔除远端快照里
 * 当前周期内超出锚点 + 容差的失真窗口；剔除后 windows 为空的快照整条丢弃。
 * 锚点缺失（anchors 为 null）时原样返回，宁缺毋滥。
 */
export function filterInflatedRemoteCursorSnapshots(
  remote: RemoteAgentQuotaSnapshot[],
  anchors: {
    autoPct: number | null;
    apiPct: number | null;
    resetAtMs: number | null;
  } | null
): RemoteAgentQuotaSnapshot[] {
  if (!anchors) return remote;
  const out: RemoteAgentQuotaSnapshot[] = [];
  for (const snapshot of remote) {
    if (snapshot.source !== "cursor") {
      out.push(snapshot);
      continue;
    }
    const windows = snapshot.windows.filter((window) => {
      if (window.key !== "cursor_auto" && window.key !== "cursor_api") return true;
      const anchor = window.key === "cursor_auto" ? anchors.autoPct : anchors.apiPct;
      // 该侧无可用锚点时不过滤（宁缺毋滥）
      if (anchor === null || !Number.isFinite(anchor) || anchor <= 0) return true;
      // 仅精确匹配当前周期；reset 不匹配（含双方为 null）说明是其他周期
      // 的历史数据，不属于当前周期，直接保留（与 Rust 端清理同口径）
      const resetAt = window.reset_at ?? null;
      if (anchors.resetAtMs === null || resetAt === null || resetAt !== anchors.resetAtMs) {
        return true;
      }
      return window.used_pct <= anchor + INFLATED_CURSOR_TOLERANCE_PCT;
    });
    if (windows.length > 0) {
      out.push({ ...snapshot, windows });
    }
  }
  return out;
}

/** 合并后只缓存零点前每个来源、每个有效窗口的最新样本。
 * 同一来源的不同窗口可能在不同时间采样，不能只取最后一条快照。 */
export function latestQuotaAnchors(snapshots: AgentQuotaSnapshot[], dayStartMs: number) {
  const anchors = new Map<string, AgentQuotaSnapshot>();
  for (const snapshot of snapshots) {
    if (snapshot.ts >= dayStartMs || !isAgentQuotaSource(snapshot.source)) continue;
    for (const window of snapshot.windows) {
      if (!isValidWindow(snapshot.source, window)) continue;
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
      if (!isValidWindow(snapshot.source, window)) continue;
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
    // 锚点前置：锚点 ts 已保证早于今日 0 点（必然早于今日首条），
    // 只需再校验 24h 年龄上限；samples 取含锚点后的 items.length。
    // 值守卫：锚点 used_pct 高于今日首条（空档内重置过但 reset_at 同值，
    // 含双方都是 null）时不前置——前置会让首段从更高值起算、结果偏少；
    // 不前置与无锚点时完全一致。
    const anchor = anchors.get(key);
    const anchorPct = anchor?.windows[0]?.used_pct ?? 0;
    const firstPct = items[0].window.used_pct;
    if (
      anchor &&
      anchorPct <= firstPct &&
      items[0].ts - anchor.ts <= ANCHOR_MAX_AGE_MS
    ) {
      items.unshift({ ts: anchor.ts, window: anchor.windows[0] });
    }
    const [source, windowKey] = key.split(":") as [AgentQuotaSource, AgentQuotaWindowKey];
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
