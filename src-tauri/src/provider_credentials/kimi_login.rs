//! The primary Kimi card falls back to a single saved account. Remember only
//! the login digest and the sealed file's digest after a successful vault
//! operation. Focus and history reads must never decrypt or migrate the vault.
use super::{
    load_provider, provider_lock, provider_path, save_provider, CredentialEntry,
    CredentialQuerySnapshot, ProviderFile,
};
use crate::login_cache::{digest, Key};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;

pub(crate) fn kimi_key(
    id: &str,
    kind: &str,
    region: Option<&str>,
    secret: &str,
    period: Option<&str>,
) -> Key {
    if let ("token", Some(period)) = (kind, period) {
        return digest(&["kimi-web", id, region.unwrap_or("cn"), period]);
    }
    digest(&["saved", id, kind, region.unwrap_or("cn"), secret])
}

// A manual secret or region change clears quota_period in update_auth.
// Rotation replaces only the secret of the login that initiated the request.
pub(super) fn prepare_web_logins(file: &mut ProviderFile) -> bool {
    let mut changed = false;
    for entry in &mut file.entries {
        if entry.kind == "token"
            && entry
                .quota_period
                .as_deref()
                .and_then(|p| uuid::Uuid::parse_str(p).ok())
                .is_none()
        {
            entry.quota_period = Some(uuid::Uuid::new_v4().to_string());
            changed = true;
        }
    }
    changed
}

fn entry_key(entry: &CredentialEntry) -> Key {
    kimi_key(
        &entry.id,
        &entry.kind,
        entry.region.as_deref(),
        &entry.secret,
        entry.quota_period.as_deref(),
    )
}

pub(crate) fn add_kimi_web_login(
    secret: &str,
    region: Option<&str>,
    access: Option<crate::kimi::WebAccess>,
) -> Result<(), String> {
    super::add_entry("kimi", "网页登录", "token", secret, region, |entry| {
        if let Some(access) = access {
            access.cache_for_login(entry_key(entry));
        }
    })?;
    Ok(())
}

pub(super) fn prune(file: &ProviderFile) {
    let active = file
        .entries
        .iter()
        .filter(|entry| entry.kind == "token" && entry.quota_period.is_some())
        .map(entry_key)
        .collect();
    crate::kimi::retain_web_logins(&active);
}

pub(super) fn same_login(entry: &CredentialEntry, before: &CredentialQuerySnapshot) -> bool {
    entry.kind == "token"
        && before.kind == "token"
        && entry.id == before.id
        && entry.region == before.region
        && before.auth_period.is_some()
        && entry.quota_period == before.auth_period
}

const CHANGED: &str = "Kimi 登录或区域已变更，请重新查询";
const STORAGE: &str = "无法访问 Kimi 凭证，请检查系统钥匙串或文件权限后重试";

pub(crate) fn current_kimi_secret(before: &CredentialQuerySnapshot) -> Result<String, String> {
    let _guard = provider_lock().lock().unwrap_or_else(|e| e.into_inner());
    let file = load_provider("kimi").map_err(|_| STORAGE)?;
    file.entries
        .into_iter()
        .find(|e| same_login(e, before))
        .map(|entry| entry.secret)
        .ok_or_else(|| CHANGED.into())
}

pub(super) fn replace_if_current(
    file: &mut ProviderFile,
    before: &CredentialQuerySnapshot,
    expected: &str,
    next: &str,
) -> Result<bool, String> {
    let entry = file
        .entries
        .iter_mut()
        .find(|e| same_login(e, before))
        .ok_or(CHANGED)?;
    if entry.secret == next {
        return Ok(false);
    }
    if entry.secret != expected || next.trim().is_empty() {
        return Err(CHANGED.into());
    }
    entry.secret = next.to_owned();
    Ok(true)
}

pub(crate) fn rotate_kimi_secret(
    before: &CredentialQuerySnapshot,
    expected: &str,
    next: &str,
) -> Result<(), String> {
    let _guard = provider_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut file = load_provider("kimi").map_err(|_| STORAGE)?;
    if replace_if_current(&mut file, before, expected, next)? {
        save_provider("kimi", &file).map_err(|_| STORAGE)?;
    }
    Ok(())
}

struct Saved {
    login: Key,
    sealed: Key,
}

fn fingerprint(path: &Path) -> Option<Key> {
    if !path.is_file() {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).ok()?;
    Some(hash.finalize().into())
}

impl Saved {
    fn capture(sealed: &[u8], file: &ProviderFile) -> Option<Self> {
        let [entry] = file.entries.as_slice() else {
            return None;
        };
        Some(Self {
            login: entry_key(entry),
            sealed: Sha256::digest(sealed).into(),
        })
    }

    fn current(&self, path: &Path) -> Option<Key> {
        (fingerprint(path)? == self.sealed).then_some(self.login)
    }
}

static ACTIVE: Mutex<Option<Saved>> = Mutex::new(None);

// Use the exact envelope read or committed by the vault. A second read here
// could accidentally bind a login to an externally replaced file.
pub(super) fn remember(provider: &str, file: &ProviderFile, sealed: &[u8]) {
    if provider != "kimi" {
        return;
    }
    let saved = Saved::capture(sealed, file);
    *ACTIVE.lock().unwrap_or_else(|e| e.into_inner()) = saved;
}

pub(super) fn forget() {
    *ACTIVE.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

pub(crate) fn active_kimi_key() -> Option<Key> {
    active_at(&provider_path("kimi").ok()?)
}

pub(super) fn active_at(path: &Path) -> Option<Key> {
    let saved = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    saved.as_ref()?.current(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_verified_entry_with_an_unchanged_file_can_supply_history() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("sample.json");
        let mut file = ProviderFile::empty();
        assert!(Saved::capture(b"sealed-a", &file).is_none());
        let entry = serde_json::from_value(serde_json::json!({
            "id":"one","kind":"token","secret":"demo","label":"A","created_at":1,"updated_at":1
        }))
        .unwrap();
        file.entries.push(entry);
        std::fs::write(&path, "sealed-a").unwrap();
        let saved = Saved::capture(b"sealed-a", &file).unwrap();
        let key = saved.current(&path).unwrap();
        assert_eq!(key, kimi_key("one", "token", Some("cn"), "demo", None));
        std::fs::write(&path, "sealed-b").unwrap();
        assert!(saved.current(&path).is_none());
        file.entries[0].label = "B".into();
        assert_eq!(Saved::capture(b"sealed-a", &file).unwrap().login, key);
        file.entries[0].region = Some("global".into());
        assert_ne!(Saved::capture(b"sealed-a", &file).unwrap().login, key);
        file.entries.push(file.entries[0].clone());
        assert!(Saved::capture(b"sealed-a", &file).is_none());
        std::fs::remove_file(&path).unwrap();
        assert!(saved.current(&path).is_none());
    }
}
