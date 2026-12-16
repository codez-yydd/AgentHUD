//! Read-only `agenthud-cli cost` command.
//!
//! Input is one JSON object from stdin or a caller-supplied file. The command
//! performs no network, secret or app-data access, and errors never echo the
//! raw input document or values.

use agenthud_core::pricing::{
    is_known_source, lookup_model_price, price_cost_and_parts, priced_cost_parts_for_model,
    source_is_separate, ModelPrice, PriceCostParts, KNOWN_SOURCES,
};
use agenthud_core::usage::{prompt_tokens_of, total_tokens_of};
use chrono::{Datelike, Local, TimeZone};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_TOKENS: i64 = i64::MAX / 4;
const USAGE_SOURCES: [&str; 9] = [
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
const USAGE_SOURCE_LIST: &str =
    "codex, claude, dsh, opencode, kimi, minimaxcode, copilot, gemini, zcode";

const GENERAL_HELP: &str = "\
agenthud-cli — read-only AgentHUD usage cost calculator

USAGE:
  agenthud-cli cost [FILE] [--file FILE] [--jsonl] [--pricing FILE] [--fx RATE]
  agenthud-cli usage --source codex|claude|dsh|opencode|kimi|minimaxcode|copilot|gemini|zcode --db PATH [--from-ms N] [--to-ms N] [--pricing FILE] [--fx RATE] [--by-model] [--by-day]
  agenthud-cli --help
  agenthud-cli cost --help
  agenthud-cli usage --help

COMMANDS:
  cost    Read one usage JSON object (or JSONL records with --jsonl) from stdin or FILE
          and print estimated cost JSON.
  usage   Read one explicitly supplied, already-imported AgentHUD SQLite database (or the
          explicitly supplied ZCode main database for zcode) for codex, claude, dsh, opencode,
          kimi, minimaxcode, copilot, gemini or zcode and print token totals and known-price
          estimates.

No network, credentials, account scan or desktop process is needed. Token prices
are supplied manually inline or in a read-only --pricing file as USD per 1,000,000
tokens; the calculator never changes or saves them. See `agenthud-cli cost --help`
or `agenthud-cli usage --help` for fields and units.";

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

const USAGE_HELP: &str = "\
agenthud-cli usage — read-only token/cost summary from an explicitly supplied AgentHUD SQLite

USAGE:
  agenthud-cli usage --source codex|claude|dsh|opencode|kimi|minimaxcode|copilot|gemini|zcode --db PATH [--from-ms N] [--to-ms N] [--pricing FILE] [--fx RATE] [--by-model] [--by-day]
  agenthud-cli usage --help

REQUIRED:
  --source codex|claude|dsh|opencode|kimi|minimaxcode|copilot|gemini|zcode
                          Which imported AgentHUD derived schema/row semantics to use.
  --db PATH               Existing AgentHUD-imported SQLite database (for example codex.sqlite
                          or claude.sqlite). PATH is used literally, including spaces or special
                          characters. For zcode, explicitly name the ZCode main database (normally
                          ~/.zcode/cli/db/db.sqlite); it is never auto-discovered and the
                          zcode_sessions derived mirror is rejected. The file is never created,
                          migrated or written.

OPTIONAL:
  --from-ms N             Inclusive lower bound for the selected source's started_at, in epoch milliseconds.
  --to-ms N               Exclusive upper bound for the selected source's started_at, in epoch milliseconds.
                          With neither bound, all rows are included; only supplying --from-ms or
                          --to-ms applies that side. Equal bounds are a valid empty range; from > to
                          is rejected. A started_at NULL row is not in a bounded range.
  --pricing FILE          Same read-only price table as `cost --pricing` (usd + optional metadata
                          version/note/hidden/cny). If omitted, tokens are still summarized but no
                          record is priced. An unknown model_id is unpriced, not an error; a real zero
                          price is a known zero. Pricing is looked up by model_id using the shared
                          desktop rules (case, provider prefix, '.'/'-' normalization).
  --fx RATE               Optional finite positive USD→CNY rate; adds fx_rate and cny totals/parts.
  --by-model              Opt in to a models array grouped by the exact raw model_id. Without this
                          flag output is unchanged and contains no model IDs. Empty/NULL model_id
                          rows share the unlabeled \"\" bucket. Price lookup still uses the shared
                          case/prefix/dot normalization, but differently normalized raw IDs remain
                          separate groups. Groups sort by total_tokens descending, then model_id
                          ascending. Empty ranges return models: []. Each object has model_id, the
                          same scope fields as the top level (records, priced_records,
                          unpriced_records, all five token fields, total, parts and optional cny)
                          plus cost_share.
  --by-day                Opt in to a days array grouped by the system-local calendar date
                          (YYYY-MM-DD) of started_at epoch milliseconds. Dates sort ascending;
                          only dates with records are returned and an empty range returns days: [].
                          Without this flag output is unchanged. It composes independently with
                          --by-model (both arrays, no day/model matrix); --by-day alone never
                          exposes model IDs. Each object has date plus the same scope fields as the
                          top level (records, priced/unpriced counts, all five token fields, total,
                          parts and optional cny); day groups do not have cost_share.
  -h, --help              Show this help.

READ-ONLY SNAPSHOT / WAL:
  The source file is read as bytes only. The command makes a private temporary snapshot of the
  main file plus an existing rollback journal or -wal sidecar, opens SQLite only on that snapshot,
  and removes it afterward. It never opens the source path through SQLite, creates no source
  database or -wal/-shm/journal sidecar, and performs no import or migration. A WAL whose committed
  records have not been checkpointed is included. If a -shm sidecar exists without its -wal file,
  the command fails instead of guessing that the main file is complete. WAL data without -shm is
  recoverable in the snapshot. Populated/rollback journals are also copied to the snapshot.
  This is a full-file copy for every source, including a large ZCode main database: elapsed time
  and temporary disk space scale with the complete main file plus WAL/journal size, so ensure
  the temporary directory has enough free space. There is no partial, incremental or row-limited
  copy. Validation was exercised only with synthetic fixtures matching the repository's known
  schema markers and key columns, not against real user databases or every historical version.
  A symlink --db is followed to its real file before locating sidecars. Source existence, length
  and mtime are compared before and after copying; any change fails and asks for a retry (this is
  not a promise of consistency with a concurrent writer). Invalid/unreadable SQLite, a missing
  model_usage/events table, or missing required token columns fail non-zero instead of silently counting zero.

TOKEN SEMANTICS (desktop session_inspect semantics):
  Only deduplicated rows for the selected source in the requested started_at range are counted. Each
  row is one record regardless of requests or retry_count; those fields are never multiplied into
  tokens or cost.
  input_tokens in the output is prompt-side: for zcode, codex, dsh, opencode and minimaxcode
  (included sources) it is raw input + cache write (raw input already includes cache read); for claude and
  kimi (separate sources) it is non-cache input + cache read + cache write. For copilot and
  gemini it is simply stored input because both already include cache read; copilot input also
  includes cache write, while Gemini cache_write_tokens is always 0 (its schema has no cache-write
  column). Gemini stored input already includes cached and tool tokens and stored output already
  includes thoughts: never add cached, tool or thoughts again. output_tokens, cache_read_tokens
  and cache_write_tokens are the clamped column totals and are also reported separately; do not
  add them to input_tokens again. opencode and minimaxcode always recompute total_tokens as
  prompt + output because older totals omitted cache writes; for claude, codex, dsh, kimi,
  zcode, claude, codex, dsh, kimi, copilot and gemini a positive
  computed_total_tokens wins, otherwise prompt + output is used.
  Copilot/Gemini reasoning_tokens is already part of output_tokens and is never added again.
  OpenCode and MiniMaxCode reported_cost_usd columns are never read or mixed into cost: costs are
  only estimates from the supplied --pricing table. A 0-token failed row still counts as a record.
  Negative stored counters are normalized to zero before both token totals and pricing (never
  producing negative cost). A positive count above the cost safety limit is rejected as
  unsupported data, not passed into pricing arithmetic.

SOURCE IDENTIFICATION (never guessed from file path or row content):
  Fixed source-specific index names attached to model_usage are authoritative: codex
  idx_codex_model_usage_started / idx_codex_mu_session; claude idx_claude_model_usage_started /
  idx_claude_model_usage_updated / idx_claude_mu_session; dsh idx_dsh_mu_started /
  idx_dsh_mu_updated / idx_dsh_mu_session; opencode idx_opencode_mu_started /
  idx_opencode_mu_updated / idx_opencode_mu_session; kimi idx_kimi_model_usage_started /
  idx_kimi_model_usage_updated / idx_kimi_mu_session; minimaxcode idx_minimaxcode_mu_started /
  idx_minimaxcode_mu_updated / idx_minimaxcode_mu_session. event_seq is a Codex column marker,
  but dedupe_key is shared by Claude, DSH, OpenCode, Kimi and MiniMaxCode and is not Claude-only.
  Conflicting markers, or explicit zcode-sessions / other unsupported source index markers, are
  rejected even when --source names a supported source. Old bare Codex/Claude tables (and an old
  dedupe_key-only Claude table) keep the explicit --source compatibility fallback. Unmarked DSH,
  OpenCode, Kimi or MiniMaxCode tables, and tables with only ambiguous other-source columns and no
  fixed source index, cannot be identified and are rejected. Copilot and Gemini share strict
  events-schema validation: events must be an ordinary real table with id INTEGER PRIMARY KEY,
  known columns, a non-partial UNIQUE(file,event_key) identity, fixed owned non-partial indexes,
  and canonical usage_total / model_usage views. The views must match the known AgentHUD
  copilot.sqlite or gemini-usage-*.sqlite definitions; arbitrary views are rejected. Their fixed
  queries read events directly and never execute those views. Copilot requires cp_time /
  cp_session / cp_identity and deduplicates across the whole database by event_key first (owner
  file=session_id preferred, otherwise the lexicographically smallest file), then applies
  legacy=0 and the time window. usage_total includes legacy rows while model_usage and this CLI
  exclude them. Gemini requires gem_time / gem_session / gem_identity and its distinct events
  columns; it deduplicates by event_key across the whole database first, preferring files ending
  in .jsonl via SQLite LIKE, otherwise the lexicographically smallest file, then applies only the
  time window. Each deduplicated row counts once; requests/retry_count is metadata and is never
  multiplied. Copilot and Gemini schemas are mutually rejected when the other --source is used.
  ZCode selects only its explicitly supplied ordinary real main-database model_usage table:
  the fixed non-partial main indexes model_usage_started_model_idx and
  model_usage_session_turn_idx must both be owned by model_usage and start with the known column
  prefixes (started_at, model_id) and (session_id, turn_id) respectively; trailing extra index
  columns are tolerated, while wrong order, wrong ownership and partial indexes are rejected.
  Required token/time key columns must be present. Path/file names are not evidence; unmarked
  tables, zcode_sessions mirror indexes (idx_zs_mu_*), other-source/conflicting markers and
  unsupported old structures are rejected. Optional newer timing/status/retry columns may be absent for
  older compatible ZCode tables. Every matching row counts once; retry_count
  is metadata. The zcode_sessions derived database is never opened or joined.
  File name, path and business content are never evidence.

OUTPUT:
  JSON: source, currency (USD), records, priced_records, unpriced_records, total_tokens,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, known-cost total and parts
  (non_cache_input, cache_read, cache_write, output). Known costs cover priced records only. If no
  record is priced (including no --pricing), total and parts are null, never zero; a real zero-price
  record is priced and yields numeric 0. --fx adds fx_rate and cny (whose total/parts are null when
  no record is priced). The default output never includes raw rows, model ids, session ids or
  database paths. With explicit --by-model, models[].model_id exposes only the original model id;
  raw rows, session ids and paths remain absent. Per-group cny is present with --fx even when its
  total/parts are null. cost_share is a fraction in 0..1 of the top-level known positive USD total
  (not a percent; multiply by 100 for percent): it is null when the group has no known price or
  when the top-level known total is not positive, while a known zero-price group with a positive
  denominator has cost_share 0. Group records/tokens/costs sum to the top-level totals; group
  orders and counts stay based on the requested time range. Explicit --by-day adds days[] sorted
  by local date (only recorded dates; empty range []); its groups omit cost_share and expose no
  model IDs by themselves. --by-model and --by-day are independent dimensions (no day/model
  matrix). Local dates honor the system timezone and DST across midnight, including pre-1970
  negative epoch milliseconds; --from-ms is inclusive and --to-ms is exclusive before grouping.
  Only with --by-day, a non-integer or out-of-range started_at fails clearly with no partial JSON;
  output without --by-day keeps its prior compatibility. Each row is still priced once in one
  scan and accumulated with the same checked rules into every enabled scope.

FAILURES:
  Bad/missing arguments, unknown sources, from > to, non-integer milliseconds, unreadable or invalid
  SQLite, unsupported schema, missing required columns, cost overflow and unreadable pricing tables
  exit non-zero; no partial JSON or input values are printed. Use '--' to stop option parsing; no
  positional arguments are accepted by usage. Required columns: started_at, model_id, input_tokens,
  output_tokens, cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens. Older
  imported tables without newer optional columns (session, timing, status, retry_count, project)
  are supported. Schema source markers are validated as described above: real Codex / Claude /
  DSH / OpenCode / Kimi / MiniMaxCode / ZCode tables reject a mismatched --source, conflicting or
  explicit other-source markers fail, legacy unmarked Codex/Claude follow explicit --source, and
  unmarked DSH/OpenCode/Kimi/MiniMaxCode are rejected. Copilot requires its known events table,
  owned cp_* indexes, canonical usage_total/model_usage views, and valid deduplicated event rows;
  Gemini requires its distinct known events table, owned gem_* indexes, and canonical
  usage_total/model_usage views from gemini-usage-*.sqlite, with valid deduplicated event rows.
  ZCode requires the explicit ZCode main table and its owned non-partial main indexes; mirror or
  unmarked/old structures are rejected.";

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
struct UsageScopeOutput {
    records: u64,
    priced_records: u64,
    unpriced_records: u64,
    total_tokens: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total: Option<f64>,
    parts: Option<PriceCostParts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cny: Option<BatchCnyOutput>,
}

#[derive(Debug, Serialize)]
struct UsageModelOutput {
    model_id: String,
    #[serde(flatten)]
    summary: UsageScopeOutput,
    cost_share: Option<f64>,
}

#[derive(Debug, Serialize)]
struct UsageDayOutput {
    date: String,
    #[serde(flatten)]
    summary: UsageScopeOutput,
}

#[derive(Debug, Serialize)]
struct UsageOutput {
    source: String,
    currency: &'static str,
    #[serde(flatten)]
    summary: UsageScopeOutput,
    #[serde(skip_serializing_if = "Option::is_none")]
    fx_rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    models: Option<Vec<UsageModelOutput>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    days: Option<Vec<UsageDayOutput>>,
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

struct DatabaseSnapshot {
    dir: PathBuf,
    main: PathBuf,
}

impl Drop for DatabaseSnapshot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

#[derive(Debug, Clone, PartialEq)]
struct SourceFileState {
    exists: bool,
    len: u64,
    modified: Option<SystemTime>,
}

#[derive(Debug, Clone, PartialEq)]
struct SnapshotStates {
    main: SourceFileState,
    wal: SourceFileState,
    shm: SourceFileState,
    journal: SourceFileState,
}

fn source_file_state(path: &Path, label: &str) -> Result<SourceFileState, CliError> {
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() => Ok(SourceFileState {
            exists: true,
            len: meta.len(),
            modified: meta.modified().ok(),
        }),
        Ok(_) => Err(CliError::data(format!(
            "SQLite {label} is not a regular file"
        ))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(SourceFileState {
            exists: false,
            len: 0,
            modified: None,
        }),
        Err(error) => Err(CliError::data(format!(
            "could not access SQLite {label}: {}",
            error.kind()
        ))),
    }
}

fn create_private_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder.create(path)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(path)
    }
}

