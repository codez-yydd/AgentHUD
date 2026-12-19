//! Signed, device-local character catalog. No software updater or sync state.
use super::library::{self, Pack, Source};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Emitter};

const BUILTIN: &str = include_str!("catalog.builtin.json");
const PUBLIC_KEY: &str = "nK6ZgmGV6d3NYWgtPNMbJfD1Rgw1eEV5P2OoQcc7jk0=";
const LIMIT: u64 = 2 * 1024 * 1024;
const CACHE: &str = "catalog.signed.json";
const PREFS: &str = "preferences.json";
const STATUS: &str = "status.json";
static CHECK: Mutex<()> = Mutex::new(());
static SAVE: Mutex<()> = Mutex::new(());

#[derive(Deserialize)]
struct Envelope {
    payload: String,
    signature: String,
}
#[derive(Deserialize, PartialEq, Debug)]
pub(super) struct Fingerprint {
    pub sha256: String,
    pub tree: String,
}
#[derive(Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Entry {
    #[serde(flatten)]
    pub pack: Pack,
    pub tree: String,
    format_version: u32,
    min_app_version: String,
    models: Vec<String>,
    name: HashMap<String, String>,
    artist: HashMap<String, String>,
    license: String,
    changelog: HashMap<String, Vec<String>>,
}
impl Entry {
    pub fn compatible(&self) -> bool {
        self.format_version == 1
            && semver::Version::parse(&self.min_app_version)
                .is_ok_and(|min| min <= semver::Version::parse(env!("CARGO_PKG_VERSION")).unwrap())
    }
}
#[derive(Deserialize, Debug, PartialEq)]
pub(super) struct Catalog {
    schema: u32,
    revision: u64,
    pub archives: HashMap<String, Fingerprint>,
    pub packs: Vec<Entry>,
}
impl Catalog {
    pub fn entry(&self, id: &str) -> Result<&Entry, String> {
        self.packs
            .iter()
            .find(|p| p.pack.id == id && p.compatible())
            .ok_or_else(|| "Unknown or incompatible character pack".into())
    }
    fn follows(&self, prev: &Catalog) -> bool {
        if self.revision <= prev.revision {
            return self == prev;
        }
        prev.archives
            .iter()
            .all(|(k, v)| self.archives.get(k) == Some(v))
            && self.packs.iter().all(|p| {
                prev.packs
                    .iter()
                    .all(|q| q.pack.id != p.pack.id || q.pack.version <= p.pack.version)
            })
    }
}
fn verify(raw: &str) -> Option<Catalog> {
    if raw.len() > LIMIT as usize {
        return None;
    }
    let e: Envelope = serde_json::from_str(raw).ok()?;
    ring::signature::UnparsedPublicKey::new(
        &ring::signature::ED25519,
        STANDARD.decode(PUBLIC_KEY).ok()?,
    )
    .verify(e.payload.as_bytes(), &STANDARD.decode(e.signature).ok()?)
    .ok()?;
    let c: Catalog = serde_json::from_str(&e.payload).ok()?;
    let mut ids = HashSet::new();
    if c.schema != 1 || c.revision == 0 || c.packs.is_empty() || c.packs.len() > 256 {
        return None;
    }
    for e in &c.packs {
        let p = &e.pack;
        let f = c.archives.get(&format!("{}-{}.zip", p.id, p.version))?;
        if !super::valid_pack_id(&p.id)
            || !ids.insert(&p.id)
            || p.version < 1
            || !(1..=96 * 1024 * 1024).contains(&p.size)
            || p.sha256 != f.sha256
            || e.tree != f.tree
            || ![&p.sha256, &e.tree]
                .iter()
                .all(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            || e.models.len() > 48
            || e.models.iter().any(|m| m.is_empty() || m.len() > 64)
            || !e.name.contains_key("zh-Hans")
            || !e.name.contains_key("en")
            || e.license.is_empty()
        {
            return None;
        }
    }
    Some(c)
}
fn path(name: &str) -> Result<PathBuf, String> {
    Ok(crate::pricing::config_dir()?
        .join("character-catalog")
        .join(name))
}
fn read(name: &str) -> Option<String> {
    let p = path(name).ok()?;
    if fs::metadata(&p).ok()?.len() > LIMIT {
        return None;
    }
    fs::read_to_string(p).ok()
}
fn save(name: &str, data: &str) -> Result<(), String> {
    let dest = path(name)?;
    fs::create_dir_all(dest.parent().unwrap()).map_err(|e| e.to_string())?;
    crate::provider_credentials::atomic_write(&dest, data)
}
pub(super) fn builtin() -> Catalog {
    verify(BUILTIN).expect("invalid built-in character catalog")
}
pub(super) fn current() -> Catalog {
    let base = builtin();
    read(CACHE)
        .and_then(|s| verify(&s))
        .filter(|c| c.follows(&base))
        .unwrap_or(base)
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    auto_check: bool,
    auto_update: bool,
    locale: String,
}
pub(super) fn auto_updates_enabled() -> bool {
    preferences().auto_update
}
fn preferences() -> Preferences {
    let absent = path(PREFS).is_ok_and(|p| !p.exists());
    read(PREFS)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Preferences {
            auto_check: absent,
            auto_update: absent,
            locale: "zh".into(),
        })
}
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Status {
    last_check: i64,
    next_try: i64,
    failures: u32,
    failed_updates: Vec<String>,
}
fn status() -> Status {
    read(STATUS)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}
