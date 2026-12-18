import { useMemo, useRef, useState, type ReactNode } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { saveReport } from "../../api";
import { formatTokensLocale } from "../../format";
import { useI18n } from "../../i18n";
import type { Currency, LiveSession, SessionFeed } from "../../types";
import { Card } from "../primitives";
import { TaskTimeline } from "./TaskTimelinePanel";
import { dailyAgent, dailyCost, dailyDate, dailyMarkdown, dailyNotes, dailySummary, dailyTime } from "./dailySummary";
import "./daily.css";

const PAGE_SIZE = 50;

export function DailyReport({ feed, currency, stale, renderContext }: {
  feed: SessionFeed;
  currency: Currency;
  stale: boolean;
  renderContext: (members: LiveSession[], focus: LiveSession, pick: (s: LiveSession) => void) => ReactNode;
}) {
  const { t, locale } = useI18n();
  const d = useMemo(() => dailySummary(feed), [feed]);
  const [selected, select] = useState<number>();
  const [context, setContext] = useState<LiveSession>();
  const [preview, setPreview] = useState(false);
  const [projectLimit, setProjectLimit] = useState(PAGE_SIZE);
  const [taskLimit, setTaskLimit] = useState(PAGE_SIZE);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ content: string; text: string }>();
  const detail = useRef<HTMLDivElement>(null);
  const markdown = useMemo(() => preview ? dailyMarkdown(d, currency, t) : "", [preview, d, currency, t]);
  const notes = dailyNotes(d, currency, t);
  const current = selected == null ? undefined : d.tasks[selected - 1];
  const members = current?.group.members.map(m => m.session) ?? [];
  const tokens = (n: number) => formatTokensLocale(n, locale);
  const money = (u: typeof d.total) => dailyCost(u, currency);
  const open = (index: number) => {
    setContext(undefined);
    select(index);
    requestAnimationFrame(() => {
      detail.current?.focus({ preventScroll: true });
      detail.current?.scrollIntoView({ block: "start" });
    });
  };
  const exportReport = async (copy: boolean) => {
    if (!markdown || busy || stale || !d.total.requests || d.date !== dailyDate(Date.now())) return;
    setStatus(undefined);
    setBusy(true);
    try {
      if (copy) await writeText(markdown);
      else await saveReport(markdown, "AgentHUD-" + d.date + "-" + Date.now() + ".md");
      setStatus({ content: markdown, text: t(copy ? "dashboard.daily.copied" : "dashboard.daily.saved") });
    } catch {
      setStatus({ content: markdown, text: t(copy ? "report.weekly.copyError" : "report.weekly.saveError") });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="db-daily">
      <Card title={d.date + " · " + d.time}
        action={!!d.total.requests && <button type="button" className="db-btn db-btn--primary"
          aria-expanded={preview} onClick={() => setPreview(!preview)}>
          {t(preview ? "dashboard.daily.close" : "dashboard.daily.preview")}
        </button>}>
        <p className="db-daily__hint">{t("dashboard.daily.scope")}</p>
        <div className="db-daily__metrics num">
          {[
            [t("dashboard.daily.tasks"), d.tasks.length],
            [t("dashboard.daily.projects"), d.projectCount],
            [t("dashboard.daily.agents"), d.agents.length],
            [t("dashboard.sessions.metricRequests"), d.total.requests.toLocaleString(locale)],
            ["Tokens", tokens(d.total.tokens)],
            [t("dashboard.sessions.metricCost"), money(d.total)],
          ].map(([label, value]) => <div key={label}>
            <span>{label}</span><strong title={label === "Tokens" ? String(d.total.tokens) : undefined}>{value}</strong>
          </div>)}
        </div>
        {!d.total.requests && <p role="status">{t(d.partial ? "dashboard.daily.partial" : "dashboard.daily.empty")}</p>}
        {preview && <section className="db-daily__preview">
          <p>{t("dashboard.daily.private")}</p>
          <pre tabIndex={0}>{markdown}</pre>
          <div className="db-page__actions">
            <span role="status">{status?.content === markdown && status.text}</span>
            <button className="db-btn" disabled={busy || stale} onClick={() => exportReport(true)}>{t("report.weekly.copy")}</button>
            <button className="db-btn db-btn--primary" disabled={busy || stale} onClick={() => exportReport(false)}>{t("report.weekly.save")}</button>
          </div>
        </section>}
      </Card>
      {!!d.total.requests && <>
        <div className="db-daily__columns">
          <Card title={t("dashboard.daily.agents")} sub={t("dashboard.daily.byToken")}>
            {d.agents.map(([source, u]) => <div className="db-daily__source num" key={source}
              title={t("dashboard.daily.usage", { requests: u.requests, tokens: u.tokens, cost: money(u) })}>
              <span>{dailyAgent(source)}</span>
              <span className="db-daily__bar" aria-hidden="true"><i style={{ width: (d.total.tokens ? 100 * u.tokens / d.total.tokens : 0) + "%" }} /></span>
              <span title={String(u.tokens)}>{tokens(u.tokens)}</span><span>{money(u)}</span>
            </div>)}
          </Card>
          <Card title={t("dashboard.daily.notes")}>
            <ul>{notes.map(note => <li key={note}>{note}</li>)}</ul>
            <p className="db-daily__hint">{t("dashboard.daily.taskScope")}</p>
          </Card>
        </div>
        <Card title={t("dashboard.daily.projects")} sub={t("dashboard.daily.projectHint")}>
          <div className="db-daily__list">
            {d.projects.slice(0, projectLimit).map(p => <div className="db-daily__row" key={p.index}>
              <span title={p.path}>{p.path ? t("dashboard.daily.project", { n: p.index }) + " · " +
                (p.path.split(/[\\/]/).filter(Boolean).pop() || p.path) : t("dashboard.daily.unknown")}</span>
              <span className="num">{t("dashboard.daily.usage", { requests: p.usage.requests, tokens: tokens(p.usage.tokens), cost: money(p.usage) })}</span>
            </div>)}
          </div>
          {projectLimit < d.projects.length && <button type="button" className="db-btn"
            onClick={() => setProjectLimit(limit => limit + PAGE_SIZE)}>
            {t("projects.loadMore", { loaded: projectLimit, total: d.projects.length })}
          </button>}
        </Card>
        {!!d.tasks.length && <Card title={t("dashboard.daily.tasks")} sub={t("dashboard.daily.inspect")}>
          <div className="db-daily__list">
            {d.tasks.slice(0, taskLimit).map(({ group, index, usage, failures, retries, cacheDrop, projects }) => (
              <button type="button" className="db-daily__row" aria-pressed={index === selected}
                key={group.key} onClick={() => open(index)}>
                <span>
                  <b>{t("dashboard.daily.task", { n: index })} · {group.root.title || dailyAgent(group.root.source)}</b>
                  <small>{[dailyAgent(group.root.source), dailyTime(group.start) + "–" + dailyTime(group.end),
                    ...projects.map(p => p.path ? t("dashboard.daily.project", { n: p.index }) : t("dashboard.daily.unknown")),
                    group.missing && t("dashboard.sessions.tasks.missing"),
                    failures && t("dashboard.daily.errors", { n: failures }),
                    retries && t("dashboard.daily.retry", { n: retries }),
                    cacheDrop && t("dashboard.daily.drop"),
                  ].filter(Boolean).join(" · ")}</small>
                </span>
                <span className="num">{tokens(usage.tokens)} tokens · {money(usage)} →</span>
              </button>
            ))}
          </div>
          {taskLimit < d.tasks.length && <button type="button" className="db-btn"
            onClick={() => setTaskLimit(limit => limit + PAGE_SIZE)}>
            {t("projects.loadMore", { loaded: taskLimit, total: d.tasks.length })}
          </button>}
        </Card>}
        {current && <div className="db-daily__detail" tabIndex={-1} ref={detail}>
          <Card title={t("dashboard.daily.task", { n: current.index })}
            action={context && <button className="db-btn" onClick={() => setContext(undefined)}>{t("dashboard.sessions.tabTasks")}</button>}>
            {context ? renderContext(members, context, setContext) :
              <TaskTimeline key={current.group.key} sessions={members} today generatedAt={feed.generated_at}
                windowHours={feed.window_hours} currency={currency} onDismiss={() => {}} onOpen={setContext} />}
          </Card>
        </div>}
      </>}
    </div>
  );
}
