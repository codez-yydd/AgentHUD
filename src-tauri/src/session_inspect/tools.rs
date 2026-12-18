//! Read tool timing and conservative returned-content comparison for the
//! selected local session. Raw IDs, paths and result text exist only while
//! matching events in memory. Never return log paths, commands or result text.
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
    #[serde(skip_serializing_if = "Option::is_none")]
    read_comparison: Option<ReadComparison>,
}

/// 主窗口任务时间线「Read 返回内容对比」的唯一数据形状。
/// 只有聚合计数与限制提示；不包含路径、工具/会话 ID、正文或哈希。
#[derive(Debug, Default, Serialize, PartialEq, Eq)]
pub(crate) struct ReadComparison {
    comparable_samples: usize,
    same_content: usize,
    changed_content: usize,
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

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ReadSpec {
    path: String,
    range: Vec<(String, String)>,
}

#[derive(Debug)]
struct ReadUse {
    at: i64,
    spec: Option<ReadSpec>,
}

#[derive(Debug)]
struct ReadResult {
    at: i64,
    success: bool,
    text: Option<String>,
}

#[derive(Default)]
struct ReadIdState {
    uses: u32,
    read_use_count: u32,
    read_uses: Vec<ReadUse>,
    non_read_uses: u32,
    result_count: u32,
    result: Option<ReadResult>,
}

#[derive(Default)]
struct ReadEvents {
    ids: HashMap<String, ReadIdState>,
    partial: bool,
}

struct CompletedRead {
    spec: ReadSpec,
    started_at: i64,
    ended_at: i64,
    text: String,
}

fn read_event_id(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|id| !id.trim().is_empty() && id.len() <= 256)
}

fn read_spec(input: &Value) -> Option<ReadSpec> {
    let fields = input.as_object()?;
    let path = fields.get("file_path")?.as_str()?;
    if path.is_empty() || path.contains('\0') || !Path::new(path).is_absolute() {
        return None;
    }
    let mut range = Vec::with_capacity(fields.len().saturating_sub(1));
    for (key, value) in fields {
        if key == "file_path" {
            continue;
        }
        // Only these known Read range fields can establish an exact range.
        // Unknown fields or structured pages values stay uncertain and skip.
        let scalar = match key.as_str() {
            "offset" => format!("n:{}", value.as_u64()?),
            "limit" => format!("n:{}", value.as_u64().filter(|limit| *limit > 0)?),
            "pages" => {
                let pages = value.as_str()?;
                if !valid_pages_range(pages) {
                    return None;
                }
                format!("s:{pages}")
            }
            _ => return None,
        };
        range.push((key.clone(), scalar));
    }
    range.sort_by(|a, b| a.0.cmp(&b.0));
    Some(ReadSpec {
        path: path.to_owned(),
        range,
    })
}

/// Claude Code accepts page selections such as "3" or "10-20" for PDFs (up to
/// 20 pages per call). Anything else is uncertain and must not establish an
/// exactly equal read range.
fn valid_pages_range(pages: &str) -> bool {
    if pages.is_empty() || pages.trim() != pages {
        return false;
    }
    let (start_text, end_text) = match pages.split_once('-') {
        Some((start, end)) => {
            if end.contains('-') {
                return false;
            }
            (start, end)
        }
        None => (pages, pages),
    };
    let parse = |text: &str| -> Option<u64> {
        if text.is_empty()
            || !text.bytes().all(|byte| byte.is_ascii_digit())
            || (text.len() > 1 && text.starts_with('0'))
        {
            return None;
        }
        let page = text.parse::<u64>().ok()?;
        (page > 0 && page <= 1_000_000).then_some(page)
    };
    let (Some(start), Some(end)) = (parse(start_text), parse(end_text)) else {
        return false;
    };
    start <= end && end - start < 20
}

fn read_result_success(block: &Value) -> bool {
    match block.get("is_error") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => true,
        _ => false,
    }
}

fn read_result_text(block: &Value) -> Option<String> {
    let content = block.get("content")?;
    let text = match content {
        Value::String(value) => value.clone(),
        Value::Array(parts) => {
            // Multiple text blocks carry an implicit block boundary; do not
            // join them with an invented newline and collide with a string.
            let [part] = parts.as_slice() else {
                return None;
            };
            if part["type"].as_str() != Some("text") {
                return None;
            }
            part["text"].as_str()?.to_owned()
        }
        _ => return None,
    };
    let body = strip_trailing_system_reminders(&text)?;
    if body.trim().is_empty() || body.contains('\0') || read_text_unreliable(&body) {
        return None;
    }
    Some(body)
}