fn create_snapshot_dir() -> Result<PathBuf, CliError> {
    let base = std::env::temp_dir();
    for attempt in 0..16u32 {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let dir = base.join(format!(
            "agenthud-usage-{}-{nanos}-{attempt}",
            std::process::id()
        ));
        match create_private_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(CliError::data(format!(
                    "could not create private database snapshot: {}",
                    error.kind()
                )))
            }
        }
    }
    Err(CliError::data("could not create private database snapshot"))
}

fn copy_snapshot_file(from: &Path, to: &Path) -> Result<(), CliError> {
    let mut input = File::open(from).map_err(|error| {
        CliError::data(format!(
            "could not read SQLite snapshot source: {}",
            error.kind()
        ))
    })?;
    let mut output = File::create(to).map_err(|error| {
        CliError::data(format!(
            "could not create private SQLite snapshot: {}",
            error.kind()
        ))
    })?;
    io::copy(&mut input, &mut output).map_err(|error| {
        CliError::data(format!("could not copy SQLite snapshot: {}", error.kind()))
    })?;
    Ok(())
}

fn snapshot_database(path: &Path) -> Result<DatabaseSnapshot, CliError> {
    // SQLite names sidecars after the real database file, so follow a symlink
    // before looking for -wal/-shm/-journal (the path itself is never printed).
    let real_path = fs::canonicalize(path).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            CliError::data("database file does not exist")
        } else {
            CliError::data(format!("could not resolve database path: {}", error.kind()))
        }
    })?;
    let wal = sidecar_path(&real_path, "-wal");
    let shm = sidecar_path(&real_path, "-shm");
    let journal = sidecar_path(&real_path, "-journal");
    let main_state = source_file_state(&real_path, "database file")?;
    if !main_state.exists {
        return Err(CliError::data("database file does not exist"));
    }
    let wal_state = source_file_state(&wal, "-wal sidecar")?;
    let shm_state = source_file_state(&shm, "-shm sidecar")?;
    let journal_state = source_file_state(&journal, "-journal sidecar")?;
    if shm_state.exists && !wal_state.exists {
        return Err(CliError::data(
            "missing SQLite WAL sidecar: shared-memory file exists without -wal; refusing to read a possibly stale main file",
        ));
    }
    let before = SnapshotStates {
        main: main_state,
        wal: wal_state.clone(),
        shm: shm_state,
        journal: journal_state.clone(),
    };

    let dir = create_snapshot_dir()?;
    let snapshot = DatabaseSnapshot {
        main: dir.join("snapshot.sqlite"),
        dir,
    };
    copy_snapshot_file(&real_path, &snapshot.main)?;
    if before.wal.exists {
        copy_snapshot_file(&wal, &sidecar_path(&snapshot.main, "-wal"))?;
    }
    if before.journal.exists {
        copy_snapshot_file(&journal, &sidecar_path(&snapshot.main, "-journal"))?;
    }
    let after = SnapshotStates {
        main: source_file_state(&real_path, "database file")?,
        wal: source_file_state(&wal, "-wal sidecar")?,
        shm: source_file_state(&shm, "-shm sidecar")?,
        journal: source_file_state(&journal, "-journal sidecar")?,
    };
    if before != after {
        return Err(CliError::data(
            "source SQLite files changed while snapshotting; retry when the database is not being written",
        ));
    }
    Ok(snapshot)
}

