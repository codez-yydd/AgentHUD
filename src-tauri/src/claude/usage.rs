//! Claude OAuth usage. A malformed optional window must not hide other
//! measurements in the same response, including explicit zero utilization.
use super::{parse_ts_ms, ClaudeRateLimits, ClaudeUsageFailure};
use serde_json::Value;

fn percent(v: &Value) -> Option<f64> {
    v.as_f64().filter(|p| (0.0..=100.0).contains(p))
}

fn window(v: &Value) -> (Option<f64>, Option<i64>) {
    match percent(&v["utilization"]) {
        Some(pct) => (Some(pct), v["resets_at"].as_str().and_then(parse_ts_ms)),
        None => (None, None),
    }
}

fn apply_weekly(limits: &mut ClaudeRateLimits, row: &Value) {
    let kind = row["limit_type"].as_str();
    if !row["limit_type"].is_null() && !matches!(kind, Some("weekly" | "seven_day")) {
        return;
    }
    let Some(scope) = row["scope"].as_str() else {
        return;
    };
    let scope = scope.trim().to_ascii_lowercase();
    let (used, reset) = if matches!(scope.as_str(), "all models" | "all_models") && kind.is_some() {
        (&mut limits.secondary_pct, &mut limits.secondary_reset_at)
    } else if row["weekly_scoped"].as_bool() == Some(true) {
        match (scope.contains("opus"), scope.contains("sonnet")) {
            (true, false) => (
                &mut limits.opus_weekly_pct,
                &mut limits.opus_weekly_reset_at,
            ),
            (false, true) => (
                &mut limits.sonnet_weekly_pct,
                &mut limits.sonnet_weekly_reset_at,
            ),
            _ => return,
        }
    } else {
        return;
    };
    if used.is_none() {
        (*used, *reset) = window(row);
    }
}

fn apply_extra(limits: &mut ClaudeRateLimits, extra: &Value) {
    if !extra.is_object() || !matches!(extra.get("is_enabled"), None | Some(Value::Bool(true))) {
        return;
    }
    limits.extra_pct = percent(&extra["utilization"]);
    // Preserve a valid percentage without labeling foreign money as USD.
    if !extra["currency"].is_null()
        && !extra["currency"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("USD"))
    {
        return;
    }
    let amount = |name: &str| {
        crate::provider_quota::num_any(extra, &[name]).filter(|n| n.is_finite() && *n >= 0.)
    };
    // In the credits schema both amounts are cents. A null used_credits
    // still identifies this format. Legacy spend/used amounts are dollars.
    if extra.get("used_credits").is_some() {
        limits.extra_used = amount("used_credits").map(|v| v / 100.);
        limits.extra_limit = amount("monthly_limit").map(|v| v / 100.);
    } else {
        limits.extra_used = amount("spend").or_else(|| amount("used"));
        limits.extra_limit =
            amount("limit").or_else(|| limits.extra_used.and_then(|_| amount("monthly_limit")));
    }
}

pub(crate) fn parse_usage_response(body: &str) -> Result<ClaudeRateLimits, ClaudeUsageFailure> {
    let v: Value = serde_json::from_str(body)
        .map_err(|e| ClaudeUsageFailure::Other(format!("解析实时额度失败: {e}")))?;
    if !v.is_object() {
        return Err(ClaudeUsageFailure::Other(
            "Claude 额度响应格式不正确".into(),
        ));
    }
    let mut limits = ClaudeRateLimits::default();
    (limits.primary_pct, limits.primary_reset_at) = window(&v["five_hour"]);
    (limits.secondary_pct, limits.secondary_reset_at) = window(&v["seven_day"]);
    if limits.secondary_pct.is_none() {
        (limits.secondary_pct, limits.secondary_reset_at) = window(&v["seven_day_oauth_apps"]);
    }
    (limits.opus_weekly_pct, limits.opus_weekly_reset_at) = window(&v["seven_day_opus"]);
    (limits.sonnet_weekly_pct, limits.sonnet_weekly_reset_at) = window(&v["seven_day_sonnet"]);
    if let Some(rows) = v["limits"].as_array() {
        for row in rows {
            apply_weekly(&mut limits, row);
        }
    }
    apply_extra(&mut limits, &v["extra_usage"]);
    Ok(limits)
}