/// Claude Code may append one or more fully bounded system reminders after
/// the actual Read output. Remove only a trailing reminder block; an inline or
/// malformed tag is not silently accepted as comparable text.
fn strip_trailing_system_reminders(text: &str) -> Option<String> {
    const OPEN: &str = "<system-reminder>";
    const CLOSE: &str = "</system-reminder>";
    let mut end = text.len();
    let mut stripped = false;
    loop {
        let trimmed_end = text[..end].trim_end_matches(char::is_whitespace).len();
        if !text[..trimmed_end].ends_with(CLOSE) {
            break;
        }
        let open = text[..trimmed_end].rfind(OPEN)?;
        if open > 0 && text.as_bytes()[open - 1] != b'\n' {
            return None;
        }
        let inner = &text[open + OPEN.len()..trimmed_end - CLOSE.len()];
        if inner.contains(OPEN)
            || inner.contains(CLOSE)
            || read_text_unreliable(inner)
            || read_reminder_unreliable(inner)
        {
            return None;
        }
        // Remove only the single line break that made the reminder an
        // independent line. Any other trailing whitespace belongs to the body.
        let mut cut = open;
        if cut > 0 {
            if cut >= 2 && text.as_bytes()[cut - 2] == b'\r' {
                cut -= 2;
            } else {
                cut -= 1;
            }
        }
        end = cut;
        stripped = true;
    }
    let body = &text[..end];
    if body.contains(OPEN) || body.contains(CLOSE) {
        return None;
    }
    if stripped {
        Some(body.to_owned())
    } else {
        // No reminder: keep the body byte-for-byte, including trailing spaces
        // and newlines. Only a real trailing reminder may lose its separator.
        Some(text.to_owned())
    }
}

/// A reminder block itself may announce that the returned text was truncated
/// or is only a placeholder. Drop such a result instead of comparing its body.
fn read_reminder_unreliable(text: &str) -> bool {
    let lower = text.to_lowercase();
    const MARKERS: &[&str] = &[
        "truncat",
        "omitt",
        "binary",
        "placeholder",
        "unchanged since",
        "has not changed since",
        "not shown",
        "not displayed",
        "unavailable",
        "no content",
        "too large",
        "exceeds maximum",
        "exceeded maximum",
        "截断",
        "省略",
        "二进制",
        "占位",
        "无内容",
        "未显示",
        "文件过大",
        "无法读取",
    ];
    MARKERS.iter().any(|marker| lower.contains(marker))
}

fn read_text_unreliable(text: &str) -> bool {
    // Match independent status notices or explicit truncation markers, not
    // ordinary words in source text (e.g. "binary", "placeholder", "truncated").
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_lowercase();
    let first = lower.lines().next().unwrap_or("").trim();
    let last = lower.lines().last().unwrap_or("").trim();
    const EXACT: &[&str] = &[
        "truncated",
        "binary",
        "placeholder",
        "[truncated]",
        "[binary]",
        "[placeholder]",
        "<truncated>",
        "... [truncated]",
        "… [truncated]",
        "(truncated)",
        "no content",
        "unavailable",
        "empty",
        "占位",
        "无内容",
        "已截断",
        "二进制",
    ];
    if EXACT.contains(&lower.as_str()) {
        return true;
    }
    const STATUS_PREFIXES: &[&str] = &[
        "file has not changed since last read",
        "the file has not changed since last read",
        "file has not changed since your last read",
        "file unchanged since last read",
        "file unchanged since your last read",
        "wasted call",
        "file has not been read",
        "file content has been truncated",
        "file content was truncated",
        "the file has been truncated",
        "file has been truncated",
        "content has been truncated",
        "content was truncated",
        "output has been truncated",
        "output was truncated",
        "output truncated",
        "result truncated",
        "result was truncated",
        "binary file",
        "this is a binary file",
        "this file is a binary file",
        "this file appears to be binary",
        "cannot read binary",
        "file is too large",
        "file too large",
        "the file is too large",
        "file content exceeds maximum allowed tokens",
        "file content exceeds the maximum allowed tokens",
        "file content (",
        "no content available",
        "content is unavailable",
        "content unavailable",
        "result unavailable",
        "empty file",
        "tool_use_error",
        "placeholder",
        "无法读取",
        "读取失败",
        "文件过大",
        "文件太大",
        "无内容",
        "内容不可用",
        "占位提示",
        "内容已截断",
        "文件内容已截断",
        "二进制文件",
        "不是文本文件",
        "文件尚未改变",
    ];
    if STATUS_PREFIXES
        .iter()
        .any(|prefix| first.starts_with(prefix))
    {
        return true;
    }
    for line in lower.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[')
            && line.ends_with(']')
            && line.len() <= 160
            && [
                "truncat",
                "binary",
                "omitt",
                "placeholder",
                "unavail",
                "no content",
                "not shown",
                "displayed",
            ]
            .iter()
            .any(|marker| line.contains(marker))
        {
            return true;
        }
        if line.starts_with("<truncated")
            || line.starts_with("... [truncated")
            || line.starts_with("… [truncated")
            || (line.len() <= 160
                && (line.starts_with("...") || line.starts_with('…'))
                && line.contains("truncated"))
        {
            return true;
        }
    }
    const STATUS_PHRASES: &[&str] = &[
        "was truncated",
        "has been truncated",
        "has been omitted",
        "was omitted",
        "omitted from",
        "not shown",
        "not displayed",
        "exceeds maximum allowed tokens",
        "exceeds the maximum allowed tokens",
        "has not changed since last read",
        "has not changed since your last read",
        "unchanged since your last read",
        "wasted call",
        "is a binary file",
        "binary file not shown",
        "no content available",
        "content unavailable",
        "result unavailable",
        "file is too large",
        "file too large",
    ];
    if lower.len() <= 512 {
        if first == "truncated" || last == "truncated" {
            return true;
        }
        if STATUS_PHRASES.iter().any(|phrase| lower.contains(phrase)) {
            return true;
        }
    }
    false
}

