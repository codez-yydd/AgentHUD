//! Optional unified Cursor/Grok monthly on-demand status.
//!
//! This supplement is fetched only after a successful usage-summary request,
//! with the same session cookie, and only for unified personal memberships.
//! Invalid, unavailable or expired responses leave the summary untouched.

const ENDPOINT_PATH: &str = "/api/dashboard/v2/usage-status?scope=user";

#[derive(Debug, Clone, PartialEq)]
pub(super) struct MonthlyQuota {
    pub(super) used_cents: i64,
    pub(super) limit_cents: i64,
    pub(super) period_start: i64,
    pub(super) resets_at: i64,
}

impl MonthlyQuota {
    pub(super) fn is_active(&self, now_ms: i64) -> bool {
        self.period_start <= now_ms && now_ms < self.resets_at
    }

    pub(super) fn remaining_cents(&self) -> i64 {
        self.limit_cents.saturating_sub(self.used_cents).max(0)
    }
}

pub(super) fn eligible(membership_type: Option<&str>, limit_type: Option<&str>) -> bool {
    if !limit_type.is_some_and(|value| value.eq_ignore_ascii_case("user")) {
        return false;
    }
    let Some(membership) = membership_type.map(str::trim) else {
        return false;
    };
    let Some(prefix) = membership.get(.."unified_".len()) else {
        return false;
    };
    if !prefix.eq_ignore_ascii_case("unified_") {
        return false;
    }
    let tier = membership["unified_".len()..].trim();
    !tier.is_empty()
        && !["team", "teams", "business", "enterprise"]
            .iter()
            .any(|conflict| tier.eq_ignore_ascii_case(conflict))
}

fn parse_cents(value: Option<&serde_json::Value>) -> Option<i64> {
    let cents = value?.as_f64()?;
    (cents.is_finite()
        && cents >= 0.0
        && cents <= super::MAX_SAFE_CENTS as f64
        && cents.fract() == 0.0)
        .then_some(cents as i64)
}

fn parse_timestamp(value: Option<&serde_json::Value>) -> Option<i64> {
    value?
        .as_str()
        .and_then(|raw| chrono::DateTime::parse_from_rfc3339(raw).ok())
        .map(|time| time.timestamp_millis())
}

pub(super) fn parse_status(body: &[u8], now_ms: i64) -> Option<MonthlyQuota> {
    let root: serde_json::Value = serde_json::from_slice(body).ok()?;
    let fields = root.as_object()?;
    if fields.get("availability")?.as_str()? != "available" {
        return None;
    }
    let usage = fields.get("monthlyUsage")?.as_object()?;
    let quota = MonthlyQuota {
        used_cents: parse_cents(usage.get("usedCents"))?,
        limit_cents: parse_cents(usage.get("limitCents"))?,
        period_start: parse_timestamp(usage.get("periodStart"))?,
        resets_at: parse_timestamp(usage.get("resetsAt"))?,
    };
    quota.is_active(now_ms).then_some(quota)
}

fn request_body(cookie: &str) -> Option<Vec<u8>> {
    super::supplement_body(|agent| {
        agent
            .get(&format!("{}{}", super::CURSOR_BASE, ENDPOINT_PATH))
            .set("Cookie", cookie)
            .set("Accept", "application/json")
            .call()
    })
}

fn fetch_with(
    cookie: &str,
    request: impl FnOnce(&str) -> Option<Vec<u8>>,
    now_ms: impl FnOnce() -> i64,
) -> Option<MonthlyQuota> {
    let body = request(cookie)?;
    if body.len() as u64 > super::MAX_SUPPLEMENT_BODY_BYTES {
        return None;
    }
    parse_status(&body, now_ms())
}

