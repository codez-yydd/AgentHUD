//! Codex / Claude / Cursor / Kimi / Gemini CLI 额度快照历史。
//!
//! 与智谱的 quota_history 分开存储：智谱历史有专用的周额度对比协议，
//! Agent 额度窗口则使用可扩展的 windows 数组，供今日增量和多设备同步使用。

use chrono::Local;
use chrono::TimeZone;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use crate::pricing::config_dir;

const RETENTION_MS: i64 = 90 * 86_400_000;
const CLEANUP_INTERVAL: Duration = Duration::from_secs(24 * 3600);

static LAST_CLEANUP: OnceLock<Mutex<Option<SystemTime>>> = OnceLock::new();
static APPEND_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
type SampleStamp = (i64, Option<String>);
static LAST_TS_BY_SOURCE: OnceLock<Mutex<HashMap<String, SampleStamp>>> = OnceLock::new();

/// 一个 Agent 额度窗口的快照。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentQuotaWindow {
    /// 稳定窗口键：hour5 / weekly / codex_30d / cursor_auto / cursor_api / cursor_total。
    pub key: String,
    /// 已用百分比（0-100）。
    pub used_pct: f64,
    /// 窗口下次重置时间（毫秒）；Cursor 使用计费周期结束时间。
    pub reset_at: Option<i64>,
}

/// Grok 旧月账单只提供已用美元金额时保留的独立读数。
/// 仅用于本机历史展示，不参与百分比窗口，也绝不随同步上传。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GrokMonthlyUsage {
    /// 本月已用美元金额（有限且非负）。
    pub used_usd: f64,
    /// 本月重置时间（毫秒）；旧账单可能不提供。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<i64>,
}

/// 一个 Agent 在某个时刻的完整额度快照。
///
/// 后四个可选字段为 provider 通道（provider_quota_history）扩展：CLI 通道
/// （codex / claude / cursor / kimi / gemini 本地登录态）恒为 None，旧 jsonl 行缺字段
/// 时按 serde 默认解出 None，读写双向兼容。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentQuotaSnapshot {
    /// Random local login or saved credential period. Never a token or account ID.
    /// Removed at the sync boundary. Older Claude rows stored it under claude_period.
    #[serde(default, alias = "claude_period", skip_serializing_if = "Option::is_none")]
    pub login_period: Option<String>,
    /// 数据来源：codex / claude / cursor / kimi / gemini / 各 provider 名。
    pub source: String,
    /// 采样时间（毫秒）。
    pub ts: i64,
    /// 套餐类型，例如 plus / pro / max（CLI 通道）。
    pub plan_type: Option<String>,
    /// 当前可用的额度窗口。
    pub windows: Vec<AgentQuotaWindow>,
    /// 凭证备注名（provider 通道展示用，≤64 字）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// 套餐展示名（provider 通道：DeepSeek 等无 plan_type 概念的来源，≤64 字）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_name: Option<String>,
    /// 按量计费余额（余额型 provider；整体可空）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance: Option<crate::provider_quota::ProviderQuotaBalance>,
    /// 查询失败原因（status != ok 的错误态快照，≤128 字）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// Grok 本月已用金额（独立于比例窗口，仅本机历史使用）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grok_monthly: Option<GrokMonthlyUsage>,
}

pub fn history_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("agent_quota_history.jsonl"))
}

fn sanitize_snapshot(snapshot: &AgentQuotaSnapshot) -> Option<AgentQuotaSnapshot> {
    if snapshot.source.trim().is_empty() {
        return None;
    }
    let mut sanitized = snapshot.clone();
    sanitized.windows.retain(|window| is_valid_used_pct(window.used_pct));
    // 空窗口的快照仅在携带 provider 扩展载荷（余额 / 套餐名 / 错误原因）时
    // 保留——CLI 通道的调用不带这些字段，空窗口照旧丢弃，行为不变。
    if sanitized.windows.is_empty()
        && sanitized.balance.is_none()
        && sanitized.plan_name.is_none()
        && sanitized.message.is_none()
        && sanitized.grok_monthly.is_none()
    {
        return None;
    }
    Some(sanitized)
}

