import { useState } from "react";
import { DropdownMenu } from "../../DropdownMenu";
import { useI18n } from "../../i18n";
import type { CodexQuotaAnalysis, CodexQuotaScenario } from "../../types";
import { Card } from "../primitives";
import { formatDateTime } from "./format";

const FRESH_FOR_MS = 15 * 60_000;

type ModelWindow = CodexQuotaAnalysis["models"][number]["windows"][number];

function Backtest({ prediction }: { prediction: ModelWindow }) {
  const { t, locale } = useI18n();
  const points = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const modes = ["standard", "fast"] as const;
  if (!modes.some(mode => prediction[mode].backtest || prediction[mode].estimate)) return null;
  return (
    <details className="db-codex-quota__basis db-codex-quota__backtest">
      <summary>
        {t("dashboard.backtest.title")}
        {modes.map(mode => {
          const report = prediction[mode].backtest;
          return report && <span key={mode}> · {t("dashboard.backtest.count", {
            mode: t(`dashboard.logs.tier.${mode}`), count: report.count,
          })}</span>;
        })}
      </summary>
      {modes.map(mode => {
        const report = prediction[mode].backtest;
        const name = t(`dashboard.logs.tier.${mode}`);
        if (!report) return <div key={mode}>{t("dashboard.backtest.empty", { mode: name })}</div>;
        const latest = report.latest;
        return (
          <div key={mode} className="db-codex-quota__trial num">
            <strong>{name} · {report.mean_absolute_error == null
              ? t("dashboard.backtest.small")
              : t("dashboard.backtest.error", { value: points.format(report.mean_absolute_error) })}</strong>
            <span>{t("dashboard.backtest.latest", {
              tokens: latest.tokens.toLocaleString(locale),
              predicted: points.format(latest.predicted), observed: points.format(latest.observed),
            })}</span>
            <span>{t("dashboard.backtest.interval", {
              start: formatDateTime(latest.start),
              end: new Date(latest.start).toDateString() === new Date(latest.end).toDateString()
                ? formatDateTime(latest.end).slice(-5) : formatDateTime(latest.end),
              count: latest.training_samples,
            })}</span>
          </div>
        );
      })}
      <div>{t("dashboard.backtest.method")}</div>
      <div>{t("dashboard.backtest.limits")}</div>
    </details>
  );
}

function Scenario({
  mode,
  scenario,
  fresh,
  usedChanged,
}: {
  mode: "standard" | "fast";
  scenario?: CodexQuotaScenario;
  fresh: boolean;
  usedChanged: boolean;
}) {
  const { t, locale } = useI18n();
  const estimate = fresh ? scenario?.estimate : null;
  const tokens = new Intl.NumberFormat(locale, { notation: "compact", maximumSignificantDigits: 2 });
  const confidence = estimate && (scenario?.samples ?? 0) >= 6 &&
    estimate.low > 0 && estimate.high <= 2 * estimate.low
    ? "dashboard.codexQuota.moderate"
    : "dashboard.codexQuota.limited";
  return (
    <div className="db-codex-quota__scenario">
      <span>{t(`dashboard.logs.tier.${mode}`)}</span>
      <strong className="num">
        {estimate ? t("dashboard.codexQuota.remainingTokens", { value: tokens.format(estimate.center) })
          : t(!fresh ? "dashboard.codexQuota.stale"
          : usedChanged ? "dashboard.codexQuota.insufficient" : "dashboard.codexQuota.awaitingChange")}
      </strong>
      {estimate ? (
        <>
          <span>{t(estimate.rollout_samples ? "dashboard.codexQuota.rolloutEstimate"
            : estimate.official_reference ? "dashboard.codexQuota.referenceEstimate" : confidence)}</span>
          <details className="db-codex-quota__basis">
            <summary>{t("dashboard.codexQuota.showBasis")}</summary>
            <div className="num">
              {t("dashboard.codexQuota.rangeLow", { value: tokens.format(estimate.low) })}
            </div>
            <div className="num">
              {t("dashboard.codexQuota.rangeHigh", { value: tokens.format(estimate.high) })}
            </div>
            <div>{t("dashboard.codexQuota.rangeHint")}</div>
            <div>{estimate.rollout_samples
              ? t("dashboard.codexQuota.rolloutSamples", { count: estimate.rollout_samples })
              : t("dashboard.codexQuota.samples", { count: scenario?.samples ?? 0 })}</div>
          </details>
        </>
      ) : <span>{t("dashboard.codexQuota.samples", { count: scenario?.samples ?? 0 })}</span>}
    </div>
  );
}

