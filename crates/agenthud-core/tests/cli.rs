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