/// 追加一条快照。同一来源同一秒内的重复调用只保留第一条，
/// 避免同一轮不同时间范围查询把同一份实时额度重复计入采样数。
pub fn append_snapshot(snapshot: &AgentQuotaSnapshot) {
    let Some(snapshot) = sanitize_snapshot(snapshot) else {
        return;
    };
    if let Err(e) = try_append(&snapshot) {
        eprintln!("[agenthud-agent-history] 写额度快照失败: {e}");
    }
}

/// Cursor 合成的当日零点基线补录：只允许 Cursor 登录快照，普通采样不走这里。
pub(crate) fn append_cursor_day_baseline(snapshot: &AgentQuotaSnapshot) {
    if snapshot.source != "cursor" || snapshot.login_period.is_none() {
        return;
    }
    let Some(snapshot) = sanitize_snapshot(snapshot) else {
        return;
    };
    let result = (|| {
        let _guard = append_lock()?;
        let path = prepare_history_file()?;
        let mut seen = lock_seen(&path)?;
        append_cursor_day_baseline_at(&path, &snapshot, &mut seen)
    })();
    if let Err(e) = result {
        eprintln!("[agenthud-agent-history] 写 Cursor 基线快照失败: {e}");
    }
}

fn append_lock() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    let append_lock = APPEND_LOCK.get_or_init(|| Mutex::new(()));
    append_lock
        .lock()
        .map_err(|_| "Agent 额度快照写入锁已中毒".to_string())
}

fn prepare_history_file() -> Result<PathBuf, String> {
    let dir = config_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    let path = history_path()?;

    maybe_cleanup(&path);
    if path.exists() {
        ensure_trailing_newline(&path)?;
    }
    Ok(path)
}

fn lock_seen(
    path: &std::path::Path,
) -> Result<std::sync::MutexGuard<'static, HashMap<String, SampleStamp>>, String> {
    let seen = LAST_TS_BY_SOURCE.get_or_init(|| {
        let mut values: HashMap<String, SampleStamp> = HashMap::new();
        let _ = visit_history(path, |old| {
            values
                .entry(old.source)
                .and_modify(|stamp| {
                    if old.ts >= stamp.0 {
                        *stamp = (old.ts, old.login_period.clone());
                    }
                })
                .or_insert((old.ts, old.login_period));
        });
        Mutex::new(values)
    });
    seen
        .lock()
        .map_err(|_| "Agent 额度快照去重锁已中毒".to_string())
}

fn write_snapshot_line(path: &std::path::Path, snapshot: &AgentQuotaSnapshot) -> Result<(), String> {
    let line =
        serde_json::to_string(snapshot).map_err(|e| format!("序列化 Agent 额度快照失败: {e}"))?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("打开 Agent 额度快照文件失败: {e}"))?;
    writeln!(file, "{line}").map_err(|e| format!("写入 Agent 额度快照失败: {e}"))
}

fn mark_seen(seen: &mut HashMap<String, SampleStamp>, snapshot: &AgentQuotaSnapshot) {
    if seen.get(&snapshot.source).is_none_or(|stamp| snapshot.ts >= stamp.0) {
        seen.insert(
            snapshot.source.clone(),
            (snapshot.ts, snapshot.login_period.clone()),
        );
    }
}

fn try_append(snapshot: &AgentQuotaSnapshot) -> Result<(), String> {
    let _guard = append_lock()?;
    let path = prepare_history_file()?;
    let mut seen = lock_seen(&path)?;
    if seen.get(&snapshot.source).is_some_and(|stamp| duplicate(stamp, snapshot)) {
        return Ok(());
    }

    write_snapshot_line(&path, snapshot)?;
    mark_seen(&mut seen, snapshot);
    Ok(())
}

/// 调用方持有写入锁：重读已落盘历史，只补 Cursor 基线中缺失的窗口。
fn append_cursor_day_baseline_at(
    path: &std::path::Path,
    snapshot: &AgentQuotaSnapshot,
    seen: &mut HashMap<String, SampleStamp>,
) -> Result<(), String> {
    if snapshot.windows.is_empty() {
        return Ok(());
    }
    let mut missing = snapshot.windows.clone();
    visit_history(path, |old| {
        if old.source != snapshot.source
            || old.login_period != snapshot.login_period
            || !same_second(old.ts, snapshot.ts)
        {
            return;
        }
        missing.retain(|window| {
            !old
                .windows
                .iter()
                .any(|old_window| {
                    old_window.key == window.key && old_window.reset_at == window.reset_at
                })
        });
    })?;
    if missing.is_empty() {
        return Ok(());
    }
    let mut filtered = snapshot.clone();
    filtered.windows = missing;
    write_snapshot_line(path, &filtered)?;
    mark_seen(seen, &filtered);
    Ok(())
}

