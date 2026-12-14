//! A credential fingerprint is only a short-lived cache key. Never persist it
//! or use it to assign local transcripts to an account.
use super::{ClaudeAuth, ClaudeRateLimits, ClaudeUsageFailure};
use sha2::{Digest, Sha256};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

type ResultSet = Result<Option<ClaudeRateLimits>, ClaudeUsageFailure>;
type Key = [u8; 32];

fn key(auth: &ClaudeAuth) -> Key {
    Sha256::digest(auth.access_token.as_bytes()).into()
}

struct Entry {
    key: Key,
    at: Instant,
    value: ResultSet,
}

#[derive(Default)]
struct State {
    cached: Option<Entry>,
    in_flight: Option<(Key, u64)>,
    next: u64,
}

#[derive(Default)]
pub(super) struct LiveCache {
    state: Mutex<State>,
    wake: Condvar,
}

impl LiveCache {
    pub(super) fn get(
        &self,
        load: impl Fn() -> Result<ClaudeAuth, ClaudeUsageFailure>,
        fetch: impl Fn(&ClaudeAuth) -> ResultSet,
    ) -> Result<(Option<ClaudeRateLimits>, bool), ClaudeUsageFailure> {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let auth = load()?;
            let id = key(&auth);
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = &state.cached {
                let ttl = if entry.value.is_ok() { 60 } else { 15 };
                if entry.key == id && entry.at.elapsed() < Duration::from_secs(ttl) {
                    return with_plan(entry.value.clone(), auth, false);
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            // After a timeout the replacement gets a new ticket. A hung
            // caller cannot leave this login permanently blocked.
            if !remaining.is_zero() && state.in_flight.is_some_and(|(active, _)| active == id) {
                let waited = self
                    .wake
                    .wait_timeout(state, remaining)
                    .unwrap_or_else(|e| e.into_inner());
                drop(waited);
                // The active login may have changed while this caller waited.
                continue;
            }
            state.cached = None;
            state.next = state.next.wrapping_add(1);
            let ticket = (id, state.next);
            state.in_flight = Some(ticket);
            drop(state);

            let value = fetch(&auth);
            // Check again even for a rejected token. A late response cannot
            // replace the new login's cached success or its in-flight request.
            let current = load();
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let owns_request = state.in_flight == Some(ticket);
            if owns_request {
                state.in_flight = None;
            }
            self.wake.notify_all();
            let current = current?;
            if !owns_request || key(&current) != id {
                return Err(ClaudeUsageFailure::Other(
                    "Claude 登录已变更，请刷新额度".into(),
                ));
            }
            state.cached = Some(Entry {
                key: id,
                at: Instant::now(),
                value: value.clone(),
            });
            return with_plan(value, current, true);
        }
    }
}

fn with_plan(
    value: ResultSet,
    auth: ClaudeAuth,
    fresh: bool,
) -> Result<(Option<ClaudeRateLimits>, bool), ClaudeUsageFailure> {
    value.map(|mut limits| {
        if let Some(row) = &mut limits {
            row.plan_type = auth.plan_label;
        }
        (limits, fresh)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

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
    fn cache_isolates_success_failure_logout_and_plan_changes() {
        let cache = LiveCache::default();
        let first = cache.get(|| auth("one"), |_| reading(10.)).unwrap();
        assert!(first.1);
        let cached = cache
            .get(
                || {
                    let mut a = auth("one")?;
                    a.plan_label = Some("max".into());
                    Ok(a)
                },
                |_| panic!("expected cache hit"),
            )
            .unwrap();
        assert!(!cached.1);
        assert_eq!(cached.0.unwrap().plan_type.as_deref(), Some("max"));
        assert!(cache
            .get(
                || Err(ClaudeUsageFailure::MissingOAuth("missing".into())),
                |_| panic!()
            )
            .is_err());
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
