//! Local-only calibration from fresh account quota observations and settled Codex requests.

mod backtest;
mod changes;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};

const MINUTE_MS: i64 = 60_000;
const DAY_MS: i64 = 24 * 60 * MINUTE_MS;
const TRAINING_DAYS: i64 = 14;
const SETTLE_DELAY_MS: i64 = 2 * MINUTE_MS;
const MAX_SAMPLE_GAP_MS: i64 = 30 * MINUTE_MS;
const MAX_SAMPLE_SPAN_MS: i64 = 2 * 60 * MINUTE_MS;
const MIN_SAMPLE_DELTA: f64 = 2.0;
const MIN_SAMPLES: usize = 3;
const PRO_FAST_REFERENCE: f64 = 2.5;
const RESET_JITTER_MS: i64 = MINUTE_MS;

pub(crate) fn training_cutoff(now: i64) -> i64 {
    now - TRAINING_DAYS * DAY_MS
}

pub(crate) fn account_scope(account: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"AgentHUD/codex-quota-account/v1\0");
    hash.update(account.as_bytes());
    format!("{:x}", hash.finalize())
}

pub(crate) fn normalized_tier(raw: &str) -> Option<&'static str> {
    match raw {
        "default" | "standard" => Some("standard"),
        "priority" | "fast" => Some("fast"),
        "flex" => Some("flex"),
        "ultrafast" => Some("ultrafast"),
        _ => None,
    }
}

/// Persisted at the same byte offset as file_progress. A turn can record its
/// initial settings with its opening context, after task_started.
#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct QuotaContext {
    account: Option<String>,
    forked_at: Option<i64>,
    pub index_version: u8,
    pub context_window: Option<i64>,
    pub last_usage: Option<(i64, i64)>,
    pub repeated_usage: Vec<i64>,
    thread_id: Option<String>,
    setting: Option<String>,
    turn_id: Option<String>,
    turn_tier: Option<String>,
    turn_context_seen: bool,
    opening_context: Option<(i64, String)>,
}

impl QuotaContext {
    pub const INDEX_VERSION: u8 = 5;

    // Some token_count events repeat the previous settlement on a quota update.
    // Persist the fingerprint across incremental reads. Equal request sizes alone
    // are insufficient evidence of a replay.
    pub fn record_usage(&mut self, info: &Value, at: i64) {
        self.context_window = info["model_context_window"].as_i64().filter(|n| *n > 0);
        let fingerprint = info["total_token_usage"]["total_tokens"].as_i64()
            .zip(info["last_token_usage"]["total_tokens"].as_i64())
            .filter(|(total, last)| *total > 0 && *last > 0);
        if fingerprint.is_some() && fingerprint == self.last_usage {
            self.repeated_usage.push(at);
        }
        self.last_usage = fingerprint;
    }

    pub fn request_tier(&self) -> Option<&str> {
        self.turn_tier.as_deref()
    }

    pub fn inherited_at(&self, at: i64) -> bool {
        self.forked_at.is_some_and(|forked_at| at < forked_at)
    }

    pub fn account_at(&self, at: i64) -> Option<&str> {
        self.account.as_deref().filter(|_| !self.inherited_at(at))
    }

