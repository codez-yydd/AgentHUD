//! Offline compatibility cases. Never read a live credential or call a service.
//! inputs are restricted to synthetic fields by scripts/check-quota-samples.mjs.
use crate::provider_quota::ProviderQuotaWindow;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Sample {
    pub input: Value,
    used_percent: BTreeMap<String, f64>,
    #[serde(default)]
    reset_ms: BTreeMap<String, i64>,
    balance_usd: Option<f64>,
    pub plan: Option<String>,
    pub credits_used: Option<f64>,
}

pub(crate) fn cases(data: &str) -> Vec<Sample> {
    let samples: Vec<Sample> = serde_json::from_str(data).expect("invalid quota sample");
    assert!(!samples.is_empty());
    samples
}

impl Sample {
    pub fn check(&self, windows: &[ProviderQuotaWindow], balance: Option<f64>) {
        self.check_values(
            windows.iter().map(|w| {
                (
                    w.key.as_str(),
                    w.used_percent.expect("missing percentage"),
                    w.resets_at,
                )
            }),
            balance,
        );
    }

    pub fn check_values<'a>(
        &self,
        windows: impl IntoIterator<Item = (&'a str, f64, Option<i64>)>,
        balance: Option<f64>,
    ) {
        let mut seen = std::collections::BTreeSet::new();
        for (key, used, reset) in windows {
            assert!(seen.insert(key), "duplicate window {key}");
            let expected = self.used_percent.get(key).expect("unexpected window");
            assert!(
                (used - expected).abs() < 1e-8,
                "{key}: {used} vs {expected}"
            );
            assert_eq!(reset, self.reset_ms.get(key).copied(), "{key} reset");
        }
        assert_eq!(seen.len(), self.used_percent.len(), "missing windows");
        assert!(self.reset_ms.keys().all(|k| seen.contains(k.as_str())));
        assert_eq!(balance, self.balance_usd);
    }
}