impl ReadEvents {
    fn claude(&mut self, line: &Value, at: i64, owner: &str) {
        // Unlike the timing timeline, comparison needs an explicit owner on
        // each record; an omitted sessionId is not attributable evidence.
        if line["sessionId"].as_str() != Some(owner) {
            return;
        }
        let Some(blocks) = line["message"]["content"].as_array() else {
            return;
        };
        for block in blocks {
            match (line["type"].as_str(), block["type"].as_str()) {
                (Some("assistant"), Some("tool_use")) => {
                    let is_read = block["name"].as_str() == Some("Read");
                    let Some(id) = read_event_id(&block["id"]) else {
                        if is_read {
                            self.partial = true;
                        }
                        continue;
                    };
                    let state = self.ids.entry(id.to_owned()).or_default();
                    state.uses = state.uses.saturating_add(1);
                    if is_read {
                        state.read_use_count = state.read_use_count.saturating_add(1);
                        if state.read_uses.len() < 2 {
                            state.read_uses.push(ReadUse {
                                at,
                                spec: read_spec(&block["input"]),
                            });
                        }
                    } else {
                        state.non_read_uses = state.non_read_uses.saturating_add(1);
                    }
                }
                (Some("user"), Some("tool_result")) => {
                    let Some(id) = read_event_id(&block["tool_use_id"]) else {
                        continue;
                    };
                    let state = self.ids.entry(id.to_owned()).or_default();
                    state.result_count = state.result_count.saturating_add(1);
                    if state.result_count == 1
                        && state.uses == 1
                        && state.read_use_count == 1
                        && state.result.is_none()
                    {
                        let success = read_result_success(block);
                        state.result = Some(ReadResult {
                            at,
                            success,
                            text: success.then(|| read_result_text(block)).flatten(),
                        });
                    }
                }
                _ => {}
            }
        }
    }

