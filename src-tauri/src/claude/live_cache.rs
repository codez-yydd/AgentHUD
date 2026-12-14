use super::{ClaudeAuth, ClaudeRateLimits, ClaudeUsageFailure};
use crate::login_cache::{Key, Login};
use sha2::{Digest, Sha256};

pub(super) type LiveCache = crate::login_cache::LiveCache<ClaudeAuth>;

impl Login for ClaudeAuth {
    type Limits = ClaudeRateLimits;
    type Error = ClaudeUsageFailure;

    fn key(&self) -> Key {
        let mut hash = Sha256::new();
        hash.update(self.access_token.as_bytes());
        hash.update([0]);
        hash.update(self.plan_label.as_deref().unwrap_or_default().as_bytes());
        hash.finalize().into()
    }
    fn changed() -> Self::Error {
        ClaudeUsageFailure::Other("Claude 登录已变更，请刷新额度".into())
    }
    fn rejected(error: &Self::Error) -> bool {
        matches!(
            error,
            ClaudeUsageFailure::TokenRejected | ClaudeUsageFailure::MissingOAuth(_)
        )
    }
    fn plan(&self, _: &Self::Limits) -> Option<String> {
        self.plan_label.clone()
    }
    fn bind(&self, row: &mut Self::Limits, period: String) {
        row.login_period = Some(period);
        row.plan_type = self.plan_label.clone();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    type ResultSet = Result<Option<ClaudeRateLimits>, ClaudeUsageFailure>;

    fn auth(id: &str) -> Result<ClaudeAuth, ClaudeUsageFailure> {
        Ok(ClaudeAuth {
            access_token: id.into(),
            plan_label: Some("pro".into()),
        })
    }

    fn reading(pct: f64) -> ResultSet {
        Ok(Some(ClaudeRateLimits {
            primary_pct: Some(pct),
            ..Default::default()
        }))
    }

    #[test]
    fn only_uninterrupted_logins_share_a_history_period() {
        let cache = LiveCache::default();
        let query = |login| {
            let (result, fresh) = cache.get(|| auth(login), |_| reading(10.)).unwrap();
            let limits = result.unwrap();
            let id = limits.login_period.unwrap();
            assert_eq!(cache.period().as_deref(), Some(id.as_str()));
            assert!(uuid::Uuid::parse_str(&id).is_ok());
            (id, fresh)
        };
        let first = query("a");
        assert!(first.1);
        assert_eq!(query("a"), (first.0.clone(), false));
        cache.expire();
        assert_eq!(query("a"), first);
        let other = query("b");
        let returned = query("a");
        assert_ne!(first.0, other.0);
        assert_ne!(first.0, returned.0);
        assert!(cache
            .get(
                || Err(ClaudeUsageFailure::MissingOAuth("none".into())),
                |_| panic!()
            )
            .is_err());
        assert!(cache.period().is_none());
        assert_ne!(query("a").0, returned.0);
        assert_ne!(
            LiveCache::default()
                .get(|| auth("a"), |_| reading(10.))
                .unwrap()
                .0
                .unwrap()
                .login_period,
            cache.period()
        );
    }

    #[test]
    fn rejected_token_closes_the_period_but_transient_failure_preserves_it() {
        let cache = LiveCache::default();
        cache.get(|| auth("a"), |_| reading(10.)).unwrap();
        let period = cache.period();
        cache.expire();
        assert!(cache
            .get(
                || auth("a"),
                |_| Err(ClaudeUsageFailure::Other("network".into()))
            )
            .is_err());
        assert_eq!(cache.period(), period);
        cache.expire();
        assert!(cache
            .get(|| auth("a"), |_| Err(ClaudeUsageFailure::TokenRejected))
            .is_err());
        assert!(cache.period().is_none());
    }

    #[test]
    fn cache_isolates_success_failure_logout_and_plan_changes() {
        let cache = LiveCache::default();
        let first = cache.get(|| auth("one"), |_| reading(10.)).unwrap();
        assert!(first.1);
        let first_period = cache.period().unwrap();
        let upgraded = cache
            .get(
                || {
                    let mut a = auth("one")?;
                    a.plan_label = Some("max".into());
                    Ok(a)
                },
                |_| reading(15.),
            )
            .unwrap();
        assert!(upgraded.1);
        assert_ne!(cache.period().unwrap(), first_period);
        assert_eq!(upgraded.0.unwrap().plan_type.as_deref(), Some("max"));
        assert!(cache
            .get(
                || Err(ClaudeUsageFailure::MissingOAuth("missing".into())),
                |_| panic!()
            )
            .is_err());
        assert!(cache.period().is_none());
        assert!(matches!(
            cache.get(|| auth("two"), |_| Err(ClaudeUsageFailure::TokenRejected)),
            Err(ClaudeUsageFailure::TokenRejected)
        ));
        assert!(matches!(
            cache.get(|| auth("two"), |_| panic!("expected cached failure")),
            Err(ClaudeUsageFailure::TokenRejected)
        ));
        let next = cache.get(|| auth("three"), |_| reading(20.)).unwrap();
        assert_eq!(next.0.unwrap().primary_pct, Some(20.));
        assert!(next.1);
    }

    #[test]
    fn a_changed_login_discards_late_responses_even_if_the_new_request_finished_first() {
        let cache = LiveCache::default();
        let current = Cell::new("one");
        let old = cache.get(
            || auth(current.get()),
            |_| {
                current.set("two");
                cache.get(|| auth("two"), |_| reading(30.)).unwrap();
                reading(90.)
            },
        );
        assert!(old.is_err());
        let hit = cache
            .get(
                || auth("two"),
                |_| panic!("late response replaced new cache"),
            )
            .unwrap();
        assert_eq!(hit.0.unwrap().primary_pct, Some(30.));
        assert!(!hit.1);
    }

    #[test]
    fn change_during_http_rejects_result_without_another_caller() {
        let cache = LiveCache::default();
        let current = Cell::new("one");
        let result = cache.get(
            || auth(current.get()),
            |_| {
                current.set("two");
                reading(10.)
            },
        );
        assert!(result.is_err());
        assert!(cache.get(|| auth("two"), |_| reading(40.)).unwrap().1);
    }

    #[test]
    fn concurrent_queries_share_one_http_result_and_one_fresh_sample() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Barrier,
        };
        let cache = LiveCache::default();
        let calls = AtomicUsize::new(0);
        let start = Barrier::new(4);
        std::thread::scope(|scope| {
            let tasks: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        start.wait();
                        cache
                            .get(
                                || auth("same"),
                                |_| {
                                    calls.fetch_add(1, Ordering::SeqCst);
                                    reading(91.)
                                },
                            )
                            .unwrap()
                    })
                })
                .collect();
            let mut fresh = 0;
            for task in tasks {
                let (limits, sampled) = task.join().unwrap();
                assert_eq!(limits.unwrap().primary_pct, Some(91.));
                fresh += usize::from(sampled);
            }
            assert_eq!(fresh, 1);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
        });
    }
}