fn mirrors(src: Source) -> &'static str {
    match src {
        Source::Gitee => {
            "https://gitee.com/codezwx/AI-Character-Packs/raw/main/catalog.signed.json"
        }
        Source::GitHub => {
            "https://raw.githubusercontent.com/codezwx/AI-Character-Packs/main/catalog.signed.json"
        }
    }
}
fn latest(base: &Catalog, locale: &str) -> Result<(Catalog, String), String> {
    let agent = library::agent()?;
    let load = |src| {
        let data = library::request(&agent, src, mirrors(src).to_string(), LIMIT, 12).ok()?;
        let raw = String::from_utf8(data).ok()?;
        let c = verify(&raw)?;
        c.follows(base).then_some((c, raw))
    };
    let [first, second] = library::sources(locale);
    let (a, b) = std::thread::scope(|s| {
        let other = s.spawn(|| load(second));
        (load(first), other.join().ok().flatten())
    });
    choose(a, b)
}

type Candidate = (Catalog, String);
fn choose(a: Option<Candidate>, b: Option<Candidate>) -> Result<Candidate, String> {
    match (a, b) {
        (Some(a), Some(b)) if a.0.revision == b.0.revision && a.0 != b.0 => {
            Err("Conflicting character catalog signatures".into())
        }
        (Some(a), Some(b)) => Ok(if a.0.revision >= b.0.revision { a } else { b }),
        (Some(a), _) | (_, Some(a)) => Ok(a),
        _ => Err("No verified character catalog available".into()),
    }
}

