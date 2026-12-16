//! Read-only `agenthud-cli cost` command.
//!
//! Input is one JSON object from stdin or a caller-supplied file. The command
//! performs no network, secret or app-data access, and errors never echo the
//! raw input document or values.

use agenthud_core::pricing::{
    is_known_source, price_cost_and_parts, source_is_separate, ModelPrice, PriceCostParts,
    KNOWN_SOURCES,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Read};
use std::path::PathBuf;

const MAX_TOKENS: i64 = i64::MAX / 4;

const GENERAL_HELP: &str = "\
agenthud-cli — read-only AgentHUD usage cost calculator

USAGE:
  agenthud-cli cost [FILE] [--file FILE] [--fx RATE]
  agenthud-cli --help
  agenthud-cli cost --help

COMMANDS:
  cost    Read one usage JSON object from stdin or FILE and print its estimated cost JSON.

No network, credentials, account scan or desktop process is needed. Token prices
are supplied manually in the input as USD per 1,000,000 tokens; the calculator never
changes or saves them. See `agenthud-cli cost --help` for the JSON fields and units.";

const COST_HELP: &str = "\
agenthud-cli cost — estimate one request from caller-supplied token counts and prices

USAGE:
  agenthud-cli cost [FILE] [--file FILE] [--fx RATE]
  agenthud-cli cost < input.json
  agenthud-cli cost --file sample.json --fx 7.2

OPTIONS:
  FILE, --file FILE, -f FILE   Read the JSON input from FILE (omit, or use '-', for stdin).
  --fx RATE                    Optional USD→CNY rate; adds a 'cny' object and top-level
                               'fx_rate'. The top-level total and parts stay USD.
  -h, --help                   Show this help.

INPUT JSON (strict; unknown or misspelled fields are rejected):
  {
    \"source\": \"claude\",
    \"input_tokens\": 1000000,
    \"output_tokens\": 250000,
    \"cache_read_tokens\": 400000,
    \"cache_write_tokens\": 0,
    \"total_tokens\": 1800000,
    \"price\": {
      \"input\": 3.0,
      \"output\": 15.0,
      \"cache_read\": 0.3
    }
  }

  source: zcode, codex, claude, kimi, dsh, opencode, minimaxcode, copilot, gemini.
  Tokens are non-negative integers in provider token units (never negative or fractional).
  Claude/Kimi are separate-input sources: input_tokens is non-cache input, and cache-write
  tokens are max(explicit cache_write_tokens, total_tokens - input - output - cache_read,
  0). For the other sources input_tokens includes cache read/write; non-cache input is
  max(input - cache_read - cache_write, 0).
  price values are USD per 1,000,000 tokens. price.input, price.output and price.cache_read
  are required. Omitted or null price.cache_write defaults to price.input; zero prices are valid.

OUTPUT:
  JSON with 'currency': 'USD', 'total', and 'parts' containing non_cache_input, cache_read,
  cache_write and output. Values are estimates (not provider bills) and are not rounded,
  matching the shared calculation used by AgentHUD's desktop app. A finite non-zero --fx
  adds 'fx_rate' and 'cny' ({currency: 'CNY', total, parts}).

FAILURES:
  Invalid JSON, unknown fields, unknown sources, negative/non-finite/out-of-range values
  or overflow produce a non-zero exit code and a short stderr message without echoing the
  input JSON or its values.";

#[derive(Debug)]
struct CliError {
    message: String,
    exit_code: i32,
}

