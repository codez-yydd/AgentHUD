use rusqlite::Connection;
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

#[allow(dead_code)]
#[path = "support/usage_reconciliation.rs"]
mod usage_reconciliation;

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_agenthud-cli")
}

fn fixture(name: &str) -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures")
        .join(name)
        .to_string_lossy()
        .into_owned()
}

fn run(args: &[&str], stdin: Option<&str>) -> Output {
    run_in(None, args, stdin)
}

fn run_in(dir: Option<&Path>, args: &[&str], stdin: Option<&str>) -> Output {
    run_command(dir, args, stdin, &[])
}

fn run_with_env(args: &[&str], envs: &[(&str, &str)]) -> Output {
    run_command(None, args, None, envs)
}

fn run_command(
    dir: Option<&Path>,
    args: &[&str],
    stdin: Option<&str>,
    envs: &[(&str, &str)],
) -> Output {
    let mut command = Command::new(bin());
    command
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    if let Some(dir) = dir {
        command.current_dir(dir);
    }
    for (key, value) in envs {
        command.env(key, value);
    }
    let mut child = command.spawn().expect("spawn agenthud-cli");
    if let Some(text) = stdin {
        child
            .stdin
            .take()
            .expect("piped stdin")
            .write_all(text.as_bytes())
            .expect("write stdin");
    }
    child.wait_with_output().expect("wait agenthud-cli")
}

fn stdout_json(output: &Output) -> Value {
    assert!(
        output.status.success(),
        "command failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty(), "unexpected stderr");
    serde_json::from_slice(&output.stdout).expect("stdout is JSON")
}

fn assert_close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() <= 1e-12 * expected.abs().max(1.0),
        "{actual} != {expected}"
    );
}

fn bad(args: &[&str], input: &str, forbidden: &[&str]) {
    let output = run(args, Some(input));
    assert!(!output.status.success(), "bad input must fail: {input}");
    assert!(output.stdout.is_empty(), "bad input must not write stdout");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!stderr.trim().is_empty(), "bad input needs a message");
    assert!(!stderr.contains("panicked"), "bad input must not panic");
    for marker in forbidden {
        assert!(
            !stderr.contains(marker) && !String::from_utf8_lossy(&output.stdout).contains(marker),
            "error must not echo {marker:?}: {stderr}"
        );
    }
}

#[derive(serde::Deserialize)]
struct UsageFixture {
    fx_rate: f64,
    cases: Vec<UsageFixtureCase>,
}

#[derive(serde::Deserialize)]
struct UsageFixtureCase {
    #[serde(default)]
    name: String,
    source: String,
    rows: Vec<UsageFixtureRow>,
    expected: Value,
    expected_models: Vec<Value>,
    #[serde(default)]
    expected_days: Vec<Value>,
}

#[derive(Clone, serde::Deserialize)]
struct UsageFixtureRow {
    started_at: i64,
    model_id: String,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
    retry_count: i64,
}

fn load_usage_fixture() -> UsageFixture {
    serde_json::from_str(
        &std::fs::read_to_string(fixture("usage.json")).expect("usage fixture input"),
    )
    .expect("usage fixture JSON")
}

fn temp_test_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("agenthud-cli-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}

fn assert_value_close(actual: &Value, expected: &Value) {
    match expected {
        Value::Number(number) => {
            let actual_number = actual.as_f64().expect("expected numeric value");
            let expected_number = number.as_f64().expect("expected number");
            assert!(
                (actual_number - expected_number).abs() <= 1e-12 * expected_number.abs().max(1.0),
                "{actual_number} != {expected_number}"
            );
        }
        Value::Object(expected_map) => {
            let actual_map = actual.as_object().expect("expected object");
            for (key, expected_value) in expected_map {
                assert_value_close(
                    actual_map.get(key).expect("missing expected output field"),
                    expected_value,
                );
            }
        }
        Value::Array(expected_array) => {
            let actual_array = actual.as_array().expect("expected array");
            assert_eq!(actual_array.len(), expected_array.len());
            for (actual_item, expected_item) in actual_array.iter().zip(expected_array) {
                assert_value_close(actual_item, expected_item);
            }
        }
        _ => assert_eq!(actual, expected),
    }
}

fn expected_day_group(expected_models: &[Value], model_id: &str, date: &str) -> Value {
    let mut group = expected_models
        .iter()
        .find(|group| group["model_id"] == model_id)
        .expect("fixture model group")
        .clone();
    let map = group.as_object_mut().expect("model group object");
    map.remove("model_id");
    map.remove("cost_share");
    map.insert("date".to_string(), Value::String(date.to_string()));
    group
}

fn create_usage_table(conn: &Connection, source: &str) {
    let marker = if source == "codex" {
        "event_seq INTEGER NOT NULL DEFAULT 0"
    } else {
        "dedupe_key TEXT NOT NULL DEFAULT ''"
    };
    conn.execute_batch(&format!(
        "CREATE TABLE model_usage (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT,
            {marker},
            started_at INTEGER NOT NULL,
            model_id TEXT NOT NULL DEFAULT '',
            provider_id TEXT NOT NULL DEFAULT '{source}',
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
            cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
            reasoning_tokens INTEGER NOT NULL DEFAULT 0,
            computed_total_tokens INTEGER NOT NULL DEFAULT 0,
            retry_count INTEGER NOT NULL DEFAULT 0,
            duration_ms REAL,
            status TEXT,
            error_code TEXT,
            timing_estimated INTEGER,
            service_tier TEXT
        )"
    ))
    .expect("create canonical model_usage table");
}

fn insert_usage_rows(conn: &Connection, rows: &[UsageFixtureRow]) {
    for row in rows {
        conn.execute(
            "INSERT INTO model_usage (started_at, model_id, input_tokens, output_tokens,
                cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens,
                retry_count, session_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'fixture-session')",
            rusqlite::params![
                row.started_at,
                row.model_id,
                row.input_tokens,
                row.output_tokens,
                row.cache_read_tokens,
                row.cache_write_tokens,
                row.total_tokens,
                row.retry_count
            ],
        )
        .expect("insert usage fixture row");
    }
}

const REAL_USAGE_SOURCES: [&str; 6] = ["codex", "claude", "dsh", "opencode", "kimi", "minimaxcode"];
const ALL_USAGE_SOURCES: [&str; 9] = [
    "codex",
    "claude",
    "dsh",
    "opencode",
    "kimi",
    "minimaxcode",
    "copilot",
    "gemini",
    "zcode",
];
/// Compact mirror of the production DDL: shared token columns plus each
/// source's identifying columns and fixed source index names.
fn create_real_usage_table(conn: &Connection, source: &str) {
    // The shared reconciliation helper owns the standard source DDL so this
    // older suite and the desktop parity test cannot drift apart.
    usage_reconciliation::create_imported_schema(conn, source);
}

/// The real events-based schema shapes: a real events table, owned gem_* or
/// cp_* indexes, and the two canonical views. Rows are queried from events,
/// never through these views.
fn create_real_copilot_usage_table(conn: &Connection) {
    create_real_events_usage_table(conn, "copilot");
}

fn events_schema_sql(source: &str) -> &'static str {
    match source {
        "copilot" => {
            "CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY, file TEXT NOT NULL, event_key TEXT NOT NULL,
            session_id TEXT NOT NULL, started_at INTEGER NOT NULL, model_id TEXT NOT NULL,
            input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
            cache_read_input_tokens INTEGER NOT NULL, cache_creation_input_tokens INTEGER NOT NULL,
            reasoning_tokens INTEGER NOT NULL, computed_total_tokens INTEGER NOT NULL,
            requests INTEGER NOT NULL, legacy INTEGER NOT NULL, cwd TEXT, project_key TEXT,
            UNIQUE(file,event_key)
        )"
        }
        "gemini" => {
            "CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY, file TEXT NOT NULL, event_key TEXT NOT NULL,
            session_id TEXT NOT NULL, started_at INTEGER NOT NULL, model_id TEXT NOT NULL,
            input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
            cache_read_input_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL,
            computed_total_tokens INTEGER NOT NULL, cwd TEXT, project_key TEXT,
            UNIQUE(file,event_key)
        )"
        }
        other => panic!("unknown events schema fixture source {other}"),
    }
}

fn create_real_events_usage_table(conn: &Connection, source: &str) {
    usage_reconciliation::create_events_schema(conn, source);
}

fn create_events_usage_table_with_events_sql(conn: &Connection, source: &str, events_sql: &str) {
    let (files_sql, indexes_sql, views_sql) = match source {
        "copilot" => (
            "CREATE TABLE IF NOT EXISTS files (
                file TEXT PRIMARY KEY, size INTEGER NOT NULL, modified INTEGER NOT NULL
            );",
            "CREATE INDEX IF NOT EXISTS cp_time ON events(started_at);
             CREATE INDEX IF NOT EXISTS cp_session ON events(session_id);
             CREATE INDEX IF NOT EXISTS cp_identity ON events(event_key, file);",
            "CREATE VIEW IF NOT EXISTS usage_total AS
                 SELECT e.*, 'github-copilot' AS provider_id, NULL AS duration_ms
                 FROM events e WHERE e.id = (
                    SELECT c.id FROM events c WHERE c.event_key=e.event_key
                    ORDER BY (c.file=c.session_id) DESC, c.file LIMIT 1
                 );
             CREATE VIEW IF NOT EXISTS model_usage AS
                 SELECT *,id AS rowid FROM usage_total WHERE legacy=0;",
        ),
        "gemini" => (
            "CREATE TABLE IF NOT EXISTS files (
                file TEXT PRIMARY KEY, size INTEGER NOT NULL, modified INTEGER NOT NULL, cwd TEXT
            );",
            "CREATE INDEX IF NOT EXISTS gem_time ON events(started_at);
             CREATE INDEX IF NOT EXISTS gem_session ON events(session_id);
             CREATE INDEX IF NOT EXISTS gem_identity ON events(event_key, file);",
            "CREATE VIEW IF NOT EXISTS usage_total AS
                 SELECT e.*, 'google' AS provider_id, 1 AS requests,
                    0 AS cache_creation_input_tokens, NULL AS duration_ms
                 FROM events e WHERE e.id = (
                    SELECT c.id FROM events c WHERE c.event_key=e.event_key
                    ORDER BY (c.file LIKE '%.jsonl') DESC, c.file LIMIT 1
                 );
             CREATE VIEW IF NOT EXISTS model_usage AS
                 SELECT *,id AS rowid FROM usage_total;",
        ),
        other => panic!("unknown events schema fixture source {other}"),
    };
    conn.execute_batch(&format!(
        "{files_sql}\n{events_sql};\n{indexes_sql}\n{views_sql}"
    ))
    .unwrap_or_else(|err| panic!("create real {source} schema: {err}"));
}

fn create_real_zcode_usage_table(conn: &Connection) {
    usage_reconciliation::create_zcode_schema(conn);
}

fn create_zcode_usage_table_with_columns(conn: &Connection, columns: &str) {
    conn.execute_batch(&format!(
        "CREATE TABLE model_usage ({columns});
         CREATE INDEX model_usage_session_turn_idx ON model_usage(session_id, turn_id);
         CREATE INDEX model_usage_started_model_idx ON model_usage(started_at, model_id);"
    ))
    .expect("create ZCode main-like schema");
}

struct ZcodeRow<'a> {
    id: &'a str,
    session_id: &'a str,
    turn_id: &'a str,
    started_at: i64,
    model_id: &'a str,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    reasoning_tokens: i64,
    computed_total_tokens: i64,
    retry_count: i64,
}

fn insert_zcode_row(conn: &Connection, row: &ZcodeRow<'_>) {
    conn.execute(
        "INSERT INTO model_usage (
            id, session_id, turn_id, started_at, model_id, input_tokens, output_tokens,
            cache_read_input_tokens, cache_creation_input_tokens, reasoning_tokens,
            computed_total_tokens, status, retry_count
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'completed', ?12)",
        rusqlite::params![
            row.id,
            row.session_id,
            row.turn_id,
            row.started_at,
            row.model_id,
            row.input_tokens,
            row.output_tokens,
            row.cache_read_tokens,
            row.cache_write_tokens,
            row.reasoning_tokens,
            row.computed_total_tokens,
            row.retry_count,
        ],
    )
    .expect("insert synthetic ZCode main row");
}

#[derive(Clone, Copy)]
struct EventsRow<'a> {
    file: &'a str,
    event_key: &'a str,
    session_id: &'a str,
    started_at: i64,
    model_id: &'a str,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    reasoning_tokens: i64,
    computed_total_tokens: i64,
    requests: i64,
    legacy: i64,
}

fn insert_copilot_row(conn: &Connection, row: &EventsRow<'_>) {
    insert_events_row(conn, "copilot", row);
}

fn insert_events_row(conn: &Connection, source: &str, row: &EventsRow<'_>) {
    match source {
        "copilot" => {
            conn.execute(
                "INSERT INTO events (
                    file, event_key, session_id, started_at, model_id, input_tokens, output_tokens,
                    cache_read_input_tokens, cache_creation_input_tokens, reasoning_tokens,
                    computed_total_tokens, requests, legacy, cwd, project_key
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, NULL, NULL)",
                rusqlite::params![
                    row.file,
                    row.event_key,
                    row.session_id,
                    row.started_at,
                    row.model_id,
                    row.input_tokens,
                    row.output_tokens,
                    row.cache_read_tokens,
                    row.cache_write_tokens,
                    row.reasoning_tokens,
                    row.computed_total_tokens,
                    row.requests,
                    row.legacy,
                ],
            )
            .expect("insert synthetic Copilot event");
        }
        "gemini" => {
            conn.execute(
                "INSERT INTO events (
                    file, event_key, session_id, started_at, model_id, input_tokens, output_tokens,
                    cache_read_input_tokens, reasoning_tokens, computed_total_tokens,
                    cwd, project_key
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, NULL)",
                rusqlite::params![
                    row.file,
                    row.event_key,
                    row.session_id,
                    row.started_at,
                    row.model_id,
                    row.input_tokens,
                    row.output_tokens,
                    row.cache_read_tokens,
                    row.reasoning_tokens,
                    row.computed_total_tokens,
                ],
            )
            .expect("insert synthetic Gemini event");
        }
        other => panic!("unknown events row fixture source {other}"),
    }
}

fn insert_real_usage_row(
    conn: &Connection,
    source: &str,
    ordinal: i64,
    row: &UsageFixtureRow,
    reported_cost_usd: Option<f64>,
) {
    match source {
        "codex" => {
            conn.execute(
                "INSERT INTO model_usage (
                    session_id, event_seq, started_at, model_id, input_tokens, output_tokens,
                    cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens
                 ) VALUES ('fixture-session', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                rusqlite::params![
                    ordinal,
                    row.started_at,
                    row.model_id,
                    row.input_tokens,
                    row.output_tokens,
                    row.cache_read_tokens,
                    row.cache_write_tokens,
                    row.total_tokens,
                ],
            )
            .expect("insert real codex row");
        }
        "claude" | "dsh" | "kimi" => {
            conn.execute(
                "INSERT INTO model_usage (
                    session_id, dedupe_key, started_at, model_id, input_tokens, output_tokens,
                    cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens
                 ) VALUES ('fixture-session', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                rusqlite::params![
                    format!("fixture|{ordinal}"),
                    row.started_at,
                    row.model_id,
                    row.input_tokens,
                    row.output_tokens,
                    row.cache_read_tokens,
                    row.cache_write_tokens,
                    row.total_tokens,
                ],
            )
            .expect("insert real dedupe-key row");
        }
        "opencode" | "minimaxcode" => {
            conn.execute(
                "INSERT INTO model_usage (
                    session_id, dedupe_key, started_at, model_id, input_tokens, output_tokens,
                    cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens,
                    reported_cost_usd
                 ) VALUES ('fixture-session', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                rusqlite::params![
                    format!("fixture|{ordinal}"),
                    row.started_at,
                    row.model_id,
                    row.input_tokens,
                    row.output_tokens,
                    row.cache_read_tokens,
                    row.cache_write_tokens,
                    row.total_tokens,
                    reported_cost_usd,
                ],
            )
            .expect("insert real reported-cost row");
        }
        other => panic!("unknown real schema fixture source {other}"),
    }
}

fn assert_failed_clean(output: &Output, needles: &[&str]) {
    assert!(!output.status.success(), "command must fail");
    assert!(
        output.stdout.is_empty(),
        "failed command must not emit partial JSON"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        !stderr.contains("panicked"),
        "failure must not panic: {stderr}"
    );
    for needle in needles {
        assert!(
            stderr.contains(needle),
            "stderr missing {needle:?}: {stderr}"
        );
    }
}

#[derive(Clone, Copy)]
struct ScopeExpect {
    records: u64,
    priced: u64,
    unpriced: u64,
    total_tokens: i64,
    input: i64,
    output: i64,
    read: i64,
    write: i64,
    total: Option<f64>,
    parts: [f64; 4],
    cny_total: Option<f64>,
    cny_parts: [f64; 4],
}

fn assert_scope(actual: &Value, expected: ScopeExpect) {
    assert_eq!(actual["records"], expected.records);
    assert_eq!(actual["priced_records"], expected.priced);
    assert_eq!(actual["unpriced_records"], expected.unpriced);
    assert_eq!(actual["total_tokens"], expected.total_tokens);
    assert_eq!(actual["input_tokens"], expected.input);
    assert_eq!(actual["output_tokens"], expected.output);
    assert_eq!(actual["cache_read_tokens"], expected.read);
    assert_eq!(actual["cache_write_tokens"], expected.write);
    let part_keys = ["non_cache_input", "cache_read", "cache_write", "output"];
    match expected.total {
        Some(total) => {
            assert_close(actual["total"].as_f64().unwrap(), total);
            for (key, value) in part_keys.iter().zip(expected.parts) {
                assert_close(actual["parts"][*key].as_f64().unwrap(), value);
            }
            assert_eq!(actual["cny"]["currency"], "CNY");
            assert_close(
                actual["cny"]["total"].as_f64().unwrap(),
                expected.cny_total.unwrap(),
            );
            for (key, value) in part_keys.iter().zip(expected.cny_parts) {
                assert_close(actual["cny"]["parts"][*key].as_f64().unwrap(), value);
            }
        }
        None => {
            assert_eq!(actual["total"], Value::Null);
            assert_eq!(actual["parts"], Value::Null);
            assert_eq!(actual["cny"]["currency"], "CNY");
            assert_eq!(actual["cny"]["total"], Value::Null);
            assert_eq!(actual["cny"]["parts"], Value::Null);
        }
    }
}

