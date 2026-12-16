use super::*;
use crate::sync::{RemoteUsageRecord, RemoteUsageRecords, RemoteUsageRecordsRequest};

/// 同步服务的明细分页写入临时 SQLite 库，供本机/远端复用同一套聚合 SQL。
/// 「全部」可能有很长的历史，临时库随连接释放，单次网络响应最多 5000 行。
pub(super) fn load_remote_usage(
    from_ms: i64,
    to_ms: i64,
    device: Option<&str>,
    speed_from_ms: Option<i64>,
) -> Result<Connection, String> {
    let cfg = crate::sync::load_sync_config()?;
    let request = remote_usage_request(&cfg, from_ms, to_ms, device)?;
    load_remote_usage_with(request, speed_from_ms, |req| {
        crate::sync::fetch_remote_usage_records_with_config(req, &cfg)
    })
}

fn remote_usage_request(
    cfg: &crate::sync::SyncConfig,
    from_ms: i64,
    to_ms: i64,
    device: Option<&str>,
) -> Result<RemoteUsageRecordsRequest, String> {
    remote_records_request_for_scope(
        cfg,
        &SOURCES,
        from_ms,
        to_ms,
        None,
        MAX_FETCH_ROWS,
        device,
    )
}

fn load_remote_usage_with(
    mut req: RemoteUsageRecordsRequest,
    speed_from_ms: Option<i64>,
    mut fetch: impl FnMut(RemoteUsageRecordsRequest) -> Result<RemoteUsageRecords, String>,
) -> Result<Connection, String> {
    let mut conn = Connection::open("").map_err(|e| e.to_string())?;
    conn.execute_batch(
        "CREATE TABLE remote_usage (
            device_id TEXT, source TEXT, local_rowid INTEGER, started_at INTEGER,
            model_id TEXT, provider_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
            cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
            computed_total_tokens INTEGER, duration_ms REAL, time_to_first_token_ms REAL,
            status TEXT, service_tier TEXT, session_id TEXT, usage_project TEXT, speed_row TEXT,
            PRIMARY KEY (device_id, source, local_rowid)
        );",
    )
    .map_err(|e| e.to_string())?;

    while req.from_ms < req.to_ms {
        let page = fetch(req.clone())?;
        let Some(oldest) = page.rows.last().map(|row| row.started_at) else {
            break;
        };
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        {
            let mut insert = tx
                .prepare_cached(
                    "INSERT OR REPLACE INTO remote_usage VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                    ?15, ?16, ?17, ?18
                )",
                )
                .map_err(|e| e.to_string())?;
            for row in &page.rows {
                if !is_remote_source(&row.source) {
                    continue;
                }
                let project = row
                    .project_key
                    .as_deref()
                    .filter(|key| !key.trim().is_empty())
                    .or(row.project_display.as_deref());
                let speed = speed_from_ms
                    .filter(|from| row.started_at >= *from)
                    .map(|_| serde_json::to_string(row))
                    .transpose()
                    .map_err(|e| e.to_string())?;
                insert
                    .execute(params![
                        row.device_id,
                        row.source,
                        row.local_rowid,
                        row.started_at,
                        row.model_id,
                        row.provider_id,
                        row.input_tokens,
                        row.output_tokens,
                        row.cache_read_input_tokens,
                        row.cache_creation_input_tokens,
                        row.computed_total_tokens,
                        row.duration_ms,
                        row.time_to_first_token_ms,
                        normalize_status(row.status.as_deref()),
                        row.service_tier,
                        row.session_id,
                        project,
                        speed,
                    ])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        if req.offset + page.rows.len() as i64 >= page.total {
            break;
        }
        // 只在同毫秒内使用 offset。较新的请求在翻页期间入库时不会推移整页。
        let tied = page
            .rows
            .iter()
            .rev()
            .take_while(|row| row.started_at == oldest)
            .count() as i64;
        let next_to = oldest.saturating_add(1);
        if next_to > req.to_ms {
            return Err("同步服务返回了范围外的用量明细".into());
        }
        req.offset = if next_to == req.to_ms {
            req.offset + tied
        } else {
            tied
        };
        req.to_ms = next_to;
    }
    conn.execute_batch("CREATE INDEX remote_usage_source_time ON remote_usage(source, started_at)")
        .map_err(|e| e.to_string())?;
    Ok(conn)
}

