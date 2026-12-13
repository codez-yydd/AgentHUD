//! Read tool timing only for the selected local session. Raw IDs exist only
//! while matching events. Never return log paths, commands or result text.
use super::lineage;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const MAX_BYTES: u64 = 8 * 1024 * 1024;
const MAX_LINE: usize = 512 * 1024;
const MAX_ROWS: usize = 100;

#[derive(Debug, Serialize)]
pub(crate) struct ToolFeed {
    calls: Vec<ToolCall>,
    partial: bool,
}

#[derive(Debug, Default, Serialize)]
struct ToolCall {
    name: Option<&'static str>,
    started_at: Option<i64>,
    ended_at: Option<i64>,
    failed: bool,
}

fn timestamp(value: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value.as_str()?)
        .ok()
        .map(|t| t.timestamp_millis())
}

// Custom names can contain private plugin/server identifiers. Only send
// known built-ins to the dashboard, never a string taken from a transcript.
fn display_name(name: &str) -> &'static str {
    const BUILT_INS: &[&str] = &[
        "exec_command",
        "write_stdin",
        "apply_patch",
        "shell",
        "shell_command",
        "update_plan",
        "view_image",
        "spawn_agent",
        "send_input",
        "wait",
        "close_agent",
        "request_user_input",
        "list_mcp_resources",
        "read_mcp_resource",
        "Bash",
        "Read",
        "Write",
        "Edit",
        "MultiEdit",
        "Glob",
        "Grep",
        "Task",
        "Agent",
        "WebFetch",
        "WebSearch",
        "NotebookEdit",
        "TodoWrite",
        "Skill",
        "AskUserQuestion",
        "ToolSearch",
        "TaskCreate",
        "TaskUpdate",
        "TaskList",
        "TaskGet",
    ];
    let name = name.strip_prefix("functions.").unwrap_or(name);
    if name.starts_with("mcp__") || name.starts_with("mcp.") {
        return "MCP";
    }
    BUILT_INS
        .iter()
        .copied()
        .find(|&n| n == name)
        .unwrap_or("other")
}

#[derive(Default)]
struct Events {
    // None marks conflicting endpoints. Reusing an ID must not manufacture
    // a duration by joining different invocations.
    pairs: HashMap<(&'static str, String), Option<ToolCall>>,
    partial: bool,
}

impl Events {
    fn add(&mut self, kind: &'static str, id: &Value, at: i64, name: Option<&str>, failed: bool) {
        let Some(id) = id
            .as_str()
            .filter(|id| !id.trim().is_empty() && id.len() <= 256)
        else {
            self.partial = true;
            return;
        };
        let pair = self
            .pairs
            .entry((kind, id.to_owned()))
            .or_insert_with(|| Some(ToolCall::default()));
        let Some(row) = pair else { return };
        if let Some(name) = name {
            let label = display_name(name);
            if row.started_at.is_some() && (row.started_at != Some(at) || row.name != Some(label)) {
                *pair = None;
                self.partial = true;
                return;
            }
            row.started_at = Some(at);
            row.name = Some(label);
        } else {
            if row.ended_at.is_some() && (row.ended_at != Some(at) || row.failed != failed) {
                *pair = None;
                self.partial = true;
                return;
            }
            row.ended_at = Some(at);
            row.failed = failed;
        }
    }

    fn codex(&mut self, line: &Value, at: i64) {
        if line["type"] != "response_item" {
            return;
        }
        let p = &line["payload"];
        let (kind, start) = match p["type"].as_str() {
            Some("function_call") => ("function", true),
            Some("function_call_output") => ("function", false),
            Some("custom_tool_call") => ("custom", true),
            Some("custom_tool_call_output") => ("custom", false),
            _ => return,
        };
        let name = start.then(|| p["name"].as_str().unwrap_or_default());
        self.add(kind, &p["call_id"], at, name, false);
    }

    fn claude(&mut self, line: &Value, at: i64, owner: &str) {
        // Copied history from another session is not local activity.
        if line["sessionId"].as_str().is_some_and(|id| id != owner) {
            return;
        }
        let Some(blocks) = line["message"]["content"].as_array() else {
            return;
        };
        for block in blocks {
            match (line["type"].as_str(), block["type"].as_str()) {
                (Some("assistant"), Some("tool_use")) => self.add(
                    "claude",
                    &block["id"],
                    at,
                    Some(block["name"].as_str().unwrap_or_default()),
                    false,
                ),
                (Some("user"), Some("tool_result")) => self.add(
                    "claude",
                    &block["tool_use_id"],
                    at,
                    None,
                    block["is_error"] == true,
                ),
                _ => {}
            }
        }
    }

