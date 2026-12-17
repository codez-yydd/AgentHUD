//! Shared synthetic fixture builder for CLI <-> desktop request_logs parity.
//! Kept dependency-free beyond rusqlite/serde_json so both test crates can use it.

use chrono::TimeZone;
use rusqlite::Connection;
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::Path;

pub const FIXTURE_JSON: &str = include_str!("../../fixtures/usage_reconciliation.json");
pub const SOURCES: [&str; 9] = [
    "zcode",
    "codex",
    "claude",
    "dsh",
    "opencode",
    "kimi",
    "minimaxcode",
    "copilot",
    "gemini",
];

pub fn fixture() -> Value {
    let fixture: Value =
        serde_json::from_str(FIXTURE_JSON).expect("parse shared usage reconciliation fixture");
    validate_fixture(&fixture);
    fixture
}

fn validate_fixture(fixture: &Value) {
    let groups = fixture["groups"].as_array().expect("fixture groups array");
    assert_eq!(
        groups.len(),
        5,
        "five distinct reconciliation expectation groups"
    );
    let mut seen = BTreeSet::new();
    for group in groups {
        assert!(group["name"].as_str().is_some(), "group name");
        let sources = group["sources"].as_array().expect("group sources");
        assert!(!sources.is_empty(), "group must list applicable sources");
        assert!(group["rows"].as_array().is_some(), "group rows");
        assert!(group["expected"].is_object(), "group explicit expected");
        for source in sources {
            let source = source.as_str().expect("source name");
            assert!(
                SOURCES.iter().any(|known| *known == source),
                "unknown fixture source {source}"
            );
            assert!(
                seen.insert(source),
                "source {source} appears in more than one fixture group"
            );
        }
    }
    for source in SOURCES {
        assert!(seen.contains(source), "fixture missing source {source}");
    }
    assert_eq!(seen.len(), SOURCES.len());
}

pub fn group_for_source<'a>(fixture: &'a Value, source: &str) -> &'a Value {
    fixture["groups"]
        .as_array()
        .expect("fixture groups array")
        .iter()
        .find(|group| {
            group["sources"]
                .as_array()
                .expect("group sources")
                .iter()
                .any(|candidate| candidate.as_str() == Some(source))
        })
        .unwrap_or_else(|| panic!("missing reconciliation fixture group for source {source}"))
}

pub fn group_rows<'a>(group: &'a Value) -> &'a [Value] {
    group["rows"].as_array().expect("group rows array")
}

pub fn local_day_key(timestamp_ms: i64) -> String {
    let local = chrono::Local
        .timestamp_millis_opt(timestamp_ms)
        .single()
        .expect("fixture timestamp must resolve in the current system timezone");
    local.format("%Y-%m-%d").to_string()
}

pub fn create_source_db(conn: &Connection, fixture: &Value, source: &str) {
    let group = group_for_source(fixture, source);
    match source {
        "zcode" => create_zcode_schema(conn),
        "copilot" | "gemini" => create_events_schema(conn, source),
        _ => create_imported_schema(conn, source),
    }
    for (index, row) in group_rows(group).iter().enumerate() {
        match source {
            "zcode" => insert_zcode_row(conn, fixture, index, row),
            "copilot" => insert_copilot_row(conn, fixture, index, row),
            "gemini" => insert_gemini_row(conn, fixture, index, row),
            _ => insert_imported_row(conn, source, fixture, index, row),
        }
    }
}

pub fn create_source_file(path: &Path, fixture: &Value, source: &str) {
    let conn = Connection::open(path).expect("create reconciliation SQLite file");
    create_source_db(&conn, fixture, source);
}

fn row_i64(row: &Value, key: &str) -> i64 {
    row.get(key).and_then(Value::as_i64).unwrap_or(0)
}

fn row_str<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

fn started_at(fixture: &Value, row: &Value) -> i64 {
    match row_i64(row, "lane") {
        0 => fixture["day1_ms"].as_i64().expect("day1_ms"),
        1 => fixture["day2_ms"].as_i64().expect("day2_ms"),
        lane => panic!("unknown fixture lane {lane}"),
    }
}