fn assert_grouped_case(
    source: &str,
    db_arg: &str,
    pricing: &str,
    top: ScopeExpect,
    models: &[(&str, ScopeExpect, Option<f64>)],
    days: &[(&str, ScopeExpect)],
) {
    let full = stdout_json(&run_with_env(
        &[
            "usage",
            "--source",
            source,
            "--db",
            db_arg,
            "--pricing",
            pricing,
            "--fx",
            "7.2",
            "--by-model",
            "--by-day",
        ],
        &[("TZ", "UTC")],
    ));
    assert_eq!(full["source"], source);
    assert_eq!(full["currency"], "USD");
    assert_close(full["fx_rate"].as_f64().unwrap(), 7.2);
    assert_scope(&full, top);
    let actual_models = full["models"].as_array().unwrap();
    assert_eq!(actual_models.len(), models.len());
    for (actual, (model_id, scope, share)) in actual_models.iter().zip(models) {
        assert_eq!(actual["model_id"], *model_id);
        assert_scope(actual, *scope);
        match share {
            Some(share) => assert_close(actual["cost_share"].as_f64().unwrap(), *share),
            None => assert_eq!(actual["cost_share"], Value::Null),
        }
    }
    let actual_days = full["days"].as_array().unwrap();
    assert_eq!(actual_days.len(), days.len());
    for (actual, (date, scope)) in actual_days.iter().zip(days) {
        assert_eq!(actual["date"], *date);
        assert_scope(actual, *scope);
    }
    for groups in [actual_models, actual_days] {
        for field in [
            "records",
            "priced_records",
            "unpriced_records",
            "total_tokens",
            "input_tokens",
            "output_tokens",
            "cache_read_tokens",
            "cache_write_tokens",
        ] {
            let sum: i64 = groups
                .iter()
                .map(|group| group[field].as_i64().unwrap())
                .sum();
            assert_eq!(
                sum,
                full[field].as_i64().unwrap(),
                "{source} group sum {field}"
            );
        }
        let sum_cost: f64 = groups
            .iter()
            .filter_map(|group| group["total"].as_f64())
            .sum();
        assert_close(sum_cost, full["total"].as_f64().unwrap_or(0.0));
    }

    // Half-open bounds keep exactly the first day and its first-sorted model.
    let bounded = stdout_json(&run_with_env(
        &[
            "usage",
            "--source",
            source,
            "--db",
            db_arg,
            "--pricing",
            pricing,
            "--fx",
            "7.2",
            "--from-ms",
            "1710072000000",
            "--to-ms",
            "1710158400000",
            "--by-model",
            "--by-day",
        ],
        &[("TZ", "UTC")],
    ));
    assert_eq!(bounded["source"], source);
    assert_scope(&bounded, days[0].1);
    let bounded_days = bounded["days"].as_array().unwrap();
    assert_eq!(bounded_days.len(), 1);
    assert_eq!(bounded_days[0]["date"], days[0].0);
    assert_scope(&bounded_days[0], days[0].1);
    let bounded_models = bounded["models"].as_array().unwrap();
    assert_eq!(bounded_models.len(), 1);
    assert_eq!(bounded_models[0]["model_id"], models[0].0);
    assert_scope(&bounded_models[0], models[0].1);
    assert_close(bounded_models[0]["cost_share"].as_f64().unwrap(), 1.0);
}

fn scope_from_reconciliation_fixture(expected: &Value) -> ScopeExpect {
    let parts = expected["parts"].as_object();
    let cny_parts = expected["cny_parts"].as_object();
    ScopeExpect {
        records: expected["records"].as_u64().unwrap(),
        priced: expected["priced_records"].as_u64().unwrap(),
        unpriced: expected["unpriced_records"].as_u64().unwrap(),
        total_tokens: expected["total_tokens"].as_i64().unwrap(),
        input: expected["input_tokens"].as_i64().unwrap(),
        output: expected["output_tokens"].as_i64().unwrap(),
        read: expected["cache_read_tokens"].as_i64().unwrap(),
        write: expected["cache_write_tokens"].as_i64().unwrap(),
        total: expected["total"].as_f64(),
        parts: [
            parts
                .and_then(|p| p["non_cache_input"].as_f64())
                .unwrap_or(0.0),
            parts.and_then(|p| p["cache_read"].as_f64()).unwrap_or(0.0),
            parts.and_then(|p| p["cache_write"].as_f64()).unwrap_or(0.0),
            parts.and_then(|p| p["output"].as_f64()).unwrap_or(0.0),
        ],
        cny_total: expected["cny_total"].as_f64(),
        cny_parts: [
            cny_parts
                .and_then(|p| p["non_cache_input"].as_f64())
                .unwrap_or(0.0),
            cny_parts
                .and_then(|p| p["cache_read"].as_f64())
                .unwrap_or(0.0),
            cny_parts
                .and_then(|p| p["cache_write"].as_f64())
                .unwrap_or(0.0),
            cny_parts.and_then(|p| p["output"].as_f64()).unwrap_or(0.0),
        ],
    }
}

#[test]
fn usage_nine_sources_reconcile_shared_fixture_with_desktop_contract() {
    let shared = usage_reconciliation::fixture();
    let pricing = fixture("pricing.json");
    let fx = shared["fx_rate"].as_f64().expect("shared fx_rate");
    let fx_arg = fx.to_string();
    let day_keys = [
        usage_reconciliation::local_day_key(shared["day1_ms"].as_i64().unwrap()),
        usage_reconciliation::local_day_key(shared["day2_ms"].as_i64().unwrap()),
    ];
    assert_ne!(
        day_keys[0], day_keys[1],
        "fixture day lanes must resolve to distinct local dates"
    );
    let dir = temp_test_dir("usage-nine-source-reconciliation");

    assert_eq!(shared["groups"].as_array().unwrap().len(), 5);
    for source in usage_reconciliation::SOURCES {
        let group = usage_reconciliation::group_for_source(&shared, source);
        let expected = &group["expected"];
        let db = dir.join(format!("{source}.sqlite"));
        usage_reconciliation::create_source_file(&db, &shared, source);
        let before = std::fs::read(&db).expect("read synthetic reconciliation db");
        let db_arg = db.to_string_lossy().into_owned();
        let base_args = [
            "usage",
            "--source",
            source,
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
            "--fx",
            &fx_arg,
        ];

        let plain_output = run(&base_args, None);
        let plain = stdout_json(&plain_output);
        assert_eq!(plain["source"], source);
        assert_eq!(plain["currency"], "USD");
        assert_close(plain["fx_rate"].as_f64().unwrap(), fx);
        assert_scope(&plain, scope_from_reconciliation_fixture(expected));
        assert!(
            plain.get("models").is_none(),
            "{source}: default model leak"
        );
        assert!(plain.get("days").is_none(), "{source}: default day leak");
        let plain_text = plain.to_string();
        assert!(!plain_text.contains("session-parity"), "{source}");
        assert!(!plain_text.contains(&db_arg), "{source}");
        for model in expected["models"].as_array().unwrap() {
            let model_id = model["model_id"].as_str().unwrap();
            assert!(
                !plain_text.contains(model_id),
                "{source}: leaked {model_id}"
            );
        }
        assert_eq!(
            std::fs::read(&db).expect("reread synthetic reconciliation db"),
            before,
            "{source}: CLI modified source database"
        );

        let mut grouped_args = base_args.to_vec();
        grouped_args.extend(["--by-model", "--by-day"]);
        let grouped = stdout_json(&run(&grouped_args, None));
        assert_eq!(grouped["source"], source);
        assert_eq!(grouped["currency"], "USD");
        assert_close(grouped["fx_rate"].as_f64().unwrap(), fx);
        assert_scope(&grouped, scope_from_reconciliation_fixture(expected));

        let actual_models = grouped["models"].as_array().unwrap();
        let expected_models = expected["models"].as_array().unwrap();
        let expected_by_id: BTreeMap<&str, &Value> = expected_models
            .iter()
            .map(|model| (model["model_id"].as_str().unwrap(), model))
            .collect();
        assert_eq!(
            expected_by_id.len(),
            expected_models.len(),
            "{source}: duplicate expected model rows"
        );
        assert_eq!(
            actual_models.len(),
            expected_by_id.len() + 1,
            "{source}: CLI has one non-empty row per expected model plus the empty bucket"
        );
        let mut seen_models = BTreeMap::new();
        let mut saw_empty = false;
        for actual in actual_models {
            let model_id = actual["model_id"].as_str().unwrap();
            if model_id.is_empty() {
                assert!(!saw_empty, "{source}: duplicate empty-model bucket");
                saw_empty = true;
                assert_scope(
                    actual,
                    scope_from_reconciliation_fixture(&expected["empty_model"]),
                );
                assert_eq!(actual["cost_share"], Value::Null, "{source}");
            } else {
                let model = expected_by_id
                    .get(model_id)
                    .unwrap_or_else(|| panic!("{source}: unexpected CLI model {model_id}"));
                assert!(
                    seen_models.insert(model_id, actual).is_none(),
                    "{source}: duplicate CLI model {model_id}"
                );
                assert_scope(actual, scope_from_reconciliation_fixture(model));
                match model["cost_share"].as_f64() {
                    Some(share) => assert_close(actual["cost_share"].as_f64().unwrap(), share),
                    None => assert_eq!(actual["cost_share"], Value::Null, "{source}/{model_id}"),
                }
            }
        }
        assert!(saw_empty, "{source}: CLI omitted the empty-model bucket");
        assert_eq!(
            seen_models.len(),
            expected_by_id.len(),
            "{source}: CLI model rows do not cover every expected model"
        );
        for model_id in expected_by_id.keys() {
            assert!(
                seen_models.contains_key(model_id),
                "{source}: CLI omitted model {model_id}"
            );
        }

        let actual_days = grouped["days"].as_array().unwrap();
        let expected_days = expected["days"].as_array().unwrap();
        assert_eq!(actual_days.len(), expected_days.len());
        let mut actual_days_by_key = BTreeMap::new();
        for actual in actual_days {
            let date = actual["date"].as_str().unwrap();
            assert!(
                actual_days_by_key.insert(date, actual).is_none(),
                "{source}: duplicate day bucket {date}"
            );
        }
        assert_eq!(actual_days_by_key.len(), actual_days.len());
        let mut previous_date: Option<&str> = None;
        for actual in actual_days {
            let date = actual["date"].as_str().unwrap();
            if let Some(previous) = previous_date {
                assert!(previous < date, "{source}: CLI days are not sorted");
            }
            previous_date = Some(date);
        }
        for day in expected_days {
            let lane = day["lane"].as_u64().unwrap() as usize;
            let date = day_keys.get(lane).expect("fixture lane date key");
            let actual = actual_days_by_key
                .get(date.as_str())
                .unwrap_or_else(|| panic!("{source}: no CLI day bucket for timestamp lane {lane}"));
            assert_scope(actual, scope_from_reconciliation_fixture(day));
            assert_eq!(actual["cost_share"], Value::Null, "{source}: day share");
        }
        assert_eq!(
            std::fs::read(&db).expect("reread source db after grouped run"),
            before,
            "{source}: grouped CLI modified source database"
        );
    }

    std::fs::remove_dir_all(&dir).expect("remove nine-source reconciliation dir");
}

#[test]
fn help_is_available_for_root_and_cost() {
    let root = run(&["--help"], None);
    assert!(root.status.success());
    let text = String::from_utf8_lossy(&root.stdout);
    for phrase in ["agenthud-cli cost", "USD", "network", "credentials"] {
        assert!(text.contains(phrase), "root help missing {phrase:?}");
    }
    let cost = run(&["cost", "--help"], None);
    assert!(cost.status.success());
    let text = String::from_utf8_lossy(&cost.stdout);
    for phrase in [
        "--file",
        "--fx",
        "--jsonl",
        "--pricing",
        "stdin",
        "1,000,000",
        "cache_write",
        "non_cache_input",
        "estimates",
    ] {
        assert!(text.contains(phrase), "cost help missing {phrase:?}");
    }
}

#[test]
fn stdin_and_file_use_the_same_shared_fixture() {
    let sample_path = fixture("sample.json");
    let sample = std::fs::read_to_string(&sample_path).expect("sample input");
    let expected: Value = serde_json::from_str(
        &std::fs::read_to_string(fixture("sample.expected.json")).expect("expected output"),
    )
    .expect("expected JSON");

    let file_output = run(&["cost", "--file", &sample_path, "--fx", "7.2"], None);
    let file_json = stdout_json(&file_output);
    assert_eq!(file_json, expected);
    assert_eq!(file_json["currency"], "USD");
    assert_eq!(file_json["cny"]["currency"], "CNY");
    assert_eq!(file_json["total"], 7.32);
    assert_eq!(file_json["parts"]["cache_write"], 0.45);
    assert_eq!(file_json["cny"]["total"], 52.704);

    let stdin_output = run(&["cost", "--fx=7.2"], Some(&sample));
    let stdin_json = stdout_json(&stdin_output);
    assert_eq!(stdin_json, file_json);

    let positional_output = run(&["cost", &sample_path], None);
    let positional_json = stdout_json(&positional_output);
    assert_eq!(positional_json["total"], 7.32);
    assert!(positional_json.get("fx_rate").is_none());
    assert!(positional_json.get("cny").is_none());
}

#[test]
fn cache_write_price_default_zero_price_and_currency_conversion() {
    let claude = r#"{
      "source":"claude","input_tokens":500,"output_tokens":200,
      "cache_read_tokens":400,"cache_write_tokens":100,"total_tokens":1300,
      "price":{"input":2.0,"output":10.0,"cache_read":0.5}
    }"#;
    let output = stdout_json(&run(&["cost"], Some(claude)));
    // Separate source derives cache-write tokens from total (200 > explicit 100)
    // and omitted price.cache_write falls back to price.input (2.0).
    assert_close(output["parts"]["non_cache_input"].as_f64().unwrap(), 0.001);
    assert_close(output["parts"]["cache_read"].as_f64().unwrap(), 0.0002);
    assert_close(output["parts"]["cache_write"].as_f64().unwrap(), 0.0004);
    assert_close(output["parts"]["output"].as_f64().unwrap(), 0.002);
    assert_close(output["total"].as_f64().unwrap(), 0.0036);

    let included = r#"{
      "source":"codex","input_tokens":1000,"output_tokens":200,
      "cache_read_tokens":400,"cache_write_tokens":100,"total_tokens":1300,
      "price":{"input":2.0,"output":10.0,"cache_read":0.5,"cache_write":2.5}
    }"#;
    let output = stdout_json(&run(&["cost"], Some(included)));
    assert_close(output["parts"]["non_cache_input"].as_f64().unwrap(), 0.001);
    assert_close(output["parts"]["cache_read"].as_f64().unwrap(), 0.0002);
    assert_close(output["parts"]["cache_write"].as_f64().unwrap(), 0.00025);
    assert_close(output["parts"]["output"].as_f64().unwrap(), 0.002);
    assert_close(output["total"].as_f64().unwrap(), 0.00345);

    let free = r#"{
      "source":"copilot","input_tokens":1000000,"output_tokens":250000,
      "cache_read_tokens":400000,"cache_write_tokens":100,"total_tokens":1400100,
      "price":{"input":0.0,"output":0.0,"cache_read":0.0,"cache_write":0.0}
    }"#;
    let output = stdout_json(&run(&["cost", "--fx", "7.2"], Some(free)));
    assert_eq!(output["total"], 0.0);
    assert_eq!(output["parts"]["non_cache_input"], 0.0);
    assert_eq!(output["parts"]["cache_read"], 0.0);
    assert_eq!(output["parts"]["cache_write"], 0.0);
    assert_eq!(output["parts"]["output"], 0.0);
    assert_eq!(output["cny"]["total"], 0.0);
}

#[test]
fn bad_data_fails_clearly_without_echoing_input_values() {
    let valid = r#"{"source":"codex","input_tokens":1,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":1,"price":{"input":1.0,"output":1.0,"cache_read":1.0}}"#;

    let unknown_source = valid.replace("\"codex\"", "\"SECRET_SOURCE_VALUE\"");
    bad(&["cost"], &unknown_source, &["SECRET_SOURCE_VALUE"]);

    let syntax = r#"{"source":"codex","note":"SECRET_SYNTAX_VALUE""#;
    bad(&["cost"], syntax, &["SECRET_SYNTAX_VALUE"]);

    let typo = r#"{"source":"codex","input_tokens":1,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":1,"price":{"input":1,"output":1,"cache_read":1,"cache_wirte":1}}"#;
    bad(&["cost"], typo, &["cache_wirte", "SECRET"]);

    let negative_tokens = valid.replace("\"input_tokens\":1", "\"input_tokens\":-1");
    bad(&["cost"], &negative_tokens, &["-1"]);

    let huge_tokens = valid.replace("\"input_tokens\":1", "\"input_tokens\":9223372036854775807");
    bad(&["cost"], &huge_tokens, &["9223372036854775807"]);

    let huge_price = valid
        .replace(
            "\"input_tokens\":1",
            &format!("\"input_tokens\":{}", i64::MAX / 4),
        )
        .replace("\"input\":1.0", "\"input\":1e300");
    bad(&["cost"], &huge_price, &["1e300"]);

    let nonfinite_price = valid.replace("\"input\":1.0", "\"input\":\"SECRET_NUMBER_VALUE\"");
    bad(&["cost"], &nonfinite_price, &["SECRET_NUMBER_VALUE"]);

    let top_array = r#"["codex",1,0,0,0,1,[1,1,1]]"#;
    bad(&["cost"], top_array, &["\"codex\""]);

    let price_array = r#"{"source":"codex","input_tokens":1,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":1,"price":[1,1,1]}"#;
    bad(&["cost"], price_array, &["[1,1,1]"]);

    let missing_price = r#"{"source":"codex","input_tokens":1,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":1}"#;
    bad(&["cost"], missing_price, &["\"codex\""]);

    let sample = std::fs::read_to_string(fixture("sample.json")).expect("sample input");
    for fx in ["0", "-1", "NaN", "inf", "SECRET_FX_VALUE"] {
        let forbidden = if fx == "SECRET_FX_VALUE" {
            vec![fx]
        } else {
            vec![]
        };
        bad(&["cost", "--fx", fx], &sample, &forbidden);
    }
}

