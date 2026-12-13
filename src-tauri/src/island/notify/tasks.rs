//! Optional local turn reminders. Poll only enabled sources and never copy
//! prompts, tool arguments, transcript paths or error details into the inbox.
use super::{NotifyItem, NotifyPrefs};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::UNIX_EPOCH;

// Remember even an off/on cycle shorter than one poll. A new watcher starts
// from its own activation time so reopening the island never replays history.
static CODEX_ENABLED_AT: AtomicI64 = AtomicI64::new(0);
static CLAUDE_ENABLED_AT: AtomicI64 = AtomicI64::new(0);

pub(super) fn modules_changed(previous: &[String], next: &[String]) {
    let now = chrono::Utc::now().timestamp_millis();
    for source in [Source::Codex, Source::Claude] {
        let enabled = |k: &String| k == source.kind();
        if next.iter().any(enabled) && !previous.iter().any(enabled) {
            source.enabled_at().store(now, Ordering::Release);
        }
    }
}

const MAX_LAG_MS: i64 = 90_000;
const MAX_FILES: usize = 16;
const MAX_TAIL: u64 = 512 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    Codex,
    Claude,
}

impl Source {
    fn enabled_at(self) -> &'static AtomicI64 {
        match self {
            Self::Codex => &CODEX_ENABLED_AT,
            Self::Claude => &CLAUDE_ENABLED_AT,
        }
    }

    fn kind(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
        }
    }

    fn root(self) -> PathBuf {
        match self {
            Self::Codex => crate::codex::sessions_dir_path(),
            Self::Claude => crate::claude::projects_dir_path(),
        }
    }

    fn item(self, event: Event, path: &Path) -> NotifyItem {
        let name = match self {
            Self::Codex => "Codex",
            Self::Claude => "Claude Code",
        };
        NotifyItem {
            task_key: Some(crate::session_inspect::task_key(self.kind(), path)),
            id: super::SYNTH_ID.fetch_sub(1, std::sync::atomic::Ordering::Relaxed),
            kind: self.kind().into(),
            name: name.into(),
            sender: String::new(),
            body: event.status.label().into(),
            time: event.time,
            code: String::new(),
            exe: String::new(),
            read: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Status {
    Reply,
    Interrupted,
    Error,
    Input,
}

impl Status {
    fn label(self) -> &'static str {
        match self {
            Self::Reply => "本轮回复结束",
            Self::Interrupted => "本轮已中断",
            Self::Error => "请求出错",
            Self::Input => "需要你回答问题",
        }
    }
}

struct Event {
    status: Status,
    time: i64,
    id: String,
}

fn timestamp(v: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(v.as_str()?)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

#[derive(Default)]
struct Cursor {
    offset: u64,
    observed: Option<(i64, u64)>,
    // A tool result, retry or terminal event can supersede a prompt/error
    // before the next poll. Do not flash transient intermediate states.
    pending: Option<Event>,
    current_turn: Option<String>,
    seen: HashMap<(Status, String), i64>,
}

impl Cursor {
    fn record(&mut self, status: Status, time: i64, id: &Value, out: &mut Vec<Event>) {
        let id = id
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .map(str::to_owned)
            .unwrap_or_else(|| time.to_string());
        if self.seen.insert((status, id.clone()), time).is_some() {
            return;
        }
        let event = Event { status, time, id };
        match status {
            Status::Input | Status::Error => self.pending = Some(event),
            Status::Reply | Status::Interrupted => {
                self.pending = None;
                out.push(event);
            }
        }
    }

    fn resolve(&mut self, id: &Value) {
        if self
            .pending
            .as_ref()
            .is_some_and(|e| e.status == Status::Input && Some(e.id.as_str()) == id.as_str())
        {
            self.pending = None;
        }
    }

    fn codex(&mut self, line: &Value, at: i64, out: &mut Vec<Event>) {
        let p = &line["payload"];
        match (line["type"].as_str(), p["type"].as_str()) {
            (Some("event_msg"), Some("task_complete" | "turn_complete")) => {
                self.current_turn = None;
                if p["error"].is_object() {
                    // Terminal errors can be preceded by a standalone error.
                    self.record(Status::Error, at, &p["turn_id"], out);
                    if let Some(event) = self.pending.take().filter(|e| e.status == Status::Error) {
                        out.push(event);
                    }
                } else {
                    self.record(Status::Reply, at, &p["turn_id"], out);
                }
            }
            (Some("event_msg"), Some("turn_aborted")) => {
                self.current_turn = None;
                self.record(Status::Interrupted, at, &p["turn_id"], out)
            }
            (Some("event_msg"), Some("error")) => {
                let id = p
                    .get("turn_id")
                    .filter(|v| v.is_string())
                    .cloned()
                    .unwrap_or_else(|| Value::from(self.current_turn.clone()));
                self.record(Status::Error, at, &id, out)
            }
            (Some("event_msg"), Some("task_started" | "turn_started")) => {
                self.pending = None;
                self.current_turn = p["turn_id"]
                    .as_str()
                    .filter(|s| s.len() <= 256)
                    .map(str::to_owned);
            }
            (Some("event_msg"), Some("user_message")) => self.pending = None,
            (Some("event_msg"), Some("request_user_input")) => {
                self.record(Status::Input, at, &p["call_id"], out)
            }
            (Some("response_item"), Some("function_call")) if p["name"] == "request_user_input" => {
                self.record(Status::Input, at, &p["call_id"], out)
            }
            (Some("response_item"), Some("function_call_output")) => self.resolve(&p["call_id"]),
            _ => {}
        }
    }

    fn claude(&mut self, line: &Value, at: i64, out: &mut Vec<Event>) {
        if line["isSidechain"] == true || line["isMeta"] == true {
            return;
        }
        let msg = &line["message"];
        let blocks = msg["content"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        match line["type"].as_str() {
            Some("assistant") if line["isApiErrorMessage"] == true => {
                let id = msg
                    .get("id")
                    .filter(|v| v.is_string())
                    .unwrap_or(&line["uuid"]);
                self.record(Status::Error, at, id, out)
            }
            Some("assistant") => {
                if self
                    .pending
                    .as_ref()
                    .is_some_and(|e| e.status == Status::Error)
                {
                    self.pending = None;
                }
                if msg["stop_reason"] == "end_turn" {
                    self.record(Status::Reply, at, &msg["id"], out);
                    return;
                }
                for block in blocks {
                    if block["type"] == "tool_use" && block["name"] == "AskUserQuestion" {
                        self.record(Status::Input, at, &block["id"], out);
                    }
                }
            }
            Some("user") => {
                if msg["content"].is_string() || blocks.iter().any(|b| b["type"] == "text") {
                    self.pending = None;
                }
                for block in blocks {
                    if block["type"] == "tool_result" {
                        self.resolve(&block["tool_use_id"]);
                    }
                }
            }
            _ => {}
        }
    }

    fn scan(&mut self, source: Source, log: &Log, since: i64, now: i64) -> Option<Vec<Event>> {
        let mut fresh = Vec::new();
        self.seen.retain(|_, time| *time > since);
        if self.observed == Some((log.modified, log.len)) {
            if let Some(event) = self.pending.take().filter(|e| e.time > since) {
                fresh.push(event);
            }
            return Some(fresh);
        }

        let mut file = File::open(&log.path).ok()?;
        let mut cutoff = since;
        if source == Source::Codex {
            let header = crate::session_inspect::read_codex_meta(&file)?;
            let p = &header["payload"];
            if !p.is_object()
                || !p["parent_thread_id"].is_null()
                || p["thread_source"] == "subagent"
                || p["source"] == "subagent"
                || !p["source"]["subagent"].is_null()
            {
                return None;
            }
            if !p["forked_from_id"].is_null() || !p["history_base"].is_null() {
                let fork =
                    timestamp(&p["timestamp"]).or_else(|| timestamp(&header["timestamp"]))?;
                cutoff = cutoff.max(fork.saturating_sub(1));
            }
        }
        let mut offset = self.offset;
        if log.len <= offset {
            offset = 0;
            self.pending = None;
        }
        let start = offset.max(log.len.saturating_sub(MAX_TAIL));
        file.seek(SeekFrom::Start(start.saturating_sub(1))).ok()?;
        let mut previous = [0u8];
        if start > 0 {
            file.read_exact(&mut previous).ok()?;
        }
        let mut bytes = Vec::new();
        file.take(log.len - start).read_to_end(&mut bytes).ok()?;
        let mut pos = start;
        let prior = self.pending.as_ref().map(|e| e.time);
        for raw in bytes.split_inclusive(|b| *b == b'\n') {
            if !raw.ends_with(b"\n") {
                break;
            }
            let clipped = pos == start && start > offset && previous[0] != b'\n';
            pos += raw.len() as u64;
            if clipped {
                continue;
            }
            let Ok(line) = serde_json::from_slice::<Value>(raw) else {
                continue;
            };
            let Some(at) = timestamp(&line["timestamp"]) else {
                continue;
            };
            if at <= cutoff || at > now {
                continue;
            }
            match source {
                Source::Codex => self.codex(&line, at, &mut fresh),
                Source::Claude => {
                    if line["sessionId"]
                        .as_str()
                        .is_some_and(|id| Some(id) != log.path.file_stem().and_then(|s| s.to_str()))
                    {
                        continue;
                    }
                    self.claude(&line, at, &mut fresh);
                }
            }
        }
        if prior.is_some() && prior == self.pending.as_ref().map(|e| e.time) {
            if let Some(event) = self.pending.take().filter(|e| e.time > since) {
                fresh.push(event);
            }
        }
        self.offset = pos;
        self.observed = Some((log.modified, log.len));
        Some(fresh)
    }
}

struct Log {
    path: PathBuf,
    modified: i64,
    len: u64,
}

fn collect(dir: &Path, source: Source, depth: usize, since: i64, logs: &mut Vec<Log>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() && depth > 0 {
            collect(&path, source, depth - 1, since, logs);
            continue;
        }
        if !kind.is_file() || path.extension().is_none_or(|s| s != "jsonl") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        match source {
            Source::Codex if !stem.starts_with("rollout-") => continue,
            Source::Claude if depth != 0 || stem.starts_with("agent-") => continue,
            _ => {}
        }
        let Ok(meta) = entry.metadata() else { continue };
        let Some(modified) = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        else {
            continue;
        };
        let modified = modified.as_millis() as i64;
        if modified >= since.saturating_sub(2000) {
            logs.push(Log {
                path,
                modified,
                len: meta.len(),
            });
        }
    }
}

#[derive(Default)]
struct Watcher {
    root: Option<PathBuf>,
    since: i64,
    cursors: HashMap<PathBuf, Cursor>,
    next_scan: i64,
}

impl Watcher {
    fn update(
        &mut self,
        source: Source,
        root: Option<PathBuf>,
        enabled_at: i64,
        now: i64,
    ) -> Vec<NotifyItem> {
        if root.is_none() {
            if self.root.is_some() {
                *self = Self::default();
            }
            return Vec::new();
        }
        if self.root != root || enabled_at > self.since {
            self.since = if self.root.is_some() && self.root != root {
                now
            } else {
                enabled_at
            };
            self.root = root;
            self.cursors.clear();
            self.next_scan = 0;
        }
        if now < self.next_scan && self.next_scan - now <= 6000 {
            return Vec::new();
        }
        let items = self.scan(source, now);
        // Check pending prompts on the next 2s tick. Idle sources need
        // at most one directory scan every three ticks.
        self.next_scan = now
            + if self.cursors.values().any(|c| c.pending.is_some()) {
                2000
            } else {
                6000
            };
        items
    }

    fn scan(&mut self, source: Source, now: i64) -> Vec<NotifyItem> {
        let Some(root) = &self.root else {
            return Vec::new();
        };
        let since = self.since.max(now.saturating_sub(MAX_LAG_MS));
        let mut logs = Vec::new();
        let depth = if source == Source::Codex { 3 } else { 1 };
        collect(root, source, depth, since, &mut logs);
        logs.sort_unstable_by_key(|l| std::cmp::Reverse(l.modified));
        let mut items = Vec::new();
        for log in logs.iter().take(MAX_FILES) {
            let cursor = self.cursors.entry(log.path.clone()).or_default();
            if let Some(events) = cursor.scan(source, log, since, now) {
                items.extend(events.into_iter().map(|e| source.item(e, &log.path)));
            }
        }
        self.cursors
            .retain(|_, c| c.observed.is_some_and(|(mtime, _)| mtime >= since - 2000));
        items
    }
}

pub(super) struct TaskWatch {
    started: i64,
    codex: Watcher,
    claude: Watcher,
}

impl TaskWatch {
    pub(super) fn new() -> Self {
        Self {
            started: chrono::Utc::now().timestamp_millis(),
            codex: Watcher::default(),
            claude: Watcher::default(),
        }
    }

    pub(super) fn poll(&mut self, prefs: &NotifyPrefs) -> Vec<NotifyItem> {
        let mut items = Vec::new();
        let now = chrono::Utc::now().timestamp_millis();
        for (source, watcher) in [
            (Source::Codex, &mut self.codex),
            (Source::Claude, &mut self.claude),
        ] {
            let enabled_at = source.enabled_at().load(Ordering::Acquire);
            let root = prefs.module_enabled(source.kind()).then(|| source.root());
            let batch = watcher.update(source, root, enabled_at.max(self.started), now);
            if source.enabled_at().load(Ordering::Acquire) == enabled_at {
                items.extend(batch);
            }
        }
        items.sort_by_key(|item| item.time);
        items
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    struct Sample {
        root: PathBuf,
        path: PathBuf,
        source: Source,
        watcher: Watcher,
    }

    impl Sample {
        fn new(source: Source) -> Self {
            let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
            let path = root.join(match source {
                Source::Codex => "2026/12/14/rollout-demo.jsonl",
                Source::Claude => "project/demo.jsonl",
            });
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let s = Self {
                root,
                path,
                source,
                watcher: Watcher::default(),
            };
            if source == Source::Codex {
                s.append(
                    0,
                    json!({"type":"session_meta","payload":{"id":"demo","source":"cli"}}),
                );
            }
            s
        }

        fn append(&self, time: i64, mut row: Value) {
            row["timestamp"] = json!(chrono::DateTime::from_timestamp_millis(time)
                .unwrap()
                .to_rfc3339());
            let mut f = File::options()
                .create(true)
                .append(true)
                .open(&self.path)
                .unwrap();
            writeln!(f, "{row}").unwrap();
        }

        fn poll(&mut self, now: i64) -> Vec<NotifyItem> {
            self.watcher.next_scan = 0;
            let since = if self.watcher.root.is_none() {
                now
            } else {
                self.watcher.since
            };
            self.watcher
                .update(self.source, Some(self.root.clone()), since, now)
        }
    }

    impl Drop for Sample {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn event(kind: &str, id: &str) -> Value {
        json!({"type":"event_msg","payload":{"type":kind,"turn_id":id,"last_agent_message":"private body"}})
    }

    #[test]
    fn no_replay_on_start_reenable_rewrites_or_duplicate_turns() {
        let mut s = Sample::new(Source::Codex);
        s.append(100, event("task_complete", "old"));
        assert!(s.poll(200).is_empty());
        assert!(s.poll(205).is_empty());
        s.append(210, event("task_complete", "new"));
        s.append(215, event("turn_complete", "new"));
        let items = s.poll(220);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].time, 210);
        let key = crate::session_inspect::task_key("codex", &s.path);
        assert_eq!(items[0].task_key.as_ref(), Some(&key));
        assert!(!serde_json::to_string(&items).unwrap().contains(&key));
        assert_eq!(items[0].body, "本轮回复结束");
        assert!(!serde_json::to_string(&items).unwrap().contains("private"));
        assert!(s.poll(240).is_empty());
        let data = fs::read(&s.path).unwrap();
        fs::write(&s.path, &data).unwrap();
        assert!(s.poll(250).is_empty());
        s.watcher.update(Source::Codex, None, 0, 260);
        s.append(270, event("task_complete", "off"));
        assert!(s.poll(280).is_empty());
        assert!(s.poll(290).is_empty());
        s.append(300, event("turn_aborted", "stop"));
        assert_eq!(s.poll(310)[0].body, "本轮已中断");
    }

    #[test]
    fn rapid_toggle_resets_pending_and_catches_first_new_event() {
        let mut s = Sample::new(Source::Codex);
        s.append(30, event("error", "old"));
        assert!(s
            .watcher
            .update(s.source, Some(s.root.clone()), 20, 40)
            .is_empty());
        s.append(45, event("turn_complete", "off"));
        s.append(55, event("turn_complete", "after"));
        let items = s.watcher.update(s.source, Some(s.root.clone()), 50, 60);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].time, 55);
        assert!(s
            .watcher
            .update(s.source, Some(s.root.clone()), 50, 6061)
            .is_empty());
    }

    #[test]
    fn codex_partial_line_waits_for_newline_and_only_explicit_questions_notify() {
        let mut s = Sample::new(Source::Codex);
        s.poll(100);
        let mut f = File::options().append(true).open(&s.path).unwrap();
        write!(f, r#"{{"type":"response_item","timestamp":"1970-01-01T00:00:01Z","payload":{{"type":"function_call","name":"request_user_input","call_id":"q"}}}}"#).unwrap();
        assert!(s.poll(1010).is_empty());
        writeln!(f).unwrap();
        s.append(1020, json!({"type":"response_item","payload":{"type":"function_call","name":"shell","call_id":"other"}}));
        assert!(s.poll(1030).is_empty());
        assert_eq!(s.poll(1040)[0].body, "需要你回答问题");
        assert!(s.poll(1050).is_empty());
        s.append(
            1060,
            json!({"type":"event_msg","payload":{"type":"request_user_input","call_id":"q2"}}),
        );
        assert!(s.poll(1070).is_empty());
        s.append(1080,json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"q2"}}));
        assert!(s.poll(1090).is_empty());
        assert!(s.poll(1100).is_empty());
    }

    #[test]
    fn codex_ignores_retries_subagents_and_old_fork_history() {
        let mut s = Sample::new(Source::Codex);
        s.poll(100);
        s.append(110, event("stream_error", "retry"));
        s.append(120, event("error", "retry"));
        s.append(125, event("task_complete", "retry"));
        let items = s.poll(130);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].body, "本轮回复结束");
        assert!(s.poll(140).is_empty());
        s.append(150, event("error", "bad"));
        assert!(s.poll(160).is_empty());
        assert_eq!(s.poll(170)[0].body, "请求出错");
        s.path.set_file_name("rollout-child.jsonl");
        s.append(
            180,
            json!({"type":"session_meta","payload":{"source":{"subagent":{"thread_spawn":{}}}}}),
        );
        s.append(200, event("task_complete", "child"));
        s.path.set_file_name("rollout-fork.jsonl");
        s.append(
            230,
            json!({"type":"session_meta","payload":{"forked_from_id":"origin"}}),
        );
        s.append(210, event("task_complete", "inherited"));
        assert!(s.poll(250).is_empty());
        s.append(260, event("turn_complete", "own"));
        assert_eq!(s.poll(270).len(), 1);
    }

    #[test]
    fn terminal_codex_error_takes_precedence_and_is_not_repeated() {
        let mut s = Sample::new(Source::Codex);
        s.poll(10);
        s.append(15, event("task_started", "failed"));
        s.append(
            20,
            json!({"type":"event_msg","payload":{"type":"error","message":"private"}}),
        );
        let mut end = event("turn_complete", "failed");
        end["payload"]["error"] = json!({"message":"private"});
        s.append(22, end.clone());
        s.append(23, end);
        let items = s.poll(25);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].body, "请求出错");
        assert!(!serde_json::to_string(&items).unwrap().contains("private"));
        assert!(s.poll(26).is_empty());
    }

    #[test]
    fn claude_separates_turns_errors_questions_and_tools() {
        let mut s = Sample::new(Source::Claude);
        s.poll(10);
        let reply = json!({"type":"assistant","sessionId":"demo","message":{"id":"final","stop_reason":"end_turn","content":[{"type":"text","text":"private"}]}});
        s.append(
            15,
            json!({"type":"assistant","isSidechain":true,"message":{"stop_reason":"end_turn"}}),
        );
        s.append(
            16,
            json!({"type":"assistant","sessionId":"copied","message":{"stop_reason":"end_turn"}}),
        );
        s.append(17, json!({"type":"system","subtype":"api_error"}));
        s.append(18,json!({"type":"assistant","message":{"stop_reason":"tool_use","content":[{"type":"tool_use","name":"Bash"}]}}));
        assert!(s.poll(20).is_empty());
        assert!(s.poll(21).is_empty());
        let ask = json!({"type":"assistant","message":{"content":[{"type":"text"},{"type":"tool_use","name":"AskUserQuestion","id":"q"}]}});
        s.append(25, ask);
        assert!(s.poll(30).is_empty());
        assert_eq!(s.poll(32)[0].body, "需要你回答问题");
        s.append(35, reply.clone());
        s.append(36, reply.clone());
        let items = s.poll(40);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].kind, "claude");
        assert!(!serde_json::to_string(&items).unwrap().contains("private"));
        s.append(42,json!({"type":"assistant","uuid":"u","isApiErrorMessage":true,"message":{"stop_reason":"end_turn"}}));
        assert!(s.poll(45).is_empty());
        assert_eq!(s.poll(46)[0].body, "请求出错");
        s.path = s.root.join("project/demo/subagents/agent-test.jsonl");
        fs::create_dir_all(s.path.parent().unwrap()).unwrap();
        s.append(50, reply);
        assert!(s.poll(60).is_empty());
    }
}
