use rusqlite::Connection;
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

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
    source: String,
    rows: Vec<UsageFixtureRow>,
    expected: Value,
    expected_models: Vec<Value>,
}

#[derive(serde::Deserialize)]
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
        "--source codex|claude",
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
        vec!["usage", "--source", "kimi", "--db", &db_arg],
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