#[test]
fn missing_input_file_fails_nonzero() {
    let missing = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures")
        .join("DOES_NOT_EXIST_SECRET_FILE.json");
    let output = run(&["cost", "--file", &missing.to_string_lossy()], None);
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!stderr.trim().is_empty());
    assert!(!stderr.contains("DOES_NOT_EXIST_SECRET_FILE"));
}

#[test]
fn duplicate_price_or_usage_fields_are_rejected() {
    let duplicate_price = r#"{"source":"codex","input_tokens":1,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":1,"price":{"input":1.0,"output":1.0,"cache_read":1.0,"cache_write":1.0,"input":2.0}}"#;
    let output = run(&["cost"], Some(duplicate_price));
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("duplicate"));
    assert!(!stderr.contains("2.0"));

    let duplicate_tokens = r#"{"source":"codex","input_tokens":1,"input_tokens":2,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":1,"price":{"input":1.0,"output":1.0,"cache_read":1.0}}"#;
    let output = run(&["cost"], Some(duplicate_tokens));
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("duplicate"));
}

#[test]
fn dash_dash_stops_option_parsing_so_dash_help_is_a_filename() {
    let dir = std::env::temp_dir().join(format!("agenthud-cli-dash-help-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    std::fs::write(
        dir.join("--help"),
        std::fs::read_to_string(fixture("sample.json")).expect("sample input"),
    )
    .expect("write --help fixture");
    let output = run_in(Some(&dir), &["cost", "--", "--help"], None);
    let json = stdout_json(&output);
    assert_eq!(json["total"], 7.32);
    std::fs::remove_dir_all(&dir).expect("remove temp dir");
}

#[test]
fn jsonl_file_and_stdin_match_shared_batch_expected_and_group_order() {
    let pricing = fixture("pricing.json");
    let batch_path = fixture("batch.jsonl");
    let batch_text = std::fs::read_to_string(&batch_path).expect("batch input");
    let expected: Value = serde_json::from_str(
        &std::fs::read_to_string(fixture("batch.expected.json")).expect("batch expected"),
    )
    .expect("batch expected JSON");

    let file_output = run(
        &[
            "cost",
            "--jsonl",
            "--file",
            &batch_path,
            "--pricing",
            &pricing,
            "--fx",
            "7.2",
        ],
        None,
    );
    let file_json = stdout_json(&file_output);
    assert_eq!(file_json, expected);
    let names: Vec<&str> = file_json["sources"]
        .as_array()
        .expect("sources array")
        .iter()
        .map(|group| group["source"].as_str().expect("source name"))
        .collect();
    assert_eq!(names, ["claude", "codex", "zcode"]);
    assert_eq!(file_json["unpriced_records"], 1);
    assert_eq!(file_json["sources"][1]["total"], Value::Null);
    assert_eq!(file_json["sources"][1]["unpriced_records"], 1);
    assert_eq!(file_json["sources"][0]["total_tokens"], 1470);
    assert_eq!(file_json["sources"][0]["total"], 0.0036);

    let stdin_output = run(
        &["cost", "--jsonl", "--pricing", &pricing, "--fx=7.2"],
        Some(&batch_text),
    );
    assert_eq!(stdout_json(&stdin_output), file_json);
}

#[test]
fn jsonl_unknown_is_null_while_a_real_zero_price_stays_numeric_zero() {
    let pricing = fixture("pricing.json");
    let unknown = r#"{"source":"codex","model_id":"never-known","input_tokens":10,"output_tokens":2,"cache_read_tokens":3,"cache_write_tokens":0,"total_tokens":15}"#;
    let output = stdout_json(&run(
        &["cost", "--jsonl", "--pricing", &pricing, "--fx", "7.2"],
        Some(unknown),
    ));
    assert_eq!(output["records"], 1);
    assert_eq!(output["priced_records"], 0);
    assert_eq!(output["unpriced_records"], 1);
    assert_eq!(output["total_tokens"], 15);
    assert!(output["total"].is_null());
    assert!(output["parts"].is_null());
    assert!(output["cny"]["total"].is_null());
    assert!(output["cny"]["parts"].is_null());

    let free = r#"{"source":"claude","model_id":"free-synthetic","input_tokens":100,"output_tokens":20,"cache_read_tokens":40,"cache_write_tokens":10,"total_tokens":170}"#;
    let output = stdout_json(&run(
        &["cost", "--jsonl", "--pricing", &pricing, "--fx", "7.2"],
        Some(free),
    ));
    assert_eq!(output["records"], 1);
    assert_eq!(output["priced_records"], 1);
    assert_eq!(output["unpriced_records"], 0);
    assert_eq!(output["total"], 0.0);
    assert_eq!(output["parts"]["non_cache_input"], 0.0);
    assert_eq!(output["parts"]["cache_read"], 0.0);
    assert_eq!(output["parts"]["cache_write"], 0.0);
    assert_eq!(output["parts"]["output"], 0.0);
    assert_eq!(output["cny"]["total"], 0.0);
}

#[test]
fn jsonl_empty_and_blank_inputs_have_documented_zero_record_summary() {
    let pricing = fixture("pricing.json");
    let empty = stdout_json(&run(&["cost", "--jsonl", "--pricing", &pricing], Some("")));
    assert_eq!(empty["currency"], "USD");
    assert_eq!(empty["records"], 0);
    assert_eq!(empty["total_tokens"], 0);
    assert_eq!(empty["priced_records"], 0);
    assert_eq!(empty["unpriced_records"], 0);
    assert!(empty["total"].is_null());
    assert!(empty["parts"].is_null());
    assert_eq!(empty["sources"].as_array().unwrap().len(), 0);
    assert!(empty.get("fx_rate").is_none());

    let blank = stdout_json(&run(
        &["cost", "--jsonl", "--fx", "7.2"],
        Some(" \n\t\r\n\n"),
    ));
    assert_eq!(blank["records"], 0);
    assert_eq!(blank["fx_rate"], 7.2);
    assert!(blank["total"].is_null());
    assert!(blank["cny"]["total"].is_null());
    assert!(blank["cny"]["parts"].is_null());

    let dir = std::env::temp_dir().join(format!("agenthud-cli-empty-batch-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let path = dir.join("empty.jsonl");
    std::fs::write(&path, "").expect("write empty batch");
    let file_output = run(
        &["cost", "--jsonl", "--file", &path.to_string_lossy()],
        None,
    );
    let file_json = stdout_json(&file_output);
    assert_eq!(file_json["records"], 0);
    assert!(file_json["total"].is_null());
    std::fs::remove_dir_all(&dir).expect("remove temp dir");
}

#[test]
fn jsonl_errors_include_physical_line_numbers_and_emit_no_partial_summary() {
    let valid = r#"{"source":"codex","input_tokens":1,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":1,"price":{"input":1.0,"output":1.0,"cache_read":1.0}}"#;
    let invalid = format!("{valid}\n\n   \n{{\"source\":\"codex\",\"note\":\"SECRET_BATCH_LINE\"");
    let output = run(&["cost", "--jsonl"], Some(&invalid));
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("line 4"));
    assert!(!stderr.contains("SECRET_BATCH_LINE"));
    assert!(!stderr.contains("panicked"));

    let duplicate_price = r#"{"source":"codex","input_tokens":1,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":1,"price":{"input":1.0,"output":1.0,"cache_read":1.0,"input":2.0}}"#;
    let input = format!("{valid}\n\n{duplicate_price}\n");
    let output = run(&["cost", "--jsonl"], Some(&input));
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("line 3"));
    assert!(stderr.contains("duplicate"));
    assert!(!stderr.contains("2.0"));

    // Four maximum supported token totals fit; the fifth overflows on that line.
    let huge = r#"{"source":"codex","input_tokens":2305843009213693951,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":2305843009213693951,"price":{"input":0.0,"output":0.0,"cache_read":0.0}}"#;
    let input = format!("{huge}\n{huge}\n{huge}\n{huge}\n{huge}\n");
    let output = run(&["cost", "--jsonl"], Some(&input));
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("line 5"));
    assert!(stderr.contains("overflow"));
    assert!(!stderr.contains("2305843009213693951"));
    assert!(!stderr.contains("panicked"));
}

#[test]
fn single_pricing_lookup_prefers_inline_price_and_distinguishes_missing() {
    let pricing = fixture("pricing.json");
    let lookup = r#"{"source":"codex","model_id":"zhipuai-coding-plan/glm-5.3-flash","input_tokens":1000,"output_tokens":200,"cache_read_tokens":400,"cache_write_tokens":100,"total_tokens":1300}"#;
    let output = stdout_json(&run(&["cost", "--pricing", &pricing], Some(lookup)));
    assert_close(output["total"].as_f64().unwrap(), 0.000864);
    assert_eq!(output["currency"], "USD");
    assert!(output.get("fx_rate").is_none());

    let inline = r#"{"source":"claude","model_id":"GLM-5.3-Flash","input_tokens":500,"output_tokens":200,"cache_read_tokens":400,"cache_write_tokens":100,"total_tokens":1300,"price":{"input":2.0,"output":10.0,"cache_read":0.5}}"#;
    let output = stdout_json(&run(&["cost", "--pricing", &pricing], Some(inline)));
    assert_eq!(output["total"], 0.0036);

    let unknown = r#"{"source":"codex","model_id":"SECRET_UNKNOWN_MODEL_VALUE","input_tokens":1,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":1}"#;
    let output = run(&["cost", "--pricing", &pricing], Some(unknown));
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("no price found"));
    assert!(!stderr.contains("SECRET_UNKNOWN_MODEL_VALUE"));

    let no_price_or_table = r#"{"source":"codex","input_tokens":1,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":1}"#;
    let output = run(&["cost"], Some(no_price_or_table));
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
}

#[test]
fn pricing_accepts_repository_defaults_metadata_and_legacy_cny_is_ignored() {
    let public_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../public/pricing-defaults.json");
    let input = r#"{"source":"codex","model_id":"claude-fable-5","input_tokens":1000000,"output_tokens":1000000,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":2000000}"#;
    let output = stdout_json(&run(
        &["cost", "--pricing", &public_path.to_string_lossy()],
        Some(input),
    ));
    assert_close(output["total"].as_f64().unwrap(), 60.0);
    assert_close(output["parts"]["non_cache_input"].as_f64().unwrap(), 10.0);
    assert_close(output["parts"]["output"].as_f64().unwrap(), 50.0);
}

fn directory_state(dir: &Path) -> Vec<(String, u64, Option<std::time::SystemTime>)> {
    let mut state: Vec<_> = std::fs::read_dir(dir)
        .expect("read source directory")
        .map(|entry| {
            let entry = entry.expect("source directory entry");
            let metadata = entry.metadata().expect("source file metadata");
            (
                entry.file_name().to_string_lossy().into_owned(),
                metadata.len(),
                metadata.modified().ok(),
            )
        })
        .collect();
    state.sort();
    state
}

#[test]
fn usage_help_documents_read_only_contract() {
    let output = run(&["usage", "--help"], None);
    assert!(output.status.success());
    let text = String::from_utf8_lossy(&output.stdout);
    for phrase in [
        "--source codex|claude|dsh|opencode|kimi|minimaxcode|copilot|gemini|zcode",
        "--db PATH",
        "--from-ms",
        "--to-ms",
        "--pricing",
        "--fx",
        "WAL",
        "snapshot",
        "model_usage",
        "session_inspect semantics",
        "retry_count",
        "--by-model",
        "contains no model IDs",
        "models: []",
        "cost_share",
        "fraction in 0..1",
        "--by-day",
        "days: []",
        "YYYY-MM-DD",
        "no day/model matrix",
        "negative epoch milliseconds",
        "dedupe_key is shared",
        "Copilot",
        "usage_total includes legacy",
        "event_key",
        "gemini",
        ".jsonl",
        "gem_time",
        "model_usage_started_model_idx",
        "model_usage_session_turn_idx",
        "full-file copy",
        "reported_cost_usd",
        "minimaxcode",
        "kimi",
        "unmarked DSH/OpenCode",
    ] {
        assert!(text.contains(phrase), "usage help missing {phrase:?}");
    }
}

#[test]
fn usage_shared_fixture_matches_both_sources() {
    let usage_fixture = load_usage_fixture();
    let pricing = fixture("pricing.json");
    let fx = usage_fixture.fx_rate.to_string();
    for case in &usage_fixture.cases {
        let dir = temp_test_dir(&format!("usage-fixture-{}", case.source));
        let db = dir.join("usage.sqlite");
        let conn = Connection::open(&db).expect("create fixture SQLite");
        create_usage_table(&conn, &case.source);
        insert_usage_rows(&conn, &case.rows);
        drop(conn);
        let db_arg = db.to_string_lossy().into_owned();
        let output = run(
            &[
                "usage",
                "--source",
                &case.source,
                "--db",
                &db_arg,
                "--pricing",
                &pricing,
                "--fx",
                &fx,
            ],
            None,
        );
        let actual = stdout_json(&output);
        let raw_output = String::from_utf8_lossy(&output.stdout);
        assert!(
            actual.get("models").is_none(),
            "default output must omit models"
        );
        for row in &case.rows {
            if !row.model_id.is_empty() {
                assert!(
                    !raw_output.contains(&row.model_id),
                    "default output must not expose model ids"
                );
            }
        }
        assert_value_close(&actual, &case.expected);

        let grouped_args = [
            "usage",
            "--source",
            &case.source,
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
            "--fx",
            &fx,
            "--by-model",
        ];
        let grouped_output = run(&grouped_args, None);
        let grouped = stdout_json(&grouped_output);
        assert_value_close(&grouped, &case.expected);
        assert!(grouped.get("days").is_none());
        assert_value_close(
            &grouped["models"],
            &Value::Array(case.expected_models.clone()),
        );
        let models = grouped["models"].as_array().expect("models array");
        let mut records = 0u64;
        let mut priced_records = 0u64;
        let mut unpriced_records = 0u64;
        let mut total_tokens = 0i64;
        let mut input_tokens = 0i64;
        let mut output_tokens = 0i64;
        let mut cache_read_tokens = 0i64;
        let mut cache_write_tokens = 0i64;
        let mut known_cost = 0.0f64;
        let mut known_cny = 0.0f64;
        let mut parts = [0.0f64; 4];
        let mut cost_share = 0.0f64;
        for model in models {
            records += model["records"].as_u64().unwrap();
            priced_records += model["priced_records"].as_u64().unwrap();
            unpriced_records += model["unpriced_records"].as_u64().unwrap();
            total_tokens += model["total_tokens"].as_i64().unwrap();
            input_tokens += model["input_tokens"].as_i64().unwrap();
            output_tokens += model["output_tokens"].as_i64().unwrap();
            cache_read_tokens += model["cache_read_tokens"].as_i64().unwrap();
            cache_write_tokens += model["cache_write_tokens"].as_i64().unwrap();
            if let Some(group_total) = model["total"].as_f64() {
                known_cost += group_total;
                for (slot, key) in
                    parts
                        .iter_mut()
                        .zip(["non_cache_input", "cache_read", "cache_write", "output"])
                {
                    *slot += model["parts"][key].as_f64().unwrap();
                }
                if let Some(group_share) = model["cost_share"].as_f64() {
                    cost_share += group_share;
                }
            }
            if let Some(group_cny) = model["cny"]["total"].as_f64() {
                known_cny += group_cny;
            }
        }
        assert_eq!(records, grouped["records"].as_u64().unwrap());
        assert_eq!(priced_records, grouped["priced_records"].as_u64().unwrap());
        assert_eq!(
            unpriced_records,
            grouped["unpriced_records"].as_u64().unwrap()
        );
        assert_eq!(total_tokens, grouped["total_tokens"].as_i64().unwrap());
        assert_eq!(input_tokens, grouped["input_tokens"].as_i64().unwrap());
        assert_eq!(output_tokens, grouped["output_tokens"].as_i64().unwrap());
        assert_eq!(
            cache_read_tokens,
            grouped["cache_read_tokens"].as_i64().unwrap()
        );
        assert_eq!(
            cache_write_tokens,
            grouped["cache_write_tokens"].as_i64().unwrap()
        );
        assert_close(known_cost, grouped["total"].as_f64().unwrap());
        assert_close(known_cny, grouped["cny"]["total"].as_f64().unwrap());
        for (slot, key) in
            parts
                .iter()
                .zip(["non_cache_input", "cache_read", "cache_write", "output"])
        {
            assert_close(*slot, grouped["parts"][key].as_f64().unwrap());
        }
        assert_close(cost_share, 1.0);
        let grouped_text = String::from_utf8_lossy(&grouped_output.stdout);
        assert!(!grouped_text.contains("fixture-session"));
        assert!(!grouped_text.contains(&db_arg));
        assert!(!grouped_text.contains("model_usage"));
        let mut without_models = grouped.clone();
        without_models
            .as_object_mut()
            .expect("usage object")
            .remove("models");
        assert_eq!(
            without_models, actual,
            "by-model must not change summary totals"
        );
        std::fs::remove_dir_all(&dir).expect("remove fixture dir");
    }
}