impl ClaudeRateLimits {
    pub(crate) fn windows(&self) -> Vec<crate::agent_quota_history::AgentQuotaWindow> {
        use crate::agent_quota_history::AgentQuotaWindow;
        let mut windows: Vec<_> = [
            ("hour5", self.primary_pct, self.primary_reset_at),
            ("weekly", self.secondary_pct, self.secondary_reset_at),
            (
                "opus_weekly",
                self.opus_weekly_pct,
                self.opus_weekly_reset_at,
            ),
            (
                "sonnet_weekly",
                self.sonnet_weekly_pct,
                self.sonnet_weekly_reset_at,
            ),
        ]
        .into_iter()
        .filter_map(|(key, used, reset_at)| {
            Some(AgentQuotaWindow {
                key: key.into(),
                used_pct: used?,
                reset_at,
            })
        })
        .collect();
        if windows.is_empty() {
            if let Some(used_pct) = self.budget_percent() {
                windows.push(AgentQuotaWindow {
                    key: "claude_budget".into(),
                    used_pct,
                    reset_at: None,
                });
            }
        }
        windows
    }

    pub(crate) fn history_snapshot(
        &self,
        ts: i64,
    ) -> crate::agent_quota_history::AgentQuotaSnapshot {
        use crate::agent_quota_history::AgentQuotaSnapshot;
        AgentQuotaSnapshot {
            source: "claude".into(),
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

    fn budget_percent(&self) -> Option<f64> {
        self.extra_pct.or_else(|| {
            let cap = self.extra_limit.filter(|n| *n > 0.)?;
            Some((self.extra_used? / cap * 100.).clamp(0., 100.))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::claude::entry_from_usage_raw;

    #[test]
    fn credits_only_reports_usd_without_fabricating_a_session_or_week() {
        let body = r#"{"five_hour":null,"seven_day":null,"extra_usage":{
            "is_enabled":true,"currency":"USD","used_credits":4132,"monthly_limit":100000,"utilization":4.13}}"#;
        let limits = parse_usage_response(body).unwrap();
        assert_eq!((limits.primary_pct, limits.secondary_pct), (None, None));
        assert_eq!(
            (limits.extra_used, limits.extra_limit),
            (Some(41.32), Some(1000.))
        );
        let entry = entry_from_usage_raw("demo", "demo", &Ok((200, Some(body.into()))));
        assert_eq!(entry.status, "ok");
        assert_eq!(entry.windows.len(), 1);
        let credit = &entry.windows[0];
        assert_eq!(credit.key, "extra_usage");
        assert_eq!(credit.used_percent, Some(4.13));
        assert_eq!((credit.used, credit.total), (Some(41.32), Some(1000.)));
    }

    #[test]
    fn optional_credits_are_not_mistaken_for_dollars_or_zero() {
        for (data, used, limit, pct) in [
            (
                r#"{"used_credits":0,"monthly_limit":null}"#,
                Some(0.),
                None,
                None,
            ),
            (
                r#"{"used_credits":null,"monthly_limit":1250}"#,
                None,
                Some(12.5),
                None,
            ),
            (
                r#"{"used_credits":-1,"monthly_limit":"NaN"}"#,
                None,
                None,
                None,
            ),
            (
                r#"{"used_credits":100,"monthly_limit":200,"is_enabled":false,"utilization":50}"#,
                None,
                None,
                None,
            ),
            (
                r#"{"used_credits":100,"monthly_limit":200,"currency":"EUR","utilization":50}"#,
                None,
                None,
                Some(50.),
            ),
            (
                r#"{"used":3.5,"monthly_limit":25}"#,
                Some(3.5),
                Some(25.),
                None,
            ),
        ] {
            let mut result = ClaudeRateLimits::default();
            apply_extra(&mut result, &serde_json::from_str(data).unwrap());
            assert_eq!(
                (result.extra_used, result.extra_limit, result.extra_pct),
                (used, limit, pct)
            );
        }
    }

    #[test]
    fn malformed_siblings_do_not_hide_valid_windows_or_splice_reset_times() {
        let result = parse_usage_response(
            r#"{"five_hour":{"utilization":false},
          "seven_day":{"utilization":"20","resets_at":"2030-01-01T00:00:00Z"},
          "seven_day_oauth_apps":{"utilization":0},"seven_day_opus":{"utilization":101},
          "limits":[null,7,{},{"weekly_scoped":true,"scope":"Opus","utilization":"40"},
            {"weekly_scoped":true,"scope":"Opus","utilization":12,"resets_at":[]},
            {"weekly_scoped":true,"scope":"Sonnet","utilization":99}]}"#,
        )
        .unwrap();
        assert_eq!(result.primary_pct, None);
        assert_eq!(
            (result.secondary_pct, result.secondary_reset_at),
            (Some(0.), None)
        );
        assert_eq!(
            (result.opus_weekly_pct, result.sonnet_weekly_pct),
            (Some(12.), Some(99.))
        );
    }
}
