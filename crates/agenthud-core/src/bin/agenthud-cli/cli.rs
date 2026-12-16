//! Read-only `agenthud-cli cost` command.
//!
//! Input is one JSON object from stdin or a caller-supplied file. The command
//! performs no network, secret or app-data access, and errors never echo the
//! raw input document or values.

use agenthud_core::pricing::{
    is_known_source, lookup_model_price, price_cost_and_parts, source_is_separate, ModelPrice,
    PriceCostParts, KNOWN_SOURCES,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read};
use std::path::PathBuf;

const MAX_TOKENS: i64 = i64::MAX / 4;

const GENERAL_HELP: &str = "\
agenthud-cli — read-only AgentHUD usage cost calculator

USAGE:
  agenthud-cli cost [FILE] [--file FILE] [--jsonl] [--pricing FILE] [--fx RATE]
  agenthud-cli --help
  agenthud-cli cost --help

COMMANDS:
  cost    Read one usage JSON object (or JSONL records with --jsonl) from stdin or FILE
          and print estimated cost JSON.

No network, credentials, account scan or desktop process is needed. Token prices
are supplied manually inline or in a read-only --pricing file as USD per 1,000,000
tokens; the calculator never changes or saves them. See `agenthud-cli cost --help`
for the JSON fields and units.";

const COST_HELP: &str = "\
agenthud-cli cost — estimate one request or a JSONL batch from caller-supplied usage and prices

USAGE:
  agenthud-cli cost [FILE] [--file FILE] [--fx RATE]
  agenthud-cli cost --jsonl [FILE] [--file FILE] [--pricing FILE] [--fx RATE]
  agenthud-cli cost < input.json
  agenthud-cli cost --file sample.json --fx 7.2

