//! Cache by the entire login. Only an explicit account and plan can recover a
//! local history period. Neither account scopes nor credentials cross IPC.
use super::*;
use crate::agent_quota_history::{self as history, AgentQuotaSnapshot, AgentQuotaWindow};
use crate::codex_quota_analysis::Observation;
use crate::login_cache::{digest, Key, LiveCache, Login};
use rusqlite::params;

#[derive(Clone)]
pub(super) struct Reading {
    pub limits: CodexRateLimits,
    pub observations: Vec<Observation>,
    pub observed_at: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Failure {
    Unavailable,
    Rejected,
    Changed,
}

impl Failure {
    pub(super) fn http(error: ureq::Error) -> Self {
        match error {
            ureq::Error::Status(401 | 403, _) => Self::Rejected,
            _ => Self::Unavailable,
        }
    }
}

impl Login for CodexAuth {
    type Limits = Reading;
    type Error = Failure;

    fn key(&self) -> Key {
        digest(&[
            self.account_id.as_deref().unwrap_or_default(),
            &self.access_token,
        ])
    }
    fn changed() -> Failure {
        Failure::Changed
    }
    fn rejected(error: &Failure) -> bool {
        *error != Failure::Unavailable
    }
    fn plan(&self, reading: &Reading) -> Option<String> {
        reading.limits.plan_type.clone()
    }
    fn verified_period(&self, reading: &Reading) -> Option<String> {
        reading.limits.login_period.clone()
    }
    fn bind(&self, reading: &mut Reading, period: String) {
        reading.limits.login_period = Some(period);
    }
}

static CACHE: OnceLock<LiveCache<CodexAuth>> = OnceLock::new();

pub(crate) fn current_key() -> Option<Key> {
    load_codex_auth().ok().map(|a| a.key())
}

pub(crate) fn current_period() -> Option<String> {
    CACHE.get()?.period_for(current_key()?)
}

pub(crate) fn period_state() -> Option<(String, bool)> {
    CACHE.get()?.period_state_for(current_key()?)
}

pub(crate) fn verified_live_period() -> Option<String> {
    period_state().and_then(|(id, verified)| verified.then_some(id))
}

/// Read the credential once so the account and cached period refer to the
/// same login. Only the random period may be sent to a webview.
pub(crate) fn forecast_scope() -> Option<(String, String)> {
    let auth = load_codex_auth().ok()?;
    let account = account_scope(auth.account_id.as_deref()?);
    let period = CACHE.get()?.successful_period_for(auth.key())?;
    Some((account, period))
}

// Reuse the same random local marker across token rotation and account switches.
// A plan change closes the prior period, including a downgrade back to an old tier.
fn account_period(
    conn: &Connection,
    account: &str,
    plan: &str,
    at: i64,
) -> rusqlite::Result<String> {
    conn.query_row(
        "INSERT INTO codex_quota_periods(account_scope, plan_type, period, started_at)
         VALUES (?1, ?2, ?3, 0)
         ON CONFLICT(account_scope) DO UPDATE SET
            period = CASE WHEN plan_type = excluded.plan_type THEN period ELSE excluded.period END,
            started_at = CASE WHEN plan_type = excluded.plan_type THEN started_at ELSE ?4 END,
            plan_type = excluded.plan_type
         RETURNING period",
        params![account, plan, uuid::Uuid::new_v4().to_string(), at],
        |row| row.get(0),
    )
}

fn load() -> Result<CodexAuth, Failure> {
    load_codex_auth().map_err(|_| Failure::Rejected)
}

fn query(auth: &CodexAuth) -> Result<Option<Reading>, Failure> {
    let Some(mut reading) = fetch_live_rate_limits_uncached(auth)? else {
        return Ok(None);
    };
    if load()?.key() != auth.key() {
        return Err(Failure::Changed);
    }
    if let (Some(id), Some(plan)) = (&auth.account_id, &reading.limits.plan_type) {
        if !plan.trim().is_empty() {
            reading.limits.login_period = open_codex_db().ok().and_then(|conn| {
                account_period(&conn, &account_scope(id), plan, reading.observed_at).ok()
            });
        }
    }
    Ok(Some(reading))
}

fn live() -> Result<Option<CodexRateLimits>, Failure> {
    let cache = CACHE.get_or_init(Default::default);
    match cache.get(load, query) {
        Ok((Some(reading), fresh)) => {
            let limits = &reading.limits;
            let auth = load()?;
            if cache.period_for(auth.key()) != limits.login_period {
                return Err(Failure::Changed);
            }
            if fresh {
                if let (Some(id), Some(plan)) = (&auth.account_id, &limits.plan_type) {
                    if let Err(e) = crate::codex_quota_analysis::record_live(
                        &account_scope(id),
                        plan,
                        &reading.observations,
                    ) {
                        eprintln!("[agenthud-codex] 无法保存额度分析观测: {e}");
                    }
                }
                history::append_snapshot(&snapshot(limits, reading.observed_at, limits.windows()));
            }
            Ok(Some(reading.limits))
        }
        Ok((None, _)) => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) fn fetch_live_rate_limits() -> Result<Option<CodexRateLimits>, String> {
    live().map_err(|e| match e {
        Failure::Unavailable => "Codex 暂时无法查询实时额度".into(),
        _ => "Codex 登录已变更或失效，请刷新额度".into(),
    })
}

/// A transient outage can use the current account's unexpired rollout limits.
/// Never substitute a log for a rejected login, a new credential, or an empty
/// successful response. A fallback is not a new sample.
pub(crate) fn panel_limits() -> Option<CodexRateLimits> {
    select_reading(live(), || latest_rate_limits().ok().flatten())
}

fn select_reading(
    result: Result<Option<CodexRateLimits>, Failure>,
    fallback: impl FnOnce() -> Option<CodexRateLimits>,
) -> Option<CodexRateLimits> {
    match result {
        Ok(reading) => reading,
        Err(Failure::Unavailable) => fallback(),
        Err(_) => None,
    }
}

pub(crate) fn confirmed(limits: &CodexRateLimits) -> bool {
    limits.login_period.is_some() && limits.login_period == current_period()
}

fn snapshot(
    limits: &CodexRateLimits,
    ts: i64,
    windows: Vec<AgentQuotaWindow>,
) -> AgentQuotaSnapshot {
    AgentQuotaSnapshot {
        login_period: limits.login_period.clone(),
        source: "codex".into(),
        ts,
        windows,
        plan_type: limits.plan_type.clone(),
        label: None,
        plan_name: None,
        balance: None,
        message: None,
        grok_monthly: None,
    }
}

// The incremental importer already validates the creator account, provider,
// quota pool and fork boundaries. Never attribute an unscoped log to whoever
// happened to be logged in when the panel opened.
fn indexed_today(
    conn: &Connection,
    limits: &CodexRateLimits,
    from: i64,
    to: i64,
) -> rusqlite::Result<Vec<AgentQuotaSnapshot>> {
    let mut stmt = conn.prepare(
        "SELECT o.observed_at, o.window_minutes, o.used_pct, o.reset_at
         FROM codex_quota_periods p JOIN codex_quota_rollout_observations o
           ON o.account_scope=p.account_scope AND o.plan_type=p.plan_type
         WHERE p.period=?1 AND p.plan_type=?2 AND o.observed_at>=MAX(p.started_at,?3)
           AND o.observed_at<=?4 AND o.used_pct BETWEEN 0 AND 100
           AND o.reset_at>o.observed_at AND o.reset_at-o.observed_at<=(o.window_minutes+1)*60000
         ORDER BY o.observed_at, o.window_minutes",
    )?;
    let mut rows = stmt.query(params![limits.login_period, limits.plan_type, from, to])?;
    let mut result = Vec::<AgentQuotaSnapshot>::new();
    while let Some(row) = rows.next()? {
        let ts: i64 = row.get(0)?;
        let key = match row.get::<_, i64>(1)? {
            300 => "hour5",
            10080 => "weekly",
            43200 => "codex_30d",
            _ => continue,
        };
        if result.last().is_none_or(|s| s.ts != ts) {
            result.push(snapshot(limits, ts, vec![]));
        }
        result.last_mut().unwrap().windows.push(AgentQuotaWindow {
            key: key.into(),
            used_pct: row.get(2)?,
            reset_at: row.get(3)?,
        });
    }
    Ok(result)
}

pub(crate) fn backfill(
    limits: &CodexRateLimits,
    prepare_index: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    static LAST: OnceLock<Mutex<Option<(i64, String)>>> = OnceLock::new();
    let Some(period) = limits.login_period.as_ref() else {
        return Ok(());
    };
    let mut last = LAST
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let checked = backfill_window(now_ms_epoch(), period);
    if last.as_ref() == Some(&checked.key) {
        return Ok(());
    }
    // Usage queries already prepared the index. A quota refresh needs it
    // only on the first backfill for this day and verified login.
    prepare_index()?;
    // Re-read the clock after the index build: a lock wait or a slow prepare
    // crossing midnight must query today's actual local-day window and cache
    // exactly that day, never mix yesterday with today.
    let window = backfill_window(now_ms_epoch(), period);
    let rows = indexed_today(&open_codex_db()?, limits, window.from, window.to)
        .map_err(|e| e.to_string())?;
    if !rows.is_empty() {
        let mut seconds = HashSet::new();
        history::visit_history(&history::history_path()?, |s| {
            if s.source == "codex"
                && s.login_period == limits.login_period
                && s.ts >= window.from
            {
                seconds.insert(s.ts / 1000);
            }
        })?;
        append_backfill_rows(&rows, &mut seconds, history::try_append_snapshot)?;
    }
    *last = Some(window.key);
    Ok(())
}

#[derive(Debug, Clone, PartialEq)]
struct BackfillWindow {
    from: i64,
    to: i64,
    key: (i64, String),
}

fn backfill_window(now_ms: i64, period: &str) -> BackfillWindow {
    let from = crate::today_usage::local_day_start(now_ms);
    BackfillWindow {
        from,
        to: now_ms,
        key: (from, period.to_string()),
    }
}

fn append_backfill_rows(
    rows: &[AgentQuotaSnapshot],
    seconds: &mut HashSet<i64>,
    mut append: impl FnMut(&AgentQuotaSnapshot) -> Result<(), String>,
) -> Result<(), String> {
    for row in rows {
        if seconds.insert(row.ts / 1000) {
            append(row)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA_SQL).unwrap();
        conn
    }

    fn sample(period: Option<&str>) -> Reading {
        Reading {
            limits: CodexRateLimits {
                login_period: period.map(str::to_owned),
                plan_type: Some("pro".into()),
                primary_pct: Some(12.0),
                ..Default::default()
            },
            observations: vec![],
            observed_at: 1000,
        }
    }

    #[test]
    fn nested_and_flat_auth_never_mix_fields() {
        let nested = parse_auth(&serde_json::json!({
            "tokens": {"access_token":" one "}, "account_id":"unrelated"
        }))
        .unwrap();
        assert!(nested.account_id.is_none());
        let flat =
            parse_auth(&serde_json::json!({"access_token":"one","account_id":"acct"})).unwrap();
        assert_ne!(nested.key(), flat.key());
        assert_eq!(flat.account_id.as_deref(), Some("acct"));
        assert!(parse_auth(&serde_json::json!({"tokens":{"access_token":"  "}})).is_err());
    }

    #[test]
    fn credential_rotation_invalidates_responses_but_verified_account_recovers_history() {
        let cache = LiveCache::<CodexAuth>::default();
        let conn = db();
        let period = account_period(&conn, "a", "pro", 1).unwrap();
        let other = account_period(&conn, "b", "pro", 2).unwrap();
        assert_ne!(period, other);
        let token = std::cell::Cell::new("old");
        let load = || {
            Ok(CodexAuth {
                account_id: Some("a".into()),
                access_token: token.get().into(),
            })
        };
        let query = |_: &CodexAuth| Ok(Some(sample(Some(&period))));
        assert!(cache.get(load, query).unwrap().1);
        assert!(!cache.get(load, query).unwrap().1);
        token.set("new");
        assert!(cache.period_for(load().unwrap().key()).is_none());
        assert!(cache.get(load, query).unwrap().1);
        assert_eq!(cache.period().as_ref(), Some(&period));
        assert_eq!(account_period(&conn, "a", "pro", 3).unwrap(), period);
        cache.expire();
        assert!(matches!(
            cache.get(load, |_| {
                token.set("rotated");
                Ok(Some(sample(Some(&period))))
            }),
            Err(Failure::Changed)
        ));
        assert!(cache.period().is_none());
        let wire =
            serde_json::to_string(&snapshot(&sample(Some(&period)).limits, 1, vec![])).unwrap();
        assert!(!wire.contains("account_scope") && !wire.contains("access_token"));
    }

    #[test]
    fn anonymous_credentials_never_recover_an_earlier_period() {
        let cache = LiveCache::<CodexAuth>::default();
        let read = |token: &str| {
            cache
                .get(
                    || {
                        Ok(CodexAuth {
                            account_id: None,
                            access_token: token.into(),
                        })
                    },
                    |_| Ok(Some(sample(None))),
                )
                .unwrap()
                .0
                .unwrap()
                .limits
                .login_period
                .unwrap()
        };
        let a = read("first");
        assert_eq!(read("first"), a);
        assert_ne!(read("second"), a);
        assert_ne!(read("first"), a);
    }

    #[test]
    fn indexed_history_requires_the_same_plan_account_and_valid_window() {
        let conn = db();
        let period = account_period(&conn, "a", "pro", 500).unwrap();
        let limits = sample(Some(&period)).limits;
        conn.execute_batch(
            "INSERT INTO codex_quota_rollout_observations VALUES
            ('a', 300, 100, 10000, 'pro', 0),
            ('a', 43200, 100, 20000, 'pro', 37),
            ('b', 300, 101, 10000, 'pro', 99),
            ('a', 300, 102, 10000, 'plus', 98),
            ('a', 300, 103, 10000, NULL, 97),
            ('a', 300, 104, 104, 'pro', 96),
            ('a', 10080, 105, 20000, 'pro', 200),
            ('a', 300, 801, 20000, 'pro', 25);",
        )
        .unwrap();
        let rows = indexed_today(&conn, &limits, 1, 500).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].windows.len(), 2);
        assert_eq!(rows[0].windows[0].used_pct, 0.);
        assert_eq!(rows[0].windows[1].key, "codex_30d");
        account_period(&conn, "a", "plus", 600).unwrap();
        let returned = account_period(&conn, "a", "pro", 800).unwrap();
        assert_ne!(returned, period);
        assert!(indexed_today(&conn, &limits, 1, 900).unwrap().is_empty());
        let after = indexed_today(&conn, &sample(Some(&returned)).limits, 1, 900).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].ts, 801);
    }

    #[test]
    fn unexpired_fallback_cannot_cross_a_detected_plan_change() {
        let conn = db();
        let mut limits = sample(None).limits;
        limits.primary_reset_at = Some(10000);
        save_scoped_limits(&conn, "a", 100, &limits).unwrap();
        account_period(&conn, "a", "pro", 200).unwrap();
        assert!(scoped_limits_at(&conn, "a", 250).unwrap().is_some());
        account_period(&conn, "a", "plus", 300).unwrap();
        assert!(scoped_limits_at(&conn, "a", 350).unwrap().is_none());
        account_period(&conn, "a", "pro", 400).unwrap();
        assert!(scoped_limits_at(&conn, "a", 450).unwrap().is_none());
        save_scoped_limits(&conn, "a", 500, &limits).unwrap();
        assert!(scoped_limits_at(&conn, "a", 550).unwrap().is_some());
    }

    #[test]
    fn network_fallback_preserves_history_but_suspends_forecasts() {
        let cache = LiveCache::<CodexAuth>::default();
        let load = || {
            Ok(CodexAuth {
                account_id: Some("a".into()),
                access_token: "token".into(),
            })
        };
        let key = load().unwrap().key();
        cache
            .get(load, |_| Ok(Some(sample(Some("first")))))
            .unwrap();
        assert_eq!(cache.successful_period_for(key).as_deref(), Some("first"));
        assert!(cache.successful_period_for([0; 32]).is_none());
        cache.expire();
        assert!(cache.get(load, |_| Err(Failure::Unavailable)).is_err());
        assert_eq!(cache.period_for(key).as_deref(), Some("first"));
        assert!(cache.successful_period_for(key).is_none());
        assert_eq!(cache.period_state_for(key), Some(("first".into(), false)));
        assert_eq!(cache.period_state_for([0; 32]), None);
        cache.expire();
        cache
            .get(load, |_| Ok(Some(sample(Some("first")))))
            .unwrap();
        assert_eq!(cache.period_state_for(key), Some(("first".into(), true)));
        cache.expire();
        cache
            .get(load, |_| Ok(Some(sample(Some("second")))))
            .unwrap();
        assert_eq!(cache.successful_period_for(key).as_deref(), Some("second"));
    }

    #[test]
    fn only_transient_failure_allows_local_fallback() {
        for result in [Ok(None), Err(Failure::Changed), Err(Failure::Rejected)] {
            assert!(select_reading(result, || panic!("unexpected fallback")).is_none());
        }
        let fallback =
            select_reading(Err(Failure::Unavailable), || Some(sample(None).limits)).unwrap();
        assert_eq!(fallback.primary_pct, Some(12.));
        assert!(fallback.login_period.is_none());
    }

    #[test]
    fn backfill_window_uses_local_day_start_and_same_now_for_query_and_key() {
        let now = crate::today_usage::local_day_start(1_700_000_000_000) + 10_000;
        let day = crate::today_usage::local_day_start(now);
        let window = backfill_window(now, "period-a");
        assert_eq!(window.from, day);
        assert_eq!(window.to, now);
        assert_eq!(window.key, (day, "period-a".to_string()));
        assert_eq!(backfill_window(now + 2_000, "period-a").key, window.key);
        assert_ne!(backfill_window(now, "period-b").key, window.key);
        let next_day = crate::today_usage::local_day_start(now + 2 * 86_400_000);
        assert_ne!(backfill_window(next_day, "period-a").key, window.key);
    }

    #[test]
    fn backfill_append_failure_keeps_rows_retryable_with_written_second_deduped() {
        let limits = sample(Some("period-a")).limits;
        let rows = vec![
            snapshot(&limits, 1_000, Vec::new()),
            snapshot(&limits, 2_000, Vec::new()),
            snapshot(&limits, 3_000, Vec::new()),
        ];
        let mut written = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let error = append_backfill_rows(&rows, &mut seen, |row| {
            if row.ts == 2_000 {
                return Err("write failed".into());
            }
            written.push(row.ts);
            Ok(())
        })
        .unwrap_err();
        assert_eq!(error, "write failed");
        assert_eq!(written, [1_000], "失败那一行及后续行不得继续写");

        let mut retry_seen: std::collections::HashSet<i64> =
            written.iter().map(|ts| ts / 1000).collect();
        append_backfill_rows(&rows, &mut retry_seen, |row| {
            written.push(row.ts);
            Ok(())
        })
        .unwrap();
        assert_eq!(written, [1_000, 2_000, 3_000], "重试跳过已写入的同秒行");
    }
}
