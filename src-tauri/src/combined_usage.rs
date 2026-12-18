use std::collections::{BTreeMap, HashSet};

use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;

use crate::sync::{
    self, RemoteModelStat, RemoteOverall, RemoteTrendBucket, RemoteTrendBucketModel, RemoteUsage,
    RemoteUsageRecordsRequest, RemoteUsageRequest, SyncConfig,
};

impl crate::Billable for RemoteModelStat {
    fn model_id(&self) -> &str {
        &self.model_id
    }
    fn input_tokens(&self) -> i64 {
        self.input_tokens
    }
    fn output_tokens(&self) -> i64 {
        self.output_tokens
    }
    fn cache_read_tokens(&self) -> i64 {
        self.cache_read_tokens
    }
    fn cache_write_tokens(&self) -> i64 {
        self.cache_write_tokens
    }
    fn total_tokens(&self) -> i64 {
        self.total_tokens
    }
}

const HOUR_MS: i64 = 3_600_000;
const PAGE_SIZE: usize = 5_000;

struct PendingRow {
    local_rowid: i64,
    started_at: i64,
    model_id: String,
    provider_id: String,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    reasoning_tokens: i64,
    total_tokens: i64,
    service_tier: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct CombinedUsage {
    pub(crate) chunks: Vec<RemoteUsage>,
    pub(crate) pending_incomplete: bool,
    // The first N chunks are confirmed cloud history. Remaining chunks are
    // local rows left after the upload-identity check, even in overlapping hours.
    pub(crate) cloud_chunk_count: usize,
    pub(crate) last_sync_at: i64,
    pub(crate) cloud_from_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct UsageEvidence {
    cloud_tokens: i64,
    cloud_requests: i64,
    pending_tokens: i64,
    pending_requests: i64,
    pending_incomplete: bool,
    last_sync_at: i64,
    cloud_from_ms: i64,
}

impl CombinedUsage {
    pub(crate) fn evidence(&self) -> UsageEvidence {
        let (cloud, pending) = self.chunks.split_at(self.cloud_chunk_count);
        let sum = |rows: &[RemoteUsage]| {
            rows.iter().fold((0, 0), |(tokens, requests), row| {
                (
                    tokens + row.overall.total_tokens,
                    requests + row.overall.requests,
                )
            })
        };
        let (cloud_tokens, cloud_requests) = sum(cloud);
        let (pending_tokens, pending_requests) = sum(pending);
        UsageEvidence {
            cloud_tokens,
            cloud_requests,
            pending_tokens,
            pending_requests,
            pending_incomplete: self.pending_incomplete,
            last_sync_at: self.last_sync_at,
            cloud_from_ms: self.cloud_from_ms,
        }
    }
}

pub(crate) fn query(
    source: &str,
    device_id: &str,
    windows: &[(i64, i64)],
) -> Result<CombinedUsage, String> {
    let (first, last) = windows
        .first()
        .zip(windows.last())
        .ok_or("用量查询缺少时间范围")?;
    let (from, to) = (first.0, last.1);
    if from < 0
        || to.saturating_sub(from) > 366 * 24 * HOUR_MS
        || windows.len() > 5
        || windows
            .iter()
            .any(|&(a, b)| b <= a || b.saturating_sub(a) > 91 * 24 * HOUR_MS)
        || windows.windows(2).any(|w| w[0].1 != w[1].0)
    {
        return Err("用量查询时间范围无效".into());
    }

    let _guard = sync::USAGE_SYNC_LOCK.read().map_err(|e| e.to_string())?;
    let cfg = sync::load_sync_config()?;
    if cfg.device_id.trim().is_empty() || cfg.device_id != device_id {
        return Err("同步设备身份已变更".into());
    }
    let since = upload_cursor(source, &cfg).ok_or("此用量来源不支持同步")?;
    let mut chunks = Vec::with_capacity(windows.len());
    for &(start, end) in windows {
        chunks.extend(cloud_chunks(&cfg, source, start, end, "")?);
    }

    let cloud_chunk_count = chunks.len();
    let pending = pending_chunks(&cfg, source, since, from, to, windows);
    let pending_incomplete = pending.is_err();
    // A failed local reconciliation must not discard confirmed cloud history.
    chunks.extend(pending.unwrap_or_default());
    Ok(CombinedUsage {
        chunks,
        pending_incomplete,
        cloud_chunk_count,
        last_sync_at: cfg.last_sync_at,
        cloud_from_ms: from,
    })
}

/// The tray can request all synced sources in one HTTP call per window.
/// Keep the cursor snapshot stable until all pending identities are checked.
pub(crate) fn tray_usage(
    windows: &[(i64, i64)],
    device: Option<&str>,
) -> Result<Option<CombinedUsage>, String> {
    let _guard = sync::USAGE_SYNC_LOCK.read().map_err(|e| e.to_string())?;
    let cfg = sync::load_sync_config()?;
    tray_usage_with(&cfg, windows, device, cloud_chunks, pending_chunks)
}

fn tray_usage_with(
    cfg: &SyncConfig,
    windows: &[(i64, i64)],
    device: Option<&str>,
    mut cloud: impl FnMut(&SyncConfig, &str, i64, i64, &str) -> Result<Vec<RemoteUsage>, String>,
    mut pending: impl FnMut(
        &SyncConfig,
        &str,
        i64,
        i64,
        i64,
        &[(i64, i64)],
    ) -> Result<Vec<RemoteUsage>, String>,
) -> Result<Option<CombinedUsage>, String> {
    if !cfg.enabled || cfg.device_token.is_empty() {
        return if device.is_none() {
            Ok(None)
        } else {
            Err("设备同步不可用".into())
        };
    }
    if device.is_none() && cfg.device_id.trim().is_empty() {
        return Err("同步设备身份缺失".into());
    }
    let mut chunks = Vec::new();
    let mut empty = 0;
    let mut cloud_from_ms = windows.first().map_or(0, |w| w.0);
    for &(start, end) in windows {
        cloud_from_ms = cloud_from_ms.min(start);
        let part = cloud(cfg, "", start, end, device.unwrap_or_default())?;
        if part
            .iter()
            .all(|c| c.overall.requests == 0 && c.overall.total_tokens == 0)
        {
            empty += 1;
            if empty >= 4 {
                break;
            }
        } else {
            empty = 0;
            chunks.extend(part);
        }
    }
    let cloud_chunk_count = chunks.len();
    let mut pending_incomplete = false;
    if device.is_none() && !windows.is_empty() {
        let from = windows.iter().map(|w| w.0).min().unwrap();
        let to = windows.iter().map(|w| w.1).max().unwrap();
        for source in crate::request_logs::SOURCES {
            let Some(since) = upload_cursor(source, cfg) else {
                continue;
            };
            match pending(cfg, source, since, from, to, windows) {
                Ok(rows) => chunks.extend(rows),
                Err(_) => pending_incomplete = true,
            }
        }
    }
    Ok(Some(CombinedUsage {
        chunks,
        pending_incomplete,
        cloud_chunk_count,
        last_sync_at: cfg.last_sync_at,
        cloud_from_ms,
    }))
}

fn upload_cursor(source: &str, cfg: &SyncConfig) -> Option<i64> {
    match source {
        "zcode" => Some(cfg.last_uploaded_rowid),
        "codex" => Some(cfg.last_uploaded_codex_rowid),
        "claude" => Some(cfg.last_uploaded_claude_rowid),
        _ => crate::local_agents::find(source)?.sync_cursor(cfg),
    }
}

fn cloud_usage(
    cfg: &SyncConfig,
    source: &str,
    from: i64,
    to: i64,
    device: &str,
) -> Result<RemoteUsage, String> {
    sync::fetch_hud_remote_usage_with_config(
        RemoteUsageRequest {
            from_ms: from,
            to_ms: to,
            bucket: "hour".into(),
            source: source.into(),
            exclude_device: String::new(),
            devices: device.into(),
        },
        cfg,
    )
}

fn trend_matches_totals(usage: &RemoteUsage) -> bool {
    !usage.overall.incomplete
        && usage.trend.iter().map(|b| b.requests).sum::<i64>() == usage.overall.requests
        && usage.trend.iter().map(|b| b.total_tokens).sum::<i64>() == usage.overall.total_tokens
}

fn cloud_chunks(
    cfg: &SyncConfig,
    source: &str,
    from: i64,
    to: i64,
    device: &str,
) -> Result<Vec<RemoteUsage>, String> {
    let usage = cloud_usage(cfg, source, from, to, device)?;
    if trend_matches_totals(&usage) {
        return Ok(vec![usage]);
    }

    // Older servers honor the interval in overall/by_model but return whole
    // hours in trend. Recover a partial edge from its exact aggregate.
    let first_hour_end = from.saturating_add((HOUR_MS - from % HOUR_MS) % HOUR_MS);
    let last_hour_start = to - to % HOUR_MS;
    let interior_from = first_hour_end.min(to);
    let interior_to = last_hour_start.max(interior_from);
    let mut chunks = Vec::with_capacity(3);
    for (start, end, is_edge) in [
        (from, interior_from, true),
        (interior_from, interior_to, false),
        (interior_to, to, true),
    ] {
        if start >= end {
            continue;
        }
        let chunk = if start == from && end == to {
            usage.clone()
        } else {
            cloud_usage(cfg, source, start, end, device)?
        };
        chunks.push(if is_edge && !chunk.overall.incomplete {
            exact_edge(chunk)
        } else if trend_matches_totals(&chunk) {
            chunk
        } else {
            return Err("同步趋势与用量汇总不一致".into());
        });
    }
    Ok(chunks)
}

fn exact_edge(mut usage: RemoteUsage) -> RemoteUsage {
    usage.trend = vec![RemoteTrendBucket {
        label: (usage.from_ms / HOUR_MS * HOUR_MS).to_string(),
        by_model: usage.by_model.iter().map(trend_model).collect(),
        requests: usage.overall.requests,
        total_tokens: usage.overall.total_tokens,
        codex_modes: usage.codex_modes.clone().unwrap_or_default(),
    }];
    usage
}

fn pending_chunks(
    cfg: &SyncConfig,
    source: &str,
    since: i64,
    from: i64,
    to: i64,
    windows: &[(i64, i64)],
) -> Result<Vec<RemoteUsage>, String> {
    let pending = local_pending_rows(source, since, from, to)?;
    let mut chunks = Vec::new();
    for &(start, end) in windows {
        let candidates: Vec<_> = pending
            .iter()
            .filter(|row| (start..end).contains(&row.started_at))
            .collect();
        let Some(first) = candidates.iter().map(|row| row.started_at).min() else {
            continue;
        };
        let last = candidates
            .iter()
            .map(|row| row.started_at)
            .max()
            .unwrap_or(first);
        // A previous upload can have committed on the server before its local
        // cursor was saved. Check actual row identities in the candidate range.
        let uploaded = uploaded_rows(cfg, source, first, last + 1)?;
        let chunk = aggregate_pending(source, start, end, candidates, &uploaded);
        if chunk.overall.requests != 0 {
            chunks.push(chunk);
        }
    }
    Ok(chunks)
}

fn local_pending_rows(
    source: &str,
    since: i64,
    from: i64,
    to: i64,
) -> Result<Vec<PendingRow>, String> {
    let path = if source == "zcode" {
        let Ok(path) = crate::db::db_path() else {
            return Ok(Vec::new());
        };
        path
    } else {
        crate::pricing::config_dir()?.join(format!("{source}.sqlite"))
    };
    if !path.is_file() {
        return Ok(Vec::new());
    }
    // The usage loaders have already imported available sessions. Read the ledger
    // directly so a removed session directory cannot prevent reading its history.
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let tier = if source == "codex" && crate::db::has_column(&db, "model_usage", "service_tier") {
        "service_tier"
    } else {
        "NULL"
    };
    // The derived tables use INTEGER PRIMARY KEY `id`, an alias of SQLite rowid.
    let mut stmt = db
        .prepare(&format!(
            "SELECT rowid, started_at, COALESCE(model_id, ''), COALESCE(provider_id, ''),
                COALESCE(input_tokens, 0), COALESCE(output_tokens, 0),
                COALESCE(cache_read_input_tokens, 0), COALESCE(cache_creation_input_tokens, 0),
                COALESCE(reasoning_tokens, 0), COALESCE(computed_total_tokens, 0), {tier}
         FROM model_usage WHERE rowid > ?1 AND started_at >= ?2 AND started_at < ?3"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![since, from, to], |row| {
            Ok(PendingRow {
                local_rowid: row.get(0)?,
                started_at: row.get(1)?,
                model_id: row.get(2)?,
                provider_id: row.get(3)?,
                input_tokens: row.get(4)?,
                output_tokens: row.get(5)?,
                cache_read_tokens: row.get(6)?,
                cache_write_tokens: row.get(7)?,
                reasoning_tokens: row.get(8)?,
                total_tokens: row.get(9)?,
                service_tier: row.get(10)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

fn uploaded_rows(
    cfg: &SyncConfig,
    source: &str,
    from: i64,
    to: i64,
) -> Result<HashSet<(i64, i64)>, String> {
    let mut ids = HashSet::new();
    let mut offset = 0;
    loop {
        let page = sync::fetch_remote_usage_records_with_config(
            RemoteUsageRecordsRequest {
                from_ms: from,
                to_ms: to,
                source: source.into(),
                model_id: String::new(),
                exclude_device: String::new(),
                devices: cfg.device_id.clone(),
                limit: PAGE_SIZE as i64,
                offset,
            },
            cfg,
        )?;
        if page.rows.is_empty() && offset < page.total {
            return Err("同步明细分页不完整".into());
        }
        if page.total == 0 {
            // Older services can return empty details despite having aggregate
            // history. Only treat an empty response as absence if both agree.
            let own = cloud_usage(cfg, source, from, to, &cfg.device_id)?;
            if own.overall.incomplete || own.overall.requests != 0 {
                return Err("同步服务无法确认已上传的本机明细".into());
            }
        }
        offset += page.rows.len() as i64;
        for row in page.rows {
            if row.device_id != cfg.device_id || row.source != source {
                return Err("同步明细来源或设备不匹配".into());
            }
            ids.insert((row.local_rowid, row.started_at));
        }
        if offset >= page.total {
            if ids.len() as i64 != page.total {
                return Err("同步明细数量不一致".into());
            }
            return Ok(ids);
        }
    }
}

fn aggregate_pending(
    source: &str,
    from: i64,
    to: i64,
    candidates: Vec<&PendingRow>,
    uploaded: &HashSet<(i64, i64)>,
) -> RemoteUsage {
    let mut overall = RemoteOverall::default();
    let mut models = BTreeMap::new();
    let mut hours: BTreeMap<i64, (BTreeMap<_, RemoteModelStat>, RemoteTrendBucket)> =
        BTreeMap::new();
    let mut codex_modes =
        (source == "codex").then(BTreeMap::<String, crate::codex::ModeUsage>::new);
    for row in candidates {
        if uploaded.contains(&(row.local_rowid, row.started_at)) {
            continue;
        }
        overall.requests += 1;
        overall.input_tokens += row.input_tokens;
        overall.output_tokens += row.output_tokens;
        overall.cache_read_tokens += row.cache_read_tokens;
        overall.cache_write_tokens += row.cache_write_tokens;
        overall.reasoning_tokens += row.reasoning_tokens;
        overall.total_tokens += row.total_tokens;
        let start = row.started_at.div_euclid(HOUR_MS) * HOUR_MS;
        let (by_model, hour) = hours.entry(start).or_insert_with(|| {
            (
                BTreeMap::new(),
                RemoteTrendBucket {
                    label: start.to_string(),
                    by_model: Vec::new(),
                    requests: 0,
                    total_tokens: 0,
                    codex_modes: BTreeMap::new(),
                },
            )
        });
        hour.requests += 1;
        hour.total_tokens += row.total_tokens;
        if let Some(tier) = row
            .service_tier
            .as_deref()
            .and_then(crate::codex_quota_analysis::normalized_tier)
        {
            let mode = hour.codex_modes.entry(tier.to_string()).or_default();
            mode.requests += 1;
            mode.total_tokens += row.total_tokens;
            if let Some(modes) = &mut codex_modes {
                let total = modes.entry(tier.to_string()).or_default();
                total.requests += 1;
                total.total_tokens += row.total_tokens;
            }
        }
        let key = (row.provider_id.clone(), row.model_id.clone());
        add_model(models.entry(key.clone()).or_default(), source, row);
        add_model(by_model.entry(key).or_default(), source, row);
    }
    let trend = hours
        .into_values()
        .map(|(by_model, mut hour)| {
            hour.by_model = by_model.values().map(trend_model).collect();
            hour
        })
        .collect();
    RemoteUsage {
        from_ms: from,
        to_ms: to,
        overall,
        by_model: models.into_values().collect(),
        trend,
        codex_modes,
    }
}

fn trend_model(model: &RemoteModelStat) -> RemoteTrendBucketModel {
    RemoteTrendBucketModel {
        source: model.source.clone(),
        model_id: model.model_id.clone(),
        provider_id: model.provider_id.clone(),
        requests: model.requests,
        input_tokens: model.input_tokens,
        output_tokens: model.output_tokens,
        cache_read_tokens: model.cache_read_tokens,
        cache_write_tokens: Some(model.cache_write_tokens),
        total_tokens: model.total_tokens,
    }
}

fn add_model(model: &mut RemoteModelStat, source: &str, row: &PendingRow) {
    if model.requests == 0 {
        model.source = source.into();
        model.provider_id = row.provider_id.clone();
        model.model_id = row.model_id.clone();
    }
    model.requests += 1;
    model.input_tokens += row.input_tokens;
    model.output_tokens += row.output_tokens;
    model.cache_read_tokens += row.cache_read_tokens;
    model.cache_write_tokens += row.cache_write_tokens;
    model.reasoning_tokens += row.reasoning_tokens;
    model.total_tokens += row.total_tokens;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_separates_confirmed_pending_and_unverified_sources() {
        let cfg = SyncConfig {
            enabled: true,
            device_id: "here".into(),
            device_token: "test".into(),
            last_sync_at: 123,
            ..Default::default()
        };
        let chunk = |tokens| RemoteUsage {
            from_ms: 1,
            to_ms: 10,
            overall: RemoteOverall {
                requests: 1,
                total_tokens: tokens,
                ..Default::default()
            },
            by_model: vec![],
            trend: vec![],
            codex_modes: None,
        };
        let result = tray_usage_with(
            &cfg,
            &[(1, 10)],
            None,
            |_, _, _, _, _| Ok(vec![chunk(10), chunk(20)]),
            |_, source, _, _, _, _| match source {
                "codex" => Ok(vec![chunk(7)]),
                "claude" => Err("missing".into()),
                _ => Ok(vec![]),
            },
        )
        .unwrap()
        .unwrap();
        let proof = result.evidence();
        assert_eq!((proof.cloud_tokens, proof.cloud_requests), (30, 2));
        assert_eq!((proof.pending_tokens, proof.pending_requests), (7, 1));
        assert!(proof.pending_incomplete);
        assert_eq!(proof.last_sync_at, 123);
    }

    #[test]
    fn tray_exposes_actual_history_boundary_after_empty_windows() {
        let cfg = SyncConfig {
            enabled: true,
            device_token: "test".into(),
            ..Default::default()
        };
        let usage = tray_usage_with(
            &cfg,
            &[(50, 60), (40, 50), (30, 40), (20, 30), (10, 20)],
            Some("other"),
            |_, _, _, _, _| Ok(vec![]),
            |_, _, _, _, _, _| unreachable!(),
        )
        .unwrap()
        .unwrap();
        assert_eq!(usage.evidence().cloud_from_ms, 20);
    }

    #[test]
    fn tray_scopes_keep_cloud_and_pending_records_separate() {
        let mut cfg = SyncConfig::default();
        let windows = [(20, 30), (10, 20)];
        let run = |cfg: &SyncConfig, device: Option<&str>| {
            let mut calls = Vec::new();
            let mut sources = Vec::new();
            let result = tray_usage_with(
                cfg,
                &windows,
                device,
                |_, source, a, b, target| {
                    assert_eq!(source, "");
                    calls.push((a, b, target.to_string()));
                    Ok(vec![])
                },
                |_, source, _, a, b, w| {
                    assert_eq!((a, b), (10, 30));
                    assert_eq!(w, windows);
                    sources.push(source.to_string());
                    if source == "codex" {
                        Err("unavailable".into())
                    } else {
                        Ok(vec![])
                    }
                },
            );
            (result, calls, sources)
        };
        assert!(run(&cfg, None).0.unwrap().is_none());
        assert!(run(&cfg, Some("mac")).0.is_err());
        cfg.enabled = true;
        cfg.device_token = "token".into();
        cfg.device_id.clear();
        let (result, calls, sources) = run(&cfg, None);
        assert!(result.is_err() && calls.is_empty() && sources.is_empty());
        let (result, calls, sources) = run(&cfg, Some("mac"));
        assert!(!result.unwrap().unwrap().pending_incomplete);
        assert_eq!(calls, [(20, 30, "mac".into()), (10, 20, "mac".into())]);
        assert!(sources.is_empty());
        cfg.device_id = "windows".into();
        let (result, calls, sources) = run(&cfg, None);
        assert!(result.unwrap().unwrap().pending_incomplete);
        assert_eq!(calls, [(20, 30, "".into()), (10, 20, "".into())]);
        assert_eq!(
            sources,
            [
                "zcode",
                "codex",
                "claude",
                "kimi",
                "dsh",
                "opencode",
                "minimaxcode"
            ]
        );
    }

    #[test]
    fn only_unacknowledged_records_contribute_to_pending_usage() {
        let row = |local_rowid, started_at, tokens| PendingRow {
            local_rowid,
            started_at,
            model_id: "example".into(),
            provider_id: "example".into(),
            input_tokens: tokens,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            total_tokens: tokens,
            service_tier: Some("fast".into()),
        };
        let accepted = row(7, HOUR_MS + 1, 40);
        let pending = row(8, HOUR_MS + 2, 10);
        let reused_id = row(9, HOUR_MS + 3, 20);
        let uploaded = HashSet::from([(7, accepted.started_at), (9, 1)]);
        let usage = aggregate_pending(
            "codex",
            HOUR_MS,
            2 * HOUR_MS,
            vec![&accepted, &pending, &reused_id],
            &uploaded,
        );
        assert_eq!(
            (usage.overall.requests, usage.overall.total_tokens),
            (2, 30)
        );
        assert_eq!(usage.trend[0].total_tokens, 30);
        assert_eq!(usage.trend[0].codex_modes["fast"].total_tokens, 30);
        assert_eq!(usage.by_model[0].requests, 2);
        assert_eq!(usage.codex_modes.unwrap()["fast"].total_tokens, 30);
    }

    #[test]
    fn partial_hour_uses_exact_aggregate_when_trend_returns_the_whole_hour() {
        let mut usage = RemoteUsage {
            from_ms: HOUR_MS + 30,
            to_ms: 2 * HOUR_MS,
            overall: RemoteOverall {
                requests: 1,
                total_tokens: 30,
                ..Default::default()
            },
            by_model: vec![RemoteModelStat {
                requests: 1,
                total_tokens: 30,
                ..Default::default()
            }],
            trend: vec![RemoteTrendBucket {
                label: HOUR_MS.to_string(),
                requests: 4,
                total_tokens: 90,
                by_model: Vec::new(),
                codex_modes: BTreeMap::new(),
            }],
            codex_modes: None,
        };
        assert!(!trend_matches_totals(&usage));
        usage = exact_edge(usage);
        assert!(trend_matches_totals(&usage));
        assert_eq!(usage.trend[0].label, HOUR_MS.to_string());
        assert_eq!(usage.trend[0].by_model[0].total_tokens, 30);
    }
}
