import { CopilotUsageLink } from "./CopilotUsageLink";
import { AGENT_COLOR } from "./agentVisibility";
import { copilotQuotaNote, copilotQuotaRows, useCopilotQuota } from "./copilotQuota";
import { formatResetStamp } from "./format";
import { useI18n } from "./i18n";
import { PageHead, QuotaCard } from "./panelCards";
import type { CopilotQuota } from "./types";

export function CopilotQuotaReading({ snapshot }: { snapshot: CopilotQuota }) {
  const { t } = useI18n();
  return (
    <QuotaCard
      compact
      title={t("stats.copilotQuota.account")}
      dot={AGENT_COLOR.copilot}
      meta={t("stats.copilotQuota.sample", { time: formatResetStamp(snapshot.sampledAt) })}
      tag={snapshot.plan && t(`stats.copilotQuota.${snapshot.plan}`)}
      rows={copilotQuotaRows(snapshot, t)}
      foot={<>{copilotQuotaNote(snapshot, t)} <CopilotUsageLink className="p-link" /></>}
    />
  );
}

// Keep readings scoped to this tab. Neither opening it nor changing the date range runs the CLI.
export function CopilotQuotaSection() {
  const { t } = useI18n();
  const { snapshot, loading, check, button, message } = useCopilotQuota();
  return (
    <>
      <PageHead
        title={t("stats.copilotQuota.title")}
        tile={{ brand: "copilot", color: AGENT_COLOR.copilot }}
        end={
          <button type="button" className="p-mini-btn" disabled={loading} onClick={check}>
            {button}
          </button>
        }
      />
      {snapshot ? (
        <CopilotQuotaReading snapshot={snapshot} />
      ) : (
        <div className="p-card--frame p-crednote" role="status">
          <p>{message}</p>
          {!loading && <CopilotUsageLink className="p-link" />}
        </div>
      )}
    </>
  );
}
