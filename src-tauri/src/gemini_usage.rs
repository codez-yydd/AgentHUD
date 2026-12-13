//! Local Gemini CLI usage. See google-gemini/gemini-cli chatRecordingService.ts
//! and ccusage/ccusage rust/adapters/gemini/src/parser.rs for format details.
//! No credential access, message content, tool results or network calls here.
use crate::{projects, session_usage::SessionSource};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, UNIX_EPOCH},
};

pub(crate) static SOURCE: SessionSource = SessionSource {
    name: "gemini",
    present: has_local_data,
    open: read_db,
};
static LAST_IMPORT: Mutex<Option<Instant>> = Mutex::new(None);

const SCHEMA: &str = "
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS files (
    file TEXT PRIMARY KEY, size INTEGER NOT NULL, modified INTEGER NOT NULL, cwd TEXT
);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, file TEXT NOT NULL, event_key TEXT NOT NULL,
    session_id TEXT NOT NULL, started_at INTEGER NOT NULL, model_id TEXT NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
    cache_read_input_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL,
    computed_total_tokens INTEGER NOT NULL, cwd TEXT, project_key TEXT,
    UNIQUE(file,event_key)
);
CREATE INDEX IF NOT EXISTS gem_time ON events(started_at);
CREATE INDEX IF NOT EXISTS gem_session ON events(session_id);
CREATE INDEX IF NOT EXISTS gem_identity ON events(event_key,file);
-- A legacy .json can survive migration to .jsonl. Prefer the new copy.
CREATE VIEW IF NOT EXISTS usage_total AS
 SELECT e.*, 'google' AS provider_id, 1 AS requests, 0 AS cache_creation_input_tokens,
        NULL AS duration_ms
 FROM events e WHERE e.id = (
    SELECT c.id FROM events c WHERE c.event_key=e.event_key
    ORDER BY (c.file LIKE '%.jsonl') DESC, c.file LIMIT 1
 );
CREATE VIEW IF NOT EXISTS model_usage AS SELECT *,id AS rowid FROM usage_total;
";

fn root() -> PathBuf {
    crate::gemini::gemini_home().join("tmp")
}

fn directory(p: &Path) -> bool {
    p.symlink_metadata().is_ok_and(|m| m.is_dir())
}

pub(crate) fn has_local_data() -> bool {
    fs::read_dir(root()).is_ok_and(|mut dirs| {
        dirs.any(|d| {
            d.is_ok_and(|d| {
                d.file_type().is_ok_and(|t| t.is_dir()) && directory(&d.path().join("chats"))
            })
        })
    })
}

pub(crate) fn path() -> Result<PathBuf, String> {
    // A profile switch must not overlay the previous profile's history on
    // the new OAuth account. Keep the path itself out of the database name.
    let digest = Sha256::digest(root().as_os_str().as_encoded_bytes());
    Ok(crate::pricing::config_dir()?.join(format!("gemini-usage-{digest:x}.sqlite")))
}

pub(crate) fn import_incremental() -> Result<(), String> {
    let mut last = LAST_IMPORT.lock().unwrap_or_else(|e| e.into_inner());
    if last.is_some_and(|t| t.elapsed() < Duration::from_secs(5)) {
        return Ok(());
    }
    let root = root();
    if !root.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let dest = path()?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut conn = Connection::open(dest).map_err(|e| e.to_string())?;
    conn.busy_timeout(Duration::from_secs(3))
        .map_err(|e| e.to_string())?;
    import(&mut conn, &root)?;
    *last = Some(Instant::now());
    Ok(())
}

fn read_db() -> Result<Connection, String> {
    import_incremental()?;
    let path = path()?;
    if !path.is_file() {
        // OAuth-only accounts may have no recorded sessions. An empty
        // snapshot keeps quota available without a misleading read error.
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
        return Ok(conn);
    }
    Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())
}

// Current CLI stores the actual project path in this marker. A hash or slug
// without a marker is not a reliable path, so leave the project unassigned.
fn project_root(project: &Path) -> Option<String> {
    let p = project.join(".project_root");
    let m = p.symlink_metadata().ok()?;
    if !m.is_file() || m.len() > 16384 {
        return None;
    }
    let value = fs::read_to_string(p).ok()?;
    let value = value.trim();
    Path::new(value).is_absolute().then(|| value.to_owned())
}

