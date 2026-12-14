//! Bind provider-local results to the credential actually used for the query.
//! The digest is process-only. History gets a random, short-lived period ID.
use crate::login_cache::Key;
use crate::provider_quota::ProviderQuotaEntry;
use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex};

#[derive(Default)]
struct Session {
    login: Option<(Key, String)>,
    label: Option<String>,
}

impl Session {
    fn observe(&mut self, key: Option<Key>) -> Option<String> {
        if self.login.as_ref().map(|(k, _)| *k) != key {
            self.label = None;
            self.login = key.map(|k| (k, uuid::Uuid::new_v4().to_string()));
        }
        self.login.as_ref().map(|(_, id)| id.clone())
    }

    fn accept(&mut self, period: Option<&str>, entries: &mut Vec<ProviderQuotaEntry>) {
        if self.login.as_ref().map(|(_, id)| id.as_str()) != period {
            entries.retain(|entry| entry.credential_id != "local");
            return;
        }
        self.label = entries
            .iter()
            .find(|e| e.credential_id == "local")
            .map(|e| e.label.clone());
    }
}

static SESSIONS: LazyLock<Mutex<HashMap<String, Session>>> = LazyLock::new(Default::default);

pub(crate) fn capture(source: &str, key: Option<Key>) -> Option<String> {
    let mut sessions = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    let previous = sessions
        .get(source)
        .map(|s| s.login.as_ref().map(|(k, _)| *k));
    let period = sessions.entry(source.to_string()).or_default().observe(key);
    if previous.is_some_and(|old| old != key) {
        crate::hud_bar::credentials_changed(source);
    }
    period
}

/// A saved key disables local fallback, including any request already in flight.
pub(crate) fn forget_fallback(source: &str) {
    if matches!(source, "deepseek" | "minimax") {
        SESSIONS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(source);
    }
}

fn current(source: &str) -> Option<String> {
    let key = match source {
        "opencodego" => crate::opencodego::local_key(),
        "minimax" => crate::minimax::local_key(),
        "grok" => crate::grok::local_key(),
        "deepseek" => crate::dsh::read_platform_grant().map(|v| crate::login_cache::digest(&[&v])),
        _ => return None,
    };
    capture(source, key)
}

/// Check again after all remote calls and the manual credential check.
/// A delayed local response must never remove an unrelated manual reading.
pub(crate) fn confirm(source: &str, period: Option<&str>, entries: &mut Vec<ProviderQuotaEntry>) {
    if period.is_some() || entries.iter().any(|e| e.credential_id == "local") {
        current(source);
    }
    let mut sessions = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(session) = sessions.get_mut(source) {
        session.accept(period, entries);
        if source == "grok" && session.label.is_some() {
            // Email is useful on the live card only. Do not persist it in history.
            session.label = Some("Grok CLI 账号".into());
        }
    } else if period.is_some() {
        entries.retain(|entry| entry.credential_id != "local");
    }
}

/// Re-read only logins already probed by a quota query, without the vault or HTTP.
pub(crate) fn periods() -> BTreeMap<String, Option<String>> {
    let sources: Vec<_> = SESSIONS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .keys()
        .cloned()
        .collect();
    sources
        .into_iter()
        .map(|source| {
            let period = current(&source);
            (source, period)
        })
        .collect()
}

pub(crate) fn active() -> Vec<(String, String, String)> {
    let periods = periods();
    let sessions = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .iter()
        .filter_map(|(source, session)| {
            let (_, id) = session.login.as_ref()?;
            if periods.get(source)?.as_ref()? != id {
                return None;
            }
            Some((source.clone(), session.label.clone()?, id.clone()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::login_cache::digest;

    fn entry(id: &str) -> ProviderQuotaEntry {
        ProviderQuotaEntry {
            credential_id: id.into(),
            label: "same".into(),
            plan_name: None,
            balance: None,
            windows: vec![],
            status: "ok".into(),
            updated_at: 5,
            message: None,
        }
    }

    #[test]
    fn same_display_name_cannot_join_different_local_logins() {
        let mut session = Session::default();
        let first = session.observe(Some(digest(&["first"])));
        session.accept(first.as_deref(), &mut vec![entry("local")]);
        assert_eq!(session.observe(Some(digest(&["first"]))), first);
        let other = session.observe(Some(digest(&["second"])));
        assert_ne!(first, other);
        assert!(session.label.is_none());
        session.accept(other.as_deref(), &mut vec![entry("local")]);
        let mut delayed = vec![entry("local"), entry("manual")];
        session.accept(first.as_deref(), &mut delayed);
        assert_eq!(delayed.len(), 1);
        assert_eq!(delayed[0].credential_id, "manual");
        assert_eq!(session.label.as_deref(), Some("same"));
        assert_eq!(session.observe(None), None);
        assert_ne!(session.observe(Some(digest(&["first"]))), first);
    }
}
