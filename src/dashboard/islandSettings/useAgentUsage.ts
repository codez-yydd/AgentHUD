/**
 * 「排序」分区用的账号数据：首帧 island_quota_snapshot，之后跟
 * zbar://hud-bar-usage 推送（与灵动岛主页额度卡同一数据流，口径完全一致）。
 *
 * 为什么不在设置窗口里另起一个轮询命令：账号列表的定义（哪些 provider 展开
 * 成账号、展示名与套餐怎么来）全在 Rust 的 hud_bar 线程里，设置窗口只是
 * 换个姿势展示同一份快照；再发明一份取数路径只会让两处口径漂移。
 *
 * 排序规则与 IslandApp.orderedUsage 共用 orderHudAgents：精确 id 优先，
 * 旧裸 minimax/opencodego 只兼容首个账号，其余新账号保持数据源原顺序。
 */
import { useEffect, useMemo, useState } from "react";
import { getQuotaSnapshot, onEvent } from "../../island/api";
import type { HudBarAgent, HudBarUsage } from "../../island/types";
import { orderHudAgents } from "../../hudAgentIdentity";
import {
  acceptAgentUsageSnapshot,
  advanceAgentUsageState,
  agentUsageTimerDelay,
  syncAgentUsageState,
  type AgentUsageState,
} from "./agentUsageSync";

/** 额度推送事件名（与 Rust 侧 hud_bar 的广播事件同一字面量） */
const HUD_BAR_USAGE_EVENT = "zbar://hud-bar-usage";

/**
 * 读取并排序账号列表。
 * @param order 用户自定义顺序（config.agentOrder）；空数组/未设置 = 数据源顺序
 * @returns 已排序账号与同一时刻；尚未拿到快照时为空数组（分区显示空态提示）
 */
export function useOrderedAgents(order: string[] | undefined): {
  agents: HudBarAgent[];
  now: number;
} {
  const [state, setState] = useState<AgentUsageState>(() =>
    syncAgentUsageState(null, Date.now())
  );

  // 先订阅推送再补首帧：晚到的首帧只在当前完全没有数据时采纳，不能覆盖
  // 已经到达的更新推送。
  useEffect(() => {
    let alive = true;
    const off = onEvent<HudBarUsage>(HUD_BAR_USAGE_EVENT, (next) => {
      if (next?.agents) {
        setState(syncAgentUsageState(next, Date.now()));
      }
    });
    getQuotaSnapshot()
      .then((snapshot) => {
        if (alive && snapshot) {
          setState(current =>
            acceptAgentUsageSnapshot(current, snapshot, Date.now())
          );
        }
      })
      .catch(() => {
        /* 静默：拿不到快照时排序分区显示空态，其它分区不受影响 */
      });
    return () => {
      alive = false;
      off();
    };
  }, []);

  // 一次性最近到期计时；长窗口由 nextQuotaExpiryDelay 限幅后逐次续排。
  // 每次推送会替换 state，effect 自动清掉旧计时。
  useEffect(() => {
    const now = Date.now();
    const delay = agentUsageTimerDelay(state, now);
    if (delay == null) return;
    if (delay <= 0) {
      // effect 排定时器前时钟已越过 resetAt：立即按当前时刻推进，不再等旧 delay。
      setState(current => advanceAgentUsageState(current, now));
      return;
    }
    const timer = window.setTimeout(() => {
      setState(current => advanceAgentUsageState(current, Date.now()));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [state.delay, state.now, state.usage]);

  // 隐藏期间计时器可能被节流；恢复可见时按最新状态重新清理并续排。
  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden) {
        setState(current => advanceAgentUsageState(current, Date.now()));
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  const agents = useMemo(() => {
    const list = state.usage?.agents ?? [];
    if (!order?.length) return list;
    return orderHudAgents(list, order);
  }, [state.usage, order]);

  return { agents, now: state.now };
}
