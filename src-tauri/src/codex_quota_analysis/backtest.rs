//! Replay direct, single-mode estimates against later live readings.
//! This tests the predicted burn rate for a given token volume, not how much
//! work a user will do or which device caused a change in account quota.
use super::{calibration, fitted_rate, Sample, Tokens, DAY_MS, MIN_SAMPLES, SETTLE_DELAY_MS};
use crate::pricing::PricingConfig;
use serde::Serialize;

const WEEK: i64 = 7 * DAY_MS;
const MAX_TRIALS: usize = 24;
const MIN_TRIALS: usize = 3;

#[derive(Serialize)]
pub(super) struct Report {
    count: usize,
    mean_absolute_error: Option<f64>,
    latest: Trial,
}

#[derive(Serialize)]
struct Trial {
    start: i64,
    end: i64,
    tokens: i64,
    predicted: f64,
    observed: f64,
    training_samples: usize,
}

/// Per-model prefix totals, ordered by settlement time. Two lookups recover
/// the same seven-day token mix used by the live forecast at any earlier time.
#[derive(Default)]
pub(super) struct History(Vec<(i64, Tokens)>);

impl History {
    pub(super) fn push(&mut self, at: i64, tokens: Tokens) {
        let mut total = self.0.last().map(|(_, t)| *t).unwrap_or_default();
        total.add(tokens);
        self.0.push((at, total));
    }

    pub(super) fn profile(&self, at: i64) -> Tokens {
        let prefix = |n: usize| n.checked_sub(1).map(|i| self.0[i].1).unwrap_or_default();
        let start = prefix(self.0.partition_point(|(ts, _)| *ts < at - WEEK));
        let end = prefix(self.0.partition_point(|(ts, _)| *ts <= at));
        Tokens {
            input: end.input - start.input,
            cached: end.cached - start.cached,
            output: end.output - start.output,
        }
    }

    fn trial(
        &self,
        model: &str,
        prior: &[Sample],
        test: Sample,
        pricing: &PricingConfig,
    ) -> Option<Trial> {
        // A reading at the test boundary was still waiting for settlements.
        // The tested interval itself is never passed to the fit.
        let n = prior.partition_point(|s| s.end <= test.start - SETTLE_DELAY_MS);
        if n < MIN_SAMPLES {
            return None;
        }
        let profile = self.profile(test.start);
        if !profile.valid() {
            return None;
        }
        let (per_token, workload) = calibration(model, profile, pricing);
        let (training_samples, rate) = fitted_rate(&prior[..n], workload);
        // Freeze the rate and the mix *before* looking at the target volume.
        let predicted = rate?.center * per_token * test.tokens.total() as f64;
        if !predicted.is_finite() || predicted <= 0.0 {
            return None;
        }
        Some(Trial {
            start: test.start,
            end: test.end,
            tokens: test.tokens.total(),
            predicted,
            observed: test.delta,
            training_samples,
        })
    }

