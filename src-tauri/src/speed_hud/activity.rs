//! Local activity is independent of the rolling token window. Only truncated
//! SHA-256 digests leave this module. Never forward raw log or database keys.
use super::{RawRow, SpeedHudModel, IN_FLIGHT_STALE_MS};
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::Duration,
};

const TASK_MS: i64 = 300_000;
fn fresh(now: i64, at: i64, ttl: i64) -> bool {
    at > 0 && (0..=ttl).contains(&now.saturating_sub(at))
}

#[derive(Default)]
pub(super) struct Activity {
    // Keep requests separate even if multiple streams belong to one session.
    tasks: HashMap<String, HashMap<String, String>>,
}

#[derive(Clone, Debug, Default)]
pub(super) struct Keys {
    pub sessions: Vec<String>,
    pub streams: Vec<String>,
    pub model_streams: HashMap<(String, String), Vec<String>>,
}

pub(super) fn digest(kind: &str, key: &str, request: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(format!("agenthud-live-v1/{kind}/{}/", key.len()));
    hash.update(key.as_bytes());
    hash.update(request.as_bytes());
    format!("{:x}", hash.finalize())[..32].to_owned()
}

impl Activity {
    fn task(&mut self, key: &str) {
        self.tasks.entry(key.into()).or_default();
    }

    fn output(&mut self, key: &str, request: &str, model: &str) {
        self.tasks
            .entry(key.into())
            .or_default()
            .insert(request.into(), model.into());
    }

    // A tail event knows about tool calls and terminal states the usage
    // importer does not see. Replace its provisional row for this session.
    pub(super) fn tail(&mut self, key: &str, busy: bool, output: Option<i64>, model: &str) {
        self.tasks.remove(key);
        if busy {
            self.task(key);
            if let Some(start) = output {
                self.output(key, &start.to_string(), model);
            }
        }
    }

    pub(super) fn row(&mut self, source: &str, r: &RawRow, now: i64) {
        if r.session_id.trim().is_empty() {
            return;
        }
        let key = format!("{source}:{}", r.session_id);
        let status = r
            .status
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let at = r.completed_at.filter(|t| *t > 0).unwrap_or(r.started_at);
        if matches!(
            status.as_str(),
            "pending"
                | "started"
                | "running"
                | "in_progress"
                | "inprogress"
                | "streaming"
                | "generating"
        ) && r.completed_at.unwrap_or_default() <= 0
        {
            let touch = r.updated_at.filter(|t| *t > 0).unwrap_or(at);
            if fresh(now, at, TASK_MS) && fresh(now, touch, TASK_MS) {
                self.task(&key);
                if fresh(now, touch, IN_FLIGHT_STALE_MS)
                    && (r.output_tokens > 0
                        || status == "streaming"
                        || r.first_token_at.is_some_and(|t| t > 0))
                {
                    self.output(
                        &key,
                        &format!(
                            "{}:{}",
                            r.request_started_at.unwrap_or(r.started_at),
                            r.request_key
                        ),
                        &r.model_id,
                    );
                }
            }
        } else if status.is_empty() && fresh(now, at, IN_FLIGHT_STALE_MS) {
            // Usage-only sources (including Gemini/Copilot) may lack any
            // duration. Never use import time or infer a live output stream.
            self.task(&key);
        }
    }

    pub(super) fn finish(self, models: &mut [SpeedHudModel]) -> Keys {
        let mut keys = Keys::default();
        for model in models.iter_mut() {
            model.streams = 0;
        }
        for (key, streams) in self.tasks {
            keys.sessions.push(digest("session", &key, ""));
            let source = key.split_once(':').unwrap().0;
            for (request, model) in streams {
                let hash = digest("stream", &key, &request);
                keys.streams.push(hash.clone());
                if let Some(m) = models
                    .iter_mut()
                    .find(|m| m.source == source && m.model_id.eq_ignore_ascii_case(&model))
                {
                    m.streams += 1;
                    keys.model_streams
                        .entry((m.source.clone(), m.model_id.clone()))
                        .or_default()
                        .push(hash);
                }
            }
        }
        keys.sessions.sort_unstable();
        keys.streams.sort_unstable();
        keys
    }

