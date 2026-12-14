//! Encrypt the whole provider file, including labels and check messages. System
//! stores only hold fixed-size keys, even for multi-account files and large cookies.
use super::{atomic_write, kimi_login, ProviderFile};
use aes_gcm::{
    aead::{Aead, Payload},
    Aes256Gcm, KeyInit, Nonce,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::path::Path;
use zeroize::Zeroizing;

// A string version makes older clients reject this file instead of interpreting
// missing entries as an empty list and overwriting encrypted credentials.
const FORMAT: &str = "agenthud.credentials.v2";
const UNAVAILABLE: &str = "系统凭据库不可用，请解锁或恢复系统凭据库后重试。原凭证文件已保留。";
const INVALID: &str = "无法验证加密凭证，请检查系统账号和凭据库。原文件已保留。";

type Secret = Zeroizing<Vec<u8>>;

pub(super) struct Key {
    id: String,
    secret: Secret,
}

#[derive(Serialize, Deserialize)]
struct Envelope {
    version: String,
    key_id: String,
    nonce: String,
    ciphertext: String,
}

trait KeyStore {
    fn get(&self, id: &str) -> Result<Secret, String>;
    fn put(&self, id: &str, secret: &[u8]) -> Result<(), String>;
    fn remove(&self, id: &str);
}

struct SystemStore;

impl SystemStore {
    fn entry(id: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(FORMAT, id).map_err(|_| UNAVAILABLE.to_owned())
    }
}

impl KeyStore for SystemStore {
    fn get(&self, id: &str) -> Result<Secret, String> {
        Self::entry(id)?
            .get_secret()
            .map(Zeroizing::new)
            .map_err(|_| UNAVAILABLE.to_owned())
    }

    fn put(&self, id: &str, secret: &[u8]) -> Result<(), String> {
        Self::entry(id)?
            .set_secret(secret)
            .map_err(|_| UNAVAILABLE.to_owned())
    }

    fn remove(&self, id: &str) {
        if let Ok(entry) = Self::entry(id) {
            let _ = entry.delete_credential();
        }
    }
}

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|_| "无法生成安全随机数")?;
    Ok(bytes)
}

fn aad(provider: &str, id: &str) -> String {
    format!("{FORMAT}/{provider}/{id}")
}

fn decrypt(provider: &str, envelope: &Envelope, secret: &[u8]) -> Result<Secret, String> {
    let nonce: [u8; 12] = STANDARD
        .decode(&envelope.nonce)
        .map_err(|_| INVALID)?
        .try_into()
        .map_err(|_| INVALID)?;
    let ciphertext = STANDARD.decode(&envelope.ciphertext).map_err(|_| INVALID)?;
    Aes256Gcm::new_from_slice(secret)
        .map_err(|_| INVALID)?
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: aad(provider, &envelope.key_id).as_bytes(),
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| INVALID.to_owned())
}

fn seal(provider: &str, key: &Key, data: &[u8]) -> Result<String, String> {
    let nonce = random::<12>()?;
    let ciphertext = Aes256Gcm::new_from_slice(&key.secret)
        .map_err(|_| INVALID)?
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: data,
                aad: aad(provider, &key.id).as_bytes(),
            },
        )
        .map_err(|_| INVALID)?;
    let envelope = Envelope {
        version: FORMAT.into(),
        key_id: key.id.clone(),
        nonce: STANDARD.encode(nonce),
        ciphertext: STANDARD.encode(ciphertext),
    };
    if decrypt(provider, &envelope, &key.secret)?.as_slice() != data {
        return Err(INVALID.into());
    }
    serde_json::to_string(&envelope).map_err(|_| INVALID.into())
}