pub(super) fn select_source(
    staging: &Connection,
    source: &'static str,
    local: Option<&Connection>,
) -> rusqlite::Result<bool> {
    let has_remote = staging.query_row(
        "SELECT EXISTS(SELECT 1 FROM remote_usage WHERE source = ?1)",
        [source],
        |row| row.get::<_, bool>(0),
    )?;
    if !has_remote {
        return Ok(false);
    }
    staging.execute_batch("DROP VIEW IF EXISTS temp.model_usage")?;
    if staging.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_database_list WHERE name = 'local_usage')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        staging.execute_batch("DETACH DATABASE local_usage")?;
    }
    let local_select = if let Some(local) = local {
        let path = local
            .path()
            .ok_or(rusqlite::Error::InvalidPath(PathBuf::new()))?;
        let escaped = path
            .replace('%', "%25")
            .replace('?', "%3f")
            .replace('#', "%23");
        staging.execute(
            "ATTACH DATABASE ?1 AS local_usage",
            [format!("file:{escaped}?mode=ro")],
        )?;
        let column = |name| {
            if crate::db::has_column(local, "model_usage", name) {
                name
            } else {
                "NULL"
            }
        };
        let tokens = usage_token_sql(local, source);
        let input = &tokens.input;
        let output = &tokens.output;
        let read = &tokens.cache_read;
        let write = &tokens.cache_write;
        let total = &tokens.raw_total;
        let project = project_expr(local, source).unwrap_or_else(|| "NULL".into());
        format!(
            "SELECT started_at, model_id, {}, {input}, {output}, {read}, {write}, {total},
                    {}, {}, {}, {}, {}, {project}
             FROM local_usage.model_usage UNION ALL ",
            column("provider_id"),
            column("duration_ms"),
            column("time_to_first_token_ms"),
            column("status"),
            column("service_tier"),
            column("session_id"),
        )
    } else {
        String::new()
    };
    // source 只能来自调用方的 SOURCES 静态列表。
    staging.execute_batch(&format!(
        "CREATE TEMP VIEW model_usage (
            started_at, model_id, provider_id, input_tokens, output_tokens, cache_read_input_tokens,
            cache_creation_input_tokens, computed_total_tokens, duration_ms, time_to_first_token_ms,
            status, service_tier, session_id, usage_project
        ) AS {local_select}
        SELECT started_at, model_id, provider_id, input_tokens, output_tokens, cache_read_input_tokens,
               cache_creation_input_tokens, computed_total_tokens, duration_ms, time_to_first_token_ms,
               status, service_tier, session_id, usage_project
        FROM remote_usage WHERE source = '{source}'"
    ))?;
    Ok(true)
}

