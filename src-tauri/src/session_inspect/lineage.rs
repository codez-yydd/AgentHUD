//! Optional local task view. Never infer a relationship from timing, project,
//! fork history, titles or shared context. Keep the accounting rows independent.
use super::{LiveSession, TaskCostBreakdown};
use crate::request_logs::RequestLogRow;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
pub struct TaskRequest {
    row_key: String,
    ts: i64,
    model_id: String,
    input: i64,
    output: i64,
    cache_read: i64,
    retry_count: i64,
    cost_usd: Option<f64>,
    cost_cny: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cost_breakdown: Option<TaskCostBreakdown>,
    status: Option<String>,
}

pub(super) const RECENT_LIMIT: usize = 100;
pub(super) const TOP_LIMIT: usize = 3;

pub(super) fn task_request(
    row: &RequestLogRow,
    input: i64,
    cost_usd: Option<f64>,
    fx: f64,
    cost_breakdown: Option<TaskCostBreakdown>,
) -> TaskRequest {
    TaskRequest {
        row_key: row.row_key.clone(),
        ts: row.started_at,
        model_id: row.model_id.clone(),
        input,
        output: row.output_tokens.max(0),
        cache_read: row.cache_read_tokens.max(0),
        retry_count: row.retry_count.max(0),
        cost_usd,
        cost_cny: cost_usd.map(|usd| usd * fx),
        cost_breakdown,
        status: row.status.clone(),
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 36 && uuid::Uuid::parse_str(id).is_ok_and(|v| !v.is_nil())
}

pub(crate) fn read_meta(file: &std::fs::File) -> Option<serde_json::Value> {
    const LIMIT: u64 = 512 * 1024;
    let mut first = Vec::new();
    let n = BufReader::new(file.take(LIMIT))
        .read_until(b'\n', &mut first)
        .ok()?;
    if n as u64 == LIMIT {
        return None;
    }
    let meta: serde_json::Value = serde_json::from_slice(&first).ok()?;
    if meta["type"] != "session_meta" {
        return None;
    }
    Some(meta)
}

// The rollout file name is the importer key. Only payload.id identifies
// the actual thread when it differs from that key.
fn codex_header(path: &Path, file_id: &str) -> Option<(String, Option<String>)> {
    let meta = read_meta(&std::fs::File::open(path).ok()?)?;
    let payload = meta["payload"].as_object()?;
    let thread = match payload.get("id") {
        None => file_id,
        Some(value) => value.as_str()?,
    };
    if !valid_id(thread) {
        return None;
    }
    let mut parent = None;
    for field in [
        payload.get("parent_thread_id"),
        payload
            .get("source")
            .and_then(|v| v.pointer("/subagent/thread_spawn/parent_thread_id")),
    ]
    .into_iter()
    .flatten()
    .filter(|v| !v.is_null())
    {
        let id = field.as_str()?;
        if !valid_id(id) || id == thread || id == file_id || parent.is_some_and(|p| p != id) {
            return None;
        }
        parent = Some(id);
    }
    Some((thread.to_owned(), parent.map(str::to_owned)))
}

// An agent file belongs to the owning Claude session. This directory
// does not say which nested subagent made the immediate call.
pub(super) fn claude_owner(relative: &Path) -> Option<(&std::ffi::OsStr, &str)> {
    let parts: Vec<_> = relative.components().collect();
    let [Component::Normal(project), Component::Normal(owner), Component::Normal(dir), Component::Normal(name)] =
        parts.as_slice()
    else {
        return None;
    };
    let id = owner.to_str()?;
    let agent = name.to_str()?.strip_suffix(".jsonl")?;
    if *dir == "subagents"
        && valid_id(id)
        && agent != id
        && (agent.strip_prefix("agent-").is_some_and(|a| !a.is_empty()) || valid_id(agent))
    {
        Some((project, id))
    } else {
        None
    }
}

#[derive(Debug, PartialEq)]
enum Link {
    Parent(String),
    Missing,
}

// Do not accept a path from the webview. Both views must resolve the same
// unique importer key, even if the corresponding transcript was moved.
pub(super) type IndexedPaths = HashMap<String, Option<PathBuf>>;

pub(super) fn record_path(paths: &mut IndexedPaths, id: String, path: PathBuf) {
    // Multiple indexed files for one ledger key are ambiguous.
    paths.entry(id).and_modify(|p| *p = None).or_insert(Some(path));
}

pub(super) fn indexed_paths(
    conn: &rusqlite::Connection,
    source: &str,
    active: &HashSet<&str>,
) -> rusqlite::Result<HashMap<String, Option<PathBuf>>> {
    let mut paths: HashMap<String, Option<PathBuf>> = HashMap::new();
    let mut stmt = conn.prepare("SELECT path FROM file_progress")?;
    for row in stmt.query_map([], |r| r.get::<_, String>(0))? {
        let path = PathBuf::from(row?);
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let id = if source == "codex" {
            crate::codex::session_id_from_filename(&path)
        } else {
            path.file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        };
        if active.contains(id.as_str()) {
            record_path(&mut paths, id, path);
        }
    }
    Ok(paths)
}

pub(super) fn checked_relative<'a>(root: &Path, path: &'a Path) -> Option<&'a Path> {
    let relative = path.strip_prefix(root).ok()?;
    relative
        .components()
        .all(|part| matches!(part, Component::Normal(_)))
        .then_some(relative)
}