#[derive(Debug, Default)]
struct UsageAccumulator {
    records: u64,
    priced_records: u64,
    unpriced_records: u64,
    total_tokens: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total: f64,
    parts: PriceCostParts,
    total_cny: f64,
    parts_cny: PriceCostParts,
    models: Option<BTreeMap<String, UsageAccumulator>>,
    days: Option<BTreeMap<String, UsageAccumulator>>,
}

#[derive(Debug, Clone, Copy)]
struct UsageRowCost {
    total: f64,
    parts: PriceCostParts,
    cny: Option<(f64, PriceCostParts)>,
}

fn checked_add_counter(target: &mut u64, label: &str) -> Result<(), CliError> {
    *target = target
        .checked_add(1)
        .ok_or_else(|| CliError::data(format!("{label} overflow")))?;
    Ok(())
}

fn checked_add_tokens(target: &mut i64, value: i64, label: &str) -> Result<(), CliError> {
    *target = target
        .checked_add(value)
        .ok_or_else(|| CliError::data(format!("{label} overflow")))?;
    Ok(())
}

fn add_usage_cost(
    scope_total: &mut f64,
    scope_parts: &mut PriceCostParts,
    total: f64,
    parts: PriceCostParts,
) -> Result<(), CliError> {
    let next_total = *scope_total + total;
    let next_parts = PriceCostParts {
        non_cache_input: scope_parts.non_cache_input + parts.non_cache_input,
        cache_read: scope_parts.cache_read + parts.cache_read,
        cache_write: scope_parts.cache_write + parts.cache_write,
        output: scope_parts.output + parts.output,
    };
    if !next_total.is_finite() || !parts_are_finite(&next_parts) {
        return Err(CliError::data("aggregate cost overflow"));
    }
    *scope_total = next_total;
    *scope_parts = next_parts;
    Ok(())
}

