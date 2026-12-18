import { formatCost } from "../../format";
import type {
  Currency,
  LiveSession,
  SessionToolCall,
  TaskCostBreakdown,
  TaskModel,
  TaskRequest,
  TaskRetryStats,
  TaskReminder,
} from "../../types";

export function projectName(session: LiveSession) {
  return session.project?.split(/[\\/]/).filter(Boolean).pop() ?? "";
}

export function targetName(session: LiveSession) {
  return session.title || [projectName(session), session.session_id.slice(-8)].filter(Boolean).join(" · ");
}

export interface TaskGroup {
  key: string;
  root: LiveSession;
  missing: boolean;
  members: { session: LiveSession; depth: number }[];
  start: number;
  end: number;
  requests: number;
  tokens: number;
  usd: number;
  cny: number;
}

function keyOf(session: LiveSession, id = session.session_id) {
  return `${session.source}/${id}`;
}

/** Each ledger row has one source-scoped key. Walk only from known roots.
 *  Cycles and their dependants are left separate, without recursive traversal. */
export function groupTasks(sessions: LiveSession[]): TaskGroup[] {
  const byKey = new Map(
    sessions.filter(s => s.session_id && (s.source === "codex" || s.source === "claude"))
      .map(s => [keyOf(s), s])
  );
  const children = new Map<LiveSession, LiveSession[]>();
  const roots: LiveSession[] = [];
  for (const session of byKey.values()) {
    const parent = session.parent_session_id && byKey.get(keyOf(session, session.parent_session_id));
    if (parent && !session.parent_missing) {
      const list = children.get(parent) ?? [];
      list.push(session);
      children.set(parent, list);
    } else {
      roots.push(session);
    }
  }
  const groups: TaskGroup[] = [];
  function collect(root: LiveSession, separate = false) {
    const group: TaskGroup = {
      key: keyOf(root), root, missing: Boolean(root.parent_missing || root.parent_session_id),
      members: [], start: root.started_at, end: root.last_at, requests: 0, tokens: 0, usd: 0, cny: 0,
    };
    const stack = [{ session: root, depth: 0 }];
    while (stack.length) {
      const member = stack.pop()!;
      const { session, depth } = member;
      byKey.delete(keyOf(session));
      group.members.push(member);
      group.start = Math.min(group.start, session.started_at);
      group.end = Math.max(group.end, session.last_at);
      group.requests += session.requests;
      group.tokens += session.total_tokens;
      group.usd += session.cost_usd;
      group.cny += session.cost_cny;
      if (separate) continue;
      const list = children.get(session) ?? [];
      list.sort((a, b) => b.started_at - a.started_at || b.session_id.localeCompare(a.session_id));
      for (const child of list) stack.push({ session: child, depth: depth + 1 });
    }
    groups.push(group);
  }
  for (const root of roots) collect(root);
  for (const session of byKey.values()) collect(session, true);
  return groups.sort((a, b) => b.end - a.end || a.key.localeCompare(b.key));
}

export function trackPosition(group: TaskGroup, session: LiveSession) {
  const scale = 100 / Math.max(1, group.end - group.start);
  return {
    left: (session.started_at - group.start) * scale,
    width: (session.last_at - session.started_at) * scale,
  };
}

/** One shared time scale for the selected session. Unknown endpoints render
 * as individual points, never as running timers or zero-length estimates. */
export function toolTracks(calls: SessionToolCall[]) {
  const times = calls.flatMap(call => [call.started_at, call.ended_at])
    .filter((time): time is number => time != null);
  if (!times.length) return [];
  const start = Math.min(...times);
  const scale = 100 / Math.max(1, Math.max(...times) - start);
  return calls.map(call => {
    const duration = call.started_at != null && call.ended_at != null
      ? call.ended_at - call.started_at : null;
    return {
      call,
      left: ((call.started_at ?? call.ended_at ?? start) - start) * scale,
      width: (duration ?? 0) * scale,
      duration,
    };
  });
}

export function isTaskReminder(value: unknown): value is TaskReminder {
  if (!value || typeof value !== "object") return false;
  const { source, task_key, time, quota_end } = value as Partial<TaskReminder>;
  return (source === "codex" || source === "claude")
    && (task_key === null || (typeof task_key === "string" && /^[0-9a-f]{16}$/.test(task_key)))
    && (quota_end === undefined || (source === "codex" && typeof time === "number"
      && Number.isSafeInteger(quota_end) && quota_end > time))
    && (time === null || (typeof time === "number" && Number.isSafeInteger(time) && time > 0));
}