OPTIONS:
  FILE, --file FILE, -f FILE   Read the JSON input from FILE (omit, or use '-', for stdin).
  --jsonl                      Treat input as JSON Lines: one usage object per non-blank line.
                               Blank (empty/whitespace-only) lines are skipped, but still count
                               in physical 1-based line numbers. An empty or blank-only input is a
                               valid zero-record batch (records=0, totals=null, exit 0).
  --pricing FILE               Read-only JSON price table, for single or --jsonl use:
                               {\"usd\": {\"model_id\": {\"input\": 3.0, \"output\": 15.0,
                               \"cache_read\": 0.3, \"cache_write\": 3.75}}}. An optional desktop
                               \"hidden\" list is accepted and ignored. Unknown top-level fields
                               are rejected; no settings, accounts or files are discovered
                               automatically. Lookup uses model_id and the desktop rules (exact,
                               provider-prefix fallback, case-insensitive + '.'/'-' normalization).
                               An inline price always wins when both are present.
  --fx RATE                    Optional USD→CNY rate; adds a 'cny' object and top-level
                               'fx_rate'. The top-level total and parts stay USD.
  -h, --help                   Show this help.

INPUT JSON (strict object; unknown, misspelled or duplicate fields are rejected):
  {
    \"source\": \"claude\",
    \"model_id\": \"claude-sonnet-4-5\",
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
  With --pricing, a record may omit inline price and is looked up by model_id. A missing
  model_id when no inline price is given is an error; an unknown model in batch is preserved
  as an unpriced record (not an error and not zero). Without --pricing, inline price is required.

OUTPUT (single):
  JSON with 'currency': 'USD', 'total', and 'parts' containing non_cache_input, cache_read,
  cache_write and output. Values are estimates (not provider bills) and are not rounded,
  matching the shared calculation used by AgentHUD's desktop app. A finite non-zero --fx
  adds 'fx_rate' and 'cny' ({currency: 'CNY', total, parts}).

OUTPUT (--jsonl):
  One summary JSON object after all lines are valid: currency, records, total_tokens (sum of
  each record's total_tokens), priced_records, unpriced_records, known-cost total and parts,
  optional fx_rate/cny, and 'sources': an array sorted by source name. Each source group has
  the same fields plus 'source'. total/parts cover priced records only. When a scope has no
  priced records (all unknown or no records) total and parts are null, never zero; a real
  zero-price record is priced and yields numeric 0. cny.total/cny.parts are null in an
  all-unpriced scope when --fx is supplied. Nothing is printed on error (no partial summary).

FAILURES:
  Invalid JSON, unknown fields, unknown sources, negative/non-finite/out-of-range values,
  overflow or a pricing-table problem produce a non-zero exit code and a short stderr message
  without echoing the input JSON or its values. Batch errors include the physical line number.
  Use '--' to stop option parsing; a following '--help' is then a file name.";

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

impl PriceInput {
    fn to_model_price(&self) -> ModelPrice {
        ModelPrice {
            input: self.input,
            output: self.output,
            cache_read: self.cache_read,
            cache_write: self.cache_write,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UsageInput {
    source: String,
    #[serde(default)]
    model_id: Option<String>,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
    #[serde(default)]
    price: Option<PriceInput>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PricingFileInput {
    usd: StrictPriceMap,
    #[serde(default)]
    #[serde(rename = "hidden")]
    _hidden: Option<Vec<String>>,
    #[serde(default, rename = "version")]
    _version: Option<String>,
    #[serde(default, rename = "note")]
    _note: Option<String>,
    #[serde(default, rename = "cny")]
    _cny: Option<serde_json::Value>,
}

#[derive(Debug)]
struct StrictPriceMap(BTreeMap<String, PriceInput>);

impl<'de> Deserialize<'de> for StrictPriceMap {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct PriceMapVisitor;

        impl<'de> serde::de::Visitor<'de> for PriceMapVisitor {
            type Value = StrictPriceMap;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("a mapping from model_id to price objects")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                let mut prices = BTreeMap::new();
                while let Some((model_id, price)) = map.next_entry::<String, PriceInput>()? {
                    if prices.insert(model_id, price).is_some() {
                        return Err(serde::de::Error::custom(
                            "duplicate model_id in pricing table 'usd'",
                        ));
                    }
                }
                Ok(StrictPriceMap(prices))
            }
        }

        deserializer.deserialize_map(PriceMapVisitor)
    }
}

type PriceTable = BTreeMap<String, ModelPrice>;

#[derive(Debug, Default)]
struct BatchSummary {
    records: u64,
    total_tokens: i64,
    priced_records: u64,
    unpriced_records: u64,
    total: f64,
    parts: PriceCostParts,
    total_cny: f64,
    parts_cny: PriceCostParts,
}

#[derive(Debug, Default)]
struct BatchAccumulator {
    total: BatchSummary,
    sources: BTreeMap<String, BatchSummary>,
}

#[derive(Debug, Serialize)]
struct BatchScopeOutput {
    records: u64,
    total_tokens: i64,
    priced_records: u64,
    unpriced_records: u64,
    total: Option<f64>,
    parts: Option<PriceCostParts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cny: Option<BatchCnyOutput>,
}

#[derive(Debug, Serialize)]
struct BatchCnyOutput {
    currency: &'static str,
    total: Option<f64>,
    parts: Option<PriceCostParts>,
}

#[derive(Debug, Serialize)]
struct BatchSourceOutput {
    source: String,
    #[serde(flatten)]
    scope: BatchScopeOutput,
}

#[derive(Debug, Serialize)]
struct BatchOutput {
    currency: &'static str,
    records: u64,
    total_tokens: i64,
    priced_records: u64,
    unpriced_records: u64,
    total: Option<f64>,
    parts: Option<PriceCostParts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fx_rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cny: Option<BatchCnyOutput>,
    sources: Vec<BatchSourceOutput>,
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

fn validate_price_input(price: &PriceInput) -> Result<(), CliError> {
    validate_price_amount("input", price.input)?;
    validate_price_amount("output", price.output)?;
    validate_price_amount("cache_read", price.cache_read)?;
    if let Some(cache_write) = price.cache_write {
        validate_price_amount("cache_write", cache_write)?;
    }
    Ok(())
}

fn validate_usage(input: &UsageInput) -> Result<(), CliError> {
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
    if let Some(price) = &input.price {
        validate_price_input(price)?;
    }
    Ok(())
}

fn json_error(error: &serde_json::Error) -> CliError {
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
}

fn prefix_error(prefix: &str, error: CliError) -> CliError {
    CliError {
        message: format!("{prefix}{}", error.message),
        exit_code: error.exit_code,
    }
}

fn parse_pricing_text(text: &str) -> Result<PriceTable, CliError> {
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|error| prefix_error("pricing table: ", json_error(&error)))?;
    if !value.is_object() {
        return Err(CliError::data(
            "pricing table must be an object with a 'usd' object",
        ));
    }
    let Some(usd_value) = value.get("usd") else {
        return Err(CliError::data(
            "pricing table must be an object with a 'usd' object",
        ));
    };
    if !usd_value.is_object() {
        return Err(CliError::data("pricing table 'usd' must be an object"));
    }
    if usd_value
        .as_object()
        .is_some_and(|map| map.values().any(|entry| !entry.is_object()))
    {
        return Err(CliError::data(
            "pricing table 'usd' entries must be objects",
        ));
    }
    // Deserialize from the source text so repeated fields are rejected rather
    // than silently resolved by Value's last-key-wins map.
    let file: PricingFileInput = serde_json::from_str(text).map_err(|_| {
        CliError::data(
            "pricing table does not match the documented fields/types (duplicate, unknown or invalid fields)",
        )
    })?;
    let PricingFileInput { usd, .. } = file;
    let mut table = BTreeMap::new();
    for (model_id, price) in usd.0 {
        validate_price_input(&price).map_err(|error| prefix_error("pricing table: ", error))?;
        table.insert(model_id, price.to_model_price());
    }
    Ok(table)
}

fn parse_usage_text(text: &str) -> Result<UsageInput, CliError> {
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|error| json_error(&error))?;
    // serde's derived Deserialize also accepts positional arrays for structs;
    // enforce the documented object shape for the top level and inline price.
    if !value.is_object() {
        return Err(CliError::data("input JSON must be an object"));
    }
    if let Some(price) = value.get("price") {
        if !price.is_object() {
            return Err(CliError::data("input JSON 'price' must be an object"));
        }
    }
    // Deserialize from the original text, not Value: Value silently keeps only
    // the last duplicate key, while serde's struct decoder rejects duplicates.
    let input: UsageInput = serde_json::from_str(text).map_err(|_| {
        CliError::data(
            "input JSON does not match the documented fields/types (duplicate, unknown or invalid fields)",
        )
    })?;
    validate_usage(&input)?;
    Ok(input)
}

fn resolve_price(
    input: &UsageInput,
    pricing: Option<&PriceTable>,
) -> Result<Option<ModelPrice>, CliError> {
    if let Some(price) = &input.price {
        return Ok(Some(price.to_model_price()));
    }
    let Some(table) = pricing else {
        return Err(CliError::data(
            "missing inline price; provide a price object or --pricing FILE",
        ));
    };
    let Some(model_id) = input
        .model_id
        .as_deref()
        .filter(|model_id| !model_id.trim().is_empty())
    else {
        return Err(CliError::data(
            "missing model_id for --pricing lookup; provide model_id or an inline price",
        ));
    };
    Ok(lookup_model_price(table, model_id).cloned())
}

fn compute_cost(input: &UsageInput, price: &ModelPrice) -> Result<(f64, PriceCostParts), CliError> {
    let (total, parts) = price_cost_and_parts(
        source_is_separate(&input.source),
        price,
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
    Ok((total, parts))
}

fn make_single_output(input: &UsageInput, price: &ModelPrice) -> Result<CostOutput, CliError> {
    let (total, parts) = compute_cost(input, price)?;
    Ok(CostOutput {
        currency: "USD",
        total,
        parts,
        fx_rate: None,
        cny: None,
    })
}

fn parse_single_text(text: &str, pricing: Option<&PriceTable>) -> Result<CostOutput, CliError> {
    let input = parse_usage_text(text)?;
    let Some(price) = resolve_price(&input, pricing)? else {
        return Err(CliError::data(
            "no price found for model_id; provide an inline price or add it to --pricing",
        ));
    };
    make_single_output(&input, &price)
}

#[cfg(test)]
fn parse_cost_json(text: &str) -> Result<CostOutput, CliError> {
    parse_single_text(text, None)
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

fn convert_cost(
    total: f64,
    parts: PriceCostParts,
    fx: f64,
) -> Result<(f64, PriceCostParts), CliError> {
    let cny_total = total * fx;
    let cny_parts = PriceCostParts {
        non_cache_input: parts.non_cache_input * fx,
        cache_read: parts.cache_read * fx,
        cache_write: parts.cache_write * fx,
        output: parts.output * fx,
    };
    if !cny_total.is_finite() || !parts_are_finite(&cny_parts) {
        return Err(CliError::data(
            "currency conversion is not finite; fx rate or cost is too large",
        ));
    }
    Ok((cny_total, cny_parts))
}

fn apply_fx(output: &mut CostOutput, fx: f64) -> Result<(), CliError> {
    let (total, parts) = convert_cost(output.total, output.parts, fx)?;
    let cny = CnyOutput {
        currency: "CNY",
        total,
        parts,
    };
    output.fx_rate = Some(fx);
    output.cny = Some(cny);
    Ok(())
}

fn add_checked_cost(
    scope_total: &mut f64,
    scope_parts: &mut PriceCostParts,
    total: f64,
    parts: PriceCostParts,
    line: usize,
) -> Result<(), CliError> {
    let next_total = *scope_total + total;
    let next_parts = PriceCostParts {
        non_cache_input: scope_parts.non_cache_input + parts.non_cache_input,
        cache_read: scope_parts.cache_read + parts.cache_read,
        cache_write: scope_parts.cache_write + parts.cache_write,
        output: scope_parts.output + parts.output,
    };
    if !next_total.is_finite() || !parts_are_finite(&next_parts) {
        return Err(CliError::data(format!(
            "line {line}: aggregate cost overflow"
        )));
    }
    *scope_total = next_total;
    *scope_parts = next_parts;
    Ok(())
}

impl BatchSummary {
    fn add_counts_and_tokens(&mut self, input: &UsageInput, line: usize) -> Result<(), CliError> {
        self.records = self
            .records
            .checked_add(1)
            .ok_or_else(|| CliError::data(format!("line {line}: record count overflow")))?;
        self.total_tokens = self
            .total_tokens
            .checked_add(input.total_tokens)
            .ok_or_else(|| CliError::data(format!("line {line}: total_tokens overflow")))?;
        Ok(())
    }

    fn add_priced(
        &mut self,
        input: &UsageInput,
        total: f64,
        parts: PriceCostParts,
        fx: Option<f64>,
        line: usize,
    ) -> Result<(), CliError> {
        self.add_counts_and_tokens(input, line)?;
        self.priced_records = self
            .priced_records
            .checked_add(1)
            .ok_or_else(|| CliError::data(format!("line {line}: priced record count overflow")))?;
        add_checked_cost(&mut self.total, &mut self.parts, total, parts, line)?;
        if let Some(rate) = fx {
            let (cny_total, cny_parts) = convert_cost(total, parts, rate)
                .map_err(|error| prefix_error(&format!("line {line}: "), error))?;
            add_checked_cost(
                &mut self.total_cny,
                &mut self.parts_cny,
                cny_total,
                cny_parts,
                line,
            )?;
        }
        Ok(())
    }

    fn add_unpriced(&mut self, input: &UsageInput, line: usize) -> Result<(), CliError> {
        self.add_counts_and_tokens(input, line)?;
        self.unpriced_records = self.unpriced_records.checked_add(1).ok_or_else(|| {
            CliError::data(format!("line {line}: unpriced record count overflow"))
        })?;
        Ok(())
    }

    fn to_scope(&self, fx: Option<f64>) -> BatchScopeOutput {
        let has_priced = self.priced_records > 0;
        let cny = fx.map(|_| BatchCnyOutput {
            currency: "CNY",
            total: has_priced.then_some(self.total_cny),
            parts: has_priced.then_some(self.parts_cny),
        });
        BatchScopeOutput {
            records: self.records,
            total_tokens: self.total_tokens,
            priced_records: self.priced_records,
            unpriced_records: self.unpriced_records,
            total: has_priced.then_some(self.total),
            parts: has_priced.then_some(self.parts),
            cny,
        }
    }
}

impl BatchAccumulator {
    fn output(&self, fx: Option<f64>) -> BatchOutput {
        let top = self.total.to_scope(fx);
        let sources = self
            .sources
            .iter()
            .map(|(source, summary)| BatchSourceOutput {
                source: source.clone(),
                scope: summary.to_scope(fx),
            })
            .collect();
        BatchOutput {
            currency: "USD",
            records: top.records,
            total_tokens: top.total_tokens,
            priced_records: top.priced_records,
            unpriced_records: top.unpriced_records,
            total: top.total,
            parts: top.parts,
            fx_rate: fx,
            cny: top.cny,
            sources,
        }
    }
}

fn process_jsonl_reader<R: BufRead>(
    reader: R,
    pricing: Option<&PriceTable>,
    fx: Option<f64>,
) -> Result<BatchOutput, CliError> {
    let mut accumulator = BatchAccumulator::default();
    for (index, line_result) in reader.lines().enumerate() {
        let line_number = index + 1;
        let line = line_result.map_err(|error| {
            CliError::data(format!(
                "line {line_number}: could not read input: {}",
                error.kind()
            ))
        })?;
        if line.trim().is_empty() {
            continue;
        }
        let line_prefix = format!("line {line_number}: ");
        let input = parse_usage_text(&line).map_err(|error| prefix_error(&line_prefix, error))?;
        let price =
            resolve_price(&input, pricing).map_err(|error| prefix_error(&line_prefix, error))?;
        if let Some(price) = price {
            let (total, parts) =
                compute_cost(&input, &price).map_err(|error| prefix_error(&line_prefix, error))?;
            accumulator
                .total
                .add_priced(&input, total, parts, fx, line_number)?;
            accumulator
                .sources
                .entry(input.source.clone())
                .or_default()
                .add_priced(&input, total, parts, fx, line_number)?;
        } else {
            accumulator.total.add_unpriced(&input, line_number)?;
            accumulator
                .sources
                .entry(input.source.clone())
                .or_default()
                .add_unpriced(&input, line_number)?;
        }
    }
    Ok(accumulator.output(fx))
}

fn process_jsonl(
    file: Option<PathBuf>,
    pricing: Option<&PriceTable>,
    fx: Option<f64>,
) -> Result<BatchOutput, CliError> {
    if let Some(path) = file {
        if path != PathBuf::from("-") {
            let file = File::open(path).map_err(|error| {
                CliError::data(format!("could not read input file: {}", error.kind()))
            })?;
            return process_jsonl_reader(BufReader::new(file), pricing, fx);
        }
    }
    let stdin = io::stdin();
    process_jsonl_reader(BufReader::new(stdin.lock()), pricing, fx)
}

fn load_pricing(path: &PathBuf) -> Result<PriceTable, CliError> {
    let text = fs::read_to_string(path).map_err(|error| {
        CliError::data(format!("could not read pricing file: {}", error.kind()))
    })?;
    parse_pricing_text(&text)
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
    Single(CostOutput),
    Batch(BatchOutput),
}

fn run_cost(args: &[String]) -> Result<CostRun, CliError> {
    let mut file: Option<PathBuf> = None;
    let mut fx: Option<f64> = None;
    let mut jsonl = false;
    let mut pricing_path: Option<PathBuf> = None;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        match arg.as_str() {
            "--help" | "-h" => return Ok(CostRun::Help),
            "--jsonl" => {
                if jsonl {
                    return Err(CliError::usage("--jsonl was specified more than once"));
                }
                jsonl = true;
            }
            "--pricing" => {
                if pricing_path.is_some() {
                    return Err(CliError::usage("--pricing was specified more than once"));
                }
                index += 1;
                let path = args
                    .get(index)
                    .ok_or_else(|| CliError::usage("missing FILE after --pricing"))?;
                pricing_path = Some(PathBuf::from(path));
            }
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
            _ if arg.starts_with("--pricing=") => {
                if pricing_path.is_some() {
                    return Err(CliError::usage("--pricing was specified more than once"));
                }
                let path = arg.split_once('=').map(|(_, value)| value).unwrap_or("");
                if path.is_empty() {
                    return Err(CliError::usage("missing FILE after --pricing"));
                }
                pricing_path = Some(PathBuf::from(path));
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
    let pricing = match &pricing_path {
        Some(path) => Some(load_pricing(path)?),
        None => None,
    };
    if jsonl {
        let output = process_jsonl(file, pricing.as_ref(), fx)?;
        Ok(CostRun::Batch(output))
    } else {
        let text = read_input(file)?;
        let mut output = parse_single_text(&text, pricing.as_ref())?;
        if let Some(rate) = fx {
            apply_fx(&mut output, rate)?;
        }
        Ok(CostRun::Single(output))
    }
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
            let text = match run_cost(&args[1..])? {
                CostRun::Help => return Ok(COST_HELP.to_string()),
                CostRun::Single(output) => serde_json::to_string_pretty(&output),
                CostRun::Batch(output) => serde_json::to_string_pretty(&output),
            };
            text.map_err(|_| CliError::data("could not serialize output JSON"))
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

    #[test]
    fn pricing_table_rejects_duplicate_model_keys_including_escaped_equivalents() {
        let escaped_duplicate = r#"{"usd":{"m\u006fdel":{"input":1.0,"output":1.0,"cache_read":1.0},"model":{"input":2.0,"output":2.0,"cache_read":2.0}}}"#;
        let error = parse_pricing_text(escaped_duplicate)
            .err()
            .expect("duplicate model id must fail");
        assert!(error.message.contains("duplicate"));
        assert!(!error.message.contains("2.0"));

        let plain_duplicate = r#"{"usd":{"model":{"input":1.0,"output":1.0,"cache_read":1.0},"model":{"input":2.0,"output":2.0,"cache_read":2.0}}}"#;
        assert!(parse_pricing_text(plain_duplicate).is_err());
    }

    #[test]
    fn pricing_table_accepts_desktop_metadata_and_legacy_cny_but_rejects_unknown_fields() {
        let legacy = r#"{
          "version": "legacy-table",
          "note": "metadata is not a price",
          "hidden": ["hidden-model"],
          "cny": {"ghost-model": {"input": 9.0, "output": 9.0, "cache_read": 9.0}},
          "usd": {"Fancy.Model": {"input": 1.0, "output": 2.0, "cache_read": 0.5}}
        }"#;
        let table = parse_pricing_text(legacy).expect("legacy metadata parses");
        assert_eq!(table.len(), 1);
        assert!(table.get("usd").is_none());
        assert!(table.get("version").is_none());
        assert!(table.get("note").is_none());
        assert!(table.get("hidden").is_none());
        assert!(table.get("cny").is_none());
        assert!(table.get("ghost-model").is_none());
        assert_eq!(
            lookup_model_price(&table, "fancy-model").unwrap().input,
            1.0
        );

        let unknown = r#"{"usd": {}, "mystery": true}"#;
        let error = parse_pricing_text(unknown)
            .err()
            .expect("unknown pricing metadata field must fail");
        assert!(error.message.contains("pricing table"));
        assert!(!error.message.contains("mystery"));
    }
}
