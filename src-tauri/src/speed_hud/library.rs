//! Download pinned AI-Character-Packs archives from our two mirrors.
use super::{catalog, parse_pack_dir};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Cursor, Read},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Emitter};

#[derive(Deserialize, serde::Serialize, PartialEq, Debug)]
pub(super) struct Pack {
    pub id: String,
    pub version: i64,
    pub size: u64,
    pub sha256: String,
}

pub(super) fn root() -> Result<PathBuf, String> {
    Ok(crate::pricing::config_dir()?.join("characters"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Source {
    Gitee,
    GitHub,
}

impl Source {
    fn url(self, pack: &Pack) -> String {
        let repo = match self {
            Self::Gitee => "gitee.com/codezwx/AI-Character-Packs/releases/download/characters",
            Self::GitHub => "raw.githubusercontent.com/codezwx/AI-Character-Packs/main/packs",
        };
        format!("https://{repo}/{}-{}.zip", pack.id, pack.version)
    }

    fn accepts(self, target: &tauri::Url) -> bool {
        target.scheme() == "https"
            && target.username().is_empty()
            && target.password().is_none()
            && target.port_or_known_default() == Some(443)
            && match self {
                Self::Gitee => matches!(target.host_str(), Some("gitee.com" | "foruda.gitee.com")),
                Self::GitHub => target.host_str() == Some("raw.githubusercontent.com"),
            }
    }
}

fn fetch_verified(
    pack: &Pack,
    locale: &str,
    mut fetch: impl FnMut(Source) -> Result<Vec<u8>, String>,
) -> Result<Vec<u8>, String> {
    let sources = sources(locale);
    let mut failures = Vec::new();
    for source in sources {
        match fetch(source) {
            Ok(bytes) if valid_archive(pack, &bytes) => return Ok(bytes),
            Ok(_) => failures.push(format!("{source:?}: invalid size or SHA-256")),
            Err(e) => failures.push(format!("{source:?}: {e}")),
        }
    }
    Err(failures.join(" / "))
}

fn valid_archive(pack: &Pack, bytes: &[u8]) -> bool {
    bytes.len() as u64 == pack.size && format!("{:x}", Sha256::digest(bytes)) == pack.sha256
}

pub(super) fn agent() -> Result<ureq::Agent, String> {
    let mut builder = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(6))
        .timeout(Duration::from_secs(90));
    let configured = crate::net_config::load_proxy_config()?.proxy;
    let proxy = if configured.trim().is_empty() {
        crate::codex::resolve_proxy().unwrap_or_default()
    } else {
        configured
    };
    if !proxy.trim().is_empty() {
        builder = builder.proxy(ureq::Proxy::new(proxy.trim()).map_err(|_| "Invalid proxy")?);
    }
    Ok(builder.build())
}
pub(super) fn sources(locale: &str) -> [Source; 2] {
    if locale == "zh" {
        [Source::Gitee, Source::GitHub]
    } else {
        [Source::GitHub, Source::Gitee]
    }
}
fn download(pack: &Pack, locale: &str) -> Result<Vec<u8>, String> {
    let agent = agent()?;
    fetch_verified(pack, locale, |source| {
        request(&agent, source, source.url(pack), pack.size, 90)
    })
}
pub(super) fn request(
    agent: &ureq::Agent,
    source: Source,
    mut url: String,
    limit: u64,
    seconds: u64,
) -> Result<Vec<u8>, String> {
    let deadline = std::time::Instant::now() + Duration::from_secs(seconds);
    for _ in 0..5 {
        let target = tauri::Url::parse(&url).map_err(|_| "Invalid URL")?;
        if !source.accepts(&target) {
            return Err("Unexpected download host".into());
        }
        let response = agent
            .get(&url)
            .timeout(
                deadline
                    .checked_duration_since(std::time::Instant::now())
                    .ok_or("Timed out")?,
            )
            .set("User-Agent", "AgentHUD")
            .call()
            .map_err(|e| match e {
                ureq::Error::Status(code, _) => format!("HTTP {code}"),
                ureq::Error::Transport(t) => format!("{:?}", t.kind()),
            })?;
        if (300..400).contains(&response.status()) {
            url = target
                .join(response.header("location").ok_or("Missing redirect")?)
                .map_err(|_| "Invalid redirect")?
                .to_string();
            continue;
        }
        if response.status() != 200 {
            return Err("Incomplete download".into());
        }
        let mut data = Vec::new();
        response
            .into_reader()
            .take(limit + 1)
            .read_to_end(&mut data)
            .map_err(|e| e.to_string())?;
        if data.len() as u64 > limit {
            return Err("Download too large".into());
        }
        return Ok(data);
    }
    Err("Too many redirects".into())
}

// Compare the complete extracted tree with a signed historical fingerprint.
// A ZIP receipt alone never authorizes replacing a local directory.
fn plain(path: &Path) -> Option<fs::Metadata> {
    let m = fs::symlink_metadata(path).ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    if m.is_symlink() {
        return None;
    }
    Some(m)
}
fn fingerprint(root: &Path) -> Option<String> {
    let mut rows = Vec::new();
    let mut pending = vec![root.to_owned()];
    let mut left = 128 * 1024 * 1024u64;
    let mut count = 0;
    while let Some(dir) = pending.pop() {
        if !plain(&dir)?.is_dir() {
            return None;
        }
        let mut any = false;
        for f in fs::read_dir(&dir).ok()? {
            any = true;
            count += 1;
            if count > 512 {
                return None;
            }
            let path = f.ok()?.path();
            let meta = plain(&path)?;
            if meta.is_dir() {
                pending.push(path);
                continue;
            }
            if !meta.is_file() {
                return None;
            }
            let name = path.strip_prefix(root).ok()?.to_str()?.replace('\\', "/");
            if name == ".agenthud-pack" {
                continue;
            }
            left = left.checked_sub(meta.len())?;
            let mut sha = Sha256::new();
            if io::copy(
                &mut fs::File::open(&path).ok()?.take(meta.len() + 1),
                &mut sha,
            )
            .ok()?
                != meta.len()
            {
                return None;
            }
            rows.push(format!("{:x}  {}\n", sha.finalize(), name));
        }
        if !any {
            return None;
        }
    }
    rows.sort();
    Some(format!("{:x}", Sha256::digest(rows.concat().as_bytes())))
}
fn original(dir: &Path, id: &str, c: &catalog::Catalog) -> bool {
    let marker = dir.join(".agenthud-pack");
    if !plain(dir).is_some_and(|m| m.is_dir())
        || !plain(&marker).is_some_and(|m| m.is_file() && m.len() == 64)
    {
        return false;
    }
    let Some(entry) = parse_pack_dir(dir, "agenthud") else {
        return false;
    };
    if entry.pack.id != id {
        return false;
    }
    let key = format!("{}-{}.zip", id, entry.pack.pack_version);
    let Some(trusted) = c.archives.get(&key) else {
        return false;
    };
    fs::read_to_string(marker).ok().as_ref() == Some(&trusted.sha256)
        && fingerprint(dir).as_ref() == Some(&trusted.tree)
}
pub(super) fn protected(dir: &Path, item: &catalog::Entry, c: &catalog::Catalog) -> bool {
    if fs::symlink_metadata(dir).is_err() {
        return false;
    }
    if !plain(dir).is_some_and(|m| m.is_dir()) || !dir.join(".agenthud-pack").is_file() {
        return true;
    }
    let Some(local) = parse_pack_dir(dir, "agenthud") else {
        return true;
    };
    local.pack.id != item.pack.id
        || (local.pack.pack_version < item.pack.version && !original(dir, &item.pack.id, c))
}
fn extract(root: &Path, pack: &Pack, bytes: Vec<u8>, c: &catalog::Catalog) -> Result<(), String> {
    if !valid_archive(pack, &bytes) {
        return Err("Character pack integrity check failed".into());
    }
    let stage = tempfile::Builder::new()
        .prefix(".install-")
        .tempdir_in(root)
        .map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
    if zip.len() > 128 {
        return Err("Too many files".into());
    }
    let mut left = 128 * 1024 * 1024u64;
    for i in 0..zip.len() {
        let file = zip.by_index(i).map_err(|e| e.to_string())?;
        if file.is_dir() {
            continue;
        }
        let path = file.enclosed_name().ok_or("Invalid path")?;
        if !path
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
            || !matches!(
                path.extension().and_then(|e| e.to_str()),
                Some("png" | "json")
            )
        {
            return Err("Unexpected file in archive".into());
        }
        let output = stage.path().join(path);
        fs::create_dir_all(output.parent().ok_or("Invalid parent")?).map_err(|e| e.to_string())?;
        let mut out = fs::File::create_new(&output).map_err(|e| e.to_string())?;
        let count = io::copy(&mut file.take(left + 1), &mut out).map_err(|e| e.to_string())?;
        left = left
            .checked_sub(count)
            .ok_or("Unpacked size limit exceeded")?;
    }
    let entry = parse_pack_dir(stage.path(), "agenthud").ok_or("Invalid manifest")?;
    if entry.pack.id != pack.id
        || entry.pack.pack_version != pack.version
        || entry.pack.poses.len() < 5
    {
        return Err("Character pack mismatch".into());
    }
    if fingerprint(stage.path()).as_ref() != Some(&c.entry(&pack.id)?.tree) {
        return Err("Unexpected character files".into());
    }
    fs::write(stage.path().join(".agenthud-pack"), &pack.sha256).map_err(|e| e.to_string())?;
    let dest = root.join(&pack.id);
    let backup = if fs::symlink_metadata(&dest).is_ok() {
        if !original(&dest, &pack.id, c) {
            return Err("Local edits protected".into());
        }
        let tmp = tempfile::Builder::new()
            .prefix(".install-")
            .tempdir_in(root)
            .map_err(|e| e.to_string())?;
        fs::rename(&dest, tmp.path().join("old")).map_err(|e| e.to_string())?;
        Some(tmp.keep().join("old"))
    } else {
        None
    };
    if let Err(err) = fs::rename(stage.path(), &dest) {
        if let Some(old) = backup {
            if !dest.exists() {
                fs::rename(&old, &dest).map_err(|e| format!("{e}: {}", old.display()))?;
            }
        }
        return Err(err.to_string());
    }
    // Recheck the moved tree. A concurrent edit must remain recoverable.
    if let Some(old) = backup {
        if original(&old, &pack.id, c) {
            let _ = fs::remove_dir_all(&old);
            let _ = fs::remove_dir(old.parent().unwrap());
        }
    }
    Ok(())
}

pub(super) fn install(
    root: &Path,
    id: &str,
    locale: &str,
    automatic: bool,
) -> Result<bool, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "Character installer unavailable")?;
    let c = catalog::current();
    let item = c.entry(id)?;
    let dir = root.join(id);
    if root.exists() && !plain(root).is_some_and(|m| m.is_dir()) {
        return Err("Unsafe character root".into());
    }
    if parse_pack_dir(&dir, "agenthud")
        .is_some_and(|p| p.pack.id == id && p.pack.pack_version >= item.pack.version)
    {
        return Ok(false);
    }
    let shadowed = || {
        let cfg = super::load_speed_hud_config();
        let extra: Vec<_> = cfg
            .extra_dirs
            .into_iter()
            .map(|p| (PathBuf::from(p), "extra"))
            .collect();
        super::scan_pack_roots(&extra)
            .iter()
            .any(|p| p.pack.id == id)
    };
    if shadowed() || protected(&dir, item, &c) || (automatic && !dir.exists()) {
        return if automatic {
            Ok(false)
        } else {
            Err("Local character protected".into())
        };
    }
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let bytes = download(&item.pack, locale)?;
    if shadowed() || (automatic && (!dir.exists() || !catalog::auto_updates_enabled())) {
        return Ok(false);
    }
    extract(root, &item.pack, bytes, &c)?;
    Ok(true)
}