impl UsageAccumulator {
    #[allow(clippy::too_many_arguments)]
    fn add_row(
        &mut self,
        source: &str,
        model_id: &str,
        raw_input: i64,
        raw_output: i64,
        raw_cache_read: i64,
        raw_cache_write: i64,
        raw_total: i64,
        pricing: Option<&PriceTable>,
        fx: Option<f64>,
        day_key: Option<&str>,
    ) -> Result<(), CliError> {
        let normalized = [
            normalize_usage_counter(raw_input)?,
            normalize_usage_counter(raw_output)?,
            normalize_usage_counter(raw_cache_read)?,
            normalize_usage_counter(raw_cache_write)?,
            normalize_usage_counter(raw_total)?,
        ];
        let [raw_input, raw_output, raw_cache_read, raw_cache_write, raw_total] = normalized;
        let prompt = prompt_tokens_of(source, raw_input, raw_cache_read, raw_cache_write);
        let tokens = total_tokens_of(source, prompt, raw_output, raw_total);
        let known = pricing.and_then(|table| {
            priced_cost_parts_for_model(
                table,
                model_id,
                source,
                raw_input,
                raw_output,
                raw_cache_read,
                raw_cache_write,
                raw_total,
            )
        });
        // Price lookup and currency conversion happen exactly once per row;
        // the same estimate is added to the top-level and model scopes.
        let cost = match known {
            Some((total, parts)) => {
                if !total.is_finite() || !parts_are_finite(&parts) {
                    return Err(CliError::data(
                        "computed cost is not finite; database token values or prices are too large",
                    ));
                }
                let cny = match fx {
                    Some(rate) => Some(convert_cost(total, parts, rate)?),
                    None => None,
                };
                Some(UsageRowCost { total, parts, cny })
            }
            None => None,
        };
        self.add_scope_row(
            prompt,
            raw_output,
            raw_cache_read,
            raw_cache_write,
            tokens,
            cost,
        )?;
        if let Some(models) = &mut self.models {
            models
                .entry(model_id.to_string())
                .or_default()
                .add_scope_row(
                    prompt,
                    raw_output,
                    raw_cache_read,
                    raw_cache_write,
                    tokens,
                    cost,
                )?;
        }
        if let (Some(days), Some(day_key)) = (&mut self.days, day_key) {
            days.entry(day_key.to_string()).or_default().add_scope_row(
                prompt,
                raw_output,
                raw_cache_read,
                raw_cache_write,
                tokens,
                cost,
            )?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn add_scope_row(
        &mut self,
        prompt: i64,
        output: i64,
        cache_read: i64,
        cache_write: i64,
        tokens: i64,
        cost: Option<UsageRowCost>,
    ) -> Result<(), CliError> {
        checked_add_counter(&mut self.records, "record count")?;
        checked_add_tokens(&mut self.total_tokens, tokens, "total_tokens")?;
        checked_add_tokens(&mut self.input_tokens, prompt, "input_tokens")?;
        checked_add_tokens(&mut self.output_tokens, output, "output_tokens")?;
        checked_add_tokens(&mut self.cache_read_tokens, cache_read, "cache_read_tokens")?;
        checked_add_tokens(
            &mut self.cache_write_tokens,
            cache_write,
            "cache_write_tokens",
        )?;
        if let Some(cost) = cost {
            checked_add_counter(&mut self.priced_records, "priced record count")?;
            add_usage_cost(&mut self.total, &mut self.parts, cost.total, cost.parts)?;
            if let Some((cny_total, cny_parts)) = cost.cny {
                add_usage_cost(
                    &mut self.total_cny,
                    &mut self.parts_cny,
                    cny_total,
                    cny_parts,
                )?;
            }
        } else {
            checked_add_counter(&mut self.unpriced_records, "unpriced record count")?;
        }
        Ok(())
    }

    fn scope_output(&self, fx: Option<f64>) -> UsageScopeOutput {
        let has_priced = self.priced_records > 0;
        let cny = fx.map(|_| BatchCnyOutput {
            currency: "CNY",
            total: has_priced.then_some(self.total_cny),
            parts: has_priced.then_some(self.parts_cny),
        });
        UsageScopeOutput {
            records: self.records,
            priced_records: self.priced_records,
            unpriced_records: self.unpriced_records,
            total_tokens: self.total_tokens,
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cache_read_tokens: self.cache_read_tokens,
            cache_write_tokens: self.cache_write_tokens,
            total: has_priced.then_some(self.total),
            parts: has_priced.then_some(self.parts),
            cny,
        }
    }

    fn into_output(self, source: &str, fx: Option<f64>) -> UsageOutput {
        let denominator = (self.priced_records > 0 && self.total > 0.0).then_some(self.total);
        let models = self.models.as_ref().map(|groups| {
            let mut outputs: Vec<UsageModelOutput> = groups
                .iter()
                .map(|(model_id, group)| {
                    let summary = group.scope_output(fx);
                    let cost_share = summary
                        .total
                        .and_then(|total| denominator.map(|denominator| total / denominator));
                    UsageModelOutput {
                        model_id: model_id.clone(),
                        summary,
                        cost_share,
                    }
                })
                .collect();
            outputs.sort_by(|a, b| {
                b.summary
                    .total_tokens
                    .cmp(&a.summary.total_tokens)
                    .then_with(|| a.model_id.cmp(&b.model_id))
            });
            outputs
        });
        let days = self.days.as_ref().map(|groups| {
            groups
                .iter()
                .map(|(date, group)| UsageDayOutput {
                    date: date.clone(),
                    summary: group.scope_output(fx),
                })
                .collect()
        });
        UsageOutput {
            source: source.to_string(),
            currency: "USD",
            summary: self.scope_output(fx),
            fx_rate: fx,
            models,
            days,
        }
    }
}

fn normalize_usage_counter(raw: i64) -> Result<i64, CliError> {
    if raw < 0 {
        Ok(0)
    } else if raw > MAX_TOKENS {
        Err(CliError::data(
            "model_usage token count exceeds the supported cost safety range",
        ))
    } else {
        Ok(raw)
    }
}

fn usage_local_day(started_at_ms: i64) -> Result<String, CliError> {
    // `DateTime<Local>::date_naive()` can panic near the NaiveDate boundary
    // if adding the local offset overflows. Filter by UTC year well inside the
    // chrono range first, then validate the resolved local year.
    let utc = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(started_at_ms).ok_or_else(
        || {
            CliError::data(
                "model_usage started_at is outside the supported local-date range; cannot group by day",
            )
        },
    )?;
    if !(-1..=10000).contains(&utc.year()) {
        return Err(CliError::data(
            "model_usage started_at is outside the supported local-date range; cannot group by day",
        ));
    }
    let local = Local
        .timestamp_millis_opt(started_at_ms)
        .single()
        .ok_or_else(|| {
            CliError::data(
                "model_usage started_at is outside the supported local-date range; cannot group by day",
            )
        })?;
    let date = local.date_naive();
    if !(0..=9999).contains(&date.year()) {
        return Err(CliError::data(
            "model_usage started_at cannot be formatted as a YYYY-MM-DD local date; cannot group by day",
        ));
    }
    Ok(date.format("%Y-%m-%d").to_string())
}

/// Fixed index names created by AgentHUD's source importers on `model_usage`.
/// Only names attached to `model_usage` in sqlite_master count as evidence.
fn usage_source_from_index_name(name: &str) -> Option<&'static str> {
    match name.to_ascii_lowercase().as_str() {
        "idx_codex_model_usage_started" | "idx_codex_mu_session" => Some("codex"),
        "idx_claude_model_usage_started"
        | "idx_claude_model_usage_updated"
        | "idx_claude_mu_session" => Some("claude"),
        "idx_dsh_mu_started" | "idx_dsh_mu_updated" | "idx_dsh_mu_session" => Some("dsh"),
        "idx_opencode_mu_started" | "idx_opencode_mu_updated" | "idx_opencode_mu_session" => {
            Some("opencode")
        }
        "idx_kimi_model_usage_started" | "idx_kimi_model_usage_updated" | "idx_kimi_mu_session" => {
            Some("kimi")
        }
        "idx_minimaxcode_mu_started"
        | "idx_minimaxcode_mu_updated"
        | "idx_minimaxcode_mu_session" => Some("minimaxcode"),
        "idx_zs_mu_session" | "idx_zs_mu_time" => Some("zcode_sessions"),
        "model_usage_started_model_idx" | "model_usage_session_turn_idx" => Some("zcode"),
        _ => None,
    }
}

/// Validate the requested source against desktop-created schema markers.
///
/// `dedupe_key` is shared by Claude, DSH, OpenCode, Kimi and MiniMaxCode, so
/// it cannot identify a source on its own. Fixed source index names are
/// authoritative. `event_seq` remains a Codex marker. A bare legacy table
/// (and a bare `dedupe_key` table) keeps the historical Codex/Claude
/// compatibility; OpenCode/DSH require an identifying source marker.
fn validate_usage_source_markers(
    columns: &BTreeSet<String>,
    index_names: &[String],
    requested: &str,
) -> Result<(), CliError> {
    let has_event_seq = columns.contains("event_seq");
    let has_dedupe_key = columns.contains("dedupe_key");
    let has_reported_cost = columns.contains("reported_cost_usd");
    let has_delegation_depth = columns.contains("delegation_depth");

    if has_event_seq && has_dedupe_key {
        return Err(CliError::data(
            "model_usage schema is ambiguous: both event_seq and dedupe_key are present",
        ));
    }

    let mut indexed_sources = BTreeSet::new();
    for name in index_names {
        if let Some(source) = usage_source_from_index_name(name) {
            indexed_sources.insert(source);
        }
    }
    if indexed_sources.len() > 1 {
        let markers: Vec<&str> = indexed_sources.iter().copied().collect();
        return Err(CliError::data(format!(
            "model_usage schema is ambiguous: conflicting source index markers ({}) with --source {requested}",
            markers.join(", ")
        )));
    }

    if let Some(marker_source) = indexed_sources.iter().next().copied() {
        if !USAGE_SOURCES.contains(&marker_source) {
            return Err(CliError::data(format!(
                "model_usage schema has an explicit {marker_source} source index marker, not one of the supported {USAGE_SOURCE_LIST} schemas"
            )));
        }
        let incompatible_columns = match marker_source {
            "codex" => has_dedupe_key || has_reported_cost || has_delegation_depth,
            "claude" => has_event_seq || has_reported_cost || has_delegation_depth,
            "dsh" => has_event_seq || has_reported_cost,
            "opencode" => has_event_seq,
            "kimi" => has_event_seq || has_reported_cost || has_delegation_depth,
            "minimaxcode" => has_event_seq,
            _ => false,
        };
        if incompatible_columns {
            return Err(CliError::data(format!(
                "model_usage schema is ambiguous: {marker_source} source index marker conflicts with other-source column markers"
            )));
        }
        if marker_source != requested {
            return Err(CliError::data(format!(
                "model_usage schema has a {marker_source} source index marker but --source {requested} was selected; use --source {marker_source}"
            )));
        }
        return Ok(());
    }

    if has_event_seq {
        if has_reported_cost || has_delegation_depth {
            return Err(CliError::data(
                "model_usage schema is ambiguous: codex event_seq conflicts with other-source column markers",
            ));
        }
        if requested != "codex" {
            return Err(CliError::data(format!(
                "model_usage schema has codex event_seq evidence but --source {requested} was selected; use --source codex"
            )));
        }
        return Ok(());
    }

    if has_dedupe_key {
        if has_reported_cost || has_delegation_depth {
            return Err(CliError::data(
                "model_usage has dedupe_key and other-source column markers but no recognized source index marker; cannot distinguish opencode/dsh/kimi/minimaxcode from another importer",
            ));
        }
        if requested == "claude" {
            return Ok(());
        }
        return Err(CliError::data(format!(
            "model_usage has legacy dedupe_key schema but no recognized source index marker; only legacy --source claude is accepted, not --source {requested}"
        )));
    }

    if has_reported_cost || has_delegation_depth {
        return Err(CliError::data(
            "model_usage has other-source column markers but no recognized source index marker; cannot identify its source",
        ));
    }

    if matches!(requested, "codex" | "claude") {
        return Ok(());
    }
    Err(CliError::data(format!(
        "model_usage has no recognized source index marker; unmarked legacy databases are supported only with --source codex or --source claude, not --source {requested}"
    )))
}

const ZCODE_MAIN_INDEXES: [(&str, &[&str]); 2] = [
    ("model_usage_started_model_idx", &["started_at", "model_id"]),
    ("model_usage_session_turn_idx", &["session_id", "turn_id"]),
];

fn validate_zcode_main_usage_schema(
    conn: &Connection,
    columns: &BTreeSet<String>,
    index_names: &[String],
) -> Result<(), CliError> {
    let Some((kind, _, table_sql)) = schema_object(conn, "model_usage", "zcode")? else {
        return Err(CliError::data(
            "zcode usage requires an explicit ZCode main-database model_usage table",
        ));
    };
    if kind != "table" {
        return Err(CliError::data(
            "zcode main-database model_usage must be a real table, not a view",
        ));
    }
    let table_sql: String = table_sql
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect::<String>()
        .to_ascii_lowercase();
    if !table_sql.starts_with("createtable") {
        return Err(CliError::data(
            "zcode main-database model_usage must be an ordinary table, not a virtual table",
        ));
    }

    let marker_sources: BTreeSet<&str> = index_names
        .iter()
        .filter_map(|name| usage_source_from_index_name(name))
        .collect();
    if marker_sources.len() > 1 {
        let markers: Vec<&str> = marker_sources.iter().copied().collect();
        return Err(CliError::data(format!(
            "zcode schema has conflicting source index markers ({}) on model_usage",
            markers.join(", ")
        )));
    }
    if let Some(marker) = marker_sources.iter().next().copied() {
        if marker == "zcode_sessions" {
            return Err(CliError::data(
                "zcode usage requires the ZCode main database, not the zcode_sessions mirror; --source zcode never reads the mirror",
            ));
        }
        if marker != "zcode" {
            return Err(CliError::data(format!(
                "model_usage has a {marker} source index marker, not a ZCode main-database schema; --source zcode cannot read it; use --source {marker}"
            )));
        }
    }
    for column in [
        "event_seq",
        "dedupe_key",
        "reported_cost_usd",
        "delegation_depth",
    ] {
        if columns.contains(column) {
            return Err(CliError::data(format!(
                "zcode main-database model_usage has a conflicting imported-source column marker: {column}"
            )));
        }
    }

    let mut index_list = Vec::new();
    {
        let mut stmt = conn
            .prepare("PRAGMA index_list(model_usage)")
            .map_err(|_| CliError::data("could not inspect zcode model_usage indexes"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(1)?, row.get::<_, i64>(4)?))
            })
            .map_err(|_| CliError::data("could not inspect zcode model_usage indexes"))?;
        for row in rows {
            index_list.push(
                row.map_err(|_| CliError::data("could not inspect zcode model_usage indexes"))?,
            );
        }
    }
    for (name, expected) in ZCODE_MAIN_INDEXES {
        let Some((actual_name, partial)) = index_list
            .iter()
            .find(|(index, _)| index.eq_ignore_ascii_case(name))
        else {
            if let Some((kind, table, _)) = schema_object(conn, name, "zcode")? {
                if kind == "index" && table != "model_usage" {
                    return Err(CliError::data(format!(
                        "zcode index {name} must belong to the model_usage table"
                    )));
                }
            }
            return Err(CliError::data(format!(
                "zcode main-database schema is missing required model_usage index {name}; zcode_sessions mirror and unmarked tables are rejected"
            )));
        };
        if *partial != 0 {
            return Err(CliError::data(format!(
                "zcode index {name} must be a non-partial index on model_usage"
            )));
        }
        let columns = index_columns(conn, actual_name, "zcode")?;
        let actual: Vec<&str> = columns.iter().map(String::as_str).collect();
        if actual.as_slice().get(..expected.len()) != Some(expected) {
            return Err(CliError::data(format!(
                "zcode index {name} does not start with the known main-database column prefix"
            )));
        }
    }
    Ok(())
}

