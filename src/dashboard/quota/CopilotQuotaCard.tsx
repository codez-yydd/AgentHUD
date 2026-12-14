import { CopilotUsageLink } from "../../CopilotUsageLink";
import { copilotQuotaNote, copilotQuotaRows, useCopilotQuota } from "../../copilotQuota";
import { quotaPercentText } from "../../format";
import { useI18n } from "../../i18n";
import type { CopilotQuota } from "../../types";
import { Card } from "../primitives";
import { formatDateTime } from "./format";
import { quotaTone } from "./tone";

export function CopilotQuotaMeters({ snapshot }: { snapshot: CopilotQuota }) {
  const { t } = useI18n();
  return (
    <>
      <div className="db-copilot-meters">
        {copilotQuotaRows(snapshot, t).map(({ key, label, remaining, resetAt, below }) => (
          <div key={key} className="db-copilot-meter">
            <div className="db-copilot-meter__label">
              <strong>{label}</strong>
              {remaining != null && (
                <strong className="num" style={{ color: quotaTone(remaining) }}>
                  {t("stats.copilotQuota.left", { pct: quotaPercentText(remaining) })}
                </strong>
              )}
            </div>
            {remaining != null && (
              <div className="db-copilot-meter__track" aria-hidden>
                <div style={{ width: `${remaining}%`, background: quotaTone(remaining) }} />
              </div>
            )}
            {below && <div>{below}</div>}
            {remaining != null && resetAt != null && (
              <div>{t("stats.copilotQuota.reset", { time: formatDateTime(resetAt) })}</div>
            )}
          </div>
        ))}
      </div>
      <p>{copilotQuotaNote(snapshot, t)} <CopilotUsageLink className="db-linkbtn" /></p>
    </>
  );
}

export function CopilotQuotaCard() {
  const { t } = useI18n();
  const { snapshot, loading, check, button, message } = useCopilotQuota();
  const details = [
    t("stats.copilotQuota.account"),
    snapshot?.plan && t(`stats.copilotQuota.${snapshot.plan}`),
    snapshot && t("stats.copilotQuota.sample", { time: formatDateTime(snapshot.sampledAt) }),
  ].filter(Boolean);
  return (
    <Card
      className="db-copilot-quota"
      title={t("stats.copilotQuota.title")}
      sub={details.join(" · ")}
      hint={t("stats.copilotQuota.scope")}
      action={<button type="button" className="db-btn" disabled={loading} onClick={check}>{button}</button>}
    >
      <div role="status" aria-busy={loading}>
        {snapshot ? <CopilotQuotaMeters snapshot={snapshot} /> : (
          <>{message} {!loading && <CopilotUsageLink className="db-linkbtn" />}</>
        )}
      </div>
    </Card>
  );
}