impl CliError {
    fn usage(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            exit_code: 2,
        }
    }

    fn data(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            exit_code: 1,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PriceInput {
    input: f64,
    output: f64,
    cache_read: f64,
    #[serde(default)]
    cache_write: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CostInput {
    source: String,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
    price: PriceInput,
}

#[derive(Debug, Serialize)]
struct CostOutput {
    currency: &'static str,
    total: f64,
    parts: PriceCostParts,
    #[serde(skip_serializing_if = "Option::is_none")]
    fx_rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cny: Option<CnyOutput>,
}

#[derive(Debug, Serialize)]
struct CnyOutput {
    currency: &'static str,
    total: f64,
    parts: PriceCostParts,
}

fn validate_token(name: &str, value: i64) -> Result<(), CliError> {
    if value < 0 {
        return Err(CliError::data(format!(
            "{name} must be a non-negative integer token count"
        )));
    }
    if value > MAX_TOKENS {
        return Err(CliError::data(format!(
            "{name} is outside the supported token range"
        )));
    }
    Ok(())
}

fn validate_price_amount(name: &str, value: f64) -> Result<(), CliError> {
    if !value.is_finite() {
        return Err(CliError::data(format!(
            "price.{name} must be a finite USD amount per 1,000,000 tokens"
        )));
    }
    if value < 0.0 {
        return Err(CliError::data(format!("price.{name} must not be negative")));
    }
    Ok(())
}

fn validate_cost(input: &CostInput) -> Result<(), CliError> {
    if !is_known_source(&input.source) {
        return Err(CliError::data(format!(
            "unknown source; allowed sources: {}",
            KNOWN_SOURCES.join(", ")
        )));
    }
    validate_token("input_tokens", input.input_tokens)?;
    validate_token("output_tokens", input.output_tokens)?;
    validate_token("cache_read_tokens", input.cache_read_tokens)?;
    validate_token("cache_write_tokens", input.cache_write_tokens)?;
    validate_token("total_tokens", input.total_tokens)?;
    validate_price_amount("input", input.price.input)?;
    validate_price_amount("output", input.price.output)?;
    validate_price_amount("cache_read", input.price.cache_read)?;
    if let Some(cache_write) = input.price.cache_write {
        validate_price_amount("cache_write", cache_write)?;
    }
    Ok(())
}

fn parse_cost_json(text: &str) -> Result<CostOutput, CliError> {
    let value: serde_json::Value = serde_json::from_str(text).map_err(|error| {
        let kind = match error.classify() {
            serde_json::error::Category::Io => "could not read input JSON",
            serde_json::error::Category::Syntax => "invalid JSON syntax",
            serde_json::error::Category::Data => {
                "input JSON does not match the documented fields/types"
            }
            serde_json::error::Category::Eof => "incomplete JSON input",
        };
        CliError::data(format!(
            "{kind} (line {}, column {})",
            error.line(),
            error.column()
        ))
    })?;
    // serde's derived Deserialize also accepts positional arrays for structs;
    // enforce the documented object shape for both the top level and price.
    if !value.is_object() || !value.get("price").is_some_and(serde_json::Value::is_object) {
        return Err(CliError::data(
            "input JSON must be an object with a 'price' object",
        ));
    }
    // Deserialize from the original text, not Value: Value silently keeps only
    // the last duplicate key, while serde's struct decoder rejects duplicates.
    let input: CostInput = serde_json::from_str(text).map_err(|_| {
        CliError::data(
            "input JSON does not match the documented fields/types (duplicate, unknown or invalid fields)",
        )
    })?;
    validate_cost(&input)?;
    let price = ModelPrice {
        input: input.price.input,
        output: input.price.output,
        cache_read: input.price.cache_read,
        cache_write: input.price.cache_write,
    };
    let (total, parts) = price_cost_and_parts(
        source_is_separate(&input.source),
        &price,
        input.input_tokens,
        input.output_tokens,
        input.cache_read_tokens,
        input.cache_write_tokens,
        input.total_tokens,
    );
    if !total.is_finite() || !parts_are_finite(&parts) {
        return Err(CliError::data(
            "computed cost is not finite; token counts or prices are too large",
        ));
    }
    Ok(CostOutput {
        currency: "USD",
        total,
        parts,
        fx_rate: None,
        cny: None,
    })
}

fn parts_are_finite(parts: &PriceCostParts) -> bool {
    parts.non_cache_input.is_finite()
        && parts.cache_read.is_finite()
        && parts.cache_write.is_finite()
        && parts.output.is_finite()
}

fn parse_fx(raw: &str) -> Result<f64, CliError> {
    match raw.parse::<f64>() {
        Ok(value) if value.is_finite() && value > 0.0 => Ok(value),
        _ => Err(CliError::usage(
            "--fx must be a finite positive USD→CNY rate",
        )),
    }
}

fn apply_fx(output: &mut CostOutput, fx: f64) -> Result<(), CliError> {
    let cny = CnyOutput {
        currency: "CNY",
        total: output.total * fx,
        parts: PriceCostParts {
            non_cache_input: output.parts.non_cache_input * fx,
            cache_read: output.parts.cache_read * fx,
            cache_write: output.parts.cache_write * fx,
            output: output.parts.output * fx,
        },
    };
    if !cny.total.is_finite() || !parts_are_finite(&cny.parts) {
        return Err(CliError::data(
            "currency conversion is not finite; fx rate or cost is too large",
        ));
    }
    output.fx_rate = Some(fx);
    output.cny = Some(cny);
    Ok(())
}

fn read_input(file: Option<PathBuf>) -> Result<String, CliError> {
    if let Some(path) = file {
        if path != PathBuf::from("-") {
            return fs::read_to_string(path).map_err(|error| {
                CliError::data(format!("could not read input file: {}", error.kind()))
            });
        }
    }
    let mut text = String::new();
    io::stdin()
        .read_to_string(&mut text)
        .map_err(|error| CliError::data(format!("could not read stdin: {}", error.kind())))?;
    Ok(text)
}

enum CostRun {
    Help,
    Output(CostOutput),
}

fn run_cost(args: &[String]) -> Result<CostRun, CliError> {
    let mut file: Option<PathBuf> = None;
    let mut fx: Option<f64> = None;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        match arg.as_str() {
            "--help" | "-h" => return Ok(CostRun::Help),
            "--file" | "-f" | "--input" => {
                if file.is_some() {
                    return Err(CliError::usage("input file was specified more than once"));
                }
                index += 1;
                let path = args
                    .get(index)
                    .ok_or_else(|| CliError::usage("missing FILE after --file"))?;
                file = Some(PathBuf::from(path));
            }
            "--fx" => {
                if fx.is_some() {
                    return Err(CliError::usage("--fx was specified more than once"));
                }
                index += 1;
                let raw = args
                    .get(index)
                    .ok_or_else(|| CliError::usage("missing RATE after --fx"))?;
                fx = Some(parse_fx(raw)?);
            }
            "--" => {
                for path in &args[index + 1..] {
                    if file.is_some() {
                        return Err(CliError::usage("only one input FILE may be specified"));
                    }
                    file = Some(PathBuf::from(path));
                }
                break;
            }
            _ if arg.starts_with("--file=") || arg.starts_with("--input=") => {
                if file.is_some() {
                    return Err(CliError::usage("input file was specified more than once"));
                }
                let path = arg.split_once('=').map(|(_, value)| value).unwrap_or("");
                if path.is_empty() {
                    return Err(CliError::usage("missing FILE after --file"));
                }
                file = Some(PathBuf::from(path));
            }
            _ if arg.starts_with("--fx=") => {
                if fx.is_some() {
                    return Err(CliError::usage("--fx was specified more than once"));
                }
                let raw = arg.split_once('=').map(|(_, value)| value).unwrap_or("");
                fx = Some(parse_fx(raw)?);
            }
            _ if arg.starts_with('-') && arg != "-" => {
                return Err(CliError::usage(
                    "unknown option; run agenthud-cli cost --help",
                ));
            }
            _ => {
                if file.is_some() {
                    return Err(CliError::usage(
                        "only one input FILE may be specified; use --file FILE",
                    ));
                }
                file = Some(PathBuf::from(arg));
            }
        }
        index += 1;
    }
    let text = read_input(file)?;
    let mut output = parse_cost_json(&text)?;
    if let Some(rate) = fx {
        apply_fx(&mut output, rate)?;
    }
    Ok(CostRun::Output(output))
}

fn execute(args: &[String]) -> Result<String, CliError> {
    let Some(command) = args.first() else {
        return Err(CliError::usage("missing command; run agenthud-cli --help"));
    };
    match command.as_str() {
        "--help" | "-h" | "help" => {
            if args.get(1).map(String::as_str) == Some("cost") {
                Ok(COST_HELP.to_string())
            } else {
                Ok(GENERAL_HELP.to_string())
            }
        }
        "--version" | "-V" => Ok(format!("agenthud-cli {}\n", env!("CARGO_PKG_VERSION"))),
        "cost" => {
            let output = match run_cost(&args[1..])? {
                CostRun::Help => return Ok(COST_HELP.to_string()),
                CostRun::Output(output) => output,
            };
            serde_json::to_string_pretty(&output)
                .map_err(|_| CliError::data("could not serialize output JSON"))
        }
        _ => Err(CliError::usage("unknown command; run agenthud-cli --help")),
    }
}

/// Run the CLI and return a process exit code (0 success, 1 data/IO, 2 usage).
pub fn run<I>(args: I) -> i32
where
    I: IntoIterator<Item = String>,
{
    let args: Vec<String> = args.into_iter().collect();
    match execute(&args) {
        Ok(text) => {
            println!("{text}");
            0
        }
        Err(error) => {
            eprintln!("agenthud-cli: error: {}", error.message);
            error.exit_code
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(
        source: &str,
        input: i64,
        output: i64,
        read: i64,
        write: i64,
        total: i64,
    ) -> CostOutput {
        let json = format!(
            r#"{{"source":"{source}","input_tokens":{input},"output_tokens":{output},"cache_read_tokens":{read},"cache_write_tokens":{write},"total_tokens":{total},"price":{{"input":2.0,"output":10.0,"cache_read":0.5,"cache_write":2.5}}}}"#
        );
        parse_cost_json(&json).expect("valid synthetic input")
    }

    #[test]
    fn separate_and_included_sources_follow_the_shared_rules() {
        let codex = parse("codex", 1000, 200, 400, 100, 1300);
        assert!((codex.total - 0.00345).abs() < 1e-15);
        assert!((codex.parts.non_cache_input - 0.001).abs() < 1e-15);
        let claude = parse("claude", 500, 200, 400, 100, 1300);
        assert!((claude.parts.cache_write - 0.0005).abs() < 1e-15);
    }

    #[test]
    fn bad_sources_and_values_do_not_echo_input() {
        let sentinel = "SECRET_SOURCE_SENTINEL";
        let json = format!(
            r#"{{"source":"{sentinel}","input_tokens":1,"output_tokens":1,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":2,"price":{{"input":1,"output":1,"cache_read":1,"cache_write":"SECRET_VALUE_SENTINEL"}}}}"#
        );
        let error = parse_cost_json(&json).err().expect("must reject");
        assert!(!error.message.contains(sentinel));
        assert!(!error.message.contains("SECRET_VALUE_SENTINEL"));
        let negative = parse_cost_json(
            r#"{"source":"codex","input_tokens":-1,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":0,"price":{"input":1,"output":1,"cache_read":1}}"#,
        );
        assert!(negative.is_err());
        let overflow = parse_cost_json(
            r#"{"source":"codex","input_tokens":9223372036854775807,"output_tokens":0,"cache_read_tokens":0,"cache_write_tokens":0,"total_tokens":0,"price":{"input":1,"output":1,"cache_read":1}}"#,
        );
        assert!(overflow.is_err());
    }

    #[test]
    fn positional_arrays_are_not_accepted_as_objects() {
        let top_level_array = r#"[["codex",1000,200,400,100,1300,[2.0,10.0,0.5,2.5]]]"#;
        assert!(parse_cost_json(top_level_array).is_err());
        let price_array = r#"{"source":"codex","input_tokens":1000,"output_tokens":200,"cache_read_tokens":400,"cache_write_tokens":100,"total_tokens":1300,"price":[2.0,10.0,0.5,2.5]}"#;
        assert!(parse_cost_json(price_array).is_err());
    }
}
