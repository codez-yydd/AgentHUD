import { dateStr } from "./format";
import { todayStartMs } from "./agentQuota";
import type { AccountQuotaEntry } from "./types";

/** 今日增量缓存沿用原有 {date, delta} 形状；date 是数据归属日。 */
export interface DatedTodayDelta {
  date: string;
  delta: [number, number];
}

export interface TodayDeltaState {
  delta: [number, number];
  dayStart: number;
}

/** 冷启动/旧响应恢复：只接受归属日为 nowMs 本地当天的缓存。 */
export function parseDatedTodayDelta(
  cached: unknown,
  nowMs = Date.now()
): TodayDeltaState | null {
  if (!cached || typeof cached !== "object") return null;
  const { date, delta } = cached as Partial<DatedTodayDelta>;
  if (date !== dateStr(nowMs)) return null;
  if (
    !Array.isArray(delta)
    || typeof delta[0] !== "number"
    || typeof delta[1] !== "number"
  ) return null;
  return { delta: [delta[0], delta[1]], dayStart: todayStartMs(nowMs) };
}

/** 落盘日期取数据归属日，不能在延迟写盘时用当前日期重贴。 */
export function datedTodayDeltaPayload(state: TodayDeltaState): DatedTodayDelta {
  return { date: dateStr(state.dayStart), delta: state.delta };
}

/** 跨日只清账号行的今日增量回退，账号信息、套餐与剩余额度原样保留。 */
export function clearAccountTodayDeltas(entries: AccountQuotaEntry[]): AccountQuotaEntry[] {
  if (!entries.some(entry => entry.today_delta !== null)) return entries;
  return entries.map(entry => (
    entry.today_delta === null ? entry : { ...entry, today_delta: null }
  ));
}

/** account_quotas 的今日增量按请求归属日接收：跨日时保留账号/套餐/额度，
 *  只清 today_delta；current=false 供调用方决定是否推进额度时间戳。 */
export function acceptAccountQuotasForDay(
  entries: AccountQuotaEntry[],
  requestDayStart: number,
  nowMs = Date.now()
): { entries: AccountQuotaEntry[]; current: boolean } {
  const current = requestDayStart === todayStartMs(nowMs);
  return {
    entries: current ? entries : clearAccountTodayDeltas(entries),
    current,
  };
}