#[tauri::command]
pub async fn install_speed_character(
    app: AppHandle,
    id: String,
    locale: Option<String>,
) -> Result<(), String> {
    let dir = root()?;
    tauri::async_runtime::spawn_blocking(move || {
        install(&dir, &id, locale.as_deref().unwrap_or("zh"), false)
    })
    .await
    .map_err(|e| e.to_string())??;
    let _ = app.emit("zbar://speed-packs-changed", ());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mirror_order_and_integrity_fallback() {
        let bytes = b"fixture";
        let pack = Pack {
            id: "demo".into(),
            version: 2,
            size: bytes.len() as u64,
            sha256: format!("{:x}", Sha256::digest(bytes)),
        };
        for (locale, primary, secondary) in [
            ("zh", Source::Gitee, Source::GitHub),
            ("en", Source::GitHub, Source::Gitee),
        ] {
            let mut attempts = vec![];
            let data = fetch_verified(&pack, locale, |s| {
                attempts.push(s);
                if s == primary {
                    Ok(b"invalid".to_vec())
                } else {
                    Ok(bytes.to_vec())
                }
            })
            .unwrap();
            assert_eq!(data, bytes);
            assert_eq!(attempts, [primary, secondary]);
            attempts.clear();
            let error = fetch_verified(&pack, locale, |s| {
                attempts.push(s);
                Err("404".into())
            })
            .unwrap_err();
            assert_eq!(error, format!("{primary:?}: 404 / {secondary:?}: 404"));
            assert_eq!(attempts, [primary, secondary]);
            assert!(fetch_verified(&pack, locale, |_| Ok(vec![])).is_err());
        }
    }

    #[test]
    fn mirror_hosts_are_scoped() {
        let c = catalog::builtin();
        let pack = &c.entry("gpt").unwrap().pack;
        assert_eq!(
            Source::Gitee.url(pack),
            "https://gitee.com/codezwx/AI-Character-Packs/releases/download/characters/gpt-4.zip"
        );
        assert_eq!(
            Source::GitHub.url(pack),
            "https://raw.githubusercontent.com/codezwx/AI-Character-Packs/main/packs/gpt-4.zip"
        );
        for src in [Source::GitHub, Source::Gitee] {
            assert!(src.accepts(&tauri::Url::parse(&src.url(pack)).unwrap()));
            for bad in [
                "https://github.com/",
                "https://release-assets.githubusercontent.com/",
                "https://github.com.bad.example/",
                "http://gitee.com/",
                "https://gitee.com:444/",
                "https://user@github.com/",
            ] {
                assert!(!src.accepts(&tauri::Url::parse(bad).unwrap()));
            }
        }
        let cdn = tauri::Url::parse("https://foruda.gitee.com/asset").unwrap();
        assert!(Source::Gitee.accepts(&cdn));
        assert!(!Source::GitHub.accepts(&cdn));
    }

    #[test]
    fn refuses_unknown_or_damaged_packs() {
        let c = catalog::builtin();
        assert!(c.entry("../gpt").is_err());
        let tmp = tempfile::tempdir().unwrap();
        assert!(extract(tmp.path(), &c.entry("gpt").unwrap().pack, vec![0], &c).is_err());
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 0);
    }

    #[test]
    #[ignore = "downloads from the publisher into an isolated temporary directory"]
    fn clean_install() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("characters");
        for id in ["gpt", "deepseek"] {
            let locale = if id == "gpt" { "zh" } else { "en" };
            install(&root, id, locale, false).unwrap();
            install(&root, id, locale, false).unwrap();
            let entry = parse_pack_dir(&root.join(id), "agenthud").unwrap();
            assert_eq!(entry.pack.poses.len(), 5);
            assert_eq!(entry.pack.states.len(), 6);
        }
    }
}

