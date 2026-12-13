import type { LiveSession, SessionToolCall } from "../../types";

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
