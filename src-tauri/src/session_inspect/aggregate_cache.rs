//! Reuse complete SQLite scans only while the watched file and window allow it.
//! Refresh external metadata, activity and task lineage independently.
use super::watch::Watch;
use super::{activity_state, LiveSession, ModelPrice, RequestLogRow};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const IDLE: Duration = Duration::from_secs(60);
const MAX_ROWS: usize = 8192;
const MAX_SESSIONS: usize = 256;
const MAX_TEXT: usize = 1024 * 1024;
static LAST: Mutex<Option<Snapshot>> = Mutex::new(None);

#[derive(PartialEq)]
struct Scope {
    fx: f64,
    hours: i64,
    tasks: bool,
    points: bool,
}

struct Entry {
    text: usize,
    rows: Vec<RequestLogRow>,
    background: Vec<bool>,
    value: LiveSession,
}

type Entries = HashMap<(String, String), Entry>;

struct Snapshot {
    at: Instant,
    scope: Scope,
    prices: BTreeMap<String, ModelPrice>,
    entries: Entries,
    watches: HashMap<String, Watch>,
}

pub(super) struct Round {
    scope: Scope,
    previous: Entries,
    pub(super) watches: HashMap<String, Watch>,
    next: Entries,
    rows: usize,
    text: usize,
}

// Count variable-length input too. A single unusually long model or project
// name must not pin an oversized snapshot between refreshes.
fn text_size(row: &RequestLogRow) -> usize {
    row.source.capacity()
        + row.row_key.capacity()
        + row.model_id.capacity()
        + row.provider_id.capacity()
        + [
            &row.session_id,
            &row.project,
            &row.status,
            &row.error_code,
            &row.service_tier,
            &row.device,
        ]
        .into_iter()
        .flatten()
        .map(String::capacity)
        .sum::<usize>()
}

impl Round {
    pub(super) fn begin(
        prices: &BTreeMap<String, ModelPrice>,
        fx: f64,
        hours: i64,
        tasks: bool,
        points: bool,
        today: bool,
    ) -> Self {
        let prior = LAST.lock().unwrap_or_else(|e| e.into_inner()).take();
        let scope = Scope {
            fx,
            hours,
            tasks,
            points,
        };
        Self::new(scope, prices, prior, today)
    }

    fn new(
        scope: Scope,
        prices: &BTreeMap<String, ModelPrice>,
        prior: Option<Snapshot>,
        today: bool,
    ) -> Self {
        let (previous, watches) = prior
            .filter(|p| !today && p.at.elapsed() < IDLE && p.scope == scope && &p.prices == prices)
            .map(|p| (p.entries, p.watches))
            .unwrap_or_default();
        Self {
            scope,
            previous,
            watches,
            next: Entries::new(),
            rows: if today { MAX_ROWS } else { 0 },
            text: 0,
        }
    }

    pub(super) fn restore(
        &mut self,
        source: &str,
        now: i64,
    ) -> Option<HashMap<String, LiveSession>> {
        let mut count = 0;
        let mut rows = 0;
        let mut text = 0;
        for ((src, _), entry) in &self.previous {
            if src == source {
                count += 1;
                rows += entry.rows.len();
                text += entry.text;
            }
        }
        if self.rows + rows > MAX_ROWS
            || self.text + text > MAX_TEXT
            || self.next.len() + count > MAX_SESSIONS
        {
            return None;
        }
        self.rows += rows;
        self.text += text;
        let mut sessions = HashMap::with_capacity(count);
        for (key, mut entry) in self.previous.extract_if(|(src, _), _| src == source) {
            entry.value.state = activity_state(now, entry.value.last_at).into();
            sessions.insert(key.1.clone(), entry.value.clone());
            self.next.insert(key, entry);
        }
        Some(sessions)
    }

    pub(super) fn complete(&self, source: &str, count: usize) -> bool {
        self.next.keys().filter(|(src, _)| src == source).count() == count
    }