pub(super) fn readable_log(real_root: &Path, relative: &Path, path: &Path) -> bool {
    path.canonicalize().ok().as_ref() == Some(&real_root.join(relative)) && path.is_file()
}

#[derive(Default)]
struct Resolved {
    links: HashMap<String, Link>,
    keys: HashMap<String, String>,
}

#[cfg(test)]
fn resolve(
    conn: &rusqlite::Connection,
    root: &Path,
    source: &str,
    active: &HashSet<&str>,
) -> rusqlite::Result<Resolved> {
    Ok(resolve_paths(root, source, active, indexed_paths(conn, source, active)?))
}

fn resolve_paths(root: &Path, source: &str, active: &HashSet<&str>, paths: IndexedPaths) -> Resolved {
    let mut resolved = Resolved::default();
    let Ok(real_root) = root.canonicalize() else {
        return resolved;
    };
    let mut aliases: HashMap<String, Option<&str>> = HashMap::new();
    let mut parents = Vec::new();
    for (id, path) in &paths {
        let Some(path) = path else { continue };
        let Some(relative) = checked_relative(root, path) else {
            continue;
        };
        if readable_log(&real_root, relative, path) {
            resolved
                .keys
                .insert(id.clone(), super::task_key(source, path));
        }
        if source == "claude" {
            if let Some((project, owner)) = claude_owner(relative) {
                let main = root.join(project).join(format!("{owner}.jsonl"));
                let link = if paths.get(owner).and_then(Option::as_ref) == Some(&main) {
                    Link::Parent(owner.to_owned())
                } else {
                    Link::Missing
                };
                resolved.links.insert(id.clone(), link);
            }
        } else {
            if !path
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("rollout-"))
                || !resolved.keys.contains_key(id)
            {
                continue;
            }
            if let Some((thread, parent)) = codex_header(path, id) {
                aliases
                    .entry(thread)
                    .and_modify(|v| *v = None)
                    .or_insert(Some(id));
                if let Some(parent) = parent {
                    parents.push((id, parent));
                }
            }
        }
    }
    for (id, parent) in parents {
        let link = match aliases.get(&parent) {
            Some(Some(key)) if *key == parent || !active.contains(parent.as_str()) => {
                Link::Parent(key.to_string())
            }
            _ => Link::Missing,
        };
        resolved.links.insert(id.clone(), link);
    }
    resolved
}

