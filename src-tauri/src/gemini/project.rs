//! Resolve the project for this OAuth profile only. A desktop process has
//! no reliable CLI working directory. Never search unrelated workspaces.
use std::io::{ErrorKind, Read};
use std::path::Path;

const MAX_ENV_BYTES: u64 = 64 * 1024;

fn profile_env(home: &Path) -> Result<String, ()> {
    let path = home.join(".env");
    match path.metadata() {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(String::new()),
        Ok(meta) if meta.is_file() && meta.len() <= MAX_ENV_BYTES => {}
        _ => return Err(()),
    }
    let mut text = String::new();
    std::fs::File::open(path)
        .map_err(|_| ())?
        .take(MAX_ENV_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|_| ())?;
    if text.len() as u64 > MAX_ENV_BYTES {
        return Err(());
    }
    Ok(text)
}

// Ignore unrelated assignments, including lines inside quoted multiline
// values. Keep only the last assignment of each supported variable.
fn assignments(file: &str) -> (Option<&str>, Option<&str>) {
    let (mut primary, mut alias) = (None, None);
    let mut lines = file.trim_start_matches('\u{feff}').lines();
    while let Some(line) = lines.next() {
        let line = line.trim_start();
        if line.starts_with('#') {
            continue;
        }
        let Some((name, raw)) = line.split_once('=') else {
            continue;
        };
        let name = name
            .strip_prefix("export ")
            .or_else(|| name.strip_prefix("export\t"))
            .unwrap_or(name)
            .trim();
        let raw = raw.trim();
        let value = match raw.chars().next() {
            Some(quote @ ('"' | '\'' | '\x60')) => {
                let content = &raw[1..];
                if let Some((value, tail)) = content.split_once(quote) {
                    if tail.trim().is_empty() || tail.trim_start().starts_with('#') {
                        value
                    } else {
                        raw
                    }
                } else {
                    // A project ID cannot span lines. Retain the unmatched
                    // quote so validation fails if this selector is chosen.
                    lines.find(|line| line.contains(quote));
                    raw
                }
            }
            _ => raw.split_once('#').map_or(raw, |(value, _)| value.trim()),
        };
        match name {
            "GOOGLE_CLOUD_PROJECT" => primary = Some(value),
            "GOOGLE_CLOUD_PROJECT_ID" => alias = Some(value),
            _ => {}
        }
    }
    (primary, alias)
}

// Like Gemini CLI, preserve inherited variables of the same name, then
// prefer GOOGLE_CLOUD_PROJECT. Only accept literal IDs, never expand a shell
// expression or silently switch to auto-discovery on invalid configuration.
pub(super) fn resolve(
    home: &Path,
    primary: Option<&str>,
    alias: Option<&str>,
) -> Result<Option<String>, ()> {
    let file = if primary.is_some_and(|p| !p.trim().is_empty())
        || (primary.is_some() && alias.is_some())
    {
        String::new()
    } else {
        profile_env(home)?
    };
    let (file_primary, file_alias) = assignments(&file);
    let id = primary
        .or(file_primary)
        .filter(|s| !s.trim().is_empty())
        .or(alias)
        .or(file_alias)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(id) = id else { return Ok(None) };
    if id.len() > 128
        || id.bytes().all(|c| c.is_ascii_digit())
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.' | b':'))
    {
        return Err(());
    }
    Ok(Some(id.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_precedence_and_profile_scope() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join(".gemini");
        std::fs::create_dir(&home).unwrap();
        std::fs::write(root.path().join(".env"), "GOOGLE_CLOUD_PROJECT=unrelated").unwrap();
        let read = |primary, alias| resolve(&home, primary, alias).unwrap();
        assert_eq!(read(None, None), None);
        let profile = concat!(
            "\u{feff}export GOOGLE_CLOUD_PROJECT_ID='alias-id'\r\n",
            "GOOGLE_CLOUD_PROJECT=older\n",
            " export GOOGLE_CLOUD_PROJECT = \"file-id\" # comment\n",
            "OTHER='multiline\nGOOGLE_CLOUD_PROJECT=ignored\n'\n",
        );
        std::fs::write(home.join(".env"), profile).unwrap();
        assert_eq!(read(None, None).as_deref(), Some("file-id"));
        assert_eq!(read(Some("app-id"), None).as_deref(), Some("app-id"));
        assert_eq!(read(None, Some("app-alias")).as_deref(), Some("file-id"));
        assert_eq!(
            read(Some(""), Some("app-alias")).as_deref(),
            Some("app-alias")
        );
        assert_eq!(read(Some(""), None).as_deref(), Some("alias-id"));
    }

    #[test]
    fn bad_selectors_do_not_fall_back_or_expand() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        for id in [
            "123456",
            "$OTHER",
            "$(command)",
            "bad id",
            "\"unterminated",
            "a/b",
        ] {
            std::fs::write(home.join(".env"), format!("GOOGLE_CLOUD_PROJECT={id}")).unwrap();
            assert!(resolve(home, None, Some("fallback")).is_err());
        }
        std::fs::write(home.join(".env"), vec![b' '; MAX_ENV_BYTES as usize + 1]).unwrap();
        assert!(resolve(home, None, None).is_err());
        assert!(resolve(home, Some("app-id"), None).is_ok());
    }
}
