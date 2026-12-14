//! One subscription lookup per login across concurrent date-range requests.
use super::*;
use crate::login_cache::{digest, Key, LiveCache, Login};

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
    pub auth: AuthMe,
    pub summary: UsageSummary,
    pub period: String,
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
                    .and_then(|u| u.plan.as_ref()?.enabled)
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
    CACHE.get().and_then(LiveCache::period)
}

pub(super) fn subscription() -> Result<(Subscription, String), String> {
    let (result, _) = CACHE.get_or_init(Default::default).get(load, |session| {
        let summary = fetch_usage_summary(&session.cookie)?;
        let auth = fetch_auth_me(&session.cookie).unwrap_or_default();
        Ok(Some(Subscription {
            key: session.key,
            summary,
            auth,
            period: String::new(),
        }))
    })?;
    let info = result.ok_or_else(Session::changed)?;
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
                        Ok(Some(Subscription {
                            key: s.key,
                            period: String::new(),
                            auth: Default::default(),
                            summary: UsageSummary {
                                membership_type: Some(membership.into()),
                                ..Default::default()
                            },
                        }))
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
}