pub(super) fn attach(
    sessions: &mut [LiveSession],
    conn: &rusqlite::Connection,
    source: &str,
    indexed: Option<IndexedPaths>,
) {
    let root = match source {
        "codex" => crate::codex::sessions_dir(),
        "claude" => crate::claude::projects_dir(),
        _ => return,
    };
    let Ok(root) = root else { return };
    let active: HashSet<_> = sessions.iter()
        .map(|s| s.session_id.as_str())
        .filter(|id| !id.is_empty())
        .collect();
    if active.is_empty() {
        return;
    }
    let paths = match indexed {
        Some(mut paths) => {
            // Inherited or duplicate rows may have removed a whole session.
            paths.retain(|id, _| active.contains(id.as_str()));
            paths
        }
        None => match indexed_paths(conn, source, &active) {
            Ok(paths) => paths,
            Err(_) => return,
        },
    };
    let mut resolved = resolve_paths(&root, source, &active, paths);
    for session in sessions {
        session.task_key = resolved.keys.remove(&session.session_id);
        match resolved.links.remove(&session.session_id) {
            Some(Link::Parent(id)) => session.parent_session_id = Some(id),
            Some(Link::Missing) => session.parent_missing = true,
            None => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const ROOT: &str = "00000000-0000-4000-8000-000000000001";
    const CHILD: &str = "00000000-0000-4000-8000-000000000002";
    const OTHER: &str = "00000000-0000-4000-8000-000000000003";

    use super::super::fixture::Fixture;
    impl Fixture {
        fn links(&self, source: &str, ids: &[&str]) -> HashMap<String, Link> {
            resolve(&self.db, &self.dir, source, &ids.iter().copied().collect())
                .unwrap()
                .links
        }
        fn codex(&self, file: &str, payload: serde_json::Value) {
            self.index(
                &format!("rollout-t-{file}.jsonl"),
                &format!(
                    r#"{{"type":"session_meta","payload":{payload}}}
{{"type":"response_item","content":"ignored"}}"#
                ),
            );
        }
    }
    #[test]
    fn reminder_key_requires_one_registered_file_and_the_same_source() {
        let f = Fixture::new();
        let path = format!("proj/{ROOT}.jsonl");
        f.index(&path, "");
        let key = crate::session_inspect::task_key("claude", &f.dir.join(&path));
        let read = || {
            resolve(&f.db, &f.dir, "claude", &HashSet::from([ROOT]))
                .unwrap()
                .keys
        };
        assert_eq!(read()[ROOT], key);
        assert_ne!(
            crate::session_inspect::task_key("codex", &f.dir.join(&path)),
            key
        );
        f.index(&format!("other/{ROOT}.jsonl"), "");
        assert!(!read().contains_key(ROOT));
    }

    #[test]
    fn codex_links_direct_and_nested_metadata_only_with_unique_identity() {
        let f = Fixture::new();
        f.codex(OTHER, serde_json::json!({"id": ROOT}));
        for payload in [
            serde_json::json!({"id": CHILD,"parent_thread_id": ROOT}),
            serde_json::json!({"id": CHILD,"source":{"subagent":{"thread_spawn":{"parent_thread_id": ROOT}}}}),
        ] {
            f.codex(CHILD, payload);
            assert_eq!(
                f.links("codex", &[OTHER, CHILD])[CHILD],
                Link::Parent(OTHER.into())
            );
            assert_eq!(f.links("codex", &[CHILD])[CHILD], Link::Missing);
        }
        f.codex(ROOT, serde_json::json!({"id": ROOT}));
        assert_eq!(
            f.links("codex", &[ROOT, OTHER, CHILD])[CHILD],
            Link::Missing
        );
    }

    #[test]
    fn codex_ignores_forks_invalid_self_and_conflicting_ids_and_large_headers() {
        let f = Fixture::new();
        f.codex(ROOT, serde_json::json!({"id": ROOT}));
        for payload in [
            serde_json::json!({"id": CHILD,"session_id": ROOT,"forked_from_id": ROOT}),
            serde_json::json!({"id": CHILD,"parent_thread_id": CHILD}),
            serde_json::json!({"id": CHILD,"parent_thread_id": "invalid"}),
            serde_json::json!({"id": CHILD,"parent_thread_id": ROOT, "source":{"subagent":{"thread_spawn":{"parent_thread_id": OTHER}}}}),
            serde_json::json!({"id": CHILD,"parent_thread_id": ROOT,"instructions":"x".repeat(512*1024)}),
        ] {
            f.codex(CHILD, payload);
            assert!(f.links("codex", &[ROOT, CHILD]).is_empty());
        }
    }

    #[test]
    fn codex_never_uses_a_parent_from_outside_the_configured_root() {
        let f = Fixture::new();
        let outside = Fixture::new();
        outside.codex(ROOT, serde_json::json!({"id": ROOT}));
        let other = outside.dir.join(format!("rollout-t-{ROOT}.jsonl"));
        f.db.execute(
            "INSERT INTO file_progress VALUES (?)",
            [other.to_str().unwrap()],
        )
        .unwrap();
        f.codex(
            CHILD,
            serde_json::json!({"id": CHILD, "parent_thread_id": ROOT}),
        );
        assert_eq!(f.links("codex", &[ROOT, CHILD])[CHILD], Link::Missing);
    }

    #[test]
    fn claude_requires_matching_project_and_unambiguous_owner() {
        let f = Fixture::new();
        let child = "agent-a12";
        f.index(&format!("proj/{ROOT}/subagents/{child}.jsonl"), "");
        f.index(&format!("proj/{ROOT}.jsonl"), "");
        f.index(&format!("proj/{ROOT}/other/agent-b.jsonl"), "");
        assert_eq!(f.links("claude", &[child])[child], Link::Missing);
        assert_eq!(
            f.links("claude", &[ROOT, child, "agent-b"]),
            HashMap::from([(child.into(), Link::Parent(ROOT.into()))])
        );
        f.index(&format!("proj/{OTHER}/subagents/{child}.jsonl"), "");
        assert!(f.links("claude", &[ROOT, child]).is_empty());
        f.index(&format!("other/{ROOT}/subagents/agent-c.jsonl"), "");
        assert_eq!(
            f.links("claude", &[ROOT, "agent-c"])["agent-c"],
            Link::Missing
        );
    }
}