const COPILOT_EVENT_COLUMNS: [(&str, &str); 16] = [
    ("id", "INTEGER"),
    ("file", "TEXT"),
    ("event_key", "TEXT"),
    ("session_id", "TEXT"),
    ("started_at", "INTEGER"),
    ("model_id", "TEXT"),
    ("input_tokens", "INTEGER"),
    ("output_tokens", "INTEGER"),
    ("cache_read_input_tokens", "INTEGER"),
    ("cache_creation_input_tokens", "INTEGER"),
    ("reasoning_tokens", "INTEGER"),
    ("computed_total_tokens", "INTEGER"),
    ("requests", "INTEGER"),
    ("legacy", "INTEGER"),
    ("cwd", "TEXT"),
    ("project_key", "TEXT"),
];

const GEMINI_EVENT_COLUMNS: [(&str, &str); 13] = [
    ("id", "INTEGER"),
    ("file", "TEXT"),
    ("event_key", "TEXT"),
    ("session_id", "TEXT"),
    ("started_at", "INTEGER"),
    ("model_id", "TEXT"),
    ("input_tokens", "INTEGER"),
    ("output_tokens", "INTEGER"),
    ("cache_read_input_tokens", "INTEGER"),
    ("reasoning_tokens", "INTEGER"),
    ("computed_total_tokens", "INTEGER"),
    ("cwd", "TEXT"),
    ("project_key", "TEXT"),
];

