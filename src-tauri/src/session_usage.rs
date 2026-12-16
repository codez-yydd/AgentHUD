//! Shared read-only queries for CLI session indexes.
use crate::{db, local_agents::LocalAgentSource, projects};
use rusqlite::{Connection, OptionalExtension};

pub(crate) fn stats_at(conn: &Connection, from: i64, to: i64) -> rusqlite::Result<db::Stats> {
    let mut stmt = conn.prepare(
        "SELECT model_id,SUM(requests),SUM(input_tokens),SUM(output_tokens),
        SUM(cache_read_input_tokens),SUM(cache_creation_input_tokens),SUM(reasoning_tokens),
        SUM(computed_total_tokens),provider_id FROM usage_total WHERE started_at>=?1 AND started_at<?2
        GROUP BY model_id,provider_id ORDER BY 8 DESC,model_id",
    )?;
    let by_model = stmt
        .query_map([from, to], |r| {
            Ok(db::ModelStat {
                model_id: r.get(0)?,
                provider_id: r.get(8)?,
                requests: r.get(1)?,
                input_tokens: r.get(2)?,
                output_tokens: r.get(3)?,
                cache_read_tokens: r.get(4)?,
                cache_write_tokens: r.get(5)?,
                reasoning_tokens: r.get(6)?,
                total_tokens: r.get(7)?,
                speed: Default::default(),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let overall = db::OverallStat {
        requests: by_model.iter().map(|m| m.requests).sum(),
        input_tokens: by_model.iter().map(|m| m.input_tokens).sum(),
        output_tokens: by_model.iter().map(|m| m.output_tokens).sum(),
        cache_read_tokens: by_model.iter().map(|m| m.cache_read_tokens).sum(),
        cache_write_tokens: by_model.iter().map(|m| m.cache_write_tokens).sum(),
        reasoning_tokens: by_model.iter().map(|m| m.reasoning_tokens).sum(),
        total_tokens: by_model.iter().map(|m| m.total_tokens).sum(),
        speed: Default::default(),
    };
    let (earliest_ms, latest_ms) = conn.query_row(
        "SELECT MIN(started_at), MAX(started_at) FROM usage_total",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let current_model = conn
        .query_row(
            "SELECT model_id,provider_id,started_at FROM usage_total ORDER BY started_at DESC LIMIT 1",
            [],
            |r| Ok(db::CurrentModelStat {
                model_id: r.get(0)?,
                provider_id: r.get(1)?,
                last_used_ms: r.get(2)?,
            }),
        )
        .optional()?;
    Ok(db::Stats {
        from_ms: from,
        to_ms: to,
        overall,
        by_model,
        earliest_ms,
        latest_ms,
        current_model,
    })
}

pub(crate) fn trend_at(
    conn: &Connection,
    from: i64,
    to: i64,
    bucket: &str,
) -> rusqlite::Result<Vec<db::TrendBucketRaw>> {
    let mut out = Vec::new();
    let mut stmt = conn.prepare(
        "SELECT model_id,SUM(requests),SUM(input_tokens),
        SUM(output_tokens),SUM(cache_read_input_tokens),SUM(computed_total_tokens),
        SUM(cache_creation_input_tokens),provider_id FROM usage_total WHERE started_at>=?1 AND started_at<?2 GROUP BY model_id,provider_id",
    )?;
    for range in db::TrendRanges::new(from, to, bucket, true, Some(5_000)) {
        let by_model = stmt
            .query_map([range.query_from, range.query_to], |r| {
                Ok(db::BucketModelStat {
                    model_id: r.get(0)?,
                    provider_id: r.get(7)?,
                    requests: r.get(1)?,
                    input_tokens: r.get(2)?,
                    output_tokens: r.get(3)?,
                    cache_read_tokens: r.get(4)?,
                    total_tokens: r.get(5)?,
                    cache_write_tokens: r.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        out.push(db::TrendBucketRaw {
            label: db::bucket_label(range.start_ms, bucket),
            requests: by_model.iter().map(|m| m.requests).sum(),
            total_tokens: by_model.iter().map(|m| m.total_tokens).sum(),
            by_model,
        });
    }
    Ok(out)
}

/// Each local-only importer exposes a usage_total view for statistics and a
/// model_usage view for request details. One database has one provider.
pub(crate) struct SessionSource {
    pub name: &'static str,
    pub present: fn() -> bool,
    pub open: fn() -> Result<Connection, String>,
}
impl LocalAgentSource for SessionSource {
    fn source(&self) -> &'static str {
        self.name
    }
    fn has_local_data(&self) -> bool {
        (self.present)()
    }
    fn list_models(&self) -> Result<Vec<db::ModelInfo>, String> {
        let conn = (self.open)()?;
        let mut stmt = conn
            .prepare("SELECT DISTINCT model_id, provider_id FROM usage_total ORDER BY model_id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(db::ModelInfo {
                    provider_id: r.get(1)?,
                    model_id: r.get(0)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
    }
    fn query_stats(&self, from: i64, to: i64) -> Result<db::Stats, String> {
        stats_at(&(self.open)()?, from, to).map_err(|e| e.to_string())
    }
    fn query_trend(
        &self,
        from: i64,
        to: i64,
        bucket: &str,
    ) -> Result<Vec<db::TrendBucketRaw>, String> {
        trend_at(&(self.open)()?, from, to, bucket).map_err(|e| e.to_string())
    }
    fn query_period_buckets(
        &self,
        periods: &[(i64, i64)],
    ) -> Result<Vec<db::PeriodBucket>, String> {
        let conn = (self.open)()?;
        let mut stmt = conn
            .prepare(
                "SELECT COALESCE(SUM(computed_total_tokens),0), COALESCE(SUM(requests),0)
             FROM usage_total WHERE started_at>=?1 AND started_at<?2",
            )
            .map_err(|e| e.to_string())?;
        periods
            .iter()
            .map(|&(reset_at, end_at)| {
                stmt.query_row([reset_at, end_at], |r| {
                    Ok(db::PeriodBucket {
                        reset_at,
                        end_at,
                        total_tokens: r.get(0)?,
                        requests: r.get(1)?,
                    })
                })
                .map_err(|e| e.to_string())
            })
            .collect()
    }

    // These connection-based projections use the same normalized model_usage
    // columns. Never fabricate individual calls from a cumulative shutdown.
    fn query_window_sessions(
        &self,
        start: i64,
        limit: usize,
    ) -> Result<crate::session_hud::AgentWindowSessions, String> {
        crate::opencode::query_window_sessions_at(&(self.open)()?, start, limit)
    }
    fn query_project_model_rows(
        &self,
        from: i64,
        to: i64,
    ) -> Result<Vec<projects::ProjectModelRow>, String> {
        crate::opencode::query_project_model_rows_at(&(self.open)()?, from, to)
    }
    fn query_project_session_counts(
        &self,
        from: i64,
        to: i64,
    ) -> Result<Vec<(String, i64)>, String> {
        crate::opencode::query_project_session_counts_at(&(self.open)()?, from, to)
    }
    fn query_project_display_paths(&self) -> Result<Vec<(String, String)>, String> {
        crate::opencode::query_project_display_paths_at(&(self.open)()?)
    }
    fn query_project_sessions(
        &self,
        key: &str,
        from: i64,
        to: i64,
        offset: u32,
        limit: u32,
    ) -> Result<(u32, Vec<projects::ProjectSessionModelRow>), String> {
        crate::opencode::query_project_sessions_at(&(self.open)()?, key, from, to, offset, limit)
    }
}

impl SessionSource {
    pub fn snapshot(
        &self,
        from: i64,
        to: i64,
        bucket: &str,
    ) -> Result<(db::Stats, Vec<db::TrendBucketRaw>), String> {
        let mut conn = (self.open)()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let stats = stats_at(&tx, from, to).map_err(|e| e.to_string())?;
        let trend = trend_at(&tx, from, to, bucket).map_err(|e| e.to_string())?;
        Ok((stats, trend))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone as _;

    fn insert_row(conn: &Connection, started_at: i64, tokens: i64) {
        conn.execute(
            "INSERT INTO usage_total
                (model_id, provider_id, started_at, requests, input_tokens, output_tokens,
                 cache_read_input_tokens, computed_total_tokens, cache_creation_input_tokens)
             VALUES ('m', 'p', ?1, 1, 0, 0, 0, ?2, 0)",
            rusqlite::params![started_at, tokens],
        )
        .unwrap();
    }

    #[test]
    fn day_trend_uses_local_boundaries_and_clips_window() {
        const HOUR: i64 = 3_600_000;
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE usage_total (
                model_id TEXT, provider_id TEXT, started_at INTEGER, requests INTEGER,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, computed_total_tokens INTEGER,
                cache_creation_input_tokens INTEGER
            );",
        )
        .unwrap();

        let mut last = None;
        for (month, day) in [(3, 8), (11, 1)] {
            let noon = chrono::Local
                .with_ymd_and_hms(2026, month, day, 12, 0, 0)
                .single()
                .unwrap()
                .timestamp_millis();
            let d1 = db::day_bucket_start(noon).unwrap();
            let d2 = db::next_day_bucket_start(d1).unwrap();
            let d3 = db::next_day_bucket_start(d2).unwrap();
            conn.execute("DELETE FROM usage_total", []).unwrap();
            insert_row(&conn, d2 - 1, 1);
            insert_row(&conn, d2, 2);
            insert_row(&conn, d3 - 1, 4);
            insert_row(&conn, d3, 8);
            let trend = trend_at(&conn, d1, d3, "day").unwrap();
            assert_eq!(
                trend.iter().map(|b| b.total_tokens).collect::<Vec<_>>(),
                vec![1, 6]
            );
            assert_eq!(
                trend.iter().map(|b| b.label.clone()).collect::<Vec<_>>(),
                vec![db::bucket_label(d1, "day"), db::bucket_label(d2, "day")]
            );
            last = Some((d1, d2, d3));
        }

        let (_, d2, d3) = last.unwrap();
        conn.execute("DELETE FROM usage_total", []).unwrap();
        let from = d2 - HOUR;
        let to = d2 + HOUR;
        insert_row(&conn, d2 - 2 * HOUR, 100);
        insert_row(&conn, from, 10);
        insert_row(&conn, d2, 2);
        insert_row(&conn, d2 + 30 * 60_000, 20);
        insert_row(&conn, d2 + 2 * HOUR, 200);
        let clipped = trend_at(&conn, from, to, "day").unwrap();
        assert_eq!(
            clipped.iter().map(|b| b.total_tokens).collect::<Vec<_>>(),
            vec![10, 22]
        );
        assert!(trend_at(&conn, from, from, "day").unwrap().is_empty());
        assert!(trend_at(&conn, d3, from, "day").unwrap().is_empty());
        assert_eq!(
            trend_at(&conn, 0, i64::MAX, "day").unwrap().len(),
            db::MAX_DAY_BUCKETS
        );
    }
}