export function reminderWindow(reminder: TaskReminder | undefined, now: number) {
  if (!reminder?.time) return 6;
  const hours = (now - reminder.time) / 3_600_000;
  return hours < 6 ? 6 : hours < 24 ? 24 : 72;
}

/** A stale or ambiguous reminder must never open the newest unrelated task. */
export function locateReminder(groups: TaskGroup[], reminder: TaskReminder) {
  if (!reminder.task_key) return null;
  let found: { task: TaskGroup; session: LiveSession } | null = null;
  for (const task of groups) {
    for (const { session } of task.members) {
      if (session.source !== reminder.source || session.task_key !== reminder.task_key) continue;
      if (found) return null;
      found = { task, session };
    }
  }
  return found;
}

type Totals = Omit<TaskModel, "model_id" | "cost_breakdown">;
type TaskTotal = Totals & Pick<TaskModel, "cost_breakdown">;

const COST_BREAKDOWN_KEYS = [
  "non_cache_input",
  "cache_read",
  "cache_write",
  "output",
] as const;

function usableBreakdown(value: unknown): value is TaskCostBreakdown {
  if (!value || typeof value !== "object") return false;
  const parts = value as Record<string, unknown>;
  return COST_BREAKDOWN_KEYS.every((key) => {
    const part = parts[key];
    if (!part || typeof part !== "object") return false;
    const { usd, cny } = part as Partial<Record<"usd" | "cny", unknown>>;
    return (
      typeof usd === "number" &&
      Number.isFinite(usd) &&
      typeof cny === "number" &&
      Number.isFinite(cny)
    );
  });
}

function emptyBreakdown(): TaskCostBreakdown {
  return {
    non_cache_input: { usd: 0, cny: 0 },
    cache_read: { usd: 0, cny: 0 },
    cache_write: { usd: 0, cny: 0 },
    output: { usd: 0, cny: 0 },
  };
}

function closeAmount(actual: number, expected: number): boolean {
  const scale = Math.max(Math.abs(actual), Math.abs(expected), Number.MIN_VALUE);
  return Math.abs(actual - expected) <= 1e-9 * scale;
}

function breakdownSums(breakdown: TaskCostBreakdown) {
  let usd = 0;
  let cny = 0;
  for (const key of COST_BREAKDOWN_KEYS) {
    usd += breakdown[key].usd;
    cny += breakdown[key].cny;
  }
  return { usd, cny };
}

function rowBreakdown(model: TaskModel): TaskCostBreakdown | null {
  if (!usableBreakdown(model.cost_breakdown)) return null;
  const breakdown = model.cost_breakdown;
  const sums = breakdownSums(breakdown);
  return closeAmount(sums.usd, model.cost_usd) && closeAmount(sums.cny, model.cost_cny)
    ? breakdown
    : null;
}

/** Validate an optional top-request split against its own unrounded cost.
 * Older IPC, missing, negative, non-finite or inconsistent parts hide only
 * the expand control; the ranked request itself stays visible. */
export function requestBreakdown(
  request: Pick<TaskRequest, "cost_usd" | "cost_cny" | "cost_breakdown">,
): TaskCostBreakdown | null {
  const usd = request.cost_usd;
  const cny = request.cost_cny;
  if (
    typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0 ||
    typeof cny !== "number" || !Number.isFinite(cny) || cny <= 0 ||
    !usableBreakdown(request.cost_breakdown)
  ) {
    return null;
  }
  const breakdown = request.cost_breakdown;
  if (COST_BREAKDOWN_KEYS.some(key => breakdown[key].usd < 0 || breakdown[key].cny < 0)) {
    return null;
  }
  const sums = breakdownSums(breakdown);
  return closeAmount(sums.usd, usd) && closeAmount(sums.cny, cny)
    ? breakdown
    : null;
}

function emptyTotals(): Totals {
  return { requests: 0, total_tokens: 0, retries: 0, cost_usd: 0, cost_cny: 0, unpriced_requests: 0 };
}

function addTotals(total: Totals, model: TaskModel) {
  total.requests += model.requests;
  total.total_tokens += model.total_tokens;
  total.cost_usd += model.cost_usd;
  total.cost_cny += model.cost_cny;
  total.unpriced_requests += model.unpriced_requests;
  total.retries += model.retries;
}

/** Roles and models are alternative views of the same full-window costs.
 * Never assign a session's full spend to its last model or multiply by retries. */
