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