    fn finish(mut self) -> ToolFeed {
        let mut calls: Vec<_> = self
            .pairs
            .into_iter()
            .filter_map(|(key, row)| {
                let row = row?;
                if matches!((row.started_at, row.ended_at), (Some(a), Some(b)) if b < a) {
                    self.partial = true;
                    return None;
                }
                Some((key, row))
            })
            .collect();
        calls.sort_unstable_by(|(id_a, a), (id_b, b)| {
            b.ended_at
                .or(b.started_at)
                .cmp(&a.ended_at.or(a.started_at))
                .then_with(|| id_a.cmp(id_b))
        });
        ToolFeed {
            partial: self.partial || calls.len() > MAX_ROWS,
            calls: calls
                .into_iter()
                .take(MAX_ROWS)
                .map(|(_, row)| row)
                .collect(),
        }
    }
}

fn scan(mut file: File, claude_owner: Option<&str>, mut from: i64, to: i64) -> Option<ToolFeed> {
    if claude_owner.is_none() {
        let meta = lineage::read_meta(&file)?;
        let p = meta["payload"].as_object()?;
        // A fork may contain a verbatim prefix from another rollout. If its
        // boundary is unknown, fail closed instead of replaying that prefix.
        if ["history_base", "forked_from_id", "parent_thread_id"]
            .iter()
            .any(|key| p.get(*key).is_some_and(|v| !v.is_null()))
            || meta
                .pointer("/payload/source/subagent/thread_spawn")
                .is_some()
        {
            let created = timestamp(&meta["payload"]["timestamp"])
                .or_else(|| timestamp(&meta["timestamp"]))?;
            from = from.max(created);
        }
    }
    let len = file.metadata().ok()?.len();
    let offset = len.saturating_sub(MAX_BYTES);
    // Inspect one byte before the tail to distinguish a complete first
    // record from a clipped JSON fragment.
    file.seek(SeekFrom::Start(offset.saturating_sub(1))).ok()?;
    let mut previous = [0u8];
    if offset > 0 {
        file.read_exact(&mut previous).ok()?;
    }
    let clipped = offset > 0 && previous[0] != b'\n';
    let mut buf = Vec::with_capacity((len - offset) as usize);
    file.take(len - offset).read_to_end(&mut buf).ok()?;
    let mut events = Events {
        partial: offset > 0 || buf.len() as u64 != len,
        ..Events::default()
    };
    // If the tail starts inside a record, discard that first fragment.
    for line in buf.split(|&b| b == b'\n').skip(usize::from(clipped)) {
        if line.is_empty() {
            continue;
        }
        if line.len() > MAX_LINE {
            events.partial = true;
            continue;
        }
        let Ok(value) = serde_json::from_slice::<Value>(line) else {
            events.partial = true;
            continue;
        };
        let Some(at) = timestamp(&value["timestamp"]) else {
            continue;
        };
        if at < from || at > to {
            continue;
        }
        match claude_owner {
            Some(id) => events.claude(&value, at, id),
            None => events.codex(&value, at),
        }
    }
    Some(events.finish())
}

fn read_indexed(
    conn: &rusqlite::Connection,
    root: &Path,
    source: &str,
    session_id: &str,
    from: i64,
    to: i64,
) -> Option<ToolFeed> {
    let mut paths = lineage::indexed_paths(conn, source, &HashSet::from([session_id])).ok()?;
    let path = paths.remove(session_id)??;
    let relative = lineage::checked_relative(root, &path)?;
    let owner = match source {
        "codex" if relative.file_name()?.to_str()?.starts_with("rollout-") => None,
        "claude" if relative.components().count() == 2 => Some(session_id),
        "claude" => Some(lineage::claude_owner(relative)?.1),
        _ => return None,
    };
    if !lineage::readable_log(&root.canonicalize().ok()?, relative, &path) {
        return None;
    }
    scan(File::open(&path).ok()?, owner, from, to)
}

#[tauri::command]
pub(crate) async fn get_session_tools(
    source: String,
    session_id: String,
    window_hours: i64,
    generated_at: i64,
) -> Result<ToolFeed, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = match source.as_str() {
            "codex" => crate::codex::sessions_dir().ok()?,
            "claude" => crate::claude::projects_dir().ok()?,
            _ => return None,
        };
        let conn = crate::request_logs::open_source(&source).ok()??;
        let to = generated_at.min(super::now_ms());
        let from = to.saturating_sub(super::clamp_window(Some(window_hours)) * 3_600_000);
        read_indexed(&conn, &root, &source, &session_id, from, to)
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| "session_tools_unavailable".to_owned())
}

