//! Compare adjacent live readings with local settlements. The interval and
//! its sessions share a clock, not a per-session percentage allocation.
use super::{
    requests_between, Observation, QuotaContext, Request, DAY_MS, MAX_SAMPLE_GAP_MS,
    SETTLE_DELAY_MS,
};
use rusqlite::Connection;
use serde::Serialize;
use std::collections::{HashMap, HashSet};

const PER_WINDOW: usize = 12;
const MAX_SESSIONS: usize = 8;

#[derive(Serialize)]
pub(super) struct Change {
    minutes: i64,
    start: i64,
    end: i64,
    reset_at: i64,
    before_used: f64,
    after_used: f64,
    requests: usize,
    tokens: i64,
    session_count: usize,
    incomplete: bool,
    sessions: Vec<Activity>,
}

#[derive(Serialize)]
struct Activity {
    task_key: String,
    title: Option<String>,
    requests: usize,
    tokens: i64,
    cached: i64,
    output: i64,
}

pub(super) struct SessionIndex(HashMap<String, Indexed>);

struct Indexed {
    task_key: String,
    context: QuotaContext,
    repeats: HashMap<i64, usize>,
}

// Input is ordered and already restricted to the latest uninterrupted plan.
// Keep the two readings adjacent even if an invalid reading breaks a series.
fn intervals(observations: &[(Observation, String)], now: i64) -> Vec<(Observation, Observation)> {
    let mut result = Vec::new();
    for minutes in [300, 10_080, 43_200] {
        let mut newer: Option<&(Observation, String)> = None;
        let mut count = 0;
        for entry in observations
            .iter()
            .rev()
            .filter(|(o, _)| o.window_minutes == minutes)
        {
            let (a, plan) = entry;
            if a.observed_at < now - 3 * DAY_MS {
                break;
            }
            if a.observed_at > now - SETTLE_DELAY_MS {
                continue;
            }
            let Some((b, next_plan)) = newer.replace(entry) else {
                continue;
            };
            if !plan.is_empty()
                && plan == next_plan
                && a.valid()
                && b.valid()
                && a.reset_at == b.reset_at
                && a.used_pct < b.used_pct
                && (1..=MAX_SAMPLE_GAP_MS).contains(&(b.observed_at - a.observed_at))
            {
                result.push((*a, *b));
                count += 1;
                if count == PER_WINDOW {
                    break;
                }
            }
        }
    }
    result.sort_by_key(|(_, end)| (std::cmp::Reverse(end.observed_at), end.window_minutes));
    result
}