#[test]
fn usage_time_bounds_defaults_missing_pricing_and_bad_inputs() {
    let usage_fixture = load_usage_fixture();
    let codex = &usage_fixture.cases[0];
    let dir = temp_test_dir("usage-bounds");
    let db = dir.join("codex.sqlite");
    let conn = Connection::open(&db).expect("create bounds SQLite");
    create_usage_table(&conn, "codex");
    insert_usage_rows(&conn, &codex.rows);
    drop(conn);
    let db_arg = db.to_string_lossy().into_owned();
    let pricing = fixture("pricing.json");
    let base = [
        "usage",
        "--source",
        "codex",
        "--db",
        &db_arg,
        "--pricing",
        &pricing,
    ];

    let mut args = base.to_vec();
    args.extend(["--from-ms", "2000", "--to-ms", "3000", "--fx", "7.2"]);
    let bounded = stdout_json(&run(&args, None));
    assert_eq!(bounded["records"], 1);
    assert_eq!(bounded["priced_records"], 1);
    assert_eq!(bounded["total_tokens"], 500);
    assert_eq!(bounded["input_tokens"], 500);
    assert_eq!(bounded["total"], 0.0);
    assert_eq!(bounded["cny"]["total"], 0.0);

    let mut args = base.to_vec();
    args.extend(["--from-ms", "3000"]);
    let only_unknown = stdout_json(&run(&args, None));
    assert_eq!(only_unknown["records"], 1);
    assert_eq!(only_unknown["priced_records"], 0);
    assert_eq!(only_unknown["unpriced_records"], 1);
    assert_eq!(only_unknown["total_tokens"], 470);
    assert_eq!(only_unknown["input_tokens"], 320);
    assert!(only_unknown["total"].is_null());
    assert!(only_unknown["parts"].is_null());

    let mut args = base.to_vec();
    args.extend(["--to-ms", "1000"]);
    let before_from = stdout_json(&run(&args, None));
    assert_eq!(before_from["records"], 0);
    assert_eq!(before_from["total_tokens"], 0);
    assert!(before_from["total"].is_null());

    let mut args = base.to_vec();
    args.extend(["--from-ms", "2000", "--to-ms", "2000"]);
    let empty_range = stdout_json(&run(&args, None));
    assert_eq!(empty_range["records"], 0);
    assert!(empty_range["parts"].is_null());

    let no_pricing = run(&["usage", "--source", "codex", "--db", &db_arg], None);
    let no_pricing = stdout_json(&no_pricing);
    assert_eq!(no_pricing["records"], 3);
    assert_eq!(no_pricing["priced_records"], 0);
    assert_eq!(no_pricing["unpriced_records"], 3);
    assert_eq!(no_pricing["total_tokens"], 2270);
    assert!(no_pricing["total"].is_null());
    assert!(no_pricing["parts"].is_null());
    assert!(no_pricing.get("cny").is_none());

    let invalid_range = run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--from-ms",
            "3000",
            "--to-ms",
            "2000",
        ],
        None,
    );
    assert!(!invalid_range.status.success());
    assert!(invalid_range.stdout.is_empty());
    for bad_args in [
        vec!["usage", "--source", "zcode", "--db", &db_arg],
        vec!["usage", "--source", "codex"],
        vec![
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--from-ms",
            "nope",
        ],
        vec!["usage", "--source", "codex", "--db", &db_arg, "--jsonl"],
    ] {
        let output = run(&bad_args, None);
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
    }

    let missing_path = dir.join("missing.sqlite");
    let missing_arg = missing_path.to_string_lossy().into_owned();
    let output = run(&["usage", "--source", "codex", "--db", &missing_arg], None);
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(
        !missing_path.exists(),
        "CLI must not create a missing database"
    );

    let invalid_path = dir.join("invalid.sqlite");
    std::fs::write(&invalid_path, b"not a sqlite database").expect("write invalid db");
    let invalid_arg = invalid_path.to_string_lossy().into_owned();
    let output = run(&["usage", "--source", "codex", "--db", &invalid_arg], None);
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());

    let no_table = dir.join("no-table.sqlite");
    Connection::open(&no_table)
        .expect("create empty sqlite")
        .execute_batch("CREATE TABLE other_table (id INTEGER)")
        .expect("create other table");
    let no_table_arg = no_table.to_string_lossy().into_owned();
    let output = run(&["usage", "--source", "codex", "--db", &no_table_arg], None);
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("model_usage"));

    let missing_column = dir.join("missing-column.sqlite");
    Connection::open(&missing_column)
        .expect("create incomplete sqlite")
        .execute_batch("CREATE TABLE model_usage (started_at INTEGER NOT NULL, model_id TEXT)")
        .expect("create incomplete model_usage");
    let missing_column_arg = missing_column.to_string_lossy().into_owned();
    let output = run(
        &["usage", "--source", "codex", "--db", &missing_column_arg],
        None,
    );
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("missing required column"));

    std::fs::remove_dir_all(&dir).expect("remove bounds dir");
}

#[test]
fn usage_wal_snapshot_and_symlink_are_read_only_and_include_unmerged_rows() {
    let usage_fixture = load_usage_fixture();
    let codex = &usage_fixture.cases[0];
    let pricing = fixture("pricing.json");
    let base = temp_test_dir("usage-wal");
    let data_dir = base.join("source data ?#% 'quoted");
    std::fs::create_dir_all(&data_dir).expect("create special-case source dir");
    let db = data_dir.join("wal data ?#%.sqlite");
    let conn = Connection::open(&db).expect("create WAL registry fixture SQLite");
    conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
        .expect("enable WAL");
    create_usage_table(&conn, "codex");
    insert_usage_rows(&conn, &codex.rows);
    let wal = PathBuf::from(format!("{}-wal", db.to_string_lossy()));
    assert!(wal.exists(), "active WAL should exist while writer is open");
    assert!(std::fs::metadata(&wal).unwrap().len() > 0);

    let before = directory_state(&data_dir);
    let db_arg = db.to_string_lossy().into_owned();
    let fx = usage_fixture.fx_rate.to_string();
    let output = run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
            "--fx",
            &fx,
        ],
        None,
    );
    let actual = stdout_json(&output);
    assert_value_close(&actual, &codex.expected);
    assert_eq!(
        directory_state(&data_dir),
        before,
        "source files must not change"
    );

    #[cfg(unix)]
    {
        let link = base.join("link to ?#% sqlite");
        std::os::unix::fs::symlink(&db, &link).expect("create SQLite symlink");
        let link_arg = link.to_string_lossy().into_owned();
        let output = run(
            &[
                "usage",
                "--source",
                "codex",
                "--db",
                &link_arg,
                "--pricing",
                &pricing,
                "--fx",
                &fx,
            ],
            None,
        );
        assert_value_close(&stdout_json(&output), &codex.expected);
        assert_eq!(
            directory_state(&data_dir),
            before,
            "symlink read must not change target files"
        );
    }

    drop(conn);
    let after_close = run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
            "--fx",
            &fx,
        ],
        None,
    );
    assert_value_close(&stdout_json(&after_close), &codex.expected);

    let incomplete_dir = base.join("incomplete-sidecars");
    std::fs::create_dir_all(&incomplete_dir).expect("create incomplete sidecar dir");
    let incomplete_db = incomplete_dir.join("clean.sqlite");
    let clean = Connection::open(&incomplete_db).expect("create clean SQLite");
    create_usage_table(&clean, "codex");
    insert_usage_rows(&clean, &codex.rows);
    drop(clean);
    let shm = PathBuf::from(format!("{}-shm", incomplete_db.to_string_lossy()));
    std::fs::write(&shm, b"").expect("create orphan shm sidecar");
    let incomplete_arg = incomplete_db.to_string_lossy().into_owned();
    let before = directory_state(&incomplete_dir);
    let output = run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &incomplete_arg,
            "--pricing",
            &pricing,
        ],
        None,
    );
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("WAL sidecar"));
    assert_eq!(directory_state(&incomplete_dir), before);
    std::fs::remove_dir_all(&base).expect("remove WAL dir");
}

#[test]
fn usage_schema_evidence_rejects_mismatched_source_but_legacy_uses_explicit_source() {
    let usage_fixture = load_usage_fixture();
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-schema");

    let codex_db = dir.join("codex.sqlite");
    let conn = Connection::open(&codex_db).expect("create codex SQLite");
    create_usage_table(&conn, "codex");
    insert_usage_rows(&conn, &usage_fixture.cases[0].rows);
    drop(conn);
    let codex_arg = codex_db.to_string_lossy().into_owned();
    let wrong = run(
        &[
            "usage",
            "--source",
            "claude",
            "--db",
            &codex_arg,
            "--pricing",
            &pricing,
        ],
        None,
    );
    assert!(!wrong.status.success());
    assert!(wrong.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&wrong.stderr);
    assert!(stderr.contains("event_seq"));
    assert!(stderr.contains("codex"));
    assert!(
        run(&["usage", "--source", "codex", "--db", &codex_arg], None)
            .status
            .success()
    );

    let claude_db = dir.join("claude.sqlite");
    let conn = Connection::open(&claude_db).expect("create claude SQLite");
    create_usage_table(&conn, "claude");
    insert_usage_rows(&conn, &usage_fixture.cases[1].rows);
    drop(conn);
    let claude_arg = claude_db.to_string_lossy().into_owned();
    let wrong = run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &claude_arg,
            "--pricing",
            &pricing,
        ],
        None,
    );
    assert!(!wrong.status.success());
    assert!(wrong.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&wrong.stderr);
    assert!(stderr.contains("dedupe_key"));
    assert!(stderr.contains("claude"));
    assert!(
        run(&["usage", "--source", "claude", "--db", &claude_arg], None)
            .status
            .success()
    );

    let legacy_db = dir.join("legacy.sqlite");
    let conn = Connection::open(&legacy_db).expect("create legacy SQLite");
    conn.execute_batch(
        "CREATE TABLE model_usage (
            started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
            input_tokens INTEGER, output_tokens INTEGER,
            cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
            reasoning_tokens INTEGER, computed_total_tokens INTEGER
        );
        INSERT INTO model_usage VALUES (1000, 'gpt-codex', 'codex', 1000, 200, 800, 100, 0, 1300);",
    )
    .expect("create legacy model_usage");
    drop(conn);
    let legacy_arg = legacy_db.to_string_lossy().into_owned();
    let legacy_codex = stdout_json(&run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &legacy_arg,
            "--pricing",
            &pricing,
        ],
        None,
    ));
    assert_eq!(legacy_codex["records"], 1);
    assert_close(legacy_codex["total"].as_f64().unwrap(), 0.0028);
    let legacy_claude = stdout_json(&run(
        &[
            "usage",
            "--source",
            "claude",
            "--db",
            &legacy_arg,
            "--pricing",
            &pricing,
        ],
        None,
    ));
    assert_eq!(legacy_claude["records"], 1);
    assert_eq!(legacy_claude["input_tokens"], 1900);
    assert_close(legacy_claude["total"].as_f64().unwrap(), 0.0046);

    let ambiguous_db = dir.join("ambiguous.sqlite");
    let conn = Connection::open(&ambiguous_db).expect("create ambiguous SQLite");
    conn.execute_batch(
        "CREATE TABLE model_usage (
            started_at INTEGER NOT NULL, model_id TEXT, event_seq INTEGER, dedupe_key TEXT,
            input_tokens INTEGER, output_tokens INTEGER,
            cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
            computed_total_tokens INTEGER
        )",
    )
    .expect("create ambiguous model_usage");
    drop(conn);
    let ambiguous_arg = ambiguous_db.to_string_lossy().into_owned();
    let output = run(
        &["usage", "--source", "codex", "--db", &ambiguous_arg],
        None,
    );
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("ambiguous"));

    std::fs::remove_dir_all(&dir).expect("remove schema dir");
}

#[test]
fn usage_nine_real_sources_are_exclusive_and_reject_conflicts_and_foreign_sources() {
    let usage_fixture = load_usage_fixture();
    let dir = temp_test_dir("usage-real-markers");
    let row = usage_fixture.cases[0].rows[0].clone();

    for source in ALL_USAGE_SOURCES {
        let db = dir.join(format!("real-{source}.sqlite"));
        let conn = Connection::open(&db).expect("create real-source SQLite");
        if source == "zcode" {
            create_real_zcode_usage_table(&conn);
            insert_zcode_row(
                &conn,
                &ZcodeRow {
                    id: "real-zcode-row",
                    session_id: "real-zcode-session",
                    turn_id: "real-zcode-turn",
                    started_at: row.started_at,
                    model_id: &row.model_id,
                    input_tokens: row.input_tokens,
                    output_tokens: row.output_tokens,
                    cache_read_tokens: row.cache_read_tokens,
                    cache_write_tokens: row.cache_write_tokens,
                    reasoning_tokens: 0,
                    computed_total_tokens: row.total_tokens,
                    retry_count: 0,
                },
            );
        } else if matches!(source, "copilot" | "gemini") {
            create_real_events_usage_table(&conn, source);
            insert_events_row(
                &conn,
                source,
                &EventsRow {
                    file: "owner",
                    event_key: "real-events-row",
                    session_id: "owner",
                    started_at: row.started_at,
                    model_id: &row.model_id,
                    input_tokens: row.input_tokens,
                    output_tokens: row.output_tokens,
                    cache_read_tokens: row.cache_read_tokens,
                    cache_write_tokens: row.cache_write_tokens,
                    reasoning_tokens: 0,
                    computed_total_tokens: row.total_tokens,
                    requests: 1,
                    legacy: 0,
                },
            );
        } else {
            create_real_usage_table(&conn, source);
            insert_real_usage_row(&conn, source, 1, &row, Some(999.99));
        }
        drop(conn);
        let db_arg = db.to_string_lossy().into_owned();
        for requested in ALL_USAGE_SOURCES {
            let output = run(&["usage", "--source", requested, "--db", &db_arg], None);
            if requested == source {
                let json = stdout_json(&output);
                assert_eq!(json["source"], source);
                assert_eq!(json["records"], 1);
            } else if matches!(source, "copilot" | "gemini")
                || matches!(requested, "copilot" | "gemini")
            {
                assert_failed_clean(&output, &[requested]);
            } else {
                assert_failed_clean(&output, &[source, requested]);
            }
        }
    }

    let conflict = dir.join("conflicting-indexes.sqlite");
    let conn = Connection::open(&conflict).expect("create conflicting SQLite");
    create_real_usage_table(&conn, "opencode");
    conn.execute_batch("CREATE INDEX idx_dsh_mu_session ON model_usage(session_id);")
        .expect("add conflicting dsh marker");
    drop(conn);
    let conflict_arg = conflict.to_string_lossy().into_owned();
    for requested in REAL_USAGE_SOURCES {
        let output = run(
            &["usage", "--source", requested, "--db", &conflict_arg],
            None,
        );
        assert_failed_clean(&output, &["ambiguous", "conflicting source index markers"]);
    }

    let zcode_sessions = dir.join("foreign-zcode-sessions.sqlite");
    let conn = Connection::open(&zcode_sessions).expect("create zcode-sessions SQLite");
    conn.execute_batch(
        "CREATE TABLE model_usage (
            session_id TEXT, seq INTEGER, started_at INTEGER, model_id TEXT,
            input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
            cache_write_tokens INTEGER, reasoning_tokens INTEGER, computed_total_tokens INTEGER,
            PRIMARY KEY(session_id, seq)
        );
        CREATE INDEX idx_zs_mu_time ON model_usage(started_at);",
    )
    .expect("create zcode-sessions foreign schema");
    drop(conn);
    let zcode_arg = zcode_sessions.to_string_lossy().into_owned();
    for requested in REAL_USAGE_SOURCES {
        let output = run(&["usage", "--source", requested, "--db", &zcode_arg], None);
        assert_failed_clean(&output, &["zcode_sessions", "source index marker"]);
    }

    let ambiguous_columns = dir.join("ambiguous-other-columns.sqlite");
    let conn = Connection::open(&ambiguous_columns).expect("create ambiguous columns SQLite");
    conn.execute_batch(
        "CREATE TABLE model_usage (
            started_at INTEGER NOT NULL, model_id TEXT, dedupe_key TEXT NOT NULL DEFAULT '',
            reported_cost_usd REAL, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
            computed_total_tokens INTEGER
        );",
    )
    .expect("create ambiguous column schema");
    drop(conn);
    let ambiguous_arg = ambiguous_columns.to_string_lossy().into_owned();
    for requested in REAL_USAGE_SOURCES {
        let output = run(
            &["usage", "--source", requested, "--db", &ambiguous_arg],
            None,
        );
        assert_failed_clean(&output, &["cannot distinguish opencode/dsh"]);
    }

    std::fs::remove_dir_all(&dir).expect("remove marker dir");
}

