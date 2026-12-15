//! 全量 provider 额度快照历史（方案 B：手机端零配置看全部 agent 额度）。
//!
//! 与 agent_quota_history（CLI 登录态通道：codex / claude / cursor / kimi / gemini）
//! 分开存储：本文件覆盖原有 11 个凭证型 provider（deepseek / moonshot /
//! minimax / opencodego / alibaba / qoder / longcat / mimo / stepfun / grok /
//! alibabatoken）和仅限本机的 Kilo / Synthetic，把 provider_quota.rs 每轮查询的归一结果
//! （ProviderQuotaEntry）采样为快照追加到 ~/.agenthud/provider_quota_history.jsonl，
//! 供 sync.rs 按服务端支持的窗口分组增量上传到
//! agent_quota_snapshots 通道（与 CLI 快照混在同一请求字段里，由 source 区分）。
//!
//! 工程纪律（沿用 agent_quota_history.rs 的全部惯例）：
//! - jsonl 追加 + append 锁 + 尾部换行修复 + 90 天滚动清理 + 24h 清理节流；
//! - 按服务与本机凭证周期去重，保留同秒内的状态变化；
//! - secret 永不落快照：label 是凭证备注名、message 是不含 secret 片段的
//!   中文错误文案，与 ProviderQuotaEntry 的既有契约一致。
//!
//! 刻意排除的来源（保持既有通道边界，避免数据混淆）：
//! - gemini：纯本地 CLI 型，仅由 agent_quota_history 在本机记录；
//! - codex / claude / cursor / kimi：额度已有 agent_quota_history 通道，
//!   claude / cursor / kimi 在 provider_quota 分发里的手动凭证形态不重复采集，
//!   否则同一 source 两路快照在服务端 / 手机端会互相覆盖展示。

use chrono::Local;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use crate::agent_quota_history::{AgentQuotaSnapshot, GrokMonthlyUsage};
use crate::pricing::config_dir;
use crate::provider_quota::{ProviderQuotaBalance, ProviderQuotaEntry, ProviderQuotaWindow};

const RETENTION_MS: i64 = 90 * 86_400_000;
const CLEANUP_INTERVAL: Duration = Duration::from_secs(24 * 3600);
/// label / plan_name 截断上限（与服务端列口径一致）。
const NAME_LIMIT: usize = 64;
/// 错误原因截断上限（与服务端列口径一致）。
const MESSAGE_LIMIT: usize = 128;

/// 额度驾驶舱 IPC 专用行：只在响应中附带 OpenCode Go 的可信来源。
/// 磁盘与同步仍使用 AgentQuotaSnapshot，不新增任何持久化字段。
#[derive(Debug, Clone, Serialize)]
pub struct ProviderQuotaHistorySnapshot {
    #[serde(flatten)]
    pub snapshot: AgentQuotaSnapshot,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opencode_origin: Option<&'static str>,
}

static LAST_CLEANUP: OnceLock<Mutex<Option<SystemTime>>> = OnceLock::new();
static APPEND_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
type Readings = HashMap<(String, String), AgentQuotaSnapshot>;
static LAST_BY_PERIOD: OnceLock<Mutex<Readings>> = OnceLock::new();
/// 允许同步的 provider 来源（与 server/db.py 的 AGENT_QUOTA_WINDOWS
/// proto 7 扩展清单保持一致；kimi 走 CLI 通道不在此列）。
const SYNC_SOURCES: [&str; 11] = [
    "deepseek",
    "moonshot",
    "minimax",
    "opencodego",
    "alibaba",
    "qoder",
    "longcat",
    "mimo",
    "stepfun",
    "grok",
    "alibabatoken",
];

pub(crate) fn is_sync_source(provider: &str) -> bool {
    SYNC_SOURCES.contains(&provider)
}

/// provider 是否纳入快照采集。
pub fn is_provider_snapshot_source(provider: &str) -> bool {
    is_sync_source(provider) || matches!(provider, "kilo" | "synthetic")
}

pub fn history_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("provider_quota_history.jsonl"))
}

/// 把一轮查询的归一 entry 采样为快照并追加（每条凭证一条快照）。
///
/// - 全部状态都记录：ok / expired / error / pending（错误态带 message，
///   手机端可显示查询失败原因）；
/// - 窗口映射：ProviderQuotaWindow 的 key 已是各模块归一后的稳定键
///   （alibaba/opencodego 的 per5Hour→hour5、perWeek→weekly、
///   perBillMonth→monthly 等映射在各 provider 模块内完成），此处直接沿用；
///   无有效百分比的窗口（协议形状只有 key/used_pct/reset_at 三字段）
///   不计入；
/// - 余额型（windows 为空但有 balance / plan_name）与错误态（只有 message）
///   快照照常落盘，由服务端哨兵行承载。
pub(crate) fn record_entries(
    provider: &str,
    entries: &[ProviderQuotaEntry],
    periods: &crate::provider_credentials::QueryPeriods,
    labels: &HashMap<String, String>,
    local_period: Option<&String>,
) {
    if !is_provider_snapshot_source(provider) {
        return;
    }
    for entry in entries {
        if let Some(snapshot) = scoped_snapshot(provider, entry, periods, labels, local_period) {
            append_snapshot(&snapshot);
        }
    }
}

fn scoped_snapshot(
    provider: &str,
    entry: &ProviderQuotaEntry,
    periods: &crate::provider_credentials::QueryPeriods,
    labels: &HashMap<String, String>,
    local_period: Option<&String>,
) -> Option<AgentQuotaSnapshot> {
    let mut snapshot = entry_to_snapshot(provider, entry);
    let (period, label) = if entry.credential_id == "local" {
        let name = if provider == "grok" { "Grok CLI 账号" } else { &entry.label };
        (local_period?, local_sync_label(name, labels))
    } else {
        let id = &entry.credential_id;
        (periods.get(id)?, labels.get(id)?.clone())
    };
    snapshot.label = Some(truncate_non_empty(&label, NAME_LIMIT)?);
    snapshot.login_period = Some(period.clone());
    Some(snapshot)
}

// A manual label may be identical to an automatically generated local one.
fn local_sync_label(label: &str, saved: &HashMap<String, String>) -> String {
    let base = truncate_non_empty(label, NAME_LIMIT).unwrap_or_else(|| "本机".into());
    let mut candidate = base.clone();
    let mut number = 2;
    while saved.values().any(|name| *name == candidate) {
        let suffix = format!(" ({number})");
        let prefix: String = base.chars().take(NAME_LIMIT - suffix.len()).collect();
        candidate = prefix + &suffix;
        number += 1;
    }
    candidate
}