fn duplicate(last: &SampleStamp, snapshot: &AgentQuotaSnapshot) -> bool {
    last.1 == snapshot.login_period && same_second(last.0, snapshot.ts)
}

fn same_second(left_ms: i64, right_ms: i64) -> bool {
    left_ms / 1000 == right_ms / 1000
}

fn is_valid_used_pct(value: f64) -> bool {
    value.is_finite() && (0.0..=100.0).contains(&value)
}

/// 进程异常退出后，若文件尾没有换行，先补齐边界再追加新快照。
fn ensure_trailing_newline(path: &std::path::Path) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .map_err(|e| format!("打开 Agent 额度快照文件失败: {e}"))?;
    let len = file
        .seek(SeekFrom::End(0))
        .map_err(|e| format!("定位 Agent 额度快照文件失败: {e}"))?;
    if len == 0 {
        return Ok(());
    }
    let mut last = [0u8; 1];
    file.seek(SeekFrom::Start(len - 1))
        .map_err(|e| format!("定位 Agent 额度快照文件失败: {e}"))?;
    file.read_exact(&mut last)
        .map_err(|e| format!("读取 Agent 额度快照末字节失败: {e}"))?;
    if last[0] != b'\n' {
        file.seek(SeekFrom::End(0))
            .map_err(|e| format!("定位 Agent 额度快照文件失败: {e}"))?;
        file.write_all(b"\n")
            .map_err(|e| format!("补写 Agent 额度快照换行失败: {e}"))?;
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
        eprintln!("[agenthud-agent-history] 滚动清理失败（24h 后重试）: {e}");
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
        .map_err(|e| format!("打开 Agent 额度快照文件失败: {e}"))?;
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
        .map_err(|e| format!("打开 Agent 额度临时文件失败: {e}"))?;
    for line in kept {
        writeln!(out, "{line}").map_err(|e| format!("写入 Agent 额度临时文件失败: {e}"))?;
    }
    out.flush()
        .map_err(|e| format!("刷新 Agent 额度临时文件失败: {e}"))?;
    drop(out);
    fs::rename(&tmp, path).map_err(|e| format!("替换 Agent 额度快照文件失败: {e}"))
}

/// 两类额度历史共用逐行读取。按需保留匹配项，不为今日查询、去重或同步
/// 游标后的几条记录分配整份 90 天历史。补录可能乱序，不能按时间提前结束。
pub(crate) fn visit_history(
    path: &std::path::Path,
    mut visit: impl FnMut(AgentQuotaSnapshot),
) -> Result<(), String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("打开额度快照文件失败: {e}")),
    };
    let mut reader = BufReader::new(file);
    let mut line = Vec::with_capacity(1024);
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line).map_err(|e| format!("读取额度快照失败: {e}"))? == 0 {
            return Ok(());
        }
        if let Ok(snapshot) = serde_json::from_slice(&line) {
            visit(snapshot);
        }
    }
}

pub(crate) fn collect_history(
    path: &std::path::Path,
    keep: impl Fn(&AgentQuotaSnapshot) -> bool,
) -> Result<Vec<AgentQuotaSnapshot>, String> {
    let mut out = Vec::new();
    visit_history(path, |snapshot| {
        if keep(&snapshot) {
            out.push(snapshot);
        }
    })?;
    out.sort_by_key(|snapshot| snapshot.ts);
    Ok(out)
}

// Codex, Cursor, Gemini and Kimi also check the local credential key. No network requests here.
// Recheck after scanning so a switch cannot publish the old account.
#[derive(Default, Serialize)]
pub(crate) struct Periods {
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    providers: std::collections::BTreeMap<String, Option<String>>,
    codex: Option<String>,
    codex_forecast_suspended: bool,
    gemini: Option<String>,
    cursor: Option<String>,
    claude: Option<String>,
    kimi: Option<String>,
}