#[test]
fn usage_empty_old_minimal_and_unmarked_source_limits() {
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-empty-and-old");
    for source in ALL_USAGE_SOURCES {
        let db = dir.join(format!("empty-{source}.sqlite"));
        let conn = Connection::open(&db).expect("create empty real-source SQLite");
        if source == "zcode" {
            create_real_zcode_usage_table(&conn);
        } else if matches!(source, "copilot" | "gemini") {
            create_real_events_usage_table(&conn, source);
        } else {
            create_real_usage_table(&conn, source);
        }
        drop(conn);
        let db_arg = db.to_string_lossy().into_owned();
        let json = stdout_json(&run(
            &[
                "usage",
                "--source",
                source,
                "--db",
                &db_arg,
                "--pricing",
                &pricing,
                "--fx",
                "7.2",
                "--by-model",
                "--by-day",
            ],
            None,
        ));
        assert_eq!(json["source"], source);
        assert_eq!(json["records"], 0);
        assert_eq!(json["priced_records"], 0);
        assert_eq!(json["unpriced_records"], 0);
        assert_eq!(json["total_tokens"], 0);
        assert_eq!(json["input_tokens"], 0);
        assert_eq!(json["total"], Value::Null);
        assert_eq!(json["parts"], Value::Null);
        assert_eq!(json["cny"]["total"], Value::Null);
        assert_eq!(json["cny"]["parts"], Value::Null);
        assert_eq!(json["models"], serde_json::json!([]));
        assert_eq!(json["days"], serde_json::json!([]));
    }

    for (source, index_name) in [
        ("opencode", "idx_opencode_mu_started"),
        ("dsh", "idx_dsh_mu_started"),
        ("kimi", "idx_kimi_model_usage_started"),
        ("minimaxcode", "idx_minimaxcode_mu_started"),
    ] {
        let db = dir.join(format!("old-minimal-{source}.sqlite"));
        let conn = Connection::open(&db).expect("create old minimal SQLite");
        conn.execute_batch(&format!(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL, model_id TEXT, dedupe_key TEXT NOT NULL DEFAULT '',
                input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER,
                cache_creation_input_tokens INTEGER, computed_total_tokens INTEGER
            );
            CREATE INDEX {index_name} ON model_usage(started_at);
            INSERT INTO model_usage VALUES
                (1710072000000, 'free-synthetic', 'session|1', 200, 20, 50, 10, 0);"
        ))
        .expect("create old minimal schema and row");
        drop(conn);
        let db_arg = db.to_string_lossy().into_owned();
        let json = stdout_json(&run(
            &[
                "usage",
                "--source",
                source,
                "--db",
                &db_arg,
                "--pricing",
                &pricing,
            ],
            None,
        ));
        assert_eq!(json["source"], source);
        assert_eq!(json["records"], 1);
        assert_eq!(json["priced_records"], 1);
        assert_eq!(json["unpriced_records"], 0);
        let (input_tokens, total_tokens) = if source == "kimi" {
            (260, 280)
        } else {
            (210, 230)
        };
        assert_eq!(json["input_tokens"], input_tokens, "{source}");
        assert_eq!(json["output_tokens"], 20, "{source}");
        assert_eq!(json["cache_read_tokens"], 50, "{source}");
        assert_eq!(json["cache_write_tokens"], 10, "{source}");
        assert_eq!(json["total_tokens"], total_tokens, "{source}");
        assert_eq!(json["total"], 0.0, "{source}");
        assert_eq!(json["parts"]["non_cache_input"], 0.0, "{source}");
    }

    let legacy = dir.join("unmarked-legacy.sqlite");
    let conn = Connection::open(&legacy).expect("create unmarked legacy SQLite");
    conn.execute_batch(
        "CREATE TABLE model_usage (
            started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
            input_tokens INTEGER, output_tokens INTEGER,
            cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
            reasoning_tokens INTEGER, computed_total_tokens INTEGER
        );
        INSERT INTO model_usage VALUES
            (1000, 'gpt-codex', 'legacy', 100, 10, 0, 0, 0, 110);",
    )
    .expect("create unmarked legacy schema");
    drop(conn);
    let legacy_arg = legacy.to_string_lossy().into_owned();
    for source in ["codex", "claude"] {
        let json = stdout_json(&run(
            &["usage", "--source", source, "--db", &legacy_arg],
            None,
        ));
        assert_eq!(json["records"], 1);
    }
    for source in ["dsh", "opencode", "kimi", "minimaxcode"] {
        let output = run(&["usage", "--source", source, "--db", &legacy_arg], None);
        assert_failed_clean(&output, &["no recognized source index marker", source]);
    }
    let output = run(&["usage", "--source", "copilot", "--db", &legacy_arg], None);
    assert_failed_clean(&output, &["copilot", "events"]);
    let output = run(&["usage", "--source", "gemini", "--db", &legacy_arg], None);
    assert_failed_clean(&output, &["gemini", "events"]);
    let output = run(&["usage", "--source", "zcode", "--db", &legacy_arg], None);
    assert_failed_clean(&output, &["zcode", "model_usage_started_model_idx"]);

    std::fs::remove_dir_all(&dir).expect("remove empty/old dir");
}

#[cfg(unix)]
#[test]
fn usage_kimi_minimaxcode_and_prior_sources_groups_bounds_pricing_and_reported_cost() {
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-six-groups");

    let opencode = dir.join("opencode.sqlite");
    let conn = Connection::open(&opencode).expect("create opencode SQLite");
    create_real_usage_table(&conn, "opencode");
    insert_real_usage_row(
        &conn,
        "opencode",
        1,
        &UsageFixtureRow {
            started_at: 1710072000000,
            model_id: "stealth/ox-alpha".into(),
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_tokens: 300,
            cache_write_tokens: 100,
            total_tokens: 1200,
            retry_count: 4,
        },
        Some(999.99),
    );
    insert_real_usage_row(
        &conn,
        "opencode",
        2,
        &UsageFixtureRow {
            started_at: 1710158400000,
            model_id: "free-synthetic".into(),
            input_tokens: 200,
            output_tokens: 20,
            cache_read_tokens: 50,
            cache_write_tokens: 10,
            total_tokens: 999,
            retry_count: 0,
        },
        Some(55.25),
    );
    drop(conn);
    let opencode_arg = opencode.to_string_lossy().into_owned();
    let ox_parts = [0.0006, 0.00003, 0.0001, 0.0004];
    let ox_cny_parts = [0.00432, 0.000216, 0.00072, 0.00288];
    let opencode_first = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 1300,
        input: 1100,
        output: 200,
        read: 300,
        write: 100,
        total: Some(0.00113),
        parts: ox_parts,
        cny_total: Some(0.008136),
        cny_parts: ox_cny_parts,
    };
    let opencode_second = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 230,
        input: 210,
        output: 20,
        read: 50,
        write: 10,
        total: Some(0.0),
        parts: [0.0; 4],
        cny_total: Some(0.0),
        cny_parts: [0.0; 4],
    };
    assert_grouped_case(
        "opencode",
        &opencode_arg,
        &pricing,
        ScopeExpect {
            records: 2,
            priced: 2,
            unpriced: 0,
            total_tokens: 1530,
            input: 1310,
            output: 220,
            read: 350,
            write: 110,
            total: Some(0.00113),
            parts: ox_parts,
            cny_total: Some(0.008136),
            cny_parts: ox_cny_parts,
        },
        &[
            ("stealth/ox-alpha", opencode_first, Some(1.0)),
            ("free-synthetic", opencode_second, Some(0.0)),
        ],
        &[
            ("2024-03-10", opencode_first),
            ("2024-03-11", opencode_second),
        ],
    );

    let dsh = dir.join("dsh.sqlite");
    let conn = Connection::open(&dsh).expect("create dsh SQLite");
    create_real_usage_table(&conn, "dsh");
    insert_real_usage_row(
        &conn,
        "dsh",
        1,
        &UsageFixtureRow {
            started_at: 1710072000000,
            model_id: "GLM-5.3-Flash".into(),
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_tokens: 300,
            cache_write_tokens: 100,
            total_tokens: 1777,
            retry_count: 0,
        },
        None,
    );
    insert_real_usage_row(
        &conn,
        "dsh",
        2,
        &UsageFixtureRow {
            started_at: 1710158400000,
            model_id: "unknown-model".into(),
            input_tokens: 500,
            output_tokens: 50,
            cache_read_tokens: 50,
            cache_write_tokens: 20,
            total_tokens: 0,
            retry_count: 2,
        },
        None,
    );
    drop(conn);
    let dsh_arg = dsh.to_string_lossy().into_owned();
    let dsh_parts = [0.00036, 0.000033, 0.00008, 0.00044];
    let dsh_cny_parts = [0.002592, 0.0002376, 0.000576, 0.003168];
    let dsh_first = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 1777,
        input: 1100,
        output: 200,
        read: 300,
        write: 100,
        total: Some(0.000913),
        parts: dsh_parts,
        cny_total: Some(0.0065736),
        cny_parts: dsh_cny_parts,
    };
    let dsh_second = ScopeExpect {
        records: 1,
        priced: 0,
        unpriced: 1,
        total_tokens: 570,
        input: 520,
        output: 50,
        read: 50,
        write: 20,
        total: None,
        parts: [0.0; 4],
        cny_total: None,
        cny_parts: [0.0; 4],
    };
    assert_grouped_case(
        "dsh",
        &dsh_arg,
        &pricing,
        ScopeExpect {
            records: 2,
            priced: 1,
            unpriced: 1,
            total_tokens: 2347,
            input: 1620,
            output: 250,
            read: 350,
            write: 120,
            total: Some(0.000913),
            parts: dsh_parts,
            cny_total: Some(0.0065736),
            cny_parts: dsh_cny_parts,
        },
        &[
            ("GLM-5.3-Flash", dsh_first, Some(1.0)),
            ("unknown-model", dsh_second, None),
        ],
        &[("2024-03-10", dsh_first), ("2024-03-11", dsh_second)],
    );

    let kimi = dir.join("kimi.sqlite");
    let conn = Connection::open(&kimi).expect("create kimi SQLite");
    create_real_usage_table(&conn, "kimi");
    insert_real_usage_row(
        &conn,
        "kimi",
        1,
        &UsageFixtureRow {
            started_at: 1710072000000,
            model_id: "claude-sonnet".into(),
            input_tokens: 100,
            output_tokens: 10,
            cache_read_tokens: 20,
            cache_write_tokens: 5,
            total_tokens: 160,
            retry_count: 1,
        },
        None,
    );
    insert_real_usage_row(
        &conn,
        "kimi",
        2,
        &UsageFixtureRow {
            started_at: 1710158400000,
            model_id: "free-synthetic".into(),
            input_tokens: 40,
            output_tokens: 5,
            cache_read_tokens: 10,
            cache_write_tokens: 7,
            total_tokens: 0,
            retry_count: 0,
        },
        None,
    );
    drop(conn);
    let kimi_arg = kimi.to_string_lossy().into_owned();
    let kimi_parts = [0.0002, 0.00001, 0.0001125, 0.0001];
    let kimi_cny_parts = [0.00144, 0.000072, 0.00081, 0.00072];
    let kimi_first = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 160,
        input: 125,
        output: 10,
        read: 20,
        write: 5,
        total: Some(0.0004225),
        parts: kimi_parts,
        cny_total: Some(0.003042),
        cny_parts: kimi_cny_parts,
    };
    let kimi_second = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 62,
        input: 57,
        output: 5,
        read: 10,
        write: 7,
        total: Some(0.0),
        parts: [0.0; 4],
        cny_total: Some(0.0),
        cny_parts: [0.0; 4],
    };
    assert_grouped_case(
        "kimi",
        &kimi_arg,
        &pricing,
        ScopeExpect {
            records: 2,
            priced: 2,
            unpriced: 0,
            total_tokens: 222,
            input: 182,
            output: 15,
            read: 30,
            write: 12,
            total: Some(0.0004225),
            parts: kimi_parts,
            cny_total: Some(0.003042),
            cny_parts: kimi_cny_parts,
        },
        &[
            ("claude-sonnet", kimi_first, Some(1.0)),
            ("free-synthetic", kimi_second, Some(0.0)),
        ],
        &[("2024-03-10", kimi_first), ("2024-03-11", kimi_second)],
    );

    let minimax = dir.join("minimaxcode.sqlite");
    let conn = Connection::open(&minimax).expect("create minimaxcode SQLite");
    create_real_usage_table(&conn, "minimaxcode");
    insert_real_usage_row(
        &conn,
        "minimaxcode",
        1,
        &UsageFixtureRow {
            started_at: 1710072000000,
            model_id: "stealth/ox-alpha".into(),
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_tokens: 300,
            cache_write_tokens: 100,
            total_tokens: 1200,
            retry_count: 0,
        },
        Some(999.99),
    );
    insert_real_usage_row(
        &conn,
        "minimaxcode",
        2,
        &UsageFixtureRow {
            started_at: 1710158400000,
            model_id: "unknown-model".into(),
            input_tokens: 200,
            output_tokens: 20,
            cache_read_tokens: 50,
            cache_write_tokens: 10,
            total_tokens: 777,
            retry_count: 0,
        },
        Some(55.25),
    );
    drop(conn);
    let minimax_arg = minimax.to_string_lossy().into_owned();
    let minimax_first = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 1300,
        input: 1100,
        output: 200,
        read: 300,
        write: 100,
        total: Some(0.00113),
        parts: ox_parts,
        cny_total: Some(0.008136),
        cny_parts: ox_cny_parts,
    };
    let minimax_second = ScopeExpect {
        records: 1,
        priced: 0,
        unpriced: 1,
        total_tokens: 230,
        input: 210,
        output: 20,
        read: 50,
        write: 10,
        total: None,
        parts: [0.0; 4],
        cny_total: None,
        cny_parts: [0.0; 4],
    };
    assert_grouped_case(
        "minimaxcode",
        &minimax_arg,
        &pricing,
        ScopeExpect {
            records: 2,
            priced: 1,
            unpriced: 1,
            total_tokens: 1530,
            input: 1310,
            output: 220,
            read: 350,
            write: 110,
            total: Some(0.00113),
            parts: ox_parts,
            cny_total: Some(0.008136),
            cny_parts: ox_cny_parts,
        },
        &[
            ("stealth/ox-alpha", minimax_first, Some(1.0)),
            ("unknown-model", minimax_second, None),
        ],
        &[
            ("2024-03-10", minimax_first),
            ("2024-03-11", minimax_second),
        ],
    );

    for source in ["opencode", "minimaxcode"] {
        let db_arg = if source == "opencode" {
            &opencode_arg
        } else {
            &minimax_arg
        };
        let no_pricing = stdout_json(&run(&["usage", "--source", source, "--db", db_arg], None));
        assert_eq!(no_pricing["records"], 2, "{source}");
        assert_eq!(no_pricing["priced_records"], 0, "{source}");
        assert_eq!(no_pricing["unpriced_records"], 2, "{source}");
        assert_eq!(no_pricing["total"], Value::Null, "{source}");
        assert_eq!(no_pricing["parts"], Value::Null, "{source}");
    }

    std::fs::remove_dir_all(&dir).expect("remove six-group dir");
}

#[test]
fn usage_events_sources_reject_forged_or_missing_schema_objects() {
    let dir = temp_test_dir("usage-events-structure");
    let check = |source: &str, db: &Path, needles: &[&str]| {
        let arg = db.to_string_lossy().into_owned();
        let output = run(&["usage", "--source", source, "--db", &arg], None);
        assert_failed_clean(&output, needles);
    };

    for source in ["copilot", "gemini"] {
        let missing_events = dir.join(format!("{source}-missing-events.sqlite"));
        Connection::open(&missing_events)
            .expect("create missing-events SQLite")
            .execute_batch("CREATE TABLE model_usage (started_at INTEGER)")
            .expect("create unrelated model_usage table");
        check(source, &missing_events, &[source, "events"]);

        let events_view = dir.join(format!("{source}-events-view.sqlite"));
        Connection::open(&events_view)
            .expect("create events-view SQLite")
            .execute_batch(
                "CREATE TABLE backing (id INTEGER PRIMARY KEY);
                 CREATE VIEW events AS SELECT * FROM backing;",
            )
            .expect("create forged events view");
        check(source, &events_view, &[source, "events", "real table"]);

        let wrong_columns = dir.join(format!("{source}-wrong-events-columns.sqlite"));
        Connection::open(&wrong_columns)
            .expect("create wrong-columns SQLite")
            .execute_batch(
                "CREATE TABLE events (id INTEGER PRIMARY KEY, started_at INTEGER, model_id TEXT);",
            )
            .expect("create incomplete events table");
        check(source, &wrong_columns, &[source, "events", "columns"]);

        let no_primary_key = dir.join(format!("{source}-events-without-primary-key.sqlite"));
        let conn = Connection::open(&no_primary_key).expect("create no-PK SQLite");
        let sql = events_schema_sql(source).replace("id INTEGER PRIMARY KEY", "id INTEGER");
        create_events_usage_table_with_events_sql(&conn, source, &sql);
        drop(conn);
        check(source, &no_primary_key, &[source, "PRIMARY KEY"]);

        let partial_identity = dir.join(format!("{source}-partial-identity.sqlite"));
        let conn = Connection::open(&partial_identity).expect("create partial-identity SQLite");
        let sql = events_schema_sql(source)
            .replace("UNIQUE(file,event_key)", "")
            .replace("project_key TEXT,", "project_key TEXT");
        create_events_usage_table_with_events_sql(&conn, source, &sql);
        conn.execute_batch(&format!(
            "CREATE UNIQUE INDEX {source}_partial_identity
             ON events(file,event_key) WHERE started_at != 0;"
        ))
        .expect("create partial unique identity index");
        drop(conn);
        check(source, &partial_identity, &["UNIQUE(file,event_key)"]);

        let (time_index, session_index, identity_index) = if source == "copilot" {
            ("cp_time", "cp_session", "cp_identity")
        } else {
            ("gem_time", "gem_session", "gem_identity")
        };

        let partial_time = dir.join(format!("{source}-partial-time-index.sqlite"));
        let conn = Connection::open(&partial_time).expect("create partial-time SQLite");
        create_real_events_usage_table(&conn, source);
        conn.execute_batch(&format!(
            "DROP INDEX {time_index};
             CREATE INDEX {time_index} ON events(started_at) WHERE started_at != 0;"
        ))
        .expect("replace time index with partial index");
        drop(conn);
        check(source, &partial_time, &[time_index, "non-partial"]);

        let wrong_owner = dir.join(format!("{source}-wrong-index-owner.sqlite"));
        let conn = Connection::open(&wrong_owner).expect("create index-owner SQLite");
        create_real_events_usage_table(&conn, source);
        conn.execute_batch(&format!(
            "DROP INDEX {session_index};
             CREATE TABLE other (id INTEGER);
             CREATE INDEX {session_index} ON other(id);"
        ))
        .expect("move session index to another table");
        drop(conn);
        check(source, &wrong_owner, &[session_index, "events"]);

        let wrong_index_columns = dir.join(format!("{source}-wrong-index-columns.sqlite"));
        let conn = Connection::open(&wrong_index_columns).expect("create index-columns SQLite");
        create_real_events_usage_table(&conn, source);
        conn.execute_batch(&format!(
            "DROP INDEX {identity_index};
             CREATE INDEX {identity_index} ON events(file);"
        ))
        .expect("replace identity index columns");
        drop(conn);
        check(source, &wrong_index_columns, &[identity_index, "columns"]);

        for (view, mutation) in [
            ("usage_total", "DROP VIEW usage_total;"),
            ("model_usage", "DROP VIEW model_usage;"),
        ] {
            let db = dir.join(format!("{source}-missing-{view}.sqlite"));
            let conn = Connection::open(&db).expect("create missing-view SQLite");
            create_real_events_usage_table(&conn, source);
            conn.execute_batch(mutation)
                .expect("drop required events view");
            drop(conn);
            check(source, &db, &[source, view, "view"]);
        }

        let forged_model = dir.join(format!("{source}-forged-model-view.sqlite"));
        let conn = Connection::open(&forged_model).expect("create forged-model SQLite");
        create_real_events_usage_table(&conn, source);
        conn.execute_batch(
            "DROP VIEW model_usage;
             CREATE VIEW model_usage AS SELECT * FROM events;",
        )
        .expect("replace model_usage with forged view");
        drop(conn);
        check(source, &forged_model, &[source, "model_usage", "known"]);

        let forged_usage_total = dir.join(format!("{source}-forged-total-view.sqlite"));
        let conn = Connection::open(&forged_usage_total).expect("create forged-total SQLite");
        create_real_events_usage_table(&conn, source);
        conn.execute_batch(
            "DROP VIEW model_usage;
             DROP VIEW usage_total;
             CREATE VIEW usage_total AS SELECT * FROM events;
             CREATE VIEW model_usage AS
              SELECT *,id AS rowid FROM usage_total;",
        )
        .expect("replace usage_total with forged view");
        drop(conn);
        check(
            source,
            &forged_usage_total,
            &[source, "usage_total", "known"],
        );

        let virtual_events = dir.join(format!("{source}-virtual-events.sqlite"));
        let conn = Connection::open(&virtual_events).expect("create virtual-events SQLite");
        let virtual_ok = conn
            .execute_batch(
                "CREATE VIRTUAL TABLE events USING fts5(
                    id, file, event_key, session_id, started_at, model_id, input_tokens,
                    output_tokens, cache_read_input_tokens, cache_creation_input_tokens,
                    reasoning_tokens, computed_total_tokens, requests, legacy, cwd, project_key
                 );",
            )
            .is_ok();
        drop(conn);
        assert!(
            virtual_ok,
            "bundled SQLite should provide FTS5 for virtual-table rejection"
        );
        check(source, &virtual_events, &[source, "ordinary table"]);
    }

    std::fs::remove_dir_all(&dir).expect("remove events structure dir");
}

