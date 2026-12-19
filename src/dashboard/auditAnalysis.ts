import { COMPARE_AGENTS, agentLabelOf, remoteSourceOf } from "./compare/model";
import { evidenceCount, evidenceDelta, evidenceText } from "../usageEvidence";
import { analyzeAudits, auditStats, type AuditEntry } from "./auditHistory";

export const analysisText = {
  zh: {
    title: "核对历史分析", export: "导出筛选记录", issues: "异常率", ranking: "来源排行（按异常次数）",
    note: "异常包括差异和核对失败。来源统计不含合计核对。", counts: "异常次数 / 核对次数",
    trend: "绝对差额趋势", request: "请求数", chart: "从左到右为早到晚，× 表示核对失败。",
    needMore: "同一来源、同一区间核对两次后显示趋势。", recovered: "已恢复", unknown: "未知来源",
    allChecks: "核对次数", scope: "统计来源", saving: "正在导出…",
  },
  en: {
    title: "Audit history analysis", export: "Export filtered history", issues: "Issue rate",
    ranking: "Sources by issue count", counts: "Issues / checks",
    note: "Issues include mismatches and failed checks. Source statistics exclude aggregate checks.",
    trend: "Absolute gap trend", request: "Requests", chart: "Oldest to newest. × marks a failed check.",
    needMore: "Check the same source and range twice to see a trend.", recovered: "Recovered", unknown: "Unknown source",
    allChecks: "Checks", scope: "Source coverage", saving: "Exporting…",
  },
};

type Locale = keyof typeof analysisText;

// Resolve only known registry labels. Never interpolate raw session storage into Markdown.
export function auditSourceLabel(id: string, locale: Locale) {
  if (!id) return evidenceText[locale].aggregate;
  const agent = COMPARE_AGENTS.find(item => remoteSourceOf(item) === id);
  return agent ? agentLabelOf(agent) : analysisText[locale].unknown;
}

export function historyMarkdown(entries: AuditEntry[], locale: Locale) {
  const a = analysisText[locale], t = evidenceText[locale];
  const name = (id: string) => auditSourceLabel(id, locale);
  const lines = ["# " + a.title, "", a.note, ""];
  const table = (cells: string[]) => lines.push("| " + cells.join(" | ") + " |");
  const { ranking } = analyzeAudits(entries);
  const sources = entries.filter(e => e.row.source);
  const aggregate = entries.filter(e => !e.row.source);
  table([t.source, a.allChecks, t.mismatch, t.checkError, a.issues, a.recovered]);
  table(Array(6).fill("---"));
  const statsRow = (label: string, s: ReturnType<typeof auditStats>) =>
    table([label, String(s.total), String(s.mismatches), String(s.errors), s.rate + "%", String(s.recovered)]);
  if (sources.length) statsRow(a.scope, auditStats(sources));
  for (const item of ranking) statsRow(name(item.source), item);
  if (aggregate.length) statsRow(t.aggregate, auditStats(aggregate));
  lines.push("");
  table([t.checkedAt, t.source, t.range, t.status, t.cloud, t.actual, t.delta]);
  table(Array(7).fill("---"));
  const date = (ms: number) => new Date(ms).toISOString();
  for (const { row, matched, recovered, after } of entries) {
    table([date(row.at), name(row.source), date(row.from) + " — " + date(row.to),
      recovered ? a.recovered : !after ? t.checkError : matched ? t.match : t.mismatch,
      evidenceCount(row.expected, locale), row.actual ? evidenceCount(row.actual, locale) : "—",
      after ? evidenceDelta(after, locale) : "—"]);
  }
  return lines.join("\n") + "\n";
}