export function taskCosts(task: TaskGroup) {
  const main = emptyTotals();
  const agents = emptyTotals();
  const total: TaskTotal = emptyTotals();
  const models = new Map<string, TaskModel>();
  let breakdown: TaskCostBreakdown | null = null;
  let breakdownIncomplete = false;
  for (const { session, depth } of task.members) {
    for (const row of session.task_models ?? []) {
      const model = models.get(row.model_id) ?? { ...emptyTotals(), model_id: row.model_id };
      addTotals(model, row);
      models.set(row.model_id, model);
      addTotals(depth === 0 ? main : agents, row);
      addTotals(total, row);
      if (!breakdownIncomplete) {
        const parts = rowBreakdown(row);
        if (parts) {
          const accumulated: TaskCostBreakdown = breakdown ?? emptyBreakdown();
          for (const key of COST_BREAKDOWN_KEYS) {
            accumulated[key].usd += parts[key].usd;
            accumulated[key].cny += parts[key].cny;
          }
          breakdown = accumulated;
        } else if (row.cost_usd !== 0 || row.cost_cny !== 0) {
          // Only a known nonzero amount without parts makes the split
          // incomplete. Unknown-price or zero-cost legacy rows keep summing
          // to the same total, so they must not hide another known split.
          breakdownIncomplete = true;
          breakdown = null;
        }
      }
    }
  }
  if (!total.requests || total.requests !== task.requests) return null;
  if (!breakdownIncomplete && breakdown) total.cost_breakdown = breakdown;
  return {
    main, agents, total,
    models: [...models.values()].sort((a, b) =>
      b.cost_usd - a.cost_usd || b.total_tokens - a.total_tokens || a.model_id.localeCompare(b.model_id)
    ),
  };
}


export function estimatedCost(cost: number, currency: Currency, missing = 0) {
  if (!missing) return formatCost(cost, currency);
  return cost ? formatCost(cost, currency) + "*" : "—";
}

export const TINY_COST_DISPLAY_LIMIT = 0.00005;

export function formatTaskCost(value: number, currency: Currency): string {
  if (value > 0 && value < TINY_COST_DISPLAY_LIMIT) {
    return `<${currency === "cny" ? "¥" : "$"}0.0001`;
  }
  return formatCost(value, currency);
}

/** A request-specific estimate uses the same tiny-amount threshold as the
 * breakdown. Missing/null (old IPC or unpriced row) stays unknown, not zero. */
export function taskRequestCost(
  row: Pick<TaskRequest, "cost_usd" | "cost_cny">,
  currency: Currency,
): string {
  const value = currency === "cny" ? row.cost_cny : row.cost_usd;
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return formatTaskCost(value, currency);
}

export function taskRequestCount(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value)).toLocaleString()
    : "—";
}

