//! Read only the CLI's selected account. A list of known users is not a
//! selection. Neither the account digest nor the config is exposed to the UI.
use super::quota::QuotaError;
use crate::login_cache::{digest, Key};
use serde::Deserialize;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use std::sync::Mutex;

#[derive(Deserialize)]
struct User {
    host: String,
    login: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    #[serde(alias = "last_logged_in_user")]
    last_logged_in_user: User,
    #[serde(alias = "logged_in_users")]
    logged_in_users: Option<Vec<User>>,
}

pub(super) fn host(value: &str) -> String {
    let lower = value.trim().trim_end_matches('/').to_ascii_lowercase();
    lower.strip_prefix("https://").unwrap_or(&lower).to_owned()
}

pub(super) fn account(server: &str, login: &str) -> Option<Key> {
    let server = host(server);
    let login = login.trim().to_ascii_lowercase();
    if server.is_empty() || login.is_empty() {
        return None;
    }
    Some(digest(&["copilot", &server, &login]))
}

fn read(path: &Path) -> Option<Key> {
    // Config can also contain unrelated settings and credentials. Skip
    // unknown fields while deserializing instead of retaining a JSON tree.
    const MAX_BYTES: u64 = 4 * 1024 * 1024;
    let meta = path.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file).take(MAX_BYTES + 1);
    let selection: Selection = serde_json::from_reader(&mut reader).ok()?;
    if reader.limit() == 0 {
        return None;
    }
    let user = selection.last_logged_in_user;
    let selected = account(&user.host, &user.login)?;
    if let Some(users) = selection.logged_in_users {
        if !users
            .iter()
            .any(|u| account(&u.host, &u.login) == Some(selected))
        {
            return None;
        }
    }
    Some(selected)
}

pub(super) fn current() -> Option<Key> {
    read(&super::config_root()?.join("config.json"))
}

// Only a random in-process period is shared. Each view owns its own meters.
#[derive(Default)]
struct Period(Option<(Key, String)>);

impl Period {
    fn check(&mut self, selected: Option<Key>) -> Option<String> {
        let (key, id) = self.0.as_ref()?;
        if Some(*key) == selected {
            return Some(id.clone());
        }
        self.0 = None;
        None
    }

    fn bind(
        &mut self,
        before: Option<Key>,
        rpc: Option<Key>,
        after: Option<Key>,
    ) -> Result<Option<String>, QuotaError> {
        if (before.is_some() && before != after)
            || matches!((rpc, after), (Some(a), Some(b)) if a != b)
        {
            self.0 = None;
            return Err(QuotaError::Changed);
        }
        let (Some(key), Some(_)) = (rpc, after) else {
            // Older or externally authenticated CLIs can still report
            // quota, but we cannot trust that reading after leaving the view.
            self.0 = None;
            return Ok(None);
        };
        if let Some(id) = self.check(Some(key)) {
            return Ok(Some(id));
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.0 = Some((key, id.clone()));
        Ok(Some(id))
    }
}

static ACTIVE: Mutex<Period> = Mutex::new(Period(None));

pub(super) fn clear() {
    ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).0 = None;
}

pub(super) fn bind(before: Option<Key>, rpc: Option<Key>) -> Result<Option<String>, QuotaError> {
    ACTIVE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .bind(before, rpc, current())
}

pub(super) fn checked_period() -> Option<String> {
    let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    active.0.as_ref()?;
    active.check(current())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn local_selection_uses_current_and_legacy_keys_without_guessing() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("config.json");
        let expected = account("github.com", "demo");
        assert!(expected.is_some());
        for (selected, users) in [
            ("lastLoggedInUser", "loggedInUsers"),
            ("last_logged_in_user", "logged_in_users"),
        ] {
            let user = serde_json::json!({"host":"https://GitHub.COM/","login":"DEMO"});
            let raw = serde_json::json!({
                (selected): user,
                (users): [{"host":"github.com","login":"first"}, user],
                "irrelevant": {"token":"fixture-only"}
            })
            .to_string();
            fs::write(&path, &raw).unwrap();
            assert_eq!(read(&path), expected);
            assert_eq!(fs::read_to_string(&path).unwrap(), raw);
        }
        assert_ne!(expected, account("team.example", "demo"));
        assert_ne!(expected, account("github.com", "other"));
        assert_eq!(account("", "demo"), None);
    }

    #[test]
    fn no_local_proof_on_logout_ambiguity_or_bad_config() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("config.json");
        assert_eq!(read(&path), None);
        for raw in [
            r#"{"loggedInUsers":[{"host":"github.com","login":"demo"}]}"#,
            r#"{"lastLoggedInUser":{"host":"github.com","login":"demo"},"loggedInUsers":[]}"#,
            r#"{"lastLoggedInUser":{"host":"github.com","login":" "}}"#,
            r#"{"lastLoggedInUser":{"host":"a","login":"x"},"last_logged_in_user":{"host":"b","login":"y"}}"#,
            r#"{"lastLoggedInUser":null}"#,
            "broken",
        ] {
            fs::write(&path, raw).unwrap();
            assert!(read(&path).is_none());
        }
        File::create(&path)
            .unwrap()
            .set_len(4 * 1024 * 1024 + 1)
            .unwrap();
        assert!(read(&path).is_none());
    }

    #[test]
    fn periods_are_random_shared_by_views_and_never_revived_after_logout() {
        let a = account("github.com", "first");
        let b = account("github.com", "second");
        let mut state = Period::default();
        assert_eq!(state.check(a), None);
        let old = state.bind(a, a, a).unwrap().unwrap();
        assert!(uuid::Uuid::parse_str(&old).is_ok());
        assert_eq!(state.bind(a, a, a).unwrap().as_ref(), Some(&old));
        assert_eq!(state.check(b), None);
        assert_eq!(state.check(a), None);
        let new = state.bind(a, a, a).unwrap().unwrap();
        assert_ne!(old, new);
        assert_eq!(state.check(None), None);
        assert_eq!(state.check(a), None);
    }

    #[test]
    fn reject_switches_during_query_and_scope_unverified_results_to_one_visit() {
        let a = account("github.com", "first");
        let b = account("github.com", "second");
        let mut state = Period::default();
        for (before, rpc, after) in [(a, a, b), (a, a, None), (a, b, a), (a, b, b), (None, a, b)] {
            assert!(state.bind(a, a, a).unwrap().is_some());
            assert_eq!(state.bind(before, rpc, after), Err(QuotaError::Changed));
            assert!(state.check(a).is_none());
        }
        assert!(state.bind(None, a, a).unwrap().is_some());
        assert_eq!(state.bind(None, a, None), Ok(None));
        assert_eq!(state.bind(a, None, a), Ok(None));
    }
}
