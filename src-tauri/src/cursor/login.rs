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
