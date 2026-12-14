//! Kimi Code /usages: legacy counts and named ratio pools can coexist.
//! Reference: https://github.com/steipete/CodexBar/blob/main/docs/kimi.md
use super::{
    parse_reset_time_ms, pct_from_limit_remaining, window_seconds, KimiLimitEntry, KimiUsageBlock,
    KimiUsagesResponse,
};
use crate::provider_quota::ProviderQuotaWindow;
use serde::{de::DeserializeOwned, Deserialize, Deserializer};
use serde_json::Value;

pub(super) fn optional<'de, D: Deserializer<'de>, T: DeserializeOwned>(
    d: D,
) -> Result<Option<T>, D::Error> {
    Ok(serde_json::from_value(Value::deserialize(d)?).ok())
}

pub(super) fn read_limits<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<Vec<KimiLimitEntry>, D::Error> {
    let Value::Array(entries) = Value::deserialize(d)? else {
        return Ok(Vec::new());
    };
    Ok(entries
        .into_iter()
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect())
}

struct Reading {
    pct: f64,
    reset: Option<i64>,
    counts: Option<(f64, f64)>,
}

fn counts(block: &KimiUsageBlock) -> Option<Reading> {
    let total = block.limit?;
    let remaining = block
        .remaining
        .or_else(|| block.used.map(|used| total - used))?;
    let pct = pct_from_limit_remaining(Some(total), Some(remaining))?;
    Some(Reading {
        pct,
        reset: block.reset_time.as_deref().and_then(parse_reset_time_ms),
        counts: Some((total - remaining, total)),
    })
}

fn resolve(pool: &Value, legacy: Option<Reading>) -> Option<Reading> {
    let Some(used) = pool["used_ratio"]
        .as_f64()
        .filter(|n| n.is_finite() && *n >= 0.)
    else {
        return legacy;
    };
    let ratio = Reading {
        pct: used.min(1.) * 100.,
        reset: pool["reset_time"].as_str().and_then(parse_reset_time_ms),
        counts: None,
    };
    // The two clocks may differ slightly. Never graft counts or resets from
    // a different cycle onto a percentage-only window.
    if let Some(old) = legacy {
        if old.pct > ratio.pct
            && old
                .reset
                .zip(ratio.reset)
                .is_some_and(|(a, b)| a.abs_diff(b) <= 2000)
        {
            return Some(old);
        }
    }
    Some(ratio)
}

pub(super) fn windows(resp: &KimiUsagesResponse) -> Vec<ProviderQuotaWindow> {
    let mut session = None;
    let mut week = None;
    for limit in &resp.limits {
        let Some(reading) = limit.detail.as_ref().and_then(counts) else {
            continue;
        };
        match limit.window.as_ref().and_then(window_seconds) {
            Some(18_000) => session = Some(reading),
            Some(604_800) => week = Some(reading),
            _ => continue,
        }
    }
    let week = resp.usage.as_ref().and_then(counts).or(week);
    let month = resp.total_quota.as_ref().and_then(counts);
    // limit_month_code is a component of limit_month_total, not a second cap.
    [
        ("hour5", "5h", "limit_5h", session),
        ("weekly", "本周", "limit_7d", week),
        ("monthly", "本月", "limit_month_total", month),
    ]
    .into_iter()
    .filter_map(|(key, title, pool, legacy)| {
        let reading = resolve(&resp.usages[pool], legacy)?;
        Some(ProviderQuotaWindow {
            key: key.into(),
            title: title.into(),
            used_percent: Some(reading.pct),
            used: reading.counts.map(|(used, _)| used),
            total: reading.counts.map(|(_, limit)| limit),
            unit: None,
            resets_at: reading.reset,
        })
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::super::{quota_entry_from_response, rate_limits_from_response};
    use super::*;

    #[test]
    fn community_quota_samples_kimi() {
        for case in crate::quota_samples::cases(include_str!("../../fixtures/quota/kimi.json")) {
            let response = serde_json::from_value(case.input.clone()).unwrap();
            let saved = quota_entry_from_response("demo", "demo", &response);
            case.check(&saved.windows, None);
            let local = rate_limits_from_response(&response);
            let snapshots = local
                .map(|reading| reading.history_snapshot(10).windows)
                .unwrap_or_default();
            case.check_values(
                snapshots
                    .iter()
                    .map(|w| (w.key.as_str(), w.used_pct, w.reset_at)),
                None,
            );
        }
    }

    #[test]
    fn ratios_and_counts_only_reconcile_in_the_same_cycle() {
        for (reset, expected, used) in [
            (Some("2030-01-01T00:00:02Z"), 75., Some(150.)),
            (Some("2030-01-01T00:00:03Z"), 50., None),
            (None, 50., None),
        ] {
            let resp: KimiUsagesResponse = serde_json::from_value(serde_json::json!({
              "usage":{"limit":200,"remaining":50,"resetTime":"2030-01-01T00:00:00Z"},
              "usages":{"limit_7d":{"used_ratio":0.5,"reset_time":reset}}
            }))
            .unwrap();
            let entry = quota_entry_from_response("id", "demo", &resp);
            assert_eq!(entry.windows[0].used, used);
            assert_eq!(entry.windows[0].used_percent, Some(expected));
            let limits = rate_limits_from_response(&resp).unwrap();
            assert_eq!(limits.secondary_pct, Some(expected));
            assert_eq!(limits.secondary_reset_at, entry.windows[0].resets_at);
        }
    }

    #[test]
    fn malformed_or_unknown_windows_do_not_replace_valid_siblings() {
        let resp: KimiUsagesResponse = serde_json::from_str(
            r#"{
            "usage":{"limit":10,"remaining":"NaN","resetTime":"2030-01-01T00:00:00Z"},
            "limits":[false,{"window":{"duration":"broken"}},
                {"window":{"duration":7,"timeUnit":"DAY"},"detail":{"limit":20,"used":5}},
                {"window":{"duration":1,"timeUnit":"DAY"},"detail":{"limit":10,"remaining":3}}],
            "usages":{"limit_5h":{"used_ratio":false},"limit_month_code":{"used_ratio":0.25}},
            "totalQuota":{"limit":10,"remaining":11}
        }"#,
        )
        .unwrap();
        let limits = rate_limits_from_response(&resp).unwrap();
        assert_eq!(
            (limits.primary_pct, limits.secondary_pct, limits.monthly_pct),
            (None, Some(25.), None)
        );
        assert!(limits.secondary_reset_at.is_none());
    }
}

impl super::KimiRateLimits {
    pub(crate) fn windows(&self) -> Vec<crate::agent_quota_history::AgentQuotaWindow> {
        use crate::agent_quota_history::AgentQuotaWindow;
        [
            ("hour5", self.primary_pct, self.primary_reset_at),
            ("weekly", self.secondary_pct, self.secondary_reset_at),
            ("monthly", self.monthly_pct, self.monthly_reset_at),
        ]
        .into_iter()
        .filter_map(|(key, pct, reset_at)| {
            Some(AgentQuotaWindow {
                key: key.into(),
                used_pct: pct?,
                reset_at,
            })
        })
        .collect()
    }

    pub(crate) fn history_snapshot(
        &self,
        ts: i64,
    ) -> crate::agent_quota_history::AgentQuotaSnapshot {
        crate::agent_quota_history::AgentQuotaSnapshot {
            source: "kimi".into(),
            ts,
            login_period: self.login_period.clone(),
            plan_type: self.plan_type.clone(),
            windows: self.windows(),
            label: None,
            plan_name: None,
            balance: None,
            message: None,
            grok_monthly: None,
        }
    }
}