export function CodexQuotaCard({
  analysis,
  status,
  now,
}: {
  analysis: CodexQuotaAnalysis | null;
  status: "loading" | "loaded" | "error";
  now: number;
}) {
  const { t, locale } = useI18n();
  const [selected, setSelected] = useState("");
  const model = analysis?.models.find((entry) => entry.model === selected) ?? analysis?.models[0];
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const multiplier = new Intl.NumberFormat(locale, { maximumSignificantDigits: 3 });
  const emptyHint = status === "loading" ? "dashboard.codexQuota.loading"
    : status === "error" ? "dashboard.codexQuota.error"
      : analysis == null ? "dashboard.codexQuota.signIn"
        : analysis.windows.length === 0 ? (analysis.changes?.some(change => change.minutes === 43200)
          ? "dashboard.codexChanges.noForecast" : "dashboard.codexQuota.noObservation")
          : null;

  return (
    <Card className="db-codex-quota">
      <div className="db-codex-quota__head">
        <div>
          <h2 className="db-qc-section-title">{t("dashboard.codexQuota.title")}</h2>
          {analysis?.fast_reference != null && (
            <span className="db-codex-quota__reference">
              {t("dashboard.codexQuota.official", { value: multiplier.format(analysis.fast_reference) })}
            </span>
          )}
        </div>
        {model && (
          <DropdownMenu
            className="db-codex-quota__model"
            ariaLabel={t("dashboard.codexQuota.model")}
            align="end"
            value={model.model}
            onChange={setSelected}
            options={(analysis?.models ?? []).map((entry) => ({ value: entry.model, label: entry.model }))}
          />
        )}
      </div>
      {model && (
        <p className="db-codex-quota__secondary">
          {t("dashboard.codexQuota.profile", {
            cache: percent.format(model.cache_rate),
            output: percent.format(model.output_share),
          })}
        </p>
      )}
      {emptyHint ? (
        <p className="db-codex-quota__secondary" role="status">{t(emptyHint)}</p>
      ) : (
        <div className="db-codex-quota__windows">
          {analysis?.windows.map((window) => {
            const predicted = model?.windows.find((entry) => entry.minutes === window.minutes);
            const fresh = now < window.reset_at && now - window.observed_at < FRESH_FOR_MS;
            const hasEstimate = fresh && (predicted?.standard.estimate || predicted?.fast.estimate);
            return (
              <section className="db-codex-quota__window" key={`${model?.model}/${window.minutes}`}>
                <div className="db-codex-quota__window-head">
                  <h3>{t(window.minutes === 300 ? "dashboard.codexQuota.hour5" : "dashboard.codexQuota.weekly")}</h3>
                  {now < window.reset_at && (
                    <strong className="num">{percent.format(window.remaining_pct / 100)}</strong>
                  )}
                </div>
                <p className="db-codex-quota__secondary">
                  {t("dashboard.codexQuota.observed", { time: formatDateTime(window.observed_at) })}
                  {!window.used_changed && (
                    <> · {t("dashboard.codexQuota.unchanged", { count: window.live_observations })}</>
                  )}
                </p>
                {hasEstimate && (
                  <p className="db-codex-quota__secondary">{t("dashboard.codexQuota.sameAllowance")}</p>
                )}
                <div className="db-codex-quota__scenarios">
                  <Scenario mode="standard" scenario={predicted?.standard} fresh={fresh} usedChanged={window.used_changed} />
                  <Scenario mode="fast" scenario={predicted?.fast} fresh={fresh} usedChanged={window.used_changed} />
                </div>
                {predicted?.fast_multiplier != null && (
                  <p className="db-codex-quota__secondary">
                    {t("dashboard.codexQuota.measured", { value: multiplier.format(predicted.fast_multiplier) })}
                  </p>
                )}
                {predicted && <Backtest prediction={predicted} />}
              </section>
            );
          })}
        </div>
      )}
    </Card>
  );
}