#[test]
fn usage_gemini_dedupes_jsonl_then_file_globally_before_time_bounds() {
    let dir = temp_test_dir("usage-gemini-dedupe");
    let db = dir.join("gemini-usage.sqlite");
    let conn = Connection::open(&db).expect("create Gemini dedupe SQLite");
    create_real_events_usage_table(&conn, "gemini");
    let day1 = 1710072000000_i64;
    let day2 = 1710158400000_i64;
    for row in [
        EventsRow {
            file: "z-choice.jsonl",
            event_key: "k-jsonl",
            session_id: "s1",
            started_at: day1,
            model_id: "gpt-codex",
            input_tokens: 100,
            output_tokens: 10,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 110,
            requests: 7,
            legacy: 0,
        },
        EventsRow {
            file: "a-choice.json",
            event_key: "k-jsonl",
            session_id: "s1",
            started_at: day2,
            model_id: "unknown-model",
            input_tokens: 999,
            output_tokens: 999,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 1998,
            requests: 1,
            legacy: 0,
        },
        EventsRow {
            file: "z-upper.JSONL",
            event_key: "k-upper",
            session_id: "s2",
            started_at: day1,
            model_id: "gpt-codex",
            input_tokens: 50,
            output_tokens: 5,
            cache_read_tokens: 10,
            cache_write_tokens: 0,
            reasoning_tokens: 3,
            computed_total_tokens: 55,
            requests: 4,
            legacy: 0,
        },
        EventsRow {
            file: "a-upper.json",
            event_key: "k-upper",
            session_id: "s2",
            started_at: day2,
            model_id: "unknown-model",
            input_tokens: 888,
            output_tokens: 88,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 976,
            requests: 1,
            legacy: 0,
        },
        EventsRow {
            file: "z-replica.json",
            event_key: "k-file",
            session_id: "s3",
            started_at: day2,
            model_id: "gpt-codex",
            input_tokens: 1000,
            output_tokens: 100,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 1100,
            requests: 5,
            legacy: 0,
        },
        EventsRow {
            file: "a-replica.json",
            event_key: "k-file",
            session_id: "s3",
            started_at: day1,
            model_id: "gpt-codex",
            input_tokens: 200,
            output_tokens: 20,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 220,
            requests: 3,
            legacy: 0,
        },
    ] {
        insert_events_row(&conn, "gemini", &row);
    }
    drop(conn);
    let db_arg = db.to_string_lossy().into_owned();

    let full = stdout_json(&run(
        &["usage", "--source", "gemini", "--db", &db_arg],
        None,
    ));
    assert_eq!(full["records"], 3, "one row per deduplicated event_key");
    assert_eq!(full["total_tokens"], 385);
    assert_eq!(full["input_tokens"], 350);
    assert_eq!(full["output_tokens"], 35);
    assert_eq!(full["cache_read_tokens"], 10);
    assert_eq!(full["cache_write_tokens"], 0);
    assert_eq!(full["total"], Value::Null);

    let day1_only = stdout_json(&run(
        &[
            "usage",
            "--source",
            "gemini",
            "--db",
            &db_arg,
            "--from-ms",
            "1710072000000",
            "--to-ms",
            "1710158400000",
        ],
        None,
    ));
    assert_eq!(day1_only["records"], 3);
    assert_eq!(day1_only["total_tokens"], 385);

    let day2_only = stdout_json(&run(
        &[
            "usage",
            "--source",
            "gemini",
            "--db",
            &db_arg,
            "--from-ms",
            "1710158400000",
            "--to-ms",
            "1710244800000",
            "--by-model",
            "--by-day",
        ],
        None,
    ));
    assert_eq!(
        day2_only["records"], 0,
        "copies are not selected after dedupe"
    );
    assert_eq!(day2_only["total_tokens"], 0);
    assert_eq!(day2_only["models"], serde_json::json!([]));
    assert_eq!(day2_only["days"], serde_json::json!([]));

    std::fs::remove_dir_all(&dir).expect("remove Gemini dedupe dir");
}

#[cfg(unix)]
#[test]
fn usage_gemini_groups_bounds_pricing_parts_and_imported_tokens() {
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-gemini-groups");
    let db = dir.join("gemini-usage.sqlite");
    let conn = Connection::open(&db).expect("create Gemini grouped SQLite");
    create_real_events_usage_table(&conn, "gemini");
    insert_events_row(
        &conn,
        "gemini",
        &EventsRow {
            file: "owner-a.jsonl",
            event_key: "g1",
            session_id: "owner-a",
            started_at: 1710072000000,
            model_id: "gpt-codex",
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_tokens: 300,
            cache_write_tokens: 77,
            reasoning_tokens: 50,
            computed_total_tokens: 1200,
            requests: 5,
            legacy: 9,
        },
    );
    insert_events_row(
        &conn,
        "gemini",
        &EventsRow {
            file: "a-copy.json",
            event_key: "g1",
            session_id: "other",
            started_at: 1710158400000,
            model_id: "unknown-model",
            input_tokens: 999,
            output_tokens: 999,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 1998,
            requests: 99,
            legacy: 0,
        },
    );
    insert_events_row(
        &conn,
        "gemini",
        &EventsRow {
            file: "owner-b.jsonl",
            event_key: "g2",
            session_id: "owner-b",
            started_at: 1710158400000,
            model_id: "free-synthetic",
            input_tokens: 40,
            output_tokens: 5,
            cache_read_tokens: 10,
            cache_write_tokens: 0,
            reasoning_tokens: 3,
            computed_total_tokens: 45,
            requests: 2,
            legacy: 0,
        },
    );
    drop(conn);
    let db_arg = db.to_string_lossy().into_owned();
    let parts = [0.0014, 0.00015, 0.0, 0.002];
    let cny_parts = [0.01008, 0.00108, 0.0, 0.0144];
    let first = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 1200,
        input: 1000,
        output: 200,
        read: 300,
        write: 0,
        total: Some(0.00355),
        parts,
        cny_total: Some(0.02556),
        cny_parts,
    };
    let second = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 45,
        input: 40,
        output: 5,
        read: 10,
        write: 0,
        total: Some(0.0),
        parts: [0.0; 4],
        cny_total: Some(0.0),
        cny_parts: [0.0; 4],
    };
    assert_grouped_case(
        "gemini",
        &db_arg,
        &pricing,
        ScopeExpect {
            records: 2,
            priced: 2,
            unpriced: 0,
            total_tokens: 1245,
            input: 1040,
            output: 205,
            read: 310,
            write: 0,
            total: Some(0.00355),
            parts,
            cny_total: Some(0.02556),
            cny_parts,
        },
        &[
            ("gpt-codex", first, Some(1.0)),
            ("free-synthetic", second, Some(0.0)),
        ],
        &[("2024-03-10", first), ("2024-03-11", second)],
    );

    std::fs::remove_dir_all(&dir).expect("remove Gemini grouped dir");
}

#[test]
fn usage_copilot_dedupes_owner_and_file_globally_before_legacy_and_time_filters() {
    let dir = temp_test_dir("usage-copilot-dedupe");
    let db = dir.join("copilot.sqlite");
    let conn = Connection::open(&db).expect("create Copilot dedupe SQLite");
    create_real_copilot_usage_table(&conn);
    let day1 = 1710072000000_i64;
    let day2 = 1710158400000_i64;
    for row in [
        EventsRow {
            file: "z-owner",
            event_key: "k-owner",
            session_id: "z-owner",
            started_at: day1,
            model_id: "gpt-codex",
            input_tokens: 100,
            output_tokens: 10,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 110,
            requests: 3,
            legacy: 0,
        },
        EventsRow {
            file: "a-copy",
            event_key: "k-owner",
            session_id: "other",
            started_at: day2,
            model_id: "unknown-model",
            input_tokens: 999,
            output_tokens: 999,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 1998,
            requests: 99,
            legacy: 0,
        },
        EventsRow {
            file: "z-replica",
            event_key: "k-lex",
            session_id: "other",
            started_at: day2,
            model_id: "gpt-codex",
            input_tokens: 1000,
            output_tokens: 100,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 1100,
            requests: 4,
            legacy: 0,
        },
        EventsRow {
            file: "a-replica",
            event_key: "k-lex",
            session_id: "other",
            started_at: day1,
            model_id: "gpt-codex",
            input_tokens: 200,
            output_tokens: 20,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 220,
            requests: 5,
            legacy: 0,
        },
        EventsRow {
            file: "legacy-owner",
            event_key: "k-legacy",
            session_id: "legacy-owner",
            started_at: day1,
            model_id: "gpt-codex",
            input_tokens: 300,
            output_tokens: 30,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 330,
            requests: 1,
            legacy: 1,
        },
        EventsRow {
            file: "a-legacy-copy",
            event_key: "k-legacy",
            session_id: "other",
            started_at: day2,
            model_id: "gpt-codex",
            input_tokens: 400,
            output_tokens: 40,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 440,
            requests: 1,
            legacy: 0,
        },
    ] {
        insert_copilot_row(&conn, &row);
    }
    drop(conn);
    let db_arg = db.to_string_lossy().into_owned();

    let full = stdout_json(&run(
        &["usage", "--source", "copilot", "--db", &db_arg],
        None,
    ));
    assert_eq!(full["records"], 2, "owner/file dedupe once per event_key");
    assert_eq!(full["total_tokens"], 330, "legacy owner shadows its copy");
    assert_eq!(full["input_tokens"], 300);
    assert_eq!(full["output_tokens"], 30);
    assert_eq!(full["cache_read_tokens"], 0);
    assert_eq!(full["cache_write_tokens"], 0);
    assert_eq!(full["total"], Value::Null);

    let day1_only = stdout_json(&run(
        &[
            "usage",
            "--source",
            "copilot",
            "--db",
            &db_arg,
            "--from-ms",
            "1710072000000",
            "--to-ms",
            "1710158400000",
        ],
        None,
    ));
    assert_eq!(day1_only["records"], 2);
    assert_eq!(day1_only["total_tokens"], 330);

    let day2_only = stdout_json(&run(
        &[
            "usage",
            "--source",
            "copilot",
            "--db",
            &db_arg,
            "--from-ms",
            "1710158400000",
            "--to-ms",
            "1710244800000",
            "--by-model",
            "--by-day",
        ],
        None,
    ));
    assert_eq!(
        day2_only["records"], 0,
        "replicas are not selected after dedupe"
    );
    assert_eq!(day2_only["total_tokens"], 0);
    assert_eq!(day2_only["models"], serde_json::json!([]));
    assert_eq!(day2_only["days"], serde_json::json!([]));

    std::fs::remove_dir_all(&dir).expect("remove Copilot dedupe dir");
}

#[cfg(unix)]
#[test]
fn usage_copilot_groups_bounds_pricing_parts_and_zero_price() {
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-copilot-groups");
    let db = dir.join("copilot.sqlite");
    let conn = Connection::open(&db).expect("create Copilot grouped SQLite");
    create_real_copilot_usage_table(&conn);
    insert_copilot_row(
        &conn,
        &EventsRow {
            file: "owner-a",
            event_key: "k1",
            session_id: "owner-a",
            started_at: 1710072000000,
            model_id: "gpt-codex",
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_tokens: 300,
            cache_write_tokens: 100,
            reasoning_tokens: 50,
            computed_total_tokens: 1200,
            requests: 4,
            legacy: 0,
        },
    );
    insert_copilot_row(
        &conn,
        &EventsRow {
            file: "replica-a",
            event_key: "k1",
            session_id: "other",
            started_at: 1710158400000,
            model_id: "unknown-model",
            input_tokens: 999,
            output_tokens: 999,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 1998,
            requests: 99,
            legacy: 0,
        },
    );
    insert_copilot_row(
        &conn,
        &EventsRow {
            file: "owner-b",
            event_key: "k2",
            session_id: "owner-b",
            started_at: 1710158400000,
            model_id: "free-synthetic",
            input_tokens: 40,
            output_tokens: 5,
            cache_read_tokens: 10,
            cache_write_tokens: 5,
            reasoning_tokens: 3,
            computed_total_tokens: 45,
            requests: 2,
            legacy: 0,
        },
    );
    drop(conn);
    let db_arg = db.to_string_lossy().into_owned();
    let parts = [0.0012, 0.00015, 0.0002, 0.002];
    let cny_parts = [0.00864, 0.00108, 0.00144, 0.0144];
    let first = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 1200,
        input: 1000,
        output: 200,
        read: 300,
        write: 100,
        total: Some(0.00355),
        parts,
        cny_total: Some(0.02556),
        cny_parts,
    };
    let second = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 45,
        input: 40,
        output: 5,
        read: 10,
        write: 5,
        total: Some(0.0),
        parts: [0.0; 4],
        cny_total: Some(0.0),
        cny_parts: [0.0; 4],
    };
    assert_grouped_case(
        "copilot",
        &db_arg,
        &pricing,
        ScopeExpect {
            records: 2,
            priced: 2,
            unpriced: 0,
            total_tokens: 1245,
            input: 1040,
            output: 205,
            read: 310,
            write: 105,
            total: Some(0.00355),
            parts,
            cny_total: Some(0.02556),
            cny_parts,
        },
        &[
            ("gpt-codex", first, Some(1.0)),
            ("free-synthetic", second, Some(0.0)),
        ],
        &[("2024-03-10", first), ("2024-03-11", second)],
    );

    std::fs::remove_dir_all(&dir).expect("remove Copilot grouped dir");
}