pub fn create_imported_schema(conn: &Connection, source: &str) {
    let (identity, extra, unique, indexes) = match source {
        "codex" => (
            "event_seq INTEGER NOT NULL",
            "status TEXT, retry_count INTEGER NOT NULL DEFAULT 0",
            "UNIQUE(session_id,event_seq)",
            vec!["idx_codex_model_usage_started", "idx_codex_mu_session"],
        ),
        "claude" => (
            "dedupe_key TEXT NOT NULL",
            "updated_at INTEGER NOT NULL DEFAULT 0, project_key TEXT, status TEXT, retry_count INTEGER NOT NULL DEFAULT 0",
            "UNIQUE(dedupe_key)",
            vec![
                "idx_claude_model_usage_started",
                "idx_claude_model_usage_updated",
                "idx_claude_mu_session",
            ],
        ),
        "dsh" => (
            "dedupe_key TEXT NOT NULL",
            "updated_at INTEGER NOT NULL DEFAULT 0, project_key TEXT, delegation_depth INTEGER NOT NULL DEFAULT 0",
            "UNIQUE(dedupe_key)",
            vec!["idx_dsh_mu_started", "idx_dsh_mu_updated", "idx_dsh_mu_session"],
        ),
        "opencode" => (
            "dedupe_key TEXT NOT NULL",
            "updated_at INTEGER NOT NULL DEFAULT 0, project_key TEXT, delegation_depth INTEGER NOT NULL DEFAULT 0, reported_cost_usd REAL",
            "UNIQUE(dedupe_key)",
            vec![
                "idx_opencode_mu_started",
                "idx_opencode_mu_updated",
                "idx_opencode_mu_session",
            ],
        ),
        "kimi" => (
            "dedupe_key TEXT NOT NULL",
            "updated_at INTEGER NOT NULL DEFAULT 0",
            "UNIQUE(dedupe_key)",
            vec![
                "idx_kimi_model_usage_started",
                "idx_kimi_model_usage_updated",
                "idx_kimi_mu_session",
            ],
        ),
        "minimaxcode" => (
            "dedupe_key TEXT NOT NULL",
            "updated_at INTEGER NOT NULL DEFAULT 0, project_key TEXT, delegation_depth INTEGER NOT NULL DEFAULT 0, reported_cost_usd REAL",
            "UNIQUE(dedupe_key)",
            vec![
                "idx_minimaxcode_mu_started",
                "idx_minimaxcode_mu_updated",
                "idx_minimaxcode_mu_session",
            ],
        ),
        other => panic!("unknown imported reconciliation source {other}"),
    };
    let mut ddl = format!(
        "CREATE TABLE model_usage (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            {identity},
            started_at INTEGER NOT NULL,
            model_id TEXT NOT NULL DEFAULT '',
            provider_id TEXT NOT NULL DEFAULT '{source}',
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
            cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
            reasoning_tokens INTEGER NOT NULL DEFAULT 0,
            computed_total_tokens INTEGER NOT NULL DEFAULT 0,
            duration_ms REAL,
            {extra},
            {unique}
        );"
    );
    for index in indexes {
        let column = if index.ends_with("_updated") {
            "updated_at"
        } else if index.ends_with("_session") {
            "session_id"
        } else {
            "started_at"
        };
        ddl.push_str(&format!("CREATE INDEX {index} ON model_usage({column});"));
    }
    conn.execute_batch(&ddl)
        .unwrap_or_else(|err| panic!("create {source} reconciliation schema: {err}"));
}

fn insert_imported_row(
    conn: &Connection,
    source: &str,
    fixture: &Value,
    index: usize,
    row: &Value,
) {
    let ordinal = (index + 1) as i64;
    let at = started_at(fixture, row);
    let model = row_str(row, "model_id");
    let input = row_i64(row, "input_tokens");
    let output = row_i64(row, "output_tokens");
    let read = row_i64(row, "cache_read_tokens");
    let write = row_i64(row, "cache_write_tokens");
    let reasoning = row_i64(row, "reasoning_tokens");
    let total = row_i64(row, "total_tokens");
    match source {
        "codex" => {
            conn.execute(
                "INSERT INTO model_usage (
                    session_id, event_seq, started_at, model_id, provider_id, input_tokens,
                    output_tokens, cache_read_input_tokens, cache_creation_input_tokens,
                    reasoning_tokens, computed_total_tokens
                 ) VALUES ('session-parity', ?1, ?2, ?3, 'fixture-provider', ?4, ?5, ?6, ?7, ?8, ?9)",
                rusqlite::params![ordinal, at, model, input, output, read, write, reasoning, total],
            )
            .expect("insert codex reconciliation row");
        }
        "claude" | "dsh" | "kimi" => {
            conn.execute(
                "INSERT INTO model_usage (
                    session_id, dedupe_key, started_at, model_id, provider_id, input_tokens,
                    output_tokens, cache_read_input_tokens, cache_creation_input_tokens,
                    reasoning_tokens, computed_total_tokens
                 ) VALUES ('session-parity', ?1, ?2, ?3, 'fixture-provider', ?4, ?5, ?6, ?7, ?8, ?9)",
                rusqlite::params![
                    format!("parity|{source}|{ordinal}"),
                    at,
                    model,
                    input,
                    output,
                    read,
                    write,
                    reasoning,
                    total
                ],
            )
            .expect("insert dedupe-key reconciliation row");
        }
        "opencode" | "minimaxcode" => {
            conn.execute(
                "INSERT INTO model_usage (
                    session_id, dedupe_key, started_at, model_id, provider_id, input_tokens,
                    output_tokens, cache_read_input_tokens, cache_creation_input_tokens,
                    reasoning_tokens, computed_total_tokens, reported_cost_usd
                 ) VALUES ('session-parity', ?1, ?2, ?3, 'fixture-provider', ?4, ?5, ?6, ?7, ?8, ?9, 999.99)",
                rusqlite::params![
                    format!("parity|{source}|{ordinal}"),
                    at,
                    model,
                    input,
                    output,
                    read,
                    write,
                    reasoning,
                    total
                ],
            )
            .expect("insert reported-cost reconciliation row");
        }
        other => panic!("unknown imported reconciliation source {other}"),
    }
}

