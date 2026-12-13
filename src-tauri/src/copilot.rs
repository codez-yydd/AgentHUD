//! GitHub Copilot CLI session-state importer. Only read local accounting events.
//! Format reference: ccusage/ccusage rust/adapters/copilot/src/parser/session_state.rs.
//! Detailed logs see receipts only. Legacy shutdown deltas also feed the overview.
use crate::{db, local_agents::LocalAgentSource, projects};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, UNIX_EPOCH},
};

const SCHEMA: &str = "
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS files (
    file TEXT PRIMARY KEY, size INTEGER NOT NULL, modified INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, file TEXT NOT NULL, event_key TEXT NOT NULL,
    session_id TEXT NOT NULL, started_at INTEGER NOT NULL, model_id TEXT NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
    cache_read_input_tokens INTEGER NOT NULL, cache_creation_input_tokens INTEGER NOT NULL,
    reasoning_tokens INTEGER NOT NULL, computed_total_tokens INTEGER NOT NULL,
    requests INTEGER NOT NULL, legacy INTEGER NOT NULL, cwd TEXT, project_key TEXT,
    UNIQUE(file,event_key)
);
CREATE INDEX IF NOT EXISTS cp_time ON events(started_at);
CREATE INDEX IF NOT EXISTS cp_session ON events(session_id);
CREATE INDEX IF NOT EXISTS cp_identity ON events(event_key, file);
-- A child call can be copied to its parent's file. Prefer its owner, otherwise
-- choose one stable copy. Never upload these records through the sync registry.
CREATE VIEW IF NOT EXISTS usage_total AS
 SELECT e.*, 'github-copilot' AS provider_id, NULL AS duration_ms
 FROM events e WHERE e.id = (
    SELECT c.id FROM events c WHERE c.event_key=e.event_key
    ORDER BY (c.file=c.session_id) DESC, c.file LIMIT 1
 );
CREATE VIEW IF NOT EXISTS model_usage AS
 SELECT *,id AS rowid FROM usage_total WHERE legacy=0;
";