    pub fn feed(
        &mut self,
        line_type: Option<&str>,
        payload: Option<&Value>,
        session_id: &str,
        timestamp: Option<i64>,
    ) {
        let Some(p) = payload else { return };
        let event = if line_type == Some("event_msg") {
            p["type"].as_str()
        } else {
            line_type
        };
        let opening_context = self.opening_context.take();
        match event {
            Some("session_meta") => {
                // The rollout filename can retain the original ID after a fork.
                // Settings events address the thread described by session_meta.
                self.thread_id = p["id"]
                    .as_str()
                    .filter(|id| uuid::Uuid::parse_str(id).is_ok())
                    .map(str::to_owned);
                let thread_id = self.thread_id.as_deref().unwrap_or(session_id);
                let base = &p["history_base"];
                let referenced_prefix =
                    base["thread_id"].as_str().is_some_and(|id| id != thread_id)
                        && base["end_ordinal_exclusive"].as_u64().is_some()
                        && base["end_byte_offset"].as_u64().is_some();
                self.forked_at = timestamp.filter(|_| referenced_prefix);
                self.account = if p["account_scoped"].as_bool() == Some(true)
                    && p["model_provider"].as_str() == Some("openai")
                    && (base.is_null() || self.forked_at.is_some())
                {
                    p["creator_account_id"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .map(account_scope)
                } else {
                    None
                };
            }
            Some("thread_settings_applied")
                if p["thread_id"].as_str()
                    == Some(self.thread_id.as_deref().unwrap_or(session_id)) =>
            {
                let settings = &p["thread_settings"];
                let next = settings["service_tier"]
                    .as_str()
                    .filter(|tier| normalized_tier(tier).is_some());
                let paired_with_opening = opening_context.is_some_and(|(at, model)| {
                    // The adjacent opening records can straddle a millisecond.
                    timestamp.is_some_and(|ts| (0..=1).contains(&ts.saturating_sub(at)))
                        && settings["model"].as_str() == Some(model.as_str())
                });
                if paired_with_opening {
                    self.turn_tier = next.map(str::to_owned);
                } else if self.setting.as_deref().and_then(normalized_tier)
                    != next.and_then(normalized_tier)
                {
                    self.turn_tier = None;
                }
                self.setting = next.map(str::to_owned);
            }
            Some("task_started") => {
                self.turn_id = p["turn_id"].as_str().map(str::to_owned);
                self.turn_tier = self.turn_id.as_ref().and(self.setting.as_ref()).cloned();
                self.turn_context_seen = false;
            }
            Some("turn_context")
                if self.turn_id.is_some() && p["turn_id"].as_str() == self.turn_id.as_deref() =>
            {
                if !self.turn_context_seen {
                    self.opening_context = timestamp.zip(p["model"].as_str().map(str::to_owned));
                }
                self.turn_context_seen = true;
            }
            Some("token_count" | "token_usage_record") => {
                self.turn_context_seen = true;
            }
            Some("task_complete" | "turn_aborted") => {
                let ended = p["turn_id"].as_str();
                if ended.is_none() || ended == self.turn_id.as_deref() {
                    self.turn_id = None;
                    self.turn_tier = None;
                }
            }
            _ => {}
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Observation {
    pub window_minutes: i64,
    pub observed_at: i64,
    pub reset_at: i64,
    pub used_pct: f64,
}

impl Observation {
    fn valid(self) -> bool {
        (0.0..=100.0).contains(&self.used_pct)
            && self.reset_at > self.observed_at
            && self.reset_at - self.observed_at <= (self.window_minutes + 1) * MINUTE_MS
    }
}

pub(crate) fn record_live(
    account: &str,
    plan: &str,
    observations: &[Observation],
) -> Result<(), String> {
    let observations: Vec<_> = observations
        .iter()
        .copied()
        .filter(|value| value.valid())
        .collect();
    if observations.is_empty() {
        return Ok(());
    }
    let mut conn = crate::codex::open_codex_db()?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let now = observations
        .iter()
        .map(|value| value.observed_at)
        .max()
        .unwrap_or_default();
    tx.execute(
        "DELETE FROM codex_quota_observations WHERE observed_at < ?1",
        [now - 90 * DAY_MS],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM codex_quota_rollout_observations WHERE observed_at < ?1",
        [training_cutoff(now)],
    )
    .map_err(|e| e.to_string())?;
    for value in observations {
        tx.execute(
            "INSERT OR IGNORE INTO codex_quota_observations
             (account_scope, window_minutes, observed_at, reset_at, plan_type, used_pct)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                account,
                value.window_minutes,
                value.observed_at,
                value.reset_at,
                plan,
                value.used_pct
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

pub(crate) fn clear_history() -> Result<(), String> {
    if crate::codex::codex_db_path()?.is_file() {
        crate::codex::open_codex_db()?
            .execute_batch(
                "BEGIN;
                DELETE FROM codex_quota_periods;
                DELETE FROM codex_quota_observations;
                DELETE FROM codex_quota_rollout_observations;
                COMMIT;",
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Clone, Copy, Default)]
struct Tokens {
    input: i64,
    cached: i64,
    output: i64,
}

impl Tokens {
    fn add(&mut self, other: Self) {
        self.input += other.input;
        self.cached += other.cached;
        self.output += other.output;
    }

    fn valid(self) -> bool {
        self.input >= self.cached && self.cached >= 0 && self.output >= 0 && self.total() > 0
    }

    fn total(self) -> i64 {
        self.input + self.output
    }

    fn cache_rate(self) -> f64 {
        self.cached as f64 / self.input.max(1) as f64
    }

    fn output_share(self) -> f64 {
        self.output as f64 / self.total().max(1) as f64
    }

    fn workload(self, model: &str, pricing: &crate::pricing::PricingConfig) -> Option<f64> {
        let value = crate::cost_for_source(&ModelTokens(model, self), &pricing.usd, "codex");
        (value.is_finite() && value > 0.0).then_some(value)
    }
}

struct ModelTokens<'a>(&'a str, Tokens);

impl crate::Billable for ModelTokens<'_> {
    fn model_id(&self) -> &str {
        self.0
    }
    fn input_tokens(&self) -> i64 {
        self.1.input
    }
    fn output_tokens(&self) -> i64 {
        self.1.output
    }
    fn cache_read_tokens(&self) -> i64 {
        self.1.cached
    }
    fn cache_write_tokens(&self) -> i64 {
        0
    }
    fn total_tokens(&self) -> i64 {
        self.1.total()
    }
}

struct Request {
    session_id: String,
    total_tokens: i64,
    at: i64,
    model: String,
    tier: Option<String>,
    attributable: bool,
    tokens: Tokens,
}

#[derive(Clone, Copy)]
struct Sample {
    start: i64,
    end: i64,
    delta: f64,
    tokens: Tokens,
}

type Samples = HashMap<(String, &'static str), Vec<Sample>>;

fn load_requests(
    conn: &Connection,
    account: &str,
    cutoff: i64,
    now: i64,
) -> rusqlite::Result<Vec<Request>> {
    let mut stmt = conn.prepare(
        "SELECT started_at, model_id, service_tier, quota_account_scope,
                input_tokens, cache_read_input_tokens, output_tokens, quota_pool_id,
                session_id, computed_total_tokens
         FROM model_usage
         WHERE started_at > ?1 AND started_at <= ?2 AND event_seq > 0
           AND (input_tokens != 0 OR output_tokens != 0 OR cache_read_input_tokens != 0)
           AND (quota_account_scope = ?3 OR
                (quota_account_scope IS NULL AND quota_pool_id = 'codex'))
         ORDER BY started_at, event_seq",
    )?;
    let rows = stmt.query_map(params![cutoff, now, account], |row| {
        let row_account: Option<String> = row.get(3)?;
        let pool: Option<String> = row.get(7)?;
        Ok(Request {
            session_id: row.get(8)?,
            total_tokens: row.get(9)?,
            at: row.get(0)?,
            model: row.get(1)?,
            tier: row.get(2)?,
            attributable: row_account.is_some() && pool.as_deref() == Some("codex"),
            tokens: Tokens {
                input: row.get(4)?,
                cached: row.get(5)?,
                output: row.get(6)?,
            },
        })
    })?;
    rows.collect()
}

fn sample_requests(
    requests: &[Request],
    start: i64,
    end: i64,
) -> Option<((String, &'static str), Tokens)> {
    let rows = requests_between(requests, start, end);
    let first = rows.first()?;
    let tier = first.tier.as_deref().and_then(normalized_tier)?;
    if !matches!(tier, "standard" | "fast") || first.model.is_empty() {
        return None;
    }
    let mut tokens = Tokens::default();
    for row in rows {
        if !row.attributable
            || !row.tokens.valid()
            || row.model != first.model
            || row.tier.as_deref().and_then(normalized_tier) != Some(tier)
        {
            return None;
        }
        tokens.add(row.tokens);
    }
    Some(((first.model.clone(), tier), tokens))
}

fn requests_between(requests: &[Request], start: i64, end: i64) -> &[Request] {
    let from = requests.partition_point(|request| request.at <= start);
    let to = requests.partition_point(|request| request.at <= end);
    &requests[from..to]
}

fn for_each_interval(
    observations: impl IntoIterator<Item = Observation>,
    now: i64,
    mut collect: impl FnMut(Observation, Observation),
) {
    let mut start: Option<Observation> = None;
    let mut previous: Option<Observation> = None;
    for obs in observations {
        if obs.observed_at > now - SETTLE_DELAY_MS {
            break;
        }
        if !obs.valid() || obs.used_pct >= 100.0 {
            start = None;
            previous = None;
            continue;
        }
        let new_block = previous.is_none_or(|prev| {
            prev.reset_at != obs.reset_at
                || prev.used_pct > obs.used_pct
                || obs.observed_at - prev.observed_at > MAX_SAMPLE_GAP_MS
        }) || start
            .is_none_or(|first| obs.observed_at - first.observed_at > MAX_SAMPLE_SPAN_MS);
        previous = Some(obs);
        if new_block {
            start = Some(obs);
            continue;
        }
        let Some(first) = start else { continue };
        if obs.used_pct - first.used_pct < MIN_SAMPLE_DELTA {
            continue;
        }
        collect(first, obs);
        start = Some(obs);
    }
}

fn collect_samples(
    observations: &[(Observation, String)],
    requests: &[Request],
    plan: &str,
    now: i64,
) -> Samples {
    let mut samples = Samples::new();
    let same_plan = observations
        .iter()
        .filter(|(_, p)| p == plan)
        .map(|(obs, _)| *obs);
    for_each_interval(same_plan, now, |first, obs| {
        if let Some((key, tokens)) = sample_requests(requests, first.observed_at, obs.observed_at) {
            samples.entry(key).or_default().push(Sample {
                start: first.observed_at,
                end: obs.observed_at,
                delta: obs.used_pct - first.used_pct,
                tokens,
            });
        }
    });
    samples
}

#[derive(Default)]
struct RolloutSample {
    delta: f64,
    standard: Tokens,
    fast: Tokens,
    unknown: Tokens,
}

fn reference_requests(
    rows: &[Request],
    delta: f64,
    allow_unknown: bool,
) -> Option<(&str, RolloutSample)> {
    let model = rows.first()?.model.as_str();
    if model.is_empty() {
        return None;
    }
    let mut sample = RolloutSample {
        delta,
        ..Default::default()
    };
    for row in rows {
        if !row.attributable || !row.tokens.valid() || row.model != model {
            return None;
        }
        match row.tier.as_deref().and_then(normalized_tier) {
            Some("standard") => sample.standard.add(row.tokens),
            Some("fast") => sample.fast.add(row.tokens),
            None if allow_unknown => sample.unknown.add(row.tokens),
            _ => return None,
        }
    }
    (sample.standard.total() > 0 || sample.fast.total() > 0).then_some((model, sample))
}

fn rollout_samples(
    conn: &Connection,
    account: &str,
    latest: Observation,
    cutoff: i64,
    plan: &str,
    requests: &[Request],
    now: i64,
) -> rusqlite::Result<HashMap<String, Vec<RolloutSample>>> {
    let mut stmt = conn.prepare(
        "SELECT observed_at, reset_at, used_pct, plan_type
         FROM codex_quota_rollout_observations
         WHERE account_scope = ?1 AND window_minutes = ?2
           AND observed_at BETWEEN ?3 AND ?4
           AND reset_at BETWEEN ?5 AND ?6
         ORDER BY observed_at",
    )?;
    let rows = stmt
        .query_map(
            params![
                account,
                latest.window_minutes,
                cutoff.max(latest.reset_at - latest.window_minutes * MINUTE_MS),
                latest.observed_at,
                latest.reset_at - RESET_JITTER_MS,
                latest.reset_at + RESET_JITTER_MS,
            ],
            |row| {
                let obs = Observation {
                    window_minutes: latest.window_minutes,
                    observed_at: row.get(0)?,
                    reset_at: row.get(1)?,
                    used_pct: row.get(2)?,
                };
                let plan: Option<String> = row.get(3)?;
                Ok((obs, plan))
            },
        )?
        .collect::<Result<Vec<_>, _>>()?;
    // Missing plan metadata is usable only inside the current account's observed
    // cycle. A conflicting plan or a percentage above today's live value closes
    // off earlier entries, even when the server carries over the reset time.
    let boundary = rows
        .iter()
        .rposition(|(obs, p)| {
            obs.used_pct > latest.used_pct
                || p.as_deref()
                    .is_some_and(|other| !other.eq_ignore_ascii_case(plan))
        })
        .map_or(0, |index| index + 1);
    let observations = rows[boundary..].iter().map(|(obs, _)| Observation {
        reset_at: latest.reset_at,
        ..*obs
    });
    let mut samples = HashMap::<String, Vec<RolloutSample>>::new();
    // ProLite has Standard and Fast. For a request with mode evidence missing,
    // span both possibilities in the reference range instead of assigning it.
    let allow_unknown = plan.eq_ignore_ascii_case("prolite");
    for_each_interval(observations, now, |first, end| {
        let rows = requests_between(requests, first.observed_at, end.observed_at);
        if let Some((model, sample)) =
            reference_requests(rows, end.used_pct - first.used_pct, allow_unknown)
        {
            samples.entry(model.to_owned()).or_default().push(sample);
        }
    });
    Ok(samples)
}

#[derive(Clone, Copy)]
struct Rate {
    low: f64,
    center: f64,
    high: f64,
}

fn fitted_rate(
    samples: &[Sample],
    workload: impl Fn(Tokens) -> Option<f64>,
) -> (usize, Option<Rate>) {
    let mut low = Vec::new();
    let mut center = Vec::new();
    let mut high = Vec::new();
    for sample in samples {
        if let Some(units) = workload(sample.tokens) {
            // Use a full percentage point of uncertainty for the delta,
            // even when the endpoint can report fractional percentages.
            low.push((sample.delta - 1.0) / units);
            center.push(sample.delta / units);
            high.push((sample.delta + 1.0) / units);
        }
    }
    let count = center.len();
    if count < MIN_SAMPLES {
        return (count, None);
    }
    for values in [&mut low, &mut center, &mut high] {
        values.sort_by(f64::total_cmp);
    }
    (
        count,
        Some(Rate {
            low: low[(count - 1) / 4],
            center: center[count / 2],
            high: high[(count - 1) * 3 / 4],
        }),
    )
}

#[derive(Serialize)]
pub(crate) struct QuotaAnalysis {
    login_period: String,
    changes: Option<Vec<changes::Change>>,
    changes_pending_until: Option<i64>,
    plan: Option<String>,
    fast_reference: Option<f64>,
    windows: Vec<WindowAnalysis>,
    models: Vec<ModelAnalysis>,
}

#[derive(Serialize)]
struct WindowAnalysis {
    minutes: i64,
    observed_at: i64,
    reset_at: i64,
    remaining_pct: f64,
    live_observations: usize,
    used_changed: bool,
}

#[derive(Serialize)]
struct ModelAnalysis {
    model: String,
    cache_rate: f64,
    output_share: f64,
    windows: Vec<ModelWindow>,
}

#[derive(Serialize)]
struct ModelWindow {
    minutes: i64,
    standard: Scenario,
    fast: Scenario,
    fast_multiplier: Option<f64>,
}

#[derive(Serialize)]
struct Scenario {
    backtest: Option<backtest::Report>,
    samples: usize,
    estimate: Option<Estimate>,
}

#[derive(Serialize)]
struct Estimate {
    low: f64,
    center: f64,
    high: f64,
    official_reference: bool,
    rollout_samples: usize,
}

fn estimate(
    rate: Rate,
    remaining: f64,
    workload_per_token: f64,
    reference: Option<f64>,
) -> Estimate {
    if remaining <= 0.0 {
        return Estimate {
            low: 0.0,
            center: 0.0,
            high: 0.0,
            official_reference: reference.is_some(),
            rollout_samples: 0,
        };
    }
    let factor = workload_per_token * reference.unwrap_or(1.0);
    Estimate {
        low: (remaining - 1.0).max(0.0) / (rate.high * factor),
        center: remaining / (rate.center * factor),
        high: (remaining + 1.0).min(100.0) / (rate.low * factor),
        official_reference: reference.is_some(),
        rollout_samples: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forecast_excludes_a_previous_plan_even_with_no_intermediate_samples() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE codex_quota_periods (
            account_scope TEXT, plan_type TEXT, period TEXT, started_at INTEGER);
            CREATE TABLE codex_quota_observations (
            account_scope TEXT, window_minutes INTEGER, observed_at INTEGER, reset_at INTEGER,
            plan_type TEXT, used_pct REAL);
            INSERT INTO codex_quota_periods VALUES ('a','pro','returned',500);
            INSERT INTO codex_quota_observations VALUES
                ('a',300,200,9000,'pro',55), ('a',300,510,9000,'pro',10),
                ('b',300,530,9000,'pro',90);").unwrap();
        assert!(forecast_period(&conn, "b", "returned").unwrap().is_none());
        assert!(forecast_period(&conn, "a", "old").unwrap().is_none());
        let (plan, cutoff) = forecast_period(&conn, "a", "returned").unwrap().unwrap();
        let rows = load_observations(&conn, "a", cutoff, 600).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0.used_pct, 10.);
        assert_eq!(rows[0].1, plan);
    }

    #[test]
    fn fork_uses_session_metadata_id_for_settings_events() {
        let file_id = "01a24000-0000-7000-8000-000000000001";
        let thread_id = "01a24000-0000-7000-8000-000000000002";
        let parent = "01a24000-0000-7000-8000-000000000003";
        let mut quota = QuotaContext::default();
        let meta = serde_json::json!({
            "id": thread_id,
            "history_base": {
                "thread_id": parent, "end_ordinal_exclusive": 4, "end_byte_offset": 150
            }
        });
        quota.feed(Some("session_meta"), Some(&meta), file_id, Some(1));
        let mut quota: QuotaContext =
            serde_json::from_str(&serde_json::to_string(&quota).unwrap()).unwrap();
        let settings = |id: &str, tier: &str| {
            serde_json::json!({
                "type": "thread_settings_applied", "thread_id": id,
                "thread_settings": { "service_tier": tier }
            })
        };
        let start = serde_json::json!({ "type": "task_started", "turn_id": "turn" });
        quota.feed(
            Some("event_msg"),
            Some(&settings(thread_id, "priority")),
            file_id,
            Some(2),
        );
        quota.feed(
            Some("event_msg"),
            Some(&settings(file_id, "default")),
            file_id,
            Some(3),
        );
        quota.feed(
            Some("event_msg"),
            Some(&settings(parent, "default")),
            file_id,
            Some(4),
        );
        quota.feed(Some("event_msg"), Some(&start), file_id, Some(5));
        assert_eq!(quota.request_tier(), Some("priority"));
    }

    #[test]
    fn mode_snapshot_paired_with_opening_context_is_applied_to_the_turn() {
        let mut quota = QuotaContext::default();
        let start = serde_json::json!({ "type": "task_started", "turn_id": "turn" });
        let context = serde_json::json!({ "turn_id": "turn", "model": "test-model" });
        let settings = |tier: &str| {
            serde_json::json!({
                "type": "thread_settings_applied",
                "thread_id": "session",
                "thread_settings": { "model": "test-model", "service_tier": tier }
            })
        };
        quota.feed(Some("event_msg"), Some(&start), "session", Some(1));
        quota.feed(Some("turn_context"), Some(&context), "session", Some(2));
        // The opening context and settings can land in different import batches.
        let checkpoint = serde_json::to_string(&quota).unwrap();
        let mut quota: QuotaContext = serde_json::from_str(&checkpoint).unwrap();
        quota.feed(
            Some("event_msg"),
            Some(&settings("default")),
            "session",
            Some(3),
        );
        assert_eq!(quota.request_tier(), Some("default"));

        quota.feed(Some("turn_context"), Some(&context), "session", Some(4));
        quota.feed(
            Some("event_msg"),
            Some(&settings("priority")),
            "session",
            Some(5),
        );
        assert_eq!(quota.request_tier(), None);
        quota.feed(Some("event_msg"), Some(&start), "session", Some(6));
        assert_eq!(quota.request_tier(), Some("priority"));
    }

    #[test]
    fn samples_accumulate_plateaus_and_reject_resets_and_unattributed_requests() {
        let observed = |minute, reset, pct| {
            (
                Observation {
                    window_minutes: 300,
                    observed_at: minute * MINUTE_MS,
                    reset_at: reset * MINUTE_MS,
                    used_pct: pct,
                },
                "pro".into(),
            )
        };
        let rows = [
            observed(1, 300, 4.0),
            observed(4, 300, 4.0),
            observed(6, 300, 5.0),
            observed(8, 300, 6.0),
            observed(9, 300, 8.0),
            observed(11, 310, 1.0),
            observed(13, 310, 3.0),
        ];
        let request = |minute, attributable| Request {
            session_id: "demo".into(),
            total_tokens: 12,
            at: minute * MINUTE_MS,
            model: "test-model".into(),
            tier: Some("priority".into()),
            attributable,
            tokens: Tokens {
                input: 10,
                cached: 7,
                output: 2,
            },
        };
        let usage = [request(3, true), request(7, true), request(9, false)];
        let samples = collect_samples(&rows, &usage, "pro", 20 * MINUTE_MS);
        let samples = &samples[&("test-model".into(), "fast")];
        assert_eq!(samples.len(), 1);
        assert_eq!(samples[0].tokens.total(), 24);
        assert_eq!(samples[0].delta, 2.0);
    }

    #[test]
    fn official_reference_does_not_create_measured_fast_samples() {
        let tokens = Tokens {
            input: 80,
            cached: 70,
            output: 20,
        };
        let mut samples = Samples::new();
        samples.insert(
            ("test-model".into(), "standard"),
            vec![Sample {
                start: 0,
                end: 1,
                delta: 5.0,
                tokens,
            }; 3],
        );
        let window = WindowAnalysis {
            minutes: 300,
            observed_at: 0,
            reset_at: 1,
            remaining_pct: 50.0,
            live_observations: 4,
            used_changed: false,
        };
        let result = analyze_model_window(
            "test-model",
            tokens,
            &window,
            &Default::default(),
            &Default::default(),
            None,
            &[],
        );
        assert!(result.standard.estimate.is_none());
        let result = analyze_model_window(
            "test-model",
            tokens,
            &window,
            &samples,
            &Default::default(),
            Some(2.5),
            &[],
        );
        assert_eq!(result.standard.estimate.unwrap().center, 1_000.0);
        let fast = result.fast.estimate.unwrap();
        assert_eq!(fast.center, 400.0);
        assert!(fast.official_reference);
        assert_eq!(result.fast.samples, 0);
        assert!(result.fast_multiplier.is_none());
    }

    #[test]
    fn rollout_can_estimate_while_live_quota_is_flat() {
        let tokens = Tokens {
            input: 80,
            cached: 70,
            output: 20,
        };
        let window = WindowAnalysis {
            minutes: 10_080,
            observed_at: 0,
            reset_at: 1,
            remaining_pct: 80.0,
            live_observations: 4,
            used_changed: false,
        };
        let reference = [2.0, 3.0].map(|delta| RolloutSample {
            delta,
            standard: tokens,
            unknown: tokens,
            ..Default::default()
        });
        let result = analyze_model_window(
            "test-model",
            tokens,
            &window,
            &Samples::new(),
            &Default::default(),
            Some(2.5),
            &reference,
        );
        let standard = result.standard.estimate.unwrap();
        let fast = result.fast.estimate.unwrap();
        assert_eq!(standard.rollout_samples, 2);
        assert_eq!(fast.rollout_samples, 2);
        assert!(standard.low < standard.center && standard.center < standard.high);
        assert!((standard.center / fast.center - 2.5).abs() < 0.0001);
        assert_eq!(result.standard.samples, 0);
        assert!(result.fast_multiplier.is_none());
    }
}

// Share both the priced weighting and the unpriced mix guard with historical replay.
fn calibration<'a>(
    model: &'a str,
    profile: Tokens,
    pricing: &'a crate::pricing::PricingConfig,
) -> (f64, impl Fn(Tokens) -> Option<f64> + 'a) {
    let profile_workload = profile.workload(model, pricing);
    let workload = move |tokens: Tokens| {
        if profile_workload.is_some() {
            tokens.workload(model, pricing)
        } else {
            // Without usable relative prices, only extrapolate from intervals
            // whose token mix is close to this same model's recent mix.
            let similar = (tokens.cache_rate() - profile.cache_rate()).abs() <= 0.05
                && (tokens.output_share() - profile.output_share()).abs() <= 0.02;
            similar.then_some(tokens.total() as f64)
        }
    };
    let workload_per_token =
        profile_workload.unwrap_or(profile.total() as f64) / profile.total() as f64;
    (workload_per_token, workload)
}

fn analyze_model_window(
    model: &str,
    profile: Tokens,
    window: &WindowAnalysis,
    samples: &Samples,
    pricing: &crate::pricing::PricingConfig,
    fast_reference: Option<f64>,
    rollout: &[RolloutSample],
) -> ModelWindow {
    let (workload_per_token, workload) = calibration(model, profile, pricing);
    let fits = |tier: &'static str| {
        fitted_rate(
            samples
                .get(&(model.to_owned(), tier))
                .map(Vec::as_slice)
                .unwrap_or_default(),
            &workload,
        )
    };
    let (standard_samples, standard) = fits("standard");
    let (fast_samples, fast) = fits("fast");
    let predict =
        |rate, reference| estimate(rate, window.remaining_pct, workload_per_token, reference);
    let rollout_estimates = fast_reference.and_then(|multiplier| {
        let priced = profile.workload(model, pricing).is_some();
        let mut rates = Vec::new();
        for sample in rollout {
            let mut total = sample.standard;
            total.add(sample.fast);
            total.add(sample.unknown);
            let Some(work) = workload(total) else {
                continue;
            };
            let component = |tokens: Tokens| {
                if priced {
                    tokens.workload(model, pricing).unwrap_or(0.0)
                } else {
                    tokens.total() as f64
                }
            };
            let min_work = work + (multiplier - 1.0) * component(sample.fast);
            let max_work = min_work + (multiplier - 1.0) * component(sample.unknown);
            rates.push(Rate {
                low: (sample.delta - 1.0) / max_work,
                center: 2.0 * sample.delta / (min_work + max_work),
                high: (sample.delta + 1.0) / min_work,
            });
        }
        // Multiple distinct advances are required even for the reference estimate.
        if rates.len() < 2 {
            return None;
        }
        rates.sort_by(|a, b| a.center.total_cmp(&b.center));
        let rate = Rate {
            low: rates.iter().map(|r| r.low).fold(f64::INFINITY, f64::min),
            center: rates[rates.len() / 2].center,
            high: rates.iter().map(|r| r.high).fold(0.0, f64::max),
        };
        let mut standard = predict(rate, None);
        let mut fast = predict(rate, Some(multiplier));
        standard.rollout_samples = rates.len();
        fast.rollout_samples = rates.len();
        Some((standard, fast))
    });
    let (rollout_standard, rollout_fast) = rollout_estimates
        .map_or((None, None), |(standard, fast)| {
            (Some(standard), Some(fast))
        });
    ModelWindow {
        minutes: window.minutes,
        standard: Scenario {
            backtest: None,
            samples: standard_samples,
            estimate: standard
                .map(|rate| predict(rate, None))
                .or(rollout_standard),
        },
        fast: Scenario {
            backtest: None,
            samples: fast_samples,
            estimate: fast
                .map(|rate| predict(rate, None))
                .or_else(|| Some(predict(standard?, Some(fast_reference?))))
                .or(rollout_fast),
        },
        fast_multiplier: fast
            .zip(standard)
            .map(|(fast, standard)| fast.center / standard.center),
    }
}

fn load_observations(
    conn: &Connection,
    account: &str,
    cutoff: i64,
    now: i64,
) -> rusqlite::Result<Vec<(Observation, String)>> {
    let mut stmt = conn.prepare(
        "SELECT window_minutes, observed_at, reset_at, used_pct, plan_type
         FROM codex_quota_observations WHERE account_scope = ?1
           AND observed_at >= ?2 AND observed_at <= ?3
         ORDER BY observed_at, window_minutes",
    )?;
    let rows = stmt.query_map(params![account, cutoff, now], |row| {
        Ok((
            Observation {
                window_minutes: row.get(0)?,
                observed_at: row.get(1)?,
                reset_at: row.get(2)?,
                used_pct: row.get(3)?,
            },
            row.get(4)?,
        ))
    })?;
    rows.collect()
}

// A plan switch can be observed even when the provider omits the reset
// timestamp and no training observation is recorded. The stored period is
// authoritative in that gap, including a switch back to the original plan.
fn forecast_period(
    conn: &Connection,
    account: &str,
    period: &str,
) -> rusqlite::Result<Option<(String, i64)>> {
    conn.query_row(
        "SELECT plan_type, started_at FROM codex_quota_periods
         WHERE account_scope=?1 AND period=?2",
        params![account, period],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()
}

pub(crate) fn analyze() -> Result<Option<QuotaAnalysis>, String> {
    let Some((account, login_period)) = crate::codex::forecast_scope() else {
        return Ok(None);
    };
    if crate::codex::sessions_dir().is_ok() {
        crate::codex::import_incremental()?;
    }
    let conn = crate::codex::open_codex_db()?;
    let now = chrono::Utc::now().timestamp_millis();
    let Some((active_plan, started_at)) = forecast_period(&conn, &account, &login_period)
        .map_err(|e| e.to_string())? else { return Ok(None) };
    let cutoff = training_cutoff(now).max(started_at);
    let observations =
        load_observations(&conn, &account, cutoff, now).map_err(|e| e.to_string())?;
    if observations.last().is_some_and(|(_, plan)| plan != &active_plan) {
        return Ok(None);
    }
    let plan = Some(active_plan);
    let fast_reference = plan
        .as_deref()
        .is_some_and(|plan| {
            ["pro", "prolite", "promax"]
                .iter()
                .any(|p| plan.eq_ignore_ascii_case(p))
        })
        .then_some(PRO_FAST_REFERENCE);
    // Ignore earlier epochs when a plan change is visible, including downgrades
    // that retain the same weekly reset timestamp.
    let current_epoch = observations
        .iter()
        .rposition(|(_, p)| Some(p) != plan.as_ref())
        .map_or(observations.as_slice(), |index| &observations[index + 1..]);
    // If a plan switch was observed, the gap between the last old reading
    // and first new reading cannot safely be assigned to either plan.
    let request_cutoff = if current_epoch.len() < observations.len() {
        current_epoch[0].0.observed_at
    } else {
        cutoff
    };
    let mut requests =
        load_requests(&conn, &account, request_cutoff, now).map_err(|e| e.to_string())?;
    let index = changes::prepare(&conn, &account, &mut requests).ok();
    let mut histories = BTreeMap::<String, backtest::History>::new();
    for row in &requests {
        if row.attributable && row.tokens.valid() && !row.model.is_empty() {
            histories
                .entry(row.model.clone())
                .or_default()
                .push(row.at, row.tokens);
        }
    }
    let mut windows = Vec::new();
    let mut sample_sets = Vec::new();
    for minutes in [300, 10_080] {
        let observed: Vec<_> = current_epoch
            .iter()
            .filter(|(obs, _)| obs.window_minutes == minutes)
            .cloned()
            .collect();
        if let Some((latest, observed_plan)) = observed.last() {
            // Include stale observations so the UI can show their age and
            // suppress forecasts after reset.
            let mut live_values = observed
                .iter()
                .filter(|(item, _)| item.reset_at == latest.reset_at)
                .map(|(item, _)| item.used_pct);
            let first = live_values.next();
            let (count, used_changed) = live_values.fold(
                (usize::from(first.is_some()), false),
                |(count, changed), pct| (count + 1, changed || first != Some(pct)),
            );
            windows.push(WindowAnalysis {
                minutes,
                observed_at: latest.observed_at,
                reset_at: latest.reset_at,
                remaining_pct: 100.0 - latest.used_pct,
                live_observations: count,
                used_changed,
            });
            let reference = if fast_reference.is_some() {
                rollout_samples(&conn, &account, *latest, request_cutoff, observed_plan, &requests, now)
                    .map_err(|e| e.to_string())?
            } else {
                HashMap::new()
            };
            sample_sets.push((
                collect_samples(&observed, &requests, observed_plan, now),
                reference,
            ));
        }
    }
    let pricing = crate::pricing::load_pricing().unwrap_or_default();
    let mut profiles: Vec<_> = histories
        .into_iter()
        .filter_map(|(model, history)| {
            let profile = history.profile(now);
            (profile.total() > 0).then_some((model, profile, history))
        })
        .collect();
    profiles.sort_by_key(|(_, profile, _)| std::cmp::Reverse(profile.total()));
    let models = profiles
        .into_iter()
        .map(|(model, profile, history)| {
            let model_windows = windows
                .iter()
                .zip(&sample_sets)
                .map(|(window, (samples, rollout))| {
                    let mut result = analyze_model_window(
                        &model,
                        profile,
                        window,
                        samples,
                        &pricing,
                        fast_reference,
                        rollout.get(&model).map_or(&[], Vec::as_slice),
                    );
                    if index.is_some() {
                        for (tier, scenario) in [
                            ("standard", &mut result.standard),
                            ("fast", &mut result.fast),
                        ] {
                            if let Some(series) = samples.get(&(model.clone(), tier)) {
                                scenario.backtest = history.replay(&model, series, &pricing, now);
                            }
                        }
                    }
                    result
                })
                .collect();
            ModelAnalysis {
                model,
                cache_rate: profile.cache_rate(),
                output_share: profile.output_share(),
                windows: model_windows,
            }
        })
        .collect();
    // Keep chart failures separate from forecasts. Only load display names
    // when a confirmed local session actually occurs in a change interval.
    let changes = index.as_ref().map(|sessions| {
        changes::recent(
            sessions,
            current_epoch,
            &requests,
            now,
            crate::session_inspect::codex_titles,
        )
    });
    let changes_pending_until = current_epoch.last()
        .map(|(o, _)| o.observed_at + SETTLE_DELAY_MS)
        .filter(|time| *time > now);
    // A refresh running concurrently with a login change must not publish
    // anything computed using the previous account.
    if !crate::codex::forecast_scope()
        .is_some_and(|(id, period)| id == account && period == login_period)
    {
        return Ok(None);
    }
    Ok(Some(QuotaAnalysis {
        login_period,
        changes,
        changes_pending_until,
        plan,
        fast_reference,
        windows,
        models,
    }))
}
