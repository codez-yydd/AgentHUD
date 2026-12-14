//! Shared by the main quota card, saved accounts and translation. Never
//! refresh a CLI-owned token here. Only a single web login waits on its HTTP
//! request, and the provider file is unlocked throughout the network call.
use super::{
    build_kimi_agent, circuit_after_refresh, circuit_before_refresh, credential_fingerprint,
    endpoints_for_region, saved_grant_rejected, token_usable, RefreshCircuitState, RefreshOutcome,
    KIMI_OAUTH_CLIENT_ID,
};
use crate::login_cache::{digest, Key};
use crate::provider_credentials::{
    current_kimi_secret, rotate_kimi_secret, CredentialQuerySnapshot,
};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

#[derive(Clone, Debug, PartialEq)]
pub(super) enum CredentialTokenFailure {
    Rejected,
    Network(String),
}
use CredentialTokenFailure::{Network, Rejected};

#[derive(Deserialize)]
struct Response {
    access_token: String,
    expires_in: Option<i64>,
    refresh_token: Option<String>,
}

pub(crate) struct Access {
    token: Zeroizing<String>,
    expires_ms: i64,
}

impl Access {
    /// First sign-in can still succeed with only a refresh token. Use the
    /// optional bearer only when the response establishes its lifetime.
    pub(crate) fn from_device_response(value: &serde_json::Value, now: i64) -> Option<Self> {
        let token = value["access_token"].as_str()?.trim();
        if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return None;
        }
        if let Some(kind) = value.get("token_type") {
            if !kind.as_str()?.eq_ignore_ascii_case("bearer") {
                return None;
            }
        }
        let lifetime = &value["expires_in"];
        let seconds = lifetime
            .as_i64()
            .or_else(|| lifetime.as_str()?.parse::<i64>().ok())?;
        let expires_ms = now.checked_add(seconds.checked_mul(1000)?)?;
        token_usable(expires_ms, now).then(|| Self {
            token: Zeroizing::new(token.to_owned()),
            expires_ms,
        })
    }

    pub(crate) fn cache_for_login(self, login: Key) {
        self.seed(&SESSIONS, login);
    }

    fn seed(self, sessions: &Sessions, login: Key) {
        // Called while the vault is locked. Never lock an existing session
        // here or overwrite a newer bearer or a pending rotation.
        sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(login)
            .or_insert_with(|| {
                Arc::new(Mutex::new(Session {
                    access: Some(self),
                    ..Session::default()
                }))
            });
    }
}

struct Grant {
    access: Access,
    replacement: Option<Zeroizing<String>>,
}

impl Response {
    fn grant(self, now: i64) -> Result<Grant, CredentialTokenFailure> {
        let seconds = self.expires_in.unwrap_or(900);
        let token = self.access_token.trim();
        if token.is_empty() || seconds <= 0 {
            return Err(Network("Kimi 续期响应无效".into()));
        }
        Ok(Grant {
            access: Access {
                token: Zeroizing::new(token.to_owned()),
                expires_ms: now.saturating_add(seconds.saturating_mul(1000)),
            },
            replacement: self
                .refresh_token
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .map(Zeroizing::new),
        })
    }
}

fn exchange(host: &str, secret: &str) -> Result<Grant, CredentialTokenFailure> {
    let response = build_kimi_agent()
        .post(&format!("{host}/api/oauth/token"))
        .send_form(&[
            ("client_id", KIMI_OAUTH_CLIENT_ID),
            ("grant_type", "refresh_token"),
            ("refresh_token", secret),
        ]);
    match response {
        Ok(resp) => resp
            .into_json::<Response>()
            .map_err(|_| Network("Kimi 续期响应解析失败".into()))?
            .grant(chrono::Utc::now().timestamp_millis()),
        Err(ureq::Error::Status(status, resp)) => {
            let body = if status == 400 {
                resp.into_string().unwrap_or_default()
            } else {
                String::new()
            };
            Err(if saved_grant_rejected(status, &body) {
                Rejected
            } else {
                Network(format!("刷新登录凭证失败（HTTP {status}）"))
            })
        }
        Err(_) => Err(Network("Kimi 续期网络请求失败，请稍后重试".into())),
    }
}

#[derive(Default)]
struct Session {
    access: Option<Access>,
    // A failed disk write must be retried before the next exchange. The
    // server may already have invalidated the token stored on disk.
    pending: Option<(Key, Grant)>,
    failure: Option<(Instant, CredentialTokenFailure)>,
    circuit: RefreshCircuitState,
}