fn session_root() -> Option<PathBuf> {
    std::env::var_os("COPILOT_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|p| p.join(".copilot")))
        .map(|p| p.join("session-state"))
}

pub fn has_local_data() -> bool {
    session_root().is_some_and(|p| p.is_dir())
}

pub fn path() -> Result<PathBuf, String> {
    Ok(crate::pricing::config_dir()?.join("copilot.sqlite"))
}

static LAST_IMPORT: Mutex<Option<Instant>> = Mutex::new(None);

pub fn import_incremental() -> Result<(), String> {
    let Some(root) = session_root().filter(|p| p.is_dir()) else {
        return Ok(());
    };
    let mut last = LAST_IMPORT.lock().unwrap_or_else(|e| e.into_inner());
    if last.is_some_and(|t| t.elapsed() < Duration::from_secs(5)) {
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

// Process only changed sessions. Replace each file's projections atomically so
// a rewrite, truncation or interrupted last line cannot add a second copy.
fn import(conn: &mut Connection, root: &Path) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
    let mut failed = 0;
    let mut usable = 0;
    for dir in fs::read_dir(root).map_err(|e| e.to_string())? {
        let Ok(dir) = dir else {
            failed += 1;
            continue;
        };
        if !dir.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Some(file) = dir.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let path = dir.path().join("events.jsonl");
        let meta = match path.symlink_metadata() {
            Ok(m) if m.is_file() => m,
            Ok(_) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                failed += 1;
                continue;
            }
        };
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|n| n.as_nanos() as i64)
            .unwrap_or(0);
        let size = meta.len();
        let old: Option<(u64, i64)> = conn
            .query_row(
                "SELECT size,modified FROM files WHERE file=?1",
                [&file],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if modified != 0 && old == Some((size, modified)) {
            usable += 1;
            continue;
        }
        let Ok(input) = fs::File::open(&path) else {
            failed += 1;
            continue;
        };
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM events WHERE file=?1", [&file])
            .map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(input.take(size));
        if parse(&tx, &file, &mut reader).is_err() || reader.into_inner().limit() != 0 {
            failed += 1;
            continue;
        }
        tx.execute(
            "INSERT OR REPLACE INTO files VALUES(?1,?2,?3)",
            params![file, size, modified],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        usable += 1;
    }
    if failed > 0 && usable > 0 {
        eprintln!("[agenthud-copilot] 跳过 {failed} 个无法读取的会话，保留上次已导入的记录");
    } else if failed > 0 {
        return Err(format!("Copilot CLI: {failed} 个会话读取失败"));
    }
    Ok(())
}

#[derive(Default, Clone, Copy, Debug, PartialEq)]
struct Counts {
    input: i64,
    output: i64,
    read: i64,
    write: i64,
    reasoning: i64,
    requests: i64,
}

impl Counts {
    fn read(v: &Value, requests: i64) -> Option<Self> {
        let number = |key: &str| match &v[key] {
            Value::Null => Some(0),
            n => n.as_i64().filter(|n| (0..=1_000_000_000_000).contains(n)),
        };
        if ![
            "inputTokens",
            "outputTokens",
            "cacheReadTokens",
            "cacheWriteTokens",
            "reasoningTokens",
        ]
        .iter()
        .any(|k| v[*k].is_number())
        {
            return None;
        }
        Some(Self {
            input: number("inputTokens")?,
            output: number("outputTokens")?,
            read: number("cacheReadTokens")?,
            write: number("cacheWriteTokens")?,
            reasoning: number("reasoningTokens")?,
            requests,
        })
    }

    fn delta(self, old: Self) -> Self {
        let diff = |n: i64, p: i64| (n - p).max(0);
        Self {
            input: diff(self.input, old.input),
            output: diff(self.output, old.output),
            read: diff(self.read, old.read),
            write: diff(self.write, old.write),
            reasoning: diff(self.reasoning, old.reasoning),
            requests: diff(self.requests, old.requests),
        }
    }
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn parse(conn: &Connection, file: &str, reader: &mut impl BufRead) -> Result<(), String> {
    let mut insert = conn
        .prepare(
            "INSERT INTO events(file,event_key,session_id,started_at,model_id,
        input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens,
        reasoning_tokens,computed_total_tokens,requests,legacy,cwd,project_key)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)
        ON CONFLICT(file,event_key) DO NOTHING",
        )
        .map_err(|e| e.to_string())?;
    let mut previous = HashMap::<String, Counts>::new();
    let mut receipts = false;
    let mut cwd: Option<String> = None;
    let mut line = Vec::new();
    let mut offset = 0u64;
    loop {
        line.clear();
        let n = reader
            .read_until(b'\n', &mut line)
            .map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        offset += n as u64;
        // Avoid deserializing prompt text and tool output for unrelated rows.
        if !line
            .split(|b| *b == b'"')
            .any(|word| word.starts_with(b"session."))
        {
            continue;
        }
        let Ok(event) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        let data = &event["data"];
        let Some(kind) = event["type"].as_str() else {
            continue;
        };
        if kind == "session.start" || kind == "session.resume" {
            if let Some(path) = nonempty(&data["context"]["cwd"]) {
                cwd = Some(path.to_owned())
            }
            continue;
        }
        if matches!(kind, "session.usage_checkpoint" | "session.shutdown")
            && data["usageAccountingWatermarks"]
                .as_object()
                .is_some_and(|m| m.values().any(|v| v.as_u64().unwrap_or(0) > 0))
        {
            receipts = true;
        }
        let Some(at) = event["timestamp"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.timestamp_millis())
        else {
            continue;
        };
        let mut add = |key: String, session: &str, model: &str, c: Counts, legacy: bool| {
            // Copilot includes both cache buckets in input and reasoning in output.
            // Both cache columns are subsets of input for price_cost(false).
            let input = c.input.max(c.read + c.write);
            let total = input + c.output;
            let path = if session == file {
                cwd.as_deref()
            } else {
                None
            };
            insert
                .execute(params![
                    file,
                    key,
                    session,
                    at,
                    model,
                    input,
                    c.output,
                    c.read,
                    c.write,
                    c.reasoning,
                    total,
                    c.requests,
                    legacy,
                    path,
                    path.and_then(projects::normalize_cwd)
                ])
                .map(|_| ())
                .map_err(|e| e.to_string())
        };
        match kind {
            "session.usage_record" => {
                let usage = &data["usage"];
                let Some(model) = nonempty(&usage["model"]) else {
                    continue;
                };
                let Some(c) = Counts::read(usage, 1) else {
                    continue;
                };
                receipts = true;
                let a = &usage["accounting"];
                let (key, session) = match (nonempty(&a["sourceSessionId"]), a["sequence"].as_u64())
                {
                    (Some(owner), Some(seq)) if seq > 0 => {
                        (format!("r:{}:{owner}:{seq}", owner.len()), owner)
                    }
                    _ => (
                        format!(
                            "e:{}:{file}:{}",
                            file.len(),
                            nonempty(&event["id"])
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("@{offset}"))
                        ),
                        file,
                    ),
                };
                add(key, session, model, c, false)?;
            }
            "session.shutdown" if !receipts => {
                let Some(models) = data["modelMetrics"].as_object() else {
                    continue;
                };
                for (model, m) in models {
                    if model.trim().is_empty() {
                        continue;
                    }
                    let requests = m["requests"]["count"]
                        .as_u64()
                        .filter(|n| *n <= 1_000_000_000)
                        .and_then(|n| i64::try_from(n).ok())
                        .unwrap_or(0);
                    let Some(current) = Counts::read(&m["usage"], requests) else {
                        continue;
                    };
                    let base = previous.entry(model.clone()).or_default();
                    let delta = current.delta(*base);
                    // Replayed or older cumulative snapshots must not lower the baseline.
                    *base = Counts {
                        input: base.input.max(current.input),
                        output: base.output.max(current.output),
                        read: base.read.max(current.read),
                        write: base.write.max(current.write),
                        reasoning: base.reasoning.max(current.reasoning),
                        requests: base.requests.max(current.requests),
                    };
                    if delta != Counts::default() {
                        add(format!("s:{offset}:{model}"), file, model, delta, true)?;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn read_db() -> Result<Connection, String> {
    import_incremental()?;
    let path = path()?;
    if path.is_file() {
        return Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string());
    }
    Err("未找到 GitHub Copilot CLI 会话目录".into())
}

fn stats_at(conn: &Connection, from: i64, to: i64) -> rusqlite::Result<db::Stats> {
    let mut stmt = conn.prepare(
        "SELECT model_id,SUM(requests),SUM(input_tokens),SUM(output_tokens),
        SUM(cache_read_input_tokens),SUM(cache_creation_input_tokens),SUM(reasoning_tokens),
        SUM(computed_total_tokens) FROM usage_total WHERE started_at>=?1 AND started_at<?2
        GROUP BY model_id ORDER BY 8 DESC,model_id",
    )?;
    let by_model = stmt
        .query_map([from, to], |r| {
            Ok(db::ModelStat {
                model_id: r.get(0)?,
                provider_id: "github-copilot".into(),
                requests: r.get(1)?,
                input_tokens: r.get(2)?,
                output_tokens: r.get(3)?,
                cache_read_tokens: r.get(4)?,
                cache_write_tokens: r.get(5)?,
                reasoning_tokens: r.get(6)?,
                total_tokens: r.get(7)?,
                speed: Default::default(),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let overall = db::OverallStat {
        requests: by_model.iter().map(|m| m.requests).sum(),
        input_tokens: by_model.iter().map(|m| m.input_tokens).sum(),
        output_tokens: by_model.iter().map(|m| m.output_tokens).sum(),
        cache_read_tokens: by_model.iter().map(|m| m.cache_read_tokens).sum(),
        cache_write_tokens: by_model.iter().map(|m| m.cache_write_tokens).sum(),
        reasoning_tokens: by_model.iter().map(|m| m.reasoning_tokens).sum(),
        total_tokens: by_model.iter().map(|m| m.total_tokens).sum(),
        speed: Default::default(),
    };
    let (earliest_ms, latest_ms) = conn.query_row(
        "SELECT MIN(started_at), MAX(started_at) FROM usage_total",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let current_model = conn
        .query_row(
            "SELECT model_id,provider_id,started_at FROM usage_total ORDER BY started_at DESC LIMIT 1",
            [],
            |r| Ok(db::CurrentModelStat {
                model_id: r.get(0)?,
                provider_id: r.get(1)?,
                last_used_ms: r.get(2)?,
            }),
        )
        .optional()?;
    Ok(db::Stats {
        from_ms: from,
        to_ms: to,
        overall,
        by_model,
        earliest_ms,
        latest_ms,
        current_model,
    })
}

fn trend_at(
    conn: &Connection,
    from: i64,
    to: i64,
    bucket: &str,
) -> rusqlite::Result<Vec<db::TrendBucketRaw>> {
    let mut start = db::align_bucket_start(from, bucket);
    let mut out = Vec::new();
    let mut stmt = conn.prepare(
        "SELECT model_id,SUM(requests),SUM(input_tokens),
        SUM(output_tokens),SUM(cache_read_input_tokens),SUM(computed_total_tokens),
        SUM(cache_creation_input_tokens) FROM usage_total WHERE started_at>=?1 AND started_at<?2 GROUP BY model_id",
    )?;
    while start < to && out.len() < 5000 {
        let end = if bucket == "hour" {
            start.saturating_add(3600000)
        } else {
            let next = db::align_bucket_start(start.saturating_add(36 * 3600000), bucket);
            if next <= start {
                break;
            }
            next
        };
        let by_model = stmt
            .query_map([start.max(from), end.min(to)], |r| {
                Ok(db::BucketModelStat {
                    model_id: r.get(0)?,
                    provider_id: "github-copilot".into(),
                    requests: r.get(1)?,
                    input_tokens: r.get(2)?,
                    output_tokens: r.get(3)?,
                    cache_read_tokens: r.get(4)?,
                    total_tokens: r.get(5)?,
                    cache_write_tokens: r.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        out.push(db::TrendBucketRaw {
            label: db::bucket_label(start, bucket),
            requests: by_model.iter().map(|m| m.requests).sum(),
            total_tokens: by_model.iter().map(|m| m.total_tokens).sum(),
            by_model,
        });
        start = end;
    }
    Ok(out)
}

pub(crate) struct Copilot;
impl LocalAgentSource for Copilot {
    fn source(&self) -> &'static str {
        "copilot"
    }
    fn has_local_data(&self) -> bool {
        has_local_data()
    }
    fn list_models(&self) -> Result<Vec<db::ModelInfo>, String> {
        let conn = read_db()?;
        let mut stmt = conn
            .prepare("SELECT DISTINCT model_id FROM usage_total ORDER BY model_id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(db::ModelInfo {
                    provider_id: "github-copilot".into(),
                    model_id: r.get(0)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
    }
    fn query_stats(&self, from: i64, to: i64) -> Result<db::Stats, String> {
        stats_at(&read_db()?, from, to).map_err(|e| e.to_string())
    }
    fn query_trend(
        &self,
        from: i64,
        to: i64,
        bucket: &str,
    ) -> Result<Vec<db::TrendBucketRaw>, String> {
        trend_at(&read_db()?, from, to, bucket).map_err(|e| e.to_string())
    }
    fn query_period_buckets(
        &self,
        periods: &[(i64, i64)],
    ) -> Result<Vec<db::PeriodBucket>, String> {
        let conn = read_db()?;
        let mut stmt = conn
            .prepare(
                "SELECT COALESCE(SUM(computed_total_tokens),0), COALESCE(SUM(requests),0)
             FROM usage_total WHERE started_at>=?1 AND started_at<?2",
            )
            .map_err(|e| e.to_string())?;
        periods
            .iter()
            .map(|&(reset_at, end_at)| {
                stmt.query_row([reset_at, end_at], |r| {
                    Ok(db::PeriodBucket {
                        reset_at,
                        end_at,
                        total_tokens: r.get(0)?,
                        requests: r.get(1)?,
                    })
                })
                .map_err(|e| e.to_string())
            })
            .collect()
    }

    // These connection-based projections use the same normalized model_usage
    // columns. Never fabricate individual calls from a cumulative shutdown.
    fn query_window_sessions(
        &self,
        start: i64,
        limit: usize,
    ) -> Result<crate::session_hud::AgentWindowSessions, String> {
        crate::opencode::query_window_sessions_at(&read_db()?, start, limit)
    }
    fn query_project_model_rows(
        &self,
        from: i64,
        to: i64,
    ) -> Result<Vec<projects::ProjectModelRow>, String> {
        crate::opencode::query_project_model_rows_at(&read_db()?, from, to)
    }
    fn query_project_session_counts(
        &self,
        from: i64,
        to: i64,
    ) -> Result<Vec<(String, i64)>, String> {
        crate::opencode::query_project_session_counts_at(&read_db()?, from, to)
    }
    fn query_project_display_paths(&self) -> Result<Vec<(String, String)>, String> {
        crate::opencode::query_project_display_paths_at(&read_db()?)
    }
    fn query_project_sessions(
        &self,
        key: &str,
        from: i64,
        to: i64,
        offset: u32,
        limit: u32,
    ) -> Result<(u32, Vec<projects::ProjectSessionModelRow>), String> {
        crate::opencode::query_project_sessions_at(&read_db()?, key, from, to, offset, limit)
    }
}

pub fn snapshot(
    from: i64,
    to: i64,
    bucket: &str,
) -> Result<(db::Stats, Vec<db::TrendBucketRaw>), String> {
    let mut conn = read_db()?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let stats = stats_at(&tx, from, to).map_err(|e| e.to_string())?;
    let trend = trend_at(&tx, from, to, bucket).map_err(|e| e.to_string())?;
    Ok((stats, trend))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("agenthud-copilot-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn put(&self, session: &str, lines: &[Value]) {
            let dir = self.0.join(session);
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("events.jsonl"),
                lines
                    .iter()
                    .map(Value::to_string)
                    .collect::<Vec<_>>()
                    .join("\n"),
            )
            .unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn receipt(seq: u64) -> Value {
        json!({"type":"session.usage_record","timestamp":"2026-11-01T09:00:00Z","id":format!("r{seq}"),"data":{"usage":{
            "model":"m","inputTokens":100,"outputTokens":15,"reasoningTokens":3,"cacheReadTokens":60,"cacheWriteTokens":5,
            "accounting":{"sourceSessionId":"owner","sequence":seq}
        }}})
    }
    fn end(day: u8, input: i64, count: i64) -> Value {
        json!({"type":"session.shutdown","timestamp":format!("2026-11-{day:02}T08:00:00Z"),"data":{"modelMetrics":{
            "m":{"usage":{"inputTokens":input,"outputTokens":10,"cacheReadTokens":3},"requests":{"count":count}}
        }}})
    }
    #[test]
    fn receipts_are_unique_across_files_and_owner_wins() {
        let f = Fixture::new();
        let mut db = Connection::open_in_memory().unwrap();
        f.put("child", &[receipt(1), receipt(2)]);
        let start = json!({"type":"session.start","data":{"context":{"cwd":"/example/project"}}});
        f.put("owner", &[start, receipt(1), receipt(1), end(2, 300, 4)]);
        import(&mut db, &f.0).unwrap();
        let changes = db.total_changes();
        import(&mut db, &f.0).unwrap();
        assert_eq!(changes, db.total_changes());
        let stats = stats_at(&db, 0, i64::MAX).unwrap().overall;
        assert_eq!(
            (stats.requests, stats.input_tokens, stats.output_tokens),
            (2, 200, 30)
        );
        assert_eq!(
            (
                stats.cache_read_tokens,
                stats.cache_write_tokens,
                stats.reasoning_tokens,
                stats.total_tokens
            ),
            (120, 10, 6, 230)
        );
        let (_, rows) =
            crate::request_logs::query_source_at(&db, "copilot", 0, i64::MAX, Some("m"), 20)
                .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].total_tokens, 115);
        assert_eq!(rows[0].cache_write_tokens, 5);
        assert_eq!(crate::session_inspect::prompt_tokens(&rows[0]), 100);
        let from = rows[0].started_at;
        let trend = trend_at(&db, from, from + 1, "hour").unwrap();
        let bucket = &trend[0].by_model[0];
        assert_eq!((bucket.input_tokens, bucket.cache_write_tokens), (200, 10));
        let prices = std::collections::BTreeMap::from([(
            "m".into(),
            crate::pricing::ModelPrice {
                input: 1.,
                output: 2.,
                cache_read: 0.1,
                cache_write: Some(3.),
            },
        )]);
        let actual = crate::cost_for(bucket, &prices);
        assert!((actual - (70. + 60. + 12. + 30.) / 1_000_000.).abs() < 1e-10);
        assert!(trend_at(&db, from - 1, from, "hour")
            .unwrap()
            .iter()
            .all(|b| b.requests == 0));
        assert_eq!(rows[0].session_id.as_deref(), Some("owner"));
        assert!(rows[0].duration_ms.is_none());
        let sessions = crate::opencode::query_window_sessions_at(&db, 0, 20).unwrap();
        assert_eq!(sessions.total_active, 1);
        assert_eq!(sessions.sessions[0].session_id, "owner");
        let projects = crate::opencode::query_project_model_rows_at(&db, 0, i64::MAX).unwrap();
        assert!(projects
            .iter()
            .any(|p| p.project_key == "/example/project" && p.total_tokens == 115));
        let n: i64 = db
            .query_row(
                "SELECT count(*) FROM model_usage WHERE rowid IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 2);
    }

    #[test]
    fn resumed_shutdown_adds_only_delta_and_never_invents_log_rows() {
        let f = Fixture::new();
        let mut db = Connection::open_in_memory().unwrap();
        f.put(
            "old",
            &[
                end(1, 100, 3),
                end(2, 175, 5),
                end(2, 175, 5),
                end(2, 100, 3),
                end(3, 200, 6),
            ],
        );
        import(&mut db, &f.0).unwrap();
        let day2 = chrono::DateTime::parse_from_rfc3339("2026-11-02T00:00:00Z")
            .unwrap()
            .timestamp_millis();
        let stats = stats_at(&db, 0, i64::MAX).unwrap().overall;
        assert_eq!((stats.requests, stats.total_tokens), (6, 210));
        let total = trend_at(&db, day2, day2 + 86400000, "day").unwrap();
        assert_eq!(total.iter().map(|b| b.total_tokens).sum::<i64>(), 75);
        assert_eq!(total.iter().map(|b| b.requests).sum::<i64>(), 2);
        assert_eq!(
            crate::opencode::query_window_sessions_at(&db, 0, 20)
                .unwrap()
                .total_active,
            0
        );
    }

    #[test]
    fn checkpoint_and_legacy_transition_do_not_double_count() {
        let f = Fixture::new();
        let mut db = Connection::open_in_memory().unwrap();
        f.put("owner", &[end(1, 50, 1), receipt(1), end(2, 150, 2)]);
        f.put("parent",&[json!({"type":"session.usage_checkpoint","data":{"usageAccountingWatermarks":{"owner":1}}}),end(3,150,2)]);
        import(&mut db, &f.0).unwrap();
        assert_eq!(
            stats_at(&db, 0, i64::MAX).unwrap().overall.total_tokens,
            175
        );
    }

    #[test]
    fn incomplete_tail_retry_and_truncation() {
        let f = Fixture::new();
        let mut db = Connection::open_in_memory().unwrap();
        let mut event = receipt(0);
        event["data"]["usage"]["accounting"] = Value::Null;
        let line = event.to_string();
        f.put("owner", &[event.clone(), event.clone()]);
        let path = f.0.join("owner/events.jsonl");
        fs::write(
            &path,
            format!("bad json\n{line}\n{line}\n{{\"type\":\"session.usage_record\""),
        )
        .unwrap();
        import(&mut db, &f.0).unwrap();
        assert_eq!(stats_at(&db, 0, i64::MAX).unwrap().overall.requests, 1);
        f.put("owner", &[event, receipt(1)]);
        import(&mut db, &f.0).unwrap();
        assert_eq!(stats_at(&db, 0, i64::MAX).unwrap().overall.requests, 2);
        f.put("owner", &[receipt(2)]);
        import(&mut db, &f.0).unwrap();
        assert_eq!(stats_at(&db, 0, i64::MAX).unwrap().overall.requests, 1);
    }
}
