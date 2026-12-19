import { getSyncConfig, listRemoteDevices, remoteUsage } from "./api";
import { remoteDeviceListIdentity } from "./dashboard/remoteScope";

export type UsageCount = { tokens: number; requests: number };
export type PendingUsage = { lastSyncAt?: number; pending: UsageCount | null; incomplete: boolean };
export type EvidenceRow = PendingUsage & { combined: UsageCount; source?: string; label?: string };
export type DeviceQuery = { from: number; to: number; source?: string; expected: UsageCount; identity?: string };

const zero = () => ({ tokens: 0, requests: 0 });
const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validCount = (c: UsageCount) => valid(c.tokens) && valid(c.requests);
const minus = (a: UsageCount, b: UsageCount) => ({
  tokens: a.tokens - b.tokens, requests: a.requests - b.requests,
});
const add = (a: UsageCount, b: UsageCount) => {
  a.tokens += b.tokens;
  a.requests += b.requests;
};

// Each successful remote source replaces its ledger slice. Anything outside
// those slices (local-only providers or a failed source) remains local.
export function splitUsage(total: UsageCount, rows: EvidenceRow[]) {
  const pending = zero(), cloud = zero();
  let incomplete = false;
  for (const row of rows) {
    if (!row.pending || !validCount(row.pending)) return null;
    const confirmed = minus(row.combined, row.pending);
    if (!validCount(confirmed)) return null;
    add(cloud, confirmed);
    add(pending, row.pending);
    incomplete ||= row.incomplete;
  }
  const local = minus(minus(total, cloud), pending);
  if (!validCount(total) || !validCount(local)) return null;
  return { cloud, pending, local, incomplete };
}

export type DeviceUsage = { name: string; local: boolean; usage: UsageCount; lastSeen?: number };
export type DeviceAudit = {
  actual: UsageCount;
  delta: UsageCount;
  devices: DeviceUsage[] | null;
};
export type AuditRecord = { result: DeviceAudit | "error"; checkedAt: number };

type AuditStatus = "unchecked" | "match" | "mismatch" | "checkError" | "unknown";

// An aggregate check overlaps every individual source. Keep it out of
// per-source counts, even if the source deltas happen to cancel out.
export function summarizeAudits(rows: EvidenceRow[], audits: ReadonlyMap<string, AuditRecord>) {
  const sources = sourceBreakdown(rows).map(item => {
    const record = audits.get(item.source);
    const result = record?.result;
    const status: AuditStatus = !item.split ? "unknown" : !result ? "unchecked" :
      result === "error" ? "checkError" : result.devices ? "match" : "mismatch";
    const retry = status === "mismatch" || status === "checkError";
    return { ...item, record, status, retry, issue: retry || !item.split || item.split.incomplete };
  });
  return {
    sources,
    matched: sources.filter(item => item.status === "match").length,
    mismatched: sources.filter(item => item.status === "mismatch").length,
    errors: sources.filter(item => item.status === "checkError").length,
    unchecked: sources.filter(item => item.status === "unchecked").length,
    unknown: sources.filter(item => item.status === "unknown").length,
    issues: sources.filter(item => item.issue),
  };
}

export function sourceBreakdown(rows: EvidenceRow[]) {
  return rows.flatMap(row => {
    if (!row.source || !row.label) return [];
    const split = splitUsage(row.combined, [row]);
    return [{ source: row.source, label: row.label, split, syncedAt: row.lastSyncAt }];
  });
}

// Reuse one device list only within a single user-initiated batch. Each
// source still checks its identity and exact time window independently.
export function deviceAuditBatch(api = { getSyncConfig, listRemoteDevices, remoteUsage }) {
  let devices: ReturnType<typeof listRemoteDevices> | undefined;
  const scoped = { ...api, listRemoteDevices: () => devices ??= api.listRemoteDevices() };
  return (query: DeviceQuery, current: () => boolean) => auditDeviceUsage(query, current, scoped);
}

