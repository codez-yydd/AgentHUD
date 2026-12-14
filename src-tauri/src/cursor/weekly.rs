//! Optional unified Cursor/Grok weekly pool status.
//!
//! This supplement is fetched only after a successful usage-summary request,
//! with the same session cookie. Failures and invalid responses leave the
//! legacy monthly plan untouched.

use serde::Serialize;
use std::io::Read;
use std::time::Duration;

const WEEK_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const CLOCK_TOLERANCE_MS: i64 = 60 * 60 * 1000;
const MAX_RESET_AHEAD_MS: i64 = WEEK_MS + CLOCK_TOLERANCE_MS;
const MAX_RESPONSE_BYTES: u64 = 64 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const ENDPOINT_PATH: &str = "/api/dashboard/get-sand-usage-status";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct WeeklyQuota {
    pub used_pct: f64,
    pub reset_at: i64,
}

impl WeeklyQuota {
    pub(super) fn is_active(&self, now_ms: i64) -> bool {
        self.used_pct.is_finite()
            && (0.0..=100.0).contains(&self.used_pct)
            && self.reset_at > now_ms
            && self.reset_at <= now_ms.saturating_add(MAX_RESET_AHEAD_MS)
    }
}

pub(super) fn parse_status(body: &[u8], now_ms: i64) -> Option<WeeklyQuota> {
    let root: serde_json::Value = serde_json::from_slice(body).ok()?;
    let fields = root.as_object()?;
    if fields.get("isUnified") != Some(&serde_json::Value::Bool(true)) {
        return None;
    }

    let has_paid_pool = match fields.get("includedLimitZero") {
        Some(value) => matches!(value, serde_json::Value::Bool(false)),
        None => {
            fields.get("hasNonZeroIncludedLimit") == Some(&serde_json::Value::Bool(true))
        }
    };
    if !has_paid_pool {
        return None;
    }

    let used_pct = fields.get("usagePercent")?.as_f64()?;
    let reset_at = fields
        .get("nextResetTimestampUtc")?
        .as_str()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.timestamp_millis())?;
    let weekly = WeeklyQuota { used_pct, reset_at };
    weekly.is_active(now_ms).then_some(weekly)
}

fn read_bounded(reader: impl Read) -> Option<Vec<u8>> {
    let mut body = Vec::new();
    reader
        .take(MAX_RESPONSE_BYTES + 1)
        .read_to_end(&mut body)
        .ok()?;
    (body.len() as u64 <= MAX_RESPONSE_BYTES).then_some(body)
}

fn request_body(cookie: &str) -> Option<Vec<u8>> {
    let agent = ureq::AgentBuilder::new()
        .timeout(REQUEST_TIMEOUT)
        .redirects(0)
        .build();
    let response = agent
        .post(&format!("{}{}", super::CURSOR_BASE, ENDPOINT_PATH))
        .set("Cookie", cookie)
        .set("Origin", super::CURSOR_BASE)
        .set("Accept", "application/json")
        .set("Content-Type", "application/json")
        .send_string("{}")
        .ok()?;
    if !(200..300).contains(&response.status()) {
        return None;
    }
    read_bounded(response.into_reader())
}

fn fetch_with(
    cookie: &str,
    request: impl FnOnce(&str) -> Option<Vec<u8>>,
    now_ms: impl FnOnce() -> i64,
) -> Option<WeeklyQuota> {
    let body = request(cookie)?;
    if body.len() as u64 > MAX_RESPONSE_BYTES {
        return None;
    }
    parse_status(&body, now_ms())
}

