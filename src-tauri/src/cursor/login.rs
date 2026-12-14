//! One subscription lookup per login across concurrent date-range requests.
use super::*;
use crate::login_cache::{digest, Key, LiveCache, Login};
use std::sync::Arc;

struct Session {
    cookie: String,
    key: Key,
}

fn load() -> Result<Session, String> {
    let cfg = load_cursor_config()?;
    let cookie = resolve_cookie(&cfg)?;
    Ok(Session {
        key: digest(&[&cfg.cookie_source, &cookie]),
        cookie,
    })
}

#[derive(Clone)]
pub(super) struct Subscription {
    key: Key,
    // All ranges using the same live reading share one optional profile request.
    auth: Arc<OnceLock<AuthMe>>,
    pub observed_at: i64,
    pub summary: UsageSummary,
    pub period: String,
}

impl Subscription {
    fn new_at(key: Key, summary: UsageSummary, observed_at: i64) -> Self {
        Self {
            key,
            auth: Default::default(),
            observed_at,
            summary,
            period: String::new(),
        }
    }

    fn weekly_active_at(&self, now_ms: i64) -> bool {
        self.summary
            .weekly
            .as_ref()
            .is_some_and(|weekly| weekly.is_active(now_ms))
    }

    fn weekly_mode_changed(&self, now_ms: i64) -> bool {
        self.weekly_active_at(self.observed_at) != self.weekly_active_at(now_ms)
    }

    pub(super) fn profile(&self, fetch: impl FnOnce() -> Result<AuthMe, String>) -> AuthMe {
        self.auth
            .get_or_init(|| fetch().unwrap_or_default())
            .clone()
    }
}

impl Login for Session {
    type Limits = Subscription;
    type Error = String;
    fn key(&self) -> Key {
        self.key
    }
    fn changed() -> String {
        "Cursor 登录已变更，请刷新额度".into()
    }
    fn rejected(error: &String) -> bool {
        error.contains("HTTP 401") || error.contains("HTTP 403")
    }
    fn plan(&self, info: &Subscription) -> Option<String> {
        Some(format!(
            "{:?}",
            (
                &info.summary.membership_type,
                info.summary
                    .individual_usage
                    .as_ref()
                    .and_then(|u| u.plan.as_ref()?.enabled),
                info.weekly_active_at(info.observed_at),
            )
        ))
    }
    fn bind(&self, info: &mut Subscription, period: String) {
        info.period = period;
    }
}

// Usage-only reads must not create or renew a subscription history period.
// Give the UI only a random change marker, never the key or the account name.
#[derive(Default)]
struct UsageLogin(Option<(Key, String)>);

impl UsageLogin {
    fn observe(&mut self, key: Option<Key>) -> Option<String> {
        if self.0.as_ref().map(|(current, _)| *current) != key {
            self.0 = key.map(|id| (id, uuid::Uuid::new_v4().to_string()));
        }
        self.0.as_ref().map(|(_, marker)| marker.clone())
    }
}

static USAGE_LOGIN: Mutex<UsageLogin> = Mutex::new(UsageLogin(None));

fn observe(key: Option<Key>) -> Option<String> {
    USAGE_LOGIN
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .observe(key)
}

pub(crate) fn usage_period() -> Option<String> {
    observe(load().ok().map(|session| session.key))
}

fn verified_read<T>(
    load_session: impl Fn() -> Result<Session, String>,
    marker: impl Fn(Option<Key>) -> Option<String>,
    read: impl FnOnce(&str) -> Result<T, String>,
) -> Result<T, String> {
    let login = load_session();
    let initial = marker(login.as_ref().ok().map(|s| s.key));
    let result = read(&login?.cookie);
    let current = marker(load_session().ok().map(|s| s.key));
    if initial.is_none() || initial != current {
        return Err("Cursor 登录已变更，请刷新用量".into());
    }
    result
}

pub(super) fn with_event_login<T>(
    read: impl FnOnce(&str) -> Result<T, String>,
) -> Result<T, String> {
    verified_read(load, observe, read)
}

static CACHE: OnceLock<LiveCache<Session>> = OnceLock::new();

pub(crate) fn current_period() -> Option<String> {
    CACHE.get()?.checked_period(load)
}

fn read_summary(
    cache: &LiveCache<Session>,
    read: impl Fn() -> Result<Session, String>,
    query: impl Fn(&str) -> Result<UsageSummary, String>,
) -> Result<Subscription, String> {
    read_summary_with_clock(cache, read, query, || Local::now().timestamp_millis())
}