#[test]
fn usage_zcode_requires_main_indexes_and_rejects_mirror_and_old_structures() {
    let dir = temp_test_dir("usage-zcode-structure");
    let check = |db: &Path, needles: &[&str]| {
        let arg = db.to_string_lossy().into_owned();
        let output = run(&["usage", "--source", "zcode", "--db", &arg], None);
        assert_failed_clean(&output, needles);
    };

    let mirror = dir.join("db.sqlite");
    let conn = Connection::open(&mirror).expect("create zcode_sessions-like mirror");
    conn.execute_batch(
        "CREATE TABLE model_usage (
            session_id TEXT, seq INTEGER, started_at INTEGER, model_id TEXT,
            input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER,
            cache_creation_input_tokens INTEGER, reasoning_tokens INTEGER,
            computed_total_tokens INTEGER,
            PRIMARY KEY(session_id, seq)
        );
        CREATE INDEX idx_zs_mu_session ON model_usage(session_id);
        CREATE INDEX idx_zs_mu_time ON model_usage(started_at);",
    )
    .expect("create mirror schema");
    drop(conn);
    check(&mirror, &["zcode", "zcode_sessions", "mirror"]);

    let missing = dir.join("zcode-missing-table.sqlite");
    Connection::open(&missing)
        .expect("create missing-table SQLite")
        .execute_batch("CREATE TABLE other (id INTEGER)")
        .expect("create unrelated table");
    check(&missing, &["zcode", "model_usage"]);

    let view = dir.join("zcode-model-usage-view.sqlite");
    Connection::open(&view)
        .expect("create view SQLite")
        .execute_batch(
            "CREATE TABLE backing (id TEXT PRIMARY KEY, started_at INTEGER, model_id TEXT);
             CREATE VIEW model_usage AS SELECT * FROM backing;",
        )
        .expect("create model_usage view");
    check(&view, &["zcode", "model_usage"]);

    let virtual_table = dir.join("zcode-model-usage-virtual.sqlite");
    let conn = Connection::open(&virtual_table).expect("create virtual SQLite");
    let virtual_ok = conn
        .execute_batch(
            "CREATE VIRTUAL TABLE model_usage USING fts5(
                id, session_id, turn_id, started_at, model_id, input_tokens, output_tokens,
                cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens
             );",
        )
        .is_ok();
    assert!(
        virtual_ok,
        "bundled SQLite should provide FTS5 for virtual-table rejection"
    );
    drop(conn);
    check(&virtual_table, &["zcode", "model_usage", "ordinary"]);

    let unmarked = dir.join("zcode-unmarked-table.sqlite");
    let conn = Connection::open(&unmarked).expect("create unmarked SQLite");
    conn.execute_batch(
        "CREATE TABLE model_usage (
            id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT,
            started_at INTEGER, model_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
            computed_total_tokens INTEGER
        );",
    )
    .expect("create unmarked model_usage");
    drop(conn);
    check(
        &unmarked,
        &["zcode", "model_usage_started_model_idx", "mirror"],
    );

    let missing_index = dir.join("zcode-missing-turn-index.sqlite");
    let conn = Connection::open(&missing_index).expect("create missing-index SQLite");
    create_real_zcode_usage_table(&conn);
    conn.execute_batch("DROP INDEX model_usage_session_turn_idx;")
        .expect("drop turn index");
    drop(conn);
    check(
        &missing_index,
        &["zcode", "model_usage_session_turn_idx", "required"],
    );

    for (tag, index_name, columns) in [
        (
            "bad-started-order",
            "model_usage_started_model_idx",
            "model_id, started_at",
        ),
        (
            "bad-turn-order",
            "model_usage_session_turn_idx",
            "turn_id, session_id",
        ),
    ] {
        let db = dir.join(format!("zcode-{tag}.sqlite"));
        let conn = Connection::open(&db).expect("create wrong-order SQLite");
        create_real_zcode_usage_table(&conn);
        conn.execute_batch(&format!(
            "DROP INDEX {index_name};
             CREATE INDEX {index_name} ON model_usage({columns});"
        ))
        .expect("recreate wrong-order index");
        drop(conn);
        check(&db, &[index_name, "prefix"]);
    }

    let prefixed = dir.join("zcode-prefix-extra-columns.sqlite");
    let conn = Connection::open(&prefixed).expect("create prefix-compatible SQLite");
    create_real_zcode_usage_table(&conn);
    conn.execute_batch(
        "DROP INDEX model_usage_started_model_idx;
         DROP INDEX model_usage_session_turn_idx;
         CREATE INDEX model_usage_started_model_idx
            ON model_usage(started_at, model_id, session_id);
         CREATE INDEX model_usage_session_turn_idx
            ON model_usage(session_id, turn_id, started_at);",
    )
    .expect("recreate prefix-compatible indexes");
    insert_zcode_row(
        &conn,
        &ZcodeRow {
            id: "prefix-row",
            session_id: "prefix-session",
            turn_id: "prefix-turn",
            started_at: 1710072000000,
            model_id: "gpt-codex",
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 15,
            retry_count: 2,
        },
    );
    drop(conn);
    let prefixed_arg = prefixed.to_string_lossy().into_owned();
    let prefixed_out = stdout_json(&run(
        &["usage", "--source", "zcode", "--db", &prefixed_arg],
        None,
    ));
    assert_eq!(prefixed_out["source"], "zcode");
    assert_eq!(prefixed_out["records"], 1);
    assert_eq!(prefixed_out["total_tokens"], 15);

    for index_name in [
        "model_usage_started_model_idx",
        "model_usage_session_turn_idx",
    ] {
        let db = dir.join(format!("zcode-wrong-owner-{index_name}.sqlite"));
        let conn = Connection::open(&db).expect("create wrong-owner SQLite");
        create_real_zcode_usage_table(&conn);
        conn.execute_batch(&format!(
            "DROP INDEX {index_name};
             CREATE TABLE other (id INTEGER);
             CREATE INDEX {index_name} ON other(id);"
        ))
        .expect("move main index to another table");
        drop(conn);
        check(&db, &[index_name, "belong"]);

        let db = dir.join(format!("zcode-partial-{index_name}.sqlite"));
        let conn = Connection::open(&db).expect("create partial-index SQLite");
        create_real_zcode_usage_table(&conn);
        conn.execute_batch(&format!(
            "DROP INDEX {index_name};
             CREATE INDEX {index_name} ON model_usage(started_at, model_id)
             WHERE started_at IS NOT NULL;"
        ))
        .expect("make main index partial");
        drop(conn);
        check(&db, &[index_name, "non-partial"]);
    }

    let conflict = dir.join("zcode-conflicting-index.sqlite");
    let conn = Connection::open(&conflict).expect("create index-conflict SQLite");
    create_real_zcode_usage_table(&conn);
    conn.execute_batch("CREATE INDEX idx_codex_model_usage_started ON model_usage(started_at);")
        .expect("add conflicting codex marker");
    drop(conn);
    check(
        &conflict,
        &["conflicting source index markers", "zcode", "codex"],
    );

    let column_conflict = dir.join("zcode-conflicting-column.sqlite");
    let conn = Connection::open(&column_conflict).expect("create column-conflict SQLite");
    create_real_zcode_usage_table(&conn);
    conn.execute_batch("ALTER TABLE model_usage ADD COLUMN dedupe_key TEXT;")
        .expect("add conflicting column marker");
    drop(conn);
    check(
        &column_conflict,
        &[
            "zcode",
            "conflicting imported-source column marker",
            "dedupe_key",
        ],
    );

    let old_missing = dir.join("zcode-old-missing-key.sqlite");
    let conn = Connection::open(&old_missing).expect("create old-missing SQLite");
    create_zcode_usage_table_with_columns(
        &conn,
        "session_id TEXT, turn_id TEXT, started_at INTEGER, model_id TEXT,
         input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER,
         computed_total_tokens INTEGER",
    );
    drop(conn);
    check(
        &old_missing,
        &[
            "zcode",
            "missing required column",
            "cache_creation_input_tokens",
        ],
    );

    std::fs::remove_dir_all(&dir).expect("remove ZCode structure dir");
}

#[cfg(unix)]
#[test]
fn usage_zcode_old_columns_are_compatible_and_path_is_not_evidence() {
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-zcode-old-columns");
    let db = dir.join("zcode_sessions.sqlite");
    let conn = Connection::open(&db).expect("create old-column ZCode SQLite");
    create_zcode_usage_table_with_columns(
        &conn,
        "session_id TEXT, turn_id TEXT, started_at INTEGER, model_id TEXT,
         input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER,
         cache_creation_input_tokens INTEGER, computed_total_tokens INTEGER",
    );
    conn.execute(
        "INSERT INTO model_usage VALUES
            ('old-session', 'old-turn', 1710072000000, 'gpt-codex', 1000, 200, 300, 100, 1300)",
        [],
    )
    .expect("insert old-column ZCode row");
    drop(conn);
    let db_arg = db.to_string_lossy().into_owned();
    let json = stdout_json(&run(
        &[
            "usage",
            "--source",
            "zcode",
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
            "--fx",
            "7.2",
        ],
        None,
    ));
    assert_eq!(json["source"], "zcode");
    assert_eq!(json["records"], 1);
    assert_eq!(json["total_tokens"], 1300);
    assert_eq!(json["input_tokens"], 1100);
    assert_eq!(json["output_tokens"], 200);
    assert_eq!(json["cache_read_tokens"], 300);
    assert_eq!(json["cache_write_tokens"], 100);
    assert_close(json["total"].as_f64().unwrap(), 0.00355);
    assert_close(json["parts"]["non_cache_input"].as_f64().unwrap(), 0.0012);
    assert_close(json["parts"]["cache_read"].as_f64().unwrap(), 0.00015);
    assert_close(json["parts"]["cache_write"].as_f64().unwrap(), 0.0002);
    assert_close(json["parts"]["output"].as_f64().unwrap(), 0.002);
    assert_close(json["cny"]["total"].as_f64().unwrap(), 0.02556);
    assert!(json.get("models").is_none());
    let raw = json.to_string();
    assert!(!raw.contains("old-session"));
    assert!(!raw.contains("old-turn"));
    assert!(!raw.contains("gpt-codex"));
    assert!(!raw.contains("zcode_sessions"));

    std::fs::remove_dir_all(&dir).expect("remove ZCode old-column dir");
}

#[cfg(unix)]
#[test]
fn usage_zcode_groups_bounds_pricing_parts_and_cache_rules() {
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-zcode-groups");
    let db = dir.join("zcode-main.sqlite");
    let conn = Connection::open(&db).expect("create grouped ZCode SQLite");
    create_real_zcode_usage_table(&conn);
    let day1 = 1710072000000;
    let day2 = 1710158400000;
    for row in [
        ZcodeRow {
            id: "row-1",
            session_id: "session-1",
            turn_id: "turn-1",
            started_at: day1,
            model_id: "gpt-codex",
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_tokens: 300,
            cache_write_tokens: 100,
            reasoning_tokens: 50,
            computed_total_tokens: 1300,
            retry_count: 4,
        },
        ZcodeRow {
            id: "row-2",
            session_id: "session-2",
            turn_id: "turn-2",
            started_at: day2,
            model_id: "free-synthetic",
            input_tokens: 40,
            output_tokens: 5,
            cache_read_tokens: 10,
            cache_write_tokens: 5,
            reasoning_tokens: 3,
            computed_total_tokens: 45,
            retry_count: 2,
        },
        ZcodeRow {
            id: "row-3",
            session_id: "session-3",
            turn_id: "turn-3",
            started_at: day2,
            model_id: "unknown-model",
            input_tokens: 20,
            output_tokens: 10,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 30,
            retry_count: 1,
        },
    ] {
        insert_zcode_row(&conn, &row);
    }
    drop(conn);
    let db_arg = db.to_string_lossy().into_owned();
    let parts = [0.0012, 0.00015, 0.0002, 0.002];
    let cny_parts = [0.00864, 0.00108, 0.00144, 0.0144];
    let known = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 1300,
        input: 1100,
        output: 200,
        read: 300,
        write: 100,
        total: Some(0.00355),
        parts,
        cny_total: Some(0.02556),
        cny_parts,
    };
    let free = ScopeExpect {
        records: 1,
        priced: 1,
        unpriced: 0,
        total_tokens: 45,
        input: 45,
        output: 5,
        read: 10,
        write: 5,
        total: Some(0.0),
        parts: [0.0; 4],
        cny_total: Some(0.0),
        cny_parts: [0.0; 4],
    };
    let unknown = ScopeExpect {
        records: 1,
        priced: 0,
        unpriced: 1,
        total_tokens: 30,
        input: 20,
        output: 10,
        read: 0,
        write: 0,
        total: None,
        parts: [0.0; 4],
        cny_total: None,
        cny_parts: [0.0; 4],
    };
    let day2_scope = ScopeExpect {
        records: 2,
        priced: 1,
        unpriced: 1,
        total_tokens: 75,
        input: 65,
        output: 15,
        read: 10,
        write: 5,
        total: Some(0.0),
        parts: [0.0; 4],
        cny_total: Some(0.0),
        cny_parts: [0.0; 4],
    };
    assert_grouped_case(
        "zcode",
        &db_arg,
        &pricing,
        ScopeExpect {
            records: 3,
            priced: 2,
            unpriced: 1,
            total_tokens: 1375,
            input: 1165,
            output: 215,
            read: 310,
            write: 105,
            total: Some(0.00355),
            parts,
            cny_total: Some(0.02556),
            cny_parts,
        },
        &[
            ("gpt-codex", known, Some(1.0)),
            ("free-synthetic", free, Some(0.0)),
            ("unknown-model", unknown, None),
        ],
        &[("2024-03-10", known), ("2024-03-11", day2_scope)],
    );

    std::fs::remove_dir_all(&dir).expect("remove ZCode grouped dir");
}

#[test]
fn usage_negative_counters_are_normalized_before_pricing_and_huge_counters_fail() {
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-counters");
    let db = dir.join("negative.sqlite");
    let conn = Connection::open(&db).expect("create negative SQLite");
    create_usage_table(&conn, "codex");
    conn.execute(
        "INSERT INTO model_usage (started_at, model_id, input_tokens, output_tokens,
            cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens)
         VALUES (1000, 'gpt-codex', 100, -100, -400, -50, -10)",
        [],
    )
    .expect("insert negative row");
    drop(conn);
    let db_arg = db.to_string_lossy().into_owned();
    let output = stdout_json(&run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
        ],
        None,
    ));
    assert_eq!(output["records"], 1);
    assert_eq!(output["priced_records"], 1);
    assert_eq!(output["unpriced_records"], 0);
    assert_eq!(output["total_tokens"], 100);
    assert_eq!(output["input_tokens"], 100);
    assert_eq!(output["output_tokens"], 0);
    assert_eq!(output["cache_read_tokens"], 0);
    assert_eq!(output["cache_write_tokens"], 0);
    assert_close(output["total"].as_f64().unwrap(), 0.0002);
    assert_close(output["parts"]["non_cache_input"].as_f64().unwrap(), 0.0002);
    assert_eq!(output["parts"]["cache_read"], 0.0);
    assert_eq!(output["parts"]["cache_write"], 0.0);
    assert_eq!(output["parts"]["output"], 0.0);
    let grouped = stdout_json(&run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
            "--by-model",
        ],
        None,
    ));
    assert_eq!(grouped["models"].as_array().unwrap().len(), 1);
    let group = &grouped["models"][0];
    assert_eq!(group["model_id"], "gpt-codex");
    assert_eq!(group["total_tokens"], 100);
    assert_eq!(group["output_tokens"], 0);
    assert_eq!(group["cache_read_tokens"], 0);
    assert_eq!(group["cache_write_tokens"], 0);
    assert_close(group["total"].as_f64().unwrap(), 0.0002);
    assert_close(group["cost_share"].as_f64().unwrap(), 1.0);
    assert_eq!(group["parts"]["cache_read"], 0.0);
    assert_eq!(group["parts"]["cache_write"], 0.0);
    assert_eq!(group["parts"]["output"], 0.0);

    let huge_db = dir.join("huge.sqlite");
    let conn = Connection::open(&huge_db).expect("create huge SQLite");
    create_usage_table(&conn, "codex");
    conn.execute(
        "INSERT INTO model_usage (started_at, model_id, input_tokens, output_tokens,
            cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens)
         VALUES (1000, 'gpt-codex', 9223372036854775807, 0, 0, 0, 0)",
        [],
    )
    .expect("insert huge row");
    drop(conn);
    let huge_arg = huge_db.to_string_lossy().into_owned();
    let output = run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &huge_arg,
            "--pricing",
            &pricing,
        ],
        None,
    );
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("supported cost safety range"));
    assert!(!stderr.contains("9223372036854775807"));
    assert!(!stderr.contains("panicked"));
    std::fs::remove_dir_all(&dir).expect("remove counters dir");
}

#[test]
fn usage_by_model_respects_time_bounds_empty_ranges_and_missing_pricing() {
    let usage_fixture = load_usage_fixture();
    let codex = &usage_fixture.cases[0];
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-by-model-bounds");
    let db = dir.join("codex.sqlite");
    let conn = Connection::open(&db).expect("create by-model bounds SQLite");
    create_usage_table(&conn, "codex");
    insert_usage_rows(&conn, &codex.rows);
    drop(conn);
    let db_arg = db.to_string_lossy().into_owned();

    let free_only = stdout_json(&run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
            "--fx",
            "7.2",
            "--from-ms",
            "2000",
            "--to-ms",
            "3000",
            "--by-model",
        ],
        None,
    ));
    assert_eq!(free_only["records"], 1);
    assert_eq!(free_only["total"], 0.0);
    assert_eq!(free_only["models"].as_array().unwrap().len(), 1);
    let group = &free_only["models"][0];
    assert_eq!(group["model_id"], "free-model");
    assert_eq!(group["records"], 1);
    assert_eq!(group["priced_records"], 1);
    assert_eq!(group["total_tokens"], 500);
    assert_eq!(group["input_tokens"], 500);
    assert_eq!(group["total"], 0.0);
    assert_eq!(group["cny"]["total"], 0.0);
    assert!(
        group["cost_share"].is_null(),
        "zero denominator is null, not zero"
    );

    let unknown_only = stdout_json(&run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
            "--from-ms",
            "3000",
            "--by-model",
        ],
        None,
    ));
    assert_eq!(unknown_only["records"], 1);
    assert!(unknown_only["total"].is_null());
    let group = &unknown_only["models"][0];
    assert_eq!(group["model_id"], "unknown-model");
    assert_eq!(group["priced_records"], 0);
    assert_eq!(group["unpriced_records"], 1);
    assert!(group["total"].is_null());
    assert!(group["parts"].is_null());
    assert!(group["cost_share"].is_null());
    assert!(group.get("cny").is_none());

    let empty = stdout_json(&run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
            "--from-ms",
            "2000",
            "--to-ms",
            "2000",
            "--by-model",
        ],
        None,
    ));
    assert_eq!(empty["records"], 0);
    assert_eq!(empty["models"], serde_json::json!([]));
    assert!(empty["total"].is_null());

    let no_pricing = stdout_json(&run(
        &["usage", "--source", "codex", "--db", &db_arg, "--by-model"],
        None,
    ));
    assert_eq!(no_pricing["records"], 3);
    assert_eq!(no_pricing["priced_records"], 0);
    assert_eq!(no_pricing["total"], Value::Null);
    let groups = no_pricing["models"].as_array().unwrap();
    assert_eq!(groups.len(), 3);
    assert_eq!(groups[0]["model_id"], "gpt-codex");
    assert_eq!(groups[1]["model_id"], "free-model");
    assert_eq!(groups[2]["model_id"], "unknown-model");
    for group in groups {
        assert_eq!(group["priced_records"], 0);
        assert_eq!(group["unpriced_records"], 1);
        assert!(group["total"].is_null());
        assert!(group["parts"].is_null());
        assert!(group["cost_share"].is_null());
        assert!(group.get("cny").is_none());
    }

    let duplicate = run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--by-model",
            "--by-model",
        ],
        None,
    );
    assert!(!duplicate.status.success());
    assert!(duplicate.stdout.is_empty());
    std::fs::remove_dir_all(&dir).expect("remove by-model bounds dir");
}