// Device record_count is lifetime data. Only count contributors after their
// aggregates reproduce both numbers in the exact cloud slice being displayed.
export async function auditDeviceUsage(query: DeviceQuery, current: () => boolean,
  api = { getSyncConfig, listRemoteDevices, remoteUsage }): Promise<DeviceAudit> {
  if (!current() || !validCount(query.expected)) throw Error("Invalid usage scope");
  const config = await api.getSyncConfig();
  const identity = remoteDeviceListIdentity(config);
  if (!current() || !identity || (query.identity !== undefined && query.identity !== identity) ||
      !config.device_id?.trim() || !valid(query.from) ||
      !valid(query.to) || query.to <= query.from) throw Error("Invalid usage scope");
  const devices = await api.listRemoteDevices();
  if (!current() || identity !== remoteDeviceListIdentity(await api.getSyncConfig()) || !current()) {
    throw Error("Device list changed");
  }
  const ids = new Set<string>();
  const rows: DeviceUsage[] = [];
  const sum = zero();
  for (const device of devices) {
    const id = device.device_id;
    if (!id || id.trim() !== id || id.includes(",") || ids.has(id)) throw Error("Invalid device");
    ids.add(id);
    const usage = zero();
    for (let from = query.from; from < query.to;) {
      if (!current()) throw Error("Expired scope");
      const to = Math.min(from + 365 * 86400000, query.to);
      const part = await api.remoteUsage(from, to, "day", { source: query.source, devices: id });
      const count = { tokens: part.overall.total_tokens, requests: part.overall.requests };
      if (part.from_ms !== from || part.to_ms !== to || part.overall.incomplete || !validCount(count)) {
        throw Error("Incomplete device total");
      }
      add(usage, count);
      if (!validCount(usage)) throw Error("Invalid device total");
      from = to;
    }
    if (usage.requests || usage.tokens) {
      rows.push({ name: device.device_name, local: id === config.device_id, usage,
        lastSeen: device.last_seen_at ?? undefined });
      add(sum, usage);
    }
  }
  if (!current() || !validCount(sum) ||
      identity !== remoteDeviceListIdentity(await api.getSyncConfig()) || !current()) {
    throw Error("Device totals changed");
  }
  const delta = minus(sum, query.expected);
  return { actual: sum, delta, devices: delta.tokens || delta.requests ? null :
    rows.sort((a, b) => b.usage.tokens - a.usage.tokens) };
}

export async function checkDeviceUsage(query: DeviceQuery, current: () => boolean,
  api = { getSyncConfig, listRemoteDevices, remoteUsage }): Promise<DeviceUsage[]> {
  const result = await auditDeviceUsage(query, current, api);
  if (!result.devices) throw Error("Device totals changed");
  return result.devices;
}

export const evidenceText = {
  zh: {
    auditTitle: "跨设备用量核对报告", aggregate: "全部来源合计", unchecked: "未核对", checkError: "核对失败",
    onlyIssues: "仅看异常", showAll: "显示全部", recheck: "复核异常项", noIssues: "当前没有异常项",
    exportAudit: "导出核对报告", saving: "正在保存…", saved: "报告已保存", saveError: "保存失败，请重试",
    range: "查询区间（起点含、终点不含）", checkedAt: "核对时间", source: "来源", status: "状态",
    auditNote: "仅对比已确认的云端用量。总计与各来源独立核对，不重复相加。未核对的来源不代表一致。",
    breakdown: "按来源核对", check: "核对", match: "一致", mismatch: "存在差异", cancel: "取消核对",
    actual: "设备合计", delta: "设备合计 − 云端快照", lastSeen: "最近活动", checkSources: "逐项核对设备",
    mismatchHint: "同步进度可能已变化。请重新加载后再核对，当前统计未改动。",
    unknown: "无法拆分", synced: "本机上次同步", noSync: "暂无同步记录",
    title: "用量来源", local: "本机日志", cloud: "云端已确认", pending: "本机待上传", extra: "仅本机计入",
    syncing: "正在核对用量", ready: "已合并", partial: "部分数据未核实", selected: "指定设备", unavailable: "无法核对来源拆分",
    thisDevice: "本机", since: "云端查询起点", last: "本机上次成功同步", never: "暂无成功记录", sync: "查看同步状态", retry: "重新加载",
    pendingError: "部分待上传记录无法核实，仅计入已确认部分。", failed: "云端读取失败",
    devices: "核对设备明细", checking: "正在核对设备…", contributors: "有云端用量的设备",
    changed: "设备明细不可用或与当前快照不符，请重新加载。", unit: "次请求", cached: "上次快照",
    note: "云端已含上传过的本机记录。其他设备尚未上传的用量不可见。",
    fallback: "本机独有来源或云端查询失败时采用的本机记录。", disabled: "当前仅统计本机。",
  },
  en: {
    auditTitle: "Cross-device usage audit", aggregate: "All sources combined", unchecked: "Unchecked", checkError: "Check failed",
    onlyIssues: "Issues only", showAll: "Show all", recheck: "Recheck issues", noIssues: "No issues found",
    exportAudit: "Export audit", saving: "Saving…", saved: "Report saved", saveError: "Save failed. Try again.",
    range: "Range (start inclusive, end exclusive)", checkedAt: "Checked at", source: "Source", status: "Status",
    auditNote: "Only confirmed cloud usage is compared. Aggregate and source checks are independent. Unchecked sources are not verified.",
    breakdown: "Check by source", check: "Check", match: "Matched", mismatch: "Mismatch", cancel: "Cancel check",
    actual: "Device total", delta: "Device total − cloud snapshot", lastSeen: "Last activity", checkSources: "Check each source",
    mismatchHint: "Sync may have advanced. Reload and check again. Displayed totals are unchanged.",
    unknown: "Unavailable", synced: "Last local sync", noSync: "No sync recorded",
    title: "Usage sources", local: "Local records", cloud: "Confirmed cloud", pending: "Pending upload", extra: "Local contribution",
    syncing: "Checking usage", ready: "Merged", partial: "Partial data", selected: "Selected device", unavailable: "Breakdown unavailable",
    thisDevice: "This device", since: "Cloud history checked from", last: "Last successful sync on this device", never: "No successful sync recorded", sync: "Sync status", retry: "Reload",
    pendingError: "Some pending records could not be verified. Only confirmed amounts are included.", failed: "Cloud query failed",
    devices: "Check devices", checking: "Checking devices…", contributors: "Devices with cloud usage",
    changed: "Device totals are unavailable or differ from this snapshot. Reload to check again.", unit: "requests", cached: "Previous snapshot",
    note: "Cloud totals include uploads from this device. Other devices’ pending usage is unavailable.",
    fallback: "Local-only sources or local records used after a cloud query failed.", disabled: "Only local records are included.",
  },
};