    pub(super) fn kimi(&mut self, db: &Connection, now: i64) {
        // Kimi step ids are scoped to a wire file. Multiple agents can
        // use the same step id in one session. Ignore abandoned older turns.
        let Ok(mut stmt) = db.prepare(
            "SELECT * FROM (
            SELECT session_id,state,COALESCE(started_at,updated_at) AS started,
                   updated_at,turn_id,step_key,output_tokens,file_path
            FROM step_meta ORDER BY rowid DESC LIMIT 500
        ) ORDER BY started DESC,turn_id DESC",
        ) else {
            return;
        };
        let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, String>(7)?,
            ))
        }) else {
            return;
        };
        let mut seen = HashSet::new();
        let mut turns = HashMap::new();
        for (id, state, start, updated, turn, step, tokens, file) in rows.flatten() {
            if id.is_empty() || !fresh(now, updated.max(start), TASK_MS) {
                continue;
            }
            let key = format!("kimi:{id}");
            if seen.insert(key.clone()) {
                self.tasks.remove(&key);
            }
            let current = turns.entry((id, file.clone())).or_insert(turn);
            if *current == turn && state == "running" && fresh(now, start, TASK_MS) {
                self.task(&key);
                if tokens > 0 && fresh(now, updated, IN_FLIGHT_STALE_MS) {
                    self.output(
                        &key,
                        &format!("{}:{turn}:{step}", file.replace('\\', "/")),
                        "",
                    );
                }
            }
        }
    }

    fn zcode(&mut self, db: &Connection, now: i64) {
        // Native ZCode uses rowid, not the importer id. A completed model
        // call can leave its turn open while a tool is executing.
        let mut latest = HashMap::new();
        let cols = |name: &str| crate::db::has_column(db, "model_usage", name);
        let optional = |name: &str| {
            if cols(name) {
                name.to_owned()
            } else {
                "NULL".into()
            }
        };
        let query=format!("SELECT session_id,started_at,{},{},{},{},{} FROM model_usage ORDER BY rowid DESC LIMIT 500",
            optional("turn_id"),optional("status"),optional("completed_at"),optional("first_token_at"),optional("span_id"));
        if let Ok(mut stmt) = db.prepare(&query) {
            if let Ok(mut rows) = stmt.query([]) {
                let mut seen = HashSet::new();
                while let Ok(Some(r)) = rows.next() {
                    let (Ok(id), Ok(at)) = (r.get::<_, String>(0), r.get::<_, i64>(1)) else {
                        continue;
                    };
                    if id.is_empty() || !fresh(now, at, TASK_MS) {
                        continue;
                    }
                    latest
                        .entry(id.clone())
                        .and_modify(|t: &mut i64| *t = (*t).max(at))
                        .or_insert(at);
                    let key = format!("zcode:{id}");
                    let turn = r.get::<_, String>(2).unwrap_or_default();
                    let status = r.get::<_, String>(3).unwrap_or_default();
                    let done = r.get::<_, i64>(4).unwrap_or_default() > 0;
                    // A terminal turn supersedes an unfinished request left
                    // behind by cancellation or a process exit.
                    let newest = !turn.is_empty() && seen.insert(id.clone());
                    let state = if newest || (!done && !turn.is_empty()) {
                        db.query_row(
                            "SELECT status FROM turn_usage WHERE session_id=? AND turn_id=?",
                            [&id, &turn],
                            |r| r.get::<_, String>(0),
                        )
                    } else {
                        Err(rusqlite::Error::QueryReturnedNoRows)
                    };
                    if matches!(
                        state.as_deref(),
                        Ok("completed"
                            | "error"
                            | "failed"
                            | "aborted"
                            | "canceled"
                            | "cancelled"
                            | "interrupted")
                    ) {
                        continue;
                    }
                    let open = !done
                        && matches!(
                            status.as_str(),
                            "running" | "pending" | "streaming" | "generating" | "in_progress"
                        );
                    if open {
                        self.task(&key);
                        if status == "streaming" || r.get::<_, i64>(5).unwrap_or_default() > 0 {
                            self.output(
                                &key,
                                &format!("{at}:{}", r.get::<_, String>(6).unwrap_or_default()),
                                "",
                            );
                        }
                    }
                    if newest {
                        if matches!(state.as_deref(), Ok("running"))
                            || (matches!(state, Err(rusqlite::Error::QueryReturnedNoRows))
                                && !matches!(status.as_str(), "error" | "cancelled" | "failed"))
                        {
                            self.task(&key);
                        }
                    }
                }
            }
        }
        for (pending_message,sql) in [
            (false,"SELECT session_id,started_at FROM (SELECT session_id,started_at,status FROM tool_usage ORDER BY rowid DESC LIMIT 500) WHERE started_at>=?1 AND status='running'"),
            (false,"SELECT session_id,started_at FROM (SELECT session_id,started_at,status FROM turn_usage ORDER BY rowid DESC LIMIT 500) WHERE started_at>=?1 AND status='running'"),
            (true,"SELECT session_id,time_created FROM (SELECT session_id,time_created,data FROM message ORDER BY rowid DESC LIMIT 400) WHERE time_created>=?1 AND json_valid(data) AND json_extract(data,'$.role')='user'")
        ] {
            let Ok(mut stmt)=db.prepare(sql) else{continue};
            let Ok(rows)=stmt.query_map([now-TASK_MS],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))) else{continue};
            for (id,at) in rows.flatten(){
                if !id.is_empty() && fresh(now,at,TASK_MS) && (!pending_message || at>*latest.get(&id).unwrap_or(&0)){
                    self.task(&format!("zcode:{id}"));
                }
            }
        }
    }

    fn opencode(&mut self, db: &Connection, now: i64) {
        let (table, role) = match crate::opencode::detect_shape(db) {
            Some(crate::opencode::SourceShape::V2) => ("session_message", "type"),
            Some(crate::opencode::SourceShape::V1) => ("message", "json_extract(data,'$.role')"),
            None => return,
        };
        let sql=format!("SELECT session_id,id,time_created,{role},json_extract(data,'$.time.completed'),json_extract(data,'$.time.streamed'),json_extract(data,'$.finish'),json_type(data,'$.error') FROM (SELECT * FROM {table} ORDER BY rowid DESC LIMIT 256) WHERE time_created>=? AND json_valid(data) ORDER BY time_created DESC");
        let Ok(mut stmt) = db.prepare(&sql) else {
            return;
        };
        let Ok(mut rows) = stmt.query([now - TASK_MS]) else {
            return;
        };
        let mut seen = HashSet::new();
        let mut closed = HashSet::new();
        while let Ok(Some(r)) = rows.next() {
            let (Ok(id), Ok(req), Ok(at), Ok(role)) = (
                r.get::<_, String>(0),
                r.get::<_, String>(1),
                r.get::<_, i64>(2),
                r.get::<_, String>(3),
            ) else {
                continue;
            };
            if id.is_empty()
                || !fresh(now, at, TASK_MS)
                || !matches!(role.as_str(), "assistant" | "user")
            {
                continue;
            }
            let key = format!("opencode:{id}");
            if closed.contains(&key) {
                continue;
            }
            let latest = seen.insert(key.clone());
            if latest {
                self.tasks.remove(&key);
            }
            if r.get::<_, String>(7).is_ok_and(|v| v != "null") {
                if latest {
                    closed.insert(key);
                }
                continue;
            }
            let finish = r.get::<_, String>(6).unwrap_or_default();
            if role == "user" {
                if latest {
                    self.task(&key);
                }
                // Do not revive unfinished messages from a previous user turn.
                closed.insert(key);
            } else if r.get::<_, i64>(4).unwrap_or_default() == 0 && finish.is_empty() {
                self.task(&key);
                if r.get::<_, i64>(5).unwrap_or_default() > 0 {
                    self.output(&key, &req, "");
                }
            } else if latest {
                if matches!(finish.as_str(), "tool-calls" | "tool_use") {
                    self.task(&key);
                }
                closed.insert(key);
            }
        }
    }

    fn cursor(&mut self, db: &Connection, now: i64) {
        // Inspect only recent composer metadata. No auth entries or message
        // contents are selected. Unknown status values are not activity.
        let Ok(mut stmt)=db.prepare("SELECT json_extract(data,'$.composerId'),coalesce(json_extract(data,'$.lastUpdatedAt'),json_extract(data,'$.createdAt')),json_extract(data,'$.status'),json_array_length(data,'$.generatingBubbleIds'),json_extract(data,'$.isGenerating') FROM (SELECT cast(value AS TEXT) AS data FROM cursorDiskKV WHERE rowid IN (SELECT rowid FROM (SELECT rowid,key FROM cursorDiskKV ORDER BY rowid DESC LIMIT 128) WHERE key GLOB 'composerData:*')) WHERE json_valid(data)") else{return};
        let Ok(mut rows) = stmt.query([]) else { return };
        while let Ok(Some(r)) = rows.next() {
            let (Ok(id), Ok(at)) = (r.get::<_, String>(0), r.get::<_, i64>(1)) else {
                continue;
            };
            if id.is_empty() || !fresh(now, at, TASK_MS) {
                continue;
            }
            let status = r.get::<_, String>(2).unwrap_or_default();
            if matches!(
                status.as_str(),
                "completed" | "cancelled" | "aborted" | "error" | "failed"
            ) {
                continue;
            }
            let key = format!("cursor:{id}");
            if r.get::<_, i64>(3).unwrap_or_default() > 0
                || r.get::<_, bool>(4).unwrap_or(false)
                || matches!(
                    status.as_str(),
                    "running" | "generating" | "streaming" | "inProgress"
                )
            {
                self.task(&key);
                if status == "streaming" {
                    self.output(&key, "composer", "");
                }
            }
        }
    }

    pub(super) fn native(&mut self, now: i64) {
        let read = |path: &Path| -> Option<Connection> {
            // Idle desktop apps can have very large databases. Check both
            // files so uncheckpointed WAL writes are visible immediately.
            let mut wal = path.as_os_str().to_owned();
            wal.push("-wal");
            if ![path, Path::new(&wal)].iter().any(|p| {
                p.metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|v| v.duration_since(std::time::UNIX_EPOCH).ok())
                    .is_some_and(|v| v.as_millis() as i64 >= now - TASK_MS)
            }) {
                return None;
            }
            let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
            db.busy_timeout(Duration::from_millis(25)).ok()?;
            Some(db)
        };
        if let Some(db) = read(&crate::minimaxcode::source_db_path()) {
            if let Ok(mut stmt) = db.prepare(
                "SELECT session_id,ts FROM local_runtime_token_usage ORDER BY rowid DESC LIMIT 128",
            ) {
                if let Ok(rows) =
                    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                {
                    for (id, ts) in rows.flatten() {
                        if !id.is_empty() && fresh(now, ts, IN_FLIGHT_STALE_MS) {
                            self.task(&format!("minimaxcode:{id}"));
                        }
                    }
                }
            }
        }
        if let Some(db) = crate::db::db_path().ok().and_then(|p| read(&p)) {
            self.zcode(&db, now);
        }
        if let Some(db) = read(&crate::opencodego::db_path()) {
            self.opencode(&db, now);
        }
        if let Some(db) = crate::cursor::cursor_db_path().and_then(|p| read(&p)) {
            self.cursor(&db, now);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_session_two_streams_no_raw_keys() {
        let mut a = Activity::default();
        for req in ["a", "b", "a"] {
            let r = RawRow {
                session_id: "PRIVATE".into(),
                request_key: req.into(),
                started_at: 10000,
                status: Some("streaming".into()),
                ..Default::default()
            };
            a.row("claude", &r, 10500);
        }
        let keys = a.finish(&mut []);
        assert_eq!((keys.sessions.len(), keys.streams.len()), (1, 2));
        assert_eq!(keys.sessions[0].len(), 32);
        assert!(!keys.sessions[0].contains("PRIVATE"));
        assert_ne!(keys.sessions[0], digest("session", "codex:PRIVATE", ""));
    }

    #[test]
    fn no_duration_no_fake_stream_and_no_import_replay() {
        let mut a = Activity::default();
        for src in ["gemini", "copilot", "minimaxcode"] {
            let mut r = RawRow {
                session_id: "1".into(),
                started_at: 1000,
                updated_at: Some(20000),
                ..Default::default()
            };
            a.row(src, &r, 20000);
            assert!(!a.tasks.contains_key(&format!("{src}:1")));
            r.started_at = 19000;
            a.row(src, &r, 20000);
        }
        let keys = a.finish(&mut []);
        assert_eq!((keys.sessions.len(), keys.streams.len()), (3, 0));
    }

    #[test]
    fn native_activity_and_expiry() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(r#"
            CREATE TABLE tool_usage(session_id TEXT,started_at INTEGER,status TEXT);
            INSERT INTO tool_usage VALUES ('z',20000,'running'),('closed',20000,'completed');
            CREATE TABLE message(session_id TEXT,time_created INTEGER,data TEXT);
            INSERT INTO message VALUES ('waiting',21000,'{"role":"user"}');
            CREATE TABLE model_usage(session_id TEXT,started_at INTEGER,turn_id TEXT,status TEXT);
            INSERT INTO model_usage VALUES ('z',18000,'t','completed'),('done',20000,'x','completed');
            CREATE TABLE turn_usage(session_id TEXT,turn_id TEXT,status TEXT,started_at INTEGER);
            INSERT INTO turn_usage VALUES ('done','x','completed',17000),('cancel','n','cancelled',18000);
            INSERT INTO model_usage VALUES ('cancel',19000,'n','streaming');
            CREATE TABLE step_meta(session_id TEXT,state TEXT,started_at INTEGER,updated_at INTEGER,turn_id INTEGER,step_key TEXT,output_tokens INTEGER,file_path TEXT);
            INSERT INTO step_meta VALUES ('k','running',20000,21000,1,'s',0,'a'),
            ('abandoned','running',18000,18000,1,'s',1,'a'),('abandoned','completed',19000,19000,2,'s',1,'a');
            CREATE TABLE cursorDiskKV(key TEXT,value TEXT);
            INSERT INTO cursorDiskKV VALUES ('composerData:1','{"composerId":"c","createdAt":20000,"status":"none","generatingBubbleIds":["x"]}'),('composerData:2','{"composerId":"idle","createdAt":20000,"status":"none"}');
            CREATE TABLE session_message(session_id TEXT,id TEXT,type TEXT,time_created INTEGER,data TEXT);
            INSERT INTO session_message VALUES ('o','x','assistant',20000,'{"time":{"streamed":21000}}'),('o','y','assistant',20100,'{"time":{"streamed":21100}}');
        "#).unwrap();
        let read = |now| {
            let mut a = Activity::default();
            a.zcode(&db, now);
            a.kimi(&db, now);
            a.cursor(&db, now);
            a.opencode(&db, now);
            a
        };
        let a = read(22000);
        for key in [
            "zcode:z",
            "zcode:waiting",
            "kimi:k",
            "cursor:c",
            "opencode:o",
        ] {
            assert!(a.tasks.contains_key(key), "{key}");
        }
        let keys = a.finish(&mut []);
        assert_eq!((keys.sessions.len(), keys.streams.len()), (5, 2));
        db.execute_batch(r#"INSERT INTO session_message VALUES ('o','done','assistant',21500,'{"finish":"stop"}');
            INSERT INTO step_meta VALUES ('parallel','running',20500,21000,1,'s',1,'a'),('parallel','running',20500,21000,1,'s',1,'b');"#).unwrap();
        let next = read(22000);
        assert!(!next.tasks.contains_key("opencode:o"));
        assert_eq!(next.tasks["kimi:parallel"].len(), 2);
        assert!(read(400000).tasks.is_empty());
    }
}