impl Periods {
    fn current() -> Self {
        Self::with_codex(crate::codex::current_period())
    }

    // A transient outage preserves history but suspends the forecast. A
    // foreground window must notice both loss and recovery of verification.
    pub(crate) fn dashboard() -> Self {
        let state = crate::codex::period_state();
        Self {
            providers: crate::provider_login::periods(),
            codex_forecast_suspended: matches!(state, Some((_, false))),
            ..Self::with_codex(state.map(|(id, _)| id))
        }
    }

    fn with_codex(codex: Option<String>) -> Self {
        Self {
            codex,
            codex_forecast_suspended: false,
            providers: Default::default(),
            claude: crate::claude::current_period(),
            kimi: crate::kimi::current_period(),
            gemini: crate::gemini::current_period(),
            cursor: crate::cursor::current_period(),
        }
    }

    fn visible(&self, s: &AgentQuotaSnapshot) -> bool {
        let period = match s.source.as_str() {
            "codex" => &self.codex,
            "claude" => &self.claude,
            "kimi" => &self.kimi,
            "gemini" => &self.gemini,
            "cursor" => &self.cursor,
            _ => return true,
        };
        period.is_some() && s.login_period == *period
    }
}

pub fn load_range(from_ms: i64, to_ms: i64) -> Result<Vec<AgentQuotaSnapshot>, String> {
    let periods = Periods::current();
    let mut rows = collect_history(&history_path()?, |s| {
        (from_ms..to_ms).contains(&s.ts) && periods.visible(s)
    })?;
    let current = Periods::current();
    rows.retain(|s| current.visible(s));
    Ok(rows)
}

/// A panel event concerns one CLI. Avoid opening other profiles and sending
/// their entire history back to the dashboard.
pub(crate) fn load_source(
    path: &std::path::Path,
    source: &str,
    range: std::ops::Range<i64>,
    latest_only: bool,
) -> Result<Vec<AgentQuotaSnapshot>, String> {
    let current: fn() -> Option<String> = match source {
        "codex" => crate::codex::current_period,
        "claude" => crate::claude::current_period,
        "kimi" => crate::kimi::current_period,
        "cursor" => crate::cursor::current_period,
        "gemini" => crate::gemini::current_period,
        _ => return Err("未知的额度来源".into()),
    };
    read_login_history(path, source, range, latest_only, current)
}

fn read_login_history(
    path: &std::path::Path,
    source: &str,
    range: std::ops::Range<i64>,
    latest_only: bool,
    current: impl Fn() -> Option<String>,
) -> Result<Vec<AgentQuotaSnapshot>, String> {
    let Some(period) = current() else {
        return Ok(vec![]);
    };
    let mut rows = Vec::new();
    visit_history(path, |row| {
        if row.source != source
            || row.login_period.as_ref() != Some(&period)
            || !range.contains(&row.ts)
        {
            return;
        }
        if latest_only {
            if rows
                .first()
                .is_some_and(|last: &AgentQuotaSnapshot| last.ts >= row.ts)
            {
                return;
            }
            rows.clear();
        }
        rows.push(row);
    })?;
    if current().as_ref() != Some(&period) {
        return Ok(vec![]);
    }
    rows.sort_by_key(|row| row.ts);
    Ok(rows)
}