#[cfg(test)]
mod tests {
    use super::super::fixture::Fixture;
    use super::*;
    use serde_json::json;
    const ROOT: &str = "00000000-0000-4000-8000-000000000001";

    fn log(rows: &[Value]) -> String {
        rows.iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn codex(sec: u8, kind: &str, id: &str, name: &str) -> Value {
        json!({"timestamp": format!("1970-01-01T00:00:{sec:02}Z"),"type":"response_item",
            "payload":{"type":kind,"name":name,"call_id":id,"arguments":"private args","output":"private result"}})
    }

    fn meta() -> Value {
        json!({"type":"session_meta","payload":{"id":ROOT}})
    }

    fn load(f: &Fixture, rows: &[Value], from: i64, to: i64) -> ToolFeed {
        f.index(&format!("rollout-t-{ROOT}.jsonl"), &log(rows));
        read_indexed(&f.db, &f.dir, "codex", ROOT, from, to).unwrap()
    }

    #[test]
    fn codex_parallel_results_match_by_family_and_id_without_raw_content() {
        let f = Fixture::new();
        let a = codex(1, "function_call", "private-id", "functions.exec_command");
        let result = load(
            &f,
            &[
                meta(),
                a.clone(),
                a,
                codex(2, "custom_tool_call", "private-id", "apply_patch"),
                codex(3, "function_call", "private-other", "mcp__private"),
                codex(4, "function_call_output", "private-other", ""),
                codex(5, "custom_tool_call_output", "private-id", ""),
                codex(7, "function_call_output", "private-id", ""),
            ],
            0,
            7000,
        );
        assert!(!result.partial);
        assert_eq!(result.calls.len(), 3);
        assert_eq!(result.calls[0].name, Some("exec_command"));
        assert_eq!(result.calls[0].started_at, Some(1000));
        assert_eq!(result.calls[0].ended_at, Some(7000));
        assert_eq!(result.calls[1].name, Some("apply_patch"));
        assert_eq!(result.calls[1].ended_at, Some(5000));
        assert_eq!(result.calls[2].name, Some("MCP"));
        assert!(!serde_json::to_string(&result).unwrap().contains("private"));
    }

    #[test]
    fn claude_reads_all_blocks_and_only_explicit_errors_for_owner() {
        let f = Fixture::new();
        let rows = [
            json!({"type":"assistant","sessionId":"another","timestamp":"1970-01-01T00:00:01Z",
                "message":{"content":[{"type":"tool_use","id":"old","name":"Bash"}]}}),
            json!({"type":"assistant","sessionId":ROOT,"timestamp":"1970-01-01T00:00:02.120Z",
                "message":{"content":[{"type":"text","text":"private"},
                    {"type":"tool_use","id":"private1","name":"Read","input":{"file_path":"private"}},
                    {"type":"tool_use","id":"private2","name":"private"}]}}),
            json!({"type":"user","timestamp":"1970-01-01T00:00:03Z","message":{"content":[
                {"type":"tool_result","tool_use_id":"private2","content":"private"},
                {"type":"tool_result","tool_use_id":"private1","is_error":true}]}}),
        ];
        f.index(&format!("p/{ROOT}/subagents/agent-test.jsonl"), &log(&rows));
        let feed = read_indexed(&f.db, &f.dir, "claude", "agent-test", 0, 3000).unwrap();
        assert_eq!(feed.calls.len(), 2);
        assert_eq!(feed.calls[0].started_at, Some(2120));
        assert!(feed.calls[0].failed);
        assert_eq!(feed.calls[1].name, Some("other"));
        assert!(!feed.calls[1].failed);
        assert!(!serde_json::to_string(&feed).unwrap().contains("private"));
    }

    #[test]
    fn window_does_not_extrapolate_missing_endpoints_or_replay_a_fork() {
        let f = Fixture::new();
        let rows = [
            json!({"type":"session_meta","timestamp":"1970-01-01T00:00:03Z","payload":{"forked_from_id":"old"}}),
            codex(1, "function_call", "old", "shell"),
            codex(2, "function_call_output", "old", ""),
            codex(3, "function_call", "a", "shell"),
            codex(4, "function_call_output", "a", ""),
            codex(5, "function_call", "b", "shell"),
            codex(6, "function_call_output", "b", ""),
        ];
        assert_eq!(load(&f, &rows, 0, 6000).calls.len(), 2);
        let feed = load(&f, &rows, 4000, 5000);
        assert_eq!(feed.calls.len(), 2);
        assert_eq!(feed.calls[0].ended_at, None);
        assert_eq!(feed.calls[1].started_at, None);
        assert_eq!(feed.calls[1].name, None);
    }

    #[test]
    fn duplicate_ids_inverted_time_and_missing_ids_do_not_invent_durations() {
        let f = Fixture::new();
        let feed = load(
            &f,
            &[
                meta(),
                codex(1, "function_call", "x", "shell"),
                codex(2, "function_call", "x", "shell"),
                codex(3, "function_call_output", "x", ""),
                codex(3, "function_call", "y", "shell"),
                codex(2, "function_call_output", "y", ""),
                codex(4, "function_call", "", "shell"),
            ],
            0,
            5000,
        );
        assert!(feed.partial && feed.calls.is_empty());
    }

    #[test]
    fn large_files_and_incomplete_lines_are_bounded_and_marked_partial() {
        let f = Fixture::new();
        let mut lines = vec![
            meta().to_string(),
            "x".repeat(MAX_BYTES as usize),
            "x".repeat(MAX_LINE + 1),
        ];
        for i in 0..110 {
            lines.push(codex(1, "function_call", &format!("call-{i}"), "wait").to_string());
        }
        lines.push("{".into());
        f.index(&format!("rollout-t-{ROOT}.jsonl"), &lines.join("\n"));
        let feed = read_indexed(&f.db, &f.dir, "codex", ROOT, 0, 2000).unwrap();
        assert!(feed.partial);
        assert_eq!(feed.calls.len(), MAX_ROWS);
    }

    #[test]
    fn unknown_fork_boundary_and_outside_symlinks_do_not_return_history() {
        let f = Fixture::new();
        let name = format!("rollout-t-{ROOT}.jsonl");
        f.index(
            &name,
            &log(&[
                json!({"type":"session_meta","payload":{"history_base":{"thread_id":"old"}}}),
                codex(1, "function_call", "a", "shell"),
            ]),
        );
        let get = || read_indexed(&f.db, &f.dir, "codex", ROOT, 0, 1000);
        assert!(get().is_none());
        #[cfg(unix)]
        {
            let outside = Fixture::new();
            outside.index(
                &name,
                &log(&[meta(), codex(1, "function_call", "a", "shell")]),
            );
            std::fs::remove_file(f.dir.join(&name)).unwrap();
            std::os::unix::fs::symlink(outside.dir.join(&name), f.dir.join(&name)).unwrap();
            assert!(get().is_none());
        }
    }

    #[test]
    fn missing_ambiguous_or_untrusted_transcripts_are_unavailable() {
        let f = Fixture::new();
        let get = || read_indexed(&f.db, &f.dir, "claude", ROOT, 0, 1000);
        assert!(get().is_none());
        f.index(&format!("p/{ROOT}.jsonl"), "");
        assert!(get().unwrap().calls.is_empty());
        f.index(&format!("q/{ROOT}.jsonl"), "");
        assert!(get().is_none());
        let outside = Fixture::new();
        outside.index(&format!("p/{ROOT}.jsonl"), "");
        assert!(read_indexed(&outside.db, &f.dir, "claude", ROOT, 0, 1000).is_none());
        assert!(read_indexed(&outside.db, &outside.dir, "other", ROOT, 0, 1000).is_none());
    }
}