#[cfg(test)]
mod update_tests {
    use super::*;
    use std::io::Write;
    // Synthetic temporary fixtures exercise the exact production installation path.
    fn fixture(c: &mut catalog::Catalog, version: i64) -> Vec<u8> {
        let manifest = serde_json::json!({"id":"gpt","version":1,"packVersion":version,
            "format":"agent-speed-character-pack","poses":{"idle":"pose","boost":"pose",
            "cruise":"pose","overdrive":"pose","redline":"pose"}});
        let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("pose")).unwrap();
        for (path, data) in [
            ("manifest.json", manifest.to_string()),
            ("pose/rig.json", "{}".into()),
            ("pose/atlas.png", version.to_string()),
        ] {
            archive
                .start_file(path, zip::write::SimpleFileOptions::default())
                .unwrap();
            archive.write_all(data.as_bytes()).unwrap();
            fs::write(dir.path().join(path), data).unwrap()
        }
        let bytes = archive.finish().unwrap().into_inner();
        let item = c.packs.iter_mut().find(|p| p.pack.id == "gpt").unwrap();
        item.pack.version = version;
        item.pack.sha256 = format!("{:x}", Sha256::digest(&bytes));
        item.pack.size = bytes.len() as u64;
        item.tree = fingerprint(dir.path()).unwrap();
        c.archives.insert(
            format!("gpt-{version}.zip"),
            catalog::Fingerprint {
                sha256: item.pack.sha256.clone(),
                tree: item.tree.clone(),
            },
        );
        bytes
    }
    #[test]
    fn only_unchanged_managed_packs_can_be_replaced() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("gpt");
        let mut c = catalog::builtin();
        let old = fixture(&mut c, 4);
        extract(root.path(), &c.entry("gpt").unwrap().pack, old, &c).unwrap();
        let new = fixture(&mut c, 5);
        let item = c.entry("gpt").unwrap();
        let update = || extract(root.path(), &item.pack, new.clone(), &c);
        assert!(original(&dir, "gpt", &c));
        let marker = dir.join(".agenthud-pack");
        let receipt = fs::read(&marker).unwrap();
        fs::remove_file(&marker).unwrap();
        assert!(update().is_err());
        assert!(!marker.exists());
        fs::write(&marker, receipt).unwrap();
        fs::write(dir.join("my-notes.txt"), "keep").unwrap();
        assert!(protected(&dir, item, &c));
        assert!(update().is_err());
        assert_eq!(
            fs::read_to_string(dir.join("my-notes.txt")).unwrap(),
            "keep"
        );
        fs::remove_file(dir.join("my-notes.txt")).unwrap();
        let atlas = dir.join("pose/atlas.png");
        fs::write(&atlas, "edited").unwrap();
        assert!(update().is_err());
        assert_eq!(fs::read_to_string(&atlas).unwrap(), "edited");
        fs::remove_file(&atlas).unwrap();
        assert!(update().is_err());
        fs::write(&atlas, "4").unwrap();
        assert!(!protected(&dir, item, &c));
        update().unwrap();
        assert!(original(&dir, "gpt", &c));
        assert_eq!(fs::read_to_string(atlas).unwrap(), "5");
        assert_eq!(
            parse_pack_dir(&dir, "agenthud").unwrap().pack.pack_version,
            5
        );
    }
}