const COPILOT_VIEWS: [(&str, &str); 2] = [
    (
        "usage_total",
        "CREATE VIEW usage_total AS SELECT e.*, 'github-copilot' AS provider_id, \
         NULL AS duration_ms FROM events e WHERE e.id = (SELECT c.id FROM events c \
         WHERE c.event_key=e.event_key ORDER BY (c.file=c.session_id) DESC, c.file LIMIT 1)",
    ),
    (
        "model_usage",
        "CREATE VIEW model_usage AS SELECT *,id AS rowid FROM usage_total WHERE legacy=0",
    ),
];

const GEMINI_VIEWS: [(&str, &str); 2] = [
    (
        "usage_total",
        "CREATE VIEW usage_total AS SELECT e.*, 'google' AS provider_id, 1 AS requests, \
         0 AS cache_creation_input_tokens, NULL AS duration_ms FROM events e WHERE e.id = (\
         SELECT c.id FROM events c WHERE c.event_key=e.event_key \
         ORDER BY (c.file LIKE '%.jsonl') DESC, c.file LIMIT 1)",
    ),
    (
        "model_usage",
        "CREATE VIEW model_usage AS SELECT *,id AS rowid FROM usage_total",
    ),
];

const COPILOT_INDEXES: [(&str, &[&str]); 3] = [
    ("cp_time", &["started_at"]),
    ("cp_session", &["session_id"]),
    ("cp_identity", &["event_key", "file"]),
];

const GEMINI_INDEXES: [(&str, &[&str]); 3] = [
    ("gem_time", &["started_at"]),
    ("gem_session", &["session_id"]),
    ("gem_identity", &["event_key", "file"]),
];

struct EventsUsageSpec {
    source: &'static str,
    schema_label: &'static str,
    event_columns: &'static [(&'static str, &'static str)],
    indexes: &'static [(&'static str, &'static [&'static str])],
    views: &'static [(&'static str, &'static str)],
    cache_write_sql: &'static str,
    dedupe_order: &'static str,
    row_filter: &'static str,
}

const COPILOT_USAGE_SPEC: EventsUsageSpec = EventsUsageSpec {
    source: "copilot",
    schema_label: "copilot.sqlite",
    event_columns: &COPILOT_EVENT_COLUMNS,
    indexes: &COPILOT_INDEXES,
    views: &COPILOT_VIEWS,
    cache_write_sql: "COALESCE(e.cache_creation_input_tokens,0)",
    dedupe_order: "(c.file = c.session_id) DESC, c.file",
    row_filter: " AND e.legacy = 0",
};

const GEMINI_USAGE_SPEC: EventsUsageSpec = EventsUsageSpec {
    source: "gemini",
    schema_label: "gemini-usage-*.sqlite",
    event_columns: &GEMINI_EVENT_COLUMNS,
    indexes: &GEMINI_INDEXES,
    views: &GEMINI_VIEWS,
    cache_write_sql: "0",
    dedupe_order: "(c.file LIKE '%.jsonl') DESC, c.file",
    row_filter: "",
};

fn events_usage_spec(source: &str) -> Option<&'static EventsUsageSpec> {
    match source {
        "copilot" => Some(&COPILOT_USAGE_SPEC),
        "gemini" => Some(&GEMINI_USAGE_SPEC),
        _ => None,
    }
}

fn events_view_sql(sql: &str) -> String {
    let compact: String = sql
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect::<String>()
        .to_ascii_lowercase();
    compact
        .trim_end_matches(';')
        .replacen("createviewifnotexists", "createview", 1)
}

fn schema_object(
    conn: &Connection,
    name: &str,
    source: &str,
) -> Result<Option<(String, String, String)>, CliError> {
    conn.query_row(
        "SELECT type, COALESCE(tbl_name,''), COALESCE(sql,'') FROM sqlite_master WHERE name = ?1",
        rusqlite::params![name],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .optional()
    .map_err(|_| CliError::data(format!("could not inspect {source} SQLite schema")))
}

fn index_columns(conn: &Connection, index: &str, source: &str) -> Result<Vec<String>, CliError> {
    let mut stmt = conn
        .prepare("SELECT name FROM pragma_index_info(?1) ORDER BY seqno")
        .map_err(|_| CliError::data(format!("could not inspect {source} indexes")))?;
    let rows = stmt
        .query_map(rusqlite::params![index], |row| {
            Ok(row.get::<_, Option<String>>(0)?.unwrap_or_default())
        })
        .map_err(|_| CliError::data(format!("could not inspect {source} indexes")))?;
    let mut columns = Vec::new();
    for column in rows {
        columns.push(
            column.map_err(|_| CliError::data(format!("could not inspect {source} indexes")))?,
        );
    }
    Ok(columns)
}

fn validate_events_usage_schema(conn: &Connection, spec: &EventsUsageSpec) -> Result<(), CliError> {
    let source = spec.source;
    let Some((kind, _, table_sql)) = schema_object(conn, "events", source)? else {
        return Err(CliError::data(format!(
            "{source} schema is missing the required real events table"
        )));
    };
    if kind != "table" {
        return Err(CliError::data(format!(
            "{source} schema events must be a real table, not a view or virtual table"
        )));
    }
    let table_sql: String = table_sql
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect::<String>()
        .to_ascii_lowercase();
    if !table_sql.starts_with("createtable") {
        return Err(CliError::data(format!(
            "{source} schema events must be an ordinary table, not a virtual table"
        )));
    }

    let mut columns = Vec::new();
    {
        let mut stmt = conn
            .prepare("PRAGMA table_info(events)")
            .map_err(|_| CliError::data(format!("could not inspect {source} events schema")))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?.to_ascii_uppercase(),
                    row.get::<_, i64>(5)?,
                ))
            })
            .map_err(|_| CliError::data(format!("could not inspect {source} events schema")))?;
        for column in rows {
            columns.push(column.map_err(|_| {
                CliError::data(format!("could not inspect {source} events schema"))
            })?);
        }
    }
    let actual_columns: Vec<(&str, &str)> = columns
        .iter()
        .map(|(name, kind, _)| (name.as_str(), kind.as_str()))
        .collect();
    if actual_columns != spec.event_columns {
        return Err(CliError::data(format!(
            "{source} events table does not match the known AgentHUD {} columns",
            spec.schema_label
        )));
    }
    if columns[0].2 != 1 || columns[1..].iter().any(|(_, _, pk)| *pk != 0) {
        return Err(CliError::data(format!(
            "{source} events table must have id INTEGER PRIMARY KEY and no other primary key columns"
        )));
    }

    let mut index_list = Vec::new();
    {
        let mut stmt = conn
            .prepare("PRAGMA index_list(events)")
            .map_err(|_| CliError::data(format!("could not inspect {source} indexes")))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(4)?,
                ))
            })
            .map_err(|_| CliError::data(format!("could not inspect {source} indexes")))?;
        for row in rows {
            index_list.push(
                row.map_err(|_| CliError::data(format!("could not inspect {source} indexes")))?,
            );
        }
    }
    let mut unique_identity = false;
    for (name, unique, partial) in &index_list {
        if *unique != 0 && *partial == 0 {
            let columns = index_columns(conn, name, source)?;
            if columns == ["file", "event_key"] {
                unique_identity = true;
            }
        }
    }
    if !unique_identity {
        return Err(CliError::data(format!(
            "{source} events table is missing its UNIQUE(file,event_key) identity constraint"
        )));
    }

    for (name, expected) in spec.indexes {
        let Some((kind, table, _)) = schema_object(conn, name, source)? else {
            return Err(CliError::data(format!(
                "{source} schema is missing required events index {name}"
            )));
        };
        if kind != "index" || table != "events" {
            return Err(CliError::data(format!(
                "{source} index {name} must belong to the events table"
            )));
        }
        let Some((_, _, partial)) = index_list.iter().find(|(index, _, _)| index == name) else {
            return Err(CliError::data(format!(
                "{source} index {name} is missing from the events index list"
            )));
        };
        if *partial != 0 {
            return Err(CliError::data(format!(
                "{source} index {name} must be a non-partial index on events"
            )));
        }
        let columns = index_columns(conn, name, source)?;
        let actual: Vec<&str> = columns.iter().map(String::as_str).collect();
        if actual.as_slice() != *expected {
            return Err(CliError::data(format!(
                "{source} index {name} does not match the known events columns"
            )));
        }
    }

    for (name, expected_sql) in spec.views {
        let Some((kind, _, sql)) = schema_object(conn, name, source)? else {
            return Err(CliError::data(format!(
                "{source} schema is missing required view {name}"
            )));
        };
        if kind != "view" {
            return Err(CliError::data(format!(
                "{source} schema object {name} must be a view"
            )));
        }
        if events_view_sql(&sql) != events_view_sql(expected_sql) {
            return Err(CliError::data(format!(
                "{source} view {name} does not match the known AgentHUD {} definition",
                spec.schema_label
            )));
        }
    }
    Ok(())
}