impl Session {
    fn resolve(
        &mut self,
        current: impl FnOnce() -> Result<String, String>,
        refresh: impl FnOnce(&str) -> Result<Grant, CredentialTokenFailure>,
        save: impl Fn(&str, &str) -> Result<(), String>,
    ) -> Result<String, CredentialTokenFailure> {
        // Re-read after waiting: another request may have already rotated
        // the token or the user may have removed this login.
        let mut secret = Zeroizing::new(current().map_err(Network)?);
        if let Some((expected, grant)) = &self.pending {
            if let Some(next) = &grant.replacement {
                if secret.as_str() != next.as_str() {
                    if digest(&[&secret]) != *expected {
                        self.pending = None;
                        return Err(Network("Kimi 登录已变更，请重新查询".into()));
                    }
                    save(&secret, next).map_err(Network)?;
                    secret = next.clone();
                }
            }
            self.access = self.pending.take().map(|(_, grant)| grant.access);
        }
        let now = chrono::Utc::now().timestamp_millis();
        if let Some(access) = &self.access {
            if token_usable(access.expires_ms, now) {
                return Ok(access.token.to_string());
            }
        }
        if let Some((when, failure)) = &self.failure {
            if when.elapsed() < Duration::from_secs(15) {
                return Err(failure.clone());
            }
        }
        let fingerprint = credential_fingerprint(&secret);
        let (circuit, skip) = circuit_before_refresh(self.circuit, fingerprint);
        self.circuit = circuit;
        if skip {
            return Err(Rejected);
        }
        self.access = None;
        let grant = refresh(&secret).map_err(|failure| {
            let outcome = match failure {
                Rejected => RefreshOutcome::RequiresRelogin,
                Network(_) => RefreshOutcome::NetworkFailure,
            };
            self.circuit = circuit_after_refresh(self.circuit, fingerprint, outcome).0;
            self.failure = Some((Instant::now(), failure.clone()));
            failure
        })?;
        self.circuit = circuit_after_refresh(self.circuit, fingerprint, RefreshOutcome::Success).0;
        self.failure = None;

        // Even a non-rotating response must still belong to this login.
        let next = grant.replacement.as_deref().unwrap_or(&secret);
        if let Err(message) = save(&secret, next) {
            if next != &*secret {
                self.pending = Some((digest(&[&secret]), grant));
            }
            return Err(Network(message));
        }
        let token = grant.access.token.to_string();
        self.access = Some(grant.access);
        Ok(token)
    }

    fn invalidate(&mut self, rejected: &str) {
        // A late 401 for the previous bearer cannot evict a newer one.
        if self
            .access
            .as_ref()
            .is_some_and(|a| a.token.as_str() == rejected)
        {
            self.access = None;
        }
    }
}

type Sessions = Mutex<HashMap<Key, Arc<Mutex<Session>>>>;
static SESSIONS: LazyLock<Sessions> = LazyLock::new(Default::default);

// User edits hold the vault lock. Drop obsolete entries without acquiring
// a session lock: a renewal may be waiting to recheck the same file.
pub(crate) fn retain_web_logins(active: &HashSet<Key>) {
    SESSIONS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|key, _| active.contains(key));
}

fn key(cred: &CredentialQuerySnapshot) -> Key {
    crate::provider_credentials::kimi_key(
        &cred.id,
        &cred.kind,
        cred.region.as_deref(),
        &cred.secret,
        cred.auth_period.as_deref(),
    )
}

pub(super) fn resolve_credential_token(
    cred: &CredentialQuerySnapshot,
) -> Result<String, CredentialTokenFailure> {
    if cred.secret.trim().is_empty() {
        return Err(Network("凭证内容为空".into()));
    }
    if cred.kind == "apiKey" {
        return Ok(cred.secret.trim().to_string());
    }
    if cred.kind != "token" || cred.auth_period.is_none() {
        return Err(Network("Kimi 登录凭证不可用，请重新查询".into()));
    }
    let host = endpoints_for_region(cred.region.as_deref().unwrap_or("")).oauth_host;
    resolve_with(
        &SESSIONS,
        key(cred),
        || current_kimi_secret(cred),
        |secret| exchange(host, secret),
        |old, new| rotate_kimi_secret(cred, old, new),
    )
}