export const stamp = (ts: number) => {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${d.toTimeString().slice(0, 8)}`;
};

export interface TaskTopRequest {
  key: string;
  session: LiveSession;
  depth: number;
  request: TaskRequest;
  rankUsd: number;
  order: number;
}

export interface TaskTopRequests {
  items: TaskTopRequest[];
  missingPrices: boolean;
  partialCandidates: boolean;
}

/** Merge the per-session top candidates for the selected task. Raw USD cost
 * is the unrounded rank; ties preserve member/candidate order. */
export function taskTopRequests(members: TaskGroup["members"]): TaskTopRequests {
  const candidates: TaskTopRequest[] = [];
  let missingPrices = false;
  let partialCandidates = false;
  let order = 0;
  for (const { session, depth } of members) {
    if ((session.unpriced_requests ?? 0) > 0) missingPrices = true;
    if (!Array.isArray(session.top_requests)) {
      partialCandidates = true;
      continue;
    }
    for (const request of session.top_requests) {
      const usd = request.cost_usd;
      const cny = request.cost_cny;
      if (
        typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0 ||
        typeof cny !== "number" || !Number.isFinite(cny) || cny <= 0 ||
        !Number.isFinite(request.ts)
      ) {
        partialCandidates = true;
        continue;
      }
      candidates.push({
        key: `${session.source}\u0000${session.session_id}\u0000${request.row_key}\u0000${order}`,
        session,
        depth,
        request,
        rankUsd: usd,
        order,
      });
      order += 1;
    }
  }
  candidates.sort((a, b) => b.rankUsd - a.rankUsd || a.order - b.order);
  return {
    items: candidates.slice(0, 3),
    missingPrices,
    partialCandidates,
  };
}

export function resolveTaskSession(
  task: TaskGroup,
  selection: { key: string; id: string } | undefined,
  matched?: LiveSession,
): LiveSession {
  const selected = task.key === selection?.key
    ? task.members.find(member => member.session.session_id === selection.id)?.session
    : undefined;
  return matched ?? selected ?? task.root;
}

export type TaskRequestTarget = Pick<TaskRequest, "row_key" | "ts">;

/** Top and recent requests carry the same row identity within one session. */
export function locateTaskRequest(session: LiveSession, target: TaskRequestTarget) {
  const matches = (row: TaskRequest) =>
    row.row_key === target.row_key && row.ts === target.ts;
  if (target.row_key) {
    const recent = (session.recent_requests ?? []).filter(matches);
    if (recent.length === 1) return { kind: "recent", row: recent[0] } as const;
    if (recent.length === 0) {
      const top = (session.top_requests ?? []).filter(matches);
      if (top.length === 1) return { kind: "outsideRecent", row: top[0] } as const;
      if (!top.length) {
        const stats = session.insights;
        const evidence = [stats?.last_failure, ...(stats?.last_switch ?? [])];
        const row = evidence.find(candidate => candidate && matches(candidate));
        if (row) return { kind: "outsideRecent", row } as const;
      }
    }
  }
  return { kind: "unavailable" } as const;
}

function emptyRetryStats(): TaskRetryStats {
  return { requests: 0, retries: 0, cost_usd: 0, cost_cny: 0, unpriced_requests: 0 };
}

function validRetryStats(value: unknown): value is TaskRetryStats {
  if (!value || typeof value !== "object") return false;
  const stats = value as Partial<Record<keyof TaskRetryStats, unknown>>;
  return (["requests", "retries", "unpriced_requests"] as const).every(key =>
    typeof stats[key] === "number" && Number.isFinite(stats[key]) && stats[key] >= 0
  ) && (["cost_usd", "cost_cny"] as const).every(key =>
    typeof stats[key] === "number" && Number.isFinite(stats[key]) && stats[key] >= 0
  );
}

function addRetryStats(target: TaskRetryStats, source: TaskRetryStats) {
  target.requests += source.requests;
  target.retries += source.retries;
  target.cost_usd += source.cost_usd;
  target.cost_cny += source.cost_cny;
  target.unpriced_requests += source.unpriced_requests;
}

export interface TaskRetryBuckets {
  main: TaskRetryStats;
  agents: TaskRetryStats;
  total: TaskRetryStats;
  supported: boolean;
}

/** Merge modern per-session retry stats. Missing/old stats disable the rich
 * view so callers can keep the legacy retry-total note instead of showing
 * incomplete zeros. */
export function taskRetryStats(members: TaskGroup["members"]): TaskRetryBuckets {
  const main = emptyRetryStats();
  const agents = emptyRetryStats();
  const total = emptyRetryStats();
  let supported = true;
  for (const { session, depth } of members) {
    if (!validRetryStats(session.retry_stats)) {
      supported = false;
      continue;
    }
    addRetryStats(depth === 0 ? main : agents, session.retry_stats);
    addRetryStats(total, session.retry_stats);
  }
  return { main, agents, total, supported };
}

/** A failed request may also have retried. Its cost is already in the ledger. */
export function taskHighlights(members: TaskGroup["members"], top: TaskTopRequests, totalUsd: number) {
  const ranked = top.items.reduce((sum, item) => sum + item.rankUsd, 0);
  const share = !top.partialCandidates && !top.missingPrices && totalUsd > 0 &&
    ranked > 0 && ranked <= totalUsd * (1 + 1e-9) ? Math.min(1, ranked / totalUsd) : null;
  let failures = 0, unknown = 0, usd = 0, cny = 0;
  let last: { session: LiveSession; row: TaskRequest } | undefined;
  let agent: LiveSession | undefined;
  for (const { session, depth } of members) {
    const stats = session.insights;
    if (!stats) return null;
    failures += stats.failures;
    unknown += stats.unpriced_failures;
    usd += stats.failed_usd;
    cny += stats.failed_cny;
    const row = stats.last_failure;
    if (row && (!last || row.ts > last.row.ts)) last = { session, row };
    if (depth && session.cost_usd > (agent?.cost_usd ?? 0)) agent = session;
  }
  return { share, failures, unknown, usd, cny, last, agent: top.missingPrices ? undefined : agent };
}