export function evidenceCount(count: UsageCount, locale: "zh" | "en") {
  return count.tokens.toLocaleString(locale) + " Token · " +
    count.requests.toLocaleString(locale) + " " + evidenceText[locale].unit;
}

export function evidenceDelta(count: UsageCount, locale: "zh" | "en") {
  const signed = (n: number) => n.toLocaleString(locale, { signDisplay: "exceptZero" });
  return signed(count.tokens) + " Token · " + signed(count.requests) + " " + evidenceText[locale].unit;
}

type AuditSummary = ReturnType<typeof summarizeAudits>;
export function auditSummaryText(summary: AuditSummary, locale: "zh" | "en") {
  const t = evidenceText[locale];
  return [t.match + " " + summary.matched, t.mismatch + " " + summary.mismatched,
    t.checkError + " " + summary.errors, t.unchecked + " " + summary.unchecked,
    ...(summary.unknown ? [t.unknown + " " + summary.unknown] : [])].join(" · ");
}

// Export only counts, dates and registry labels. Device names, IDs, sync
// configuration and raw errors must never enter the diagnostic document.
export function auditMarkdown(locale: "zh" | "en", from: number, to: number,
  summary: AuditSummary, failed: string[], aggregate?: AuditRecord, expected?: UsageCount) {
  const t = evidenceText[locale];
  const date = (ms: number) => new Date(ms).toISOString();
  const cell = (s: string) => s.replace(/[\r\n|]/g, " ");
  const lines = ["# " + t.auditTitle, "", t.range + " · " + date(from) + " — " + date(to), "",
    auditSummaryText(summary, locale), "", t.auditNote, ""];
  if (failed.length) lines.push(t.failed + " · " + failed.map(cell).join(", "), "");
  const table = (values: string[]) => lines.push("| " + values.map(cell).join(" | ") + " |");
  table([t.source, t.status, t.cloud, t.actual, t.delta, t.pending, t.checkedAt]);
  table(Array(7).fill("---"));
  const addRow = (name: string, status: string, record?: AuditRecord, cloud?: UsageCount, pending?: UsageCount) => {
    const result = record?.result === "error" ? undefined : record?.result;
    table([name, status, cloud ? evidenceCount(cloud, locale) : "—",
      result ? evidenceCount(result.actual, locale) : "—", result ? evidenceDelta(result.delta, locale) : "—",
      pending ? evidenceCount(pending, locale) : "—", record ? date(record.checkedAt) : "—"]);
  };
  if (aggregate) addRow(t.aggregate, aggregate.result === "error" ? t.checkError :
    aggregate.result.devices ? t.match : t.mismatch, aggregate, expected);
  for (const item of summary.sources) {
    addRow(item.label, t[item.status] + (item.split?.incomplete ? " · " + t.pendingError : ""),
      item.record, item.split?.cloud, item.split?.pending);
  }
  return lines.join("\n") + "\n";
}
