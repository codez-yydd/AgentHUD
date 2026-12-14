//! Manual quota refreshes use the same login caches and history writers as
//! the panel. Never send an account, a credential error or usage data to IPC.
use crate::{agent_quota_history::AgentQuotaWindow, claude, codex, kimi};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Source {
    Codex,
    Claude,
    Kimi,
}

fn has_reading(period: Option<&str>, current: Option<&str>, windows: &[AgentQuotaWindow]) -> bool {
    period.is_some_and(|id| !id.is_empty())
        && period == current
        && windows.iter().any(|w| (0.0..=100.0).contains(&w.used_pct))
}

impl Source {
    // The provider writes history only for a fresh response. A cache hit is
    // usable but must not move the sample timestamp forward.
    pub(crate) fn refresh(self) -> Result<bool, ()> {
        match self {
            Self::Codex => refresh_codex(),
            Self::Claude => {
                let limits = claude::fetch_live_rate_limits().map_err(|_| ())?;
                Ok(limits.is_some_and(|l| {
                    has_reading(
                        l.login_period.as_deref(),
                        claude::current_period().as_deref(),
                        &l.windows(),
                    )
                }))
            }
            Self::Kimi => {
                let limits = kimi::fetch_live_rate_limits().map_err(|_| ())?;
                Ok(limits.is_some_and(|l| {
                    has_reading(
                        l.login_period.as_deref(),
                        kimi::current_period().as_deref(),
                        &l.windows(),
                    )
                }))
            }
        }
    }
}

fn live_codex(limits: &codex::CodexRateLimits, current: Option<&str>) -> bool {
    limits.origin == Some(codex::QuotaOrigin::Live)
        && has_reading(limits.login_period.as_deref(), current, &limits.windows())
}

fn refresh_codex() -> Result<bool, ()> {
    let login = codex::current_key();
    // panel_limits can fall back to a local rollout. Only a verified live
    // reading (including a cache hit) authorizes a cockpit refresh.
    let Some(limits) = codex::fetch_live_rate_limits().map_err(|_| ())? else {
        return Ok(false);
    };
    if login.is_none() || !live_codex(&limits, codex::verified_live_period().as_deref()) {
        return Ok(false);
    }

    // A missing or broken session index cannot invalidate a live subscription.
    if limits
        .plan_type
        .as_ref()
        .is_some_and(|p| !p.trim().is_empty())
        && codex::sessions_dir().is_ok()
        && codex::forecast_scope().is_some_and(|(_, id)| Some(&id) == limits.login_period.as_ref())
    {
        if let Err(error) = codex::backfill(&limits, codex::import_incremental) {
            eprintln!("[agenthud-codex] 无法补齐本机额度历史: {error}");
        }
        if codex::verified_live_period() != limits.login_period {
            return Ok(false);
        }
    }
    Ok(login == codex::current_key())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supported_sources_are_explicit() {
        for name in ["codex", "claude", "kimi"] {
            assert!(serde_json::from_value::<Source>(name.into()).is_ok());
        }
        for name in ["cursor", "gemini", "copilot", "unknown"] {
            assert!(serde_json::from_value::<Source>(name.into()).is_err());
        }
    }

    #[test]
    fn codex_requires_live_readings_from_the_current_period() {
        let mut reading = codex::CodexRateLimits {
            login_period: Some("active".into()),
            origin: Some(codex::QuotaOrigin::Live),
            thirty_day_pct: Some(0.),
            ..Default::default()
        };
        assert!(live_codex(&reading, Some("active")));
        assert!(!live_codex(&reading, None));
        assert!(!live_codex(&reading, Some("other")));
        reading.origin = Some(codex::QuotaOrigin::Rollout);
        assert!(!live_codex(&reading, Some("active")));
        reading.origin = None;
        assert!(!live_codex(&reading, Some("active")));
    }

    #[test]
    fn model_budget_and_monthly_windows_count_but_balances_alone_do_not() {
        let opus = claude::ClaudeRateLimits {
            opus_weekly_pct: Some(0.),
            ..Default::default()
        };
        let budget = claude::ClaudeRateLimits {
            extra_pct: Some(100.),
            ..Default::default()
        };
        let kimi = kimi::KimiRateLimits {
            monthly_pct: Some(0.),
            ..Default::default()
        };
        for windows in [opus.windows(), budget.windows(), kimi.windows()] {
            assert!(has_reading(Some("a"), Some("a"), &windows));
            assert!(!has_reading(Some("a"), Some("b"), &windows));
            assert!(!has_reading(None, None, &windows));
        }
        let booster = kimi::KimiRateLimits {
            booster_balance: Some(50.),
            ..Default::default()
        };
        assert!(!has_reading(Some("a"), Some("a"), &booster.windows()));
    }
}