pub(super) fn speed_rows(
    staging: &Connection,
    source: &str,
) -> Result<Vec<RemoteUsageRecord>, String> {
    let mut stmt = staging
        .prepare("SELECT speed_row FROM remote_usage WHERE source = ?1 AND speed_row IS NOT NULL")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([source], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    rows.map(|row| {
        serde_json::from_str(&row.map_err(|e| e.to_string())?).map_err(|e| e.to_string())
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_all_devices_without_local_duplicates_and_filters_a_single_device() {
        let now = 1_800_000_000_000;
        let from = now - 86_400_000;
        let previous = from - 86_400_000;
        let row = |device: &str, source: &str, id: i64, at: i64, tokens: i64| {
            serde_json::from_value::<RemoteUsageRecord>(serde_json::json!({
                "device_id": device, "source": source, "local_rowid": id, "started_at": at,
                "model_id": "sample-model", "computed_total_tokens": tokens,
                "session_id": format!("session-{device}"), "project_key": "/remote/project",
                "duration_ms": 400, "service_tier": "fast"
            }))
            .unwrap()
        };
        let records = [
            row("local", "codex", 1, now - 1, 999),
            row("remote", "codex", 1, now - 1, 40),
            row("remote", "codex", 2, now - 1, 60),
            row("second", "codex", 1, now - 1, 20),
            row("second", "cursor", 1, now - 1, 777),
            row("remote", "codex", 3, from - 1, 30),
        ];
        let load = |device| {
            let mut pages = 0;
            let request = remote_records_request(&SOURCES, previous, now, None, 2, device, "local");
            let staging = load_remote_usage_with(request, Some(from), |query| {
                pages += 1;
                let matching: Vec<_> = records
                    .iter()
                    .filter(|row| {
                        row.started_at >= query.from_ms
                            && row.started_at < query.to_ms
                            && row.device_id != query.exclude_device
                            && (query.devices.is_empty() || row.device_id == query.devices)
                    })
                    .collect();
                Ok(RemoteUsageRecords {
                    total: matching.len() as i64,
                    rows: matching
                        .into_iter()
                        .skip(query.offset as usize)
                        .take(query.limit as usize)
                        .cloned()
                        .collect(),
                    ..Default::default()
                })
            })
            .unwrap();
            assert!(
                pages > 1,
                "the records sharing a millisecond must cross a page boundary"
            );
            staging
        };
        let local_path =
            std::env::temp_dir().join(format!("agenthud usage {}.sqlite", uuid::Uuid::new_v4()));
        let local = Connection::open(&local_path).unwrap();
        local.execute_batch(&format!(
            "CREATE TABLE model_usage (
                started_at INTEGER, model_id TEXT, computed_total_tokens INTEGER,
                duration_ms INTEGER, session_id TEXT, service_tier TEXT
             );
             CREATE TABLE session_meta (session_id TEXT, project_key TEXT);
             INSERT INTO session_meta VALUES ('local-session', '/local/project');
             INSERT INTO model_usage VALUES ({}, 'sample-model', 10, 100, 'local-session', 'standard');",
             now - 1,
        )).unwrap();

        let all = load(None);
        assert!(select_source(&all, "codex", Some(&local)).unwrap());
        assert!(!select_source(&all, "claude", None).unwrap());
        let pricing = BTreeMap::new();
        let (models, _, _) =
            query_source_model_usage(&all, "codex", from, now, &pricing, 1.0).unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].total_tokens, 130);
        assert_eq!(models[0].requests, 4);
        assert_eq!(models[0].avg_duration_ms, Some(325.0));
        assert_eq!(
            query_source_model_usage(&all, "codex", previous, from, &pricing, 1.0)
                .unwrap()
                .0[0]
                .total_tokens,
            30
        );
        let fast = query_codex_modes(&all, from, now).unwrap();
        assert_eq!(fast.modes["fast"].total_tokens, 120);
        assert_eq!(fast.modes["standard"].total_tokens, 10);
        assert_eq!(speed_rows(&all, "codex").unwrap().len(), 3);
        let trends = query_source_model_usage_trend(
            &all,
            "codex",
            from,
            now,
            trend_bucket_expr("hour").unwrap(),
            &pricing,
        )
        .unwrap();
        assert_eq!(
            trends.values().map(|item| item.total_tokens).sum::<i64>(),
            130
        );
        assert_eq!(
            query_source_heat(&all, "codex", from, now)
                .unwrap()
                .iter()
                .map(|item| item.2)
                .sum::<i64>(),
            130
        );
        let mut projects = BTreeMap::new();
        query_source_project_usage(&all, "codex", from, now, &pricing, 1.0, &mut projects).unwrap();
        assert_eq!(projects["/remote/project"].total_tokens, 120);
        assert_eq!(projects["/local/project"].total_tokens, 10);
        let mut sessions = BTreeMap::new();
        query_source_session_usage(&all, "codex", from, now, &pricing, 1.0, &mut sessions).unwrap();
        assert_eq!(sessions["session-remote"].total_tokens, 100);
        assert_eq!(sessions["local-session"].total_tokens, 10);

        let selected = load(Some("remote"));
        assert!(select_source(&selected, "codex", None).unwrap());
        assert_eq!(
            query_source_model_usage(&selected, "codex", from, now, &pricing, 1.0)
                .unwrap()
                .0[0]
                .total_tokens,
            100
        );
        assert_eq!(
            query_source_model_usage(&local, "codex", from, now, &pricing, 1.0)
                .unwrap()
                .0[0]
                .total_tokens,
            10
        );
        drop(all);
        drop(local);
        std::fs::remove_file(local_path).unwrap();
    }

    #[test]
    fn island_remote_request_gates_all_devices_and_allows_selected_without_local_id() {
        let cfg = |enabled: bool, token: &str, device_id: &str| {
            crate::sync::SyncConfig {
                enabled,
                device_token: token.to_string(),
                device_id: device_id.to_string(),
                server_url: "https://sync.invalid".into(),
                ..Default::default()
            }
        };
        for (label, config) in [
            ("disabled", cfg(false, "token", "dev-1")),
            ("no token", cfg(true, "", "dev-1")),
            ("missing id", cfg(true, "token", "")),
            ("blank id", cfg(true, "token", " \t\n ")),
        ] {
            assert!(
                remote_usage_request(&config, 0, 1000, None).is_err(),
                "{label}: all-device island query must require local exclusion"
            );
        }
        for (label, config) in [
            ("disabled", cfg(false, "token", "dev-1")),
            ("no token", cfg(true, "", "dev-1")),
        ] {
            assert!(
                remote_usage_request(&config, 0, 1000, Some("dev-2")).is_err(),
                "{label}: selected-device island query requires usable sync"
            );
        }

        let valid = cfg(true, "token", "dev-1");
        let all = remote_usage_request(&valid, 0, 1000, None).unwrap();
        assert_eq!(all.devices, "");
        assert_eq!(all.exclude_device, "dev-1");
        assert_eq!(all.limit, MAX_FETCH_ROWS);

        let missing_id = cfg(true, "token", " \t ");
        let selected = remote_usage_request(&missing_id, 0, 1000, Some(" dev-2 "))
            .expect("selected remote device must not depend on local id");
        assert_eq!(selected.devices, "dev-2");
        assert_eq!(selected.exclude_device, "");
        assert_eq!(selected.limit, MAX_FETCH_ROWS);

        assert!(remote_usage_request(&missing_id, 0, 1000, Some(" \t ")).is_err());
    }
}
