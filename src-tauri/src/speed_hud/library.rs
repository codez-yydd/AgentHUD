//! Pinned metadata from https://github.com/zoefix/agent-speed/releases/tag/characters.
//! Artwork stays in the publisher's archives. AgentHUD owns only its local cache.
use super::{parse_pack_dir, valid_pack_id};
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

#[derive(Deserialize)]
struct Pack {
    id: String,
    version: i64,
    size: u64,
    sha256: String,
}

pub(super) fn root() -> Result<PathBuf, String> {
    Ok(crate::pricing::config_dir()?.join("characters"))
}

fn lookup(id: &str) -> Result<Pack, String> {
    serde_json::from_str::<Vec<Pack>>(include_str!("catalog.json"))
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|p| p.id == id && valid_pack_id(id))
        .ok_or_else(|| "Unknown character pack".to_string())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Source {
    Gitee,
    GitHub,
    Upstream,
}

impl Source {
    fn url(self, pack: &Pack) -> String {
        let repo = match self {
            Self::Gitee => "gitee.com/codezwx/AI-Character-Packs/releases/download/characters",
            Self::GitHub => "raw.githubusercontent.com/codezwx/AI-Character-Packs/main/packs",
            Self::Upstream => "github.com/zoefix/agent-speed/releases/download/characters",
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
                Self::Upstream => matches!(
                    target.host_str(),
                    Some(
                        "github.com"
                            | "objects.githubusercontent.com"
                            | "release-assets.githubusercontent.com"
                    )
                ),
            }
    }
}

fn fetch_verified(
    pack: &Pack,
    locale: &str,
    mut fetch: impl FnMut(Source) -> Result<Vec<u8>, String>,
) -> Result<Vec<u8>, String> {
    let sources = if locale == "zh" {
        [Source::Gitee, Source::GitHub, Source::Upstream]
    } else {
        [Source::GitHub, Source::Gitee, Source::Upstream]
    };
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

fn download(pack: &Pack, locale: &str) -> Result<Vec<u8>, String> {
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
    let agent = builder.build();
    fetch_verified(pack, locale, |source| download_from(&agent, pack, source))
}

fn download_from(agent: &ureq::Agent, pack: &Pack, source: Source) -> Result<Vec<u8>, String> {
    let mut url = source.url(pack);
    let deadline = std::time::Instant::now() + Duration::from_secs(90);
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
        let mut data = Vec::with_capacity(pack.size as usize);
        response
            .into_reader()
            .take(pack.size + 1)
            .read_to_end(&mut data)
            .map_err(|e| e.to_string())?;
        return Ok(data);
    }
    Err("Too many redirects".into())
}

fn extract(root: &Path, pack: &Pack, bytes: Vec<u8>) -> Result<(), String> {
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
    fs::write(stage.path().join(".agenthud-pack"), &pack.sha256).map_err(|e| e.to_string())?;
    let dest = root.join(&pack.id);
    // Preserve a damaged/older folder until the replacement is ready.
    let old = if dest.exists() {
        if !dest.join(".agenthud-pack").is_file() {
            return Err("A user folder already occupies this pack path".into());
        }
        let backup = tempfile::Builder::new()
            .prefix(".install-")
            .tempdir_in(root)
            .map_err(|e| e.to_string())?;
        fs::rename(&dest, backup.path().join("old")).map_err(|e| e.to_string())?;
        Some(backup)
    } else {
        None
    };
    if let Err(e) = fs::rename(stage.path(), &dest) {
        if let Some(dir) = old {
            let backup = dir.keep().join("old");
            fs::rename(backup, &dest).map_err(|e| e.to_string())?;
        }
        return Err(e.to_string());
    }
    Ok(())
}

fn install(root: &Path, id: &str, locale: &str) -> Result<(), String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let pack = lookup(id)?;
    let _guard = LOCK.lock().map_err(|_| "Character installer unavailable")?;
    if parse_pack_dir(&root.join(id), "agenthud").is_some_and(|p| {
        p.pack.id == id && p.pack.pack_version >= pack.version && p.pack.poses.len() >= 5
    }) {
        return Ok(());
    }
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    extract(root, &pack, download(&pack, locale)?)
}

#[tauri::command]
pub async fn install_speed_character(
    app: AppHandle,
    id: String,
    locale: Option<String>,
) -> Result<(), String> {
    let dir = root()?;
    tauri::async_runtime::spawn_blocking(move || {
        install(&dir, &id, locale.as_deref().unwrap_or("zh"))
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
            fetch_verified(&pack, locale, |s| {
                attempts.push(s);
                if s == Source::Upstream {
                    Ok(bytes.to_vec())
                } else {
                    Err("404".into())
                }
            })
            .unwrap();
            assert_eq!(attempts, [primary, secondary, Source::Upstream]);
            assert!(fetch_verified(&pack, locale, |_| Ok(vec![])).is_err());
        }
    }

    #[test]
    fn mirror_hosts_are_scoped() {
        let pack = lookup("gpt").unwrap();
        assert_eq!(
            Source::Gitee.url(&pack),
            "https://gitee.com/codezwx/AI-Character-Packs/releases/download/characters/gpt-4.zip"
        );
        for src in [Source::GitHub, Source::Gitee, Source::Upstream] {
            assert!(src.accepts(&tauri::Url::parse(&src.url(&pack)).unwrap()));
            for bad in [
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
        assert!(!Source::Upstream.accepts(&cdn));
    }

    #[test]
    fn refuses_unknown_or_damaged_packs() {
        assert!(lookup("../gpt").is_err());
        let tmp = tempfile::tempdir().unwrap();
        assert!(extract(tmp.path(), &lookup("gpt").unwrap(), vec![0]).is_err());
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 0);
    }

    #[test]
    #[ignore = "downloads from the publisher into an isolated temporary directory"]
    fn clean_install() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("characters");
        for id in ["gpt", "deepseek"] {
            let locale = if id == "gpt" { "zh" } else { "en" };
            install(&root, id, locale).unwrap();
            install(&root, id, locale).unwrap();
            let entry = parse_pack_dir(&root.join(id), "agenthud").unwrap();
            assert_eq!(entry.pack.poses.len(), 5);
            assert_eq!(entry.pack.states.len(), 6);
        }
    }
}
