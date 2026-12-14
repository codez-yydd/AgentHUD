import { useEffect, useState } from "react";
import { fetchCopilotQuota, getCopilotQuotaPeriod } from "./api";
import { formatResetStamp } from "./format";
import { useI18n, type TFn } from "./i18n";
import type { CopilotQuota } from "./types";

const errors = [
  "notInstalled", "startFailed", "signIn", "unsupported", "changed", "timeout", "busy", "unavailable",
] as const;

export function copilotErrorCode(error: unknown) {
  return errors.find((code) => error === code) ?? "unavailable";
}

export function copilotQuotaRows(snapshot: CopilotQuota, t: TFn) {
  const rows = snapshot.meters.map((meter) => {
    const remaining = meter.unlimited ? null : meter.remainingPct;
    const details = [];
    if (meter.unlimited) {
      details.push(t(meter.key === "premium_interactions" && snapshot.usageBased
        ? "stats.copilotQuota.noRequestCap" : "stats.copilotQuota.unlimited"));
    }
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
  if (snapshot.creditsUsed == null) return rows;
  return [{
    key: "credits",
    label: t("stats.copilotQuota.credits"),
    remaining: null,
    resetAt: null,
    below: t("stats.copilotQuota.used", { n: String(snapshot.creditsUsed) }),
  }, ...rows];
}

export function copilotQuotaNote(snapshot: CopilotQuota, t: TFn) {
  const messages = [];
  if (snapshot.creditsUsed != null) messages.push(t("stats.copilotQuota.creditSource"));
  else if (snapshot.usageBased) messages.push(t("stats.copilotQuota.usageBased"));
  if (snapshot.plan === "business" || snapshot.plan === "enterprise") {
    messages.push(t("stats.copilotQuota.seat"));
  }
  messages.push(t("stats.copilotQuota.note"));
  return messages.join(" ");
}

// Each mounted view owns its reading. There is no persistent or shared account cache.
export function useCopilotQuota() {
  const { t } = useI18n();
  const [state, setState] = useState<CopilotQuota | "intro" | "loading" | "recheck" | typeof errors[number]>("intro");
  const reading = typeof state === "object" ? state : null;
  const [verifying, setVerifying] = useState(false);

  useEffect(() => {
    if (!reading) return;
    let generation = 0;
    const verify = async () => {
      const request = ++generation;
      setVerifying(true);
      if (document.hidden) return;
      const period = reading.loginPeriod
        ? await getCopilotQuotaPeriod().catch(() => null)
        : null;
      if (request !== generation) return;
      if (!period || period !== reading.loginPeriod) {
        setState(current => current === reading ? "recheck" : current);
      }
      setVerifying(false);
    };
    window.addEventListener("focus", verify);
    document.addEventListener("visibilitychange", verify);
    if (document.hidden) void verify();
    return () => {
      generation++;
      window.removeEventListener("focus", verify);
      document.removeEventListener("visibilitychange", verify);
    };
  }, [reading]);

  const loading = state === "loading";
  const check = async () => {
    setVerifying(false);
    setState("loading");
    try {
      setState(await fetchCopilotQuota());
    } catch (error) {
      setState(copilotErrorCode(error));
    }
  };
  const snapshot = verifying ? null : reading;
  const button = loading ? t("stats.copilotQuota.loading") : snapshot
    ? t("stats.copilotQuota.refresh") : t("stats.copilotQuota.query");
  const message = verifying ? t("stats.copilotQuota.verifying")
    : typeof state === "object" ? null : t(`stats.copilotQuota.${state}`);
  return { snapshot, loading, check, button, message };
}