fn read_summary_with_clock(
    cache: &LiveCache<Session>,
    read: impl Fn() -> Result<Session, String>,
    query: impl Fn(&str) -> Result<UsageSummary, String>,
    now_ms: impl Fn() -> i64,
) -> Result<Subscription, String> {
    let mut retried = false;
    loop {
        let (result, _) = cache.get(&read, |session| {
            Ok(Some(Subscription::new_at(
                session.key,
                query(&session.cookie)?,
                now_ms(),
            )))
        })?;
        let info = result.ok_or_else(Session::changed)?;
        if retried || !info.weekly_mode_changed(now_ms()) {
            return Ok(info);
        }
        cache.invalidate_period(&info.period);
        retried = true;
    }
}

pub(super) fn subscription() -> Result<(Subscription, String), String> {
    let info = read_summary(
        CACHE.get_or_init(Default::default),
        load,
        fetch_usage_summary,
    )?;
    let cookie = verify(&info)?;
    Ok((info, cookie))
}

// Event pagination may finish long after the subscription request.
pub(super) fn verify(info: &Subscription) -> Result<String, String> {
    let cache = CACHE.get_or_init(Default::default);
    match load() {
        Ok(s) if s.key == info.key && cache.period().as_ref() == Some(&info.period) => Ok(s.cookie),
        _ => {
            cache.invalidate_period(&info.period);
            Err(Session::changed())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(key: u8) -> Result<Session, String> {
        Ok(Session {
            key: [key; 32],
            cookie: "mock".into(),
        })
    }

    #[test]
    fn plan_only_reads_share_a_summary_without_fetching_a_profile() {
        let cache = LiveCache::<Session>::default();
        let plan = read_summary(&cache, || session(1), |_| Ok(UsageSummary::default())).unwrap();
        assert!(plan.auth.get().is_none());
        let full = read_summary(&cache, || session(1), |_| panic!("duplicate summary")).unwrap();
        assert_eq!(plan.observed_at, full.observed_at);
        assert_eq!(plan.period, full.period);
        assert!(full.auth.get().is_none());
        let profile = full.profile(|| {
            Ok(AuthMe {
                name: Some("Example".into()),
                ..Default::default()
            })
        });
        assert_eq!(profile.name.as_deref(), Some("Example"));
        assert_eq!(
            plan.profile(|| panic!("duplicate profile")).name,
            profile.name
        );
        let other = read_summary(&cache, || session(2), |_| Ok(UsageSummary::default())).unwrap();
        assert_ne!(other.period, plan.period);
        assert!(other.auth.get().is_none());
        assert!(other.profile(|| Err("offline".into())).name.is_none());
        assert_eq!(cache.period(), Some(other.period));
    }

    #[test]
    fn local_checks_retire_history_after_switch_or_logout_without_a_new_query() {
        let cache = LiveCache::<Session>::default();
        assert!(cache.checked_period(|| panic!("no prior reading")).is_none());
        let read = || read_summary(&cache, || session(1), |_| Ok(UsageSummary::default())).unwrap();
        let first = read().period;
        assert_eq!(cache.checked_period(|| session(1)), Some(first.clone()));
        assert_eq!(cache.checked_period(|| session(2)), None);
        assert!(cache.period().is_none());
        let second = read().period;
        assert_ne!(first, second);
        assert_eq!(cache.checked_period(|| Err("signed out".into())), None);
        assert_ne!(read().period, second);
        // An older check cannot retire the other account's successful refresh.
        assert_eq!(
            cache.checked_period(|| {
                read_summary(&cache, || session(2), |_| Ok(UsageSummary::default())).unwrap();
                session(1)
            }),
            None
        );
        assert!(cache.checked_period(|| session(2)).is_some());
    }

    #[test]
    fn plan_response_from_an_earlier_login_is_rejected() {
        let cache = LiveCache::<Session>::default();
        let owner = std::cell::Cell::new(1);
        let result = read_summary(
            &cache,
            || session(owner.get()),
            |_| {
                owner.set(2);
                Ok(UsageSummary::default())
            },
        );
        assert_eq!(result.err(), Some(Session::changed()));
        assert_eq!(cache.period(), None);
    }

    #[test]
    fn event_reads_recheck_login_without_a_subscription() {
        use std::cell::{Cell, RefCell};
        let current = Cell::new(Some(1u8));
        let load = || {
            current
                .get()
                .map(|id| Session {
                    key: [id; 32],
                    cookie: "mock".into(),
                })
                .ok_or_else(|| "signed out".to_string())
        };
        let periods = RefCell::new(UsageLogin::default());
        let marker = |key| periods.borrow_mut().observe(key);
        let original = marker(Some([1; 32])).unwrap();
        assert!(uuid::Uuid::parse_str(&original).is_ok());
        assert_eq!(verified_read(load, marker, |_| Ok(15)), Ok(15));
        assert_eq!(marker(Some([1; 32])), Some(original.clone()));
        for next in [Some(2), None] {
            current.set(Some(1));
            let result = verified_read(load, marker, |_| {
                current.set(next);
                Ok(15)
            });
            assert!(result.unwrap_err().contains("登录已变更"));
        }
        assert!(verified_read::<()>(load, marker, |_| panic!("no login")).is_err());
        current.set(Some(1));
        assert_ne!(marker(Some([1; 32])), Some(original));
        let switched_back = verified_read(load, marker, |_| {
            marker(Some([2; 32]));
            marker(Some([1; 32]));
            Ok(42)
        });
        assert!(switched_back.is_err());
        assert_eq!(
            verified_read::<()>(load, marker, |_| Err("offline".into())),
            Err("offline".into())
        );
    }

    #[test]
    fn a_late_events_response_cannot_invalidate_a_new_login() {
        let cache = LiveCache::<Session>::default();
        let read = |key, membership: &str| {
            cache
                .get(
                    || {
                        Ok(Session {
                            key: [key; 32],
                            cookie: "mock".into(),
                        })
                    },
                    |s| {
                        Ok(Some(Subscription::new_at(
                            s.key,
                            UsageSummary {
                                membership_type: Some(membership.into()),
                                ..Default::default()
                            },
                            Local::now().timestamp_millis(),
                        )))
                    },
                )
                .unwrap()
                .0
                .unwrap()
                .period
        };
        let original = read(1, "pro");
        assert_eq!(original, read(1, "pro"));
        cache.expire();
        let upgraded = read(1, "ultra");
        assert_ne!(original, upgraded);
        let other = read(2, "ultra");
        assert_ne!(upgraded, other);
        cache.invalidate_period(&upgraded);
        assert_eq!(cache.period(), Some(other.clone()));
        cache.invalidate_period(&other);
        assert!(cache.period().is_none());
        assert_ne!(other, read(2, "ultra"));
    }

    fn summary_with_weekly(weekly: Option<WeeklyQuota>) -> UsageSummary {
        let mut summary: UsageSummary = serde_json::from_value(serde_json::json!({
            "membershipType": "pro",
            "individualUsage": {
                "plan": { "enabled": true, "autoPercentUsed": 12.5 }
            }
        }))
        .unwrap();
        summary.weekly = weekly;
        summary
    }

    #[test]
    fn weekly_and_monthly_modes_segment_cached_login_period() {
        let cache = LiveCache::<Session>::default();
        let weekly = std::cell::Cell::new(true);
        let reset_at = Local::now().timestamp_millis() + 3_600_000;
        let read = || {
            let summary = summary_with_weekly(weekly.get().then_some(WeeklyQuota {
                used_pct: 30.0,
                reset_at,
            }));
            read_summary(&cache, || session(1), |_| Ok(summary.clone())).unwrap()
        };

        let first = read();
        assert_eq!(first.period, read().period);
        weekly.set(false);
        cache.expire();
        let monthly = read();
        assert_ne!(first.period, monthly.period);
        weekly.set(true);
        cache.expire();
        let weekly_again = read();
        assert_ne!(monthly.period, weekly_again.period);
    }

    #[test]
    fn weekly_expiry_refreshes_cached_subscription_before_mixing_history() {
        use std::cell::Cell;

        let cache = LiveCache::<Session>::default();
        let now = Cell::new(1_000i64);
        let queries = Cell::new(0);
        let read = || {
            read_summary_with_clock(
                &cache,
                || session(1),
                |_| {
                    queries.set(queries.get() + 1);
                    Ok(summary_with_weekly(
                        (now.get() < 5_000).then_some(WeeklyQuota {
                            used_pct: 40.0,
                            reset_at: 5_000,
                        }),
                    ))
                },
                || now.get(),
            )
            .unwrap()
        };

        let first = read();
        assert!(first.weekly_active_at(1_000));
        assert_eq!(queries.get(), 1);

        now.set(5_000);
        let next = read();
        assert_eq!(queries.get(), 2);
        assert_ne!(first.period, next.period);
        assert_eq!(next.summary.weekly, None);
        assert_eq!(
            next.summary
                .individual_usage
                .unwrap()
                .plan
                .unwrap()
                .auto_percent_used,
            Some(12.5)
        );
    }
}