    pub(super) fn replay(
        &self,
        model: &str,
        samples: &[Sample],
        pricing: &PricingConfig,
        now: i64,
    ) -> Option<Report> {
        // The caller supplies one model, tier, window and uninterrupted plan.
        // Bound the number of fits even for an unusually busy account.
        let mut trials = samples
            .iter()
            .enumerate()
            .rev()
            .take_while(|(_, s)| s.start >= now - WEEK)
            .take(MAX_TRIALS)
            .filter_map(|(i, s)| self.trial(model, &samples[..i], *s, pricing));
        let latest = trials.next()?;
        let mut sum = (latest.predicted - latest.observed).abs();
        let mut count = 1;
        for trial in trials {
            sum += (trial.predicted - trial.observed).abs();
            count += 1;
        }
        Some(Report {
            count,
            mean_absolute_error: (count >= MIN_TRIALS).then_some(sum / count as f64),
            latest,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codex_quota_analysis::{collect_samples, Observation, Request, MINUTE_MS};

    const MODEL: &str = "unpriced-test";
    const MIX: Tokens = Tokens {
        input: 80,
        cached: 30,
        output: 20,
    };

    fn sample(minute: i64, delta: f64) -> Sample {
        Sample {
            start: minute * MINUTE_MS,
            end: (minute + 5) * MINUTE_MS,
            delta,
            tokens: MIX,
        }
    }

    #[test]
    fn profile_preserves_boundaries_and_excludes_future_mix() {
        let mut history = History::default();
        history.push(1, MIX);
        history.push(2, MIX);
        history.push(WEEK + 2, MIX);
        history.push(WEEK + 2, MIX);
        history.push(
            WEEK + 3,
            Tokens {
                input: 5000,
                cached: 5000,
                output: 0,
            },
        );
        let profile = history.profile(WEEK + 2);
        assert_eq!(
            (profile.total(), profile.cached, profile.output),
            (300, 90, 60)
        );
        assert_eq!(history.profile(0).total(), 0);
        assert_eq!(history.profile(3 * WEEK).total(), 0);
    }

    #[test]
    fn only_past_settled_rates_and_mix_can_change_a_prediction() {
        let mut history = History::default();
        history.push(0, MIX);
        let prices = PricingConfig::default();
        let prior = [
            sample(0, 2.),
            sample(5, 3.),
            sample(10, 4.),
            sample(15, 50.),
        ];
        // The last high-burn sample ended just now. Including it would change the median.
        let mut target = sample(20, 35.);
        assert!(history.trial(MODEL, &prior[..2], target, &prices).is_none());
        let trial = history.trial(MODEL, &prior, target, &prices).unwrap();
        assert_eq!(trial.training_samples, 3);
        assert_eq!(trial.predicted, 3.0);
        target.delta = 2.;
        target.tokens = Tokens {
            input: 100,
            cached: 100,
            output: 0,
        };
        history.push(target.end, target.tokens);
        history.push(target.end + 1, target.tokens);
        let replay = history.trial(MODEL, &prior, target, &prices).unwrap();
        assert_eq!(trial.predicted, replay.predicted);
        assert_eq!(replay.observed, 2.);
        assert_eq!(
            history
                .trial(MODEL, &prior, sample(22, 4.), &prices)
                .unwrap()
                .training_samples,
            4
        );
    }

    #[test]
    fn priced_replay_uses_the_earlier_mix_even_when_the_target_is_all_output() {
        let mut prices = PricingConfig::default();
        prices.usd.insert(
            MODEL.into(),
            crate::pricing::ModelPrice {
                input: 2.,
                output: 8.,
                cache_read: 1.,
                cache_write: None,
            },
        );
        let mut history = History::default();
        history.push(0, MIX);
        let mut next = sample(20, 6.);
        next.tokens = Tokens {
            input: 0,
            cached: 0,
            output: 200,
        };
        history.push(next.end, next.tokens);
        let prior = [sample(0, 2.), sample(5, 3.), sample(10, 4.)];
        let trial = history.trial(MODEL, &prior, next, &prices).unwrap();
        assert!((trial.predicted - 6.).abs() < 1e-9);
    }

    #[test]
    fn direct_samples_produce_an_absolute_error_only_after_three_checks() {
        let mut history = History::default();
        let mut usage = Vec::new();
        let mut rows = Vec::new();
        let mut used = 0.;
        for (i, delta) in [0., 4., 4., 4., 4., 2., 7., 5.].into_iter().enumerate() {
            used += delta;
            let at = i as i64 * 5 * MINUTE_MS;
            rows.push((
                Observation {
                    window_minutes: 300,
                    observed_at: at,
                    reset_at: 300 * MINUTE_MS,
                    used_pct: used,
                },
                "plus".to_owned(),
            ));
            if i > 0 {
                history.push(at, MIX);
                usage.push(Request {
                    at,
                    model: MODEL.into(),
                    session_id: "demo".into(),
                    total_tokens: 100,
                    tier: Some("default".into()),
                    attributable: true,
                    tokens: MIX,
                });
            }
        }
        let now = 40 * MINUTE_MS;
        let samples = collect_samples(&rows, &usage, "plus", now);
        let series = &samples[&(MODEL.into(), "standard")];
        let prices = PricingConfig::default();
        assert!(history.replay(MODEL, &series[..4], &prices, now).is_none());
        let small = history.replay(MODEL, &series[..6], &prices, now).unwrap();
        assert_eq!((small.count, small.mean_absolute_error), (2, None));
        let report = history.replay(MODEL, series, &prices, now).unwrap();
        assert_eq!(report.count, 3);
        assert_eq!(report.mean_absolute_error, Some(2.0));
        assert_eq!((report.latest.predicted, report.latest.observed), (4., 5.));
        // The only Fast sample cannot be checked using Standard samples.
        usage.last_mut().unwrap().tier = Some("priority".into());
        let split = collect_samples(&rows, &usage, "plus", now);
        assert!(history
            .replay(MODEL, &split[&(MODEL.into(), "fast")], &prices, now)
            .is_none());
    }

    #[test]
    fn replay_is_bounded_and_old_trials_age_out() {
        let mut history = History::default();
        history.push(0, MIX);
        let rows: Vec<_> = (0..50).map(|i| sample(5 * i, 3.)).collect();
        let prices = PricingConfig::default();
        let now = 255 * MINUTE_MS;
        let report = history.replay(MODEL, &rows, &prices, now).unwrap();
        assert_eq!(report.count, MAX_TRIALS);
        assert_eq!(report.latest.start, rows.last().unwrap().start);
        assert_eq!(report.mean_absolute_error, Some(0.));
        assert!(history.replay(MODEL, &rows, &prices, now + WEEK).is_none());
    }
}