// Read the new key back before committing. If anything fails, only the new
// random key is discarded. Never regenerate a key for an existing envelope.
fn initialize(
    path: &Path,
    provider: &str,
    data: &[u8],
    store: &impl KeyStore,
) -> Result<(Key, String), String> {
    let id = format!("{provider}-{}", uuid::Uuid::new_v4());
    let secret = Zeroizing::new(random::<32>()?);
    store.put(&id, secret.as_ref())?;
    let result = (|| {
        let key = Key {
            id: id.clone(),
            secret: store.get(&id)?,
        };
        if key.secret.as_slice() != secret.as_ref() {
            return Err(UNAVAILABLE.into());
        }
        let sealed = seal(provider, &key, data)?;
        atomic_write(path, &sealed)?;
        Ok((key, sealed))
    })();
    if result.is_err() {
        store.remove(&id);
    }
    result
}

fn open(path: &Path, provider: &str, store: &impl KeyStore) -> Result<ProviderFile, String> {
    let raw = match std::fs::read(path) {
        Ok(bytes) => Zeroizing::new(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(ProviderFile::empty()),
        Err(_) => return Err(format!("无法访问凭证文件（{provider}），请检查文件权限")),
    };
    #[derive(Deserialize)]
    struct Header {
        version: serde_json::Value,
    }
    let malformed = || format!("凭证文件解析失败（{provider}）");
    let header: Header = serde_json::from_slice(&raw).map_err(|_| malformed())?;
    if header.version == 1 {
        let mut file: ProviderFile = serde_json::from_slice(&raw).map_err(|_| malformed())?;
        if !file.entries.is_empty() {
            // Preserve the original bytes and verify them before replacing v1.
            let (key, sealed) = initialize(path, provider, &raw, store)?;
            file.key = Some(key);
            kimi_login::remember(provider, &file, sealed.as_bytes());
        }
        return Ok(file);
    }
    if header.version != FORMAT {
        return Err("凭证文件版本不受支持，请更新 AgentHUD".into());
    }
    let envelope: Envelope = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
    let suffix = envelope
        .key_id
        .strip_prefix(&format!("{provider}-"))
        .ok_or(INVALID)?;
    uuid::Uuid::parse_str(suffix).map_err(|_| INVALID)?;
    let secret = store.get(&envelope.key_id)?;
    let plaintext = decrypt(provider, &envelope, &secret)?;
    let mut file: ProviderFile = serde_json::from_slice(&plaintext).map_err(|_| INVALID)?;
    if file.version != 1 {
        return Err(INVALID.into());
    }
    file.key = Some(Key {
        id: envelope.key_id,
        secret,
    });
    kimi_login::remember(provider, &file, &raw);
    Ok(file)
}

fn write(
    path: &Path,
    provider: &str,
    file: &ProviderFile,
    store: &impl KeyStore,
) -> Result<(), String> {
    if file.entries.is_empty() {
        // No secrets: keep presence checks cheap and avoid a keychain prompt.
        atomic_write(path, r#"{"version":1,"entries":[]}"#)?;
        kimi_login::remember(provider, file, &[]);
        if let Some(key) = &file.key {
            store.remove(&key.id);
        }
        return Ok(());
    }
    let data = Zeroizing::new(serde_json::to_vec(file).map_err(|_| "序列化凭证失败")?);
    let sealed = if let Some(key) = &file.key {
        let sealed = seal(provider, key, &data)?;
        atomic_write(path, &sealed)?;
        sealed
    } else {
        initialize(path, provider, &data, store)?.1
    };
    kimi_login::remember(provider, file, sealed.as_bytes());
    Ok(())
}

pub(super) fn load(path: &Path, provider: &str) -> Result<ProviderFile, String> {
    let result = open(path, provider, &SystemStore);
    if provider == "kimi" && !matches!(&result, Ok(file) if !file.entries.is_empty()) {
        kimi_login::forget();
    }
    result
}

pub(super) fn save(path: &Path, provider: &str, file: &ProviderFile) -> Result<(), String> {
    write(path, provider, file, &SystemStore)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, collections::HashMap, fs, path::PathBuf};

    #[derive(Default)]
    struct Fake {
        keys: RefCell<HashMap<String, Vec<u8>>>,
        fail_read: bool,
        fail_write: bool,
    }
    impl KeyStore for Fake {
        fn get(&self, id: &str) -> Result<Secret, String> {
            if self.fail_read {
                return Err(UNAVAILABLE.into());
            }
            self.keys
                .borrow()
                .get(id)
                .cloned()
                .map(Zeroizing::new)
                .ok_or_else(|| UNAVAILABLE.into())
        }
        fn put(&self, id: &str, secret: &[u8]) -> Result<(), String> {
            if self.fail_write {
                return Err(UNAVAILABLE.into());
            }
            assert!(self
                .keys
                .borrow_mut()
                .insert(id.into(), secret.to_vec())
                .is_none());
            Ok(())
        }
        fn remove(&self, id: &str) {
            self.keys.borrow_mut().remove(id);
        }
    }

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("agenthud-vault-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&dir).unwrap();
            Self(dir.join("test.json"))
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.0.parent().unwrap());
        }
    }

    const LEGACY: &str = r#"{"version":1,"entries":[
        {"id":"one","label":"private-user","kind":"apiKey","secret":"fixture-key","created_at":1,"updated_at":2},
        {"id":"two","label":"备用","kind":"cookie","secret":"fixture-cookie","region":"cn","created_at":3,"updated_at":4,"last_check":{"status":"ok","at":5}}
    ]}"#;

    #[test]
    fn kimi_fallback_tracks_the_verified_envelope_without_using_the_key_store_on_focus() {
        let f = Fixture::new();
        let store = Fake::default();
        let mut file: ProviderFile = serde_json::from_str(LEGACY).unwrap();
        file.entries.truncate(1);
        fs::write(&f.0, serde_json::to_vec(&file).unwrap()).unwrap();
        let mut file = open(&f.0, "kimi", &store).unwrap();
        let current = || kimi_login::active_at(&f.0);
        let first = current().unwrap();
        let original = fs::read(&f.0).unwrap();
        file.entries[0].label = "New label".into();
        write(&f.0, "kimi", &file, &store).unwrap();
        assert_eq!(current(), Some(first));
        file.entries[0].region = Some("global".into());
        write(&f.0, "kimi", &file, &store).unwrap();
        assert_ne!(current().unwrap(), first);
        fs::write(&f.0, original).unwrap();
        assert_eq!(current(), None);
        open(&f.0, "kimi", &store).unwrap();
        assert_eq!(current(), Some(first));
        file.entries.clear();
        write(&f.0, "kimi", &file, &store).unwrap();
        assert_eq!(current(), None);
    }

    #[test]
    fn duplicate_labels_survive_encrypted_reload_deletion_and_literal_suffixes() {
        use super::super::{prepare_quota_labels, CredentialMeta};
        let f = Fixture::new();
        let store = Fake::default();
        let mut file: ProviderFile = serde_json::from_str(LEGACY).unwrap();
        file.entries[0].label = "工作".into();
        file.entries[1].label = "工作".into();
        let mut literal = file.entries[0].clone();
        literal.id = "third".into();
        literal.label = "工作 (2)".into();
        file.entries.push(literal);
        assert!(prepare_quota_labels(&mut file));
        assert_eq!(file.entries[0].quota_label(), "工作");
        assert_eq!(file.entries[1].quota_label(), "工作 (3)");
        assert_eq!(file.entries[2].quota_label(), "工作 (2)");
        assert_eq!(CredentialMeta::from(&file.entries[1]).label, "工作");
        write(&f.0, "test", &file, &store).unwrap();
        let mut file = open(&f.0, "test", &store).unwrap();
        file.entries.remove(0);
        assert!(!prepare_quota_labels(&mut file));
        assert_eq!(file.entries[0].quota_label(), "工作 (3)");
        let mut added = file.entries[0].clone();
        added.quota_label_number = None;
        added.id = "next".into();
        file.entries.push(added);
        assert!(prepare_quota_labels(&mut file));
        assert_eq!(file.entries[2].quota_label(), "工作");
        assert_eq!(file.entries[0].quota_label(), "工作 (3)");
    }

    #[test]
    fn quota_periods_survive_encrypted_reload_and_rename_but_not_auth_changes() {
        use super::super::{prepare_periods, update_auth, CredentialMeta, QueryPeriods};
        let f = Fixture::new();
        let store = Fake::default();
        fs::write(&f.0, LEGACY).unwrap();
        let mut file = open(&f.0, "test", &store).unwrap();
        file.entries[0].label = file.entries[1].label.clone();
        let mut periods = QueryPeriods::new();
        assert!(prepare_periods(&mut file, &mut periods));
        assert_ne!(periods["one"], periods["two"]);
        write(&f.0, "test", &file, &store).unwrap();
        let disk = fs::read_to_string(&f.0).unwrap();
        assert!(!disk.contains(&periods["one"]));
        let mut file = open(&f.0, "test", &store).unwrap();
        let meta = serde_json::to_string(&CredentialMeta::from(&file.entries[0])).unwrap();
        assert!(!meta.contains(&periods["one"]));
        file.entries[0].label = "renamed".into();
        update_auth(&mut file.entries[1], Some("fixture-cookie".into()), Some("cn"));
        let mut next = QueryPeriods::new();
        assert!(!prepare_periods(&mut file, &mut next));
        assert_eq!(periods, next);
        update_auth(&mut file.entries[0], Some("replacement".into()), None);
        update_auth(&mut file.entries[1], None, Some("global"));
        assert!(file.entries[1].last_check.is_none());
        assert!(prepare_periods(&mut file, &mut next));
        assert_ne!(periods["one"], next["one"]);
        assert_ne!(periods["two"], next["two"]);
    }

    #[test]
    fn rotated_kimi_grant_is_encrypted_and_preserves_login_and_pending_quota_results() {
        use super::super::{apply_quota_checks, into_queries, update_auth, QueryPeriods};
        let f = Fixture::new();
        let store = Fake::default();
        let mut file: ProviderFile = serde_json::from_str(LEGACY).unwrap();
        file.entries.truncate(1);
        file.entries[0].kind = "token".into();
        assert!(kimi_login::prepare_web_logins(&mut file));
        assert!(!kimi_login::prepare_web_logins(&mut file));
        // Use an isolated vault name so the real, process-wide Kimi marker is untouched.
        write(&f.0, "test", &file, &store).unwrap();
        let before = into_queries(open(&f.0, "test", &store).unwrap());
        let login = before[0].auth_period.clone().unwrap();
        let periods = QueryPeriods::from([("one".to_string(), login.clone())]);
        let mut file = open(&f.0, "test", &store).unwrap();
        file.entries[0].label = "renamed".into();
        assert!(
            kimi_login::replace_if_current(&mut file, &before[0], "fixture-key", "next-grant")
                .unwrap()
        );
        write(&f.0, "test", &file, &store).unwrap();
        let disk = fs::read_to_string(&f.0).unwrap();
        for private in ["fixture-key", "next-grant", &login, "renamed"] {
            assert!(!disk.contains(private));
        }
        let mut file = open(&f.0, "test", &store).unwrap();
        assert_eq!(file.entries[0].secret, "next-grant");
        assert_eq!(file.entries[0].quota_period.as_ref(), Some(&login));
        assert!(!kimi_login::replace_if_current(
            &mut file,
            &before[0],
            "fixture-key",
            "next-grant"
        )
        .unwrap());
        assert!(
            kimi_login::replace_if_current(&mut file, &before[0], "fixture-key", "late").is_err()
        );
        let mut entries = vec![crate::provider_quota::ProviderQuotaEntry {
            credential_id: "one".into(),
            label: "private-user".into(),
            status: "ok".into(),
            windows: vec![],
            balance: None,
            plan_name: None,
            message: None,
            updated_at: 42,
        }];
        assert!(apply_quota_checks(
            "kimi",
            &mut file,
            &before,
            &periods,
            &mut entries
        ));
        assert_eq!(entries[0].label, "renamed");
        assert_eq!(file.entries[0].last_check.as_ref().unwrap().at, 42);
        // Other services never allow a changed secret through this path.
        assert!(!apply_quota_checks(
            "test",
            &mut file,
            &before,
            &periods,
            &mut entries
        ));
        assert!(entries.is_empty());
        update_auth(&mut file.entries[0], None, Some("global"));
        assert!(
            kimi_login::replace_if_current(&mut file, &before[0], "next-grant", "late").is_err()
        );
        update_auth(&mut file.entries[0], None, Some(""));
        assert!(kimi_login::prepare_web_logins(&mut file));
        assert_ne!(file.entries[0].quota_period.as_ref(), Some(&login));
        assert!(
            kimi_login::replace_if_current(&mut file, &before[0], "next-grant", "late").is_err()
        );
        write(&f.0, "test", &file, &store).unwrap();
        let after_region_change = into_queries(open(&f.0, "test", &store).unwrap());
        update_auth(&mut file.entries[0], Some("manual".into()), None);
        update_auth(&mut file.entries[0], Some("next-grant".into()), None);
        assert!(kimi_login::prepare_web_logins(&mut file));
        assert!(kimi_login::replace_if_current(
            &mut file,
            &after_region_change[0],
            "next-grant",
            "late"
        )
        .is_err());
        file.entries.clear();
        assert!(
            kimi_login::replace_if_current(&mut file, &before[0], "next-grant", "late").is_err()
        );
        assert!(file.entries.is_empty());
    }

    #[test]
    fn late_quota_results_cannot_verify_removed_or_replaced_credentials() {
        use super::super::{apply_quota_checks, into_queries, prepare_periods, update_auth, QueryPeriods};
        let mut file: ProviderFile = serde_json::from_str(LEGACY).unwrap();
        let mut periods = QueryPeriods::new();
        prepare_periods(&mut file, &mut periods);
        let snapshots = into_queries(serde_json::from_str(LEGACY).unwrap());
        let mut results: Vec<_> = snapshots.iter().map(|e| crate::provider_quota::ProviderQuotaEntry {
            credential_id: e.id.clone(), label: e.label.clone(), status: "ok".into(),
            windows: vec![], balance: None, plan_name: None, message: None, updated_at: 12,
        }).collect();
        file.entries[0].label = "new name".into();
        file.entries.pop();
        assert!(apply_quota_checks("test", &mut file, &snapshots, &periods, &mut results));
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].label, "new name");
        update_auth(&mut file.entries[0], Some("replacement".into()), None);
        update_auth(&mut file.entries[0], Some("fixture-key".into()), None);
        assert!(!apply_quota_checks("test", &mut file, &snapshots, &periods, &mut results));
        assert!(results.is_empty());
        assert!(file.entries[0].last_check.is_none());
    }

    #[test]
    fn migration_preserves_accounts_and_reuses_key_with_new_nonce() {
        let f = Fixture::new();
        let store = Fake::default();
        fs::write(&f.0, LEGACY).unwrap();
        open(&f.0, "test", &store).unwrap();
        let raw = fs::read_to_string(&f.0).unwrap();
        for private in ["private-user", "fixture-key", "fixture-cookie", "entries"] {
            assert!(!raw.contains(private));
        }
        assert!(serde_json::from_str::<ProviderFile>(&raw).is_err());
        assert!(super::super::has_credentials_at(&f.0));
        let mut file = open(&f.0, "test", &store).unwrap();
        assert_eq!(
            serde_json::to_value(&file).unwrap()["entries"][1]["last_check"]["at"],
            5
        );
        assert_eq!(file.entries[0].secret, "fixture-key");
        assert_eq!(file.entries[1].label, "备用");
        assert_eq!(file.entries[1].region.as_deref(), Some("cn"));
        assert_eq!(fs::read_to_string(&f.0).unwrap(), raw);
        file.entries[1].secret = "long cookie".repeat(8192);
        write(&f.0, "test", &file, &store).unwrap();
        let next: Envelope = serde_json::from_slice(&fs::read(&f.0).unwrap()).unwrap();
        assert_ne!(
            next.nonce,
            serde_json::from_str::<Envelope>(&raw).unwrap().nonce
        );
        assert_eq!(store.keys.borrow().len(), 1);
        let mut updated = open(&f.0, "test", &store).unwrap();
        assert_eq!(updated.entries[1].secret, file.entries[1].secret);
        updated.entries.clear();
        write(&f.0, "test", &updated, &store).unwrap();
        assert!(!super::super::has_credentials_at(&f.0));
        assert!(store.keys.borrow().is_empty());
    }

    #[test]
    fn failed_migration_is_retryable_without_plaintext_backup() {
        let f = Fixture::new();
        fs::write(&f.0, LEGACY).unwrap();
        for store in [
            Fake {
                fail_read: true,
                ..Fake::default()
            },
            Fake {
                fail_write: true,
                ..Fake::default()
            },
        ] {
            let error = open(&f.0, "test", &store).err().unwrap();
            assert_eq!(error, UNAVAILABLE);
            assert!(store.keys.borrow().is_empty());
            assert_eq!(fs::read_to_string(&f.0).unwrap(), LEGACY);
        }
        let store = Fake::default();
        assert!(initialize(f.0.parent().unwrap(), "test", LEGACY.as_bytes(), &store).is_err());
        assert!(store.keys.borrow().is_empty());
        assert_eq!(fs::read_dir(f.0.parent().unwrap()).unwrap().count(), 1);
        assert_eq!(open(&f.0, "test", &store).unwrap().entries.len(), 2);
    }

    #[test]
    fn protected_records_never_regenerate_missing_keys_or_accept_tampering() {
        let f = Fixture::new();
        let store = Fake::default();
        let file = serde_json::from_str::<ProviderFile>(LEGACY).unwrap();
        write(&f.0, "test", &file, &store).unwrap();
        let raw = fs::read_to_string(&f.0).unwrap();
        let missing = Fake::default();
        assert!(open(&f.0, "test", &missing).is_err());
        assert!(missing.keys.borrow().is_empty());
        assert!(open(&f.0, "other", &store).is_err());
        assert_eq!(fs::read_to_string(&f.0).unwrap(), raw);
        let mut envelope = serde_json::from_str::<Envelope>(&raw).unwrap();
        let mut data = STANDARD.decode(&envelope.ciphertext).unwrap();
        data[0] ^= 1;
        envelope.ciphertext = STANDARD.encode(data);
        let changed = serde_json::to_string(&envelope).unwrap();
        fs::write(&f.0, &changed).unwrap();
        assert_eq!(open(&f.0, "test", &store).err().unwrap(), INVALID);
        assert_eq!(fs::read_to_string(&f.0).unwrap(), changed);
        fs::write(&f.0, &raw).unwrap();
        assert_eq!(open(&f.0, "test", &store).unwrap().entries.len(), 2);
    }

    #[test]
    fn unrecognized_files_are_never_rewritten() {
        let f = Fixture::new();
        let store = Fake::default();
        for raw in [
            r#"{"version":4,"entries":[]}"#,
            r#"{"version":1,"entries":[{"secret":"fixture-key"}]}"#,
            "not JSON",
        ] {
            fs::write(&f.0, raw).unwrap();
            let error = open(&f.0, "test", &store).err().unwrap();
            assert!(!error.contains("fixture-key"));
            assert_eq!(fs::read_to_string(&f.0).unwrap(), raw);
        }
        assert!(store.keys.borrow().is_empty());
    }

    #[test]
    #[ignore = "explicit local check using a temporary OS credential"]
    fn system_key_round_trip() {
        let f = Fixture::new();
        let file = serde_json::from_str::<ProviderFile>(LEGACY).unwrap();
        save(&f.0, "vaulttest", &file).unwrap();
        let header: Envelope = serde_json::from_slice(&fs::read(&f.0).unwrap()).unwrap();
        let result = load(&f.0, "vaulttest");
        SystemStore.remove(&header.key_id);
        assert!(matches!(
            SystemStore::entry(&header.key_id).unwrap().get_secret(),
            Err(keyring::Error::NoEntry)
        ));
        assert_eq!(result.unwrap().entries[0].secret, "fixture-key");
    }
}
