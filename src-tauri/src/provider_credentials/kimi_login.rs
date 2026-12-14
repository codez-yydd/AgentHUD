//! The primary Kimi card falls back to a single saved account. Remember only
//! the login digest and the sealed file's digest after a successful vault
//! operation. Focus and history reads must never decrypt or migrate the vault.
use super::{provider_path, ProviderFile};
use crate::login_cache::{digest, Key};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;

pub(crate) fn kimi_key(id: &str, kind: &str, region: Option<&str>, secret: &str) -> Key {
    digest(&["saved", id, kind, region.unwrap_or("cn"), secret])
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
            login: kimi_key(
                &entry.id,
                &entry.kind,
                entry.region.as_deref(),
                &entry.secret,
            ),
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
        assert_eq!(key, kimi_key("one", "token", Some("cn"), "demo"));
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
