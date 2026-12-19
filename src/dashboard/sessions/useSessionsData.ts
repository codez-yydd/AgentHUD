/** 仅保存当前视图的快照，活跃时每 15 秒刷新，连续空闲时最长 45 秒。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { visibleInterval } from "../../visibleInterval";
import { getLiveSessions } from "../../api";
import type {
  RequestLogSource,
  SessionFeed,
} from "../../types";

/** 账本自动刷新间隔（毫秒） */
const REFRESH_MS = 15_000;

// The delta merger preserves the array only when every version and its order match.
// Stay below the native cache's 60-second idle expiry.
export function idleSkips(previous: SessionFeed | null, next: SessionFeed, skipped: number): number {
  if (previous?.sessions !== next.sessions || next.failed_sources.length ||
      next.sessions.some(session => session.state === "running")) return 0;
  return Math.min(2, skipped + 1);
}

/** 会话选择器的最小标识（来源 + 会话 id 才能唯一定位一个会话） */
export interface SessionTarget {
  source: RequestLogSource;
  sessionId: string;
}

export interface SessionsFeedState {
  feed: SessionFeed | null;
  /** 首载中（还没有任何数据） */
  loading: boolean;
  /** 已有数据、正在后台刷新（表格不闪骨架） */
  refreshing: boolean;
  error: string | null;
  /** 数据自身的取数时刻（后端 generated_at，不是前端收到响应的时刻） */
  lastUpdatedAt: number | null;
  reload: () => void;
}

export function useSessionsFeed(windowHours: number, includeTasks: boolean, today = false, includePoints = true): SessionsFeedState {
  const [feed, setFeed] = useState<(SessionFeed & { includePoints: boolean }) | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastStart = useRef(0);
  const pending = useRef(false);
  const idle = useRef(0);
  const remaining = useRef(0);
  const requestId = useRef(0);
  const snapshot = useRef<SessionFeed | null>(null);

  const reload = useCallback(() => {
    const id = ++requestId.current;
    lastStart.current = Date.now();
    remaining.current = 0;
    pending.current = true;
    if (snapshot.current) setRefreshing(true);
    else setLoading(true);
    setError(null);
    getLiveSessions(windowHours, includeTasks, today, includePoints, snapshot.current ?? undefined)
      .then((next) => {
        if (id !== requestId.current) return;
        if (today && next.day_start == null) throw new Error("Daily session data unavailable");
        idle.current = today ? 0 : idleSkips(snapshot.current, next, idle.current);
        remaining.current = idle.current;
        snapshot.current = next;
        setFeed({ ...next, includePoints });
      })
      .catch((err: unknown) => {
        if (id !== requestId.current) return;
        // 后台刷新失败保留旧数据（页面降级为「上次的数据 + 错误条」）
        idle.current = 0;
        setError(String(err));
      })
      .finally(() => {
        if (id !== requestId.current) return;
        pending.current = false;
        setLoading(false);
        setRefreshing(false);
      });
  }, [windowHours, includeTasks, today, includePoints]);

  useEffect(() => {
    snapshot.current = null;
    idle.current = 0;
    setFeed(null);
    setRefreshing(false);
    reload();
    // Keep the daily preview stable until explicit refresh or local midnight.
    const calendar = () => {
      const date = new Date();
      return date.toDateString() + "/" + date.setHours(0, 0, 0, 0);
    };
    let day = calendar();
    const checkDay = () => {
      const next = calendar();
      if (next !== day) {
        day = next;
        snapshot.current = null;
        setFeed(null);
        reload();
      }
    };
    let midnight: number | undefined;
    const scheduleMidnight = () => {
      window.clearTimeout(midnight);
      const next = new Date();
      next.setHours(24, 0, 0, 0);
      midnight = window.setTimeout(() => {
        if (document.hidden) return;
        checkDay();
        scheduleMidnight();
      }, Math.max(100, next.getTime() - Date.now() + 50));
    };
    const visibility = () => {
      if (document.hidden) window.clearTimeout(midnight);
      else {
        checkDay();
        scheduleMidnight();
      }
    };
    if (today) {
      if (!document.hidden) scheduleMidnight();
      document.addEventListener("visibilitychange", visibility);
    }
    const refresh = () => {
      if (pending.current) return;
      if (remaining.current > 0) {
        remaining.current--;
        return;
      }
      reload();
    };
    // Keep the calendar check for system clock and timezone changes.
    const stop = visibleInterval(today ? checkDay : refresh, REFRESH_MS, () => {
      idle.current = remaining.current = 0;
      const elapsed = Date.now() - lastStart.current;
      if (!today && (elapsed < 0 || elapsed >= REFRESH_MS)) refresh();
    });
    return () => {
      requestId.current++;
      stop();
      window.clearTimeout(midnight);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [reload, today]);

  const current = feed?.window_hours === windowHours && (feed.day_start != null) === today &&
    feed.include_tasks === includeTasks && feed.includePoints === includePoints ? feed : null;
  return {
    feed: current,
    loading: loading || (!current && !error),
    refreshing,
    error,
    lastUpdatedAt: current?.generated_at ?? null,
    reload,
  };
}
