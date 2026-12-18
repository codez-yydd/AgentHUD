import type { Currency, LiveSession, SessionFeed } from "../../types";
import type { TFn } from "../../i18n";
import { SOURCE_AGENT, sourceLabel } from "../logs/model";
import { formatTaskCost, groupTasks } from "./taskTimeline";

const pad = (n: number) => String(n).padStart(2, "0");
export function dailyDate(ms: number) {
  const d = new Date(ms);
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join("-");
}
export function dailyTime(ms: number) {
  const d = new Date(ms);
  return [pad(d.getHours()), pad(d.getMinutes()), pad(d.getSeconds())].join(":");
}

function totals() {
  return { requests: 0, tokens: 0, usd: 0, cny: 0, missing: 0 };
}
type Totals = ReturnType<typeof totals>;

function add(to: Totals, s: LiveSession) {
  to.requests += s.requests;
  to.tokens += s.total_tokens;
  to.usd += s.cost_usd;
  to.cny += s.cost_cny;
  to.missing += s.unpriced_requests ?? 0;
}

export function dailyCost(row: Totals, currency: Currency) {
  if (row.missing && row.missing === row.requests) return "—";
  return formatTaskCost(currency === "usd" ? row.usd : row.cny, currency) + (row.missing ? "*" : "");
}

// Only canonical source labels may appear in the portable report.
export function dailyAgent(source: string) {
  return Object.prototype.hasOwnProperty.call(SOURCE_AGENT, source) ? sourceLabel(source) : "—";
}

export function dailySummary(feed: SessionFeed) {
  const total = totals();
  const agents = new Map<string, Totals>();
  const projects = new Map<string, Totals>();
  const sessions = feed.sessions.filter(s => s.requests > 0);
  for (const s of sessions) {
    add(total, s);
    const agent = agents.get(s.source) ?? totals();
    add(agent, s);
    agents.set(s.source, agent);
    const key = s.project?.trim() ?? "";
    const project = projects.get(key) ?? totals();
    add(project, s);
    projects.set(key, project);
  }
  const rankedProjects = [...projects].sort((a, b) =>
    Number(!a[0]) - Number(!b[0]) || b[1].tokens - a[1].tokens)
    .map(([path, usage], i) => ({ path, usage, index: i + 1 }));
  const byPath = new Map(rankedProjects.map(p => [p.path, p]));
  // Task metrics cover only sessions whose source and ID support the timeline.
  const tasks = groupTasks(sessions).map((group, i) => {
    let retries = 0, cacheDrop = false;
    const failed = totals();
    const usage = totals();
    const paths = new Set<string>();
    for (const { session } of group.members) {
      add(usage, session);
      paths.add(session.project?.trim() ?? "");
      const stats = session.insights;
      if (stats) {
        failed.requests += stats.failures;
        failed.usd += stats.failed_usd;
        failed.cny += stats.failed_cny;
        failed.missing += stats.unpriced_failures;
        const before = stats.phases?.[0].cache_ratio;
        const after = stats.phases?.[1].cache_ratio;
        if (before != null && after != null && before - after >= 0.1 - 1e-10) cacheDrop = true;
      }
      retries += session.retry_stats?.requests ?? 0;
    }
    return { group, index: i + 1, usage, failures: failed.requests, failed, retries, cacheDrop,
      projects: [...paths].map(path => byPath.get(path)!) };
  });
  const expensive = tasks.reduce<typeof tasks[number] | undefined>((best, row) =>
    row.usage.usd > (best?.usage.usd ?? 0) ? row : best, undefined);
  const share = !feed.failed_sources.length && !total.missing && total.usd > 0 && expensive
    ? { index: expensive.index, pct: (100 * expensive.usage.usd / total.usd).toFixed(1) } : null;
  const failed = totals();
  for (const task of tasks) {
    failed.requests += task.failed.requests;
    failed.usd += task.failed.usd;
    failed.cny += task.failed.cny;
    failed.missing += task.failed.missing;
  }
  return {
    date: dailyDate(feed.generated_at), time: dailyTime(feed.generated_at),
    partial: feed.failed_sources.length > 0, total, share, failed,
    retries: tasks.reduce((n, task) => n + task.retries, 0),
    drops: tasks.filter(task => task.cacheDrop).length,
    projectCount: projects.size - Number(projects.has("")),
    projects: rankedProjects, tasks,
    agents: [...agents].sort((a, b) => b[1].tokens - a[1].tokens),
  };
}

export type DailySummary = ReturnType<typeof dailySummary>;
export function dailyNotes(d: DailySummary, currency: Currency, t: TFn) {
  return [
    d.partial && t("dashboard.daily.partial"),
    d.total.missing > 0 && t("dashboard.daily.missing", { n: d.total.missing }),
    d.share && t("dashboard.daily.high", { n: d.share.index, pct: d.share.pct }),
    d.failed.requests > 0 && t("dashboard.daily.failed", {
      n: d.failed.requests, amount: dailyCost(d.failed, currency), missing: d.failed.missing,
    }),
    d.retries > 0 && t("dashboard.daily.retried", { n: d.retries }),
    d.drops > 0 && t("dashboard.daily.drops", { n: d.drops }),
  ].filter((v): v is string => typeof v === "string");
}

// Build from a whitelist. No model IDs, session IDs, paths, titles or raw errors.
export function dailyMarkdown(d: DailySummary, currency: Currency, t: TFn) {
  const usage = (u: Totals) => t("dashboard.daily.usage", {
    requests: u.requests, tokens: u.tokens, cost: dailyCost(u, currency),
  });
  const project = (p: DailySummary["projects"][number]) => p.path
    ? t("dashboard.daily.project", { n: p.index }) : t("dashboard.daily.unknown");
  const lines = [
    "# " + t("dashboard.daily.title") + " · " + d.date + " " + d.time,
    "", t("dashboard.daily.scope"), "",
    t("dashboard.daily.counts", { tasks: d.tasks.length, projects: d.projectCount, agents: d.agents.length }),
    "", usage(d.total), "",
    "## " + t("dashboard.daily.agents"), "",
    ...d.agents.map(([id, value]) => "- " + dailyAgent(id) + " · " + usage(value)),
    "", "## " + t("dashboard.daily.projects"), "",
    ...d.projects.map(p => "- " + project(p) + " · " + usage(p.usage)),
  ];
  if (d.tasks.length) {
    lines.push("", "## " + t("dashboard.daily.tasks"), "", t("dashboard.daily.taskScope"), "");
    for (const row of d.tasks) {
      lines.push("- " + [
        t("dashboard.daily.task", { n: row.index }), dailyAgent(row.group.root.source),
        row.projects.map(project).join(" / "), dailyTime(row.group.start) + "–" + dailyTime(row.group.end),
        usage(row.usage), row.failures && t("dashboard.daily.errors", { n: row.failures }),
        row.retries && t("dashboard.daily.retry", { n: row.retries }),
        row.cacheDrop && t("dashboard.daily.drop"),
      ].filter(Boolean).join(" · "));
    }
  }
  const notes = dailyNotes(d, currency, t);
  if (notes.length) lines.push("", "## " + t("dashboard.daily.notes"), "", ...notes.map(n => "- " + n));
  return lines.join("\n") + "\n";
}