/// 单条 entry → 快照（纯函数，供单测覆盖映射规则）。
fn entry_to_snapshot(provider: &str, entry: &ProviderQuotaEntry) -> AgentQuotaSnapshot {
    let windows = entry
        .windows
        .iter()
        .filter_map(|window| window_to_agent_window(window))
        .collect::<Vec<_>>();
    let label = truncate_non_empty(&entry.label, NAME_LIMIT);
    let plan_name = entry
        .plan_name
        .as_deref()
        .and_then(|name| truncate_non_empty(name, NAME_LIMIT));
    let grok_monthly = grok_monthly_usage(provider, entry);
    // 非成功状态也要有记录，避免上次的有效读数被误当成最新值。
    let message = if entry.status != "ok" {
        entry
            .message
            .as_deref()
            .and_then(|message| truncate_non_empty(message, MESSAGE_LIMIT))
            .or_else(|| Some("暂无有效额度读数".into()))
    } else if windows.is_empty() && entry.balance.is_none() && plan_name.is_none() {
        // Counts without a denominator still belong on the live card. Store a
        // marker so a previous percentage cannot become the current reading.
        Some("本次未取得额度百分比".into())
    } else {
        None
    };
    AgentQuotaSnapshot {
        login_period: None,
        source: provider.to_string(),
        ts: entry.updated_at,
        plan_type: None,
        windows,
        label,
        plan_name,
        balance: sanitize_balance(entry.balance.as_ref()),
        message,
        grok_monthly,
    }
}

/// 只接受 Grok 旧月账单的「已用美元金额」形态：无总量、无百分比、无重置
/// 时间也允许。百分比或总量存在时必须继续走窗口路径，绝不虚构分母。
fn grok_monthly_usage(
    provider: &str,
    entry: &ProviderQuotaEntry,
) -> Option<GrokMonthlyUsage> {
    if provider != "grok" || entry.status != "ok" {
        return None;
    }
    let window = entry.windows.iter().find(|window| window.key == "monthly")?;
    if window.unit.as_deref() != Some("$")
        || window.used_percent.is_some()
        || window.total.is_some()
    {
        return None;
    }
    let used = window.used?;
    if !used.is_finite() || used < 0.0 {
        return None;
    }
    Some(GrokMonthlyUsage {
        used_usd: used,
        reset_at: window.resets_at,
    })
}

/// ProviderQuotaWindow → AgentQuotaWindow：协议形状只有 key / used_pct /
/// reset_at 三字段，无有效百分比的窗口（如只有 used/total 的加油包剩余量）
/// 无法承载，直接丢弃。
fn window_to_agent_window(window: &ProviderQuotaWindow) -> Option<crate::agent_quota_history::AgentQuotaWindow> {
    let used_pct = window.used_percent?;
    if !used_pct.is_finite() || !(0.0..=100.0).contains(&used_pct) {
        return None;
    }
    Some(crate::agent_quota_history::AgentQuotaWindow {
        key: window.key.clone(),
        used_pct,
        // LongCat reports the nearest package expiry, not a replenishment.
        reset_at: if window.key == "fuel" { None } else { window.resets_at },
    })
}

/// 余额字段的有限性清洗（NaN / 无穷不落盘；amount 无效则整体丢弃）。
fn sanitize_balance(balance: Option<&ProviderQuotaBalance>) -> Option<ProviderQuotaBalance> {
    let balance = balance?;
    if !balance.amount.is_finite() {
        return None;
    }
    Some(ProviderQuotaBalance {
        amount: balance.amount,
        currency: balance.currency.chars().take(16).collect(),
        granted: balance.granted.filter(|value| value.is_finite()),
        topped_up: balance.topped_up.filter(|value| value.is_finite()),
        total_cost: None,
        api_unavailable: balance.api_unavailable.filter(|value| *value),
    })
}

/// 截断到上限；空白串归一为 None。
fn truncate_non_empty(value: &str, limit: usize) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(limit).collect())
}

/// Same-second retries may change status or return a different set of windows.
pub fn append_snapshot(snapshot: &AgentQuotaSnapshot) {
    if snapshot.source.trim().is_empty() {
        return;
    }
    // 与 CLI 通道共用同一份「无窗口快照必须有扩展载荷」的语义；本通道的
    // 调用方（entry_to_snapshot）保证了这一点，这里再防御一次。
    if snapshot.windows.is_empty()
        && snapshot.balance.is_none()
        && snapshot.plan_name.is_none()
        && snapshot.message.is_none()
        && snapshot.grok_monthly.is_none()
    {
        return;
    }
    if let Err(e) = try_append(snapshot) {
        eprintln!("[agenthud-provider-history] 写 provider 额度快照失败: {e}");
    }
}

fn try_append(snapshot: &AgentQuotaSnapshot) -> Result<(), String> {
    let append_lock = APPEND_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = append_lock
        .lock()
        .map_err(|_| "provider 额度快照写入锁已中毒".to_string())?;
    let dir = config_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    let path = history_path()?;

    maybe_cleanup(&path);
    if path.exists() {
        ensure_trailing_newline(&path)?;
    }

    let Some(key) = reading_key(snapshot) else { return Ok(()) };
    let seen = LAST_BY_PERIOD.get_or_init(|| {
        let mut values = Readings::new();
        let _ = crate::agent_quota_history::visit_history(&path, |old| {
            if let Some(key) = reading_key(&old) {
                if values.get(&key).is_none_or(|last| last.ts <= old.ts) {
                    values.insert(key, old);
                }
            }
        });
        Mutex::new(values)
    });
    let mut seen = seen.lock().map_err(|_| "provider 额度快照去重锁已中毒".to_string())?;
    if seen.get(&key).is_some_and(|last| duplicate(last, snapshot)) {
        return Ok(());
    }

    let line = serde_json::to_string(snapshot)
        .map_err(|e| format!("序列化 provider 额度快照失败: {e}"))?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("打开 provider 额度快照文件失败: {e}"))?;
    writeln!(file, "{line}").map_err(|e| format!("写入 provider 额度快照失败: {e}"))?;
    seen.insert(key, snapshot.clone());
    Ok(())
}

fn reading_key(row: &AgentQuotaSnapshot) -> Option<(String, String)> {
    Some((row.source.clone(), row.login_period.clone()?))
}

fn duplicate(last: &AgentQuotaSnapshot, next: &AgentQuotaSnapshot) -> bool {
    last.ts / 1000 == next.ts / 1000 && last.source == next.source
        && last.login_period == next.login_period && last.label == next.label
        && last.windows == next.windows && last.message == next.message
        && last.plan_name == next.plan_name && last.balance == next.balance
        && last.grok_monthly == next.grok_monthly
}