pub fn create_zcode_schema(conn: &Connection) {
    conn.execute_batch(
        "CREATE TABLE model_usage (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            turn_id TEXT,
            started_at INTEGER NOT NULL,
            model_id TEXT,
            provider_id TEXT,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
            cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
            reasoning_tokens INTEGER NOT NULL DEFAULT 0,
            computed_total_tokens INTEGER NOT NULL DEFAULT 0,
            status TEXT,
            error_code TEXT,
            retry_count INTEGER NOT NULL DEFAULT 0,
            duration_ms REAL,
            time_to_first_token_ms INTEGER,
            first_token_at INTEGER,
            completed_at INTEGER,
            timing_estimated INTEGER
        );
        CREATE INDEX model_usage_session_turn_idx ON model_usage(session_id, turn_id);
        CREATE INDEX model_usage_started_model_idx ON model_usage(started_at, model_id);",
    )
    .expect("create zcode reconciliation schema");
}

fn insert_zcode_row(conn: &Connection, fixture: &Value, index: usize, row: &Value) {
    let at = started_at(fixture, row);
    conn.execute(
        "INSERT INTO model_usage (
            id, session_id, turn_id, started_at, model_id, provider_id, input_tokens,
            output_tokens, cache_read_input_tokens, cache_creation_input_tokens,
            reasoning_tokens, computed_total_tokens, status, retry_count
         ) VALUES (?1, 'session-parity', ?2, ?3, ?4, 'fixture-provider', ?5, ?6, ?7, ?8, ?9, ?10, 'completed', ?11)",
        rusqlite::params![
            format!("z-{index}"),
            format!("turn-{index}"),
            at,
            row_str(row, "model_id"),
            row_i64(row, "input_tokens"),
            row_i64(row, "output_tokens"),
            row_i64(row, "cache_read_tokens"),
            row_i64(row, "cache_write_tokens"),
            row_i64(row, "reasoning_tokens"),
            row_i64(row, "total_tokens"),
            row_i64(row, "retry_count"),
        ],
    )
    .expect("insert zcode reconciliation row");
}