fn indexed_sessions(
    conn: &Connection,
    account: &str,
    active: &HashSet<&str>,
) -> rusqlite::Result<HashMap<String, Indexed>> {
    let mut result = HashMap::new();
    if active.is_empty() {
        return Ok(result);
    }
    let mut stmt =
        conn.prepare("SELECT offset, quota_context FROM file_progress WHERE path = ?1")?;
    for (session_id, path) in crate::session_inspect::codex_paths(conn, active)? {
        let Some(path) = path else { continue };
        let (offset, raw): (u64, Option<String>) = stmt
            .query_row([path.to_string_lossy().as_ref()], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
        let Some(raw) = raw else { continue };
        let Ok((indexed_at, mut context)) = serde_json::from_str::<(u64, QuotaContext)>(&raw)
        else {
            continue;
        };
        if offset != indexed_at
            || context.index_version != QuotaContext::INDEX_VERSION
            || context.account.as_deref() != Some(account)
        {
            continue;
        }
        let mut repeats = HashMap::new();
        for at in context.repeated_usage.drain(..) {
            *repeats.entry(at).or_default() += 1;
        }
        result.insert(
            session_id,
            Indexed {
                task_key: crate::session_inspect::task_key("codex", &path),
                context,
                repeats,
            },
        );
    }
    Ok(result)
}

// Drop confirmed inherited/replayed settlements once for all windows, live
// fits and historical checks. At equal timestamps the last events are replays.
pub(super) fn prepare(
    conn: &Connection,
    account: &str,
    requests: &mut Vec<Request>,
) -> rusqlite::Result<SessionIndex> {
    let active = requests
        .iter()
        .filter(|row| row.attributable)
        .map(|row| row.session_id.as_str())
        .collect();
    let mut indexed = indexed_sessions(conn, account, &active)?;
    requests.reverse();
    requests.retain(|row| {
        let Some(meta) = indexed.get_mut(&row.session_id) else {
            return true;
        };
        if meta.context.inherited_at(row.at) {
            return false;
        }
        if !row.attributable {
            return true;
        }
        if let Some(left) = meta.repeats.get_mut(&row.at) {
            if *left > 0 {
                *left -= 1;
                return false;
            }
        }
        true
    });
    requests.reverse();
    Ok(SessionIndex(indexed))
}

pub(super) fn recent(
    index: &SessionIndex,
    observations: &[(Observation, String)],
    requests: &[Request],
    now: i64,
    titles: impl FnOnce() -> HashMap<String, String>,
) -> Vec<Change> {
    let spans = intervals(observations, now);
    let indexed = &index.0;
    let names = std::cell::LazyCell::new(titles);
    let mut result = Vec::new();
    for (a, b) in spans {
        let mut change = Change {
            minutes: a.window_minutes,
            start: a.observed_at,
            end: b.observed_at,
            reset_at: a.reset_at,
            before_used: a.used_pct,
            after_used: b.used_pct,
            requests: 0,
            tokens: 0,
            incomplete: false,
            session_count: 0,
            sessions: Vec::new(),
        };
        let mut by_session = HashMap::new();
        for row in requests_between(requests, change.start, change.end) {
            let id = row.session_id.as_str();
            let Some(meta) = indexed
                .get(id)
                .filter(|_| row.attributable && row.tokens.valid())
            else {
                change.incomplete = true;
                continue;
            };
            let entry = by_session.entry(id).or_insert_with(|| Activity {
                task_key: meta.task_key.clone(),
                title: names
                    .get(meta.context.thread_id.as_deref().unwrap_or(id))
                    .map(|name| name.chars().take(120).collect()),
                requests: 0,
                tokens: 0,
                cached: 0,
                output: 0,
            });
            let tokens = if row.total_tokens > 0 {
                row.total_tokens
            } else {
                row.tokens.total()
            };
            entry.requests += 1;
            entry.tokens += tokens;
            entry.cached += row.tokens.cached;
            entry.output += row.tokens.output;
            change.requests += 1;
            change.tokens += tokens;
        }
        change.session_count = by_session.len();
        let mut sessions: Vec<_> = by_session.into_iter().collect();
        sessions.sort_unstable_by_key(|(id, s)| (std::cmp::Reverse(s.tokens), *id));
        change.sessions = sessions
            .into_iter()
            .take(MAX_SESSIONS)
            .map(|(_, s)| s)
            .collect();
        result.push(change);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::super::{load_observations, load_requests, MINUTE_MS};
    use super::*;
    use rusqlite::params;

    fn reading(minute: i64, used: f64, window: i64) -> (Observation, String) {
        (
            Observation {
                window_minutes: window,
                observed_at: minute * MINUTE_MS,
                reset_at: 300 * MINUTE_MS,
                used_pct: used,
            },
            "pro".into(),
        )
    }

    #[test]
    fn only_adjacent_same_cycle_settled_rises_are_comparable() {
        let mut rows = vec![
            reading(1, 4., 300),
            reading(5, 4., 300),
            reading(10, 5., 300),
            reading(12, 7., 300),
            reading(14, 9., 300),
            reading(45, 14., 300),
            reading(48, 12., 300),
            reading(50, 15., 300),
            reading(51, 18., 300),
            reading(52, 101., 300),
            reading(53, 99., 300),
            reading(54, 100., 300),
            reading(55, 100., 300),
            reading(56, 100., 300),
        ];
        rows[3].0.reset_at += MINUTE_MS;
        rows[7].1 = "plus".into();
        let spans = intervals(&rows, 60 * MINUTE_MS);
        assert_eq!(
            spans
                .iter()
                .map(|(a, b)| (a.observed_at / MINUTE_MS, b.observed_at / MINUTE_MS))
                .collect::<Vec<_>>(),
            [(53, 54), (5, 10)]
        );
        assert_eq!(intervals(&rows, 55 * MINUTE_MS).len(), 1);
        assert!(intervals(&rows, 4 * DAY_MS).is_empty());
    }

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(crate::codex::SCHEMA_SQL).unwrap();
        db
    }

    fn index(db: &Connection, id: &str, account: &str, repeats: Vec<i64>) {
        let ctx = QuotaContext {
            account: Some(account.to_owned()),
            index_version: QuotaContext::INDEX_VERSION,
            repeated_usage: repeats,
            ..Default::default()
        };
        db.execute(
            "INSERT INTO file_progress(path,offset,size,quota_context) VALUES(?1,10,10,?2)",
            params![
                format!("/private/{id}.jsonl"),
                serde_json::to_string(&(10, ctx)).unwrap()
            ],
        )
        .unwrap();
    }

    fn request(
        db: &Connection,
        id: &str,
        seq: i64,
        minute: i64,
        account: Option<&str>,
        pool: &str,
    ) {
        db.execute(
            "INSERT INTO model_usage(session_id,event_seq,started_at,model_id,
            quota_account_scope,quota_pool_id,input_tokens,cache_read_input_tokens,output_tokens,
            computed_total_tokens) VALUES (?1,?2,?3,'demo',?4,?5,100,60,5,105)",
            params![id, seq, minute * MINUTE_MS, account, pool],
        )
        .unwrap();
    }

    #[test]
    fn live_and_replayed_samples_count_one_settlement_at_a_shared_timestamp() {
        let db = db();
        index(&db, "demo", "a", vec![5 * MINUTE_MS]);
        request(&db, "demo", 1, 5, Some("a"), "codex");
        request(&db, "demo", 2, 5, Some("a"), "codex");
        db.execute("UPDATE model_usage SET service_tier='default'", [])
            .unwrap();
        let now = 12 * MINUTE_MS;
        let mut requests = load_requests(&db, "a", 0, now).unwrap();
        let index = prepare(&db, "a", &mut requests).unwrap();
        let rows = [reading(1, 2., 300), reading(10, 5., 300)];
        let samples = super::super::collect_samples(&rows, &requests, "pro", now);
        let changes = recent(&index, &rows, &requests, now, HashMap::new);
        assert_eq!(requests.len(), 1);
        assert_eq!(samples[&("demo".into(), "standard")][0].tokens.total(), 105);
        assert_eq!(changes[0].tokens, 105);
    }

    #[test]
    fn scoped_intervals_exclude_replays_other_accounts_and_unknown_pools() {
        let db = db();
        let account = "private-account";
        for window in [300, 10080, 43200] {
            for (minute, pct) in [(1, 10.), (10, 12.)] {
                db.execute(
                    "INSERT INTO codex_quota_observations VALUES (?1,?2,?3,?4,'pro',?5)",
                    params![account, window, minute * MINUTE_MS, 300 * MINUTE_MS, pct],
                )
                .unwrap();
            }
        }
        index(&db, "alpha", account, vec![4 * MINUTE_MS]);
        index(&db, "beta", account, vec![]);
        index(&db, "wrong", "other", vec![]);
        request(&db, "alpha", 1, 1, Some(account), "codex"); // start excluded
        request(&db, "alpha", 2, 2, Some(account), "codex");
        request(&db, "alpha", 3, 4, Some(account), "codex");
        request(&db, "alpha", 4, 10, Some(account), "codex"); // end included
        request(&db, "alpha", 5, 11, Some(account), "codex");
        request(&db, "beta", 1, 6, Some(account), "codex");
        request(&db, "beta", 2, 7, Some(account), "other");
        request(&db, "beta", 3, 7, None, "codex");
        request(&db, "beta", 4, 7, Some("other"), "codex");
        request(&db, "wrong", 1, 8, Some(account), "codex");
        request(&db, "missing", 1, 8, Some(account), "codex");
        let now = 15 * MINUTE_MS;
        let observations = load_observations(&db, account, 0, now).unwrap();
        let mut requests = load_requests(&db, account, 0, now).unwrap();
        let index = prepare(&db, account, &mut requests).unwrap();
        assert!(!requests.iter().any(|r| r.at == 4 * MINUTE_MS));
        assert!(requests.windows(2).all(|w| w[0].at <= w[1].at));
        let changes = recent(&index, &observations, &requests, now, || {
            HashMap::from([("alpha".to_owned(), "Example".to_owned())])
        });
        assert_eq!(changes.len(), 3);
        for change in &changes {
            assert!(change.incomplete);
            assert_eq!(
                (change.requests, change.tokens, change.session_count),
                (3, 315, 2)
            );
            assert_eq!(change.sessions[0].title.as_deref(), Some("Example"));
            assert_eq!(
                (change.sessions[0].cached, change.sessions[0].output),
                (120, 10)
            );
            assert_eq!(
                change.sessions[0].task_key,
                crate::session_inspect::task_key(
                    "codex",
                    std::path::Path::new("/private/alpha.jsonl")
                )
            );
        }
        let wire = serde_json::to_string(&changes).unwrap();
        assert!(!wire.contains("private") && !wire.contains("alpha") && !wire.contains("wrong"));
    }

    #[test]
    fn no_local_settlements_still_show_the_change_and_history_is_capped() {
        let db = db();
        let rows: Vec<_> = (1..=20).map(|i| reading(i, i as f64, 300)).collect();
        let index = prepare(&db, "a", &mut Vec::new()).unwrap();
        let changes = recent(&index, &rows, &[], 22 * MINUTE_MS, || {
            panic!("no titles needed")
        });
        assert_eq!(changes.len(), PER_WINDOW);
        assert_eq!(changes[0].end, 20 * MINUTE_MS);
        assert_eq!(changes[0].session_count, 0);
        assert!(changes[0].sessions.is_empty());
    }

    #[test]
    fn session_limit_does_not_truncate_totals_and_ambiguous_index_is_rejected() {
        let db = db();
        let rows = [reading(1, 0., 300), reading(2, 4., 300)];
        for i in 0..11 {
            let id = format!("session{i}");
            index(&db, &id, "a", vec![]);
            request(&db, &id, 1, 2, Some("a"), "codex");
        }
        db.execute(
            "INSERT INTO file_progress VALUES ('/elsewhere/session0.jsonl', 0, 0, NULL)",
            [],
        )
        .unwrap();
        db.execute(
            "UPDATE file_progress SET offset=15 WHERE path='/private/session1.jsonl'",
            [],
        )
        .unwrap();
        let now = 4 * MINUTE_MS;
        let mut requests = load_requests(&db, "a", 0, now).unwrap();
        let index = prepare(&db, "a", &mut requests).unwrap();
        let changes = recent(&index, &rows, &requests, now, HashMap::new);
        let change = &changes[0];
        assert_eq!(change.sessions.len(), MAX_SESSIONS);
        assert_eq!(change.session_count, 9);
        assert_eq!(change.tokens, 945);
        assert!(change.incomplete);
    }
}