#[test]
fn usage_by_model_legacy_empty_ids_keep_raw_groups_and_stable_tie_order() {
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-by-model-legacy");
    let db = dir.join("legacy-empty-models.sqlite");
    let conn = Connection::open(&db).expect("create legacy empty-model SQLite");
    conn.execute_batch(
        "CREATE TABLE model_usage (
            started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
            input_tokens INTEGER, output_tokens INTEGER,
            cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
            reasoning_tokens INTEGER, computed_total_tokens INTEGER
        );
        INSERT INTO model_usage VALUES
            (1000, NULL, 'codex', 100, 0, 0, 0, 0, 100),
            (2000, '', 'codex', 50, 0, 0, 0, 0, 50),
            (3000, 'GPT-CODEX', 'codex', 1000, 200, 800, 100, 0, 1300),
            (4000, 'gpt-codex', 'codex', 1000, 200, 800, 100, 0, 1300);",
    )
    .expect("create legacy empty-model rows");
    drop(conn);
    let db_arg = db.to_string_lossy().into_owned();
    let output = run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &db_arg,
            "--pricing",
            &pricing,
            "--by-model",
        ],
        None,
    );
    let result = stdout_json(&output);
    assert_eq!(result["records"], 4);
    assert_eq!(result["priced_records"], 2);
    assert_eq!(result["unpriced_records"], 2);
    assert_eq!(result["total_tokens"], 2750);
    assert_eq!(result["input_tokens"], 2350);
    assert_eq!(result["output_tokens"], 400);
    assert_eq!(result["cache_read_tokens"], 1600);
    assert_eq!(result["cache_write_tokens"], 200);
    assert_close(result["total"].as_f64().unwrap(), 0.0056);
    let groups = result["models"].as_array().unwrap();
    let ids: Vec<&str> = groups
        .iter()
        .map(|group| group["model_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["GPT-CODEX", "gpt-codex", ""]);
    for group in &groups[..2] {
        assert_eq!(group["records"], 1);
        assert_eq!(group["priced_records"], 1);
        assert_eq!(group["unpriced_records"], 0);
        assert_eq!(group["total_tokens"], 1300);
        assert_eq!(group["input_tokens"], 1100);
        assert_eq!(group["output_tokens"], 200);
        assert_eq!(group["cache_read_tokens"], 800);
        assert_eq!(group["cache_write_tokens"], 100);
        assert_close(group["total"].as_f64().unwrap(), 0.0028);
        assert_close(group["cost_share"].as_f64().unwrap(), 0.5);
        assert!(group.get("cny").is_none());
    }
    let unlabeled = &groups[2];
    assert_eq!(unlabeled["records"], 2);
    assert_eq!(unlabeled["priced_records"], 0);
    assert_eq!(unlabeled["unpriced_records"], 2);
    assert_eq!(unlabeled["total_tokens"], 150);
    assert_eq!(unlabeled["input_tokens"], 150);
    assert!(unlabeled["total"].is_null());
    assert!(unlabeled["parts"].is_null());
    assert!(unlabeled["cost_share"].is_null());
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(!text.contains(&db_arg));
    assert!(!text.contains("session"));
    std::fs::remove_dir_all(&dir).expect("remove by-model legacy dir");
}

#[cfg(unix)]
#[test]
fn usage_by_day_groups_both_sources_and_composes_independently_with_by_model() {
    let usage_fixture = load_usage_fixture();
    let pricing = fixture("pricing.json");
    let fx = usage_fixture.fx_rate.to_string();
    let day_ms = [1_709_985_600_000_i64, 1_710_072_000_000, 1_710_158_400_000];
    let day_names = ["2024-03-09", "2024-03-10", "2024-03-11"];
    let schedules: [(usize, Vec<(usize, usize)>); 2] = [
        (0, vec![(0, 1), (1, 0), (2, 2)]),
        (1, vec![(0, 1), (1, 1), (2, 0), (3, 2)]),
    ];
    for (case_index, row_to_day) in schedules {
        let case = &usage_fixture.cases[case_index];
        let mut rows = case.rows.clone();
        for (row_index, day_index) in row_to_day {
            rows[row_index].started_at = day_ms[day_index] + row_index as i64;
        }
        let day_models = if case_index == 0 {
            ["free-model", "gpt-codex", "unknown-model"]
        } else {
            ["free-model", "claude-sonnet", "unknown-model"]
        };
        let expected_days: Vec<Value> = day_names
            .iter()
            .zip(day_models)
            .map(|(date, model_id)| expected_day_group(&case.expected_models, model_id, date))
            .collect();
        let dir = temp_test_dir(&format!("usage-by-day-{}", case.source));
        let db = dir.join("usage.sqlite");
        let conn = Connection::open(&db).expect("create daily fixture SQLite");
        create_usage_table(&conn, &case.source);
        insert_usage_rows(&conn, &rows);
        drop(conn);
        let db_arg = db.to_string_lossy().into_owned();

        let day_only_output = run_with_env(
            &[
                "usage",
                "--source",
                &case.source,
                "--db",
                &db_arg,
                "--pricing",
                &pricing,
                "--fx",
                &fx,
                "--by-day",
            ],
            &[("TZ", "UTC")],
        );
        let day_only = stdout_json(&day_only_output);
        assert_value_close(&day_only, &case.expected);
        assert_value_close(&day_only["days"], &Value::Array(expected_days.clone()));
        assert!(day_only.get("models").is_none());
        let day_only_text = String::from_utf8_lossy(&day_only_output.stdout);
        for row in &case.rows {
            if !row.model_id.is_empty() {
                assert!(
                    !day_only_text.contains(&row.model_id),
                    "--by-day alone must not expose model ids"
                );
            }
        }
        for day in day_only["days"].as_array().unwrap() {
            assert!(day.get("model_id").is_none());
            assert!(day.get("cost_share").is_none());
            assert!(day.get("models").is_none());
        }

        let combined = stdout_json(&run_with_env(
            &[
                "usage",
                "--source",
                &case.source,
                "--db",
                &db_arg,
                "--pricing",
                &pricing,
                "--fx",
                &fx,
                "--by-model",
                "--by-day",
            ],
            &[("TZ", "UTC")],
        ));
        assert_value_close(&combined, &case.expected);
        assert_value_close(
            &combined["models"],
            &Value::Array(case.expected_models.clone()),
        );
        assert_value_close(&combined["days"], &Value::Array(expected_days));
        for model in combined["models"].as_array().unwrap() {
            assert!(model.get("days").is_none());
            assert!(model["cost_share"].is_number() || model["cost_share"].is_null());
        }
        for day in combined["days"].as_array().unwrap() {
            assert!(day.get("models").is_none());
            assert!(day.get("cost_share").is_none());
        }
        let mut top_only = combined.clone();
        let top_map = top_only.as_object_mut().expect("combined output object");
        top_map.remove("models");
        top_map.remove("days");
        let mut day_top = day_only.clone();
        day_top.as_object_mut().unwrap().remove("days");
        assert_eq!(top_only, day_top);
        std::fs::remove_dir_all(&dir).expect("remove daily fixture dir");
    }
}

#[cfg(unix)]
#[test]
fn usage_by_day_local_timezone_dst_midnight_bounds_and_negative_epoch() {
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-by-day-tz");
    let make_rows = |times: &[i64]| -> Vec<UsageFixtureRow> {
        times
            .iter()
            .map(|started_at| UsageFixtureRow {
                started_at: *started_at,
                model_id: "gpt-codex".to_string(),
                input_tokens: 1000,
                output_tokens: 200,
                cache_read_tokens: 800,
                cache_write_tokens: 100,
                total_tokens: 1300,
                retry_count: 0,
            })
            .collect()
    };

    let dst_db = dir.join("dst.sqlite");
    let dst_times = [
        1_710_046_799_999_i64, // New York 2024-03-09 23:59:59.999
        1_710_046_800_000,     // New York 2024-03-10 00:00:00.000
        1_710_129_599_999,     // New York 2024-03-10 23:59:59.999 EDT
        1_710_129_600_000,     // New York 2024-03-11 00:00:00.000
        1_730_606_399_999,     // New York 2024-11-02 23:59:59.999
        1_730_606_400_000,     // New York 2024-11-03 00:00:00.000
        1_730_696_399_999,     // New York 2024-11-03 23:59:59.999 EST
        1_730_696_400_000,     // New York 2024-11-04 00:00:00.000
    ];
    let conn = Connection::open(&dst_db).expect("create DST SQLite");
    create_usage_table(&conn, "codex");
    insert_usage_rows(&conn, &make_rows(&dst_times));
    drop(conn);
    let dst_arg = dst_db.to_string_lossy().into_owned();
    let base = [
        "usage",
        "--source",
        "codex",
        "--db",
        &dst_arg,
        "--pricing",
        &pricing,
        "--by-day",
    ];
    let ny_days = stdout_json(&run_with_env(&base, &[("TZ", "America/New_York")]));
    let groups = ny_days["days"].as_array().expect("days array");
    let dates: Vec<&str> = groups
        .iter()
        .map(|group| group["date"].as_str().unwrap())
        .collect();
    assert_eq!(
        dates,
        [
            "2024-03-09",
            "2024-03-10",
            "2024-03-11",
            "2024-11-02",
            "2024-11-03",
            "2024-11-04"
        ]
    );
    for (group, count) in groups.iter().zip([1u64, 2, 1, 1, 2, 1]) {
        assert_eq!(group["records"], count);
        assert_eq!(group["priced_records"], count);
        assert_eq!(group["unpriced_records"], 0);
        assert_eq!(group["total_tokens"], count as i64 * 1300);
        assert_eq!(group["input_tokens"], count as i64 * 1100);
        assert_eq!(group["output_tokens"], count as i64 * 200);
        assert_eq!(group["cache_read_tokens"], count as i64 * 800);
        assert_eq!(group["cache_write_tokens"], count as i64 * 100);
        assert_close(group["total"].as_f64().unwrap(), count as f64 * 0.0028);
        assert_close(
            group["parts"]["non_cache_input"].as_f64().unwrap(),
            count as f64 * 0.0002,
        );
    }
    let utc_days = stdout_json(&run_with_env(&base, &[("TZ", "UTC")]));
    let utc_dates: Vec<&str> = utc_days["days"]
        .as_array()
        .unwrap()
        .iter()
        .map(|group| group["date"].as_str().unwrap())
        .collect();
    assert_ne!(dates, utc_dates, "subprocess TZ must select local dates");

    let mut spring_bounds = base.to_vec();
    spring_bounds.extend(["--from-ms", "1710046800000", "--to-ms", "1710129600000"]);
    let spring = stdout_json(&run_with_env(&spring_bounds, &[("TZ", "America/New_York")]));
    assert_eq!(spring["days"].as_array().unwrap().len(), 1);
    assert_eq!(spring["days"][0]["date"], "2024-03-10");
    assert_eq!(spring["days"][0]["records"], 2);
    let mut fall_bounds = base.to_vec();
    fall_bounds.extend(["--from-ms", "1730606400000", "--to-ms", "1730696400000"]);
    let fall = stdout_json(&run_with_env(&fall_bounds, &[("TZ", "America/New_York")]));
    assert_eq!(fall["days"].as_array().unwrap().len(), 1);
    assert_eq!(fall["days"][0]["date"], "2024-11-03");
    assert_eq!(fall["days"][0]["records"], 2);

    let negative_db = dir.join("negative-epoch.sqlite");
    let conn = Connection::open(&negative_db).expect("create negative epoch SQLite");
    create_usage_table(&conn, "codex");
    insert_usage_rows(&conn, &make_rows(&[-1, 0]));
    drop(conn);
    let negative_arg = negative_db.to_string_lossy().into_owned();
    let negative_args = [
        "usage",
        "--source",
        "codex",
        "--db",
        &negative_arg,
        "--pricing",
        &pricing,
        "--by-day",
    ];
    let utc_negative = stdout_json(&run_with_env(&negative_args, &[("TZ", "UTC")]));
    let utc_negative_dates: Vec<&str> = utc_negative["days"]
        .as_array()
        .unwrap()
        .iter()
        .map(|group| group["date"].as_str().unwrap())
        .collect();
    assert_eq!(utc_negative_dates, ["1969-12-31", "1970-01-01"]);
    let shanghai_negative = stdout_json(&run_with_env(&negative_args, &[("TZ", "Asia/Shanghai")]));
    let shanghai_days = shanghai_negative["days"].as_array().unwrap();
    assert_eq!(shanghai_days.len(), 1);
    assert_eq!(shanghai_days[0]["date"], "1970-01-01");
    assert_eq!(shanghai_days[0]["records"], 2);
    assert_eq!(shanghai_days[0]["total_tokens"], 2600);
    assert_close(shanghai_days[0]["total"].as_f64().unwrap(), 0.0056);
    std::fs::remove_dir_all(&dir).expect("remove by-day timezone dir");
}

#[cfg(unix)]
#[test]
fn usage_by_day_invalid_and_extreme_times_fail_without_partial_output_while_old_modes_work() {
    let pricing = fixture("pricing.json");
    let dir = temp_test_dir("usage-by-day-invalid");
    let text_db = dir.join("text-time.sqlite");
    let conn = Connection::open(&text_db).expect("create text time SQLite");
    create_usage_table(&conn, "codex");
    conn.execute(
        "INSERT INTO model_usage (started_at, model_id, input_tokens, output_tokens,
            cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens)
         VALUES (1000, 'gpt-codex', 1000, 200, 800, 100, 1300),
                ('not-a-time', 'gpt-codex', 10, 0, 0, 0, 10)",
        [],
    )
    .expect("insert valid and text started_at rows");
    drop(conn);
    let text_arg = text_db.to_string_lossy().into_owned();
    let default_out = stdout_json(&run(
        &["usage", "--source", "codex", "--db", &text_arg],
        None,
    ));
    assert_eq!(default_out["records"], 2);
    assert!(default_out.get("days").is_none());
    let modeled_out = stdout_json(&run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &text_arg,
            "--by-model",
        ],
        None,
    ));
    assert_eq!(modeled_out["records"], 2);
    assert!(modeled_out.get("days").is_none());
    let bad = run(
        &[
            "usage",
            "--source",
            "codex",
            "--db",
            &text_arg,
            "--pricing",
            &pricing,
            "--by-day",
        ],
        None,
    );
    assert!(!bad.status.success());
    assert!(
        bad.stdout.is_empty(),
        "by-day failure must not emit partial JSON"
    );
    let stderr = String::from_utf8_lossy(&bad.stderr);
    assert!(stderr.contains("started_at"));
    assert!(stderr.contains("group by day"));
    assert!(!stderr.contains("panicked"));
    assert!(!stderr.contains("not-a-time"));

    for (name, timezone, extreme_ms) in [
        ("max", "Asia/Shanghai", 8_210_266_876_799_999_i64),
        ("min", "America/New_York", -8_334_601_228_800_000_i64),
    ] {
        let db = dir.join(format!("extreme-{name}.sqlite"));
        let conn = Connection::open(&db).expect("create extreme time SQLite");
        create_usage_table(&conn, "codex");
        insert_usage_rows(&conn, &make_day_rows(&[extreme_ms]));
        drop(conn);
        let db_arg = db.to_string_lossy().into_owned();
        let old_mode = run(&["usage", "--source", "codex", "--db", &db_arg], None);
        assert!(
            old_mode.status.success(),
            "old mode must remain compatible for extreme started_at"
        );
        let bad = run_with_env(
            &["usage", "--source", "codex", "--db", &db_arg, "--by-day"],
            &[("TZ", timezone)],
        );
        assert!(!bad.status.success(), "extreme time must fail by-day");
        assert!(
            bad.stdout.is_empty(),
            "extreme time must not emit partial JSON"
        );
        let stderr = String::from_utf8_lossy(&bad.stderr);
        assert!(stderr.contains("started_at"));
        assert!(stderr.contains("local-date") || stderr.contains("group by day"));
        assert!(!stderr.contains("panicked"));
    }
    std::fs::remove_dir_all(&dir).expect("remove invalid by-day dir");
}

fn make_day_rows(times: &[i64]) -> Vec<UsageFixtureRow> {
    times
        .iter()
        .map(|started_at| UsageFixtureRow {
            started_at: *started_at,
            model_id: "gpt-codex".to_string(),
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_tokens: 800,
            cache_write_tokens: 100,
            total_tokens: 1300,
            retry_count: 0,
        })
        .collect()
}

#[cfg(unix)]
#[test]
fn usage_shared_parity_cases_match_both_scopes_and_time_bounds() {
    let usage_fixture = load_usage_fixture();
    let pricing = fixture("pricing.json");
    let fx = usage_fixture.fx_rate.to_string();
    let parity_cases: Vec<_> = usage_fixture
        .cases
        .iter()
        .filter(|case| !case.name.is_empty())
        .collect();
    assert_eq!(parity_cases.len(), 3);
    for case in parity_cases {
        let dir = temp_test_dir(&format!("usage-parity-{}", case.name));
        let db = dir.join("usage.sqlite");
        let conn = Connection::open(&db).expect("create shared parity SQLite");
        create_usage_table(&conn, &case.source);
        insert_usage_rows(&conn, &case.rows);
        drop(conn);
        let db_arg = db.to_string_lossy().into_owned();
        let output = run_with_env(
            &[
                "usage",
                "--source",
                &case.source,
                "--db",
                &db_arg,
                "--pricing",
                &pricing,
                "--fx",
                &fx,
                "--by-model",
                "--by-day",
            ],
            &[("TZ", "UTC")],
        );
        let actual = stdout_json(&output);
        assert_value_close(&actual, &case.expected);
        assert_value_close(
            &actual["models"],
            &Value::Array(case.expected_models.clone()),
        );
        assert_value_close(&actual["days"], &Value::Array(case.expected_days.clone()));
        if case.name == "codex-cross-day-range" {
            let bounded = stdout_json(&run_with_env(
                &[
                    "usage",
                    "--source",
                    &case.source,
                    "--db",
                    &db_arg,
                    "--pricing",
                    &pricing,
                    "--fx",
                    &fx,
                    "--from-ms",
                    "1710072000000",
                    "--to-ms",
                    "1710158400000",
                    "--by-model",
                    "--by-day",
                ],
                &[("TZ", "UTC")],
            ));
            assert_eq!(bounded["records"], 2);
            assert_eq!(bounded["priced_records"], 1);
            assert_eq!(bounded["unpriced_records"], 1);
            assert_eq!(bounded["total_tokens"], 185);
            assert_eq!(bounded["input_tokens"], 170);
            assert_eq!(bounded["output_tokens"], 15);
            assert_eq!(bounded["cache_read_tokens"], 95);
            assert_eq!(bounded["cache_write_tokens"], 20);
            assert_close(bounded["total"].as_f64().unwrap(), 0.0001875);
            assert_close(bounded["parts"]["cache_read"].as_f64().unwrap(), 0.0000475);
            assert_close(bounded["parts"]["cache_write"].as_f64().unwrap(), 0.00004);
            assert_close(bounded["parts"]["output"].as_f64().unwrap(), 0.0001);
            assert_value_close(
                &bounded["days"],
                &Value::Array(vec![case.expected_days[0].clone()]),
            );
            assert_value_close(
                &bounded["models"],
                &Value::Array(vec![
                    case.expected_models[0].clone(),
                    case.expected_models[2].clone(),
                ]),
            );
        }
        std::fs::remove_dir_all(&dir).expect("remove shared parity dir");
    }
}
