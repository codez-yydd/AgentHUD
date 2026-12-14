import { useState } from "react";
import { AGENT_COLOR } from "./agentVisibility";
import { fetchCopilotQuota } from "./api";
import { formatResetStamp } from "./format";
import { useI18n } from "./i18n";
import { PageHead, QuotaCard } from "./panelCards";
import type { CopilotQuota } from "./types";

const errors = [
  "notInstalled", "startFailed", "signIn", "unsupported", "changed", "timeout", "busy", "unavailable",
] as const;

export function copilotErrorCode(error: unknown) {
  return errors.find((code) => error === code) ?? "unavailable";
}

export function CopilotQuotaReading({ snapshot }: { snapshot: CopilotQuota }) {
  const { t } = useI18n();
  const rows = snapshot.meters.map((meter) => {
    const remaining = meter.unlimited ? null : meter.remainingPct;
    const details = [];
    if (meter.unlimited) details.push(t("stats.copilotQuota.unlimited"));
    if (meter.used != null) {
      const n = meter.total == null ? String(meter.used) : `${meter.used} / ${meter.total}`;
      details.push(t("stats.copilotQuota.used", { n }));
    }
    if (meter.overage != null) details.push(t("stats.copilotQuota.overage", { n: meter.overage }));
    if (remaining === 0) {
      if (meter.usageAfterLimit != null) {
        details.push(t(meter.usageAfterLimit ? "stats.copilotQuota.canContinue" : "stats.copilotQuota.paused"));
      }
      if (meter.overageAllowed != null) {
        details.push(t(meter.overageAllowed ? "stats.copilotQuota.overageOn" : "stats.copilotQuota.overageOff"));
      }
    }
    if (meter.resetDate) {
      details.push(t("stats.copilotQuota.reset", { time: meter.resetDate }));
    } else if (remaining == null && meter.resetsAt != null) {
      details.push(t("stats.copilotQuota.reset", { time: formatResetStamp(meter.resetsAt) }));
    }
    return {
      key: meter.key,
      label: t(`stats.copilotQuota.${meter.key}`),
      remaining,
      resetAt: meter.resetsAt,
      below: details.join(" · "),
    };
  });
  return (
    <QuotaCard
      compact
      title={t("stats.copilotQuota.account")}
      dot={AGENT_COLOR.copilot}
      meta={t("stats.copilotQuota.sample", { time: formatResetStamp(snapshot.sampledAt) })}
      rows={rows}
      foot={t("stats.copilotQuota.note")}
    />
  );
}

// Keep readings scoped to this tab. Neither opening it nor changing the date range runs the CLI.
export function CopilotQuotaSection() {
  const { t } = useI18n();
  const [state, setState] = useState<CopilotQuota | "intro" | "loading" | typeof errors[number]>("intro");
  const loading = state === "loading";
  const check = async () => {
    setState("loading");
    try {
      setState(await fetchCopilotQuota());
    } catch (error) {
      setState(copilotErrorCode(error));
    }
  };
  return (
    <>
      <PageHead
        title={t("stats.copilotQuota.title")}
        tile={{ brand: "copilot", color: AGENT_COLOR.copilot }}
        end={
          <button type="button" className="p-mini-btn" disabled={loading} onClick={check}>
            {loading ? t("stats.copilotQuota.loading") : typeof state === "object"
              ? t("stats.copilotQuota.refresh") : t("stats.copilotQuota.query")}
          </button>
        }
      />
      {typeof state === "object" ? (
        <CopilotQuotaReading snapshot={state} />
      ) : (
        <div className="p-card--frame p-crednote" role="status">
          <p>{t(`stats.copilotQuota.${state}`)}</p>
        </div>
      )}
    </>
  );
}