fn import(conn: &mut Connection, root: &Path) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
    let mut failed = 0;
    let mut usable = 0;
    for project in fs::read_dir(root).map_err(|e| e.to_string())? {
        let Ok(project) = project else {
            failed += 1;
            continue;
        };
        if !project.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let chats = project.path().join("chats");
        if !directory(&chats) {
            continue;
        }
        let cwd = project_root(&project.path());
        // Main sessions live under chats/, subagents one level below.
        let mut stack = vec![chats.clone()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                failed += 1;
                continue;
            };
            for entry in entries {
                let Ok(entry) = entry else {
                    failed += 1;
                    continue;
                };
                let Ok(kind) = entry.file_type() else {
                    failed += 1;
                    continue;
                };
                let path = entry.path();
                if kind.is_dir() && dir == chats {
                    stack.push(path);
                    continue;
                }
                if !kind.is_file()
                    || !matches!(
                        path.extension().and_then(|s| s.to_str()),
                        Some("json" | "jsonl")
                    )
                {
                    continue;
                }
                let Some(key) = path.strip_prefix(root).ok().and_then(Path::to_str) else {
                    continue;
                };
                match import_file(conn, &path, key, cwd.as_deref()) {
                    Ok(()) => usable += 1,
                    Err(err) if err.is::<rusqlite::Error>() => return Err(err.to_string()),
                    Err(_) => failed += 1,
                }
            }
        }
    }
    if failed > 0 {
        let msg = format!("Gemini CLI 有 {failed} 个会话读取失败，已保留之前的记录");
        if usable == 0 {
            return Err(msg);
        }
        eprintln!("[agenthud] {msg}");
    }
    Ok(())
}

type ImportResult = Result<(), Box<dyn std::error::Error>>;

fn import_file(conn: &mut Connection, path: &Path, file: &str, cwd: Option<&str>) -> ImportResult {
    let meta = path.symlink_metadata()?;
    if !meta.is_file() {
        return Ok(());
    }
    let size = meta.len();
    let modified = meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos() as i64;
    let unchanged = conn
        .query_row(
            "SELECT 1 FROM files WHERE file=?1 AND size=?2 AND modified=?3 AND cwd IS ?4",
            params![file, size, modified, cwd],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if unchanged {
        return Ok(());
    }
    let mut reader = BufReader::new(fs::File::open(path)?.take(size));
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM events WHERE file=?1", [file])?;
    let mut session = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file)
        .to_owned();
    let mut seq = 0;
    let mut valid = false;
    {
        let mut insert = tx.prepare(
            "INSERT INTO events(file,event_key,session_id,started_at,model_id,
             input_tokens,output_tokens,cache_read_input_tokens,reasoning_tokens,
             computed_total_tokens,cwd,project_key)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
             ON CONFLICT(file,event_key) DO UPDATE SET
             model_id=excluded.model_id,input_tokens=excluded.input_tokens,
             output_tokens=excluded.output_tokens,cache_read_input_tokens=excluded.cache_read_input_tokens,
             reasoning_tokens=excluded.reasoning_tokens,computed_total_tokens=excluded.computed_total_tokens"
        )?;
        let project = cwd.and_then(projects::normalize_cwd);
        let mut consume = |row: Record| -> ImportResult {
            valid |=
                text(&row.session_id).is_some() || row.kind.is_string() || !row.messages.is_empty();
            if let Some(id) = text(&row.session_id) {
                session = id.to_owned();
            }
            // Resume can change the active session ID. Keep the original identity
            // for the file. A rewind removes context, not previously incurred usage.
            let direct = Message {
                kind: row.kind,
                id: row.id,
                timestamp: row.timestamp,
                model: row.model,
                tokens: row.tokens,
            };
            for m in row
                .messages
                .iter()
                .chain(row.set.iter().flat_map(|s| &s.messages))
                .chain(std::iter::once(&direct))
            {
                if m.kind != "gemini" {
                    continue;
                }
                seq += 1;
                let Some(t) = usage(&m.tokens) else { continue };
                let Some(at) = text(&m.timestamp)
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                    .map(|t| t.timestamp_millis())
                else {
                    continue;
                };
                let model = text(&m.model).unwrap_or("unknown");
                let key = match text(&m.id) {
                    Some(id) => format!("m:{at}:{id}"),
                    None => format!("s:{}:{session}:{at}:{seq}", session.len()),
                };
                insert.execute(params![
                    file, key, session, at, model, t.input, t.output, t.cached, t.thoughts,
                    t.total, cwd, project
                ])?;
            }
            Ok(())
        };
        if path.extension().is_some_and(|e| e == "jsonl") {
            let mut line = Vec::new();
            loop {
                line.clear();
                if reader.read_until(b'\n', &mut line)? == 0 {
                    break;
                }
                if let Ok(record) = serde_json::from_slice(&line) {
                    consume(record)?;
                }
            }
        } else {
            consume(serde_json::from_reader(&mut reader)?)?;
        }
    }
    if !valid || reader.into_inner().limit() != 0 {
        return Err("incomplete session".into());
    }
    tx.execute(
        "INSERT OR REPLACE INTO files VALUES(?1,?2,?3,?4)",
        params![file, size, modified, cwd],
    )?;
    tx.commit()?;
    Ok(())
}