/// 总览只显示各来源最新快照。乱序补录不能覆盖较新的采样，同毫秒沿用文件首条。
pub(crate) fn latest_by_source(
    path: &std::path::Path,
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<AgentQuotaSnapshot>, String> {
    let periods = Periods::current();
    let mut latest = HashMap::<String, AgentQuotaSnapshot>::new();
    visit_history(path, |s| {
        if (from_ms..to_ms).contains(&s.ts)
            && periods.visible(&s)
            && latest.get(&s.source).is_none_or(|previous| s.ts > previous.ts)
        {
            latest.insert(s.source.clone(), s);
        }
    })?;
    let current = Periods::current();
    let mut rows: Vec<_> = latest.into_values().filter(|s| current.visible(s)).collect();
    rows.sort_by(|a, b| a.ts.cmp(&b.ts).then_with(|| a.source.cmp(&b.source)));
    Ok(rows)
}

/// 删除 Agent 额度快照历史。
pub fn clear_history() -> Result<(), String> {
    let append_lock = APPEND_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = append_lock
        .lock()
        .map_err(|_| "Agent 额度快照写入锁已中毒".to_string())?;
    let path = history_path()?;
    if path.exists() {
        fs::remove_file(path).map_err(|e| format!("删除 Agent 额度快照文件失败: {e}"))?;
    }
    if let Some(seen) = LAST_TS_BY_SOURCE.get() {
        seen.lock()
            .map_err(|_| "Agent 额度快照去重锁已中毒".to_string())?
            .clear();
    }
    Ok(())
}

/// 本地时区今日零点（毫秒）。
pub fn today_start_ms() -> i64 {
    Local::now()
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .and_then(|naive| Local.from_local_datetime(&naive).single())
        .map(|value| value.timestamp_millis())
        .unwrap_or_else(|| Local::now().timestamp_millis())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Timelike;

    fn sample(ts: i64, pct: f64, reset_at: Option<i64>) -> AgentQuotaSnapshot {
        AgentQuotaSnapshot {
            login_period: None,
            source: "unscoped-test".into(),
            ts,
            plan_type: Some("pro".into()),
            windows: vec![AgentQuotaWindow {
                key: "weekly".into(),
                used_pct: pct,
                reset_at,
            }],
            label: None,
            plan_name: None,
            balance: None,
            message: None,
            grok_monthly: None,
        }
    }

    #[test]
    fn history_filters_before_sorting_and_preserves_equal_timestamp_order() {
        let path = std::env::temp_dir().join(format!("agenthud-history-{}.jsonl", uuid::Uuid::new_v4()));
        let json = |ts, pct| serde_json::to_string(&sample(ts, pct, None)).unwrap();
        let mut data = format!("{}\n{}\n\ninvalid\n", json(3000, 1.), json(2000, 2.)).into_bytes();
        data.extend_from_slice(b"\xff\n");
        data.extend_from_slice(format!("{}\r\n{}\n{}", json(1000, 3.), json(4000, 4.), json(2000, 5.)).as_bytes());
        fs::write(&path, data).unwrap();
        let rows = collect_history(&path, |s| (2000..4000).contains(&s.ts)).unwrap();
        let tail = collect_history(&path, |s| s.ts > 3000).unwrap();
        let latest = latest_by_source(&path, 1000, 3000).unwrap();
        assert_eq!(latest, vec![sample(2000, 2., None)]);
        fs::remove_file(&path).unwrap();
        assert_eq!(rows.iter().map(|s| s.windows[0].used_pct).collect::<Vec<_>>(), [2., 5., 1.]);
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0].ts, 4000);
        assert!(collect_history(&path, |_| true).unwrap().is_empty());
    }

    #[test]
    fn codex_history_never_relabels_legacy_or_other_accounts() {
        let mut row = sample(1234, 45., None);
        row.source = "codex".into();
        let periods = Periods { codex: Some("active".into()), ..Default::default() };
        assert!(!periods.visible(&row));
        row.login_period = Some("other".into());
        assert!(!periods.visible(&row));
        row.login_period = Some("active".into());
        assert!(periods.visible(&row));
        assert!(!Periods::default().visible(&row));
    }

    #[test]
    fn providers_have_independent_periods_and_old_claude_records_still_decode() {
        let periods = Periods { claude: Some("a".into()), kimi: Some("b".into()), ..Default::default() };
        let mut row = sample(1200, 40., None);
        row.source = "kimi".into();
        assert!(!periods.visible(&row));
        row.login_period = Some("a".into());
        assert!(!periods.visible(&row));
        row.login_period = Some("b".into());
        assert!(periods.visible(&row));
        row.source = "claude".into();
        assert!(!periods.visible(&row));
        let old = serde_json::to_string(&row).unwrap().replace("login_period", "claude_period");
        assert_eq!(serde_json::from_str::<AgentQuotaSnapshot>(&old).unwrap(), row);
    }

    #[test]
    fn claude_history_requires_a_known_period_and_deduplicates_within_it() {
        let visible = |row: &AgentQuotaSnapshot, period: Option<&str>| {
            Periods { claude: period.map(str::to_owned), ..Default::default() }.visible(row)
        };
        let mut row = sample(1234, 60., Some(9000));
        assert!(visible(&row, None));
        row.source = "claude".into();
        let legacy = serde_json::to_string(&row).unwrap();
        assert!(!legacy.contains("login_period"));
        assert!(!visible(&row, None));
        assert!(!visible(&row, Some("new")));
        row.login_period = Some("new".into());
        assert!(!visible(&row, None));
        assert!(!visible(&row, Some("old")));
        assert!(visible(&row, Some("new")));
        assert!(!duplicate(&(1200, Some("old".into())), &row));
        assert!(duplicate(&(1200, Some("new".into())), &row));
        assert!(!duplicate(&(2200, Some("new".into())), &row));
        let encoded = serde_json::to_string(&row).unwrap();
        assert_eq!(serde_json::from_str::<AgentQuotaSnapshot>(&encoded).unwrap(), row);
    }

    #[test]
    fn snapshot_round_trip() {
        let value = sample(1_700_000_000_000, 12.5, Some(1_700_604_800_000));
        let json = serde_json::to_string(&value).unwrap();
        let parsed: AgentQuotaSnapshot = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, value);
    }

    #[test]
    fn today_start_is_at_midnight() {
        let start = today_start_ms();
        let local = Local.timestamp_millis_opt(start).single().unwrap();
        assert_eq!(local.hour(), 0);
        assert_eq!(local.minute(), 0);
        assert_eq!(local.second(), 0);
    }

    #[test]
    fn invalid_percentages_are_not_persisted() {
        let mut value = sample(1_700_000_000_000, -1.0, None);
        value.windows.push(AgentQuotaWindow {
            key: "hour5".into(),
            used_pct: 101.0,
            reset_at: None,
        });
        value.windows.push(AgentQuotaWindow {
            key: "weekly".into(),
            used_pct: 20.0,
            reset_at: None,
        });
        value
            .windows
            .retain(|window| is_valid_used_pct(window.used_pct));
        assert_eq!(value.windows.len(), 1);
        assert_eq!(value.windows[0].used_pct, 20.0);
    }

    #[test]
    fn same_second_is_deduplicated() {
        assert!(same_second(1_700_000_000_123, 1_700_000_000_999));
        assert!(!same_second(1_700_000_000_999, 1_700_000_001_000));
    }

    #[test]
    fn cleanup_removes_only_expired_snapshots() {
        let path = std::env::temp_dir().join(format!(
            "zbar-agent-history-test-{}-{}.jsonl",
            std::process::id(),
            // 线程名含 "::"（模块路径），Windows 文件名不允许冒号
            std::thread::current()
                .name()
                .unwrap_or("cleanup")
                .replace(':', "_")
        ));
        let expired = sample(
            Local::now().timestamp_millis() - RETENTION_MS - 1,
            10.0,
            None,
        );
        let current = sample(Local::now().timestamp_millis(), 20.0, None);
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

    fn cursor_sample(ts: i64, key: &str, pct: f64, reset_at: Option<i64>) -> AgentQuotaSnapshot {
        AgentQuotaSnapshot {
            login_period: None,
            source: "cursor".into(),
            ts,
            plan_type: Some("pro".into()),
            windows: vec![AgentQuotaWindow {
                key: key.into(),
                used_pct: pct,
                reset_at,
            }],
            label: None,
            plan_name: None,
            balance: None,
            message: None,
            grok_monthly: None,
        }
    }

    #[test]
    fn cursor_baseline_append_filters_persisted_windows_without_rewriting() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let day_start = 1_730_606_400_000;
        let reset_at = day_start + 30 * 86_400_000;
        let old_reset = reset_at + 86_400_000;
        let mut baseline =
            cursor_sample(day_start, "cursor_auto", 49.0, Some(reset_at));
        baseline.login_period = Some("login-a".into());
        baseline.windows.push(AgentQuotaWindow {
            key: "cursor_api".into(),
            used_pct: 48.0,
            reset_at: Some(reset_at),
        });

        let mut auto = cursor_sample(day_start + 900, "cursor_auto", 49.0, Some(reset_at));
        auto.login_period = Some("login-a".into());
        let mut old_api = cursor_sample(day_start + 100, "cursor_api", 7.0, Some(old_reset));
        old_api.login_period = Some("login-a".into());
        let mut other_login =
            cursor_sample(day_start + 200, "cursor_api", 7.0, Some(reset_at));
        other_login.login_period = Some("login-b".into());
        let mut other_source =
            cursor_sample(day_start + 300, "cursor_api", 7.0, Some(reset_at));
        other_source.login_period = Some("login-a".into());
        other_source.source = "codex".into();
        let existing = [auto, old_api, other_login, other_source];
        let before = existing
            .iter()
            .map(|row| serde_json::to_string(row).unwrap())
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        fs::write(&path, &before).unwrap();

        let mut seen = HashMap::new();
        seen.insert("cursor".to_string(), (day_start, Some("login-a".to_string())));
        assert!(duplicate(&seen["cursor"], &baseline));

        append_cursor_day_baseline_at(&path, &baseline, &mut seen).unwrap();

        let after = fs::read_to_string(&path).unwrap();
        assert!(after.starts_with(&before));
        let rows = after
            .lines()
            .map(|line| serde_json::from_str::<AgentQuotaSnapshot>(line).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(rows.len(), existing.len() + 1);
        assert_eq!(&rows[..existing.len()], &existing[..]);
        let appended = rows.last().unwrap();
        assert_eq!(appended.ts, day_start);
        assert_eq!(appended.login_period.as_deref(), Some("login-a"));
        assert_eq!(appended.source, "cursor");
        assert_eq!(
            appended.windows,
            vec![AgentQuotaWindow {
                key: "cursor_api".into(),
                used_pct: 48.0,
                reset_at: Some(reset_at),
            }]
        );

        append_cursor_day_baseline_at(&path, &baseline, &mut seen).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), after);
    }

    #[test]
    fn source_read_checks_ownership_twice_and_preserves_history_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let row = |ts, source: &str, login: &str, used| {
            let mut s = cursor_sample(ts, "pro", used, None);
            s.source = source.into();
            s.login_period = Some(login.into());
            s
        };
        let newer = row(20, "gemini", "a", 45.);
        let older = row(10, "gemini", "a", 10.);
        let lines = [
            newer.clone(),
            row(20, "gemini", "a", 95.),
            older.clone(),
            row(27, "cursor", "a", 70.),
            row(28, "gemini", "b", 80.),
            row(30, "gemini", "a", 90.),
        ]
        .map(|s| serde_json::to_string(&s).unwrap())
        .join("\n");
        fs::write(&path, lines).unwrap();
        let login = || Some("a".to_owned());
        let rows = read_login_history(&path, "gemini", 10..30, false, login).unwrap();
        assert_eq!(rows, [older, newer.clone(), row(20, "gemini", "a", 95.)]);
        assert_eq!(
            read_login_history(&path, "gemini", 10..30, true, login).unwrap(),
            [newer]
        );
        for latest in [false, true] {
            let first = std::cell::Cell::new(true);
            let switch = || Some(if first.replace(false) { "a" } else { "b" }.to_owned());
            assert!(read_login_history(&path, "gemini", 10..30, latest, switch)
                .unwrap()
                .is_empty());
            assert!(
                read_login_history(dir.path(), "gemini", 10..30, latest, || None)
                    .unwrap()
                    .is_empty()
            );
        }
        assert!(load_source(&path, "unknown", 10..30, true).is_err());
    }

    #[test]
    fn cursor_and_gemini_never_mix_legacy_readings_or_other_logins() {
        // Even an identical reset time cannot identify the current subscription.
        let periods = Periods { cursor: Some("current".into()), gemini: Some("gemini".into()), ..Default::default() };
        let mut row = cursor_sample(100, "cursor_auto", 65.02, Some(200));
        assert!(!periods.visible(&row));
        row.login_period = Some("older".into());
        assert!(!periods.visible(&row));
        row.login_period = Some("current".into());
        assert!(periods.visible(&row));
        row.source = "gemini".into();
        assert!(!periods.visible(&row));
        row.login_period = Some("gemini".into());
        assert!(periods.visible(&row));
        assert!(!Periods::default().visible(&row));
    }
}