fn events_usage_query(
    spec: &EventsUsageSpec,
    from_ms: Option<i64>,
    to_ms: Option<i64>,
    bounds: &mut Vec<i64>,
) -> String {
    // Fixed SQL reproduces model_usage from events directly without executing
    // stored views. Deduplication happens across all rows before row filters
    // and the time window.
    let mut sql = format!(
        "SELECT COALESCE(e.input_tokens,0), COALESCE(e.output_tokens,0), \
         COALESCE(e.cache_read_input_tokens,0), {}, \
         COALESCE(e.computed_total_tokens,0), COALESCE(e.model_id,''), e.started_at \
         FROM events e WHERE e.id = (SELECT c.id FROM events c \
         WHERE c.event_key = e.event_key ORDER BY {} LIMIT 1){}",
        spec.cache_write_sql, spec.dedupe_order, spec.row_filter
    );
    if let Some(from) = from_ms {
        bounds.push(from);
        sql.push_str(" AND e.started_at >= ?");
    }
    if let Some(to) = to_ms {
        bounds.push(to);
        sql.push_str(" AND e.started_at < ?");
    }
    sql
}

fn query_usage(
    source: &str,
    db: &Path,
    from_ms: Option<i64>,
    to_ms: Option<i64>,
    pricing: Option<&PriceTable>,
    fx: Option<f64>,
    by_model: bool,
    by_day: bool,
) -> Result<UsageOutput, CliError> {
    let snapshot = snapshot_database(db)?;
    let conn = Connection::open(&snapshot.main)
        .map_err(|_| CliError::data("could not open SQLite database snapshot"))?;

    let mut bounds = Vec::new();
    let sql = if let Some(spec) = events_usage_spec(source) {
        validate_events_usage_schema(&conn, spec)?;
        events_usage_query(spec, from_ms, to_ms, &mut bounds)
    } else {
        let table_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'model_usage'",
                [],
                |row| row.get(0),
            )
            .map_err(|_| {
                CliError::data(
                    "could not inspect SQLite database (unsupported, corrupt or not a database)",
                )
            })?;
        if table_count == 0 {
            return Err(CliError::data(format!(
                "SQLite database has no model_usage table; expected an AgentHUD-imported {USAGE_SOURCE_LIST} database"
            )));
        }

        let mut columns = BTreeSet::new();
        {
            let mut stmt = conn
                .prepare("PRAGMA table_info(model_usage)")
                .map_err(|_| CliError::data("could not inspect model_usage schema"))?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|_| CliError::data("could not inspect model_usage schema"))?;
            for column in rows {
                columns.insert(
                    column.map_err(|_| CliError::data("could not inspect model_usage schema"))?,
                );
            }
        }
        let mut index_names = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'model_usage'",
                )
                .map_err(|_| CliError::data("could not inspect model_usage indexes"))?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|_| CliError::data("could not inspect model_usage indexes"))?;
            for name in rows {
                index_names.push(
                    name.map_err(|_| CliError::data("could not inspect model_usage indexes"))?,
                );
            }
        }
        if source == "zcode" {
            validate_zcode_main_usage_schema(&conn, &columns, &index_names)?;
        } else {
            validate_usage_source_markers(&columns, &index_names, source)?;
        }
        let required = [
            "started_at",
            "model_id",
            "input_tokens",
            "output_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
            "computed_total_tokens",
        ];
        let missing: Vec<&str> = required
            .iter()
            .filter(|column| !columns.contains(**column))
            .copied()
            .collect();
        if !missing.is_empty() {
            let table = if source == "zcode" {
                "zcode main-database model_usage"
            } else {
                "SQLite model_usage table"
            };
            return Err(CliError::data(format!(
                "{table} is missing required column(s): {}",
                missing.join(", ")
            )));
        }
        let mut sql = String::from(
            "SELECT COALESCE(input_tokens,0), COALESCE(output_tokens,0), \
             COALESCE(cache_read_input_tokens,0), COALESCE(cache_creation_input_tokens,0), \
             COALESCE(computed_total_tokens,0), COALESCE(model_id,''), started_at FROM model_usage",
        );
        if let Some(from) = from_ms {
            bounds.push(from);
            sql.push_str(" WHERE started_at >= ?");
        }
        if let Some(to) = to_ms {
            bounds.push(to);
            sql.push_str(if from_ms.is_some() {
                " AND "
            } else {
                " WHERE "
            });
            sql.push_str("started_at < ?");
        }
        sql
    };
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|_| CliError::data("could not prepare model_usage query (unsupported schema)"))?;
    let mut rows = stmt
        .query(rusqlite::params_from_iter(bounds.iter()))
        .map_err(|_| {
            CliError::data(
                "could not read model_usage rows (unsupported schema or corrupt database)",
            )
        })?;
    let mut accumulator = UsageAccumulator::default();
    if by_model {
        accumulator.models = Some(BTreeMap::new());
    }
    if by_day {
        accumulator.days = Some(BTreeMap::new());
    }
    while let Some(row) = rows.next().map_err(|_| {
        CliError::data("could not read model_usage rows (unsupported schema or corrupt database)")
    })? {
        let read_error =
            |_| CliError::data("model_usage token and model columns have unexpected types");
        let raw_input: i64 = row.get(0).map_err(read_error)?;
        let raw_output: i64 = row.get(1).map_err(read_error)?;
        let raw_cache_read: i64 = row.get(2).map_err(read_error)?;
        let raw_cache_write: i64 = row.get(3).map_err(read_error)?;
        let raw_total: i64 = row.get(4).map_err(read_error)?;
        let model_id: String = row.get(5).map_err(read_error)?;
        let day_key = if by_day {
            let started_at: i64 = row.get(6).map_err(|_| {
                CliError::data(
                    "model_usage started_at is not an integer epoch millisecond timestamp; cannot group by day",
                )
            })?;
            Some(usage_local_day(started_at)?)
        } else {
            None
        };
        accumulator.add_row(
            source,
            &model_id,
            raw_input,
            raw_output,
            raw_cache_read,
            raw_cache_write,
            raw_total,
            pricing,
            fx,
            day_key.as_deref(),
        )?;
    }
    Ok(accumulator.into_output(source, fx))
}