pub fn create_events_schema(conn: &Connection, source: &str) {
    match source {
        "copilot" => conn
            .execute_batch(
                "CREATE TABLE files (file TEXT PRIMARY KEY, size INTEGER NOT NULL, modified INTEGER NOT NULL);
                 CREATE TABLE events (
                    id INTEGER PRIMARY KEY, file TEXT NOT NULL, event_key TEXT NOT NULL,
                    session_id TEXT NOT NULL, started_at INTEGER NOT NULL, model_id TEXT NOT NULL,
                    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
                    cache_read_input_tokens INTEGER NOT NULL, cache_creation_input_tokens INTEGER NOT NULL,
                    reasoning_tokens INTEGER NOT NULL, computed_total_tokens INTEGER NOT NULL,
                    requests INTEGER NOT NULL, legacy INTEGER NOT NULL, cwd TEXT, project_key TEXT,
                    UNIQUE(file,event_key)
                 );
                 CREATE INDEX cp_time ON events(started_at);
                 CREATE INDEX cp_session ON events(session_id);
                 CREATE INDEX cp_identity ON events(event_key, file);
                 CREATE VIEW usage_total AS
                  SELECT e.*, 'github-copilot' AS provider_id, NULL AS duration_ms
                  FROM events e WHERE e.id = (
                     SELECT c.id FROM events c WHERE c.event_key=e.event_key
                     ORDER BY (c.file=c.session_id) DESC, c.file LIMIT 1
                  );
                 CREATE VIEW model_usage AS
                  SELECT *,id AS rowid FROM usage_total WHERE legacy=0;",
            )
            .expect("create copilot reconciliation schema"),
        "gemini" => conn
            .execute_batch(
                "CREATE TABLE files (file TEXT PRIMARY KEY, size INTEGER NOT NULL, modified INTEGER NOT NULL, cwd TEXT);
                 CREATE TABLE events (
                    id INTEGER PRIMARY KEY, file TEXT NOT NULL, event_key TEXT NOT NULL,
                    session_id TEXT NOT NULL, started_at INTEGER NOT NULL, model_id TEXT NOT NULL,
                    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
                    cache_read_input_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL,
                    computed_total_tokens INTEGER NOT NULL, cwd TEXT, project_key TEXT,
                    UNIQUE(file,event_key)
                 );
                 CREATE INDEX gem_time ON events(started_at);
                 CREATE INDEX gem_session ON events(session_id);
                 CREATE INDEX gem_identity ON events(event_key, file);
                 CREATE VIEW usage_total AS
                  SELECT e.*, 'google' AS provider_id, 1 AS requests,
                     0 AS cache_creation_input_tokens, NULL AS duration_ms
                  FROM events e WHERE e.id = (
                     SELECT c.id FROM events c WHERE c.event_key=e.event_key
                     ORDER BY (c.file LIKE '%.jsonl') DESC, c.file LIMIT 1
                  );
                 CREATE VIEW model_usage AS
                  SELECT *,id AS rowid FROM usage_total;",
            )
            .expect("create gemini reconciliation schema"),
        other => panic!("unknown events reconciliation source {other}"),
    }
}

fn insert_copilot_row(conn: &Connection, fixture: &Value, index: usize, row: &Value) {
    let default_file = format!("row-{index}.jsonl");
    let default_key = format!("key-{index}");
    let file = row
        .get("file")
        .and_then(Value::as_str)
        .unwrap_or(default_file.as_str());
    let event_key = row
        .get("event_key")
        .and_then(Value::as_str)
        .unwrap_or(default_key.as_str());
    conn.execute(
        "INSERT INTO events (
            file, event_key, session_id, started_at, model_id, input_tokens, output_tokens,
            cache_read_input_tokens, cache_creation_input_tokens, reasoning_tokens,
            computed_total_tokens, requests, legacy, cwd, project_key
         ) VALUES (?1, ?2, 'session-parity', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, NULL)",
        rusqlite::params![
            file,
            event_key,
            started_at(fixture, row),
            row_str(row, "model_id"),
            row_i64(row, "input_tokens"),
            row_i64(row, "output_tokens"),
            row_i64(row, "cache_read_tokens"),
            row_i64(row, "cache_write_tokens"),
            row_i64(row, "reasoning_tokens"),
            row_i64(row, "total_tokens"),
            row.get("requests").and_then(Value::as_i64).unwrap_or(1),
            row_i64(row, "legacy"),
        ],
    )
    .expect("insert copilot reconciliation row");
}

fn insert_gemini_row(conn: &Connection, fixture: &Value, index: usize, row: &Value) {
    let default_file = format!("row-{index}.jsonl");
    let default_key = format!("key-{index}");
    let file = row
        .get("file")
        .and_then(Value::as_str)
        .unwrap_or(default_file.as_str());
    let event_key = row
        .get("event_key")
        .and_then(Value::as_str)
        .unwrap_or(default_key.as_str());
    conn.execute(
        "INSERT INTO events (
            file, event_key, session_id, started_at, model_id, input_tokens, output_tokens,
            cache_read_input_tokens, reasoning_tokens, computed_total_tokens, cwd, project_key
         ) VALUES (?1, ?2, 'session-parity', ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, NULL)",
        rusqlite::params![
            file,
            event_key,
            started_at(fixture, row),
            row_str(row, "model_id"),
            row_i64(row, "input_tokens"),
            row_i64(row, "output_tokens"),
            row_i64(row, "cache_read_tokens"),
            row_i64(row, "reasoning_tokens"),
            row_i64(row, "total_tokens"),
        ],
    )
    .expect("insert gemini reconciliation row");
}