fn resolve_with(
    sessions: &Sessions,
    login: Key,
    current: impl FnOnce() -> Result<String, String>,
    refresh: impl FnOnce(&str) -> Result<Grant, CredentialTokenFailure>,
    save: impl Fn(&str, &str) -> Result<(), String>,
) -> Result<String, CredentialTokenFailure> {
    let slot = sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(login)
        .or_default()
        .clone();
    let mut session = slot.lock().unwrap_or_else(|e| e.into_inner());
    session.resolve(current, refresh, save)
}

pub(super) fn invalidate(cred: &CredentialQuerySnapshot, token: &str) {
    let slot = SESSIONS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key(cred))
        .cloned();
    if let Some(slot) = slot {
        slot.lock()
            .unwrap_or_else(|e| e.into_inner())
            .invalidate(token);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Barrier,
    };

    fn grant(access: &str, replacement: Option<&str>) -> Grant {
        Response {
            access_token: access.into(),
            expires_in: Some(900),
            refresh_token: replacement.map(str::to_owned),
        }
        .grant(chrono::Utc::now().timestamp_millis())
        .unwrap()
    }

    #[test]
    fn initial_access_requires_a_usable_bearer_with_known_expiry() {
        use serde_json::json;
        let now = 123_456;
        let mut response =
            json!({"access_token":"  first  ","token_type":"Bearer","expires_in":"61"});
        let access = Access::from_device_response(&response, now).unwrap();
        assert_eq!(access.token.as_str(), "first");
        assert_eq!(access.expires_ms, now + 61_000);
        for invalid in [
            json!(60),
            json!(0),
            json!(-1),
            json!(null),
            json!("bad"),
            json!(i64::MAX),
        ] {
            response["expires_in"] = invalid;
            assert!(Access::from_device_response(&response, now).is_none());
        }
        response["expires_in"] = json!(900);
        response["token_type"] = json!("other");
        assert!(Access::from_device_response(&response, now).is_none());
        response["token_type"] = json!("bearer");
        for invalid in ["", "  ", "bad token", "bad\r\nheader"] {
            response["access_token"] = json!(invalid);
            assert!(Access::from_device_response(&response, now).is_none());
        }
        assert!(Access::from_device_response(&json!({"access_token":"test"}), now).is_none());
    }

    #[test]
    fn initial_bearer_is_shared_only_for_the_saved_login_until_invalidation() {
        let sessions = Sessions::default();
        let login = |region: &str, period: &str| {
            crate::provider_credentials::kimi_key(
                "one",
                "token",
                Some(region),
                "refresh",
                Some(period),
            )
        };
        let key = login("global", "first");
        let now = chrono::Utc::now().timestamp_millis();
        for token in ["initial", "late"] {
            Access::from_device_response(
                &serde_json::json!({"access_token":token,"expires_in":900}),
                now,
            )
            .unwrap()
            .seed(&sessions, key);
        }
        for _ in 0..3 {
            let token = resolve_with(
                &sessions,
                key,
                || Ok("refresh".into()),
                |_| panic!("premature renewal"),
                |_, _| panic!("unexpected write"),
            )
            .unwrap();
            assert_eq!(token, "initial");
        }
        let removed = resolve_with(
            &sessions,
            key,
            || Err("removed".into()),
            |_| panic!("deleted login"),
            |_, _| panic!("unexpected write"),
        );
        assert_eq!(removed, Err(Network("removed".into())));
        for other in [login("cn", "first"), login("global", "second")] {
            let token = resolve_with(
                &sessions,
                other,
                || Ok("other".into()),
                |_| Ok(grant("other-access", None)),
                |_, _| Ok(()),
            )
            .unwrap();
            assert_eq!(token, "other-access");
        }
        let slot = sessions.lock().unwrap()[&key].clone();
        slot.lock().unwrap().invalidate("initial");
        let next = resolve_with(
            &sessions,
            key,
            || Ok("refresh".into()),
            |_| Ok(grant("renewed", Some("rotated"))),
            |old, new| {
                assert_eq!((old, new), ("refresh", "rotated"));
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(next, "renewed");
    }

    #[test]
    fn six_callers_share_one_exchange_and_the_successor_is_used_next() {
        let sessions = Sessions::default();
        let secret = Mutex::new(String::from("first"));
        let exchanges = AtomicUsize::new(0);
        let start = Barrier::new(6);
        let login = [7; 32];
        std::thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| {
                    start.wait();
                    let token = resolve_with(
                        &sessions,
                        login,
                        || Ok(secret.lock().unwrap().clone()),
                        |old| {
                            assert_eq!(old, "first");
                            assert_eq!(exchanges.fetch_add(1, Ordering::SeqCst), 0);
                            Ok(grant("access-1", Some("second")))
                        },
                        |old, next| {
                            let mut stored = secret.lock().unwrap();
                            assert_eq!(old, stored.as_str());
                            *stored = next.into();
                            Ok(())
                        },
                    )
                    .unwrap();
                    assert_eq!(token, "access-1");
                });
            }
        });
        assert_eq!(exchanges.load(Ordering::SeqCst), 1);
        let slot = sessions.lock().unwrap()[&login].clone();
        slot.lock().unwrap().invalidate("access-1");
        let token = resolve_with(
            &sessions,
            login,
            || Ok(secret.lock().unwrap().clone()),
            |old| {
                assert_eq!(old, "second");
                Ok(grant("access-2", None))
            },
            |old, next| {
                assert_eq!(old, next);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(token, "access-2");
        let mut session = slot.lock().unwrap();
        session.invalidate("access-1");
        assert!(session.access.is_some());
    }

    #[test]
    fn a_failed_save_retries_the_write_without_replaying_the_spent_grant() {
        let mut session = Session::default();
        let first = || Ok("first".to_owned());
        let result = session.resolve(
            first,
            |_| Ok(grant("bearer", Some("second"))),
            |_, _| Err("store unavailable".into()),
        );
        assert_eq!(result, Err(Network("store unavailable".into())));
        assert!(session.access.is_none());
        let token = session
            .resolve(
                first,
                |_| panic!("spent grant reused"),
                |old, next| {
                    assert_eq!((old, next), ("first", "second"));
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(token, "bearer");
        assert!(session.pending.is_none());
    }

    #[test]
    fn removed_or_replaced_login_cannot_receive_a_delayed_token() {
        let mut session = Session::default();
        let result = session.resolve(
            || Ok("first".into()),
            |_| Ok(grant("late", Some("next"))),
            |_, _| Err("changed".into()),
        );
        assert!(result.is_err());
        let never = |_: &str| -> Result<Grant, CredentialTokenFailure> { panic!("stale exchange") };
        assert!(session
            .resolve(
                || Err("deleted".into()),
                never,
                |_, _| panic!("restored deleted entry")
            )
            .is_err());
        assert!(session
            .resolve(
                || Ok("replacement".into()),
                |_| panic!("stale exchange"),
                |_, _| panic!("overwrote replacement")
            )
            .is_err());
        assert!(session.access.is_none() && session.pending.is_none());
    }

    #[test]
    fn rejection_is_shared_and_other_logins_are_independent() {
        let sessions = Sessions::default();
        let read = || Ok("original".into());
        let result = resolve_with(
            &sessions,
            [1; 32],
            read,
            |_| {
                let other = resolve_with(
                    &sessions,
                    [2; 32],
                    read,
                    |_| Ok(grant("different", None)),
                    |_, _| Ok(()),
                )
                .unwrap();
                assert_eq!(other, "different");
                Err(Rejected)
            },
            |_, _| panic!("no save"),
        );
        assert_eq!(result, Err(Rejected));
        assert_eq!(
            resolve_with(
                &sessions,
                [1; 32],
                read,
                |_| panic!("duplicate refresh"),
                |_, _| panic!("no save")
            ),
            result
        );
    }

    #[test]
    fn missing_or_empty_replacement_does_not_erase_the_saved_secret() {
        for raw in [
            r#"{"access_token":"access"}"#,
            r#"{"access_token":"access","refresh_token":null}"#,
            r#"{"access_token":"access","refresh_token":"  "}"#,
        ] {
            let reply: Response = serde_json::from_str(raw).unwrap();
            assert!(reply.grant(10).unwrap().replacement.is_none());
        }
        for raw in [
            r#"{"access_token":" ","refresh_token":"discard"}"#,
            r#"{"access_token":"access","expires_in":0,"refresh_token":"discard"}"#,
        ] {
            let reply: Response = serde_json::from_str(raw).unwrap();
            assert!(reply.grant(10).is_err());
        }
        let key = CredentialQuerySnapshot {
            auth_period: None,
            kind: "apiKey".into(),
            id: "one".into(),
            secret: " demo ".into(),
            label: "test".into(),
            region: None,
        };
        assert_eq!(resolve_credential_token(&key).unwrap(), "demo");
    }
}