enum UsageRun {
    Help,
    Output(UsageOutput),
}

fn run_usage(args: &[String]) -> Result<UsageRun, CliError> {
    let mut source: Option<String> = None;
    let mut db: Option<PathBuf> = None;
    let mut from_ms: Option<i64> = None;
    let mut to_ms: Option<i64> = None;
    let mut pricing_path: Option<PathBuf> = None;
    let mut fx: Option<f64> = None;
    let mut by_model = false;
    let mut by_day = false;
    let mut options_ended = false;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if options_ended {
            return Err(CliError::usage(
                "usage does not accept positional arguments; use --db PATH",
            ));
        }
        match arg.as_str() {
            "--help" | "-h" => return Ok(UsageRun::Help),
            "--" => options_ended = true,
            "--source" => {
                if source.is_some() {
                    return Err(CliError::usage("--source was specified more than once"));
                }
                index += 1;
                let value = args.get(index).ok_or_else(|| {
                    CliError::usage(
                        "missing codex|claude|dsh|opencode|kimi|minimaxcode|copilot|gemini|zcode after --source",
                    )
                })?;
                source = Some(value.clone());
            }
            "--db" => {
                if db.is_some() {
                    return Err(CliError::usage("--db was specified more than once"));
                }
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| CliError::usage("missing PATH after --db"))?;
                db = Some(PathBuf::from(value));
            }
            "--from-ms" => {
                if from_ms.is_some() {
                    return Err(CliError::usage("--from-ms was specified more than once"));
                }
                index += 1;
                let raw = args
                    .get(index)
                    .ok_or_else(|| CliError::usage("missing N after --from-ms"))?;
                from_ms = Some(parse_ms(raw, "--from-ms")?);
            }
            "--to-ms" => {
                if to_ms.is_some() {
                    return Err(CliError::usage("--to-ms was specified more than once"));
                }
                index += 1;
                let raw = args
                    .get(index)
                    .ok_or_else(|| CliError::usage("missing N after --to-ms"))?;
                to_ms = Some(parse_ms(raw, "--to-ms")?);
            }
            "--pricing" => {
                if pricing_path.is_some() {
                    return Err(CliError::usage("--pricing was specified more than once"));
                }
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| CliError::usage("missing FILE after --pricing"))?;
                pricing_path = Some(PathBuf::from(value));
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
            "--by-model" => {
                if by_model {
                    return Err(CliError::usage("--by-model was specified more than once"));
                }
                by_model = true;
            }
            "--by-day" => {
                if by_day {
                    return Err(CliError::usage("--by-day was specified more than once"));
                }
                by_day = true;
            }
            _ if arg.starts_with("--source=") => {
                if source.is_some() {
                    return Err(CliError::usage("--source was specified more than once"));
                }
                source = Some(
                    arg.split_once('=')
                        .map(|(_, v)| v)
                        .unwrap_or("")
                        .to_string(),
                );
            }
            _ if arg.starts_with("--db=") => {
                if db.is_some() {
                    return Err(CliError::usage("--db was specified more than once"));
                }
                let value = arg.split_once('=').map(|(_, v)| v).unwrap_or("");
                if value.is_empty() {
                    return Err(CliError::usage("missing PATH after --db"));
                }
                db = Some(PathBuf::from(value));
            }
            _ if arg.starts_with("--from-ms=") => {
                if from_ms.is_some() {
                    return Err(CliError::usage("--from-ms was specified more than once"));
                }
                let raw = arg.split_once('=').map(|(_, v)| v).unwrap_or("");
                from_ms = Some(parse_ms(raw, "--from-ms")?);
            }
            _ if arg.starts_with("--to-ms=") => {
                if to_ms.is_some() {
                    return Err(CliError::usage("--to-ms was specified more than once"));
                }
                let raw = arg.split_once('=').map(|(_, v)| v).unwrap_or("");
                to_ms = Some(parse_ms(raw, "--to-ms")?);
            }
            _ if arg.starts_with("--pricing=") => {
                if pricing_path.is_some() {
                    return Err(CliError::usage("--pricing was specified more than once"));
                }
                let value = arg.split_once('=').map(|(_, v)| v).unwrap_or("");
                if value.is_empty() {
                    return Err(CliError::usage("missing FILE after --pricing"));
                }
                pricing_path = Some(PathBuf::from(value));
            }
            _ if arg.starts_with("--fx=") => {
                if fx.is_some() {
                    return Err(CliError::usage("--fx was specified more than once"));
                }
                let raw = arg.split_once('=').map(|(_, v)| v).unwrap_or("");
                fx = Some(parse_fx(raw)?);
            }
            _ if arg.starts_with('-') => {
                return Err(CliError::usage(
                    "unknown option; run agenthud-cli usage --help",
                ));
            }
            _ => {
                return Err(CliError::usage(
                    "usage does not accept positional arguments; use --db PATH",
                ))
            }
        }
        index += 1;
    }

    let source = source.ok_or_else(|| {
        CliError::usage(
            "missing --source codex|claude|dsh|opencode|kimi|minimaxcode|copilot|gemini|zcode",
        )
    })?;
    if !USAGE_SOURCES.contains(&source.as_str()) {
        return Err(CliError::usage(format!(
            "--source must be one of: {USAGE_SOURCE_LIST}"
        )));
    }
    let db = db.ok_or_else(|| CliError::usage("missing --db PATH"))?;
    if db.as_os_str().is_empty() {
        return Err(CliError::usage("missing PATH after --db"));
    }
    if let (Some(from), Some(to)) = (from_ms, to_ms) {
        if from > to {
            return Err(CliError::usage(
                "--from-ms must not be greater than --to-ms",
            ));
        }
    }
    let pricing = match &pricing_path {
        Some(path) => Some(load_pricing(path)?),
        None => None,
    };
    let output = query_usage(
        &source,
        &db,
        from_ms,
        to_ms,
        pricing.as_ref(),
        fx,
        by_model,
        by_day,
    )?;
    Ok(UsageRun::Output(output))
}

fn parse_ms(raw: &str, flag: &str) -> Result<i64, CliError> {
    raw.parse::<i64>().map_err(|_| {
        CliError::usage(format!(
            "{flag} must be an integer epoch millisecond timestamp"
        ))
    })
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
            } else if args.get(1).map(String::as_str) == Some("usage") {
                Ok(USAGE_HELP.to_string())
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
        "usage" => match run_usage(&args[1..])? {
            UsageRun::Help => Ok(USAGE_HELP.to_string()),
            UsageRun::Output(output) => serde_json::to_string_pretty(&output)
                .map_err(|_| CliError::data("could not serialize output JSON")),
        },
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