pub(super) fn fetch(cookie: &str) -> Option<MonthlyQuota> {
    fetch_with(cookie, request_body, || {
        chrono::Local::now().timestamp_millis()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::cell::RefCell;

    const DAY_MS: i64 = 24 * 60 * 60 * 1000;
    const NOW_MS: i64 = 1_767_225_600_000;

    fn timestamp(ms: i64) -> String {
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    fn status() -> Value {
        json!({
            "availability": "available",
            "monthlyUsage": {
                "usedCents": 93,
                "limitCents": 1000,
                "creditsUsedCents": 0,
                "periodStart": timestamp(NOW_MS - DAY_MS),
                "resetsAt": timestamp(NOW_MS + 20 * DAY_MS),
            }
        })
    }

    fn parse(value: Value) -> Option<MonthlyQuota> {
        parse_status(&serde_json::to_vec(&value).unwrap(), NOW_MS)
    }

    #[test]
    fn eligibility_matches_unified_personal_and_rejects_conflicting_tiers() {
        for membership in ["unified_ultra", "UNIFIED_PRO", " Unified_student "] {
            for limit in ["user", "USER", "User"] {
                assert!(
                    eligible(Some(membership), Some(limit)),
                    "{membership} / {limit}"
                );
            }
        }
        for membership in [
            Some("unified_"),
            Some("unified_   "),
            Some("pro"),
            Some("team"),
            Some("unified_team"),
            Some("UNIFIED_TEAMS"),
            Some("unified_business"),
            Some("unified_enterprise"),
            Some("team_unified_ultra"),
            None,
        ] {
            assert!(!eligible(membership, Some("user")), "{membership:?}");
        }
        for limit in [
            None,
            Some("team"),
            Some("workspace"),
            Some("user "),
            Some(" user"),
            Some(""),
        ] {
            assert!(!eligible(Some("unified_ultra"), limit), "{limit:?}");
        }
    }

    #[test]
    fn parses_the_validated_monthly_sample_and_ignores_credits_used() {
        let mut sample = status();
        sample["monthlyUsage"]["creditsUsedCents"] = json!(5000);
        assert_eq!(
            parse(sample),
            Some(MonthlyQuota {
                used_cents: 93,
                limit_cents: 1000,
                period_start: NOW_MS - DAY_MS,
                resets_at: NOW_MS + 20 * DAY_MS,
            })
        );
        assert_eq!(parse(status()).unwrap().remaining_cents(), 907);
    }

    #[test]
    fn rejects_unavailable_malformed_and_out_of_range_responses() {
        for availability in [
            json!("unavailable"),
            json!("AVAILABLE"),
            json!(true),
            json!(null),
        ] {
            let mut case = status();
            case["availability"] = availability;
            assert_eq!(parse(case), None);
        }
        for key in ["usedCents", "limitCents"] {
            for invalid in [
                json!(-1),
                json!(1.5),
                json!("93"),
                json!(null),
                json!(true),
                json!(9_007_199_254_740_992u64),
            ] {
                let mut case = status();
                case["monthlyUsage"][key] = invalid;
                assert_eq!(parse(case), None, "{key}");
            }
        }
        for key in ["periodStart", "resetsAt"] {
            for invalid in [json!("not-a-date"), json!(123), json!(null)] {
                let mut case = status();
                case["monthlyUsage"][key] = invalid;
                assert_eq!(parse(case), None, "{key}");
            }
        }
        let mut missing_usage = status();
        missing_usage
            .as_object_mut()
            .unwrap()
            .remove("monthlyUsage");
        assert_eq!(parse(missing_usage), None);
    }

    #[test]
    fn enforces_inclusive_start_and_exclusive_end_at_parse_and_projection() {
        let quota = parse(status()).unwrap();
        assert!(quota.is_active(NOW_MS));
        assert!(quota.is_active(quota.period_start));
        assert!(quota.is_active(quota.resets_at - 1));
        assert!(!quota.is_active(quota.period_start - 1));
        assert!(!quota.is_active(quota.resets_at));

        for (start, end) in [
            (NOW_MS + 1, NOW_MS + DAY_MS),
            (NOW_MS, NOW_MS),
            (NOW_MS - DAY_MS, NOW_MS),
        ] {
            let mut case = status();
            case["monthlyUsage"]["periodStart"] = json!(timestamp(start));
            case["monthlyUsage"]["resetsAt"] = json!(timestamp(end));
            assert_eq!(parse(case), None);
        }
    }

    #[test]
    fn keeps_zero_caps_and_clamps_overage_remaining() {
        let mut zero = status();
        zero["monthlyUsage"]["usedCents"] = json!(0);
        zero["monthlyUsage"]["limitCents"] = json!(0);
        let zero = parse(zero).unwrap();
        assert_eq!((zero.used_cents, zero.limit_cents), (0, 0));
        assert_eq!(zero.remaining_cents(), 0);

        let mut overage = status();
        overage["monthlyUsage"]["usedCents"] = json!(1250);
        overage["monthlyUsage"]["limitCents"] = json!(1000);
        let overage = parse(overage).unwrap();
        assert_eq!(overage.remaining_cents(), 0);
    }

    #[test]
    fn fetch_pipeline_uses_same_cookie_and_treats_failure_as_optional() {
        let seen = RefCell::new(None);
        let body = serde_json::to_vec(&status()).unwrap();
        let parsed = fetch_with(
            "WorkosCursorSessionToken=account",
            |cookie| {
                *seen.borrow_mut() = Some(cookie.to_string());
                Some(body)
            },
            || NOW_MS,
        );
        assert!(parsed.is_some());
        assert_eq!(
            seen.borrow().as_deref(),
            Some("WorkosCursorSessionToken=account")
        );
        assert_eq!(
            fetch_with("cookie", |_| None, || panic!("clock must not run")),
            None
        );
    }
}