/// 进程异常退出后，若文件尾没有换行，先补齐边界再追加新快照。
fn ensure_trailing_newline(path: &std::path::Path) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .map_err(|e| format!("打开 provider 额度快照文件失败: {e}"))?;
    let len = file
        .seek(SeekFrom::End(0))
        .map_err(|e| format!("定位 provider 额度快照文件失败: {e}"))?;
    if len == 0 {
        return Ok(());
    }
    let mut last = [0u8; 1];
    file.seek(SeekFrom::Start(len - 1))
        .map_err(|e| format!("定位 provider 额度快照文件失败: {e}"))?;
    file.read_exact(&mut last)
        .map_err(|e| format!("读取 provider 额度快照末字节失败: {e}"))?;
    if last[0] != b'\n' {
        file.seek(SeekFrom::End(0))
            .map_err(|e| format!("定位 provider 额度快照文件失败: {e}"))?;
        file.write_all(b"\n")
            .map_err(|e| format!("补写 provider 额度快照换行失败: {e}"))?;
    }
    Ok(())
}

fn maybe_cleanup(path: &PathBuf) {
    let cell = LAST_CLEANUP.get_or_init(|| Mutex::new(None));
    let Ok(mut last) = cell.lock() else {
        return;
    };
    if let Some(t) = *last {
        if t.elapsed().unwrap_or(Duration::ZERO) < CLEANUP_INTERVAL {
            return;
        }
    }
    *last = Some(SystemTime::now());
    drop(last);

    if let Err(e) = try_cleanup(path) {
        eprintln!("[agenthud-provider-history] 滚动清理失败（24h 后重试）: {e}");
    }
}

fn try_cleanup(path: &std::path::Path) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let cutoff = Local::now().timestamp_millis() - RETENTION_MS;
    let file = OpenOptions::new()
        .read(true)
        .open(path)
        .map_err(|e| format!("打开 provider 额度快照文件失败: {e}"))?;
    let reader = BufReader::new(file);
    let mut kept = Vec::new();
    let mut removed = 0usize;
    for line in reader.lines() {
        let line = match line {
            Ok(line) if !line.trim().is_empty() => line,
            _ => continue,
        };
        match serde_json::from_str::<AgentQuotaSnapshot>(&line) {
            Ok(snapshot) if snapshot.ts < cutoff => removed += 1,
            _ => kept.push(line),
        }
    }
    if removed == 0 {
        return Ok(());
    }

    let tmp = path.with_extension("jsonl.tmp");
    let mut out = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| format!("打开 provider 额度临时文件失败: {e}"))?;
    for line in kept {
        writeln!(out, "{line}").map_err(|e| format!("写入 provider 额度临时文件失败: {e}"))?;
    }
    out.flush()
        .map_err(|e| format!("刷新 provider 额度临时文件失败: {e}"))?;
    drop(out);
    fs::rename(&tmp, path).map_err(|e| format!("替换 provider 额度快照文件失败: {e}"))
}

/// 按范围读取所有本机 provider 来源。
fn load_matching(path: &std::path::Path, keep: impl Fn(i64) -> bool) -> Result<Vec<AgentQuotaSnapshot>, String> {
    crate::agent_quota_history::collect_history(path, |s| {
        keep(s.ts) && is_provider_snapshot_source(&s.source)
    })
}

pub fn load_range(from_ms: i64, to_ms: i64) -> Result<Vec<ProviderQuotaHistorySnapshot>, String> {
    let mut rows = load_matching(&history_path()?, |ts| (from_ms..to_ms).contains(&ts))?;
    let manual = crate::provider_credentials::active_quota_periods();
    let local = crate::provider_login::active();
    let manual_opencode: HashSet<String> = manual
        .get("opencodego")
        .map(|labels| labels.keys().cloned().collect())
        .unwrap_or_default();
    let local_opencode: HashSet<String> = local
        .iter()
        .filter(|(source, _, _)| source == "opencodego")
        .map(|(_, _, period)| period.clone())
        .collect();
    let mut active = manual;
    for (source, label, period) in local {
        let labels = active.entry(source.clone()).or_default();
        if labels.is_empty() || !matches!(source.as_str(), "minimax" | "deepseek") {
            labels.insert(period, local_sync_label(&label, labels));
        }
    }
    retain_active(&mut rows, &active);
    Ok(with_opencode_origins(rows, &local_opencode, &manual_opencode))
}

fn opencode_origin_for(
    snapshot: &AgentQuotaSnapshot,
    local_periods: &HashSet<String>,
    manual_periods: &HashSet<String>,
) -> Option<&'static str> {
    if snapshot.source != "opencodego" {
        return None;
    }
    let period = snapshot.login_period.as_deref()?;
    if local_periods.contains(period) {
        Some("local")
    } else if manual_periods.contains(period) {
        Some("official")
    } else {
        None
    }
}

fn with_opencode_origins(
    rows: Vec<AgentQuotaSnapshot>,
    local_periods: &HashSet<String>,
    manual_periods: &HashSet<String>,
) -> Vec<ProviderQuotaHistorySnapshot> {
    rows.into_iter()
        .map(|snapshot| ProviderQuotaHistorySnapshot {
            opencode_origin: opencode_origin_for(&snapshot, local_periods, manual_periods),
            snapshot,
        })
        .collect()
}

// Never infer ownership from a display name. Old unscoped rows stay on disk.
fn retain_active(rows: &mut Vec<AgentQuotaSnapshot>, active: &HashMap<String, HashMap<String, String>>) {
    rows.retain_mut(|row| {
        let Some(period) = &row.login_period else { return false };
        let Some(label) = active.get(&row.source).and_then(|labels| labels.get(period)) else {
            return false;
        };
        row.label = truncate_non_empty(label, NAME_LIMIT);
        true
    });
}

/// New window types must not be skipped when an older server acknowledges
/// more recent readings from the same provider.
#[derive(Default, Clone, Copy)]
pub(crate) struct UploadCursors {
    pub standard: Option<i64>,
    pub grok: Option<i64>,
    pub bailian: Option<i64>,
    pub stepfun: Option<i64>,
}

impl UploadCursors {
    fn for_row(&mut self, row: &AgentQuotaSnapshot) -> &mut Option<i64> {
        let has = |keys: &[&str]| row.windows.iter().any(|w| keys.contains(&w.key.as_str()));
        match row.source.as_str() {
            "grok" if has(&["weekly", "credits"]) => &mut self.grok,
            "alibabatoken" if has(&["hour5", "weekly", "monthly"]) => &mut self.bailian,
            "stepfun" if has(&["hour5", "weekly", "credits"]) => &mut self.stepfun,
            _ => &mut self.standard,
        }
    }

    fn includes(mut self, row: &AgentQuotaSnapshot) -> bool {
        self.for_row(row).is_some_and(|last| row.ts > last)
    }

    pub(crate) fn maxima(rows: &[AgentQuotaSnapshot]) -> Self {
        let mut result = Self::default();
        for row in rows {
            let latest = result.for_row(row);
            *latest = (*latest).max(Some(row.ts));
        }
        result
    }
}

pub(crate) fn load_after(cursors: UploadCursors) -> Result<Vec<AgentQuotaSnapshot>, String> {
    load_for_sync(&history_path()?, cursors)
}