pub(super) fn fetch(cookie: &str) -> Option<WeeklyQuota> {
    fetch_with(cookie, request_body, || {
        chrono::Local::now().timestamp_millis()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::cell::RefCell;
    use std::io;

    const NOW_MS: i64 = 1_767_225_600_000;

    fn timestamp(ms: i64) -> String {
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    fn status() -> Value {
        json!({
            "isUnified": true,
            "includedLimitZero": false,
            "hasNonZeroIncludedLimit": false,
            "hasAvailableUsage": false,
            "usagePercent": 42.5,
            "nextResetTimestampUtc": timestamp(NOW_MS + WEEK_MS),
            "sandTrialExpiresAt": timestamp(NOW_MS + 24 * 60 * 60 * 1000),
        })
    }

    fn parse(value: Value) -> Option<WeeklyQuota> {
        parse_status(&serde_json::to_vec(&value).unwrap(), NOW_MS)
    }

    #[test]
    fn parses_paid_unified_pool_with_current_flag_precedence() {
        assert_eq!(
            parse(status()),
            Some(WeeklyQuota {
                used_pct: 42.5,
                reset_at: NOW_MS + WEEK_MS,
            })
        );

        let mut legacy = status();
        legacy.as_object_mut().unwrap().remove("includedLimitZero");
        legacy["hasNonZeroIncludedLimit"] = json!(true);
        assert!(parse(legacy).is_some());

        let mut zero = status();
        zero["usagePercent"] = json!(0);
        assert_eq!(parse(zero).unwrap().used_pct, 0.0);
        let mut full = status();
        full["usagePercent"] = json!(100);
        assert_eq!(parse(full).unwrap().used_pct, 100.0);
    }

    #[test]
    fn rejects_trial_partial_and_malformed_pool_flags() {
        let mut trial_only = status();
        trial_only.as_object_mut().unwrap().remove("includedLimitZero");
        trial_only.as_object_mut().unwrap().remove("hasNonZeroIncludedLimit");
        assert_eq!(parse(trial_only), None);

        for invalid in [json!(false), json!("true")] {
            let mut case = status();
            case["isUnified"] = invalid;
            assert_eq!(parse(case), None);
        }

        // The current flag wins even when the legacy flag claims a paid pool.
        let mut current_zero = status();
        current_zero["includedLimitZero"] = json!(true);
        current_zero["hasNonZeroIncludedLimit"] = json!(true);
        assert_eq!(parse(current_zero), None);

        // The current flag takes precedence: malformed values do not fall back
        // to a valid legacy flag.
        for malformed in [json!(null), json!("false"), json!(0)] {
            let mut case = status();
            case["hasNonZeroIncludedLimit"] = json!(true);
            case["includedLimitZero"] = malformed;
            assert_eq!(parse(case), None);
        }

        let mut missing_unified = status();
        missing_unified.as_object_mut().unwrap().remove("isUnified");
        assert_eq!(parse(missing_unified), None);

        let mut legacy_false = status();
        legacy_false.as_object_mut().unwrap().remove("includedLimitZero");
        legacy_false["hasNonZeroIncludedLimit"] = json!(false);
        assert_eq!(parse(legacy_false), None);

        let mut legacy_malformed = status();
        legacy_malformed.as_object_mut().unwrap().remove("includedLimitZero");
        legacy_malformed["hasNonZeroIncludedLimit"] = json!("true");
        assert_eq!(parse(legacy_malformed), None);

        let mut no_flags = status();
        no_flags.as_object_mut().unwrap().remove("includedLimitZero");
        no_flags.as_object_mut().unwrap().remove("hasNonZeroIncludedLimit");
        assert_eq!(parse(no_flags), None);
    }

    #[test]
    fn validates_percent_number_and_reset_window_bounds() {
        for usage in [json!(-0.1), json!(100.1), json!("50"), json!(null)] {
            let mut case = status();
            case["usagePercent"] = usage;
            assert_eq!(parse(case), None);
        }

        for reset in [
            NOW_MS,
            NOW_MS - 1,
            NOW_MS + MAX_RESET_AHEAD_MS + 1,
        ] {
            let mut case = status();
            case["nextResetTimestampUtc"] = json!(timestamp(reset));
            assert_eq!(parse(case), None);
        }
        for reset in [NOW_MS + 1, NOW_MS + MAX_RESET_AHEAD_MS] {
            let mut case = status();
            case["nextResetTimestampUtc"] = json!(timestamp(reset));
            assert_eq!(parse(case).unwrap().reset_at, reset);
        }

        let mut invalid_timestamp = status();
        invalid_timestamp["nextResetTimestampUtc"] = json!("not-a-date");
        assert_eq!(parse(invalid_timestamp), None);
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

        let timed_out = fetch_with("cookie", |_| None, || panic!("clock must not run"));
        assert_eq!(timed_out, None);
    }

    #[test]
    fn bounded_reader_rejects_oversized_and_timed_out_bodies() {
        assert_eq!(read_bounded(&b"ok"[..]), Some(b"ok".to_vec()));
        assert_eq!(read_bounded(io::repeat(b' ')), None);

        struct TimedOut;
        impl Read for TimedOut {
            fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::new(io::ErrorKind::TimedOut, "timeout"))
            }
        }
        assert_eq!(read_bounded(TimedOut), None);
    }
}