    fn finish(self) -> ReadComparison {
        let mut partial = self.partial;
        let mut completed: Vec<CompletedRead> = Vec::new();
        let mut attempt_specs: Vec<ReadSpec> = Vec::new();
        let mut attempt_times: Vec<(i64, i64)> = Vec::new();
        let mut completed_attempts: Vec<usize> = Vec::new();
        for state in self.ids.into_values() {
            if state.read_use_count == 0 && state.read_uses.is_empty() {
                continue;
            }
            if state.uses != 1
                || state.read_use_count != 1
                || state.non_read_uses != 0
                || state.read_uses.len() != 1
                || state.result_count != 1
            {
                partial = true;
                continue;
            }
            let Some(use_event) = state.read_uses.into_iter().next() else {
                partial = true;
                continue;
            };
            let Some(result) = state.result else {
                partial = true;
                continue;
            };
            let Some(spec) = use_event.spec else {
                partial = true;
                continue;
            };
            if result.at < use_event.at {
                partial = true;
                continue;
            }
            let attempt = attempt_specs.len();
            attempt_specs.push(spec.clone());
            attempt_times.push((use_event.at, result.at));
            if !result.success {
                partial = true;
                continue;
            }
            let Some(text) = result.text else {
                partial = true;
                continue;
            };
            completed_attempts.push(attempt);
            completed.push(CompletedRead {
                spec,
                started_at: use_event.at,
                ended_at: result.at,
                text,
            });
        }

        // Overlap is evaluated over every paired Read attempt (even failed or
        // unusable ones) with the same exact path/range, then whole chains of
        // overlapping intervals are excluded in one start-sorted sweep.
        let mut attempt_groups: HashMap<ReadSpec, Vec<usize>> = HashMap::new();
        for (index, spec) in attempt_specs.iter().enumerate() {
            attempt_groups.entry(spec.clone()).or_default().push(index);
        }
        let mut excluded_attempt = vec![false; attempt_times.len()];
        for indexes in attempt_groups.values() {
            let mut ordered = indexes.clone();
            ordered.sort_unstable_by_key(|index| {
                (attempt_times[*index].0, attempt_times[*index].1, *index)
            });
            let mut cluster_start = 0usize;
            while cluster_start < ordered.len() {
                let mut cluster_end = attempt_times[ordered[cluster_start]].1;
                let mut next = cluster_start + 1;
                while next < ordered.len() && attempt_times[ordered[next]].0 <= cluster_end {
                    cluster_end = cluster_end.max(attempt_times[ordered[next]].1);
                    next += 1;
                }
                if next - cluster_start > 1 {
                    for index in &ordered[cluster_start..next] {
                        excluded_attempt[*index] = true;
                    }
                }
                cluster_start = next;
            }
        }
        let excluded: Vec<bool> = completed_attempts
            .iter()
            .map(|attempt| excluded_attempt[*attempt])
            .collect();
        if excluded.iter().any(|excluded| *excluded) {
            partial = true;
        }

        let mut groups: HashMap<ReadSpec, Vec<usize>> = HashMap::new();
        for (index, item) in completed.iter().enumerate() {
            groups.entry(item.spec.clone()).or_default().push(index);
        }
        let mut same = 0usize;
        let mut changed = 0usize;
        for mut indexes in groups.into_values() {
            indexes.retain(|index| !excluded[*index]);
            indexes.sort_unstable_by_key(|index| {
                (completed[*index].ended_at, completed[*index].started_at)
            });
            let mut last: Option<usize> = None;
            let mut cursor = 0usize;
            while cursor < indexes.len() {
                let ended_at = completed[indexes[cursor]].ended_at;
                let mut next = cursor + 1;
                while next < indexes.len() && completed[indexes[next]].ended_at == ended_at {
                    next += 1;
                }
                if next - cursor > 1 {
                    // Equal completion times cannot establish a strict order.
                    partial = true;
                    last = None;
                    cursor = next;
                    continue;
                }
                let current = indexes[cursor];
                if let Some(previous) = last {
                    if completed[previous].text == completed[current].text {
                        same += 1;
                    } else {
                        changed += 1;
                    }
                }
                last = Some(current);
                cursor += 1;
            }
        }
        ReadComparison {
            comparable_samples: same + changed,
            same_content: same,
            changed_content: changed,
            partial,
        }
    }
}
#[derive(Default)]
struct Events {
    // None marks conflicting endpoints. Reusing an ID must not manufacture
    // a duration by joining different invocations.
    pairs: HashMap<(&'static str, String), Option<ToolCall>>,
    partial: bool,
    reads: ReadEvents,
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
        self.reads.claude(line, at, owner);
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

    fn finish(mut self, include_reads: bool) -> ToolFeed {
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
        let partial = self.partial || calls.len() > MAX_ROWS;
        let mut read_comparison = include_reads.then(|| self.reads.finish());
        if let Some(comparison) = read_comparison.as_mut() {
            comparison.partial |= partial;
        }
        ToolFeed {
            partial,
            calls: calls
                .into_iter()
                .take(MAX_ROWS)
                .map(|(_, row)| row)
                .collect(),
            read_comparison,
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
    Some(events.finish(claude_owner.is_some()))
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
    today: Option<bool>,
) -> Result<ToolFeed, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = match source.as_str() {
            "codex" => crate::codex::sessions_dir().ok()?,
            "claude" => crate::claude::projects_dir().ok()?,
            _ => return None,
        };
        let conn = crate::request_logs::open_source(&source).ok()??;
        let to = generated_at.min(super::now_ms());
        let from = super::session_start(to, super::clamp_window(Some(window_hours)), today.unwrap_or(false));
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
    fn read_test_path(label: &str) -> &'static str {
        let base = if std::env::temp_dir().is_absolute() {
            std::env::temp_dir()
        } else {
            std::env::current_dir().unwrap().join(std::env::temp_dir())
        };
        Box::leak(
            base.join(format!("agenthud-read-compare-{label}"))
                .to_string_lossy()
                .into_owned()
                .into_boxed_str(),
        )
    }

    fn read_time(ms: i64) -> String {
        format!("1970-01-01T00:00:{:02}.{:03}Z", ms / 1000, ms % 1000)
    }

    fn read_use_at(ms: i64, id: &str, path: &str, extra: Value) -> Value {
        let mut input = json!({"file_path": path});
        if let Some(fields) = extra.as_object() {
            for (key, value) in fields {
                input[key] = value.clone();
            }
        }
        json!({"type":"assistant","sessionId":ROOT,"timestamp":read_time(ms),
            "message":{"content":[{"type":"tool_use","id":id,"name":"Read","input":input}]}})
    }

    fn tool_use_at(ms: i64, id: &str, name: &str, input: Value) -> Value {
        json!({"type":"assistant","sessionId":ROOT,"timestamp":read_time(ms),
            "message":{"content":[{"type":"tool_use","id":id,"name":name,"input":input}]}})
    }

    fn read_result_at(ms: i64, id: &str, content: Value, error: bool) -> Value {
        let mut block = json!({"type":"tool_result","tool_use_id":id,"content":content});
        if error {
            block["is_error"] = json!(true);
        }
        json!({"type":"user","sessionId":ROOT,"timestamp":read_time(ms),
            "message":{"content":[block]}})
    }

    fn load_read_feed(f: &Fixture, rows: &[Value], from: i64, to: i64) -> ToolFeed {
        f.index(&format!("p/{ROOT}.jsonl"), &log(rows));
        read_indexed(&f.db, &f.dir, "claude", ROOT, from, to).unwrap()
    }

    #[test]
    fn claude_read_comparison_compares_consecutive_text_in_exact_path_and_range_groups() {
        let f = Fixture::new();
        let reads = [
            (
                1_000,
                1_100,
                "a1",
                read_test_path("a"),
                json!({}),
                "alpha\nbeta",
            ),
            (
                2_000,
                2_100,
                "a2",
                read_test_path("a"),
                json!({}),
                "alpha\nbeta",
            ),
            (
                3_000,
                3_100,
                "a3",
                read_test_path("a"),
                json!({}),
                "alpha\nbeta\nchanged",
            ),
            (
                4_000,
                4_100,
                "a4",
                read_test_path("a"),
                json!({}),
                "alpha\nbeta\nchanged",
            ),
            (
                5_000,
                5_100,
                "b1",
                read_test_path("b"),
                json!({"offset": 10, "limit": 20}),
                "q",
            ),
            (
                6_000,
                6_100,
                "b2",
                read_test_path("b"),
                json!({"offset": 10, "limit": 20}),
                "q",
            ),
            (
                7_000,
                7_100,
                "b3",
                read_test_path("b"),
                json!({"offset": 10, "limit": 20}),
                "r",
            ),
            (
                8_000,
                8_100,
                "c1",
                read_test_path("c"),
                json!({"offset": 1}),
                "q",
            ),
            (
                9_000,
                9_100,
                "c2",
                read_test_path("c"),
                json!({"offset": 2}),
                "r",
            ),
        ];
        let mut rows = Vec::new();
        for (start, end, id, path, extra, content) in reads {
            rows.push(read_use_at(start, id, path, extra));
            rows.push(read_result_at(end, id, json!(content), false));
        }
        let feed = load_read_feed(&f, &rows, 0, 20_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 5);
        assert_eq!(summary.same_content, 3);
        assert_eq!(summary.changed_content, 2);
        assert!(!summary.partial);
        assert_eq!(
            serde_json::to_value(summary).unwrap(),
            json!({"comparable_samples": 5, "same_content": 3, "changed_content": 2, "partial": false})
        );
        let wire = serde_json::to_string(&feed).unwrap();
        assert!(!wire.contains("agenthud-read-compare"));
        assert!(!wire.contains("alpha"));
        assert!(!wire.contains("a1"));
        assert!(!wire.contains("b1"));
    }

    #[test]
    fn claude_read_comparison_needs_explicit_owner_and_an_exact_known_range_without_opening_files()
    {
        let missing = Fixture::new();
        let mut rows = Vec::new();
        for (start, end, id) in [(1_000, 1_100, "m1"), (2_000, 2_100, "m2")] {
            let mut use_row = read_use_at(start, id, read_test_path("owner"), json!({}));
            let mut result_row = read_result_at(end, id, json!("same"), false);
            use_row.as_object_mut().unwrap().remove("sessionId");
            result_row.as_object_mut().unwrap().remove("sessionId");
            rows.push(use_row);
            rows.push(result_row);
        }
        let feed = load_read_feed(&missing, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 0);
        assert!(!summary.partial);

        let wrong = Fixture::new();
        let mut rows = Vec::new();
        for (start, end, id) in [(1_000, 1_100, "w1"), (2_000, 2_100, "w2")] {
            let mut use_row = read_use_at(start, id, read_test_path("owner"), json!({}));
            let mut result_row = read_result_at(end, id, json!("same"), false);
            use_row["sessionId"] = json!("private-other-session");
            result_row["sessionId"] = json!("private-other-session");
            rows.push(use_row);
            rows.push(result_row);
        }
        let feed = load_read_feed(&wrong, &rows, 0, 5_000);
        assert_eq!(feed.read_comparison.as_ref().unwrap().comparable_samples, 0);
        assert!(feed.calls.is_empty());

        // Target path deliberately does not exist: comparison is in-memory
        // text only and never opens the referenced file.
        let path = read_test_path(&format!("nonexistent-read-target-{}", uuid::Uuid::new_v4()));
        assert!(Path::new(path).is_absolute());
        assert!(!Path::new(path).exists());
        let valid = Fixture::new();
        let mut rows = Vec::new();
        for (start, end, id) in [(1_000, 1_100, "v1"), (2_000, 2_100, "v2")] {
            rows.push(read_use_at(start, id, path, json!({})));
            rows.push(read_result_at(end, id, json!("same"), false));
        }
        let feed = load_read_feed(&valid, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 1);
        assert_eq!(summary.same_content, 1);
        assert!(!summary.partial);

        let uncertain = Fixture::new();
        let mut rows = Vec::new();
        for (start, end, id, path, extra) in [
            (1_000, 1_100, "r1", "relative.txt", json!({})),
            (
                2_000,
                2_100,
                "u1",
                read_test_path("u"),
                json!({"description": "unknown field"}),
            ),
            (
                3_000,
                3_100,
                "p1",
                read_test_path("p"),
                json!({"pages": [1, 2]}),
            ),
        ] {
            for offset in [0, 500] {
                rows.push(read_use_at(start + offset, id, path, extra.clone()));
                rows.push(read_result_at(end + offset, id, json!("same"), false));
            }
        }
        let feed = load_read_feed(&uncertain, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 0);
        assert!(summary.partial);

        let ranges = Fixture::new();
        let mut rows = Vec::new();
        let cases = [
            (1_000, 1_100, "o1", json!({"offset": 1})),
            (2_000, 2_100, "o2", json!({"offset": 2})),
            (3_000, 3_100, "p1", json!({"pages": "1-2"})),
            (4_000, 4_100, "p2", json!({"pages": "1-2"})),
        ];
        for (start, end, id, extra) in cases {
            rows.push(read_use_at(start, id, read_test_path("range"), extra));
            rows.push(read_result_at(end, id, json!("same"), false));
        }
        let feed = load_read_feed(&ranges, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 1);
        assert_eq!(summary.same_content, 1);
        assert_eq!(summary.changed_content, 0);
        assert!(!summary.partial);
    }

    #[test]
    fn claude_read_comparison_excludes_failed_unpaired_ambiguous_and_unreliable_results() {
        let f = Fixture::new();
        let mut rows = Vec::new();
        rows.push(read_use_at(1_000, "a", read_test_path("f"), json!({})));
        rows.push(read_result_at(1_100, "a", json!("same"), false));
        rows.push(read_use_at(2_000, "failed", read_test_path("f"), json!({})));
        rows.push(read_result_at(2_100, "failed", json!("same"), true));
        rows.push(read_use_at(3_000, "b", read_test_path("f"), json!({})));
        rows.push(read_result_at(3_100, "b", json!("same"), false));
        // Unpaired Read (no result) and duplicate/ambiguous IDs must not add samples.
        rows.push(read_use_at(
            4_000,
            "unpaired",
            read_test_path("f"),
            json!({}),
        ));
        rows.push(read_use_at(5_000, "dup", read_test_path("u"), json!({})));
        rows.push(read_use_at(5_100, "dup", read_test_path("u"), json!({})));
        rows.push(read_result_at(5_200, "dup", json!("same"), false));
        rows.push(read_use_at(
            6_000,
            "two-results",
            read_test_path("r"),
            json!({}),
        ));
        rows.push(read_result_at(6_100, "two-results", json!("same"), false));
        rows.push(read_result_at(6_200, "two-results", json!("same"), false));
        rows.push(read_use_at(7_000, "reused", read_test_path("x"), json!({})));
        rows.push(read_result_at(7_100, "reused", json!("same"), false));
        rows.push(tool_use_at(
            7_200,
            "reused",
            "Bash",
            json!({"command": "private"}),
        ));
        rows.push(read_result_at(7_300, "reused", json!("same"), false));
        let feed = load_read_feed(&f, &rows, 0, 10_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 1);
        assert_eq!(summary.same_content, 1);
        assert_eq!(summary.changed_content, 0);
        assert!(summary.partial);

        // Ordinary source words stay valid; a fully bounded trailing system
        // reminder is removed before exact text comparison.
        let body = "const binary = false;\nconst placeholder = \"truncated\";\n// code words\n";
        let wordy = Fixture::new();
        let mut rows = Vec::new();
        rows.push(read_use_at(1_000, "s1", read_test_path("code"), json!({})));
        rows.push(read_result_at(
            1_100,
            "s1",
            json!(format!(
                "{body}\n<system-reminder>Reminder one.</system-reminder>"
            )),
            false,
        ));
        rows.push(read_use_at(2_000, "s2", read_test_path("code"), json!({})));
        rows.push(read_result_at(
            2_100,
            "s2",
            json!(format!(
                "{body}\n<system-reminder>Different reminder.</system-reminder>"
            )),
            false,
        ));
        let feed = load_read_feed(&wordy, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 1);
        assert_eq!(summary.same_content, 1);
        assert!(!summary.partial);

        let placeholder = Fixture::new();
        let mut rows = Vec::new();
        for (start, end, id) in [(1_000, 1_100, "p1"), (2_000, 2_100, "p2")] {
            rows.push(read_use_at(
                start,
                id,
                read_test_path("placeholder"),
                json!({}),
            ));
            rows.push(read_result_at(
                end,
                id,
                json!("File has not changed since last read."),
                false,
            ));
        }
        let feed = load_read_feed(&placeholder, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 0);
        assert!(summary.partial);

        let unusable = |content: Value| -> ReadComparison {
            let f = Fixture::new();
            let mut rows = Vec::new();
            for (start, end, id) in [(1_000, 1_100, "x1"), (2_000, 2_100, "x2")] {
                rows.push(read_use_at(
                    start,
                    id,
                    read_test_path("unusable"),
                    json!({}),
                ));
                rows.push(read_result_at(end, id, content.clone(), false));
            }
            let feed = load_read_feed(&f, &rows, 0, 5_000);
            feed.read_comparison.unwrap()
        };
        for content in [
            Value::Null,
            json!(""),
            json!("[truncated]"),
            json!("truncated"),
            json!("File content (12000 tokens) exceeds maximum allowed tokens (25000). Use offset and limit parameters."),
            json!([{"type": "image", "source": {"type": "base64", "data": "synthetic"}}]),
            json!("some body\n<system-reminder>10 lines truncated</system-reminder>"),
        ] {
            let summary = unusable(content);
            assert_eq!(summary.comparable_samples, 0);
            assert!(summary.partial);
        }
    }

    #[test]
    fn claude_read_comparison_excludes_chained_overlaps_and_equal_times_as_whole_clusters() {
        let f = Fixture::new();
        let content = json!("same");
        let mut rows = Vec::new();
        // A <-> B <-> C overlap as a chain; D/E are a clean later pair.
        rows.push(read_use_at(1_000, "a", read_test_path("chain"), json!({})));
        rows.push(read_use_at(1_500, "b", read_test_path("chain"), json!({})));
        rows.push(read_result_at(3_000, "a", content.clone(), false));
        rows.push(read_use_at(3_200, "c", read_test_path("chain"), json!({})));
        rows.push(read_result_at(3_500, "b", content.clone(), false));
        rows.push(read_result_at(4_000, "c", content.clone(), false));
        rows.push(read_use_at(5_000, "d", read_test_path("chain"), json!({})));
        rows.push(read_result_at(5_500, "d", content.clone(), false));
        rows.push(read_use_at(6_000, "e", read_test_path("chain"), json!({})));
        rows.push(read_result_at(6_500, "e", content.clone(), false));
        // Equal start/end timestamps form a separate overlapping cluster.
        rows.push(read_use_at(7_000, "f", read_test_path("equal"), json!({})));
        rows.push(read_use_at(7_000, "g", read_test_path("equal"), json!({})));
        rows.push(read_result_at(7_500, "f", content.clone(), false));
        rows.push(read_result_at(7_500, "g", content.clone(), false));
        // A failed Read overlapping a successful one still breaks that
        // comparison; the following non-overlapping Read is left alone.
        let failed_overlap = read_test_path("failed-overlap");
        rows.push(read_use_at(10_000, "fa", failed_overlap, json!({})));
        rows.push(read_result_at(10_100, "fa", content.clone(), false));
        rows.push(read_use_at(10_050, "ff", failed_overlap, json!({})));
        rows.push(read_result_at(10_200, "ff", content.clone(), true));
        rows.push(read_use_at(10_300, "fb", failed_overlap, json!({})));
        rows.push(read_result_at(10_400, "fb", content, false));
        let feed = load_read_feed(&f, &rows, 0, 20_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 1);
        assert_eq!(summary.same_content, 1);
        assert_eq!(summary.changed_content, 0);
        assert!(summary.partial);
    }

    #[test]
    fn claude_read_comparison_preserves_whitespace_and_skips_inline_or_multiblock_ambiguity() {
        let f = Fixture::new();
        let mut rows = Vec::new();
        let mut add_pair = |start: i64, id: &str, path: &str, content: Value| {
            rows.push(read_use_at(start, id, path, json!({})));
            rows.push(read_result_at(start + 100, id, content, false));
        };
        add_pair(1_000, "w1", read_test_path("ws-space"), json!("x"));
        add_pair(2_000, "w2", read_test_path("ws-space"), json!("x  "));
        add_pair(3_000, "n1", read_test_path("ws-newline"), json!("x"));
        add_pair(4_000, "n2", read_test_path("ws-newline"), json!("x\n"));
        let feed = load_read_feed(&f, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 2);
        assert_eq!(summary.same_content, 0);
        assert_eq!(summary.changed_content, 2);
        assert!(!summary.partial);

        // A true trailing reminder loses only one line-boundary separator;
        // the body's own trailing spaces remain significant.
        let reminders = Fixture::new();
        let mut rows = Vec::new();
        rows.push(read_use_at(
            1_000,
            "r1",
            read_test_path("reminder"),
            json!({}),
        ));
        rows.push(read_result_at(1_100, "r1", json!("x"), false));
        rows.push(read_use_at(
            2_000,
            "r2",
            read_test_path("reminder"),
            json!({}),
        ));
        rows.push(read_result_at(
            2_100,
            "r2",
            json!("x\n<system-reminder>Different reminder.</system-reminder>"),
            false,
        ));
        rows.push(read_use_at(
            3_000,
            "r3",
            read_test_path("reminder"),
            json!({}),
        ));
        rows.push(read_result_at(
            3_100,
            "r3",
            json!("x \n<system-reminder>Another reminder.</system-reminder>"),
            false,
        ));
        let feed = load_read_feed(&reminders, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 2);
        assert_eq!(summary.same_content, 1);
        assert_eq!(summary.changed_content, 1);
        assert!(!summary.partial);

        // A reminder glued inline to body text is ambiguous and skipped.
        let inline = Fixture::new();
        let mut rows = Vec::new();
        for (start, id, content) in [
            (1_000, "i1", "x<system-reminder>inline</system-reminder>"),
            (2_000, "i2", "x<system-reminder>inline</system-reminder>"),
        ] {
            rows.push(read_use_at(start, id, read_test_path("inline"), json!({})));
            rows.push(read_result_at(start + 100, id, json!(content), false));
        }
        let feed = load_read_feed(&inline, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 0);
        assert!(summary.partial);

        // Multiple text blocks are skipped, never joined by a made-up newline.
        let multiblock = Fixture::new();
        let mut rows = Vec::new();
        rows.push(read_use_at(
            1_000,
            "m1",
            read_test_path("blocks"),
            json!({}),
        ));
        rows.push(read_result_at(
            1_100,
            "m1",
            json!([
                {"type": "text", "text": "a"},
                {"type": "text", "text": "b"}
            ]),
            false,
        ));
        rows.push(read_use_at(
            2_000,
            "m2",
            read_test_path("blocks"),
            json!({}),
        ));
        rows.push(read_result_at(2_100, "m2", json!("a\nb"), false));
        let feed = load_read_feed(&multiblock, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 0);
        assert!(summary.partial);

        let singleblock = Fixture::new();
        let mut rows = Vec::new();
        rows.push(read_use_at(
            1_000,
            "s1",
            read_test_path("single-block"),
            json!({}),
        ));
        rows.push(read_result_at(
            1_100,
            "s1",
            json!([{"type": "text", "text": "same"}]),
            false,
        ));
        rows.push(read_use_at(
            2_000,
            "s2",
            read_test_path("single-block"),
            json!({}),
        ));
        rows.push(read_result_at(2_100, "s2", json!("same"), false));
        let feed = load_read_feed(&singleblock, &rows, 0, 5_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 1);
        assert_eq!(summary.same_content, 1);
        assert!(!summary.partial);
    }

    #[test]
    fn claude_read_comparison_accepts_only_known_valid_range_values() {
        let compare = |extra: Value| -> ReadComparison {
            let f = Fixture::new();
            let mut rows = Vec::new();
            for (start, end, id) in [(1_000, 1_100, "r1"), (2_000, 2_100, "r2")] {
                rows.push(read_use_at(
                    start,
                    id,
                    read_test_path("range-validity"),
                    extra.clone(),
                ));
                rows.push(read_result_at(end, id, json!("same"), false));
            }
            let feed = load_read_feed(&f, &rows, 0, 5_000);
            feed.read_comparison.unwrap()
        };

        for extra in [
            json!({}),
            json!({"offset": 0}),
            json!({"offset": 10, "limit": 1}),
            json!({"pages": "1"}),
            json!({"pages": "1-5"}),
            json!({"pages": "10-20"}),
            json!({"offset": 4, "limit": 20, "pages": "1-20"}),
        ] {
            let summary = compare(extra.clone());
            assert_eq!(summary.comparable_samples, 1, "{extra}");
            assert_eq!(summary.same_content, 1, "{extra}");
            assert!(!summary.partial, "{extra}");
        }

        for extra in [
            json!({"offset": -1}),
            json!({"offset": true}),
            json!({"offset": null}),
            json!({"offset": "10"}),
            json!({"limit": 0}),
            json!({"limit": -5}),
            json!({"limit": "10"}),
            json!({"limit": false}),
            json!({"pages": ""}),
            json!({"pages": "0"}),
            json!({"pages": "1-0"}),
            json!({"pages": "5-3"}),
            json!({"pages": "abc"}),
            json!({"pages": "1-21"}),
            json!({"pages": "1-5-7"}),
            json!({"pages": " 1-5"}),
            json!({"pages": 2}),
            json!({"pages": true}),
            json!({"pages": null}),
            json!({"pages": [1, 2]}),
            json!({"unknown": 1}),
        ] {
            let summary = compare(extra.clone());
            assert_eq!(summary.comparable_samples, 0, "{extra}");
            assert_eq!(summary.same_content, 0, "{extra}");
            assert_eq!(summary.changed_content, 0, "{extra}");
            assert!(summary.partial, "{extra}");
        }
    }

    #[test]
    fn claude_read_comparison_inherits_scan_partial_and_window_limits() {
        let f = Fixture::new();
        let mut rows = Vec::new();
        for (start, end, id) in [(1_000, 1_100, "a"), (2_000, 2_100, "b")] {
            rows.push(read_use_at(start, id, read_test_path("limit"), json!({})));
            rows.push(read_result_at(end, id, json!("same"), false));
        }
        let mut text = log(&rows);
        text.push('\n');
        text.push_str(&"x".repeat(MAX_LINE + 1));
        f.index(&format!("p/{ROOT}.jsonl"), &text);
        let feed = read_indexed(&f.db, &f.dir, "claude", ROOT, 0, 5_000).unwrap();
        assert!(feed.partial);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 1);
        assert!(summary.partial);

        let outside = Fixture::new();
        let mut rows = Vec::new();
        for (start, end, id) in [(1_000, 1_100, "a"), (2_000, 2_100, "b")] {
            rows.push(read_use_at(start, id, read_test_path("limit"), json!({})));
            rows.push(read_result_at(end, id, json!("same"), false));
        }
        let feed = load_read_feed(&outside, &rows, 5_000, 6_000);
        let summary = feed.read_comparison.as_ref().unwrap();
        assert_eq!(summary.comparable_samples, 0);
        assert!(!summary.partial);
    }
}