fn load_for_sync(
    path: &std::path::Path,
    cursors: UploadCursors,
) -> Result<Vec<AgentQuotaSnapshot>, String> {
    // 旧服务端不接受未知 source，不能让单个新来源阻塞整批上传。
    let mut rows = crate::agent_quota_history::collect_history(path, |s| {
        // Teams organization usage is local only. Never upload it as a member quota.
        if s.source == "qoder" && s.windows.iter().any(|w| w.key == "qoder_org") {
            return false;
        }
        is_sync_source(&s.source) && cursors.includes(s)
    })?;
    for row in &mut rows {
        // Also redact unsent rows written by older desktop versions.
        if row.source == "grok" && row.label.as_deref().is_some_and(|s| s.starts_with("Grok CLI 账号（")) {
            row.label = Some("Grok CLI 账号".into());
        }
        row.login_period = None;
        if let Some(balance) = row.balance.as_mut() {
            // 仅本机展示；服务端协议不携带该状态，保留原余额字段。
            balance.api_unavailable = None;
        }
        // 金额只在本机展示；服务端协议没有该字段，旧服务端也会拒收未知载荷。
        row.grok_monthly = None;
    }
    Ok(rows)
}

/// 删除 provider 额度快照历史（与 CLI 通道的清理入口对称）。
pub fn clear_history() -> Result<(), String> {
    let append_lock = APPEND_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = append_lock
        .lock()
        .map_err(|_| "provider 额度快照写入锁已中毒".to_string())?;
    let path = history_path()?;
    if path.exists() {
        fs::remove_file(path).map_err(|e| format!("删除 provider 额度快照文件失败: {e}"))?;
    }
    if let Some(seen) = LAST_BY_PERIOD.get() {
        seen.lock()
            .map_err(|_| "provider 额度快照去重锁已中毒".to_string())?
            .clear();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cursors(standard: i64, grok: Option<i64>) -> UploadCursors {
        UploadCursors { standard: Some(standard), grok, ..Default::default() }
    }

    fn window(key: &str, used_percent: Option<f64>) -> ProviderQuotaWindow {
        ProviderQuotaWindow {
            key: key.to_string(),
            title: String::new(),
            used_percent,
            used: None,
            total: None,
            unit: None,
            resets_at: Some(1_730_000_000_000),
        }
    }

    fn entry(status: &str) -> ProviderQuotaEntry {
        ProviderQuotaEntry {
            credential_id: "cred-1".into(),
            label: "  主账号  ".into(),
            status: status.into(),
            windows: vec![
                window("hour5", Some(30.0)),
                // 无百分比的窗口（如加油包剩余量）被丢弃
                window("fuel", None),
                // 越界百分比被丢弃
                window("weekly", Some(120.0)),
            ],
            balance: Some(ProviderQuotaBalance {
                amount: 110.0,
                currency: "CNY".into(),
                granted: Some(10.0),
                topped_up: Some(100.0),
                total_cost: None,
                api_unavailable: None,
            }),
            plan_name: Some("Pay-as-you-go".into()),
            message: Some("API Key 无效或已过期".into()),
            updated_at: 1_730_000_000_000,
        }
    }

    fn grok_monthly_entry(
        used: Option<f64>,
        used_percent: Option<f64>,
        total: Option<f64>,
        unit: Option<&str>,
        reset_at: Option<i64>,
    ) -> ProviderQuotaEntry {
        let mut value = entry("ok");
        value.plan_name = None;
        value.balance = None;
        value.message = None;
        value.windows = vec![ProviderQuotaWindow {
            key: "monthly".into(),
            title: String::new(),
            used_percent,
            used,
            total,
            unit: unit.map(str::to_owned),
            resets_at: reset_at,
        }];
        value
    }

    #[test]
    fn entry_maps_to_snapshot_with_windows_label_balance() {
        let snapshot = entry_to_snapshot("deepseek", &entry("ok"));
        assert_eq!(snapshot.source, "deepseek");
        assert_eq!(snapshot.label.as_deref(), Some("主账号")); // 去空白
        assert_eq!(snapshot.plan_name.as_deref(), Some("Pay-as-you-go"));
        // 仅保留有有效百分比的窗口
        assert_eq!(snapshot.windows.len(), 1);
        assert_eq!(snapshot.windows[0].key, "hour5");
        assert_eq!(snapshot.windows[0].used_pct, 30.0);
        assert_eq!(snapshot.windows[0].reset_at, Some(1_730_000_000_000));
        assert!(snapshot.balance.is_some());
        // ok 状态不携带 message（手机端按 message 判定错误展示）
        assert!(snapshot.message.is_none());
        assert!(snapshot.plan_type.is_none());
    }

    #[test]
    fn error_entry_keeps_message() {
        let mut missing = entry("expired");
        missing.message = None;
        missing.windows.clear();
        assert!(entry_to_snapshot("qoder", &missing).message.is_some());
        let snapshot = entry_to_snapshot("qoder", &entry("error"));
        assert_eq!(snapshot.message.as_deref(), Some("API Key 无效或已过期"));
    }

    #[test]
    fn counts_without_a_percentage_replace_the_old_reading() {
        let mut current = entry("ok");
        current.windows = vec![window("credits", None)];
        current.windows[0].used = Some(0.0);
        current.windows[0].total = Some(0.0);
        current.plan_name = None;
        current.balance = None;
        current.message = None;
        let row = entry_to_snapshot("qoder", &current);
        assert!(row.windows.is_empty());
        assert!(row.message.is_some());
        assert_eq!(row.ts, current.updated_at);
        assert_eq!(current.status, "ok");
    }

    #[test]
    fn grok_monthly_amount_is_kept_out_of_windows_and_balance() {
        let current = grok_monthly_entry(
            Some(3.25),
            None,
            None,
            Some("$"),
            Some(1_900_000_000_000),
        );
        let row = entry_to_snapshot("grok", &current);
        assert!(row.windows.is_empty());
        assert_eq!(
            row.grok_monthly,
            Some(GrokMonthlyUsage {
                used_usd: 3.25,
                reset_at: Some(1_900_000_000_000),
            })
        );
        assert!(row.balance.is_none());
        assert!(row.plan_name.is_none());
        // 原有“无百分比”标记保留，使旧协议仍按哨兵行处理；金额不写入 message。
        assert_eq!(row.message.as_deref(), Some("本次未取得额度百分比"));
        let wire = serde_json::to_string(&row).unwrap();
        assert!(wire.contains("\"grok_monthly\":{\"used_usd\":3.25,\"reset_at\":1900000000000}"));
        assert!(!wire.contains("\"windows\":[{\"key\""));

        let undated = grok_monthly_entry(Some(0.0), None, None, Some("$"), None);
        let row = entry_to_snapshot("grok", &undated);
        assert_eq!(
            row.grok_monthly,
            Some(GrokMonthlyUsage {
                used_usd: 0.0,
                reset_at: None,
            })
        );
        let wire = serde_json::to_string(&row).unwrap();
        assert!(wire.contains("\"grok_monthly\":{\"used_usd\":0.0}"));
        assert!(!wire.contains("\"reset_at\""));
    }

    #[test]
    fn only_valid_grok_monthly_amounts_are_accepted() {
        let valid = |row: &ProviderQuotaEntry| {
            entry_to_snapshot("grok", row).grok_monthly.is_some()
        };
        assert!(valid(&grok_monthly_entry(Some(3.25), None, None, Some("$"), None)));

        for (used, percent, total, unit) in [
            (Some(3.25), None, None, Some("€")),
            (Some(3.25), None, None, None),
            (None, None, None, Some("$")),
            (Some(-0.01), None, None, Some("$")),
            (Some(f64::NAN), None, None, Some("$")),
            (Some(f64::INFINITY), None, None, Some("$")),
            (Some(3.25), Some(20.0), None, Some("$")),
            (Some(3.25), None, Some(0.0), Some("$")),
        ] {
            assert!(
                !valid(&grok_monthly_entry(used, percent, total, unit, None)),
                "accepted invalid Grok monthly amount: {used:?} {percent:?} {total:?} {unit:?}"
            );
        }

        let mut non_grok = grok_monthly_entry(Some(3.25), None, None, Some("$"), None);
        non_grok.credential_id = "cred-1".into();
        assert!(entry_to_snapshot("deepseek", &non_grok).grok_monthly.is_none());

        let mut failed = grok_monthly_entry(Some(3.25), None, None, Some("$"), None);
        failed.status = "error".into();
        assert!(entry_to_snapshot("grok", &failed).grok_monthly.is_none());
    }

    #[test]
    fn same_second_grok_monthly_amount_changes_are_distinct_readings() {
        let current = grok_monthly_entry(
            Some(3.25),
            None,
            None,
            Some("$"),
            Some(1_900_000_000_000),
        );
        let mut first = entry_to_snapshot("grok", &current);
        first.login_period = Some("local-grok".into());
        let mut next = first.clone();
        next.ts += 20;
        assert!(duplicate(&first, &next));

        next.grok_monthly = Some(GrokMonthlyUsage {
            used_usd: 3.5,
            reset_at: first.grok_monthly.as_ref().and_then(|m| m.reset_at),
        });
        assert!(!duplicate(&first, &next));
        next.grok_monthly = first.grok_monthly.clone();
        next.grok_monthly.as_mut().unwrap().reset_at = Some(1_900_000_100_000);
        assert!(!duplicate(&first, &next));
    }

    #[test]
    fn legacy_snapshots_without_grok_monthly_remain_compatible() {
        let legacy = r#"{"login_period":"private","source":"grok","ts":1,"plan_type":null,"windows":[],"label":"Grok CLI 账号","plan_name":null,"balance":null,"message":"本次未取得额度百分比"}"#;
        let row: AgentQuotaSnapshot = serde_json::from_str(legacy).unwrap();
        assert!(row.grok_monthly.is_none());
        assert!(!serde_json::to_string(&row).unwrap().contains("grok_monthly"));
    }

    #[test]
    fn grok_monthly_amount_is_removed_from_sync_without_changing_label_or_cursor() {
        let current = grok_monthly_entry(
            Some(3.25),
            None,
            None,
            Some("$"),
            Some(1_900_000_000_000),
        );
        let mut row = entry_to_snapshot("grok", &current);
        row.ts = 7;
        row.login_period = Some("private-period".into());
        row.label = Some("Grok CLI 账号（sample@example.invalid）".into());
        let path = std::env::temp_dir().join(format!("grok-amount-{}.jsonl", uuid::Uuid::new_v4()));
        fs::write(&path, serde_json::to_string(&row).unwrap()).unwrap();

        let upload = load_for_sync(&path, cursors(0, None)).unwrap();
        assert_eq!(upload.len(), 1);
        assert!(upload[0].grok_monthly.is_none());
        assert_eq!(upload[0].label.as_deref(), Some("Grok CLI 账号"));
        let wire = serde_json::to_string(&upload).unwrap();
        for private in ["grok_monthly", "used_usd", "private-period", "sample@example.invalid"] {
            assert!(!wire.contains(private));
        }
        // 无窗口金额行仍沿用 Grok 的标准游标（与原月度路径一致）。
        assert!(load_for_sync(&path, cursors(7, None)).unwrap().is_empty());
        assert_eq!(
            load_for_sync(&path, cursors(0, Some(0))).unwrap().len(),
            1
        );
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn balance_only_entry_survives_append_gate() {
        // 余额型：windows 全被过滤后为空，但有 balance —— 允许落盘
        let snapshot = entry_to_snapshot("moonshot", &entry("ok"));
        let balance_only = AgentQuotaSnapshot {
            windows: Vec::new(),
            ..snapshot.clone()
        };
        assert!(balance_only.windows.is_empty());
        assert!(balance_only.balance.is_some());
        // append_snapshot 的防御门不会拒绝它（这里只验证判定逻辑本身）
        let no_payload = AgentQuotaSnapshot {
            login_period: None,
            source: "moonshot".into(),
            ts: 1,
            plan_type: None,
            windows: Vec::new(),
            label: None,
            plan_name: None,
            balance: None,
            message: None,
            grok_monthly: None,
        };
        assert!(no_payload.balance.is_none()
            && no_payload.plan_name.is_none()
            && no_payload.message.is_none());
    }

    #[test]
    fn non_provider_sources_are_rejected() {
        // CLI 通道来源与未接入来源不采集
        assert!(!is_provider_snapshot_source("codex"));
        assert!(!is_provider_snapshot_source("kimi"));
        assert!(!is_provider_snapshot_source("gemini"));
        assert!(!is_provider_snapshot_source("claude"));
        assert!(!is_provider_snapshot_source("cursor"));
        for source in ["kilo", "synthetic"] {
            assert!(is_provider_snapshot_source(source));
            assert!(!SYNC_SOURCES.contains(&source));
        }
        assert!(is_provider_snapshot_source("deepseek"));
        assert!(is_provider_snapshot_source("alibabatoken"));
    }

    #[test]
    fn same_second_readings_distinguish_credentials_and_changes() {
        let mut first = entry_to_snapshot("minimax", &entry("ok"));
        first.login_period = Some("one".into());
        let mut next = first.clone();
        next.ts += 20;
        assert!(duplicate(&first, &next));
        next.login_period = Some("two".into());
        assert_ne!(reading_key(&first), reading_key(&next));
        assert!(!duplicate(&first, &next));
        next.login_period = first.login_period.clone();
        next.windows[0].used_pct = 0.0;
        assert!(!duplicate(&first, &next));
        next.windows.clear();
        next.message = Some("expired".to_string());
        assert!(!duplicate(&first, &next));
        assert!(!duplicate(&next, &first));
    }

    #[test]
    fn api_unavailable_is_local_only_and_same_second_recovery_is_kept() {
        let mut warned = entry("ok");
        warned.message = None;
        warned.balance.as_mut().unwrap().api_unavailable = Some(true);
        let mut first = entry_to_snapshot("deepseek", &warned);
        first.ts = 1_730_000_000_010;
        first.login_period = Some("ds-period".into());
        assert_eq!(first.balance.as_ref().unwrap().api_unavailable, Some(true));
        assert!(serde_json::to_string(&first).unwrap().contains("\"apiUnavailable\":true"));

        let mut normal = entry("ok");
        normal.message = None;
        normal.balance.as_mut().unwrap().api_unavailable = Some(false);
        let mut second = entry_to_snapshot("deepseek", &normal);
        second.ts = first.ts + 20;
        second.login_period = first.login_period.clone();
        assert_eq!(second.balance.as_ref().unwrap().api_unavailable, None);
        assert!(!serde_json::to_string(&second).unwrap().contains("apiUnavailable"));
        assert!(!duplicate(&first, &second));
        assert!(!duplicate(&second, &first));

        let path = std::env::temp_dir().join(format!(
            "provider-api-flag-{}.jsonl",
            uuid::Uuid::new_v4()
        ));
        fs::write(
            &path,
            format!(
                "{}\n{}\n",
                serde_json::to_string(&first).unwrap(),
                serde_json::to_string(&second).unwrap()
            ),
        )
        .unwrap();
        let upload = load_for_sync(&path, cursors(0, None)).unwrap();
        assert_eq!(upload.len(), 2);
        for row in &upload {
            let balance = row.balance.as_ref().expect("上传保留余额");
            assert_eq!(balance.amount, 110.0);
            assert_eq!(balance.currency, "CNY");
            assert_eq!(balance.api_unavailable, None);
        }
        assert!(!serde_json::to_string(&upload).unwrap().contains("apiUnavailable"));

        // 旧 JSON 没有该字段时自然回落为 None。
        let mut legacy = serde_json::to_value(&first).unwrap();
        legacy["balance"].as_object_mut().unwrap().remove("apiUnavailable");
        let parsed: AgentQuotaSnapshot = serde_json::from_value(legacy).unwrap();
        assert_eq!(parsed.balance.unwrap().api_unavailable, None);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn current_period_filter_relabels_and_excludes_deleted_and_legacy_rows() {
        let mut rows = [Some("active"), Some("deleted"), None].map(|period| {
            let mut row = entry_to_snapshot("minimax", &entry("ok"));
            row.login_period = period.map(str::to_owned);
            row
        }).to_vec();
        let mut another = rows[0].clone();
        another.source = "opencodego".into();
        rows.push(another);
        let active = HashMap::from([("minimax".into(), HashMap::from([("active".into(), "renamed".into())]))]);
        retain_active(&mut rows, &active);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].label.as_deref(), Some("renamed"));
        retain_active(&mut rows, &HashMap::new());
        assert!(rows.is_empty());
    }

    #[test]
    fn opencode_origin_follows_verified_periods_not_display_names() {
        let labels = HashMap::from([("cred".to_string(), "本地估算".to_string())]);
        let local_label = local_sync_label("本地估算", &labels);
        assert_eq!(local_label, "本地估算 (2)");
        let mut local = entry_to_snapshot("opencodego", &entry("ok"));
        local.login_period = Some("local-period".into());
        local.label = Some(local_label);
        let mut official = local.clone();
        official.login_period = Some("manual-period".into());
        official.label = Some("本地估算".into());
        let mut unknown = local.clone();
        unknown.login_period = Some("old-period".into());
        let mut missing = local.clone();
        missing.login_period = None;
        let mut other = local.clone();
        other.source = "minimax".into();
        let local_periods: HashSet<String> = HashSet::from(["local-period".into()]);
        let manual_periods: HashSet<String> = HashSet::from(["manual-period".into()]);
        let rows = with_opencode_origins(
            vec![local, official, unknown, missing, other],
            &local_periods,
            &manual_periods,
        );
        assert_eq!(rows[0].opencode_origin, Some("local"));
        assert_eq!(rows[1].opencode_origin, Some("official"));
        assert_eq!(rows[2].opencode_origin, None);
        assert_eq!(rows[3].opencode_origin, None);
        assert_eq!(rows[4].opencode_origin, None);
        assert_eq!(rows[0].snapshot.label.as_deref(), Some("本地估算 (2)"));
        assert_eq!(rows[1].snapshot.label.as_deref(), Some("本地估算"));

        // The IPC wrapper is flattened; disk/sync snapshots never gain the field.
        let wire = serde_json::to_value(&rows[1]).unwrap();
        assert_eq!(wire["source"], "opencodego");
        assert_eq!(wire["label"], "本地估算");
        assert_eq!(wire["opencode_origin"], "official");
        assert!(wire.get("snapshot").is_none());
        assert!(serde_json::to_value(&rows[2]).unwrap().get("opencode_origin").is_none());
        let persisted = serde_json::to_string(&rows[1].snapshot).unwrap();
        assert!(!persisted.contains("opencode_origin"));
    }

    #[test]
    fn opencode_origin_drops_old_account_and_stays_out_of_sync() {
        let mut old = entry_to_snapshot("opencodego", &entry("ok"));
        old.login_period = Some("local-old".into());
        old.label = Some("本地估算".into());
        let mut current = old.clone();
        current.login_period = Some("local-new".into());
        current.label = Some("本地估算 (2)".into());
        let mut official = old.clone();
        official.login_period = Some("manual-new".into());
        official.label = Some("本地估算".into());
        let active = HashMap::from([(
            "opencodego".to_string(),
            HashMap::from([
                ("local-new".to_string(), "本地估算 (2)".to_string()),
                ("manual-new".to_string(), "本地估算".to_string()),
            ]),
        )]);
        let mut rows = vec![old, current, official];
        retain_active(&mut rows, &active);
        assert_eq!(rows.len(), 2);
        assert!(rows
            .iter()
            .all(|row| row.login_period.as_deref() != Some("local-old")));

        let local_periods: HashSet<String> = HashSet::from(["local-new".into()]);
        let manual_periods: HashSet<String> = HashSet::from(["manual-new".into()]);
        let rows = with_opencode_origins(rows, &local_periods, &manual_periods);
        assert_eq!(
            rows.iter()
                .filter(|row| row.opencode_origin == Some("local"))
                .count(),
            1
        );
        assert_eq!(
            rows.iter()
                .filter(|row| row.opencode_origin == Some("official"))
                .count(),
            1
        );

        let path = std::env::temp_dir().join(format!(
            "provider-opencode-origin-{}.jsonl",
            uuid::Uuid::new_v4()
        ));
        let lines = rows
            .iter()
            .map(|row| serde_json::to_string(&row.snapshot).unwrap())
            .collect::<Vec<_>>();
        fs::write(&path, lines.join("\n")).unwrap();
        let upload = load_for_sync(&path, cursors(0, None)).unwrap();
        fs::remove_file(&path).unwrap();
        assert_eq!(upload.len(), 2);
        assert!(!serde_json::to_string(&upload).unwrap().contains("opencode_origin"));
        let ipc = serde_json::to_string(&rows).unwrap();
        assert!(ipc.contains("\"opencode_origin\":\"local\""));
        assert!(ipc.contains("\"opencode_origin\":\"official\""));
    }

    #[test]
    fn sync_uses_numbered_remarks_without_periods_or_remote_usernames() {
        let periods = HashMap::from([
            ("cred-1".into(), "private-a".into()),
            ("cred-2".into(), "private-b".into()),
        ]);
        let labels = HashMap::from([
            ("cred-1".into(), "工作".into()),
            ("cred-2".into(), "工作 (2)".into()),
        ]);
        let mut result = entry("ok");
        result.label = "工作 · remote-name".into();
        let mut lines = Vec::new();
        for id in ["cred-1", "cred-2"] {
            result.credential_id = id.into();
            let row = scoped_snapshot("minimax", &result, &periods, &labels, None).unwrap();
            lines.push(serde_json::to_string(&row).unwrap());
        }
        result.credential_id = "removed".into();
        assert!(scoped_snapshot("minimax", &result, &periods, &labels, None).is_none());
        let path = std::env::temp_dir().join(format!("quota-{}.jsonl", uuid::Uuid::new_v4()));
        fs::write(&path, lines.join("\n")).unwrap();
        let upload = load_for_sync(&path, cursors(0, None)).unwrap();
        fs::remove_file(path).unwrap();
        let names: Vec<_> = upload.iter().filter_map(|s| s.label.as_deref()).collect();
        assert_eq!(names, ["工作", "工作 (2)"]);
        let wire = serde_json::to_string(&upload).unwrap();
        for private in ["login_period", "private-", "cred-", "remote-name", "quota_label_number"] {
            assert!(!wire.contains(private));
        }
    }

    #[test]
    fn local_and_manual_subscription_names_cannot_collide() {
        let labels = HashMap::from([
            ("first".into(), "本地估算".into()),
            ("second".into(), "本地估算 (2)".into()),
        ]);
        assert_eq!(local_sync_label("本地估算", &labels), "本地估算 (3)");
        assert_eq!(local_sync_label("其他", &labels), "其他");
    }

    #[test]
    fn fuel_expiry_does_not_become_a_reset_in_history() {
        let fuel = window("fuel", Some(30.0));
        let snapshot = window_to_agent_window(&fuel).unwrap();
        assert!(fuel.resets_at.is_some());
        assert_eq!(snapshot.used_pct, 30.0);
        assert!(snapshot.reset_at.is_none());
    }

    #[test]
    fn stepfun_rollout_replays_only_new_windows() {
        let path = std::env::temp_dir().join(format!("stepfun-{}.jsonl", uuid::Uuid::new_v4()));
        let lines = ["hour5", "weekly", "credits", "sub_credits", "topup_credits"]
            .into_iter().enumerate().map(|(i, key)| {
                let mut reading = entry("ok");
                reading.windows = vec![window(key, Some(0.0))];
                reading.updated_at = i as i64 + 1;
                serde_json::to_string(&entry_to_snapshot("stepfun", &reading)).unwrap()
            }).collect::<Vec<_>>();
        fs::write(&path, lines.join("\n")).unwrap();
        let old = load_for_sync(&path, cursors(0, None)).unwrap();
        assert_eq!(old.len(), 2);
        let mut sent = UploadCursors::maxima(&old);
        assert_eq!((sent.standard, sent.stepfun), (Some(5), None));
        sent.stepfun = Some(0);
        let replay = load_for_sync(&path, sent).unwrap();
        assert_eq!(replay.len(), 3);
        sent.stepfun = UploadCursors::maxima(&replay).stepfun;
        assert_eq!(sent.stepfun, Some(3));
        assert!(load_for_sync(&path, sent).unwrap().is_empty());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn personal_usage_replays_after_team_and_grok_uploads() {
        let path = std::env::temp_dir().join(format!("bailian-{}.jsonl", uuid::Uuid::new_v4()));
        let lines = [("alibabatoken", "weekly"), ("alibabatoken", "monthly"),
            ("alibabatoken", "credits"), ("grok", "weekly")].into_iter().enumerate()
            .map(|(index, (source, key))| {
                let mut item = entry("ok");
                item.windows = vec![window(key, Some(0.0))];
                let mut row = entry_to_snapshot(source, &item);
                row.ts = index as i64 + 1;
                row.login_period = Some("private".into());
                serde_json::to_string(&row).unwrap()
            }).collect::<Vec<_>>();
        fs::write(&path, lines.join("\n")).unwrap();
        let old = load_for_sync(&path, cursors(0, Some(0))).unwrap();
        assert_eq!(old.len(), 2);
        let mut uploaded = UploadCursors::maxima(&old);
        assert_eq!((uploaded.standard, uploaded.grok, uploaded.bailian), (Some(3), Some(4), None));
        uploaded.bailian = Some(0);
        let replay = load_for_sync(&path, uploaded).unwrap();
        assert_eq!(replay.len(), 2);
        assert!(replay.iter().all(|s| s.login_period.is_none()));
        uploaded.bailian = UploadCursors::maxima(&replay).bailian;
        assert_eq!(uploaded.bailian, Some(2));
        assert!(load_for_sync(&path, uploaded).unwrap().is_empty());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn qoder_team_windows_never_enter_member_uploads() {
        let path = std::env::temp_dir().join(format!("qoder-{}.jsonl", uuid::Uuid::new_v4()));
        let lines = ["credits", "qoder_org"].map(|key| {
            let mut item = entry("ok");
            item.windows = vec![window(key, Some(25.0))];
            serde_json::to_string(&entry_to_snapshot("qoder", &item)).unwrap()
        });
        fs::write(&path, lines.join("\n")).unwrap();
        assert_eq!(load_matching(&path, |_| true).unwrap().len(), 2);
        let upload = load_for_sync(&path, cursors(0, Some(0))).unwrap();
        fs::remove_file(path).unwrap();
        assert_eq!(upload.len(), 1);
        assert_eq!(upload[0].windows[0].key, "credits");
    }

    #[test]
    fn grok_local_reading_keeps_email_off_disk_and_separates_manual_label() {
        let mut result = entry("ok");
        result.credential_id = "local".into();
        result.label = "Grok CLI 账号（sample@example.invalid）".into();
        let labels = HashMap::from([("manual".into(), "Grok CLI 账号".into())]);
        let periods = HashMap::new();
        let id = uuid::Uuid::new_v4().to_string();
        assert!(scoped_snapshot("grok", &result, &periods, &labels, None).is_none());
        let row = scoped_snapshot("grok", &result, &periods, &labels, Some(&id)).unwrap();
        assert_eq!(row.label.as_deref(), Some("Grok CLI 账号 (2)"));
        assert!(!serde_json::to_string(&row).unwrap().contains("example.invalid"));
        let mut history = vec![row];
        let switched = HashMap::from([("grok".into(), HashMap::from([("other".into(), result.label)]))]);
        retain_active(&mut history, &switched);
        assert!(history.is_empty());
    }

    #[test]
    fn grok_upgrade_replays_credits_independently_of_monthly_cursor() {
        let path = std::env::temp_dir().join(format!("grok-{}.jsonl", uuid::Uuid::new_v4()));
        let lines = [(1, "weekly"), (2, "credits"), (3, "monthly")].map(|(ts, key)| {
            let mut result = entry("ok");
            result.windows = vec![window(key, Some(0.0))];
            result.label = "Grok CLI 账号（sample@example.invalid）".into();
            let mut row = entry_to_snapshot("grok", &result);
            row.ts = ts;
            serde_json::to_string(&row).unwrap()
        });
        fs::write(&path, lines.join("\n")).unwrap();
        let before = load_for_sync(&path, cursors(0, None)).unwrap();
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].ts, 3);
        assert_eq!(before[0].label.as_deref(), Some("Grok CLI 账号"));
        let after = load_for_sync(&path, cursors(3, Some(0))).unwrap();
        assert_eq!(after.iter().map(|r| r.ts).collect::<Vec<_>>(), [1, 2]);
        assert!(load_for_sync(&path, cursors(3, Some(2))).unwrap().is_empty());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn local_subscriptions_stay_out_of_sync_batches() {
        let path = std::env::temp_dir().join(format!("provider-history-{}.jsonl", uuid::Uuid::new_v4()));
        let lines = ["kilo", "deepseek", "synthetic"].map(|source| {
            let mut row = entry_to_snapshot(source, &entry("ok"));
            row.login_period = Some("private-period".into());
            serde_json::to_string(&row).unwrap()
        });
        fs::write(&path, lines.join("\n")).unwrap();
        let local = load_matching(&path, |_| true).unwrap();
        let upload = load_for_sync(&path, cursors(0, None)).unwrap();
        fs::remove_file(path).unwrap();
        assert_eq!(local.len(), 3);
        assert_eq!(upload.len(), 1);
        assert_eq!(upload[0].source, "deepseek");
        assert!(local.iter().all(|row| row.login_period.is_some()));
        let wire = serde_json::to_string(&upload).unwrap();
        for field in ["private-period", "login_period", "cred-1"] {
            assert!(!wire.contains(field));
        }
    }

    /// 区间过滤（临时历史文件）：[from, to) 半开区间——
    /// 恰好等于 from 的采样保留、恰好等于 to 的采样排除，与 CLI 通道
    /// agent_quota_history::load_range 的口径一致。
    #[test]
    fn filter_range_is_half_open() {
        let snap = |ts: i64| AgentQuotaSnapshot {
            login_period: None,
            source: "deepseek".into(),
            ts,
            plan_type: None,
            windows: Vec::new(),
            label: None,
            plan_name: None,
            balance: None,
            message: None,
            grok_monthly: None,
        };
        let mut cli = snap(2_500);
        cli.source = "codex".into();
        let path = std::env::temp_dir().join(format!("provider-history-{}.jsonl", uuid::Uuid::new_v4()));
        let lines = [snap(1_000), snap(3_000), cli, snap(2_000), snap(4_000)]
            .iter().map(|s| serde_json::to_string(s).unwrap()).collect::<Vec<_>>();
        fs::write(&path, lines.join("\n")).unwrap();
        let out = load_matching(&path, |ts| (2_000..4_000).contains(&ts)).unwrap();
        let empty = load_matching(&path, |ts| ts > 4_000).unwrap();
        fs::remove_file(&path).unwrap();
        assert_eq!(
            out.iter().map(|s| s.ts).collect::<Vec<_>>(),
            vec![2_000, 3_000],
            "from 侧闭、to 侧开；界外采样剔除且保持升序"
        );
        // 空区间 / 全界外为空
        assert!(empty.is_empty());
        assert!(load_matching(&path, |_| true).unwrap().is_empty());
    }

    #[test]
    fn invalid_balance_is_dropped_and_fields_truncated() {
        let mut value = entry("ok");
        value.balance = Some(ProviderQuotaBalance {
            amount: f64::NAN,
            currency: "CNY".into(),
            granted: None,
            topped_up: None,
            total_cost: None,
            api_unavailable: None,
        });
        let snapshot = entry_to_snapshot("deepseek", &value);
        assert!(snapshot.balance.is_none());

        // label 截断到 64 字（以字符计，中文一字一字符）
        let mut long = entry("ok");
        long.label = "长".repeat(80);
        let snapshot = entry_to_snapshot("deepseek", &long);
        assert_eq!(snapshot.label.as_deref().map(|s| s.chars().count()), Some(64));

        // 空白 label 归一为 None
        let mut blank = entry("ok");
        blank.label = "   ".into();
        let snapshot = entry_to_snapshot("deepseek", &blank);
        assert!(snapshot.label.is_none());
    }

    #[test]
    fn cleanup_removes_only_expired_snapshots() {
        let path = std::env::temp_dir().join(format!(
            "zbar-provider-history-test-{}-{}.jsonl",
            std::process::id(),
            std::thread::current()
                .name()
                .unwrap_or("cleanup")
                .replace(':', "_")
        ));
        let expired = AgentQuotaSnapshot {
            login_period: None,
            source: "deepseek".into(),
            ts: Local::now().timestamp_millis() - RETENTION_MS - 1,
            plan_type: None,
            windows: Vec::new(),
            label: Some("旧账号".into()),
            plan_name: None,
            balance: Some(ProviderQuotaBalance {
                amount: 1.0,
                currency: "CNY".into(),
                granted: None,
                topped_up: None,
                total_cost: None,
                api_unavailable: None,
            }),
            message: None,
            grok_monthly: None,
        };
        let current = AgentQuotaSnapshot {
            ts: Local::now().timestamp_millis(),
            ..expired.clone()
        };
        let contents = format!(
            "{}\n{}\n",
            serde_json::to_string(&expired).unwrap(),
            serde_json::to_string(&current).unwrap()
        );
        std::fs::write(&path, contents).unwrap();

        try_cleanup(&path).unwrap();
        let lines = std::fs::read_to_string(&path).unwrap();
        let snapshots: Vec<AgentQuotaSnapshot> = lines
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(snapshots, vec![current]);
        let _ = std::fs::remove_file(path);
    }
}