    pub(super) fn get_or_compute(
        &mut self,
        source: &str,
        id: &str,
        mut rows: Vec<RequestLogRow>,
        background: &HashSet<String>,
        now: i64,
        compute: impl FnOnce(&[RequestLogRow]) -> LiveSession,
    ) -> LiveSession {
        // Keep small Codex/Claude groups too so a single short session does not block reuse.
        if (rows.len() < 8 && !matches!(source, "codex" | "claude"))
            || self.rows + rows.len() > MAX_ROWS
            || self.next.len() >= MAX_SESSIONS
        {
            return compute(&rows);
        }
        let text = id.len() + rows.iter().map(text_size).sum::<usize>();
        if self.text + text > MAX_TEXT {
            return compute(&rows);
        }
        self.text += text;
        self.rows += rows.len();
        let key = (source.to_owned(), id.to_owned());
        let flags: Vec<bool> = if background.is_empty() {
            Vec::new()
        } else {
            rows.iter()
                .map(|r| background.contains(&r.row_key))
                .collect()
        };
        // Compare ordered contents, including corrections with unchanged timestamps
        // and row counts. Never reuse the previous activity state or display metadata.
        let value = match self.previous.remove(&key) {
            Some(old) if old.rows == rows && old.background == flags => {
                let mut value = old.value;
                value.state = activity_state(now, value.last_at).into();
                value
            }
            _ => compute(&rows),
        };
        rows.shrink_to_fit();
        self.next.insert(
            key,
            Entry {
                text,
                rows,
                background: flags,
                value: value.clone(),
            },
        );
        value
    }