fn check(app: &AppHandle, locale: &str, force: bool, ttl: i64) -> Result<(), String> {
    let Ok(_lock) = CHECK.try_lock() else {
        return Ok(());
    };
    let mut state = status();
    let now = chrono::Utc::now().timestamp();
    if !force
        && (!preferences().auto_check
            || now < state.next_try
            || (state.failures == 0 && now.saturating_sub(state.last_check) < ttl))
    {
        return Ok(());
    }
    let base = current();
    let result = latest(&base, locale).and_then(|(next, raw)| {
        save(CACHE, &raw)?;
        Ok(next)
    });
    let next = match result {
        Ok(next) => next,
        Err(e) => {
            state.failures = state.failures.saturating_add(1).min(6);
            state.next_try = now + (300_i64 << (state.failures - 1));
            save(STATUS, &serde_json::to_string(&state).unwrap())?;
            let _ = app.emit("zbar://character-catalog", ());
            return Err(e);
        }
    };
    state = Status {
        last_check: now,
        ..Default::default()
    };
    save(STATUS, &serde_json::to_string(&state).unwrap())?;
    let _ = app.emit("zbar://character-catalog", ());
    if preferences().auto_update {
        let root = library::root()?;
        let entries = super::discover_packs(&super::load_speed_hud_config());
        for old in entries.into_iter().filter(|o| o.pack.origin == "agenthud") {
            let id = &old.pack.id;
            let Ok(item) = next.entry(id) else { continue };
            if !preferences().auto_update {
                break;
            }
            if old.pack.pack_version >= item.pack.version
                || !root.join(id).join(".agenthud-pack").is_file()
            {
                continue;
            }
            match library::install(&root, id, locale, true) {
                Ok(true) => {
                    let _ = app.emit("zbar://speed-packs-changed", ());
                }
                Ok(false) => (),
                Err(_) => state.failed_updates.push(id.clone()),
            }
        }
        save(STATUS, &serde_json::to_string(&state).unwrap())?;
    }
    let _ = app.emit("zbar://character-catalog", ());
    Ok(())
}
pub fn start(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(12)).await;
        let mut ttl = 900;
        loop {
            let handle = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                check(&handle, &preferences().locale, false, ttl)
            })
            .await;
            ttl = 6 * 3600;
            tokio::time::sleep(Duration::from_secs(300)).await;
        }
    });
}
#[tauri::command]
pub async fn refresh_character_catalog(
    app: AppHandle,
    locale: String,
    force: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || check(&app, &locale, force, 900))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub fn set_character_preferences(
    app: AppHandle,
    auto_check: Option<bool>,
    auto_update: Option<bool>,
    locale: String,
) -> Result<(), String> {
    let _guard = SAVE.lock().map_err(|e| e.to_string())?;
    let mut p = preferences();
    if let Some(v) = auto_check {
        p.auto_check = v
    }
    if let Some(v) = auto_update {
        p.auto_update = v
    }
    p.locale = locale;
    let json = serde_json::to_string(&p).unwrap();
    if read(PREFS).as_deref() != Some(&json) {
        save(PREFS, &json)?;
        let _ = app.emit("zbar://character-catalog", ());
    }
    Ok(())
}
#[tauri::command]
pub async fn character_catalog(details: bool) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let c = current();
        let mut protected = Vec::new();
        let mut incompatible = Vec::new();
        let root = library::root()?;
        for item in &c.packs {
            let id = &item.pack.id;
            if !item.compatible() {
                incompatible.push(id);
            }
            if details && library::protected(&root.join(id), item, &c) {
                protected.push(id);
            }
        }
        Ok(serde_json::json!({
            "packs": c.packs, "revision": c.revision,
            "preferences": preferences(), "status": status(),
            "incompatible": incompatible, "protected": protected
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_baseline_rejects_corruption() {
        let c = builtin();
        assert_eq!(c.packs.len(), 17);
        assert!(verify(&BUILTIN.replace("Claude", "Changed")).is_none());
        assert!(verify("[]").is_none());
        assert!(verify(&" ".repeat(LIMIT as usize + 1)).is_none());
        let paths = mirrors(library::Source::Gitee);
        assert!(paths.contains("codezwx/AI-Character-Packs/raw/main/"));
        let mut incompatible = builtin();
        incompatible.packs[0].min_app_version = "999.0.0".into();
        assert!(incompatible.entry("claude").is_err());
        incompatible.packs[1].format_version = 99;
        assert!(incompatible.entry("deepseek").is_err());
    }
    #[test]
    fn newest_verified_mirror_wins_without_rollback() {
        let mut newer = builtin();
        newer.revision += 1;
        newer.packs.remove(0);
        assert!(newer.follows(&builtin()));
        assert!(!builtin().follows(&newer));
        assert!(choose(None, None).is_err());
        assert!(choose(None, Some((builtin(), "good".into()))).is_ok());
        let chosen = choose(
            Some((builtin(), "stale".into())),
            Some((newer, "new".into())),
        )
        .unwrap();
        assert_eq!(chosen.1, "new");
        let mut bad = builtin();
        bad.packs[0].pack.version -= 1;
        assert!(choose(Some((builtin(), String::new())), Some((bad, String::new()))).is_err());
        let mut bad = builtin();
        bad.revision += 1;
        bad.archives.clear();
        assert!(!bad.follows(&builtin()));
    }
}