fn text(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

// Ignore content and tool payloads during deserialization. The same message
// can appear repeatedly as the CLI attaches usage or updates tool results.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Message {
    id: Value,
    #[serde(rename = "type")]
    kind: Value,
    timestamp: Value,
    model: Value,
    tokens: Value,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct History {
    messages: Vec<Message>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Record {
    #[serde(rename = "sessionId")]
    session_id: Value,
    messages: Vec<Message>,
    #[serde(rename = "$set")]
    set: Option<History>,
    // Explicit fields avoid serde(flatten) buffering arbitrary message content.
    #[serde(rename = "type")]
    kind: Value,
    id: Value,
    timestamp: Value,
    model: Value,
    tokens: Value,
}

#[derive(Debug, PartialEq)]
struct Usage {
    input: i64,
    output: i64,
    cached: i64,
    thoughts: i64,
    total: i64,
}

fn usage(tokens: &Value) -> Option<Usage> {
    let obj = tokens.as_object()?;
    let count = |key: &str| match obj.get(key) {
        None | Some(Value::Null) => Some(0),
        Some(v) => v.as_i64().filter(|n| (0..=1_000_000_000).contains(n)),
    };
    let prompt = count("input")?;
    let cached = count("cached")?;
    let tool = count("tool")?;
    let thoughts = count("thoughts")?;
    let output = count("output")? + thoughts;
    let total = count("total")?;
    // Official prompt counts include cached input. Some legacy sessions
    // explicitly report the exclusive convention via their total.
    let input = if cached > 0 && total == prompt + tool + output + cached {
        prompt + tool + cached
    } else {
        prompt.max(cached) + tool
    };
    let total = if total > 0 { total } else { input + output };
    (total > 0).then_some(Usage {
        input,
        output,
        cached,
        thoughts,
        total,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_usage::{stats_at, trend_at};
    use serde_json::json;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("agenthud-gemini-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(root.join("demo/chats")).unwrap();
            fs::write(
                root.join("demo/.project_root"),
                std::env::temp_dir()
                    .join("demo")
                    .to_string_lossy()
                    .as_bytes(),
            )
            .unwrap();
            Self(root)
        }
        fn write(&self, name: &str, body: &str) {
            let p = self.0.join("demo/chats").join(name);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, body).unwrap();
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn msg(id: &str) -> Value {
        json!({"id":id,"type":"gemini","model":"gemini-2.5-pro","timestamp":"2026-12-01T19:23:51Z",
            "tokens":{"input":100,"cached":25,"tool":5,"output":15,"thoughts":10,"total":130},
            "content":"not an accounting field"})
    }
    #[test]
    fn migrated_and_resumed_session_matches_logs_trend_and_project() {
        let f = Fixture::new();
        let mut db = Connection::open_in_memory().unwrap();
        let first = msg("1");
        let mut old = first.clone();
        old["tokens"]["total"] = json!(99);
        f.write(
            "session-a.json",
            &json!({"sessionId":"a","messages":[old]}).to_string(),
        );
        let mut no_usage = first.clone();
        no_usage["tokens"] = Value::Null;
        f.write(
            "session-a.jsonl",
            &[
                json!({"sessionId":"a","projectHash":"p"}),
                no_usage,
                first.clone(),
                first.clone(),
                json!({"$set":{"messages":[first]}}),
                json!({"$set":{"sessionId":"new"}}),
                json!({"$rewindTo":"1"}),
                msg("2"),
            ]
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
        );
        import(&mut db, &f.0).unwrap();
        let changes = db.total_changes();
        import(&mut db, &f.0).unwrap();
        assert_eq!(db.total_changes(), changes);
        let stats = stats_at(&db, 0, i64::MAX).unwrap();
        let s = stats.overall;
        assert_eq!(
            (
                s.requests,
                s.total_tokens,
                s.input_tokens,
                s.output_tokens,
                s.cache_read_tokens,
                s.reasoning_tokens
            ),
            (2, 260, 210, 50, 50, 20)
        );
        assert_eq!(stats.by_model[0].provider_id, "google");
        let (_, logs) = crate::request_logs::query_source_at(
            &db,
            "gemini",
            0,
            i64::MAX,
            Some("gemini-2.5-pro"),
            20,
        )
        .unwrap();
        assert_eq!(logs.len(), 2);
        assert_eq!(logs[0].session_id.as_deref(), Some("a"));
        assert_eq!(crate::session_inspect::prompt_tokens(&logs[0]), 105);
        let at = logs[0].started_at;
        let trend = trend_at(&db, at, at + 1, "hour").unwrap();
        assert_eq!(trend[0].total_tokens, 260);
        assert_eq!(trend[0].by_model[0].provider_id, "google");
        assert_eq!(stats_at(&db, 0, at).unwrap().overall.requests, 0);
        let projects = crate::opencode::query_project_model_rows_at(&db, 0, i64::MAX).unwrap();
        assert_eq!(projects[0].total_tokens, 260);
        let prices = std::collections::BTreeMap::from([(
            "gemini-2.5-pro".into(),
            crate::pricing::ModelPrice {
                input: 1.,
                output: 2.,
                cache_read: 0.1,
                cache_write: None,
            },
        )]);
        assert!(
            (crate::cost_for(&trend[0].by_model[0], &prices) - 265. / 1_000_000.).abs() < 1e-10
        );
    }
    #[test]
    fn partial_legacy_rewrite_preserves_last_good_counts() {
        let f = Fixture::new();
        let mut db = Connection::open_in_memory().unwrap();
        let mut user = msg("user");
        user["type"] = json!("user");
        f.write(
            "session-b.json",
            &json!({"sessionId":"b","messages":[user,msg("3")]}).to_string(),
        );
        import(&mut db, &f.0).unwrap();
        f.write("session-b.json", "{\"messages\":[");
        assert!(import(&mut db, &f.0).is_err());
        assert_eq!(
            stats_at(&db, 0, i64::MAX).unwrap().overall.total_tokens,
            130
        );
        f.write(
            "session-b.json",
            &json!({"sessionId":"b","messages":[msg("4"),msg("5")]}).to_string(),
        );
        import(&mut db, &f.0).unwrap();
        assert_eq!(
            stats_at(&db, 0, i64::MAX).unwrap().overall.total_tokens,
            260
        );
    }
    #[test]
    fn subagents_and_incomplete_jsonl_recover_without_double_counting() {
        let f = Fixture::new();
        let mut db = Connection::open_in_memory().unwrap();
        let file = "parent/worker.jsonl";
        let mut missing = msg("missing");
        missing["timestamp"] = Value::Null;
        let body = format!(
            "{{\"sessionId\":\"worker\"}}\n{}\nnot json\n{}\n",
            msg("1"),
            missing
        );
        f.write(file, &format!("{body}{{\"type\":"));
        import(&mut db, &f.0).unwrap();
        assert_eq!(stats_at(&db, 0, i64::MAX).unwrap().overall.requests, 1);
        let mut unknown = msg("2");
        unknown["model"] = Value::Null;
        f.write(file, &format!("{body}{unknown}"));
        import(&mut db, &f.0).unwrap();
        let stats = stats_at(&db, 0, i64::MAX).unwrap();
        assert_eq!(stats.overall.requests, 2);
        assert!(stats.by_model.iter().any(|m| m.model_id == "unknown"));
        let sessions = crate::opencode::query_window_sessions_at(&db, 0, 20).unwrap();
        assert_eq!(sessions.sessions[0].session_id, "worker");
    }
    #[test]
    fn cache_and_reasoning_are_counted_once() {
        for (tokens, input, total) in [
            (
                json!({"input":20,"cached":5,"output":2,"thoughts":3}),
                20,
                25,
            ),
            (
                json!({"input":20,"cached":5,"output":2,"thoughts":3,"total":30}),
                25,
                30,
            ),
            (json!({"total":45}), 0, 45),
            (json!({"cached":12,"tool":2}), 14, 14),
        ] {
            let t = usage(&tokens).unwrap();
            assert_eq!((t.input, t.total), (input, total));
        }
        for invalid in [
            json!({}),
            json!({"input":-1}),
            json!({"cached":"12"}),
            json!({"output":i64::MAX}),
        ] {
            assert!(usage(&invalid).is_none());
        }
    }
}