    pub(super) fn finish(self, prices: BTreeMap<String, ModelPrice>) {
        if self.next.is_empty() && self.watches.is_empty() {
            return;
        }
        let at = Instant::now();
        let snapshot = Snapshot {
            at,
            scope: self.scope,
            prices,
            entries: self.next,
            watches: self.watches,
        };
        let old = LAST
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .replace(snapshot);
        drop(old);
        // Drop idle connections and results together without holding the mutex during close.
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(IDLE).await;
            let mut slot = LAST.lock().unwrap_or_else(|e| e.into_inner());
            if slot.as_ref().is_some_and(|s| s.at == at) {
                let expired = slot.take();
                drop(slot);
                drop(expired);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        aggregate, session_groups, tests::make_session_row, SessionPrices, ACTIVE_WINDOW_MS,
    };
    use super::*;

    fn scope() -> Scope {
        Scope {
            fx: 7.0,
            hours: 6,
            tasks: true,
            points: true,
        }
    }

    fn snapshot(round: Round) -> Snapshot {
        Snapshot {
            at: Instant::now(),
            prices: BTreeMap::new(),
            scope: round.scope,
            entries: round.next,
            watches: round.watches,
        }
    }

    fn step(
        prior: Option<Snapshot>,
        rows: Vec<RequestLogRow>,
        now: i64,
        background: &HashSet<String>,
        expected_hit: bool,
    ) -> (Snapshot, LiveSession) {
        let prices = BTreeMap::new();
        let mut round = Round::new(scope(), &prices, prior, false);
        let mut computed = false;
        let value = round.get_or_compute("codex", "test", rows, background, now, |rows| {
            computed = true;
            aggregate(
                "codex",
                "test",
                rows,
                &mut SessionPrices::new(&prices),
                7.0,
                now,
                background,
                true,
                true,
            )
        });
        assert_eq!(!computed, expected_hit);
        (snapshot(round), value)
    }

    #[test]
    fn sqlite_corrections_window_expiry_and_activity_are_visible() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE model_usage(started_at INTEGER, model_id TEXT, provider_id TEXT,
            input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER,
            cache_creation_input_tokens INTEGER, computed_total_tokens INTEGER,
            reasoning_tokens INTEGER, session_id TEXT);
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1000)
            INSERT INTO model_usage SELECT n,'m','p',1,2,0,0,3,0,'test' FROM seq;",
        )
        .unwrap();
        let load = |from| {
            let mut rows = session_groups(&db, "codex", from, 2000, &mut HashMap::new())
                .unwrap()
                .remove("test")
                .unwrap();
            rows.sort_by_key(|row| row.started_at);
            rows
        };
        let empty = HashSet::new();
        let (first, mut a) = step(None, load(1), 1000, &empty, false);
        a.title = Some("external title".into());
        let (second, b) = step(Some(first), load(1), 1001 + ACTIVE_WINDOW_MS, &empty, true);
        assert_eq!(a.state, "running");
        assert_eq!(b.state, "idle");
        assert!(b.title.is_none());
        assert!(std::sync::Arc::ptr_eq(&a.points, &b.points));
        assert!(std::sync::Arc::ptr_eq(
            &a.recent_requests,
            &b.recent_requests
        ));
        db.execute(
            "UPDATE model_usage SET input_tokens=999 WHERE started_at=500",
            [],
        )
        .unwrap();
        let (third, c) = step(Some(second), load(1), 2000, &empty, false);
        assert_eq!(c.input_tokens, b.input_tokens + 998);
        let (fourth, d) = step(Some(third), load(2), 2000, &empty, false);
        assert_eq!(d.requests, 999);
        let rows = load(2);
        let background = HashSet::from([rows[0].row_key.clone()]);
        step(Some(fourth), rows, 2000, &background, false);
    }

    #[test]
    fn restore_requires_complete_source_and_preserves_entries_for_next_poll() {
        let rows = (1..=10)
            .map(|n| make_session_row("codex", n, 1, 0, 0, 1))
            .collect();
        let prior = step(None, rows, 11, &HashSet::new(), false).0;
        let mut round = Round::new(scope(), &BTreeMap::new(), Some(prior), false);
        let hit = round.restore("codex", 11 + ACTIVE_WINDOW_MS).unwrap();
        assert_eq!(hit["test"].state, "idle");
        assert!(!round.complete("codex", 2));
        assert!(round.complete("codex", 1));
        let mut next = Round::new(scope(), &BTreeMap::new(), Some(snapshot(round)), false);
        assert_eq!(next.restore("codex", 12).unwrap()["test"].requests, 10);
    }

    #[test]
    fn cache_is_bounded_and_invalidated_by_settings_and_expiry() {
        let rows = || {
            (1..=10)
                .map(|n| make_session_row("codex", n, 1, 0, 0, 1))
                .collect::<Vec<_>>()
        };
        let prior = || step(None, rows(), 11, &HashSet::new(), false).0;
        let empty = BTreeMap::new();
        let prices = BTreeMap::from([("m".to_string(), ModelPrice::default())]);
        let mut expired = prior();
        expired.at -= IDLE;
        for round in [
            Round::new(scope(), &prices, Some(prior()), false),
            Round::new(scope(), &empty, Some(expired), false),
            Round::new(scope(), &empty, Some(prior()), true),
            Round::new(Scope { fx: 6.0, ..scope() }, &empty, Some(prior()), false),
            Round::new(
                Scope {
                    hours: 1,
                    ..scope()
                },
                &empty,
                Some(prior()),
                false,
            ),
            Round::new(
                Scope {
                    tasks: false,
                    ..scope()
                },
                &empty,
                Some(prior()),
                false,
            ),
            Round::new(
                Scope {
                    points: false,
                    ..scope()
                },
                &empty,
                Some(prior()),
                false,
            ),
        ] {
            assert!(round.previous.is_empty());
        }
        let mut huge = rows();
        huge[0].project = Some("x".repeat(MAX_TEXT));
        assert!(step(None, huge, 11, &HashSet::new(), false)
            .0
            .entries
            .is_empty());
        let mut tiny = rows();
        tiny.truncate(2);
        assert_eq!(
            step(None, tiny, 11, &HashSet::new(), false).0.entries.len(),
            1
        );
    }
}
