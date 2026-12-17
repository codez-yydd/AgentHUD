//! Multi-source request logs. Each row represents a model request, not an
//! entire agent turn. Sources are merged before global pagination; summaries
//! cover the full filter range. Other devices are fetched excluding this device.
//!
//! Speed is computed by Rust only. A rejected/missing sample stays null in the
//! UI. Completed ZCode events use token_speed::request_speed_at; uncertain
//! reasoning timing is a request average. Import-library rows with event
//! timestamps (Claude) go through token_speed::import_speed: a stream window
//! from first output to completion when both events exist, otherwise the
//! recorded duration keeps its source quality. DSH records a stream duration,
//! whereas Kimi/OpenCode/MiniMax durations describe requests. Duration-only
//! paths never subtract TTFT. Remote rows use the same recorded-duration validation.
//!
//! All speed samples require positive output and a window in [200ms, 1h].
//! Failed/nonterminal local requests never produce speed. Tool execution
//! between requests is excluded; model-generated tool arguments remain output.
//!
//! Token totals retain source-native columns: Claude/Kimi inputs exclude cache
//! reads/writes, while the other importers include cached input. Cache rates
//! and billing therefore use the original source. Missing databases are empty;
//! failing sources are reported without clearing the remaining results.
//!
//! Queries over the local lanes first trigger each source's own throttled
//! `import_incremental` (5s throttle lives inside each importer; failures are
//! logged and ignored). The query itself only reads the derived databases, so
//! without this trigger a just finished request would stay invisible to the
//! log page until the next background import round (up to ~30s later). zcode
//! rows are read straight from the main database and have no separate import
//! step; a query pinned to one remote device (device filter) skips the local
//! lane entirely and triggers no import.

use chrono::Datelike;
use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::PathBuf;

mod island_usage;

#[cfg(test)]
#[allow(dead_code)]
#[path = "../../crates/agenthud-core/tests/support/usage_reconciliation.rs"]
mod usage_reconciliation;

/// 全部来源（顺序即默认归并的稳定次序，同毫秒按此升序）。pub(crate)：
/// model_speed（速度页多源聚合）与本模块共用同一份来源清单。
pub(crate) const SOURCES: [&str; 9] = [
    "zcode",
    "codex",
    "claude",
    "kimi",
    "dsh",
    "opencode",
    "minimaxcode",
    "copilot",
    "gemini",
];

/// Only canonical sync names can arrive in remote records. Local CLI
/// registrations must not implicitly opt a source into remote aggregation.
pub(crate) fn is_remote_source(source: &str) -> bool {
    SOURCES.contains(&source) && crate::today_usage::sync_source(source) == Some(source)
}

/// 每页行数上下限与缺省（前端固定传 20；0 / 负数按缺省，超出按边界夹取）
const DEFAULT_PAGE_SIZE: i64 = 20;
const MIN_PAGE_SIZE: i64 = 10;
const MAX_PAGE_SIZE: i64 = 100;

/// 单源一次最多取多少行（深页保护：page=10000 时不该把单库整表读进内存）
const MAX_FETCH_ROWS: i64 = 5_000;

/// 模型筛选下拉的选项上限
const MAX_MODEL_OPTIONS: usize = 100;

/// 请求日志的一行（一次模型请求）。字段为 snake_case，与既有 usage 系契约一致。
#[derive(Debug, Clone, Serialize)]
pub struct RequestLogRow {
    /// 来源名："zcode" | "codex" | "claude" | "kimi" | "dsh" | "opencode" | "minimaxcode" | "copilot" | "gemini"
    pub source: String,
    /// 请求开始时间（毫秒时间戳）
    pub started_at: i64,
    pub model_id: String,
    pub provider_id: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    /// 缓存读 token（行输入侧口径，input_tokens 已含本项）
    pub cache_read_tokens: i64,
    /// 缓存写 token
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    /// 后端 computed_total_tokens 口径的总量
    pub total_tokens: i64,
    /// 按本机价格表逐行折算的花费（无价格模型为 0）
    pub cost_usd: f64,
    /// 同上 × 当前汇率
    pub cost_cny: f64,
    /// 会话 id（老库无该列 → None）
    pub session_id: Option<String>,
    /// 项目（能低成本拿到的来源才给，拿不到 None）
    pub project: Option<String>,
    /// 请求耗时（毫秒；来源库真实 duration_ms > 0 才给，无该列 / NULL / 0
    /// 一律 None——不做任何估算回退）
    pub duration_ms: Option<f64>,
    /// 首字延迟（毫秒；无该列或 <= 0 → None）
    pub ttft_ms: Option<f64>,
    /// 单笔输出速度（tok/s），由 token_speed 校验。
    pub speed_tps: Option<f64>,
    /// 速度口径质量标记（serde 序列化为 "generation" | "request_average"，
    /// 与前端 SpeedQuality 契约一致）：request_average = 请求平均近似，
    /// 界面带 ≈ 前缀；无速度为 None
    pub speed_quality: Option<crate::token_speed::SpeedQuality>,
    /// 本机 ZCode 工具轮的数据库首字估算，只用于请求日志展示。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_token_estimated_tps: Option<f64>,
    /// 远端行的设备 id（scope = "all" 时从服务端明细带回，供前端展示「设备」
    /// 归属）；本机行恒 None，序列化时省略该字段（与 DeviceInfo.record_count
    /// 同款 skip 风格，旧前端契约不受影响）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    /// 稳定行键（前端刷新动画的行身份，React key 直接使用）：同一行刷新前后
    /// 键不变，前端据此识别「新出现的行」与「位移的行」。本机行 =
    /// "{source}|{来源库行 id}"（id 列缺失的旧表回退 rowid；ZCode 主库 id 为
    /// TEXT、其余为 INTEGER，均按原值转字符串）；远端行 =
    /// "{source}|{device_id}|{local_rowid}"
    pub row_key: String,
    /// 请求状态（None 或 "completed" / "cancelled" / "error"；其它值一律按
    /// 未知归 None）；None 序列化时省略（旧前端契约不受影响）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// 错误码（最终失败码或最近一次重试码；来源库无该列 / NULL / 空串 → None）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// 请求之前的失败尝试次数（无该列的来源恒 0）
    pub retry_count: i64,
    /// 请求起点是推断值（true 时界面耗时 / 首字带 ≈；无该列恒 false）
    pub timing_estimated: bool,
    /// Codex 溯源日志在轮次开始时记录的请求模式。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
}

impl crate::Billable for RequestLogRow {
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
    fn cache_write_tokens(&self) -> i64 { self.cache_write_tokens }
    fn total_tokens(&self) -> i64 { self.total_tokens }
}

/// get_request_logs 的返回：范围内总条数 + 当前页明细 + 全范围汇总 + 失败来源
#[derive(Debug, Serialize)]
pub struct RequestLogsPage {
    pub total: i64,
    pub rows: Vec<RequestLogRow>,
    /// 当前筛选条件（来源 + 模型 + 时间范围）下的**全范围**汇总（非当前页）
    pub summary: RequestLogSummary,
    /// 本次查询**打开或查询失败**被跳过的来源名（库文件不存在不算——那是
    /// 未安装 / 未用过，属于正常的 0 条）。scope = "all" 时远端一路拉取失败 /
    /// 同步未启用 / 旧服务端 404 也计入，统一标识 "remote"。前端在 total > 0
    /// 时据此弱提示「数据可能不完整」（对齐总览页 partialFailures 惯例）。
    pub failed_sources: Vec<String>,
}

/// 当前筛选条件下的全范围汇总（指标卡用）。
///
/// 缓存命中率口径分源：`included` 源（zcode / codex / dsh / opencode /
/// minimaxcode）input_tokens 已含缓存读，分母 = Σinput；`separate` 源
/// （claude / kimi）缓存读写单独成列、不含在 input 内，分母 = Σinput +
/// Σcache_read + Σcache_write。分子统一为 Σcache_read。分母为 0 → None。
#[derive(Debug, Clone, Default, Serialize)]
pub struct RequestLogSummary {
    pub requests: i64,
    /// 全范围按模型分组折算后求和（无价格模型贡献 0）
    pub cost_usd: f64,
    /// 同上 × 当前汇率
    pub cost_cny: f64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
    /// 缓存命中率（0-1）；分母为 0 → None（前端显示「—」）
    pub cache_hit_rate: Option<f64>,
}

/// 使用趋势的单桶（托盘菜单「用量」页消费）。bucket 为本地时间刻度：
/// 小时桶 `YYYY-MM-DDTHH`、日桶 `YYYY-MM-DD`（与 query_source_trend 的 SQL
/// 同口径），前端据此补齐空桶、换算本地显示文案。
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct UsageTrendBucket {
    pub bucket: String,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub cost_cny: f64,
}

/// 托盘菜单「用量」页的一次取数结果：全范围汇总 + 趋势 + 读取失败的来源。
/// failed_sources 含「库打开/查询失败」的来源与远端查询失败（"remote"）；
/// 库不存在（未安装/未用过）不算。
#[derive(Debug, Clone, Default)]
pub struct UsageOverview {
    pub summary: RequestLogSummary,
    pub trend: Vec<UsageTrendBucket>,
    pub failed_sources: Vec<String>,
    pub codex_modes: CodexModeBreakdown,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexModeBreakdown {
    requests: i64,
    total_tokens: i64,
    modes: BTreeMap<String, crate::codex::ModeUsage>,
}

impl CodexModeBreakdown {
    fn add_mode(&mut self, tier: &str, requests: i64, total_tokens: i64) {
        if let Some(tier) = crate::codex_quota_analysis::normalized_tier(tier) {
            let entry = self.modes.entry(tier.to_owned()).or_default();
            entry.requests += requests;
            entry.total_tokens += total_tokens;
        }
    }
}

fn query_codex_modes(
    conn: &Connection, from_ms: i64, to_ms: i64,
) -> rusqlite::Result<CodexModeBreakdown> {
    let tokens = usage_token_sql(conn, "codex");
    let total_expr = &tokens.total;
    let tier = if crate::db::has_column(conn, "model_usage", "service_tier") {
        "service_tier"
    } else {
        "NULL"
    };
    let mut stmt = conn.prepare(&format!(
        "SELECT {tier}, COUNT(*), COALESCE(SUM({total_expr}), 0)
         FROM model_usage WHERE started_at >= ?1 AND started_at < ?2 GROUP BY {tier}",
    ))?;
    let groups = stmt.query_map(rusqlite::params![from_ms, to_ms], |row| {
        Ok((row.get::<_, Option<String>>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?))
    })?;
    let mut result = CodexModeBreakdown::default();
    for group in groups {
        let (tier, requests, total_tokens) = group?;
        result.requests += requests;
        result.total_tokens += total_tokens;
        if let Some(tier) = tier {
            result.add_mode(&tier, requests, total_tokens);
        }
    }
    Ok(result)
}

/// 单来源聚合的原始形态（区间内全部行；成本另按 by_model 分组折算）
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct SourceTotals {
    requests: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
    /// 按 model_id 分组的三项 token（成本折算的最小输入；不同模型单价不同，
    /// 必须逐组乘价再求和）
    by_model: Vec<ModelTokens>,
}

/// 按模型分组的 token 三项（成本折算用；Billable 载体）
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ModelTokens {
    model_id: String,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    total_tokens: i64,
    cache_write_tokens: i64,
    /// SQL 已按行回退/夹取后的计费权重；远端聚合或旧构造缺省时仍走共享
    /// `price_cost` 的既有合计口径。
    billing: Option<BillingWeights>,
}

impl SourceTotals {
    /// 逐项累加另一份聚合（远端分桶并入对应来源路用）。by_model 直接追加、
    /// 不合并同模型分组：成本折算是逐组乘价后求和（线性），命中率只看三项
    /// token 总和，同模型出现两组不影响结果。
    fn accumulate(&mut self, other: SourceTotals) {
        self.requests += other.requests;
        self.input_tokens += other.input_tokens;
        self.output_tokens += other.output_tokens;
        self.cache_read_tokens += other.cache_read_tokens;
        self.cache_write_tokens += other.cache_write_tokens;
        self.total_tokens += other.total_tokens;
        self.by_model.extend(other.by_model);
    }
}

impl crate::Billable for ModelTokens {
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
    fn total_tokens(&self) -> i64 { self.total_tokens }
    fn cache_write_tokens(&self) -> i64 { self.cache_write_tokens }
}

/// 模型筛选项（跨源合并同名模型后的计数）
#[derive(Debug, Serialize)]
pub struct RequestLogModelCount {
    pub model_id: String,
    pub count: i64,
}

/// 解析来源筛选：None / 空串 = 全部；未知来源报错（来源名是代码内常量，
/// 前端传错时应当立刻暴露而不是静默空列表）。
fn select_sources(agent: Option<&str>) -> Result<Vec<&'static str>, String> {
    match agent {
        None => Ok(SOURCES.to_vec()),
        Some(name) if name.is_empty() => Ok(SOURCES.to_vec()),
        Some(name) => SOURCES
            .iter()
            .copied()
            .find(|s| *s == name)
            .map(|s| vec![s])
            .ok_or_else(|| format!("未知的请求日志来源: {name}")),
    }
}

fn refresh_log_sources(sources: &[&str]) {
    for &source in sources {
        if let Some(import) = import_fn_for_source(source) {
            if let Err(e) = import() {
                eprintln!("[agenthud-request-logs] 来源 {source} 增量导入失败: {e}");
            }
        }
    }
}

/// 来源名 → 该来源的节流增量导入函数（`collect_request_logs` 读取本机各来源
/// 前按名分发一次）。查询本身只读派生库不触发导入，刚结束的请求要等后台
/// 导入线程（今日用量线程等）下一轮才入库；查询前先导入一次，日志页的刷新
/// 才能带出刚结束的请求。zcode 直接读主库、无独立导入路（返回 None）；
/// 其余来源各返回自己的 `import_incremental`（5 秒节流在各实现内部，
/// 失败由调用方记日志忽略，不影响查询）。
pub(crate) fn import_fn_for_source(source: &str) -> Option<fn() -> Result<(), String>> {
    match source {
        "claude" => Some(crate::claude::import_incremental),
        "codex" => Some(crate::codex::import_incremental),
        "dsh" => Some(crate::dsh::import_incremental),
        "kimi" => Some(crate::kimi::import_incremental),
        "minimaxcode" => Some(crate::minimaxcode::import_incremental),
        "opencode" => Some(crate::opencode::import_incremental),
        "gemini" => Some(crate::gemini_usage::import_incremental),
        "copilot" => Some(crate::copilot::import_incremental),
        _ => None,
    }
}

/// 打开来源库（只做 SELECT，绝不建表 / 迁移）：
/// - 库文件不存在（未安装 / 未用过）→ `Ok(None)`，按 0 条处理而不是错误；
/// - 其余打开失败按错误上报（调用方记日志并跳过该源）。
///
/// pub(crate)：model_speed 复用本函数打开导入库（zcode 分支它不用——那边
/// 沿用 open_main_db_readonly_uri 的 URI 只读打开，见 model_speed 模块头）。
pub(crate) fn open_source(source: &str) -> Result<Option<Connection>, String> {
    if source == "zcode" {
        // 主库路径解析失败（未找到 ZCode 数据库）按 0 条：未安装场景
        let Ok(path) = crate::db::db_path() else {
            return Ok(None);
        };
        let conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("打开 ZCode 主库失败: {e}"))?;
        conn.busy_timeout(std::time::Duration::from_secs(3))
            .map_err(|e| format!("设置 busy_timeout 失败: {e}"))?;
        return Ok(Some(conn));
    }
    let path = source_db_path(source)?;
    if !path.exists() {
        return Ok(None);
    }
    let conn =
        Connection::open(&path).map_err(|e| format!("打开 {source} 导入库失败: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|e| format!("设置 busy_timeout 失败: {e}"))?;
    Ok(Some(conn))
}

/// 来源名 → 导入库路径（各模块的路径函数已 pub(crate) 化，不复制路径逻辑）。
fn source_db_path(source: &str) -> Result<PathBuf, String> {
    match source {
        "codex" => crate::codex::codex_db_path(),
        "claude" => crate::claude::claude_db_path(),
        "kimi" => crate::kimi::kimi_db_path(),
        "dsh" => crate::dsh::dsh_db_path(),
        "opencode" => crate::opencode::opencode_db_path(),
        "gemini" => crate::gemini_usage::path(),
        "copilot" => crate::copilot::path(),
        "minimaxcode" => crate::minimaxcode::minimaxcode_db_path(),
        other => Err(format!("未知的请求日志来源: {other}")),
    }
}

/// 表是否存在（表名都是代码内常量，无注入风险）
fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
        [name],
        |row| row.get::<_, i64>(0),
    )
    .map(|count| count > 0)
    .unwrap_or(false)
}

/// 项目取值表达式：project_key 优先、cwd 兜底（两列都缺 → None）。
/// prefix 用于 session_meta 相关子查询里的列限定（"sm."）。
fn combine_project(has_key: bool, has_cwd: bool, prefix: &str) -> Option<String> {
    match (has_key, has_cwd) {
        (true, true) => Some(format!(
            "COALESCE(NULLIF({prefix}project_key,''), NULLIF({prefix}cwd,''))"
        )),
        (true, false) => Some(format!("NULLIF({prefix}project_key,'')")),
        (false, true) => Some(format!("NULLIF({prefix}cwd,'')")),
        (false, false) => None,
    }
}

/// 行内项目列（claude / dsh / opencode / minimaxcode）
fn row_project_expr(conn: &Connection) -> Option<String> {
    combine_project(
        crate::db::has_column(conn, "model_usage", "project_key"),
        crate::db::has_column(conn, "model_usage", "cwd"),
        "",
    )
}

/// 会话元表项目列（codex / kimi：session_id → project_key / cwd）。
/// 用相关子查询而不是 JOIN：不产生行膨胀，且无该会话时自然为 NULL。
fn session_meta_project_expr(conn: &Connection) -> Option<String> {
    if !table_exists(conn, "session_meta") {
        return None;
    }
    let inner = combine_project(
        crate::db::has_column(conn, "session_meta", "project_key"),
        crate::db::has_column(conn, "session_meta", "cwd"),
        "sm.",
    )?;
    Some(format!(
        "(SELECT {inner} FROM session_meta sm WHERE sm.session_id = model_usage.session_id)"
    ))
}

/// 项目维度取值表达式（拿不到选 NULL，见模块头说明）
fn project_expr(conn: &Connection, source: &str) -> Option<String> {
    match source {
        "codex" | "kimi" => session_meta_project_expr(conn),
        "claude" | "dsh" | "opencode" | "minimaxcode" | "copilot" | "gemini" => row_project_expr(conn),
        // zcode：主库无项目列，归属在 zcode_sessions 派生库（不做跨库解析）
        _ => None,
    }
}

/// 耗时取值表达式：只听来源库的**真实** `duration_ms`（列存在且 > 0 才给，
/// 否则 NULL）。没有该列（如 codex）或值为 NULL / 0 的来源按无耗时下发，
/// 不做任何估算回退。
fn duration_expr(conn: &Connection) -> String {
    if crate::db::has_column(conn, "model_usage", "duration_ms") {
        "CASE WHEN COALESCE(duration_ms,0) > 0 THEN duration_ms END".to_string()
    } else {
        "NULL".to_string()
    }
}

/// 按库实际结构拼 SELECT 列表（列序与 `row_to_log` 的读取下标严格一致）。
/// 动态性只来自 `has_column` 探测，列名全部是代码内常量，无注入风险。
fn select_list(conn: &Connection, source: &str) -> String {
    let session = if crate::db::has_column(conn, "model_usage", "session_id") {
        "session_id"
    } else {
        "NULL"
    };
    let duration = duration_expr(conn);
    let ttft = if crate::db::has_column(conn, "model_usage", "time_to_first_token_ms") {
        "CASE WHEN time_to_first_token_ms > 0 THEN time_to_first_token_ms END"
    } else {
        "NULL"
    };
    // 行级速度原料（绝对事件时刻；缺失列按 NULL，正负 / 时序校验交给
    // token_speed 行级判定，SQL 侧不做过滤）
    let first_token = crate::db::zcode_first_token_expr(conn);
    let raw_first_token = if source == "zcode" && crate::db::has_column(conn, "model_usage", "first_token_at") {
        "first_token_at"
    } else {
        "NULL"
    };
    let completed = if crate::db::has_column(conn, "model_usage", "completed_at") {
        "completed_at"
    } else {
        "NULL"
    };
    let status = if crate::db::has_column(conn, "model_usage", "status") { "status" } else { "NULL" };
    let project = project_expr(conn, source).unwrap_or_else(|| "NULL".into());
    // 行键原料（下标 17）：本机行的稳定键取来源库行 id。所有来源都有
    // id 列（ZCode 主库为 TEXT、其余为 INTEGER）；个别无 id 列的旧形态（单测
    // 内存表）按既有「按库实际结构降级」风格回退 SQLite 隐式 rowid。id 理论
    // 上可为 NULL，COALESCE 到 rowid 兜底
    let row_key = local_log_id_expr(conn);
    // 状态扩展列（下标 18~20，按列探测）：error_code / retry_count /
    // timing_estimated。ZCode 主库前两列本来就有；Claude / Codex 导入库由导入
    // 器建列并回填（ensure_timing_columns）；其它来源 / 旧表降级 NULL / 0，不报错
    let error_code = if crate::db::has_column(conn, "model_usage", "error_code") {
        "error_code"
    } else {
        "NULL"
    };
    let retry_count = if crate::db::has_column(conn, "model_usage", "retry_count") {
        "COALESCE(retry_count, 0)"
    } else {
        "0"
    };
    let timing_estimated = if crate::db::has_column(conn, "model_usage", "timing_estimated") {
        "timing_estimated"
    } else {
        "NULL"
    };
    let service_tier = if source == "codex" && crate::db::has_column(conn, "model_usage", "service_tier") {
        "service_tier"
    } else {
        "NULL"
    };
    format!(
        "started_at, COALESCE(model_id,''), COALESCE(provider_id,''), \
         COALESCE(input_tokens,0), COALESCE(output_tokens,0), \
         COALESCE(cache_read_input_tokens,0), COALESCE(cache_creation_input_tokens,0), \
         COALESCE(reasoning_tokens,0), COALESCE(computed_total_tokens,0), \
         {session}, {project}, {duration}, {ttft}, {first_token}, {completed}, {status}, {raw_first_token}, {row_key}, \
         {error_code}, {retry_count}, {timing_estimated}, {service_tier}"
    )
}

fn local_log_id_expr(conn: &Connection) -> &'static str {
    if crate::db::has_column(conn, "model_usage", "id") {
        "COALESCE(id, rowid)"
    } else {
        "rowid"
    }
}

/// Read one request and keep backend validation authoritative for the UI.
fn row_to_log(row: &rusqlite::Row<'_>, source: &str) -> rusqlite::Result<RequestLogRow> {
    use crate::token_speed::{
        duration_quality, import_speed, is_completed_status, request_speed_at, ImportTiming,
        RequestTiming, SpeedQuality,
    };

    let started_at: i64 = row.get(0)?;
    let model_id: String = row.get(1)?;
    let output_tokens: i64 = row.get(4)?;
    let reasoning_tokens: i64 = row.get(7)?;
    let duration_ms: Option<f64> = row.get(11)?;
    // 事件时刻（下标 13 / 14，两个分支共用）：zcode 走 RequestTiming 校验，
    // 导入库走 import_speed 流式判定；无该列的来源 SQL 侧已给 NULL → None，
    // 行为与旧版一致
    let first_token_at: Option<i64> = row.get(13)?;
    let completed_at: Option<i64> = row.get(14)?;
    let status: Option<String> = row.get(15)?;
    let (speed, first_token_estimated_tps) = if !is_completed_status(status.as_deref()) {
        (None, None)
    } else if source != "zcode" {
        // 导入库行（Claude 等由导入器取证计时的来源）：事件时刻齐全按
        // 「首个输出 → 结束」流式窗口，缺任一时刻退回 duration_ms 的来源
        // 口径（token_speed::import_speed 与 model_speed / db::fill_duration_
        // metrics 三处同口径）。导入库是已落库的历史行，observed 传 0 不做
        // 未来拒绝（与下方 zcode 分支的 now 校验不同）
        let speed = import_speed(&ImportTiming {
            output_tokens,
            row_at: started_at,
            first_token_at,
            completed_at,
            duration_ms,
            fallback_quality: duration_quality(source),
            observed_at_ms: 0,
            // 外层 is_completed_status 已过滤完成态（速度判定入口）
            completed: true,
        });
        (speed, None)
    } else {
        let timing = RequestTiming {
            output_tokens,
            started_at: Some(started_at),
            first_token_at,
            completed_at,
            duration_ms: duration_ms.map(|value| value as i64),
            ..Default::default()
        };
        let now = chrono::Utc::now().timestamp_millis();
        let speed = request_speed_at(&timing, now);
        // Keep the database timestamp as a display-only estimate after the shared
        // validator has selected the request-average fallback.
        let estimate = if speed.as_ref().is_some_and(|s| s.quality == SpeedQuality::RequestAverage) {
            let raw_first_token: Option<i64> = row.get(16)?;
            raw_first_token.and_then(|first| {
                let estimate = RequestTiming {
                    first_token_at: Some(first),
                    ..timing
                };
                request_speed_at(&estimate, now).map(|s| s.value)
            })
        } else {
            None
        };
        (speed, estimate)
    };
    // 行键（下标 17，与 select_list 末列严格对应）：本机行 = "{source}|{行 id}"。
    // id 在 ZCode 主库是 TEXT、其余来源是 INTEGER，按 Value 动态读再原值转字符串
    let row_key = match row.get::<_, rusqlite::types::Value>(17)? {
        rusqlite::types::Value::Integer(id) => format!("{source}|{id}"),
        rusqlite::types::Value::Text(id) => format!("{source}|{id}"),
        // COALESCE(id, rowid) 恒非空，此分支纯防御：回退 started_at 保证键非空
        _ => format!("{source}|{started_at}"),
    };
    // 状态扩展列（下标 18~20）：下发时只认 completed / cancelled / error，
    // 其它值（含 ZCode 历史上的 "success"）一律按未知归 None；速度判定仍用
    // 上面读取的原始 status（is_completed_status 语义不变）
    let status = normalize_status(status.as_deref());
    let error_code: Option<String> = row.get(18)?;
    let retry_count: i64 = row.get(19)?;
    let timing_estimated = matches!(row.get::<_, Option<i64>>(20)?, Some(flag) if flag != 0);
    let raw_tier: Option<String> = row.get(21)?;
    Ok(RequestLogRow {
        source: source.to_string(),
        started_at,
        model_id,
        provider_id: row.get(2)?,
        input_tokens: row.get(3)?,
        output_tokens,
        cache_read_tokens: row.get(5)?,
        cache_write_tokens: row.get(6)?,
        reasoning_tokens,
        total_tokens: row.get(8)?,
        cost_usd: 0.0,
        cost_cny: 0.0,
        session_id: row.get(9)?,
        project: row.get(10)?,
        duration_ms,
        ttft_ms: row.get(12)?,
        speed_tps: speed.as_ref().map(|snapshot| snapshot.value),
        speed_quality: speed.map(|snapshot| snapshot.quality),
        first_token_estimated_tps,
        device: None,
        row_key,
        status,
        // 空串防御性归 None（有列无值的旧行）
        error_code: error_code.filter(|code| !code.is_empty()),
        retry_count,
        timing_estimated,
        service_tier: raw_tier.as_deref().and_then(crate::codex_quota_analysis::normalized_tier).map(str::to_owned),
    })
}

/// 状态下发归一：None 或白名单 completed / cancelled / error，其余按未知 None
fn normalize_status(status: Option<&str>) -> Option<String> {
    match status {
        Some("completed") | Some("cancelled") | Some("error") => status.map(str::to_string),
        _ => None,
    }
}

/// 时间区间 + 可选模型筛选的 WHERE（`?3` 传 NULL 表示不筛模型）
const WHERE_LOG: &str =
    "WHERE started_at >= ?1 AND started_at < ?2 AND (?3 IS NULL OR model_id = ?3)";

/// 缓存命中率的分母口径：`separate` 源（claude / kimi）的 input_tokens **不含**
/// 缓存读（缓存读写单独成列），分母 = 输入 + 缓存读 + 缓存写；其余 `included`
/// 源（zcode / codex / dsh / opencode / minimaxcode）输入已含缓存读，分母 =
/// 输入。分子统一为缓存读（见模块头）。
fn cache_denominator(source: &str, totals: &SourceTotals) -> i64 {
    if matches!(source, "claude" | "kimi") {
        totals
            .input_tokens
            .saturating_add(totals.cache_read_tokens)
            .saturating_add(totals.cache_write_tokens)
    } else {
        totals.input_tokens
    }
}

/// 本机来源的缓存命中分子 / 分母：分子统一为 cache_read，分母按来源
/// 口径分源累计（included / separate 不混算），分母为 0 → 全部 None。
fn cache_counts(totals: &[(&str, SourceTotals)]) -> (i64, i64) {
    let mut numerator = 0i64;
    let mut denominator = 0i64;
    for (source, item) in totals {
        numerator += item.cache_read_tokens;
        denominator += cache_denominator(source, item);
    }
    (numerator, denominator)
}

/// 逐源聚合结果合并成汇总指标：请求数 / 各项 token 和直接相加；成本按
/// `by_model` 分组逐模型乘价再求和（复用 cost_for，无价格模型贡献 0）；
/// 命中率按来源口径逐个累计（分子分母分源累计，避免 included / separate
/// 混算），分母为 0 → None。
fn merge_summaries(
    totals: &[(&str, SourceTotals)],
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
    fx: f64,
) -> RequestLogSummary {
    let mut summary = RequestLogSummary::default();
    for (source, item) in totals {
        summary.requests += item.requests;
        summary.input_tokens += item.input_tokens;
        summary.output_tokens += item.output_tokens;
        summary.cache_read_tokens += item.cache_read_tokens;
        summary.cache_write_tokens += item.cache_write_tokens;
        summary.total_tokens += item.total_tokens;
        for group in &item.by_model {
            summary.cost_usd += match group.billing {
                Some(weights) => lookup_model_price(&group.model_id, pricing)
                    .map(|price| {
                        price_cost_from_billing_weights(
                            crate::pricing::source_is_separate(source),
                            price,
                            weights,
                        )
                    })
                    .unwrap_or(0.0),
                None => crate::cost_for_source(group, pricing, source),
            };
        }
    }
    let (hit_numerator, hit_denominator) = cache_counts(totals);
    summary.cost_cny = summary.cost_usd * fx;
    summary.cache_hit_rate = (hit_denominator > 0)
        .then(|| hit_numerator as f64 / hit_denominator as f64);
    summary
}

/// 2 月 29 日在公历中最多隔 8 年才出现一次，倒查年份必须有界。
const LEGACY_DAY_YEAR_LOOKBACK: i32 = 8;

/// 旧版小时标签：严格两位小时 + `:00`，仅接受 00..23。
fn parse_legacy_hour(label: &str) -> Option<u32> {
    let bytes = label.as_bytes();
    if bytes.len() != 5
        || bytes[2] != b':'
        || bytes[3] != b'0'
        || bytes[4] != b'0'
        || !bytes[0].is_ascii_digit()
        || !bytes[1].is_ascii_digit()
    {
        return None;
    }
    let hour = u32::from(bytes[0] - b'0') * 10 + u32::from(bytes[1] - b'0');
    (hour <= 23).then_some(hour)
}

/// 旧版日标签：严格 `MM-DD`，月 / 日的真实存在性由具体年份校验。
fn parse_legacy_month_day(label: &str) -> Option<(u32, u32)> {
    let bytes = label.as_bytes();
    if bytes.len() != 5
        || bytes[2] != b'-'
        || !bytes[0].is_ascii_digit()
        || !bytes[1].is_ascii_digit()
        || !bytes[3].is_ascii_digit()
        || !bytes[4].is_ascii_digit()
    {
        return None;
    }
    let month = u32::from(bytes[0] - b'0') * 10 + u32::from(bytes[1] - b'0');
    let day = u32::from(bytes[3] - b'0') * 10 + u32::from(bytes[4] - b'0');
    ((1..=12).contains(&month) && (1..=31).contains(&day)).then_some((month, day))
}

/// 局部时间窗内是否真的出现过指定的本地日期 / 小时。按真实时间轴
/// 分钟级探测（补最后一个覆盖毫秒），用于处理交错重复小时与半小时间隔；
/// 调用方只在窗口起点晚于该小时首次出现时进入这里，窗口受标签当天跨度约束。
fn hour_occurs_in_window<F>(
    date: chrono::NaiveDate,
    hour: u32,
    from_ms: i64,
    to_ms: i64,
    mut local_at: F,
) -> bool
where
    F: FnMut(i64) -> Option<(chrono::NaiveDate, u32)>,
{
    if from_ms >= to_ms {
        return false;
    }
    let Some(last_ms) = to_ms.checked_sub(1) else {
        return false;
    };
    let mut probe = from_ms;
    loop {
        if local_at(probe) == Some((date, hour)) {
            return true;
        }
        if probe >= last_ms {
            return false;
        }
        probe = probe.saturating_add(60_000).min(last_ms);
    }
}

/// 远端趋势标签 → 本机使用的完整桶键。新版服务端回桶起点的 epoch 秒/毫秒
/// 或严格带时区 ISO，直接按本地时区格式化（不按查询片段过滤）；旧版回
/// `HH:00`（当天小时）或 `MM-DD`（自然日）：
/// - 小时：按 `[from, to)` 最后覆盖的本地日期推断，只接受区间实际覆盖且
///   真实存在的小时（含重复小时 / 半小时间隔里的部分小时）；
/// - 日：推断与 `[from, to)` 有交集的真实本地自然日，跨年优先较晚年份。
fn remote_bucket_key(
    label: &str,
    bucket: &str,
    from_ms: i64,
    to_ms: i64,
) -> Option<String> {
    use chrono::Timelike as _;
    // 新版服务端直接回桶起点的 epoch 秒/毫秒或严格带时区 ISO；绝对时间
    // 不按查询窗口预筛，按本地时区格式化成趋势 key。旧服务端回
    // "HH:00" / "MM-DD"，走下面的兼容分支。
    if let Some(ms) = crate::remote_time::parse_remote_absolute_ms(label) {
        let dt = crate::local_day::local_naive_at(ms)?;
        return Some(if bucket == "hour" {
            dt.format("%Y-%m-%dT%H").to_string()
        } else {
            dt.format("%Y-%m-%d").to_string()
        });
    }
    if to_ms <= from_ms {
        return None;
    }
    let from_dt = crate::local_day::local_naive_at(from_ms)?;
    let last_dt = crate::local_day::local_naive_at(to_ms.checked_sub(1)?)?;
    if bucket == "hour" {
        let hour = parse_legacy_hour(label)?;
        let date = last_dt.date();
        let start = earliest_local_hour_start(date, hour)?;
        if start >= to_ms {
            return None;
        }
        let key = format!("{}T{hour:02}", date.format("%Y-%m-%d"));
        if from_ms <= start {
            return Some(key);
        }
        return hour_occurs_in_window(date, hour, from_ms, to_ms, |ms| {
            crate::local_day::local_naive_at(ms).map(|dt| (dt.date(), dt.hour()))
        })
        .then_some(key);
    }
    let (month, day) = parse_legacy_month_day(label)?;
    let last_date = last_dt.date();
    let mut year = last_date.year();
    if (month, day) > (last_date.month(), last_date.day()) {
        year = year.checked_sub(1)?;
    }
    for _ in 0..=LEGACY_DAY_YEAR_LOOKBACK {
        if year < from_dt.year() {
            break;
        }
        let Some(date) = chrono::NaiveDate::from_ymd_opt(year, month, day) else {
            year = year.checked_sub(1)?;
            continue;
        };
        let start = crate::today_usage::local_day_start_on_date(date);
        let end = date
            .succ_opt()
            .and_then(crate::today_usage::local_day_start_on_or_after_date);
        if let (Some(start), Some(end)) = (start, end) {
            if start < to_ms && from_ms < end {
                return Some(format!("{year}-{month:02}-{day:02}"));
            }
            if end <= from_ms {
                return None;
            }
        }
        year = year.checked_sub(1)?;
    }
    None
}

/// 远端单次查询上限与「全部」档最大分片数。
const REMOTE_USAGE_MAX_WINDOW_MS: i64 = 120 * 86_400_000;
const REMOTE_USAGE_MAX_CHUNKS: usize = 17;

/// 指定远端设备筛选归一：None / 空串 / 纯空白 = 未选择具体设备。
fn normalized_remote_device(device: Option<&str>) -> Option<&str> {
    device.map(str::trim).filter(|id| !id.is_empty())
}

/// 同步基础可用（已启用且有 token）；具体设备查询不依赖本机 device_id。
fn ensure_remote_sync_usable(cfg: &crate::sync::SyncConfig) -> Result<(), String> {
    if !cfg.enabled || cfg.device_token.is_empty() {
        return Err("同步未启用或未注册设备".into());
    }
    Ok(())
}

/// 全部设备查询必须能可靠排除本机；复用 today_usage 的同一口径，缺/空白
/// 本机 ID 时拒绝发起远端请求，避免把本机已上传副本重复计入。
fn validated_remote_exclusion(cfg: &crate::sync::SyncConfig) -> Result<&str, String> {
    ensure_remote_sync_usable(cfg)?;
    crate::today_usage::remote_usage_exclusion(
        cfg.enabled,
        &cfg.device_token,
        &cfg.device_id,
    )
    .ok_or_else(|| "同步未注册设备".into())
}

/// 按口径构造请求：具体设备只校验同步基础可用并只带 devices；全部设备
/// 必须能排除本机并带 exclude_device。调用方使用同一份已校验 cfg 发请求。
fn remote_records_request_for_scope(
    cfg: &crate::sync::SyncConfig,
    sources: &[&'static str],
    from_ms: i64,
    to_ms: i64,
    model: Option<&str>,
    limit: i64,
    device: Option<&str>,
) -> Result<crate::sync::RemoteUsageRecordsRequest, String> {
    let device = normalized_remote_device(device);
    let local_device_id = match device {
        Some(_) => {
            ensure_remote_sync_usable(cfg)?;
            ""
        }
        None => validated_remote_exclusion(cfg)?,
    };
    Ok(remote_records_request(
        sources,
        from_ms,
        to_ms,
        model,
        limit,
        device,
        local_device_id,
    ))
}

/// 远端用量查询分片：from > 0 时从 from 向后推，否则从 to 向 0 回退。
/// 分片边界使用饱和运算，避免极值时间溢出；只生成有效的半开窗口。
fn remote_usage_windows(from_ms: i64, to_ms: i64) -> Vec<(i64, i64)> {
    let mut windows = Vec::new();
    if from_ms > 0 {
        let mut start = from_ms;
        while start < to_ms && windows.len() < REMOTE_USAGE_MAX_CHUNKS {
            let end = start
                .saturating_add(REMOTE_USAGE_MAX_WINDOW_MS)
                .min(to_ms);
            if end <= start {
                break;
            }
            windows.push((start, end));
            start = end;
        }
    } else if to_ms > 0 {
        let mut end = to_ms;
        for _ in 0..REMOTE_USAGE_MAX_CHUNKS {
            let start = end.saturating_sub(REMOTE_USAGE_MAX_WINDOW_MS).max(0);
            if start >= end {
                break;
            }
            windows.push((start, end));
            if start == 0 {
                break;
            }
            end = start;
        }
    }
    windows
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UsageDeviceScope<'a> {
    All,
    Local,
    Remote(&'a str),
}

/// 合并所选同步设备的用量：summary 累加 overall；成本按 by_model
/// 逐模型乘价；命中率分子分母按来源口径累计。服务端单次查询有 400 天
/// 上限，「全部」档按 120 天从近到远分片；小时桶按本地时间合并。
fn merge_remote_usage(
    summary: &mut RequestLogSummary,
    codex_modes: &mut CodexModeBreakdown,
    trend: &mut BTreeMap<String, UsageTrendBucket>,
    hit_numerator: &mut i64,
    hit_denominator: &mut i64,
    from_ms: i64,
    to_ms: i64,
    bucket: &str,
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
    failed_sources: &mut Vec<String>,
    scope: UsageDeviceScope<'_>,
) {
    if scope == UsageDeviceScope::Local {
        return;
    }
    let cfg = match crate::sync::load_sync_config() {
        Ok(cfg) => cfg,
        Err(_) => {
            failed_sources.push("remote".to_string());
            return;
        }
    };
    merge_remote_usage_with_fetch(
        summary,
        codex_modes,
        trend,
        hit_numerator,
        hit_denominator,
        from_ms,
        to_ms,
        bucket,
        pricing,
        failed_sources,
        &cfg,
        scope,
        |req, cfg| crate::sync::fetch_hud_remote_usage_with_config(req, cfg),
    );
}

#[allow(clippy::too_many_arguments)]
fn merge_remote_usage_with_fetch<F>(
    summary: &mut RequestLogSummary,
    codex_modes: &mut CodexModeBreakdown,
    trend: &mut BTreeMap<String, UsageTrendBucket>,
    hit_numerator: &mut i64,
    hit_denominator: &mut i64,
    from_ms: i64,
    to_ms: i64,
    bucket: &str,
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
    failed_sources: &mut Vec<String>,
    cfg: &crate::sync::SyncConfig,
    scope: UsageDeviceScope<'_>,
    mut fetch: F,
) where
    F: FnMut(
        crate::sync::RemoteUsageRequest,
        &crate::sync::SyncConfig,
    ) -> Result<crate::sync::RemoteUsage, String>,
{
    if scope == UsageDeviceScope::Local {
        return;
    }
    if !cfg.enabled || cfg.device_token.is_empty() {
        if matches!(scope, UsageDeviceScope::Remote(_)) {
            failed_sources.push("remote".to_string());
        }
        return;
    }
    let (exclude_device, devices) = match scope {
        UsageDeviceScope::Local => return,
        UsageDeviceScope::All => {
            let Some(exclude_device) = crate::today_usage::remote_usage_exclusion(
                cfg.enabled, &cfg.device_token, &cfg.device_id,
            ) else {
                failed_sources.push("remote".to_string());
                return;
            };
            (exclude_device, "")
        }
        UsageDeviceScope::Remote(device) => ("", device),
    };
    // UTC 小时桶裁剪后归入本机日期。每片低于服务端 3000 桶上限。
    let windows = remote_usage_windows(from_ms, to_ms);
    let mut empty_windows = 0;

    for (from, to) in windows {
        let request = crate::sync::RemoteUsageRequest {
            from_ms: from,
            to_ms: to,
            bucket: "hour".to_string(),
            exclude_device: exclude_device.to_string(),
            devices: devices.to_string(),
            source: String::new(),
        };
        let remote = match fetch(request, cfg) {
            Ok(remote) => remote,
            Err(e) => {
                eprintln!("[agenthud-request-logs] 远端用量查询失败，已跳过: {e}");
                failed_sources.push("remote".to_string());
                break;
            }
        };
        if !remote.overall.incomplete
            && remote.overall.requests == 0
            && remote.overall.total_tokens == 0
            && remote.by_model.is_empty()
        {
            empty_windows += 1;
            if from_ms == 0 && empty_windows >= 4 {
                break;
            }
            continue;
        }
        empty_windows = 0;

        summary.requests += remote.overall.requests;
        summary.input_tokens += remote.overall.input_tokens;
        summary.output_tokens += remote.overall.output_tokens;
        summary.cache_read_tokens += remote.overall.cache_read_tokens;
        summary.cache_write_tokens += remote.overall.cache_write_tokens;
        summary.total_tokens += remote.overall.total_tokens;
        if let Some(modes) = &remote.codex_modes {
            for (tier, usage) in modes {
                codex_modes.add_mode(tier, usage.requests, usage.total_tokens);
            }
        }
        for model in &remote.by_model {
            let source = if model.source.is_empty() {
                "zcode"
            } else {
                model.source.as_str()
            };
            if source == "codex" {
                codex_modes.requests += model.requests;
                codex_modes.total_tokens += model.total_tokens;
            }
            let tokens = ModelTokens {
                model_id: model.model_id.clone(),
                input_tokens: model.input_tokens,
                output_tokens: model.output_tokens,
                cache_read_tokens: model.cache_read_tokens,
                cache_write_tokens: model.cache_write_tokens,
                total_tokens: model.total_tokens,
                billing: None,
            };
            summary.cost_usd += crate::cost_for_source(&tokens, pricing, source);
            *hit_numerator += model.cache_read_tokens;
            *hit_denominator += cache_denominator(
                source,
                &SourceTotals {
                    input_tokens: model.input_tokens,
                    cache_read_tokens: model.cache_read_tokens,
                    cache_write_tokens: model.cache_write_tokens,
                    ..Default::default()
                },
            );
        }

        let mut chart_rows = Vec::new();
        let mut trend_totals = (0i64, 0i64);
        for item in remote.trend {
            let key = crate::remote_time::parse_remote_absolute_ms(&item.label)
                .filter(|ms| *ms < to && ms.saturating_add(3_600_000) > from)
                .and_then(|ms| crate::local_day::local_naive_at(ms.max(from)))
                .map(|dt| {
                    dt.format(if bucket == "hour" { "%Y-%m-%dT%H" } else { "%Y-%m-%d" })
                        .to_string()
                })
                .or_else(|| {
                    if bucket == "hour" && parse_legacy_hour(&item.label).is_some() {
                        remote_bucket_key(&item.label, "hour", from, to)
                    } else {
                        None
                    }
                });
            let Some(key) = key else { continue; };
            let requests = if item.requests != 0 {
                item.requests
            } else {
                item.by_model.iter().map(|model| model.requests).sum()
            };
            let tokens = if item.total_tokens != 0 {
                item.total_tokens
            } else {
                item.by_model.iter().map(|model| model.total_tokens).sum()
            };
            trend_totals.0 = trend_totals.0.saturating_add(requests);
            trend_totals.1 = trend_totals.1.saturating_add(tokens);
            chart_rows.push((key, requests, tokens, item.by_model));
        }
        if !remote.overall.incomplete && trend_totals != (remote.overall.requests, remote.overall.total_tokens) {
            failed_sources.push("remote_trend".into());
            continue;
        }
        for (key, requests, tokens, models) in chart_rows {
            let entry = trend.entry(key.clone()).or_insert_with(|| UsageTrendBucket {
                bucket: key,
                ..Default::default()
            });
            entry.requests += requests;
            entry.total_tokens += tokens;
            for model in &models {
                let source = if model.source.is_empty() {
                    "zcode"
                } else {
                    model.source.as_str()
                };
                entry.cost_usd += crate::cost_for_source(
                    &ModelTokens {
                        model_id: model.model_id.clone(),
                        input_tokens: model.input_tokens,
                        output_tokens: model.output_tokens,
                        cache_read_tokens: model.cache_read_tokens,
                        cache_write_tokens: 0,
                        total_tokens: model.total_tokens,
                        billing: None,
                    },
                    pricing,
                    source,
                );
                entry.input_tokens += model.input_tokens;
                entry.output_tokens += model.output_tokens;
                entry.cache_read_tokens += model.cache_read_tokens;
            }
        }
    }
}

/// 单来源全范围聚合（与分页查询同一 WHERE）：一条聚合 SQL 出请求数与各项
/// token 和，另一条按 model_id 分组出成本折算输入（两条 SQL 结果合并为
/// SourceTotals；请求数为 0 时不必再发分组查询）。
fn query_source_totals(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    model: Option<&str>,
) -> rusqlite::Result<SourceTotals> {
    let tokens = usage_token_sql(conn, source);
    let input_expr = &tokens.input;
    let output_expr = &tokens.output;
    let cache_read_expr = &tokens.cache_read;
    let cache_write_expr = &tokens.cache_write;
    let total_expr = &tokens.total;
    let mut totals = conn.query_row(
        &format!(
            "SELECT COUNT(*), \
                    COALESCE(SUM({input_expr}),0), COALESCE(SUM({output_expr}),0), \
                    COALESCE(SUM({cache_read_expr}),0), \
                    COALESCE(SUM({cache_write_expr}),0), \
                    COALESCE(SUM(reasoning_tokens),0), \
                    COALESCE(SUM({total_expr}),0) \
             FROM model_usage {WHERE_LOG}"
        ),
        params![from_ms, to_ms, model],
        |row| {
            Ok(SourceTotals {
                requests: row.get(0)?,
                input_tokens: row.get(1)?,
                output_tokens: row.get(2)?,
                cache_read_tokens: row.get(3)?,
                cache_write_tokens: row.get(4)?,
                // 5 = reasoning_tokens（汇总契约不展示，跳过读取）
                total_tokens: row.get(6)?,
                by_model: Vec::new(),
            })
        },
    )?;
    if totals.requests == 0 {
        return Ok(totals);
    }
    let mut stmt = conn.prepare(&format!(
        "SELECT COALESCE(model_id,''), COALESCE(SUM({input_expr}),0), \
                COALESCE(SUM({output_expr}),0), COALESCE(SUM({cache_read_expr}),0), \
                COALESCE(SUM({total_expr}),0), COALESCE(SUM({cache_write_expr}),0), \
                COALESCE(SUM({billed_non_cache_input}),0), \
                COALESCE(SUM({billed_cache_read}),0), \
                COALESCE(SUM({billed_cache_write}),0), \
                COALESCE(SUM({billed_output}),0) \
         FROM model_usage {WHERE_LOG} GROUP BY model_id",
        billed_non_cache_input = &tokens.billed_non_cache_input,
        billed_cache_read = &tokens.billed_cache_read,
        billed_cache_write = &tokens.billed_cache_write,
        billed_output = &tokens.billed_output,
    ))?;
    let groups = stmt
        .query_map(params![from_ms, to_ms, model], |row| {
            Ok(ModelTokens {
                model_id: row.get(0)?,
                input_tokens: row.get(1)?,
                output_tokens: row.get(2)?,
                cache_read_tokens: row.get(3)?,
                total_tokens: row.get(4)?,
                cache_write_tokens: row.get(5)?,
                billing: Some(BillingWeights {
                    non_cache_input: row.get(6)?,
                    cache_read: row.get(7)?,
                    cache_write: row.get(8)?,
                    output: row.get(9)?,
                }),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    totals.by_model = groups;
    Ok(totals)
}

/// 趋势分桶的本地时间表达式：小时桶 `YYYY-MM-DDTHH`，日桶 `YYYY-MM-DD`，
/// 月桶 `YYYY-MM`（灵动岛「用量」页「全部」档用；托盘总览不传 month，行为不变）。
/// 只接受代码内常量，非法值返回 None（调用方按空趋势处理）。
fn trend_bucket_expr(bucket: &str) -> Option<&'static str> {
    match bucket {
        "hour" => Some(
            "strftime('%Y-%m-%dT%H', started_at / 1000, 'unixepoch', 'localtime')",
        ),
        "day" => Some("strftime('%Y-%m-%d', started_at / 1000, 'unixepoch', 'localtime')"),
        "month" => Some("strftime('%Y-%m', started_at / 1000, 'unixepoch', 'localtime')"),
        _ => None,
    }
}

/// 单来源的分桶聚合（桶 × 模型）。成本必须按模型分组后逐组乘价——不同
/// 模型单价不同，不能拿桶内 token 总量乘单一价格。返回的 cost_cny 先置 0，
/// 由 collect_usage_overview 统一按汇率折算。
fn query_source_trend(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    bucket_expr: &str,
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
) -> rusqlite::Result<Vec<UsageTrendBucket>> {
    let tokens = usage_token_sql(conn, source);
    let input_expr = &tokens.input;
    let output_expr = &tokens.output;
    let cache_read_expr = &tokens.cache_read;
    let cache_write_expr = &tokens.cache_write;
    let total_expr = &tokens.total;
    let mut stmt = conn.prepare(&format!(
        "SELECT {bucket_expr} AS bucket, COALESCE(model_id,''), COUNT(*), \
                COALESCE(SUM({input_expr}),0), COALESCE(SUM({output_expr}),0), \
                COALESCE(SUM({cache_read_expr}),0), \
                COALESCE(SUM({cache_write_expr}),0), \
                COALESCE(SUM({total_expr}),0), \
                COALESCE(SUM({billed_non_cache_input}),0), \
                COALESCE(SUM({billed_cache_read}),0), \
                COALESCE(SUM({billed_cache_write}),0), \
                COALESCE(SUM({billed_output}),0) \
         FROM model_usage WHERE started_at >= ?1 AND started_at < ?2 \
         GROUP BY bucket, model_id",
        billed_non_cache_input = &tokens.billed_non_cache_input,
        billed_cache_read = &tokens.billed_cache_read,
        billed_cache_write = &tokens.billed_cache_write,
        billed_output = &tokens.billed_output,
    ))?;
    let rows = stmt.query_map(params![from_ms, to_ms], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, i64>(6)?,
            row.get::<_, i64>(7)?,
            row.get::<_, i64>(8)?,
            row.get::<_, i64>(9)?,
            row.get::<_, i64>(10)?,
            row.get::<_, i64>(11)?,
        ))
    })?;

    let mut merged: BTreeMap<String, UsageTrendBucket> = BTreeMap::new();
    for row in rows {
        let (
            bucket,
            model_id,
            requests,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            total_tokens,
            billed_non_cache_input,
            billed_cache_read,
            billed_cache_write,
            billed_output,
        ) = row?;
        let cost = lookup_model_price(&model_id, pricing)
            .map(|price| {
                price_cost_from_billing_weights(
                    crate::pricing::source_is_separate(source),
                    price,
                    BillingWeights {
                        non_cache_input: billed_non_cache_input,
                        cache_read: billed_cache_read,
                        cache_write: billed_cache_write,
                        output: billed_output,
                    },
                )
            })
            .unwrap_or(0.0);
        let entry = merged.entry(bucket.clone()).or_insert_with(|| UsageTrendBucket {
            bucket,
            ..Default::default()
        });
        entry.requests += requests;
        entry.input_tokens += input_tokens;
        entry.output_tokens += output_tokens;
        entry.cache_read_tokens += cache_read_tokens;
        entry.cache_write_tokens += cache_write_tokens;
        entry.total_tokens += total_tokens;
        entry.cost_usd += cost;
    }
    Ok(merged.into_values().collect())
}

/// 托盘菜单「用量」页的一次取数：本机各请求级来源的汇总 + 趋势一次
/// 打开各来源库完成（避免 summary/trend 两个命令重复打开 SQLite 库），
/// 有同步配置时再并入服务端其他设备（分片查询，见 merge_remote_usage）。
/// 单个来源打开 / 查询失败只记日志并计入 failed_sources，其余来源照常返回。
pub(crate) fn collect_usage_overview(
    from_ms: i64,
    to_ms: i64,
    bucket: &str,
    scope: UsageDeviceScope<'_>,
) -> UsageOverview {
    let Some(bucket_expr) = trend_bucket_expr(bucket) else {
        return UsageOverview::default();
    };
    let sources = match scope {
        UsageDeviceScope::All | UsageDeviceScope::Local => SOURCES.as_slice(),
        UsageDeviceScope::Remote(_) => &[],
    };
    if !sources.is_empty() {
        refresh_log_sources(sources);
    }
    let pricing = crate::load_pricing().unwrap_or_default();
    let fx = crate::load_fx_rate();
    let mut totals: Vec<(&'static str, SourceTotals)> = Vec::new();
    let mut trend: BTreeMap<String, UsageTrendBucket> = BTreeMap::new();
    let mut failed_sources: Vec<String> = Vec::new();
    let mut codex_modes = CodexModeBreakdown::default();

    for &source in sources {
        let conn = match open_source(source) {
            Ok(Some(conn)) => conn,
            Ok(None) => continue,
            Err(e) => {
                eprintln!("[agenthud-request-logs] 来源 {source} 打开失败，已跳过: {e}");
                failed_sources.push(source.to_string());
                continue;
            }
        };
        if source == "codex" {
            match query_codex_modes(&conn, from_ms, to_ms) {
                Ok(modes) => codex_modes = modes,
                Err(e) => {
                    eprintln!("[agenthud-request-logs] Codex 模式汇总失败: {e}");
                    failed_sources.push("codex".into());
                }
            }
        }
        match query_source_totals(&conn, source, from_ms, to_ms, None) {
            Ok(source_totals) => totals.push((source, source_totals)),
            Err(e) => {
                eprintln!("[agenthud-request-logs] 来源 {source} 汇总查询失败，已跳过: {e}");
                failed_sources.push(source.to_string());
            }
        }
        match query_source_trend(&conn, source, from_ms, to_ms, bucket_expr, &pricing.usd) {
            Ok(buckets) => {
                for item in buckets {
                    let entry = trend.entry(item.bucket.clone()).or_insert_with(|| {
                        UsageTrendBucket {
                            bucket: item.bucket.clone(),
                            ..Default::default()
                        }
                    });
                    entry.requests += item.requests;
                    entry.input_tokens += item.input_tokens;
                    entry.output_tokens += item.output_tokens;
                    entry.cache_read_tokens += item.cache_read_tokens;
                    entry.cache_write_tokens += item.cache_write_tokens;
                    entry.total_tokens += item.total_tokens;
                    entry.cost_usd += item.cost_usd;
                }
            }
            Err(e) => {
                eprintln!("[agenthud-request-logs] 来源 {source} 趋势查询失败，已跳过: {e}");
                failed_sources.push(source.to_string());
            }
        }
    }

    let mut summary = merge_summaries(&totals, &pricing.usd, fx);
    let (mut hit_numerator, mut hit_denominator) = cache_counts(&totals);
    merge_remote_usage(
        &mut summary,
        &mut codex_modes,
        &mut trend,
        &mut hit_numerator,
        &mut hit_denominator,
        from_ms,
        to_ms,
        bucket,
        &pricing.usd,
        &mut failed_sources,
        scope,
    );
    summary.cost_cny = summary.cost_usd * fx;
    summary.cache_hit_rate = (hit_denominator > 0)
        .then(|| hit_numerator as f64 / hit_denominator as f64);

    failed_sources.sort();
    failed_sources.dedup();
    let mut trend: Vec<UsageTrendBucket> = trend
        .into_values()
        .map(|mut item| {
            item.cost_cny = item.cost_usd * fx;
            item
        })
        .collect();
    trend.sort_by(|a, b| a.bucket.cmp(&b.bucket));
    UsageOverview {
        summary,
        trend,
        failed_sources,
        codex_modes,
    }
}

/// 灵动岛「用量」页汇总指标（等于全量 models 截断前的逐行之和）。
/// failed/cancelled 是例外：它们统计区间内**全部**请求行（含模型名为空的
/// 失败行——Claude 历史失败行三级回退全部失败时模型名为空，被模型聚合的
/// `COALESCE(model_id,'') != ''` 过滤掉，若按模型行求和会漏计这些失败），
/// 由 query_source_status_counts 单独统计。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageSummary {
    pub requests: i64,
    /// 窗口内全部请求行数（含空模型名行），仅作失败率分母：requests 只含
    /// 非空模型名行，failedRequests 却含空模型名历史失败行，直接相除在
    /// 窄窗口可能超过 100%
    #[serde(default)]
    pub total_requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub cost_cny: f64,
    pub cache_hit_rate: Option<f64>,
    pub failed_requests: i64,
    pub cancelled_requests: i64,
    /// 区间内出现过的模型数（截断前）
    pub models_count: usize,
    /// 有数据的来源数（与 bySource 一致，含仅失败/中断的来源；截断前）
    pub sources_count: usize,
    /// 区间内有请求的本地自然日数
    pub active_days: i64,
    /// 从今天往前连续有请求的本地自然日数（今天无请求则从昨天起算）
    #[serde(default)]
    pub streak_days: i64,
    /// 连续日期已跨出远端明细区间，streak_days 为已确认的天数下界。
    pub streak_lower_bound: bool,
}

/// 上一等长周期的汇总（环比用）。today 对比昨日全天、7d 对比前 7 天、
/// 30d 对比前 30 天；「全部」无环比（None）。只带四项核心指标，不保留模型明细。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsagePrevSummary {
    pub requests: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub cost_cny: f64,
}

/// 趋势桶内的单来源用量（柱状堆叠段）。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageTrendSource {
    pub source: String,
    pub requests: i64,
    pub total_tokens: i64,
}

/// 灵动岛「用量」页趋势单桶。from/to 为本地时区毫秒；label 为显示用短标签
///（小时桶 "HH:00"、日桶 "MM-DD"、月桶 "YYYY-MM"）。空桶照常占位（补零），
/// 保证柱子等距。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageTrendBucket {
    pub from_ms: i64,
    pub to_ms: i64,
    pub label: String,
    pub requests: i64,
    #[serde(default)]
    pub input_tokens: i64,
    #[serde(default)]
    pub output_tokens: i64,
    #[serde(default)]
    pub cache_read_tokens: i64,
    #[serde(default)]
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub cost_cny: f64,
    pub by_source: Vec<ModelUsageTrendSource>,
}

/// 灵动岛「用量」页趋势（桶粒度：today → hour、7d/30d → day、all → month）。
/// trend_truncated：月桶只保留最近 24 个月，更早的月份被丢弃时置真
///（此时各桶 total_tokens 之和小于 summary.totalTokens，前端在脚注提示）。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageTrend {
    pub bucket: String,
    pub buckets: Vec<ModelUsageTrendBucket>,
    pub trend_truncated: bool,
}

/// 灵动岛「用量」页来源维度行（按 source 合并全部模型行）。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageSourceRow {
    pub source: String,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub cost_cny: f64,
    /// 口径同 cache_denominator：separate 源（claude / kimi）分母含缓存读写
    pub cache_hit_rate: Option<f64>,
    /// 区间内该来源全部请求行（含空模型名行）的失败 / 中断计数
    pub failed_requests: i64,
    pub cancelled_requests: i64,
    /// 该来源在窗口内的活跃本地自然日数（去重日期键集合长度）
    #[serde(default)]
    pub active_days: i64,
}

/// 灵动岛「用量」页分组维度行（项目 / 会话）。
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageGroupRow {
    /// 项目路径 / 会话 id（未归类为空串）
    pub key: String,
    /// 展示名：项目取路径末段（空串为「未归类」）、会话取短 id
    pub label: String,
    /// 会话所属项目路径（拿不到或项目维度自身为 None）
    pub subtitle: Option<String>,
    pub models_count: i64,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub cost_cny: f64,
    pub failed_requests: i64,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
    pub avg_duration_ms: Option<f64>,
}

/// 分组维度列表（最多返回 200 行，超出置 truncated）。
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageGroupList {
    pub rows: Vec<ModelUsageGroupRow>,
    pub truncated: bool,
}

/// 灵动岛「用量」页时段热力图（本地自然日 × 24 小时）。
/// 仅窗口跨度 ≤ 8 天时提供（「今日」1 行、「近 7 天」7 行），其余档位为 None。
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageHeat {
    /// 每行的本地日期 "YYYY-MM-DD"，旧→新
    pub days: Vec<String>,
    /// 固定 24（本地 00–23 点）
    pub cols: usize,
    /// days.len() * 24，行优先，每小时的合计 Token
    pub tokens: Vec<i64>,
}

/// 灵动岛「用量」页单行（按 source × model_id 合并）。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageRow {
    pub source: String,
    pub model_id: String,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub cost_cny: f64,
    pub has_price: bool,
    /// 行内命中率（分母口径同 cache_denominator；分母 0 → None）
    pub cache_hit_rate: Option<f64>,
    pub failed_requests: i64,
    pub cancelled_requests: i64,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
    /// 平均耗时（只计 duration_ms > 0 的行，多 provider 组按行数加权合并）
    pub avg_duration_ms: Option<f64>,
    /// 平均首字延迟（只计 time_to_first_token_ms > 0 的行）
    pub avg_ttft_ms: Option<f64>,
    /// 平均输出速度（tok/s）：复用 model_speed::collect_source_speed_with_remote
    /// 的组级 avg_tps，按请求数加权合并到 (source, model_id)；无可信样本 → None
    pub avg_tps: Option<f64>,
}

/// 灵动岛「用量」页一次取数的完整响应。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageOverview {
    pub range: String,
    pub from_ms: i64,
    pub to_ms: i64,
    pub currency: String,
    pub summary: ModelUsageSummary,
    pub models: Vec<ModelUsageRow>,
    pub truncated: bool,
    pub failed_sources: Vec<String>,
    pub generated_at: i64,
    /// 上一等长周期汇总（all 档 / 上一周期查询失败时为 None）
    pub prev_summary: Option<ModelUsagePrevSummary>,
    pub trend: ModelUsageTrend,
    pub by_source: Vec<ModelUsageSourceRow>,
    pub codex_modes: CodexModeBreakdown,
    pub projects: ModelUsageGroupList,
    pub sessions: ModelUsageGroupList,
    pub heat: Option<ModelUsageHeat>,
}

/// 与 `cost_for_source` 同口径的价格查找；实现统一在 agenthud-core 中，避免
/// 请求日志与桌面计费各自维护候选/归一规则。
fn lookup_model_price<'a>(
    model_id: &str,
    map: &'a BTreeMap<String, crate::pricing::ModelPrice>,
) -> Option<&'a crate::pricing::ModelPrice> {
    crate::pricing::lookup_model_price(map, model_id)
}

/// model_usage 表逐行 token 表达式：展示列保持原始求和，回退总量与四项
/// 计费权重都先按行计算再交给 SQL SUM，避免“先 SUM 再 price_cost”把行级
/// 回退与上下限混成错值。权重和随后仍复用共享 `price_cost` 算价。
#[derive(Debug, Clone)]
struct UsageTokenSql {
    input: String,
    output: String,
    cache_read: String,
    cache_write: String,
    raw_total: String,
    total: String,
    billed_non_cache_input: String,
    billed_cache_read: String,
    billed_cache_write: String,
    billed_output: String,
}

fn usage_token_sql(conn: &Connection, source: &str) -> UsageTokenSql {
    let raw_and_pos = |name: &str| -> (String, String) {
        if crate::db::has_column(conn, "model_usage", name) {
            (
                format!("COALESCE({name}, 0)"),
                format!("MAX(COALESCE({name}, 0), 0)"),
            )
        } else {
            ("0".to_string(), "0".to_string())
        }
    };
    let (input, input_pos) = raw_and_pos("input_tokens");
    let (output, output_pos) = raw_and_pos("output_tokens");
    let (cache_read, cache_read_pos) = raw_and_pos("cache_read_input_tokens");
    let (cache_write, cache_write_pos) = raw_and_pos("cache_creation_input_tokens");
    let (raw_total, total_pos) = raw_and_pos("computed_total_tokens");
    let separate = crate::pricing::source_is_separate(source);
    // Same prompt-side and total fallback rules as shared `usage` helpers.
    let prompt = if source == "copilot" {
        input_pos.clone()
    } else if separate {
        format!("({input_pos} + {cache_read_pos} + {cache_write_pos})")
    } else {
        format!("({input_pos} + {cache_write_pos})")
    };
    let total = if matches!(source, "opencode" | "minimaxcode") {
        format!("({prompt} + {output_pos})")
    } else {
        format!("CASE WHEN {total_pos} > 0 THEN {total_pos} ELSE ({prompt} + {output_pos}) END")
    };
    let billed_cache_write = if separate {
        format!(
            "MAX({total_pos} - {input_pos} - {output_pos} - {cache_read_pos}, {cache_write_pos})"
        )
    } else {
        cache_write_pos.clone()
    };
    let billed_non_cache_input = if separate {
        input_pos.clone()
    } else {
        format!("MAX({input_pos} - {cache_read_pos} - {cache_write_pos}, 0)")
    };
    UsageTokenSql {
        input,
        output,
        cache_read,
        cache_write,
        raw_total,
        total,
        billed_non_cache_input,
        billed_cache_read: cache_read_pos,
        billed_cache_write,
        billed_output: output_pos,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct BillingWeights {
    non_cache_input: i64,
    cache_read: i64,
    cache_write: i64,
    output: i64,
}

impl BillingWeights {
    fn add(&mut self, other: BillingWeights) {
        self.non_cache_input = self.non_cache_input.saturating_add(other.non_cache_input);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
        self.output = self.output.saturating_add(other.output);
    }
}

/// `price_cost` 接受单行 token；把 SQL 已按行求和的四项权重合成为等价单行
/// 输入（四则运算之前仍是整数权重），继续复用共享计价公式与舍入顺序。
fn price_cost_from_billing_weights(
    separate: bool,
    price: &crate::pricing::ModelPrice,
    weights: BillingWeights,
) -> f64 {
    let input = if separate {
        weights.non_cache_input
    } else {
        weights
            .non_cache_input
            .saturating_add(weights.cache_read)
            .saturating_add(weights.cache_write)
    };
    let total = input
        .saturating_add(weights.cache_read)
        .saturating_add(weights.cache_write)
        .saturating_add(weights.output);
    crate::pricing::price_cost(
        separate,
        price,
        input,
        weights.output,
        weights.cache_read,
        weights.cache_write,
        total,
    )
}

/// 首字延迟取值表达式：列存在且 > 0 才计入（AVG/SUM/COUNT 自动忽略 NULL）。
fn ttft_expr(conn: &Connection) -> String {
    if crate::db::has_column(conn, "model_usage", "time_to_first_token_ms") {
        "CASE WHEN time_to_first_token_ms > 0 THEN time_to_first_token_ms END".to_string()
    } else {
        "NULL".to_string()
    }
}

/// 状态取值表达式：列缺失按 NULL（`NULL = 'error'` 恒假，计数自然为 0）。
fn status_expr(conn: &Connection) -> String {
    if crate::db::has_column(conn, "model_usage", "status") {
        "status".to_string()
    } else {
        "NULL".to_string()
    }
}

/// 单来源按 `(provider_id, model_id)` 聚合后计算成本，再按 `(source, model_id)` 合并。
/// 返回 `(本源模型行列表, 缓存命中分子, 缓存命中分母)`。行上同时带上
/// 首次 / 最近使用时间、失败 / 中断数、平均耗时 / 首字（只计真实值行）与
/// 行内命中率；avg_tps 由调用方注入（复用 model_speed 的组级速度）。
fn query_source_model_usage(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
    fx: f64,
) -> Result<(Vec<ModelUsageRow>, i64, i64), rusqlite::Error> {
    let provider_expr = if crate::db::has_column(conn, "model_usage", "provider_id") {
        "COALESCE(provider_id, '')"
    } else {
        "''"
    };
    let tokens = usage_token_sql(conn, source);
    let input_expr = &tokens.input;
    let output_expr = &tokens.output;
    let cache_read_expr = &tokens.cache_read;
    let cache_write_expr = &tokens.cache_write;
    let total_expr = &tokens.total;
    let duration_sql = duration_expr(conn);
    let ttft_sql = ttft_expr(conn);
    let status_sql = status_expr(conn);

    let sql = format!(
        "SELECT {provider_expr}, COALESCE(model_id, ''), \
                COUNT(*), \
                MIN(started_at), MAX(started_at), \
                COALESCE(SUM({input_expr}), 0), \
                COALESCE(SUM({output_expr}), 0), \
                COALESCE(SUM({cache_read_expr}), 0), \
                COALESCE(SUM({cache_write_expr}), 0), \
                COALESCE(SUM({total_expr}), 0), \
                COALESCE(SUM({duration_sql}), 0), COUNT({duration_sql}), \
                COALESCE(SUM({ttft_sql}), 0), COUNT({ttft_sql}), \
                COALESCE(SUM(CASE WHEN {status_sql} = 'error' THEN 1 ELSE 0 END), 0), \
                COALESCE(SUM(CASE WHEN {status_sql} = 'cancelled' THEN 1 ELSE 0 END), 0), \
                COALESCE(SUM({billed_non_cache_input}), 0), \
                COALESCE(SUM({billed_cache_read}), 0), \
                COALESCE(SUM({billed_cache_write}), 0), \
                COALESCE(SUM({billed_output}), 0) \
         FROM model_usage \
         WHERE started_at >= ?1 AND started_at < ?2 AND COALESCE(model_id, '') != '' \
         GROUP BY {provider_expr}, COALESCE(model_id, '')",
        billed_non_cache_input = &tokens.billed_non_cache_input,
        billed_cache_read = &tokens.billed_cache_read,
        billed_cache_write = &tokens.billed_cache_write,
        billed_output = &tokens.billed_output,
    );

    let separate = matches!(source, "claude" | "kimi");
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(rusqlite::params![from_ms, to_ms])?;
    let mut merged: BTreeMap<String, ModelUsageRow> = BTreeMap::new();
    // 耗时 / 首字的 (Σ值, 样本数)，按 model_id 并行累加：跨 provider 组先加总
    // 再相除，等价于全部有效样本直接平均
    let mut duration_acc: BTreeMap<String, (f64, i64)> = BTreeMap::new();
    let mut ttft_acc: BTreeMap<String, (f64, i64)> = BTreeMap::new();
    let mut weights_acc: BTreeMap<String, BillingWeights> = BTreeMap::new();
    let mut hit_numerator = 0i64;
    let mut hit_denominator = 0i64;

    while let Some(r) = rows.next()? {
        let _provider_id: String = r.get(0)?;
        let model_id: String = r.get(1)?;
        if model_id.is_empty() {
            continue;
        }
        let requests: i64 = r.get(2)?;
        let first_seen_ms: i64 = r.get(3)?;
        let last_seen_ms: i64 = r.get(4)?;
        let input_tokens: i64 = r.get(5)?;
        let output_tokens: i64 = r.get(6)?;
        let cache_read_tokens: i64 = r.get(7)?;
        let cache_write_tokens: i64 = r.get(8)?;
        let total_tokens: i64 = r.get(9)?;
        let duration_sum: f64 = r.get(10)?;
        let duration_count: i64 = r.get(11)?;
        let ttft_sum: f64 = r.get(12)?;
        let ttft_count: i64 = r.get(13)?;
        let failed: i64 = r.get(14)?;
        let cancelled: i64 = r.get(15)?;
        let weights = BillingWeights {
            non_cache_input: r.get(16)?,
            cache_read: r.get(17)?,
            cache_write: r.get(18)?,
            output: r.get(19)?,
        };
        weights_acc
            .entry(model_id.clone())
            .or_default()
            .add(weights);

        hit_numerator = hit_numerator.saturating_add(cache_read_tokens);
        hit_denominator = hit_denominator.saturating_add(if separate {
            input_tokens
                .saturating_add(cache_read_tokens)
                .saturating_add(cache_write_tokens)
        } else {
            input_tokens
        });

        let entry = merged
            .entry(model_id.clone())
            .or_insert_with(|| ModelUsageRow {
                source: source.to_string(),
                model_id: model_id.clone(),
                ..Default::default()
            });
        entry.requests = entry.requests.saturating_add(requests);
        entry.first_seen_ms = if entry.first_seen_ms == 0 {
            first_seen_ms
        } else {
            entry.first_seen_ms.min(first_seen_ms)
        };
        entry.last_seen_ms = entry.last_seen_ms.max(last_seen_ms);
        entry.input_tokens = entry.input_tokens.saturating_add(input_tokens);
        entry.output_tokens = entry.output_tokens.saturating_add(output_tokens);
        entry.cache_read_tokens = entry.cache_read_tokens.saturating_add(cache_read_tokens);
        entry.cache_write_tokens = entry.cache_write_tokens.saturating_add(cache_write_tokens);
        entry.total_tokens = entry.total_tokens.saturating_add(total_tokens);
        entry.failed_requests = entry.failed_requests.saturating_add(failed);
        entry.cancelled_requests = entry.cancelled_requests.saturating_add(cancelled);
        let duration_slot = duration_acc.entry(model_id.clone()).or_insert((0.0, 0));
        duration_slot.0 += duration_sum;
        duration_slot.1 += duration_count;
        let ttft_slot = ttft_acc.entry(model_id.clone()).or_insert((0.0, 0));
        ttft_slot.0 += ttft_sum;
        ttft_slot.1 += ttft_count;
    }

    let mut rows_out: Vec<ModelUsageRow> = merged.into_values().collect();
    // 回填均值：样本数为 0（列缺失 / 窗口内无有效样本）→ None
    for row in &mut rows_out {
        if let Some((sum, count)) = duration_acc.get(&row.model_id) {
            if *count > 0 {
                row.avg_duration_ms = Some(sum / *count as f64);
            }
        }
        if let Some((sum, count)) = ttft_acc.get(&row.model_id) {
            if *count > 0 {
                row.avg_ttft_ms = Some(sum / *count as f64);
            }
        }
        // 行内命中率：口径同 cache_denominator（separate 源分母含缓存读写）
        let denominator = if separate {
            row.input_tokens
                .saturating_add(row.cache_read_tokens)
                .saturating_add(row.cache_write_tokens)
        } else {
            row.input_tokens
        };
        row.cache_hit_rate = (denominator > 0)
            .then(|| row.cache_read_tokens as f64 / denominator as f64);
        if let Some(price) = lookup_model_price(&row.model_id, pricing) {
            let weights = weights_acc.get(&row.model_id).copied().unwrap_or_default();
            let cost_usd = price_cost_from_billing_weights(separate, price, weights);
            row.cost_usd = cost_usd;
            row.cost_cny = cost_usd * fx;
            row.has_price = true;
        }
    }
    Ok((rows_out, hit_numerator, hit_denominator))
}

/// 单来源区间内的状态计数与活跃日期键：(全部行数, 失败数, 中断数, 去重后的
/// 本地日期键列表)。全部行数含空模型名行，仅作 summary.total_requests（失败率
/// 分母）的跨来源累加输入。
/// 日期键返回**列表**而不是计数：天数必须跨来源取并集（同一自然日 5 个来源
/// 各自活跃只算 1 天，直接相加会把并集算成 5），并集只能在聚合所有来源后做。
/// 注意这里**不过滤**空模型名：summary.failed / cancelled 必须覆盖 Claude
/// 历史失败行（模型名三级回退全部失败时为空，被模型聚合过滤）。
/// status 列缺失 → 表达式为 NULL，计数自然为 0；started_at 参与 WHERE 比较，
/// NULL 行不会进入日期键查询。
fn query_source_status_counts(
    conn: &Connection,
    from_ms: i64,
    to_ms: i64,
) -> rusqlite::Result<(i64, i64, i64, Vec<String>)> {
    let status_sql = status_expr(conn);
    let (total, failed, cancelled) = conn.query_row(
        &format!(
            "SELECT \
                COUNT(*), \
                COALESCE(SUM(CASE WHEN {status_sql} = 'error' THEN 1 ELSE 0 END), 0), \
                COALESCE(SUM(CASE WHEN {status_sql} = 'cancelled' THEN 1 ELSE 0 END), 0) \
             FROM model_usage WHERE started_at >= ?1 AND started_at < ?2"
        ),
        params![from_ms, to_ms],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let mut stmt = conn.prepare(&format!(
        "SELECT DISTINCT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch', 'localtime') \
         FROM model_usage WHERE started_at >= ?1 AND started_at < ?2"
    ))?;
    let days = stmt
        .query_map(params![from_ms, to_ms], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok((total, failed, cancelled, days))
}

/// 趋势桶聚合的中间态（成本折算在查询循环内逐桶逐模型完成）。
#[derive(Debug, Clone, Default)]
struct TrendAcc {
    requests: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
    cost_usd: f64,
}

/// 单来源的「桶 × 模型」聚合：成本沿用列表口径——按 (桶, model_id) 分组后
/// 逐组乘价再累加（不同模型单价不同，不能拿桶内 token 总量乘单一价格），
/// 与 query_source_model_usage 的逐行计价完全一致。返回按桶键归并的累加表。
fn query_source_model_usage_trend(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    bucket_expr: &str,
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
) -> rusqlite::Result<BTreeMap<String, TrendAcc>> {
    let tokens = usage_token_sql(conn, source);
    let input_expr = &tokens.input;
    let output_expr = &tokens.output;
    let cache_read_expr = &tokens.cache_read;
    let cache_write_expr = &tokens.cache_write;
    let total_expr = &tokens.total;
    let separate = matches!(source, "claude" | "kimi");
    let mut stmt = conn.prepare(&format!(
        "SELECT {bucket_expr} AS bucket, COALESCE(model_id, ''), COUNT(*), \
                COALESCE(SUM({input_expr}), 0), \
                COALESCE(SUM({output_expr}), 0), \
                COALESCE(SUM({cache_read_expr}), 0), \
                COALESCE(SUM({cache_write_expr}), 0), \
                COALESCE(SUM({total_expr}), 0), \
                COALESCE(SUM({billed_non_cache_input}), 0), \
                COALESCE(SUM({billed_cache_read}), 0), \
                COALESCE(SUM({billed_cache_write}), 0), \
                COALESCE(SUM({billed_output}), 0) \
         FROM model_usage \
         WHERE started_at >= ?1 AND started_at < ?2 AND COALESCE(model_id, '') != '' \
         GROUP BY bucket, COALESCE(model_id, '')",
        billed_non_cache_input = &tokens.billed_non_cache_input,
        billed_cache_read = &tokens.billed_cache_read,
        billed_cache_write = &tokens.billed_cache_write,
        billed_output = &tokens.billed_output,
    ))?;
    let rows = stmt.query_map(params![from_ms, to_ms], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, i64>(6)?,
            row.get::<_, i64>(7)?,
            row.get::<_, i64>(8)?,
            row.get::<_, i64>(9)?,
            row.get::<_, i64>(10)?,
            row.get::<_, i64>(11)?,
        ))
    })?;

    let mut merged: BTreeMap<String, TrendAcc> = BTreeMap::new();
    for row in rows {
        let (
            bucket,
            model_id,
            requests,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            total_tokens,
            billed_non_cache_input,
            billed_cache_read,
            billed_cache_write,
            billed_output,
        ) = row?;
        if model_id.is_empty() {
            continue;
        }
        let cost_usd = match lookup_model_price(&model_id, pricing) {
            Some(p) => price_cost_from_billing_weights(
                separate,
                p,
                BillingWeights {
                    non_cache_input: billed_non_cache_input,
                    cache_read: billed_cache_read,
                    cache_write: billed_cache_write,
                    output: billed_output,
                },
            ),
            None => 0.0,
        };
        let entry = merged.entry(bucket).or_default();
        entry.requests = entry.requests.saturating_add(requests);
        entry.input_tokens = entry.input_tokens.saturating_add(input_tokens);
        entry.output_tokens = entry.output_tokens.saturating_add(output_tokens);
        entry.cache_read_tokens = entry.cache_read_tokens.saturating_add(cache_read_tokens);
        entry.cache_write_tokens = entry.cache_write_tokens.saturating_add(cache_write_tokens);
        entry.total_tokens = entry.total_tokens.saturating_add(total_tokens);
        entry.cost_usd += cost_usd;
    }
    Ok(merged)
}

/// 本地某小时最早可表示时刻：整点先走共享的严格本地解析，缺失或伪候选
/// 才按分钟有界扫描；整小时缺失返回 None，重复小时取较早时间戳。
fn earliest_local_hour_start(date: chrono::NaiveDate, hour: u32) -> Option<i64> {
    let start = date.and_hms_opt(hour, 0, 0)?;
    crate::today_usage::local_datetime_ms(start).or_else(|| {
        (1..60).find_map(|minute| {
            let naive = date.and_hms_opt(hour, minute, 0)?;
            crate::today_usage::local_datetime_ms(naive)
        })
    })
}

/// 预期桶列表 (桶键, from_ms, to_ms)：today → 当天所有真实可表示的小时
/// 桶（整点缺失跳过、重复小时按同标签合并）；7d / 30d → 区间内每个可表示
/// 自然日；all → 最近 24 个月（含当月）。所有边界都取真实日历起点，
/// 不用固定小时 / 24 小时 / 30 天毫秒数兜底；极值无法解析时返回空列表。
fn expected_usage_buckets(bucket: &str, from_ms: i64, to_ms: i64) -> Vec<(String, i64, i64)> {
    let Some(from_dt) = crate::local_day::local_naive_at(from_ms) else {
        return Vec::new();
    };
    match bucket {
        "hour" => {
            let date = from_dt.date();
            let Some(next_day) = date
                .succ_opt()
                .and_then(crate::today_usage::local_day_start_on_or_after_date)
            else {
                return Vec::new();
            };
            let mut hours: Vec<(String, i64)> = (0..24)
                .filter_map(|hour| {
                    let start = earliest_local_hour_start(date, hour)?;
                    Some((format!("{}T{hour:02}", date.format("%Y-%m-%d")), start))
                })
                .collect();
            hours.sort_by_key(|(_, start)| *start);
            let mut out = Vec::with_capacity(hours.len());
            for index in 0..hours.len() {
                let to = hours
                    .get(index + 1)
                    .map(|(_, start)| *start)
                    .unwrap_or(next_day);
                out.push((hours[index].0.clone(), hours[index].1, to));
            }
            out
        }
        "day" => {
            let Some(to_dt) = crate::local_day::local_naive_at(to_ms) else {
                return Vec::new();
            };
            let mut out = Vec::new();
            let mut date = from_dt.date();
            let last = to_dt.date();
            while date <= last && out.len() < 400 {
                if let Some(start) = crate::today_usage::local_day_start_on_date(date) {
                    let end = date
                        .succ_opt()
                        .and_then(crate::today_usage::local_day_start_on_or_after_date);
                    if let Some(end) = end {
                        out.push((date.format("%Y-%m-%d").to_string(), start, end));
                    }
                }
                let Some(next) = date.succ_opt() else { break };
                date = next;
            }
            out
        }
        "month" => {
            let Some(to_dt) = crate::local_day::local_naive_at(to_ms) else {
                return Vec::new();
            };
            // 从 to 所在月倒推共 24 个月（含当月）；更早的月份不占位，
            // 由 assemble 的 trend_truncated 标记丢弃
            let mut months: Vec<(i32, u32)> = Vec::with_capacity(24);
            let (mut year, mut month) = (to_dt.year(), to_dt.month());
            for _ in 0..24 {
                months.push((year, month));
                if month == 1 {
                    year -= 1;
                    month = 12;
                } else {
                    month -= 1;
                }
            }
            months.reverse();
            months
                .into_iter()
                .filter_map(|(y, m)| {
                    let first = chrono::NaiveDate::from_ymd_opt(y, m, 1)?;
                    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
                    let next_first = chrono::NaiveDate::from_ymd_opt(ny, nm, 1)?;
                    let start =
                        crate::today_usage::local_day_start_on_or_after_date(first)?;
                    let end =
                        crate::today_usage::local_day_start_on_or_after_date(next_first)?;
                    Some((format!("{y}-{m:02}"), start, end))
                })
                .collect()
        }
        _ => Vec::new(),
    }
}

/// 把各来源的桶聚合装配成最终趋势：按预期桶列表补零（今天未来的小时、
/// 没有用量的日子 / 月份都占位，保证柱子等距），bySource 按 SOURCES 顺序
/// 挂载非零段；月粒度丢弃早于最近 24 个月的数据时置 trend_truncated。
/// 纯函数（输入全是已聚合数据），供单元测试直接构造。
fn assemble_model_usage_trend(
    per_source: &[(&'static str, BTreeMap<String, TrendAcc>)],
    bucket: &str,
    from_ms: i64,
    to_ms: i64,
    fx: f64,
) -> (ModelUsageTrend, bool) {
    let expected = expected_usage_buckets(bucket, from_ms, to_ms);
    // 只有月粒度会丢数据（预期桶只覆盖最近 24 个月）；小时 / 日粒度的
    // 预期桶与查询窗口严格对齐，不存在窗口外的桶键
    let mut trend_truncated = false;
    if bucket == "month" {
        let known: std::collections::HashSet<&str> =
            expected.iter().map(|(key, _, _)| key.as_str()).collect();
        for (_, map) in per_source {
            if map.keys().any(|key| !known.contains(key.as_str())) {
                trend_truncated = true;
            }
        }
    }
    let buckets = expected
        .into_iter()
        .map(|(key, from, to)| {
            // 显示标签：小时桶 "HH:00"、日桶 "MM-DD"、月桶原样 "YYYY-MM"
            let label = match bucket {
                "hour" => key
                    .split('T')
                    .nth(1)
                    .map(|hour| format!("{hour}:00"))
                    .unwrap_or_else(|| key.clone()),
                "day" => {
                    let parts: Vec<&str> = key.split('-').collect();
                    match (parts.get(1), parts.get(2)) {
                        (Some(m), Some(d)) => format!("{m}-{d}"),
                        _ => key.clone(),
                    }
                }
                _ => key.clone(),
            };
            let mut item = ModelUsageTrendBucket {
                from_ms: from,
                to_ms: to,
                label,
                ..Default::default()
            };
            for (source, map) in per_source {
                if let Some(acc) = map.get(&key) {
                    item.requests = item.requests.saturating_add(acc.requests);
                    item.input_tokens = item.input_tokens.saturating_add(acc.input_tokens);
                    item.output_tokens = item.output_tokens.saturating_add(acc.output_tokens);
                    item.cache_read_tokens = item
                        .cache_read_tokens
                        .saturating_add(acc.cache_read_tokens);
                    item.cache_write_tokens = item
                        .cache_write_tokens
                        .saturating_add(acc.cache_write_tokens);
                    item.total_tokens = item.total_tokens.saturating_add(acc.total_tokens);
                    item.cost_usd += acc.cost_usd;
                    item.by_source.push(ModelUsageTrendSource {
                        source: (*source).to_string(),
                        requests: acc.requests,
                        total_tokens: acc.total_tokens,
                    });
                }
            }
            item.cost_cny = item.cost_usd * fx;
            item
        })
        .collect();
    (
        ModelUsageTrend {
            bucket: bucket.to_string(),
            buckets,
            trend_truncated,
        },
        trend_truncated,
    )
}

/// 分组维度（项目 / 会话）的跨来源累加器。
#[derive(Debug, Default)]
struct GroupAcc {
    subtitle: Option<String>,
    models: std::collections::HashSet<String>,
    requests: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
    cost_usd: f64,
    cost_cny: f64,
    failed_requests: i64,
    first_seen_ms: i64,
    last_seen_ms: i64,
    duration_sum: f64,
    duration_count: i64,
}

/// 从项目路径取末段作展示名；空串显示为「未归类」。
fn project_label(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return "未归类".to_string();
    }
    let stripped = trimmed.trim_end_matches(|c| c == '/' || c == '\\');
    if stripped.is_empty() {
        return trimmed.to_string();
    }
    stripped
        .rsplit(|c| c == '/' || c == '\\')
        .find(|seg| !seg.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| trimmed.to_string())
}

/// 会话短 id：超过 12 字符截前 8 字符加省略号，完整 id 保留在 key。
fn session_short_label(session_id: &str) -> String {
    let trimmed = session_id.trim();
    if trimmed.chars().count() <= 12 {
        trimmed.to_string()
    } else {
        let prefix: String = trimmed.chars().take(8).collect();
        format!("{prefix}…")
    }
}

/// 单来源按项目分组聚合：SQL 按 (项目键, provider_id, model_id) 分组，
/// Rust 侧逐子组用现有 lookup_model_price + price_cost 计价后再汇总进 acc。
/// project_expr 返回 None（如 zcode）或表达式为 NULL 时全部归入 key = ""（「未归类」）。
fn usage_project_expr(conn: &Connection, source: &str) -> Option<String> {
    if crate::db::has_column(conn, "model_usage", "usage_project") {
        Some("usage_project".to_string())
    } else {
        project_expr(conn, source)
    }
}

fn query_source_project_usage(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
    fx: f64,
    acc: &mut BTreeMap<String, GroupAcc>,
) -> rusqlite::Result<()> {
    let provider_expr = if crate::db::has_column(conn, "model_usage", "provider_id") {
        "COALESCE(provider_id, '')"
    } else {
        "''"
    };
    let tokens = usage_token_sql(conn, source);
    let input_expr = &tokens.input;
    let output_expr = &tokens.output;
    let cache_read_expr = &tokens.cache_read;
    let cache_write_expr = &tokens.cache_write;
    let total_expr = &tokens.total;
    let duration_sql = duration_expr(conn);
    let status_sql = status_expr(conn);
    let group_sql = match usage_project_expr(conn, source) {
        Some(expr) => format!("COALESCE({expr}, '')"),
        None => "''".to_string(),
    };
    let sql = format!(
        "SELECT {group_sql} AS grp, {provider_expr}, COALESCE(model_id, ''), \
                COUNT(*), \
                MIN(started_at), MAX(started_at), \
                COALESCE(SUM({input_expr}), 0), \
                COALESCE(SUM({output_expr}), 0), \
                COALESCE(SUM({cache_read_expr}), 0), \
                COALESCE(SUM({cache_write_expr}), 0), \
                COALESCE(SUM({total_expr}), 0), \
                COALESCE(SUM({duration_sql}), 0), COUNT({duration_sql}), \
                COALESCE(SUM(CASE WHEN {status_sql} = 'error' THEN 1 ELSE 0 END), 0), \
                COALESCE(SUM({billed_non_cache_input}), 0), \
                COALESCE(SUM({billed_cache_read}), 0), \
                COALESCE(SUM({billed_cache_write}), 0), \
                COALESCE(SUM({billed_output}), 0) \
         FROM model_usage \
         WHERE started_at >= ?1 AND started_at < ?2 AND COALESCE(model_id, '') != '' \
         GROUP BY grp, {provider_expr}, COALESCE(model_id, '')",
        billed_non_cache_input = &tokens.billed_non_cache_input,
        billed_cache_read = &tokens.billed_cache_read,
        billed_cache_write = &tokens.billed_cache_write,
        billed_output = &tokens.billed_output,
    );
    let separate = matches!(source, "claude" | "kimi");
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params![from_ms, to_ms])?;
    while let Some(r) = rows.next()? {
        let raw_key: String = r.get(0)?;
        let _provider_id: String = r.get(1)?;
        let model_id: String = r.get(2)?;
        if model_id.is_empty() {
            continue;
        }
        let requests: i64 = r.get(3)?;
        let first_seen_ms: i64 = r.get(4)?;
        let last_seen_ms: i64 = r.get(5)?;
        let input_tokens: i64 = r.get(6)?;
        let output_tokens: i64 = r.get(7)?;
        let cache_read_tokens: i64 = r.get(8)?;
        let cache_write_tokens: i64 = r.get(9)?;
        let total_tokens: i64 = r.get(10)?;
        let duration_sum: f64 = r.get(11)?;
        let duration_count: i64 = r.get(12)?;
        let failed: i64 = r.get(13)?;
        let weights = BillingWeights {
            non_cache_input: r.get(14)?,
            cache_read: r.get(15)?,
            cache_write: r.get(16)?,
            output: r.get(17)?,
        };

        let cost_usd = match lookup_model_price(&model_id, pricing) {
            Some(p) => price_cost_from_billing_weights(separate, p, weights),
            None => 0.0,
        };
        let cost_cny = cost_usd * fx;

        let key = raw_key.trim().to_string();
        let entry = acc.entry(key).or_default();
        entry.models.insert(model_id);
        entry.requests = entry.requests.saturating_add(requests);
        entry.input_tokens = entry.input_tokens.saturating_add(input_tokens);
        entry.output_tokens = entry.output_tokens.saturating_add(output_tokens);
        entry.cache_read_tokens = entry.cache_read_tokens.saturating_add(cache_read_tokens);
        entry.cache_write_tokens = entry.cache_write_tokens.saturating_add(cache_write_tokens);
        entry.total_tokens = entry.total_tokens.saturating_add(total_tokens);
        entry.cost_usd += cost_usd;
        entry.cost_cny += cost_cny;
        entry.failed_requests = entry.failed_requests.saturating_add(failed);
        entry.first_seen_ms = if entry.first_seen_ms == 0 {
            first_seen_ms
        } else {
            entry.first_seen_ms.min(first_seen_ms)
        };
        entry.last_seen_ms = entry.last_seen_ms.max(last_seen_ms);
        entry.duration_sum += duration_sum;
        entry.duration_count = entry.duration_count.saturating_add(duration_count);
    }
    Ok(())
}

/// 单来源按会话分组聚合：仅当 model_usage 有 session_id 列时查询，否则直接返回 Ok(())。
/// SQL 按 (session_id, provider_id, model_id) 分组，subtitle 沿用 project_expr 取同会话任意非空项目。
fn query_source_session_usage(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
    fx: f64,
    acc: &mut BTreeMap<String, GroupAcc>,
) -> rusqlite::Result<()> {
    if !crate::db::has_column(conn, "model_usage", "session_id") {
        return Ok(());
    }
    let provider_expr = if crate::db::has_column(conn, "model_usage", "provider_id") {
        "COALESCE(provider_id, '')"
    } else {
        "''"
    };
    let tokens = usage_token_sql(conn, source);
    let input_expr = &tokens.input;
    let output_expr = &tokens.output;
    let cache_read_expr = &tokens.cache_read;
    let cache_write_expr = &tokens.cache_write;
    let total_expr = &tokens.total;
    let duration_sql = duration_expr(conn);
    let status_sql = status_expr(conn);
    let subtitle_sql = match usage_project_expr(conn, source) {
        Some(expr) => format!("MAX({expr})"),
        None => "NULL".to_string(),
    };
    let sql = format!(
        "SELECT session_id, {subtitle_sql}, {provider_expr}, COALESCE(model_id, ''), \
                COUNT(*), \
                MIN(started_at), MAX(started_at), \
                COALESCE(SUM({input_expr}), 0), \
                COALESCE(SUM({output_expr}), 0), \
                COALESCE(SUM({cache_read_expr}), 0), \
                COALESCE(SUM({cache_write_expr}), 0), \
                COALESCE(SUM({total_expr}), 0), \
                COALESCE(SUM({duration_sql}), 0), COUNT({duration_sql}), \
                COALESCE(SUM(CASE WHEN {status_sql} = 'error' THEN 1 ELSE 0 END), 0), \
                COALESCE(SUM({billed_non_cache_input}), 0), \
                COALESCE(SUM({billed_cache_read}), 0), \
                COALESCE(SUM({billed_cache_write}), 0), \
                COALESCE(SUM({billed_output}), 0) \
         FROM model_usage \
         WHERE started_at >= ?1 AND started_at < ?2 \
           AND COALESCE(model_id, '') != '' \
           AND COALESCE(session_id, '') != '' \
         GROUP BY session_id, {provider_expr}, COALESCE(model_id, '')",
        billed_non_cache_input = &tokens.billed_non_cache_input,
        billed_cache_read = &tokens.billed_cache_read,
        billed_cache_write = &tokens.billed_cache_write,
        billed_output = &tokens.billed_output,
    );
    let separate = matches!(source, "claude" | "kimi");
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params![from_ms, to_ms])?;
    while let Some(r) = rows.next()? {
        let session_id: String = r.get(0)?;
        let raw_subtitle: Option<String> = r.get(1)?;
        let _provider_id: String = r.get(2)?;
        let model_id: String = r.get(3)?;
        if session_id.trim().is_empty() || model_id.is_empty() {
            continue;
        }
        let requests: i64 = r.get(4)?;
        let first_seen_ms: i64 = r.get(5)?;
        let last_seen_ms: i64 = r.get(6)?;
        let input_tokens: i64 = r.get(7)?;
        let output_tokens: i64 = r.get(8)?;
        let cache_read_tokens: i64 = r.get(9)?;
        let cache_write_tokens: i64 = r.get(10)?;
        let total_tokens: i64 = r.get(11)?;
        let duration_sum: f64 = r.get(12)?;
        let duration_count: i64 = r.get(13)?;
        let failed: i64 = r.get(14)?;
        let weights = BillingWeights {
            non_cache_input: r.get(15)?,
            cache_read: r.get(16)?,
            cache_write: r.get(17)?,
            output: r.get(18)?,
        };

        let cost_usd = match lookup_model_price(&model_id, pricing) {
            Some(p) => price_cost_from_billing_weights(separate, p, weights),
            None => 0.0,
        };
        let cost_cny = cost_usd * fx;

        let key = session_id.trim().to_string();
        let entry = acc.entry(key).or_default();
        if entry.subtitle.is_none() {
            if let Some(sub) = raw_subtitle {
                let trimmed = sub.trim();
                if !trimmed.is_empty() {
                    entry.subtitle = Some(trimmed.to_string());
                }
            }
        }
        entry.models.insert(model_id);
        entry.requests = entry.requests.saturating_add(requests);
        entry.input_tokens = entry.input_tokens.saturating_add(input_tokens);
        entry.output_tokens = entry.output_tokens.saturating_add(output_tokens);
        entry.cache_read_tokens = entry.cache_read_tokens.saturating_add(cache_read_tokens);
        entry.cache_write_tokens = entry.cache_write_tokens.saturating_add(cache_write_tokens);
        entry.total_tokens = entry.total_tokens.saturating_add(total_tokens);
        entry.cost_usd += cost_usd;
        entry.cost_cny += cost_cny;
        entry.failed_requests = entry.failed_requests.saturating_add(failed);
        entry.first_seen_ms = if entry.first_seen_ms == 0 {
            first_seen_ms
        } else {
            entry.first_seen_ms.min(first_seen_ms)
        };
        entry.last_seen_ms = entry.last_seen_ms.max(last_seen_ms);
        entry.duration_sum += duration_sum;
        entry.duration_count = entry.duration_count.saturating_add(duration_count);
    }
    Ok(())
}

/// 将累加后的分组 map 转为排序截断后的 ModelUsageGroupList。
/// 项目维度按 total_tokens 降序；会话维度按 last_seen_ms 降序；最多保留 max_rows 行。
fn finalize_group_rows(
    acc: BTreeMap<String, GroupAcc>,
    is_session: bool,
    max_rows: usize,
) -> ModelUsageGroupList {
    let mut rows: Vec<ModelUsageGroupRow> = acc
        .into_iter()
        .map(|(key, item)| {
            let label = if is_session {
                session_short_label(&key)
            } else {
                project_label(&key)
            };
            let avg_duration_ms = (item.duration_count > 0)
                .then(|| item.duration_sum / item.duration_count as f64);
            ModelUsageGroupRow {
                key,
                label,
                subtitle: if is_session { item.subtitle } else { None },
                models_count: item.models.len() as i64,
                requests: item.requests,
                input_tokens: item.input_tokens,
                output_tokens: item.output_tokens,
                cache_read_tokens: item.cache_read_tokens,
                cache_write_tokens: item.cache_write_tokens,
                total_tokens: item.total_tokens,
                cost_usd: item.cost_usd,
                cost_cny: item.cost_cny,
                failed_requests: item.failed_requests,
                first_seen_ms: item.first_seen_ms,
                last_seen_ms: item.last_seen_ms,
                avg_duration_ms,
            }
        })
        .collect();
    if is_session {
        rows.sort_by(|a, b| {
            b.last_seen_ms
                .cmp(&a.last_seen_ms)
                .then_with(|| b.total_tokens.cmp(&a.total_tokens))
                .then_with(|| a.key.cmp(&b.key))
        });
    } else {
        rows.sort_by(|a, b| {
            b.total_tokens
                .cmp(&a.total_tokens)
                .then_with(|| b.requests.cmp(&a.requests))
                .then_with(|| a.key.cmp(&b.key))
        });
    }
    let truncated = rows.len() > max_rows;
    if truncated {
        rows.truncate(max_rows);
    }
    ModelUsageGroupList { rows, truncated }
}

/// 热力图 / 速度展示的窗口跨度上限。
const HEAT_MAX_SPAN_MS: i64 = 8 * 86_400_000;
const SPEED_MAX_SPAN_MS: i64 = 31 * 86_400_000;

fn window_within(from_ms: i64, to_ms: i64, max_span_ms: i64) -> bool {
    to_ms >= from_ms
        && to_ms
            .checked_sub(from_ms)
            .is_some_and(|span| span <= max_span_ms)
}

/// 窗口跨度不超过 8 天时才提供时段热力图（「今日」1 行、「近 7 天」7 行；
/// 「近 30 天」与「全部」返回 false → heat 为 None）。
fn should_include_heat(from_ms: i64, to_ms: i64) -> bool {
    window_within(from_ms, to_ms, HEAT_MAX_SPAN_MS)
}

fn should_include_speed(from_ms: i64, to_ms: i64) -> bool {
    window_within(from_ms, to_ms, SPEED_MAX_SPAN_MS)
}

/// 窗口覆盖的本地自然日列表 "YYYY-MM-DD"（旧→新）。
/// 半开区间 [from_ms, to_ms) 用 to_ms - 1 落定末日，避免次日 00:00 多算一天。
fn heat_days_for_window(from_ms: i64, to_ms: i64) -> Vec<String> {
    let Some(from_dt) = crate::local_day::local_naive_at(from_ms) else {
        return Vec::new();
    };
    let end_ms = if to_ms > from_ms { to_ms - 1 } else { from_ms };
    let Some(to_dt) = crate::local_day::local_naive_at(end_ms) else {
        return Vec::new();
    };
    let mut days = Vec::new();
    let mut date = from_dt.date();
    let last = to_dt.date();
    while date <= last && days.len() < 10 {
        days.push(date.format("%Y-%m-%d").to_string());
        match date.succ_opt() {
            Some(next) => date = next,
            None => break,
        }
    }
    days
}

/// 单来源按（本地日期, 本地小时）聚合的合计 Token，供跨来源热力图相加。
fn query_source_heat(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
) -> rusqlite::Result<Vec<(String, usize, i64)>> {
    let tokens = usage_token_sql(conn, source);
    let total_expr = &tokens.total;
    let sql = format!(
        "SELECT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch', 'localtime') AS d, \
                CAST(strftime('%H', started_at / 1000, 'unixepoch', 'localtime') AS INTEGER) AS h, \
                COALESCE(SUM({total_expr}), 0) \
         FROM model_usage \
         WHERE started_at >= ?1 AND started_at < ?2 AND COALESCE(model_id, '') != '' \
         GROUP BY d, h"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![from_ms, to_ms], |row| {
        Ok((
            row.get::<_, Option<String>>(0)?,
            row.get::<_, Option<i64>>(1)?,
            row.get::<_, i64>(2)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (day_opt, hour_opt, tokens) = row?;
        if let (Some(day), Some(hour)) = (day_opt, hour_opt) {
            if (0..24).contains(&hour) {
                out.push((day, hour as usize, tokens));
            }
        }
    }
    Ok(out)
}

/// 将多个来源的 (日期, 小时, token) 单元跨来源相加为行优先矩阵（days.len() × 24）。
fn assemble_model_usage_heat(
    days: Vec<String>,
    per_source_cells: &[Vec<(String, usize, i64)>],
) -> ModelUsageHeat {
    let day_index: BTreeMap<&str, usize> = days
        .iter()
        .enumerate()
        .map(|(idx, day)| (day.as_str(), idx))
        .collect();
    let mut tokens = vec![0i64; days.len() * 24];
    for cells in per_source_cells {
        for (day, hour, value) in cells {
            if *hour < 24 {
                if let Some(&row_idx) = day_index.get(day.as_str()) {
                    let idx = row_idx * 24 + *hour;
                    tokens[idx] = tokens[idx].saturating_add(*value);
                }
            }
        }
    }
    ModelUsageHeat {
        days,
        cols: 24,
        tokens,
    }
}

/// 单来源截至 up_to_ms 的全部活跃本地自然日键（供跨来源计算 streak_days）。
fn query_source_active_dates(
    conn: &Connection,
    up_to_ms: i64,
) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch', 'localtime') \
         FROM model_usage \
         WHERE started_at > 0 AND started_at <= ?1",
    )?;
    let rows = stmt.query_map(params![up_to_ms], |row| row.get::<_, Option<String>>(0))?;
    let mut out = Vec::new();
    for row in rows {
        if let Some(day) = row? {
            out.push(day);
        }
    }
    Ok(out)
}

/// 计算从 today 往前连续有请求的本地自然日数：
/// 今天有请求从 today 往前数；今天无请求则从昨天往前数；都无则为 0。
fn compute_streak_days(
    active_dates: &std::collections::HashSet<String>,
    today: chrono::NaiveDate,
) -> i64 {
    let today_key = today.format("%Y-%m-%d").to_string();
    let mut cursor = if active_dates.contains(&today_key) {
        today
    } else {
        match today.pred_opt() {
            Some(yesterday) => yesterday,
            None => return 0,
        }
    };
    let mut streak = 0i64;
    while active_dates.contains(&cursor.format("%Y-%m-%d").to_string()) {
        streak += 1;
        match cursor.pred_opt() {
            Some(prev) => cursor = prev,
            None => break,
        }
    }
    streak
}

/// 把单来源的组级速度（model_speed 聚合，按 (model_id, provider_id) 分组）
/// 合并成 (source, model_id) 粒度的平均输出速度：各组 avg_tps 按**速度样本数**
/// （speed_sample_count）加权——avg_tps 只由速度样本算出，按 requests 加权会
/// 让未产生速度样本的请求错误稀释 / 放大各组贡献；样本数缺失（None）或
/// ≤ 0 的组跳过。不自建速度公式——样本筛选与口径全部沿用 model_speed 的行级判定。
fn merge_model_avg_tps(stats: &[crate::model_speed::ModelSpeedStat]) -> Option<f64> {
    let mut weighted = 0.0f64;
    let mut weight = 0i64;
    for stat in stats {
        if let Some(tps) = stat.avg_tps {
            let samples = stat.speed_sample_count.unwrap_or(0);
            if samples > 0 && tps.is_finite() {
                weighted += tps * samples as f64;
                weight += samples;
            }
        }
    }
    (weight > 0).then(|| weighted / weight as f64)
}

/// 把 model_speed 的组级速度按 (source, model_id) 注入本源模型行的 avg_tps。
/// 复用 get_model_speed 背后的 collect_source_speed_with_remote，
/// 不另写速度公式。收集失败只记日志（avg_tps 留 None），不影响用量主数据。
fn attach_model_avg_tps(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    rows: &mut [ModelUsageRow],
    remote_rows: &[crate::sync::RemoteUsageRecord],
) {
    let now_ms = chrono::Utc::now().timestamp_millis();
    match crate::model_speed::collect_source_speed_with_remote(
        conn,
        source,
        from_ms,
        Some(to_ms),
        now_ms,
        remote_rows,
    ) {
        Ok(stats) => {
            for row in rows.iter_mut() {
                let for_model: Vec<crate::model_speed::ModelSpeedStat> = stats
                    .iter()
                    .filter(|stat| stat.model_id == row.model_id)
                    .cloned()
                    .collect();
                row.avg_tps = merge_model_avg_tps(&for_model);
            }
        }
        Err(e) => {
            eprintln!("[agenthud-request-logs] 来源 {source} 速度收集失败，avg_tps 留空: {e}");
        }
    }
}

/// 由全量（截断前）模型行汇总出 `ModelUsageSummary`，保证列表占比之和为 100%。
fn summarize_model_usage(
    rows: &[ModelUsageRow],
    hit_numerator: i64,
    hit_denominator: i64,
) -> ModelUsageSummary {
    let mut summary = ModelUsageSummary::default();
    for row in rows {
        summary.requests = summary.requests.saturating_add(row.requests);
        summary.input_tokens = summary.input_tokens.saturating_add(row.input_tokens);
        summary.output_tokens = summary.output_tokens.saturating_add(row.output_tokens);
        summary.cache_read_tokens = summary
            .cache_read_tokens
            .saturating_add(row.cache_read_tokens);
        summary.cache_write_tokens = summary
            .cache_write_tokens
            .saturating_add(row.cache_write_tokens);
        summary.total_tokens = summary.total_tokens.saturating_add(row.total_tokens);
        summary.cost_usd += row.cost_usd;
        summary.cost_cny += row.cost_cny;
    }
    summary.cache_hit_rate =
        (hit_denominator > 0).then(|| hit_numerator as f64 / hit_denominator as f64);
    summary
}

/// 灵动岛「用量」页按请求日志的设备范围聚合各请求来源。
/// - `bucket`：趋势粒度（"hour" | "day" | "month"，由调用方按时间档决定）；
/// - `prev_window`：上一等长周期的窗口（None = 该档无环比，「全部」档）。
///
/// 当前窗口查询前触发 5 秒节流增量导入；**上一周期只做纯查询、不触发导入**
///（导入有自己的 5 秒节流与后台线程节奏，环比不应搅动它，且失败时直接
/// 置 prev_summary = None，前端环比显示「—」而不是拿不完整数据算假环比）。
/// 单来源打开或查询失败只记 `failed_sources`，其余照常返回。
/// 结果按 `total_tokens` 降序，最多返回 200 行（summary 为截断前逐行之和）。
pub fn collect_model_usage(
    from_ms: i64,
    to_ms: i64,
    bucket: &str,
    prev_window: Option<(i64, i64)>,
    scope: Option<&str>,
    device: Option<&str>,
) -> ModelUsageOverview {
    const MAX_MODEL_ROWS: usize = 200;
    const MAX_GROUP_ROWS: usize = 200;

    let device = device.map(str::trim).filter(|id| !id.is_empty());
    let pricing = crate::load_pricing().unwrap_or_default();
    let fx = crate::load_fx_rate();
    let Some(bucket_expr) = trend_bucket_expr(bucket) else {
        return ModelUsageOverview {
            range: String::new(),
            from_ms,
            to_ms,
            currency: crate::pricing::load_currency(),
            generated_at: chrono::Utc::now().timestamp_millis(),
            ..Default::default()
        };
    };
    let include_heat = should_include_heat(from_ms, to_ms);
    let include_speed = should_include_speed(from_ms, to_ms);
    let mut models: Vec<ModelUsageRow> = Vec::new();
    let mut failed_sources: Vec<String> = Vec::new();
    let mut prev_summary = prev_window.map(|_| ModelUsagePrevSummary::default());
    let remote_from = prev_window.map_or(from_ms, |(prev_from, _)| from_ms.min(prev_from));
    // The remote staging database is independent of the local importers.
    // A local preview only reads the last committed data while the full
    // request owns import and refresh, so it cannot consume the throttle.
    let remote = std::thread::scope(|threads| {
        let pending = (scope_all(scope) || device.is_some()).then(|| {
            threads.spawn(|| island_usage::load_remote_usage(
                remote_from, to_ms, device, include_speed.then_some(from_ms),
            ))
        });
        if device.is_none() && scope != Some("local_preview") {
            refresh_log_sources(&SOURCES);
        }
        let result = pending?.join().unwrap_or_else(|_| Err("远端用量任务异常".into()));
        match result {
            Ok(conn) => Some(conn),
            Err(e) => {
                eprintln!("[agenthud-request-logs] 远端用量读取失败: {e}");
                failed_sources.push("remote".into());
                None
            }
        }
    });
    if remote.is_none() && device.is_some() {
        prev_summary = None;
    }
    let mut hit_numerator = 0i64;
    let mut hit_denominator = 0i64;
    let mut failed_requests = 0i64;
    let mut cancelled_requests = 0i64;
    // 失败率分母：窗口内全部请求行数（含空模型名行），跨来源累加
    let mut total_requests = 0i64;
    // 活跃天数 = 各来源窗口内日期键的跨来源并集长度（同一天多来源只算 1 天）
    let mut active_dates: std::collections::HashSet<String> = std::collections::HashSet::new();
    // 连续天数 = 截至今天的跨来源全历史日期键并集
    let mut streak_dates: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut trend_maps: Vec<(&'static str, BTreeMap<String, TrendAcc>)> = Vec::new();
    let mut codex_modes = CodexModeBreakdown::default();
    let mut project_acc: BTreeMap<String, GroupAcc> = BTreeMap::new();
    let mut session_acc: BTreeMap<String, GroupAcc> = BTreeMap::new();
    let mut heat_cells: Vec<Vec<(String, usize, i64)>> = Vec::new();
    // 逐源状态计数与窗口内活跃天数：(failed, cancelled, active_days)
    let mut status_by_source: BTreeMap<&'static str, (i64, i64, i64)> = BTreeMap::new();

    for source in SOURCES {
        let local = match if device.is_none() { open_source(source) } else { Ok(None) } {
            Ok(conn) => conn,
            Err(e) => {
                eprintln!("[agenthud-request-logs] 来源 {source} 打开失败，已跳过: {e}");
                failed_sources.push(source.to_string());
                prev_summary = None;
                None
            }
        };
        let remote_source = remote.as_ref().filter(|staging| {
            match island_usage::select_source(staging, source, local.as_ref()) {
                Ok(present) => present,
                Err(e) => {
                    eprintln!("[agenthud-request-logs] 来源 {source} 合并远端用量失败: {e}");
                    failed_sources.push(source.to_string());
                    prev_summary = None;
                    false
                }
            }
        });
        let Some(conn) = remote_source.or(local.as_ref()) else { continue };
        if source == "codex" {
            match query_codex_modes(&conn, from_ms, to_ms) {
                Ok(modes) => codex_modes = modes,
                Err(e) => {
                    eprintln!("[agenthud-request-logs] Codex 模式汇总失败: {e}");
                    failed_sources.push("codex".into());
                }
            }
        }
        match query_source_model_usage(&conn, source, from_ms, to_ms, &pricing.usd, fx) {
            Ok((mut rows, num, den)) => {
                // 窗口跨度超过 31 天（只有「全部」档命中：from_ms = 0）时跳过
                // 速度注入——collect_source_speed_with_remote 会把窗口内每一行
                // 读进内存，全表反复载入太重，且 zcode 源读日志时持有进程级
                // 互斥量会阻塞速度页；页面每 30 秒刷新一次，代价不可接受，
                // avg_tps 保持 None（前端显示为空）
                if include_speed {
                    let speed_rows = remote_source.map_or_else(|| Ok(Vec::new()), |staging| {
                        island_usage::speed_rows(staging, source)
                    });
                    match speed_rows {
                        Ok(remote_rows) => attach_model_avg_tps(
                            local.as_ref().unwrap_or(conn), source, from_ms, to_ms, &mut rows, &remote_rows,
                        ),
                        Err(e) => eprintln!("[agenthud-request-logs] 来源 {source} 读取远端速度失败: {e}"),
                    }
                }
                models.extend(rows);
                hit_numerator = hit_numerator.saturating_add(num);
                hit_denominator = hit_denominator.saturating_add(den);
            }
            Err(e) => {
                eprintln!("[agenthud-request-logs] 来源 {source} 模型用量查询失败，已跳过: {e}");
                failed_sources.push(source.to_string());
            }
        }
        let mut streak_covered_by_status = false;
        match query_source_status_counts(&conn, from_ms, to_ms) {
            Ok((total, failed, cancelled, day_keys)) => {
                total_requests = total_requests.saturating_add(total);
                failed_requests = failed_requests.saturating_add(failed);
                cancelled_requests = cancelled_requests.saturating_add(cancelled);
                let source_active_days = day_keys.len() as i64;
                if from_ms <= 0 {
                    streak_dates.extend(day_keys.iter().cloned());
                    streak_covered_by_status = true;
                }
                active_dates.extend(day_keys);
                status_by_source.insert(source, (failed, cancelled, source_active_days));
            }
            Err(e) => {
                eprintln!(
                    "[agenthud-request-logs] 来源 {source} 状态计数查询失败，已跳过: {e}"
                );
                failed_sources.push(source.to_string());
            }
        }
        if !streak_covered_by_status {
            match query_source_active_dates(&conn, to_ms) {
                Ok(all_days) => streak_dates.extend(all_days),
                Err(e) => {
                    eprintln!(
                        "[agenthud-request-logs] 来源 {source} 活跃日期查询失败，已跳过: {e}"
                    );
                    failed_sources.push(source.to_string());
                }
            }
        }
        match query_source_model_usage_trend(&conn, source, from_ms, to_ms, bucket_expr, &pricing.usd) {
            Ok(map) => trend_maps.push((source, map)),
            Err(e) => {
                eprintln!("[agenthud-request-logs] 来源 {source} 趋势查询失败，已跳过: {e}");
                failed_sources.push(source.to_string());
            }
        }
        if let Err(e) =
            query_source_project_usage(&conn, source, from_ms, to_ms, &pricing.usd, fx, &mut project_acc)
        {
            eprintln!("[agenthud-request-logs] 来源 {source} 项目分组查询失败，已跳过: {e}");
            failed_sources.push(source.to_string());
        }
        if let Err(e) =
            query_source_session_usage(&conn, source, from_ms, to_ms, &pricing.usd, fx, &mut session_acc)
        {
            eprintln!("[agenthud-request-logs] 来源 {source} 会话分组查询失败，已跳过: {e}");
            failed_sources.push(source.to_string());
        }
        if include_heat {
            match query_source_heat(&conn, source, from_ms, to_ms) {
                Ok(cells) => heat_cells.push(cells),
                Err(e) => {
                    eprintln!("[agenthud-request-logs] 来源 {source} 时段热力图查询失败，已跳过: {e}");
                    failed_sources.push(source.to_string());
                }
            }
        }
        if let (Some(prev), Some((prev_from, prev_to))) = (&mut prev_summary, prev_window) {
            match query_source_model_usage(conn, source, prev_from, prev_to, &pricing.usd, fx) {
                Ok((rows, _, _)) => {
                    let totals = summarize_model_usage(&rows, 0, 0);
                    prev.requests = prev.requests.saturating_add(totals.requests);
                    prev.total_tokens = prev.total_tokens.saturating_add(totals.total_tokens);
                    prev.cost_usd += totals.cost_usd;
                    prev.cost_cny += totals.cost_cny;
                }
                Err(e) => {
                    eprintln!("[agenthud-request-logs] 来源 {source} 上一周期查询失败，环比不可用: {e}");
                    prev_summary = None;
                }
            }
        }
    }

    let mut summary = summarize_model_usage(&models, hit_numerator, hit_denominator);
    summary.total_requests = total_requests;
    summary.failed_requests = failed_requests;
    summary.cancelled_requests = cancelled_requests;
    summary.active_days = active_dates.len() as i64;
    let today = chrono::Local::now().date_naive();
    summary.streak_days = compute_streak_days(&streak_dates, today);
    if remote.is_some() && remote_from > 0 && summary.streak_days > 0 {
        let from_day = crate::local_day::local_naive_at(remote_from).map(|from| from.date());
        let checked_days = summary.streak_days as u64
            + u64::from(!streak_dates.contains(&today.format("%Y-%m-%d").to_string()));
        summary.streak_lower_bound = today.checked_sub_days(chrono::Days::new(checked_days))
            .zip(from_day)
            .is_some_and(|(gap, from)| gap < from);
    }
    summary.models_count = models.len();

    // 来源维度行：在截断前装配（截断只影响列表展示，bySource 要覆盖全部数据）
    let mut by_source: Vec<ModelUsageSourceRow> = Vec::new();
    for source in SOURCES {
        let (failed, cancelled, source_active_days) =
            status_by_source.get(source).copied().unwrap_or((0, 0, 0));
        let rows: Vec<&ModelUsageRow> =
            models.iter().filter(|row| row.source == source).collect();
        if rows.is_empty() && failed == 0 && cancelled == 0 {
            continue;
        }
        let mut item = ModelUsageSourceRow {
            source: source.to_string(),
            ..Default::default()
        };
        // 命中率分子分母逐行累加（分母口径与 query_source_model_usage 一致：
        // separate 源 = 输入 + 缓存读 + 缓存写，included 源 = 输入），不混算
        let separate_source = matches!(source, "claude" | "kimi");
        let mut denominator = 0i64;
        for row in rows {
            item.requests = item.requests.saturating_add(row.requests);
            item.input_tokens = item.input_tokens.saturating_add(row.input_tokens);
            item.output_tokens = item.output_tokens.saturating_add(row.output_tokens);
            item.cache_read_tokens = item.cache_read_tokens.saturating_add(row.cache_read_tokens);
            item.cache_write_tokens =
                item.cache_write_tokens.saturating_add(row.cache_write_tokens);
            item.total_tokens = item.total_tokens.saturating_add(row.total_tokens);
            item.cost_usd += row.cost_usd;
            item.cost_cny += row.cost_cny;
            denominator = denominator.saturating_add(if separate_source {
                row.input_tokens
                    .saturating_add(row.cache_read_tokens)
                    .saturating_add(row.cache_write_tokens)
            } else {
                row.input_tokens
            });
        }
        item.cache_hit_rate = (denominator > 0)
            .then(|| item.cache_read_tokens as f64 / denominator as f64);
        item.failed_requests = failed;
        item.cancelled_requests = cancelled;
        item.active_days = source_active_days;
        by_source.push(item);
    }
    // sources_count 与 bySource 保持一致：只出现在空模型名失败行里的来源
    // 也计入（原按模型行来源集合计算会漏掉它们）
    summary.sources_count = by_source.len();

    models.sort_by(|a, b| {
        b.total_tokens
            .cmp(&a.total_tokens)
            .then_with(|| b.requests.cmp(&a.requests))
            .then_with(|| a.source.cmp(&b.source))
            .then_with(|| a.model_id.cmp(&b.model_id))
    });
    let truncated = models.len() > MAX_MODEL_ROWS;
    if truncated {
        models.truncate(MAX_MODEL_ROWS);
    }
    failed_sources.sort();
    failed_sources.dedup();

    let (trend, _) = assemble_model_usage_trend(&trend_maps, bucket, from_ms, to_ms, fx);
    let projects = finalize_group_rows(project_acc, false, MAX_GROUP_ROWS);
    let sessions = finalize_group_rows(session_acc, true, MAX_GROUP_ROWS);
    let heat = include_heat
        .then(|| assemble_model_usage_heat(heat_days_for_window(from_ms, to_ms), &heat_cells));

    ModelUsageOverview {
        // range 由调用方（island_model_usage）按时间档覆写
        range: String::new(),
        from_ms,
        to_ms,
        currency: crate::pricing::load_currency(),
        summary,
        models,
        truncated,
        failed_sources,
        generated_at: chrono::Utc::now().timestamp_millis(),
        prev_summary,
        trend,
        by_source,
        codex_modes,
        projects,
        sessions,
        heat,
    }
}

// ===== 用量报告：缓存命中率对比（仅本机本地来源，纯只读汇总）=====
//
// 该查询只汇总两组相邻等长本地自然日窗口的原始 token 列，不导入、不迁移、
// 不读取请求明细，也不把远端设备数据混进本机口径。分子分母按来源逐行
// 求和后再求比，绝不平均各请求的命中率：
// - separate（claude / kimi）：分母 = Σ(input + cache_read + cache_write)
// - included（zcode / codex / dsh / opencode / minimaxcode）：分母 = Σinput
// 旧库缺缓存列、行级缓存字段为 NULL、负数或 included 缓存读取超过输入、
// 历史记录起点晚于上期起点、分母为 0 或样本缺失时均返回不可比较状态；
// 真实零命中是 denominator > 0 且分子为 0（不是不可比较，也不能被归零掩盖）。

pub(crate) const CACHE_HIT_COMPARISON_SOURCES: [&str; 7] = [
    "zcode",
    "codex",
    "claude",
    "kimi",
    "dsh",
    "opencode",
    "minimaxcode",
];

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
pub struct CacheHitPeriod {
    /// 窗口内全部用量行数（含缓存字段缺失/无效的行，便于核对样本口径）。
    pub requests: i64,
    /// 窗口内参与本来源分母/分子计算的完整样本数。
    pub known_samples: i64,
    /// 缓存读取 token；缺字段、不完整或不可信值为 None，真实零命中为 Some(0)。
    pub cache_read_tokens: Option<i64>,
    /// 分母 token；口径由来源的 basis 决定；分母为 0 时仍返回 Some(0)。
    pub denominator_tokens: Option<i64>,
    /// 按行加总后的命中率；分母为 0 / 缺字段 / 无效 / 无样本时为 None。
    pub cache_hit_rate: Option<f64>,
    /// ok | zero_denominator | missing_fields | invalid_tokens | no_data |
    /// insufficient_history | error
    pub status: String,
    /// 缺失的缓存列（或存在 NULL 缓存字段的列名）；用于界面限制说明。
    pub missing_fields: Vec<String>,
    /// 完整字段行中数值不可信（负数 / included 缓存读取超过输入）的行数。
    pub invalid_rows: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CacheHitSourceComparison {
    /// 后端来源名（与报告来源映射由前端完成）。
    pub source: String,
    /// included_input | separate_input_cache_read_cache_write
    pub basis: String,
    pub current: CacheHitPeriod,
    pub previous: CacheHitPeriod,
    /// 本期 − 上期，百分点；仅在双方 status == ok 且字段可信时给出。
    pub delta_percentage_points: Option<f64>,
    /// comparable | no_current | no_previous | no_data | insufficient_history |
    /// missing_fields | invalid_tokens | zero_denominator | error
    pub status: String,
    pub earliest_ms: Option<i64>,
    pub history_insufficient: bool,
    /// 仅为本期追加的状态/重试聚合；旧调用方或缓存对比单独查询时不填。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_outcomes: Option<RequestOutcomeSummary>,
}

/// 主窗口用量报告「失败与重试」的只读来源聚合。费用是失败/取消/含重试
/// 请求并集的估算，每行只计一次，不是额外重试费用。所有可选项在字段缺失、
/// NULL 或异常值时保持 None，不能用 0 代替。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RequestOutcomeSummary {
    /// ok | partial | missing_fields | no_data | error
    pub status: String,
    pub requests: i64,
    /// 调用/取消失败的已确认行数；NULL、未知状态、缺失字段不计入。
    pub failed_requests: Option<i64>,
    pub cancelled_requests: Option<i64>,
    /// retry_count > 0 的已确认请求数与记录的重试次数之和。
    pub retry_requests: Option<i64>,
    pub retry_attempts: Option<i64>,
    /// 失败 ∪ 取消 ∪ 含重试（去重）的已确认请求数；有未知行时只是已确认
    /// 子集（related_partial=true）。没有可确认的相关行且有未知行时为 None。
    pub related_requests: Option<i64>,
    pub related_cost_usd: Option<f64>,
    pub related_cost_cny: Option<f64>,
    pub related_priced_requests: i64,
    /// 已确认相关行中缺价或 Token 数据无效、无法计价的请求数。
    pub related_unpriced_requests: i64,
    pub related_invalid_token_rows: i64,
    /// 计价查询本身失败（与「缺价」或 Token 不完整分开，计数仍保留）。
    pub cost_error: bool,
    /// 状态/重试有缺列、NULL 或异常值时，相关计数与费用只是已确认子集。
    pub related_partial: bool,
    /// 旧库缺列；与列存在但行值为 NULL / 未知 / 异常区分。
    pub status_missing: bool,
    pub retry_missing: bool,
    pub status_unknown_rows: i64,
    pub retry_unknown_rows: i64,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
pub struct CacheHitComparison {
    pub from_ms: i64,
    pub to_ms: i64,
    pub prev_from_ms: i64,
    pub prev_to_ms: i64,
    pub sources: Vec<CacheHitSourceComparison>,
    /// 只包含本机来源名（库打开/查询失败），不含远端。
    pub failed_sources: Vec<String>,
}

fn cache_hit_basis(source: &str) -> &'static str {
    if crate::pricing::source_is_separate(source) {
        "separate_input_cache_read_cache_write"
    } else {
        "included_input"
    }
}

fn empty_cache_period(status: &str) -> CacheHitPeriod {
    CacheHitPeriod {
        status: status.to_string(),
        ..Default::default()
    }
}

fn no_data_cache_period() -> CacheHitPeriod {
    empty_cache_period("no_data")
}

fn cache_hit_source_error(source: &str) -> CacheHitSourceComparison {
    CacheHitSourceComparison {
        source: source.to_string(),
        basis: cache_hit_basis(source).to_string(),
        current: empty_cache_period("error"),
        previous: empty_cache_period("error"),
        delta_percentage_points: None,
        status: "error".to_string(),
        earliest_ms: None,
        history_insufficient: false,
        request_outcomes: None,
    }
}

fn cache_hit_source_no_data(source: &str) -> CacheHitSourceComparison {
    CacheHitSourceComparison {
        source: source.to_string(),
        basis: cache_hit_basis(source).to_string(),
        current: no_data_cache_period(),
        previous: no_data_cache_period(),
        delta_percentage_points: None,
        status: "no_data".to_string(),
        earliest_ms: None,
        history_insufficient: false,
        request_outcomes: None,
    }
}

fn cache_hit_required_columns(source: &str) -> Vec<&'static str> {
    let mut columns = vec!["input_tokens", "cache_read_input_tokens"];
    if crate::pricing::source_is_separate(source) {
        columns.push("cache_creation_input_tokens");
    }
    columns
}

/// 单窗口只读聚合：COUNT、NULL 计数、完整样本数与分子/分母 SUM 全部放在
/// 同一条 SQL，避免并发写入时请求数与分子分母来自不同快照。外层再放进
/// 同一只读事务，保证本期、上期与最早时间来自同一快照。
fn query_cache_hit_period(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    missing_columns: &[String],
) -> rusqlite::Result<CacheHitPeriod> {
    if !missing_columns.is_empty() {
        let requests: i64 = conn.query_row(
            "SELECT COUNT(*) FROM model_usage WHERE started_at >= ?1 AND started_at < ?2",
            params![from_ms, to_ms],
            |row| row.get(0),
        )?;
        return Ok(CacheHitPeriod {
            requests,
            known_samples: 0,
            cache_read_tokens: None,
            denominator_tokens: None,
            cache_hit_rate: None,
            status: if requests == 0 {
                "no_data"
            } else {
                "missing_fields"
            }
            .to_string(),
            missing_fields: missing_columns.to_vec(),
            invalid_rows: 0,
        });
    }

    let separate = crate::pricing::source_is_separate(source);
    let has_write_column =
        crate::db::has_column(conn, "model_usage", "cache_creation_input_tokens");
    let complete = if separate {
        "input_tokens IS NOT NULL AND cache_read_input_tokens IS NOT NULL \
         AND cache_creation_input_tokens IS NOT NULL"
    } else {
        "input_tokens IS NOT NULL AND cache_read_input_tokens IS NOT NULL"
    };
    let invalid = if separate {
        "input_tokens < 0 OR cache_read_input_tokens < 0 OR cache_creation_input_tokens < 0"
    } else if has_write_column {
        "input_tokens < 0 OR cache_read_input_tokens < 0 \
         OR cache_creation_input_tokens < 0 OR cache_read_input_tokens > input_tokens"
    } else {
        "input_tokens < 0 OR cache_read_input_tokens < 0 \
         OR cache_read_input_tokens > input_tokens"
    };

    let (
        requests,
        input_null,
        read_null,
        write_null,
        invalid_rows,
        known,
        input_sum,
        read_sum,
        write_sum,
    ): (i64, i64, i64, i64, i64, i64, i64, i64, i64) = if separate {
        conn.query_row(
            &format!(
                "SELECT COUNT(*), \
                    COALESCE(SUM(CASE WHEN input_tokens IS NULL THEN 1 ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN cache_read_input_tokens IS NULL THEN 1 ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN cache_creation_input_tokens IS NULL THEN 1 ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN {complete} AND ({invalid}) THEN 1 ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN {complete} THEN 1 ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN {complete} THEN MAX(COALESCE(input_tokens,0),0) ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN {complete} THEN MAX(COALESCE(cache_read_input_tokens,0),0) ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN {complete} THEN MAX(COALESCE(cache_creation_input_tokens,0),0) ELSE 0 END),0) \
                 FROM model_usage WHERE started_at >= ?1 AND started_at < ?2"
            ),
            params![from_ms, to_ms],
            |row| {
                Ok((
                    row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?,
                    row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?,
                ))
            },
        )?
    } else {
        let (requests, input_null, read_null, invalid_rows, known, input_sum, read_sum): (
            i64, i64, i64, i64, i64, i64, i64,
        ) = conn.query_row(
            &format!(
                "SELECT COUNT(*), \
                    COALESCE(SUM(CASE WHEN input_tokens IS NULL THEN 1 ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN cache_read_input_tokens IS NULL THEN 1 ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN {complete} AND ({invalid}) THEN 1 ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN {complete} THEN 1 ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN {complete} THEN MAX(COALESCE(input_tokens,0),0) ELSE 0 END),0), \
                    COALESCE(SUM(CASE WHEN {complete} THEN MAX(COALESCE(cache_read_input_tokens,0),0) ELSE 0 END),0) \
                 FROM model_usage WHERE started_at >= ?1 AND started_at < ?2"
            ),
            params![from_ms, to_ms],
            |row| {
                Ok((
                    row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?,
                    row.get(4)?, row.get(5)?, row.get(6)?,
                ))
            },
        )?;
        (
            requests,
            input_null,
            read_null,
            0,
            invalid_rows,
            known,
            input_sum,
            read_sum,
            0,
        )
    };

    if requests == 0 {
        return Ok(no_data_cache_period());
    }
    let mut missing_fields = Vec::new();
    if input_null > 0 {
        missing_fields.push("input_tokens".to_string());
    }
    if read_null > 0 {
        missing_fields.push("cache_read_input_tokens".to_string());
    }
    if separate && write_null > 0 {
        missing_fields.push("cache_creation_input_tokens".to_string());
    }
    if known < requests {
        return Ok(CacheHitPeriod {
            requests,
            known_samples: known,
            cache_read_tokens: None,
            denominator_tokens: None,
            cache_hit_rate: None,
            status: "missing_fields".to_string(),
            missing_fields,
            invalid_rows,
        });
    }
    if invalid_rows > 0 {
        return Ok(CacheHitPeriod {
            requests,
            known_samples: known,
            cache_read_tokens: None,
            denominator_tokens: None,
            cache_hit_rate: None,
            status: "invalid_tokens".to_string(),
            missing_fields,
            invalid_rows,
        });
    }
    let denominator = if separate {
        input_sum.saturating_add(read_sum).saturating_add(write_sum)
    } else {
        input_sum
    };
    let rate = (denominator > 0).then(|| read_sum as f64 / denominator as f64);
    Ok(CacheHitPeriod {
        requests,
        known_samples: known,
        cache_read_tokens: Some(read_sum),
        denominator_tokens: Some(denominator),
        cache_hit_rate: rate,
        status: if denominator > 0 {
            "ok"
        } else {
            "zero_denominator"
        }
        .to_string(),
        missing_fields,
        invalid_rows,
    })
}

#[cfg(test)]
fn query_cache_hit_source(
    conn: Option<&Connection>,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    prev_from_ms: i64,
    prev_to_ms: i64,
) -> rusqlite::Result<CacheHitSourceComparison> {
    let Some(conn) = conn else {
        return Ok(cache_hit_source_no_data(source));
    };
    // 本期、上期与最早时间在同一只读事务中读取，避免两期来自不同写入快照。
    let tx = conn.unchecked_transaction()?;
    let row = query_cache_hit_source_in_tx(
        &tx, source, from_ms, to_ms, prev_from_ms, prev_to_ms,
    )?;
    tx.commit()?;
    Ok(row)
}

fn query_cache_hit_source_in_tx(
    tx: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    prev_from_ms: i64,
    prev_to_ms: i64,
) -> rusqlite::Result<CacheHitSourceComparison> {
    let earliest_ms: Option<i64> =
        tx.query_row("SELECT MIN(started_at) FROM model_usage", [], |row| {
            row.get(0)
        })?;
    let missing_columns: Vec<String> = cache_hit_required_columns(source)
        .into_iter()
        .filter(|column| !crate::db::has_column(tx, "model_usage", column))
        .map(str::to_string)
        .collect();
    let current = query_cache_hit_period(tx, source, from_ms, to_ms, &missing_columns)?;
    let mut previous =
        query_cache_hit_period(tx, source, prev_from_ms, prev_to_ms, &missing_columns)?;
    // 历史覆盖以来源库最早记录时间判断；不晚于上期起点才视为覆盖完整。
    // 无法检测中间断档（来源库无更细覆盖元数据），界面限制说明会写明。
    let history_insufficient = earliest_ms.is_some_and(|earliest| earliest > prev_from_ms);
    if history_insufficient
        && matches!(
            previous.status.as_str(),
            "ok" | "zero_denominator" | "no_data"
        )
    {
        previous.status = "insufficient_history".to_string();
        previous.cache_read_tokens = None;
        previous.denominator_tokens = None;
        previous.cache_hit_rate = None;
    }
    let status = if current.status == "missing_fields"
        || previous.status == "missing_fields"
        || !current.missing_fields.is_empty()
        || !previous.missing_fields.is_empty()
    {
        "missing_fields"
    } else if current.status == "invalid_tokens" || previous.status == "invalid_tokens" {
        "invalid_tokens"
    } else if current.status == "no_data" && previous.status == "no_data" {
        "no_data"
    } else if history_insufficient {
        "insufficient_history"
    } else if current.status == "no_data" {
        "no_current"
    } else if previous.status == "no_data" {
        "no_previous"
    } else if current.status == "zero_denominator" || previous.status == "zero_denominator" {
        "zero_denominator"
    } else {
        "comparable"
    };
    let delta_percentage_points = if status == "comparable" {
        current
            .cache_hit_rate
            .zip(previous.cache_hit_rate)
            .map(|(now, before)| (now - before) * 100.0)
    } else {
        None
    };
    Ok(CacheHitSourceComparison {
        source: source.to_string(),
        basis: cache_hit_basis(source).to_string(),
        current,
        previous,
        delta_percentage_points,
        status: status.to_string(),
        earliest_ms,
        history_insufficient,
        request_outcomes: None,
    })
}

fn request_outcome_placeholder(status: &str) -> RequestOutcomeSummary {
    RequestOutcomeSummary {
        status: status.to_string(),
        requests: 0,
        failed_requests: None,
        cancelled_requests: None,
        retry_requests: None,
        retry_attempts: None,
        related_requests: None,
        related_cost_usd: None,
        related_cost_cny: None,
        related_priced_requests: 0,
        related_unpriced_requests: 0,
        related_invalid_token_rows: 0,
        cost_error: false,
        related_partial: false,
        status_missing: false,
        retry_missing: false,
        status_unknown_rows: 0,
        retry_unknown_rows: 0,
    }
}

fn request_outcome_no_data() -> RequestOutcomeSummary {
    request_outcome_placeholder("no_data")
}

fn request_outcome_error() -> RequestOutcomeSummary {
    request_outcome_placeholder("error")
}

fn request_outcome_missing_fields(requests: i64) -> RequestOutcomeSummary {
    if requests == 0 {
        return request_outcome_no_data();
    }
    RequestOutcomeSummary {
        status: "missing_fields".to_string(),
        requests,
        failed_requests: None,
        cancelled_requests: None,
        retry_requests: None,
        retry_attempts: None,
        related_requests: None,
        related_cost_usd: None,
        related_cost_cny: None,
        related_priced_requests: 0,
        related_unpriced_requests: 0,
        related_invalid_token_rows: 0,
        cost_error: false,
        related_partial: true,
        status_missing: true,
        retry_missing: true,
        status_unknown_rows: requests,
        retry_unknown_rows: requests,
    }
}

struct RelatedOutcomeCost {
    usd: f64,
    priced: i64,
    unpriced: i64,
    invalid_tokens: i64,
}

/// 只对已确认属于「失败 / 取消 / 含重试」并集的行计价。先按模型汇总逐行
/// 计费权重，再复用共享 `price_cost` 与当前价格表；每个相关请求只计一次。
/// 缺 Token 字段、NULL、非整数或负数 token 的行不按免费计价。
fn query_related_outcome_cost(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    related_predicate: &str,
    related_count: i64,
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
) -> rusqlite::Result<RelatedOutcomeCost> {
    let required = [
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
    ];
    if required
        .iter()
        .any(|column| !crate::db::has_column(conn, "model_usage", column))
    {
        return Ok(RelatedOutcomeCost {
            usd: 0.0,
            priced: 0,
            unpriced: related_count,
            invalid_tokens: related_count,
        });
    }
    let tokens = usage_token_sql(conn, source);
    let separate = crate::pricing::source_is_separate(source);
    let mut token_valid = String::from(
        "typeof(input_tokens) = 'integer' AND input_tokens >= 0 \
         AND typeof(output_tokens) = 'integer' AND output_tokens >= 0 \
         AND typeof(cache_read_input_tokens) = 'integer' AND cache_read_input_tokens >= 0 \
         AND typeof(cache_creation_input_tokens) = 'integer' AND cache_creation_input_tokens >= 0",
    );
    if !separate {
        token_valid.push_str(" AND cache_read_input_tokens <= input_tokens");
    }
    let valid = token_valid.as_str();
    let mut stmt = conn.prepare(&format!(
        "SELECT COALESCE(model_id,''), COUNT(*), \
                COALESCE(SUM(CASE WHEN {valid} THEN 1 ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {valid} THEN {non_cache} ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {valid} THEN {cache_read} ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {valid} THEN {cache_write} ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {valid} THEN {output} ELSE 0 END),0) \
         FROM model_usage \
         WHERE started_at >= ?1 AND started_at < ?2 AND ({related_predicate}) \
         GROUP BY COALESCE(model_id,'')",
        valid = valid,
        non_cache = &tokens.billed_non_cache_input,
        cache_read = &tokens.billed_cache_read,
        cache_write = &tokens.billed_cache_write,
        output = &tokens.billed_output,
    ))?;
    let rows = stmt.query_map(params![from_ms, to_ms], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, i64>(6)?,
        ))
    })?;
    let mut cost = RelatedOutcomeCost {
        usd: 0.0,
        priced: 0,
        unpriced: 0,
        invalid_tokens: 0,
    };
    for row in rows {
        let (model_id, total, valid, non_cache, cache_read, cache_write, output) = row?;
        let invalid = total.saturating_sub(valid).max(0);
        cost.invalid_tokens = cost.invalid_tokens.saturating_add(invalid);
        cost.unpriced = cost.unpriced.saturating_add(invalid);
        if valid <= 0 {
            continue;
        }
        match lookup_model_price(&model_id, pricing) {
            Some(price) => {
                cost.priced = cost.priced.saturating_add(valid);
                cost.usd += price_cost_from_billing_weights(
                    separate,
                    price,
                    BillingWeights {
                        non_cache_input: non_cache,
                        cache_read,
                        cache_write,
                        output,
                    },
                );
            }
            None => cost.unpriced = cost.unpriced.saturating_add(valid),
        }
    }
    Ok(cost)
}

/// 本期单个来源的状态/重试计数与并集估算费用。所有证据来自一次只读快照；
/// 缺失列、NULL、未知状态、异常重试值不等同于真实 0，也不会产生相关费用。
fn query_request_outcome(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
    fx: f64,
) -> rusqlite::Result<RequestOutcomeSummary> {
    let status_present = crate::db::has_column(conn, "model_usage", "status");
    let retry_present = crate::db::has_column(conn, "model_usage", "retry_count");
    let status_known = if status_present {
        "status IN ('completed','cancelled','error')"
    } else {
        "0"
    };
    let status_unknown = if status_present {
        "(status IS NULL OR status NOT IN ('completed','cancelled','error'))"
    } else {
        "1"
    };
    let failed = if status_present {
        "(status = 'error')"
    } else {
        "0"
    };
    let cancelled = if status_present {
        "(status = 'cancelled')"
    } else {
        "0"
    };
    let retry_valid = if retry_present {
        "(retry_count IS NOT NULL AND typeof(retry_count) = 'integer' AND retry_count >= 0)"
    } else {
        "0"
    };
    let retry_unknown = if retry_present {
        "(NOT (retry_count IS NOT NULL AND typeof(retry_count) = 'integer' AND retry_count >= 0))"
    } else {
        "1"
    };
    let retry_positive = if retry_present {
        "(retry_count IS NOT NULL AND typeof(retry_count) = 'integer' AND retry_count > 0)"
    } else {
        "0"
    };
    let retry_attempts = if retry_present {
        "CASE WHEN retry_count IS NOT NULL AND typeof(retry_count) = 'integer' AND retry_count > 0 \
           THEN retry_count ELSE 0 END"
    } else {
        "0"
    };
    let related = if status_present && retry_present {
        "(status IN ('error','cancelled') OR \
          (retry_count IS NOT NULL AND typeof(retry_count) = 'integer' AND retry_count > 0))"
    } else if status_present {
        "status IN ('error','cancelled')"
    } else if retry_present {
        "(retry_count IS NOT NULL AND typeof(retry_count) = 'integer' AND retry_count > 0)"
    } else {
        "0"
    };
    let sql = format!(
        "SELECT COUNT(*), \
                COALESCE(SUM(CASE WHEN {failed} THEN 1 ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {cancelled} THEN 1 ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {status_unknown} THEN 1 ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {status_known} THEN 1 ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {retry_unknown} THEN 1 ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {retry_valid} THEN 1 ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {retry_positive} THEN 1 ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {retry_positive} THEN {retry_attempts} ELSE 0 END),0), \
                COALESCE(SUM(CASE WHEN {related} THEN 1 ELSE 0 END),0) \
         FROM model_usage WHERE started_at >= ?1 AND started_at < ?2"
    );
    let (
        requests,
        failed_count,
        cancelled_count,
        status_unknown_rows,
        status_known_rows,
        retry_unknown_rows,
        retry_valid_rows,
        retry_positive_count,
        retry_attempts_sum,
        related_count,
    ): (i64, i64, i64, i64, i64, i64, i64, i64, i64, i64) =
        conn.query_row(&sql, params![from_ms, to_ms], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
                row.get(7)?,
                row.get(8)?,
                row.get(9)?,
            ))
        })?;
    if requests == 0 {
        return Ok(request_outcome_no_data());
    }
    let failed_requests = (status_present && status_known_rows > 0).then_some(failed_count);
    let cancelled_requests = (status_present && status_known_rows > 0).then_some(cancelled_count);
    let retry_requests = (retry_present && retry_valid_rows > 0).then_some(retry_positive_count);
    let retry_attempts = (retry_present && retry_valid_rows > 0).then_some(retry_attempts_sum);
    let uncertain = !status_present
        || !retry_present
        || status_unknown_rows > 0
        || retry_unknown_rows > 0;
    let related_partial = uncertain;
    let mut cost_failed = false;
    let (
        related_requests,
        related_cost_usd,
        related_cost_cny,
        priced,
        unpriced,
        invalid_tokens,
    ) = if related_count == 0 {
        if uncertain {
            (None, None, None, 0, 0, 0)
        } else {
            (Some(0), Some(0.0), Some(0.0), 0, 0, 0)
        }
    } else {
        match query_related_outcome_cost(
            conn,
            source,
            from_ms,
            to_ms,
            &related,
            related_count,
            pricing,
        ) {
            Ok(cost) => {
                let usd = (cost.priced > 0).then_some(cost.usd);
                let cny = usd.and_then(|usd| (fx.is_finite() && fx > 0.0).then_some(usd * fx));
                (
                    Some(related_count),
                    usd,
                    cny,
                    cost.priced,
                    cost.unpriced,
                    cost.invalid_tokens,
                )
            }
            Err(error) => {
                // 计数已经在上面读到；计价失败只是费用不可用，不能连带丢失
                // 已确认的失败/取消/重试计数。宁可不展示费用，也不按免费处理。
                eprintln!(
                    "[agenthud-request-logs] 失败与重试分析来源 {source} 计价失败: {error}"
                );
                cost_failed = true;
                (Some(related_count), None, None, 0, related_count, 0)
            }
        }
    };
    let status = if !status_present && !retry_present {
        "missing_fields"
    } else if uncertain || cost_failed {
        "partial"
    } else {
        "ok"
    };
    Ok(RequestOutcomeSummary {
        status: status.to_string(),
        requests,
        failed_requests,
        cancelled_requests,
        retry_requests,
        retry_attempts,
        related_requests,
        related_cost_usd,
        related_cost_cny,
        related_priced_requests: priced,
        related_unpriced_requests: unpriced,
        related_invalid_token_rows: invalid_tokens,
        cost_error: cost_failed,
        related_partial,
        status_missing: !status_present,
        retry_missing: !retry_present,
        status_unknown_rows,
        retry_unknown_rows,
    })
}

fn query_cache_hit_and_outcomes_source(
    conn: Option<&Connection>,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    prev_from_ms: i64,
    prev_to_ms: i64,
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
    fx: f64,
) -> (
    Result<CacheHitSourceComparison, String>,
    Result<RequestOutcomeSummary, String>,
) {
    let Some(conn) = conn else {
        return (
            Ok(cache_hit_source_no_data(source)),
            Ok(request_outcome_no_data()),
        );
    };
    let tx = match conn.unchecked_transaction() {
        Ok(tx) => tx,
        Err(error) => {
            let message = error.to_string();
            return (Err(message.clone()), Err(message));
        }
    };
    let cache_result = query_cache_hit_source_in_tx(
        &tx, source, from_ms, to_ms, prev_from_ms, prev_to_ms,
    )
    .map_err(|error| error.to_string());
    // 两个聚合分别保留结果。旧库完全没有状态/重试列时直接复用缓存查询已经
    // 得到的本期请求数，不再为同一来源额外扫一遍无字段表。
    let status_present = crate::db::has_column(&tx, "model_usage", "status");
    let retry_present = crate::db::has_column(&tx, "model_usage", "retry_count");
    let outcome_result = if !status_present && !retry_present {
        if let Ok(row) = &cache_result {
            Ok(request_outcome_missing_fields(row.current.requests))
        } else {
            query_request_outcome(&tx, source, from_ms, to_ms, pricing, fx)
                .map_err(|error| error.to_string())
        }
    } else {
        query_request_outcome(&tx, source, from_ms, to_ms, pricing, fx)
            .map_err(|error| error.to_string())
    };
    // 只读事务无需写盘；提交失败也不丢弃已读到的两个独立结果。
    let _ = tx.commit();
    (cache_result, outcome_result)
}

fn cache_comparison_day_span(start_ms: i64, end_ms: i64) -> Option<i64> {
    let start = crate::local_day::local_naive_at(start_ms)?.date();
    let end = crate::local_day::local_naive_at(end_ms)?.date();
    Some(end.signed_duration_since(start).num_days())
}

fn validate_cache_comparison_windows(
    from_ms: i64,
    to_ms: i64,
    prev_from_ms: i64,
    prev_to_ms: i64,
) -> Result<(), String> {
    if to_ms <= from_ms || prev_from_ms >= prev_to_ms || prev_to_ms != from_ms {
        return Err("缓存命中率对比需要相邻的半开区间".to_string());
    }
    let current_days = cache_comparison_day_span(from_ms, to_ms)
        .ok_or_else(|| "缓存命中率对比的本地日期超出可表示范围".to_string())?;
    let previous_days = cache_comparison_day_span(prev_from_ms, prev_to_ms)
        .ok_or_else(|| "缓存命中率对比的本地日期超出可表示范围".to_string())?;
    if current_days <= 0 || previous_days != current_days {
        return Err("缓存命中率对比需要两个等长的本地自然日区间".to_string());
    }
    Ok(())
}

fn collect_cache_hit_comparison_with<F>(
    from_ms: i64,
    to_ms: i64,
    prev_from_ms: i64,
    prev_to_ms: i64,
    requested_sources: &[String],
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
    fx_rate: f64,
    mut open: F,
) -> Result<CacheHitComparison, String>
where
    F: FnMut(&str) -> Result<Option<Connection>, String>,
{
    validate_cache_comparison_windows(from_ms, to_ms, prev_from_ms, prev_to_ms)?;
    // 白名单：只允许固定的本机报告来源；重复项去重、输出按固定来源顺序。
    if requested_sources
        .iter()
        .any(|source| !CACHE_HIT_COMPARISON_SOURCES.contains(&source.as_str()))
    {
        return Err("缓存命中率对比包含不支持的来源".to_string());
    }
    let selected: Vec<&str> = CACHE_HIT_COMPARISON_SOURCES
        .iter()
        .copied()
        .filter(|source| {
            requested_sources
                .iter()
                .any(|requested| requested == source)
        })
        .collect();
    let mut sources = Vec::with_capacity(selected.len());
    let mut failed_sources = Vec::new();
    for source in selected {
        let (cache_result, outcome_result) = match open(source) {
            Ok(conn) => query_cache_hit_and_outcomes_source(
                conn.as_ref(),
                source,
                from_ms,
                to_ms,
                prev_from_ms,
                prev_to_ms,
                pricing,
                fx_rate,
            ),
            Err(error) => (Err(error.clone()), Err(error)),
        };
        let mut failed = false;
        let mut row = match cache_result {
            Ok(row) => row,
            Err(error) => {
                eprintln!(
                    "[agenthud-request-logs] 缓存命中率对比来源 {source} 查询失败: {error}"
                );
                failed = true;
                cache_hit_source_error(source)
            }
        };
        row.request_outcomes = Some(match outcome_result {
            Ok(outcome) => outcome,
            Err(error) => {
                eprintln!(
                    "[agenthud-request-logs] 失败与重试分析来源 {source} 查询失败: {error}"
                );
                failed = true;
                request_outcome_error()
            }
        });
        if failed {
            failed_sources.push(source.to_string());
        }
        sources.push(row);
    }
    Ok(CacheHitComparison {
        from_ms,
        to_ms,
        prev_from_ms,
        prev_to_ms,
        sources,
        failed_sources,
    })
}

/// 直接打开已有来源库。只读标志也覆盖文件在 exists 检查后消失的情况。
fn open_source_read_only(source: &str) -> Result<Option<Connection>, String> {
    let path = if source == "zcode" {
        match crate::db::db_path() {
            Ok(path) => path,
            Err(_) => return Ok(None),
        }
    } else {
        source_db_path(source)?
    };
    if !path.exists() {
        return Ok(None);
    }
    let conn = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("只读打开来源库失败: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|e| format!("设置只读 busy_timeout 失败: {e}"))?;
    Ok(Some(conn))
}

/// 主窗口报告「缓存命中率对比」+「失败与重试」专用：单次 IPC 汇总两个
/// 相邻等长本地自然日区间，仅读调用方可见来源的本地派生/主库聚合，不触发
/// 导入、不拉取远端、不读取明细行。`requested_sources` 是前端按来源可见性
/// 筛选后的白名单；未列入的来源不会打开或查询，结果也只含这些来源。
/// 本期状态/重试与缓存对比共用同一白名单、校验和逐来源只读事务；费用按当前
/// 价格表与汇率估算。价格表/汇率由 Tauri 命令在阻塞线程读取后传入。
pub fn collect_cache_hit_comparison(
    from_ms: i64,
    to_ms: i64,
    prev_from_ms: i64,
    prev_to_ms: i64,
    requested_sources: &[String],
    pricing: &BTreeMap<String, crate::pricing::ModelPrice>,
    fx_rate: f64,
) -> Result<CacheHitComparison, String> {
    collect_cache_hit_comparison_with(
        from_ms,
        to_ms,
        prev_from_ms,
        prev_to_ms,
        requested_sources,
        pricing,
        fx_rate,
        open_source_read_only,
    )
}

/// 单来源查询：(该来源区间内的全范围聚合, 按 started_at DESC 的前 limit 行)。
/// 库不存在返回 (空聚合, 空)；其余错误上报给调用方记录并跳过。
///
/// pub(crate)：session_inspect（会话页）复用同一批来源、同一套 SQL 与行契约，
/// 只是把行按会话重新分组——不另写一份 per-source 查询，口径不分叉。
pub(crate) fn query_source(
    source: &str,
    from_ms: i64,
    to_ms: i64,
    model: Option<&str>,
    limit: i64,
) -> Result<(SourceTotals, Vec<RequestLogRow>), String> {
    let Some(conn) = open_source(source)? else {
        return Ok((SourceTotals::default(), Vec::new()));
    };
    query_source_at(&conn, source, from_ms, to_ms, model, limit)
}

pub(crate) fn query_source_at(
    conn: &Connection,
    source: &str,
    from_ms: i64,
    to_ms: i64,
    model: Option<&str>,
    limit: i64,
) -> Result<(SourceTotals, Vec<RequestLogRow>), String> {
    let totals = query_source_totals(conn, source, from_ms, to_ms, model)
        .map_err(|e| format!("统计 {source} 请求条数失败: {e}"))?;
    if totals.requests == 0 {
        return Ok((totals, Vec::new()));
    }
    let sql = format!(
        "SELECT {} FROM model_usage {WHERE_LOG} ORDER BY started_at DESC LIMIT ?4",
        select_list(conn, source)
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("准备 {source} 请求日志查询失败: {e}"))?;
    let rows = stmt
        .query_map(params![from_ms, to_ms, model, limit], |row| {
            row_to_log(row, source)
        })
        .map_err(|e| format!("读取 {source} 请求日志失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 {source} 请求日志失败: {e}"))?;
    Ok((totals, rows))
}

/// 单来源的模型计数（get_request_log_models 用；库不存在返回空）
fn query_source_models(
    source: &str,
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<RequestLogModelCount>, String> {
    let Some(conn) = open_source(source)? else {
        return Ok(Vec::new());
    };
    query_source_models_at(&conn, from_ms, to_ms)
}

/// `query_source_models` 的纯查询内核（连接注入版，供单元测试）。
fn query_source_models_at(
    conn: &Connection,
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<RequestLogModelCount>, String> {
    let mut stmt = conn
        .prepare(
            // 空模型名不进筛选清单（Claude 历史失败行的模型名三级回退全部
            // 失败时为空串；其它来源本就没有空名行，过滤是 no-op，行为不变）
            "SELECT COALESCE(model_id,''), COUNT(*) FROM model_usage \
             WHERE started_at >= ?1 AND started_at < ?2 AND COALESCE(model_id,'') != '' \
             GROUP BY model_id ORDER BY 2 DESC",
        )
        .map_err(|e| format!("准备模型清单查询失败: {e}"))?;
    let rows = stmt
        .query_map(params![from_ms, to_ms], |row| {
            Ok(RequestLogModelCount {
                model_id: row.get(0)?,
                count: row.get(1)?,
            })
        })
        .map_err(|e| format!("读取来源模型清单失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取来源模型清单失败: {e}"))?;
    Ok(rows)
}

// ===== 全部设备口径（scope = "all"）：远端一路的接入 =====

/// 远端单条明细 → 请求日志行：按真实 source 归并进对应来源路，因此 source /
/// model / token 各字段与本地行同语义直接透传；耗时 / 首字自 proto 8 起
/// 透传（服务端回传来源库真实 duration_ms / time_to_first_token_ms；
/// 旧服务端不返回 → None）。速度优先使用同步证据，旧记录按来源耗时口径计算。
/// ZCode 的数据库首字估算需要本机的绝对时刻。project 取 project_display、退回
/// project_key；花费由调用方对当前页统一折算，此置 0；
/// device 带回设备 id 供前端展示归属。行键 = "{source}|{device_id}|{local_rowid}"
///（(device_id, local_rowid) 与服务端主键同构，同一行刷新前后键不变）。
fn remote_row_to_log(record: &crate::sync::RemoteUsageRecord) -> RequestLogRow {
    let speed = record.speed_evidence.as_ref()
        .map(|e| e.speed(record.output_tokens, record.started_at))
        .unwrap_or_else(|| record.duration_ms.and_then(|duration| crate::token_speed::duration_speed(
            record.output_tokens, duration, crate::token_speed::duration_quality(&record.source), record.started_at)));
    RequestLogRow {
        source: record.source.clone(),
        started_at: record.started_at,
        model_id: record.model_id.clone(),
        provider_id: record.provider_id.clone(),
        input_tokens: record.input_tokens,
        output_tokens: record.output_tokens,
        cache_read_tokens: record.cache_read_input_tokens,
        cache_write_tokens: record.cache_creation_input_tokens,
        reasoning_tokens: record.reasoning_tokens,
        total_tokens: record.computed_total_tokens,
        cost_usd: 0.0,
        cost_cny: 0.0,
        session_id: record.session_id.clone(),
        project: record
            .project_display
            .clone()
            .filter(|p| !p.is_empty())
            .or_else(|| record.project_key.clone()),
        duration_ms: record.duration_ms.filter(|value| *value > 0.0),
        ttft_ms: record.time_to_first_token_ms.filter(|value| *value > 0.0),
        speed_tps: speed.as_ref().map(|s| s.value),
        speed_quality: speed.map(|s| s.quality),
        first_token_estimated_tps: None,
        device: Some(record.device_id.clone()),
        row_key: format!("{}|{}|{}", record.source, record.device_id, record.local_rowid),
        // 状态扩展列（proto 10 起服务端回传；旧服务端不返回 → None / 0，
        // 远端行按未知态展示）：status 沿用 normalize_status 白名单归一，
        // error_code 空串防御性归 None，timing_estimated None 当 false。
        // 速度逻辑不变：优先 speed_evidence（含「明确不可用」的空 span
        // 证据，失败行因此不再按总耗时回退出速度），其次按 duration_ms
        // 算请求均速。
        status: normalize_status(record.status.as_deref()),
        error_code: record.error_code.clone().filter(|code| !code.is_empty()),
        retry_count: record.retry_count,
        timing_estimated: record.timing_estimated.unwrap_or(false),
        service_tier: record.service_tier.as_deref()
            .filter(|_| record.source == "codex")
            .and_then(crate::codex_quota_analysis::normalized_tier)
            .map(str::to_owned),
    }
}

/// 把远端 /usage_records 响应按行的真实 source 分桶进对应来源路：返回每个
/// 来源的（全范围聚合, 按 started_at DESC 的明细行）。聚合来自服务端
/// by_model（按 source + provider + model 分组，这里按 source 归并成
/// SourceTotals，与本地逐源聚合同形态，merge_summaries 与分源缓存命中率
/// 口径直接复用）；明细行保持服务端返回序（该 source 内 started_at DESC）。
/// 不在本次来源集合里的 source（如 cursor——本页无该来源路）跳过，与
/// 「本页不含 Cursor」的既有口径一致；空模型名的分组计入 token 总和但不进
/// 成本折算输入（无价格模型本就贡献 0）。
fn split_remote_records(
    resp: crate::sync::RemoteUsageRecords,
    sources: &[&'static str],
) -> Vec<(&'static str, SourceTotals, Vec<RequestLogRow>)> {
    let mut lanes: Vec<(&'static str, SourceTotals, Vec<RequestLogRow>)> = sources
        .iter()
        .filter(|s| is_remote_source(s))
        .map(|s| (*s, SourceTotals::default(), Vec::new()))
        .collect();
    for group in &resp.by_model {
        let Some(index) = lanes.iter().position(|(s, _, _)| *s == group.source) else {
            continue;
        };
        let (_, totals, _) = &mut lanes[index];
        totals.requests += group.requests;
        totals.input_tokens += group.input_tokens;
        totals.output_tokens += group.output_tokens;
        totals.cache_read_tokens += group.cache_read_tokens;
        totals.cache_write_tokens += group.cache_write_tokens;
        totals.total_tokens += group.total_tokens;
        if !group.model_id.is_empty() {
            totals.by_model.push(ModelTokens {
                model_id: group.model_id.clone(),
                input_tokens: group.input_tokens,
                output_tokens: group.output_tokens,
                cache_read_tokens: group.cache_read_tokens,
                total_tokens: group.total_tokens,
                cache_write_tokens: group.cache_write_tokens,
                billing: None,
            });
        }
    }
    for record in &resp.rows {
        if let Some(index) = lanes.iter().position(|(s, _, _)| *s == record.source) {
            lanes[index].2.push(remote_row_to_log(record));
        }
    }
    lanes
}

/// 远端分桶结果并入归并集合：聚合并入对应来源路的 SourceTotals（本地该源
/// 失败没有条目时远端独立成条目，merge_summaries 的分源口径不受影响），
/// 明细行并入全局归并前列表。
fn merge_remote_lanes(
    totals: &mut Vec<(&'static str, SourceTotals)>,
    rows: &mut Vec<RequestLogRow>,
    lanes: Vec<(&'static str, SourceTotals, Vec<RequestLogRow>)>,
) {
    for (source, source_totals, source_rows) in lanes {
        if let Some((_, slot)) = totals.iter_mut().find(|(s, _)| *s == source) {
            slot.accumulate(source_totals);
        } else {
            totals.push((source, source_totals));
        }
        rows.extend(source_rows);
    }
}

/// 构造远端 /usage_records 请求（纯函数，可测接缝）：
/// - `device = None`（全部设备口径）：`exclude_device` = 本机（本机记录本地
///   直读，必须排除，否则与本机直读数据重复）；
/// - `device = Some(id)`（具体设备筛选）：改带 `devices = <id>`、不再 exclude
///   本机——服务端 devices 参数优先级高于 exclude_device，传了就按它查。
fn remote_records_request(
    sources: &[&'static str],
    from_ms: i64,
    to_ms: i64,
    model: Option<&str>,
    limit: i64,
    device: Option<&str>,
    local_device_id: &str,
) -> crate::sync::RemoteUsageRecordsRequest {
    let single = sources.len() == 1;
    crate::sync::RemoteUsageRecordsRequest {
        from_ms,
        to_ms,
        source: if single {
            sources[0].to_string()
        } else {
            String::new()
        },
        model_id: model.unwrap_or("").to_string(),
        devices: device.unwrap_or("").to_string(),
        exclude_device: if device.is_some() {
            String::new()
        } else {
            local_device_id.to_string()
        },
        limit,
        offset: 0,
    }
}

/// 远端一路的取数（scope = "all" 或具体设备筛选时）：同步未启用 / 未注册
/// 设备直接 Err（调用方把 "remote" 计入 failed_sources 弱提示，本机数据照常
/// 展示）。行数上限：单来源筛选与本地单源一致（服务端按该 source 过滤）；
/// 全部来源时一次请求拉 limit×源数 行——服务端全局排序后客户端按真实
/// source 分桶，可证明每源仍能取足自身的前 limit 名，归并切页正确：任一行
/// 若属于归并后前 limit 名，则新于它的行不足 limit；若它不在全局前
/// limit×N 名内，则新于它的行 ≥ limit×N，其中同源至多 limit−1，其余 ≥
/// limit×(N−1)+1 来自其他源，合计 ≥ limit，矛盾。上限同样夹到
/// MAX_FETCH_ROWS（与服务端 5000 夹紧一致，深页行为对齐本地单源的既有折衷）。
fn fetch_remote_lane(
    sources: &[&'static str],
    from_ms: i64,
    to_ms: i64,
    model: Option<&str>,
    limit: i64,
    device: Option<&str>,
) -> Result<crate::sync::RemoteUsageRecords, String> {
    if !sources.iter().any(|s| is_remote_source(s)) {
        return Ok(Default::default());
    }
    let cfg = crate::sync::load_sync_config()?;
    fetch_remote_lane_with_config(
        &cfg,
        sources,
        from_ms,
        to_ms,
        model,
        limit,
        device,
        |req, cfg| crate::sync::fetch_remote_usage_records_with_config(req, cfg),
    )
}

#[allow(clippy::too_many_arguments)]
fn fetch_remote_lane_with_config<F>(
    cfg: &crate::sync::SyncConfig,
    sources: &[&'static str],
    from_ms: i64,
    to_ms: i64,
    model: Option<&str>,
    limit: i64,
    device: Option<&str>,
    fetch: F,
) -> Result<crate::sync::RemoteUsageRecords, String>
where
    F: FnOnce(
        crate::sync::RemoteUsageRecordsRequest,
        &crate::sync::SyncConfig,
    ) -> Result<crate::sync::RemoteUsageRecords, String>,
{
    if !sources.iter().any(|s| is_remote_source(s)) {
        return Ok(Default::default());
    }
    let single = sources.len() == 1;
    let remote_limit = if single {
        limit
    } else {
        limit
            .saturating_mul(sources.len() as i64)
            .min(MAX_FETCH_ROWS)
    };
    let req = remote_records_request_for_scope(
        cfg,
        sources,
        from_ms,
        to_ms,
        model,
        remote_limit,
        device,
    )?;
    fetch(req, cfg)
}

/// 远端一路的模型分组（get_request_log_models 的 scope = "all" 分支用）：
/// 只要 by_model 聚合，行数上限传 1（服务端仍会算 total，无碍）。
fn fetch_remote_model_groups(
    from_ms: i64,
    to_ms: i64,
) -> Result<crate::sync::RemoteUsageRecords, String> {
    let cfg = crate::sync::load_sync_config()?;
    fetch_remote_model_groups_with_config(&cfg, from_ms, to_ms, |req, cfg| {
        crate::sync::fetch_remote_usage_records_with_config(req, cfg)
    })
}

fn fetch_remote_model_groups_with_config<F>(
    cfg: &crate::sync::SyncConfig,
    from_ms: i64,
    to_ms: i64,
    fetch: F,
) -> Result<crate::sync::RemoteUsageRecords, String>
where
    F: FnOnce(
        crate::sync::RemoteUsageRecordsRequest,
        &crate::sync::SyncConfig,
    ) -> Result<crate::sync::RemoteUsageRecords, String>,
{
    let req = remote_records_request_for_scope(
        cfg,
        &[],
        from_ms,
        to_ms,
        None,
        1,
        None,
    )?;
    fetch(req, cfg)
}

/// scope 入参归一：`"all"`（启用同步的客户端由前端下发）= 全部设备；
/// 其余（None / "local" / 未知值）一律按仅本机处理（缺省安全）。
fn scope_all(scope: Option<&str>) -> bool {
    scope == Some("all")
}

/// 取数窗口与分页入参的归一：page >= 0；page_size <= 0 按缺省 20，
/// 否则夹在 [10, 100]。
fn normalize_paging(page: i64, page_size: i64) -> (i64, i64) {
    let page = page.max(0);
    let page_size = if page_size <= 0 {
        DEFAULT_PAGE_SIZE
    } else {
        page_size.clamp(MIN_PAGE_SIZE, MAX_PAGE_SIZE)
    };
    (page, page_size)
}

/// 逐源取数并合并：返回（各来源全范围聚合、归并前的全部明细、失败来源名）。
/// 单源失败只记 eprintln! 并计入 failed_sources，其余来源照常合并
///（可测接缝：fetch 由调用方注入，测试用假 fetch 构造失败源）。
fn collect_sources<F>(
    sources: &[&'static str],
    fetch: F,
) -> (Vec<(&'static str, SourceTotals)>, Vec<RequestLogRow>, Vec<String>)
where
    F: Fn(&str) -> Result<(SourceTotals, Vec<RequestLogRow>), String>,
{
    let mut totals: Vec<(&'static str, SourceTotals)> = Vec::new();
    let mut rows: Vec<RequestLogRow> = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    for source in sources {
        match fetch(source) {
            Ok((source_totals, list)) => {
                totals.push((source, source_totals));
                rows.extend(list);
            }
            Err(e) => {
                eprintln!("[agenthud-request-logs] 来源 {source} 查询失败，已跳过: {e}");
                failed.push((*source).to_string());
            }
        }
    }
    (totals, rows, failed)
}

/// 明细取数编排（可测接缝）：本机各来源路 + 远端一路的取数与归并。
/// - `device = None`：本机全部来源各拉一路；仅 `all_devices`（scope = "all"）
///   时再拉远端一路（exclude 本机）；
/// - `device = Some(id)`（具体设备筛选）：**跳过全部本机来源拉取**——结果
///   只含该远端设备的行，summary 同口径只聚合远端该设备；远端一路必拉。
/// 远端失败 / 未启用同步 / 旧服务端 404 一律把 "remote" 计入 failed_sources
/// （具体设备口径下它是唯一来源，total 为 0 时空表也要有提示），本机数据
/// 照常返回。local_fetch / remote_fetch 由调用方注入：真实实现走 SQLite /
/// 同步 HTTP，测试用假 fetch 验证编排（具体设备筛选时 local_fetch 不被调用）。
fn collect_log_lanes<F, R>(
    sources: &[&'static str],
    all_devices: bool,
    device: Option<&str>,
    local_fetch: F,
    remote_fetch: R,
) -> (
    Vec<(&'static str, SourceTotals)>,
    Vec<RequestLogRow>,
    Vec<String>,
)
where
    F: Fn(&str) -> Result<(SourceTotals, Vec<RequestLogRow>), String>,
    R: FnOnce() -> Result<crate::sync::RemoteUsageRecords, String>,
{
    let mut failed_sources: Vec<String> = Vec::new();
    // 具体设备筛选：跳过全部本机来源拉取（行与汇总都只来自该远端设备）
    let (mut totals, mut merged) = if device.is_some() {
        (Vec::new(), Vec::new())
    } else {
        let (totals, rows, failed) = collect_sources(sources, local_fetch);
        failed_sources.extend(failed);
        (totals, rows)
    };
    // 远端一路：「全部设备」口径或具体设备筛选时接入
    if all_devices || device.is_some() {
        match remote_fetch() {
            Ok(resp) => {
                let lanes = split_remote_records(resp, sources);
                merge_remote_lanes(&mut totals, &mut merged, lanes);
            }
            Err(e) => {
                eprintln!("[agenthud-request-logs] 远端请求明细查询失败，已跳过: {e}");
                failed_sources.push("remote".to_string());
            }
        }
    }
    (totals, merged, failed_sources)
}

/// 合并后的请求日志排序：时间倒序；同毫秒先按 device（None = 本机恒在前，
/// 远端行按设备 id 稳定序），再按来源名稳定序，最后按行键（row_key）定序，
/// 保证同源同设备同毫秒的并发记录在两次查询间顺序确定。
fn sort_merged_rows(merged: &mut [RequestLogRow]) {
    merged.sort_by(|a, b| {
        b.started_at
            .cmp(&a.started_at)
            .then_with(|| a.device.cmp(&b.device))
            .then_with(|| a.source.cmp(&b.source))
            .then_with(|| b.row_key.cmp(&a.row_key))
    });
}

/// 请求日志分页的同步实现：本地来源合并后按时间倒序；scope = "all" 时
/// 并入同步服务端上其他设备的明细（见模块头「全部设备口径」）；device 非空
/// 时只查该远端设备（见模块头「具体设备筛选」）。lib.rs 注册的
/// async 命令把它卸载到阻塞线程池（本地是多库 SQLite 查询、scope=all 时还有
/// 同步 HTTP，不能跑在主线程）；单测直接构造调用。
///
/// - `agent`：来源筛选（None / 空串 = 全部来源；只认 SOURCES 里的来源名）；
/// - `model`：模型 id 精确筛选（None = 不筛）；
/// - `scope`：数据口径（None / "local" = 仅本机；"all" = 本机 + 其他设备）；
/// - `device`：具体远端设备筛选（None / 空串 / 纯空白 = 不按设备筛；非空时
///   优先于 scope 的本机一路——跳过本机拉取、远端只查该设备）；
/// - 单源最多 (page+1)×page_size 行（上限 MAX_FETCH_ROWS）。
pub fn collect_request_logs(
    agent: Option<String>,
    model: Option<String>,
    from_ms: i64,
    to_ms: i64,
    page: i64,
    page_size: i64,
    scope: Option<String>,
    device: Option<String>,
) -> Result<RequestLogsPage, String> {
    let sources = select_sources(agent.as_deref())?;
    let (page, page_size) = normalize_paging(page, page_size);
    let model = match model.as_deref() {
        Some(m) if !m.is_empty() => Some(m),
        _ => None,
    };
    let all_devices = scope_all(scope.as_deref());
    // 具体设备筛选归一：None / 空串 / 纯空白 = 不按设备筛（走既有口径）
    let device_id = device.as_deref().map(str::trim).filter(|d| !d.is_empty());
    // 单源取足「到当前页为止」的行数，归并后再全局切片（见模块头）
    let limit = page
        .saturating_add(1)
        .saturating_mul(page_size)
        .min(MAX_FETCH_ROWS);

    let (totals, mut merged, failed_sources) = std::thread::scope(|threads| {
        // Start HTTP before SQLite work. A single remote device has no local lane.
        let pending = (all_devices && device_id.is_none()).then(|| {
            threads.spawn(|| fetch_remote_lane(&sources, from_ms, to_ms, model, limit, None))
        });
        if device_id.is_none() {
            refresh_log_sources(&sources);
        }
        collect_log_lanes(
            &sources,
            all_devices,
            device_id,
            |source| query_source(source, from_ms, to_ms, model, limit),
            || match pending {
                Some(handle) => handle.join().unwrap_or_else(|_| Err("远端日志任务异常".into())),
                None => fetch_remote_lane(&sources, from_ms, to_ms, model, limit, device_id),
            },
        )
    });
    let total: i64 = totals.iter().map(|(_, item)| item.requests).sum();

    // 时间倒序；同毫秒先按 device（None = 本机恒在前，远端行按设备 id 稳定序），
    // 再按来源名稳定序，最后按行键（row_key）定序，保证同源同设备同毫秒的并发记录
    // 在两次查询间顺序确定
    sort_merged_rows(&mut merged);

    let skip = usize::try_from(page.saturating_mul(page_size)).unwrap_or(usize::MAX);
    let mut rows: Vec<RequestLogRow> = merged
        .into_iter()
        .skip(skip)
        .take(page_size as usize)
        .collect();

    // 花费：当前页逐行、汇总按模型分组，都走 cost_for 口径（无价格模型按 0）；
    // 人民币 = 美元 × 当前汇率。远端行用同一份本机价格表折算（远端汇总的
    // by_model 已在 merge_summaries 里逐组折算）
    let pricing = crate::load_pricing().unwrap_or_default();
    let fx = crate::load_fx_rate();
    for row in &mut rows {
        row.cost_usd = crate::cost_for_source(row, &pricing.usd, &row.source);
        row.cost_cny = row.cost_usd * fx;
    }
    let summary = merge_summaries(&totals, &pricing.usd, fx);

    Ok(RequestLogsPage {
        total,
        rows,
        summary,
        failed_sources,
    })
}

/// get_request_log_models 的同步实现：区间内出现过的模型 + 请求条数
/// （模型筛选下拉用）。async 命令包装见下（可能含同步 HTTP）。
pub fn collect_request_log_models(
    agent: Option<String>,
    from_ms: i64,
    to_ms: i64,
    scope: Option<String>,
) -> Result<Vec<RequestLogModelCount>, String> {
    let sources = select_sources(agent.as_deref())?;
    let mut counts: BTreeMap<String, i64> = BTreeMap::new();
    for source in &sources {
        match query_source_models(source, from_ms, to_ms) {
            Ok(list) => {
                for item in list {
                    // 空模型名（历史回填未完成的行）不进筛选下拉
                    if item.model_id.is_empty() {
                        continue;
                    }
                    *counts.entry(item.model_id).or_insert(0) += item.count;
                }
            }
            Err(e) => eprintln!("[agenthud-request-logs] 来源 {source} 模型清单查询失败，已跳过: {e}"),
        }
    }
    // 远端（仅「全部设备」口径）：按真实 source 归并，只认本次来源集合里的
    // source（与明细同口径，不在集合里的来源——如 cursor——本页不展示）
    if sources.iter().any(|s| is_remote_source(s)) && scope_all(scope.as_deref()) {
        match fetch_remote_model_groups(from_ms, to_ms) {
            Ok(resp) => {
                for group in &resp.by_model {
                    if group.model_id.is_empty() || !is_remote_source(&group.source) || !sources.contains(&group.source.as_str()) {
                        continue;
                    }
                    *counts.entry(group.model_id.clone()).or_insert(0) += group.requests;
                }
            }
            Err(e) => {
                eprintln!("[agenthud-request-logs] 远端模型清单查询失败，已跳过: {e}");
            }
        }
    }
    let mut merged: Vec<RequestLogModelCount> = counts
        .into_iter()
        .map(|(model_id, count)| RequestLogModelCount { model_id, count })
        .collect();
    merged.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.model_id.cmp(&b.model_id)));
    merged.truncate(MAX_MODEL_OPTIONS);
    Ok(merged)
}

fn task_request_row_id(source: &str, row_key: &str) -> Option<i64> {
    if !matches!(source, "codex" | "claude") {
        return None;
    }
    let (key_source, id) = row_key.split_once('|')?;
    let row_id: i64 = id.parse().ok()?;
    (key_source == source && id == row_id.to_string()).then_some(row_id)
}

fn query_task_request_log(
    conn: &Connection,
    source: &str,
    row_id: i64,
    started_at: i64,
    session_id: &str,
) -> rusqlite::Result<Option<RequestLogRow>> {
    if !crate::db::has_column(conn, "model_usage", "session_id") {
        return Ok(None);
    }
    let sql = format!(
        "SELECT {} FROM model_usage
         WHERE {} = ?1 AND started_at = ?2 AND session_id = ?3 COLLATE BINARY
         LIMIT 2",
        select_list(conn, source),
        local_log_id_expr(conn),
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params![row_id, started_at, session_id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let detail = row_to_log(row, source)?;
    if rows.next()?.is_some() {
        return Ok(None);
    }
    Ok(Some(detail))
}

// ===== Tauri 命令（async 包装）=====
// SQLite 读盘及 scope=all 的同步 HTTP 在阻塞线程池运行。

/// 用任务时间线中的本机行标识打开一条已有记录。
#[tauri::command]
pub async fn get_task_request_log(
    source: String,
    row_key: String,
    started_at: i64,
    session_id: String,
) -> Result<Option<RequestLogRow>, String> {
    let Some(row_id) = task_request_row_id(&source, &row_key) else {
        return Ok(None);
    };
    if started_at <= 0 || session_id.is_empty() {
        return Ok(None);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(conn) = open_source_read_only(&source)? else {
            return Ok(None);
        };
        let detail = query_task_request_log(&conn, &source, row_id, started_at, &session_id)
            .map_err(|e| format!("读取任务请求日志失败: {e}"))?;
        Ok(detail.map(|mut row| {
            let pricing = crate::load_pricing().unwrap_or_default();
            row.cost_usd = crate::cost_for_source(&row, &pricing.usd, &row.source);
            row.cost_cny = row.cost_usd * crate::load_fx_rate();
            row
        }))
    })
    .await
    .map_err(|e| format!("任务请求日志查询失败: {e}"))?
}

/// 请求日志分页查询（scope = "all" 时并入远端其他设备明细；device 非空时
/// 只查该远端设备、跳过本机来源）。
#[tauri::command]
pub async fn get_request_logs(
    agent: Option<String>,
    model: Option<String>,
    from_ms: i64,
    to_ms: i64,
    page: i64,
    page_size: i64,
    scope: Option<String>,
    device: Option<String>,
) -> Result<RequestLogsPage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        collect_request_logs(agent, model, from_ms, to_ms, page, page_size, scope, device)
    })
    .await
    .map_err(|e| format!("请求日志任务失败: {e}"))?
}

/// 请求日志的模型筛选清单（scope = "all" 时并入远端 by_model）。
#[tauri::command]
pub async fn get_request_log_models(
    agent: Option<String>,
    from_ms: i64,
    to_ms: i64,
    scope: Option<String>,
) -> Result<Vec<RequestLogModelCount>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        collect_request_log_models(agent, from_ms, to_ms, scope)
    })
    .await
    .map_err(|e| format!("请求日志清单任务失败: {e}"))?
}

#[cfg(test)]
mod tests {
    #[test]
    fn screenshot_tool_request_keeps_same_evidence_and_rate_after_sync() {
        let dir = std::env::temp_dir().join(format!("agenthud-speed-sync-{}",uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("db")).unwrap();
        std::fs::create_dir_all(dir.join("log")).unwrap();
        let conn = rusqlite::Connection::open(dir.join("db/db.sqlite")).unwrap();
        conn.execute_batch("CREATE TABLE model_usage (
            started_at INTEGER, model_id TEXT, provider_id TEXT, input_tokens INTEGER,
            output_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
            reasoning_tokens INTEGER, computed_total_tokens INTEGER, duration_ms REAL,
            time_to_first_token_ms REAL, first_token_at INTEGER, completed_at INTEGER,
            tool_call_count INTEGER, finish_reason TEXT, status TEXT);
            INSERT INTO model_usage VALUES (1793520715804,'deepseek-v4.1-flash','p',460000,
            334,459648,0,0,460334,4782,3915,1793520719719,1793520720586,2,'tool-calls','completed');
            ALTER TABLE model_usage ADD trace_id TEXT DEFAULT 'trace';
            ALTER TABLE model_usage ADD span_id TEXT DEFAULT 'span';
            ALTER TABLE model_usage ADD session_id TEXT DEFAULT 'session';").unwrap();
        let compare = || {
            let sql = format!("SELECT {} FROM model_usage", select_list(&conn,"zcode"));
            let local = conn.query_row(&sql,[],|r|row_to_log(r,"zcode")).unwrap();
            let uploaded = crate::db::query_since_at(&conn,0,10).unwrap();
            let remote: crate::sync::RemoteUsageRecord = serde_json::from_value(serde_json::to_value(&uploaded[0]).unwrap()).unwrap();
            let synced = remote_row_to_log(&remote);
            assert_eq!(local.speed_quality, synced.speed_quality);
            assert_eq!(local.speed_tps, synced.speed_tps);
            assert!(synced.first_token_estimated_tps.is_none());
            (local,remote)
        };
        let (tool,mut remote) = compare();
        assert_eq!(tool.speed_quality,Some(crate::token_speed::SpeedQuality::RequestAverage));
        assert!((tool.speed_tps.unwrap()-69.8452530322041).abs()<1e-9);
        assert!((tool.first_token_estimated_tps.unwrap() - 334000.0 / 867.0).abs() < 1e-9);
        conn.execute_batch("UPDATE model_usage SET first_token_at=completed_at-199").unwrap();
        let (short, _) = compare();
        assert_eq!(short.speed_tps, tool.speed_tps);
        assert!(short.first_token_estimated_tps.is_none());
        conn.execute_batch("UPDATE model_usage SET first_token_at=1793520719719").unwrap();
        remote.speed_evidence = None; // Legacy server remains conservative.
        assert_eq!(remote_row_to_log(&remote).speed_tps,tool.speed_tps);
        let mut lines = Vec::new();
        for (event,at,span) in [("ttft.model.first_content",1793520719718_i64,"parent"),
            ("model.request.completed",1793520720560_i64,"span")] {
            serde_json::to_writer(&mut lines,&serde_json::json!({"event":event,
                "timestamp":chrono::DateTime::from_timestamp_millis(at).unwrap().to_rfc3339(),
                "traceId":"trace","spanId":span,"sessionId":"session",
                "context":{"requestId":"wire-request","attempt":1,"outputKind":"text"}})).unwrap();
            lines.push(b'\n');
        }
        std::fs::write(dir.join("log/zcode-test.jsonl"),lines).unwrap();
        // Tools are still present. Exact first-content proof, rather than a
        // blanket tool exclusion or a speed cap, changes the timing quality.
        let (stream,_) = compare();
        assert_eq!(stream.speed_quality,Some(crate::token_speed::SpeedQuality::Generation));
        assert!((stream.speed_tps.unwrap()-334000.0/868.0).abs()<1e-9);
        assert!(stream.first_token_estimated_tps.is_none());
        conn.execute_batch("UPDATE model_usage SET status='error'").unwrap();
        let (invalid,_) = compare();
        assert!(invalid.speed_tps.is_none());
        assert!(invalid.first_token_estimated_tps.is_none());
        drop(conn);
        assert!(std::fs::canonicalize(&dir).unwrap().starts_with(std::fs::canonicalize(std::env::temp_dir()).unwrap()));
        std::fs::remove_dir_all(&dir).unwrap();
    }
    use super::*;

    /// 分页入参归一：缺省 / 越界 / 负数
    #[test]
    fn logs_reject_unfinished_requests_and_preserve_stream_duration() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE model_usage (started_at INTEGER, model_id TEXT, provider_id TEXT,
            input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER,
            cache_creation_input_tokens INTEGER, reasoning_tokens INTEGER, computed_total_tokens INTEGER,
            duration_ms REAL, time_to_first_token_ms REAL, status TEXT);
            INSERT INTO model_usage VALUES (1000,'m','p',10,1060,0,0,0,1070,4200,1055,'running');").unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&conn, "dsh"));
        let row = conn.query_row(&sql, [], |r| row_to_log(r,"dsh")).unwrap();
        assert_eq!(row.speed_tps, None);
        conn.execute("UPDATE model_usage SET status='completed'", []).unwrap();
        let row = conn.query_row(&sql, [], |r| row_to_log(r,"dsh")).unwrap();
        assert!((row.speed_tps.unwrap() - 1060.0 / 4.2).abs() < 1e-9);
        assert_eq!(row.speed_quality, Some(crate::token_speed::SpeedQuality::Generation));
        conn.execute("UPDATE model_usage SET duration_ms=105", []).unwrap();
        assert!(conn.query_row(&sql, [], |r| row_to_log(r,"dsh")).unwrap().speed_tps.is_none());
    }

    /// 托盘菜单用量趋势：按本地小时分桶，同桶多模型成本逐组乘价后求和，
    /// 桶内请求数 / token 累加；非法 bucket 表达式返回 None。
    #[test]
    fn usage_trend_buckets_by_local_hour_and_sums_costs() {
        use chrono::TimeZone;

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (started_at INTEGER, model_id TEXT, \
             input_tokens INTEGER, output_tokens INTEGER, \
             cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, \
             computed_total_tokens INTEGER);",
        )
        .unwrap();
        let day = chrono::Local::now().date_naive();
        let at = |h: u32, m: u32| {
            day.and_hms_opt(h, m, 0)
                .unwrap()
                .and_local_timezone(chrono::Local)
                .single()
                .unwrap()
                .timestamp_millis()
        };
        let hour_label = |ts: i64| {
            chrono::Local
                .timestamp_millis_opt(ts)
                .single()
                .unwrap()
                .format("%Y-%m-%dT%H")
                .to_string()
        };
        let (t1, t2, t3) = (at(1, 10), at(1, 50), at(2, 5));
        conn.execute(
            "INSERT INTO model_usage VALUES
             (?1,'m-a',1000000,0,0,0,1000000),
             (?2,'m-b',0,500000,0,0,500000),
             (?3,'m-a',2000000,0,0,0,2000000)",
            params![t1, t2, t3],
        )
        .unwrap();
        let mut pricing = BTreeMap::new();
        pricing.insert(
            "m-a".to_string(),
            crate::pricing::ModelPrice {
                input: 1.0,
                output: 2.0,
                cache_read: 0.5,
                cache_write: None,
            },
        );
        pricing.insert(
            "m-b".to_string(),
            crate::pricing::ModelPrice {
                input: 1.0,
                output: 2.0,
                cache_read: 0.5,
                cache_write: None,
            },
        );
        let buckets = query_source_trend(
            &conn,
            "dsh",
            0,
            i64::MAX,
            trend_bucket_expr("hour").unwrap(),
            &pricing,
        )
        .unwrap();
        assert_eq!(buckets.len(), 2);
        let first = &buckets[0];
        assert_eq!(first.bucket, hour_label(t1));
        assert_eq!(first.requests, 2);
        assert_eq!(first.total_tokens, 1_500_000);
        assert!((first.cost_usd - 2.0).abs() < 1e-9);
        let second = &buckets[1];
        assert_eq!(second.bucket, hour_label(t3));
        assert_eq!(second.requests, 1);
        assert!((second.cost_usd - 2.0).abs() < 1e-9);
        assert!(trend_bucket_expr("week").is_none());
    }

    /// 远端趋势标签兼容：新版 epoch 毫秒直接按本地时间格式化；旧版日标签
    /// 按真实自然日交集推断，小时标签按半开区间最后覆盖的本地日期。
    #[test]
    fn remote_bucket_keys_accept_epoch_and_legacy_labels() {
        use chrono::TimeZone;

        let at = |y: i32, m: u32, d: u32, h: u32| {
            chrono::Local
                .with_ymd_and_hms(y, m, d, h, 0, 0)
                .single()
                .unwrap()
        };
        let ms = at(2026, 11, 8, 18).timestamp_millis();
        assert_eq!(
            remote_bucket_key(&ms.to_string(), "hour", 0, ms).as_deref(),
            Some("2026-11-08T18")
        );
        assert_eq!(
            remote_bucket_key(&ms.to_string(), "day", 0, ms).as_deref(),
            Some("2026-11-08")
        );

        let from = at(2025, 12, 25, 0).timestamp_millis();
        let to = at(2026, 1, 5, 0).timestamp_millis();
        assert_eq!(
            remote_bucket_key("12-31", "day", from, to).as_deref(),
            Some("2025-12-31")
        );
        assert_eq!(
            remote_bucket_key("01-02", "day", from, to).as_deref(),
            Some("2026-01-02")
        );
        let hour_now = 1_700_000_000_000_i64;
        let hour_from = crate::today_usage::local_day_start(hour_now);
        let hour_date = chrono::Local
            .timestamp_millis_opt(hour_from)
            .single()
            .unwrap()
            .date_naive();
        let hour_to = crate::today_usage::local_day_start_on_or_after_date(
            hour_date.succ_opt().unwrap(),
        )
        .unwrap();
        let expected_hour = format!("{}T11", hour_date.format("%Y-%m-%d"));
        assert_eq!(
            remote_bucket_key("11:00", "hour", hour_from, hour_to).as_deref(),
            Some(expected_hour.as_str()),
            "半开区间到次日零点仍归前一日"
        );
        assert!(remote_bucket_key("nonsense", "day", from, to).is_none());
    }

    /// 旧版日标签按 [from, to) 与真实自然日的交集推断；切在当天中午也
    /// 接受当日，跨年优先较晚年份；非法范围 / 日期安全返回 None。
    #[test]
    fn remote_bucket_key_legacy_day_overlap_and_range_validation() {
        use chrono::TimeZone;
        let at = |y: i32, m: u32, d: u32, h: u32| {
            chrono::Local
                .with_ymd_and_hms(y, m, d, h, 0, 0)
                .single()
                .unwrap()
        };
        let midday = at(2026, 6, 15, 12).timestamp_millis();
        let evening = at(2026, 6, 15, 18).timestamp_millis();
        assert_eq!(
            remote_bucket_key("06-15", "day", midday, evening).as_deref(),
            Some("2026-06-15"),
            "当天中午到晚间仍应接受当日"
        );
        assert!(remote_bucket_key("06-14", "day", midday, evening).is_none());

        // 399 天分片跨两个 12-31，取较晚年份。
        let from = at(2025, 12, 25, 0).timestamp_millis();
        let to = at(2027, 1, 28, 0).timestamp_millis();
        assert_eq!(
            remote_bucket_key("12-31", "day", from, to).as_deref(),
            Some("2026-12-31")
        );

        let day_from = at(2026, 6, 15, 0).timestamp_millis();
        let day_to = at(2026, 6, 16, 0).timestamp_millis();
        for label in [
            "", "nonsense", "02-30", "13-01", "00-01", "06-00", "6-15",
        ] {
            assert!(
                remote_bucket_key(label, "day", day_from, day_to).is_none(),
                "应拒绝非法日标签: {label}"
            );
        }
        assert!(remote_bucket_key("06-15", "day", day_to, day_from).is_none());
        assert!(remote_bucket_key("06-15", "day", day_from, day_from).is_none());
        assert!(remote_bucket_key("06-15", "day", i64::MIN, i64::MAX).is_none());
        assert!(remote_bucket_key("06-15", "day", day_from, i64::MAX).is_none());
    }

    /// 旧版小时标签只接受区间实际覆盖的真实小时；格式不合法（含 25:00、
    /// 12:30、12:xx）拒绝；反向 / 空区间安全返回 None。
    #[test]
    fn remote_bucket_key_legacy_hour_coverage_and_format() {
        use chrono::TimeZone;
        let at = |y: i32, m: u32, d: u32, h: u32, min: u32| {
            chrono::Local
                .with_ymd_and_hms(y, m, d, h, min, 0)
                .single()
                .unwrap()
        };
        let from = at(2026, 6, 15, 11, 30).timestamp_millis();
        let to = at(2026, 6, 15, 12, 0).timestamp_millis();
        assert_eq!(
            remote_bucket_key("11:00", "hour", from, to).as_deref(),
            Some("2026-06-15T11"),
            "切入一小时中部仍覆盖该小时"
        );
        assert!(remote_bucket_key("10:00", "hour", from, to).is_none());
        assert!(
            remote_bucket_key("12:00", "hour", from, to).is_none(),
            "排他终点的下一小时不覆盖"
        );

        let later = at(2026, 6, 15, 13, 0).timestamp_millis();
        assert_eq!(
            remote_bucket_key("12:00", "hour", from, later).as_deref(),
            Some("2026-06-15T12")
        );

        let day_from = at(2026, 6, 15, 0, 0).timestamp_millis();
        let day_to = at(2026, 6, 16, 0, 0).timestamp_millis();
        for label in ["", "25:00", "24:00", "12:30", "12:xx", "1:00", "12:0"] {
            assert!(
                remote_bucket_key(label, "hour", day_from, day_to).is_none(),
                "应拒绝非法小时标签: {label}"
            );
        }
        assert!(remote_bucket_key("11:00", "hour", day_to, day_from).is_none());
        assert!(remote_bucket_key("11:00", "hour", day_from, day_from).is_none());
        assert!(remote_bucket_key("11:00", "hour", i64::MIN, i64::MAX).is_none());
        assert!(remote_bucket_key("11:00", "hour", day_from, i64::MAX).is_none());
    }

    #[test]
    fn remote_bucket_keys_accept_seconds_millis_and_zone_iso() {
        let epoch_ms = 1_797_386_400_000_i64;
        let local = crate::local_day::local_naive_at(epoch_ms).unwrap();
        let hour_key = local.format("%Y-%m-%dT%H").to_string();
        let day_key = local.format("%Y-%m-%d").to_string();
        for label in [
            "1797386400000",
            "1797386400",
            "2026-12-16T02:00:00Z",
            "2026-12-16t02:00:00z",
            "2026-12-16T02:00Z",
            "2026-12-16T10:00:00+08:00",
            "2026-12-16T10:00:00+0800",
            "2026-12-16T10:00+08:00",
            "2026-12-16T10:00+0800",
            "2026-12-15T21:00:00-05:00",
            "2026-12-15T21:00:00-0500",
        ] {
            assert_eq!(
                remote_bucket_key(label, "hour", i64::MAX, i64::MIN).as_deref(),
                Some(hour_key.as_str()),
                "小时标签 {label}"
            );
            assert_eq!(
                remote_bucket_key(label, "day", i64::MAX, i64::MIN).as_deref(),
                Some(day_key.as_str()),
                "日标签 {label}"
            );
        }
    }

    /// 局部小时窗按真实时间轴判断标签交集：非整点回拨后同一小时标签
    /// 可以再次出现，交错窗口仍能识别其中的 02 / 03。
    #[test]
    fn remote_bucket_hour_local_window_handles_interleaved_occurrences() {
        use chrono::NaiveDate;
        let date = NaiveDate::from_ymd_opt(2026, 4, 5).unwrap();
        let local_at = |ms: i64| match ms / 60_000 {
            0 | 1 | 4 | 5 => Some((date, 3)),
            2 | 3 => Some((date, 2)),
            6 | 7 => Some((date, 4)),
            _ => None,
        };
        let minute = 60_000_i64;
        assert!(hour_occurs_in_window(date, 3, 0, 4 * minute, &local_at));
        assert!(hour_occurs_in_window(date, 2, 0, 4 * minute, &local_at));
        assert!(!hour_occurs_in_window(date, 4, 0, 4 * minute, &local_at));
        assert!(hour_occurs_in_window(date, 2, 2 * minute, 3 * minute, &local_at));
        assert!(!hour_occurs_in_window(date, 3, 2 * minute, 3 * minute, &local_at));
        assert!(hour_occurs_in_window(date, 3, 4 * minute, 6 * minute, &local_at));
        assert!(!hour_occurs_in_window(date, 3, 2 * minute, 2 * minute, &local_at));
    }

    #[test]
    fn normalize_paging_clamps() {
        assert_eq!(normalize_paging(0, 20), (0, 20));
        assert_eq!(normalize_paging(-3, 20), (0, 20));
        assert_eq!(normalize_paging(2, 0), (2, 20));
        assert_eq!(normalize_paging(2, 3), (2, 10));
        assert_eq!(normalize_paging(2, 999), (2, 100));
    }

    /// 来源筛选：空 / None = 全部；未知来源报错
    #[test]
    fn select_sources_filters() {
        assert_eq!(select_sources(None).unwrap(), SOURCES.to_vec());
        assert_eq!(select_sources(Some("")).unwrap(), SOURCES.to_vec());
        assert_eq!(select_sources(Some("zcode")).unwrap(), vec!["zcode"]);
        assert!(select_sources(Some("nope")).is_err());
    }

    /// 项目表达式：列存在性组合与 session_meta 前缀
    #[test]
    fn combine_project_variants() {
        assert_eq!(
            combine_project(true, true, "").unwrap(),
            "COALESCE(NULLIF(project_key,''), NULLIF(cwd,''))"
        );
        assert_eq!(combine_project(true, false, "sm.").unwrap(), "NULLIF(sm.project_key,'')");
        assert_eq!(combine_project(false, true, "").unwrap(), "NULLIF(cwd,'')");
        assert!(combine_project(false, false, "").is_none());
    }

    /// 未知来源的库路径直接报错（不会静默取到别的库）
    #[test]
    fn unknown_source_path_errors() {
        assert!(source_db_path("nope").is_err());
    }

    /// SELECT 列表随库结构降级，且与 row_to_log 的下标一一对应：
    /// 建一张「齐全列」的内存表 + 一张「缺列」的内存表各读一行。
    #[test]
    fn select_list_degrades_and_reads() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL,
                model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER, computed_total_tokens INTEGER,
                session_id TEXT, duration_ms REAL, time_to_first_token_ms INTEGER,
                cwd TEXT, project_key TEXT);
             INSERT INTO model_usage VALUES
                (1000, 'glm-5', 'zhipu', 10, 20, 5, 1, 2, 30, 's1', 1200.0, 300, '/tmp/a', 'a');",
        )
        .unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&conn, "dsh"));
        let row = conn.query_row(&sql, [], |row| row_to_log(row, "dsh")).unwrap();
        assert_eq!(row.started_at, 1000);
        assert_eq!(row.model_id, "glm-5");
        assert_eq!(row.total_tokens, 30);
        assert_eq!(row.session_id.as_deref(), Some("s1"));
        assert_eq!(row.project.as_deref(), Some("a"));
        assert_eq!(row.duration_ms, Some(1200.0));
        assert_eq!(row.ttft_ms, Some(300.0));
        // 速度列缺 first_token_at / completed_at 原料：退化为 request_average
        // 近似（duration_ms 兜底窗口），不是 None
        assert_eq!(
            row.speed_quality,
            Some(crate::token_speed::SpeedQuality::Generation)
        );
        assert!(row.speed_tps.is_some());

        // 旧库：无 session_id / duration_ms / ttft / 项目列 → 全 None、不报错
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                    input_tokens INTEGER, output_tokens INTEGER,
                    cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                    reasoning_tokens INTEGER, computed_total_tokens INTEGER);
                 INSERT INTO model_usage VALUES (2000, 'm', 'p', 1, 2, 0, 0, 0, 3);",
            )
            .unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&legacy, "claude"));
        let row = legacy
            .query_row(&sql, [], |row| row_to_log(row, "claude"))
            .unwrap();
        assert_eq!(row.started_at, 2000);
        assert!(row.session_id.is_none());
        assert!(row.project.is_none());
        assert!(row.duration_ms.is_none());
        assert!(row.ttft_ms.is_none());
        // 无任何时间原料（无事件时刻也无耗时）：速度两字段回退 None
        assert!(row.speed_tps.is_none());
        assert!(row.speed_quality.is_none());
    }

    /// 行级速度走 token_speed 唯一真源：非思考行用首字窗口（completed −
    /// first），思考型行（reasoning > 0）用全程窗口（completed − started，
    /// 思考 token 在首字之前流出、按首字窗口会把思考时长漏出分母导致虚高），
    /// claude 系按模型名识别（reasoning 恒 0 也前移窗口）；仅有 duration_ms
    /// 的导入库形态退化为 request_average 近似（序列化值 "request_average"，
    /// 前端 ≈ 前缀依赖该契约）。
    #[test]
    fn row_speed_follows_token_speed_truth() {
        // zcode 形态（齐全列：含 first_token_at / completed_at）
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL,
                model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER, computed_total_tokens INTEGER,
                session_id TEXT, duration_ms REAL, time_to_first_token_ms INTEGER,
                cwd TEXT, project_key TEXT,
                first_token_at INTEGER, completed_at INTEGER);
             INSERT INTO model_usage VALUES
                -- 非思考行：首字窗口 8s → 1000 tok = 125 t/s（真实耗时 101s
                -- 只进 duration 列，不参与生成分母）
                (1000, 'glm-5', 'p', 10, 1000, 0, 0, 0, 1010,
                 's', 101000.0, 92000, NULL, NULL, 93000, 101000),
                -- 思考行：同量级时间戳 + reasoning > 0 → 全程窗口 100s
                -- = 10 t/s（首字窗口会把 92s 思考时长漏出分母、虚高 12.5 倍）
                (2000, 'glm-5', 'p', 10, 1000, 0, 0, 80000, 81010,
                 's', 101000.0, 92000, NULL, NULL, 94000, 102000),
                -- claude 系：reasoning 恒 0，按模型名识别 → 全程窗口 10 t/s
                (3000, 'Claude-Opus-5', 'p', 10, 1000, 0, 0, 0, 1010,
                 's', 101000.0, 92000, NULL, NULL, 95000, 103000);",
        )
        .unwrap();
        let sql = format!(
            "SELECT {} FROM model_usage ORDER BY started_at",
            select_list(&conn, "zcode")
        );
        let mut stmt = conn.prepare(&sql).unwrap();
        let rows = stmt
            .query_map([], |row| row_to_log(row, "zcode"))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(rows.len(), 3);
        // 非思考行：首字窗口（generation，无 ≈）
        assert_eq!(
            rows[0].speed_quality,
            Some(crate::token_speed::SpeedQuality::Generation)
        );
        let tps = rows[0].speed_tps.expect("非思考行应有生成速度");
        assert!((tps - 125.0).abs() < 1e-9, "{tps}");
        // 思考行：全程窗口（思考感知，速度不被虚高）
        let tps = rows[1].speed_tps.expect("思考行应有生成速度");
        assert!((tps - 125.0).abs() < 1e-9, "{tps}");
        assert_eq!(
            rows[1].speed_quality,
            Some(crate::token_speed::SpeedQuality::Generation)
        );
        // claude 系按名识别：同思考行口径
        let tps = rows[2].speed_tps.expect("claude 行应有生成速度");
        assert!((tps - 125.0).abs() < 1e-9, "{tps}");

        // claude / kimi 导入库形态：只有 duration_ms（无事件时刻列）→
        // request_average 近似，serde 序列化为 "request_average"（snake_case
        // 值 + snake_case 字段名，前端 SpeedQuality 契约）
        let imported = Connection::open_in_memory().unwrap();
        imported
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                    input_tokens INTEGER, output_tokens INTEGER,
                    cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                    reasoning_tokens INTEGER, computed_total_tokens INTEGER,
                    duration_ms REAL);
                 INSERT INTO model_usage VALUES
                    (1000, 'kimi-k2', 'p', 10, 1200, 0, 0, 0, 1210, 1000.0);",
            )
            .unwrap();
        let sql = format!(
            "SELECT {} FROM model_usage",
            select_list(&imported, "kimi")
        );
        let row = imported
            .query_row(&sql, [], |row| row_to_log(row, "kimi"))
            .unwrap();
        assert_eq!(
            row.speed_quality,
            Some(crate::token_speed::SpeedQuality::RequestAverage)
        );
        let tps = row.speed_tps.expect("有耗时的行应有近似速度");
        assert!((tps - 1200.0).abs() < 1e-9, "{tps}");
        let json = serde_json::to_value(&row).unwrap();
        assert_eq!(json["speed_quality"], "request_average");
        assert!(json["speed_tps"].is_number());

        // 无 first_token_at / completed_at 也无 duration_ms（codex 形态）：
        // 无速度原料 → 两字段 None，前端回退（旧公式同样算不出）
        let codex_like = Connection::open_in_memory().unwrap();
        codex_like
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                    input_tokens INTEGER, output_tokens INTEGER,
                    cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                    reasoning_tokens INTEGER, computed_total_tokens INTEGER);
                 INSERT INTO model_usage VALUES
                    (1000, 'gpt-5', 'p', 10, 1200, 0, 0, 0, 1210);",
            )
            .unwrap();
        let sql = format!(
            "SELECT {} FROM model_usage",
            select_list(&codex_like, "codex")
        );
        let row = codex_like
            .query_row(&sql, [], |row| row_to_log(row, "codex"))
            .unwrap();
        assert!(row.speed_tps.is_none());
        assert!(row.speed_quality.is_none());
    }

    /// 耗时只认真实 duration_ms：列存在时 > 0 才给；NULL / 0 → None；
    /// 无该列（如 codex 导入库）→ NULL 表达式，不报错也不估算。
    #[test]
    fn duration_reads_real_only() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL,
                model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER, computed_total_tokens INTEGER,
                duration_ms REAL);
             INSERT INTO model_usage VALUES
                (1, 'm', 'p', 1, 1, 0, 0, 0, 2, 5000.0),
                (2, 'm', 'p', 1, 1, 0, 0, 0, 2, NULL),
                (3, 'm', 'p', 1, 1, 0, 0, 0, 2, 0.0);
             ",
        )
        .unwrap();
        let sql = format!(
            "SELECT {} FROM model_usage ORDER BY started_at",
            select_list(&conn, "claude")
        );
        let mut stmt = conn.prepare(&sql).unwrap();
        let rows = stmt
            .query_map([], |row| row_to_log(row, "claude"))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(rows[0].duration_ms, Some(5000.0));
        assert!(rows[1].duration_ms.is_none());
        assert!(rows[2].duration_ms.is_none());

        // 无 duration_ms 列：SELECT NULL 且下标不错位（ttft 紧跟其后）
        let no_duration = Connection::open_in_memory().unwrap();
        no_duration
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL,
                    model_id TEXT, provider_id TEXT,
                    input_tokens INTEGER, output_tokens INTEGER,
                    cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                    reasoning_tokens INTEGER, computed_total_tokens INTEGER,
                    time_to_first_token_ms INTEGER);
                 INSERT INTO model_usage VALUES (4000, 'm', 'p', 1, 1, 0, 0, 0, 2, 700);",
            )
            .unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&no_duration, "codex"));
        let row = no_duration
            .query_row(&sql, [], |row| row_to_log(row, "codex"))
            .unwrap();
        assert_eq!(row.started_at, 4000);
        assert!(row.duration_ms.is_none());
        assert_eq!(row.ttft_ms, Some(700.0));
    }

    /// 单来源聚合：一条聚合 SQL（计数 + token 和）+ 一条按模型分组 SQL 合并；
    /// 模型筛选条件同样生效；无行时请求数为 0 且不报错。
    #[test]
    fn query_source_totals_merges_two_sqls() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL,
                model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER, computed_total_tokens INTEGER);
             INSERT INTO model_usage VALUES
                (100, 'a', 'p', 10, 5, 4, 1, 2, 20),
                (200, 'a', 'p', 20, 6, 0, 0, 0, 26),
                (300, 'b', 'p', 30, 7, 3, 2, 1, 42),   -- 超出区间，不计
                (150, 'b', 'p', 40, 8, 9, 0, 0, 57);",
        )
        .unwrap();
        let totals = query_source_totals(&conn, "zcode", 0, 300, None).unwrap();
        assert_eq!(totals.requests, 3);
        assert_eq!(totals.input_tokens, 70);
        assert_eq!(totals.output_tokens, 19);
        assert_eq!(totals.cache_read_tokens, 13);
        assert_eq!(totals.cache_write_tokens, 1);
        assert_eq!(totals.total_tokens, 103);
        assert_eq!(totals.by_model.len(), 2);
        assert_eq!(
            totals.by_model[0],
            ModelTokens {
                model_id: "a".into(),
                input_tokens: 30,
                output_tokens: 11,
                cache_read_tokens: 4,
                total_tokens: 46,
    cache_write_tokens: 1,
                billing: Some(BillingWeights {
                    non_cache_input: 25,
                    cache_read: 4,
                    cache_write: 1,
                    output: 11,
                }),
}
        );
        assert_eq!(
            totals.by_model[1],
            ModelTokens {
                model_id: "b".into(),
                input_tokens: 40,
                output_tokens: 8,
                cache_read_tokens: 9,
                total_tokens: 57,
    cache_write_tokens: 0,
                billing: Some(BillingWeights {
                    non_cache_input: 31,
                    cache_read: 9,
                    cache_write: 0,
                    output: 8,
                }),
}
        );

        // 模型筛选：只算 b
        let only_b = query_source_totals(&conn, "zcode", 0, 300, Some("b")).unwrap();
        assert_eq!(only_b.requests, 1);
        assert_eq!(only_b.input_tokens, 40);
        assert_eq!(only_b.by_model.len(), 1);

        // 区间内无行：0 且 by_model 空
        let empty = query_source_totals(&conn, "zcode", 10_000, 20_000, None).unwrap();
        assert_eq!(empty, SourceTotals::default());
    }

    /// 汇总合并：请求数与各项 token 直接相加；成本按模型分组逐组乘价求和
    ///（无价格模型贡献 0）；命中率按来源口径（included / separate）累计。
    #[test]
    fn merge_summaries_mixes_cache_rates() {
        // included 源：分母 = input（input 已含缓存读）
        let included = SourceTotals {
            requests: 2,
            input_tokens: 100,
            output_tokens: 10,
            cache_read_tokens: 40,
            cache_write_tokens: 0,
            total_tokens: 110,
            by_model: vec![ModelTokens {
                model_id: "priced".into(),
                input_tokens: 100,
                output_tokens: 10,
                cache_read_tokens: 40,
                total_tokens: 110,
    cache_write_tokens: 0,
                billing: None,
}],
        };
        // separate 源：分母 = input + read + write
        let separate = SourceTotals {
            requests: 1,
            input_tokens: 50,
            output_tokens: 5,
            cache_read_tokens: 30,
            cache_write_tokens: 20,
            total_tokens: 105,
            by_model: vec![ModelTokens {
                model_id: "unpriced".into(),
                input_tokens: 50,
                output_tokens: 5,
                cache_read_tokens: 30,
                total_tokens: 105,
    cache_write_tokens: 20,
                billing: None,
}],
        };
        let mut pricing = BTreeMap::new();
        pricing.insert(
            "priced".to_string(),
            crate::pricing::ModelPrice {
                input: 1.0,
                output: 2.0,
                cache_read: 0.5,
                cache_write: None,
            },
        );
        let summary = merge_summaries(
            &[("codex", included.clone()), ("claude", separate)],
            &pricing,
            7.0,
        );
        assert_eq!(summary.requests, 3);
        assert_eq!(summary.input_tokens, 150);
        assert_eq!(summary.output_tokens, 15);
        assert_eq!(summary.cache_read_tokens, 70);
        assert_eq!(summary.cache_write_tokens, 20);
        assert_eq!(summary.total_tokens, 215);
        // 只折算到 priced 一组：非缓存输入 60*1.0 + 输出 10*2.0 + 缓存读 40*0.5 = 100（每百万 token）
        let expected_usd = (60.0 * 1.0 + 10.0 * 2.0 + 40.0 * 0.5) / 1_000_000.0;
        assert!((summary.cost_usd - expected_usd).abs() < 1e-12);
        assert!((summary.cost_cny - expected_usd * 7.0).abs() < 1e-12);
        // 分子 = 40 + 30 = 70；分母 = 100（included input）+ 50 + 30 + 20（separate）= 200
        let rate = summary.cache_hit_rate.expect("应有命中率");
        assert!((rate - 70.0 / 200.0).abs() < 1e-12);

        // 分母为 0（无输入、无缓存）→ None
        let empty = merge_summaries(&[], &pricing, 7.0);
        assert!(empty.cache_hit_rate.is_none());
        assert_eq!(empty.requests, 0);
        assert_eq!(empty.cost_usd, 0.0);

        // 只有 included 源时命中率 = read / input
        let only_included = merge_summaries(&[("zcode", included)], &pricing, 7.0);
        assert!((only_included.cache_hit_rate.unwrap() - 0.4).abs() < 1e-12);
        // 只有 separate 源、且输入与缓存全为 0 → None（分母 0）
        let zero_separate = SourceTotals::default();
        assert!(merge_summaries(&[("kimi", zero_separate)], &pricing, 7.0)
            .cache_hit_rate
            .is_none());
    }

    /// 失败来源进 failed_sources、其余来源照常合并（单源失败不拖垮整页）；
    /// 「库不存在」的 0 条不算失败
    #[test]
    fn collect_sources_tracks_failures() {
        let make_row = |ts: i64, source: &str| RequestLogRow {
            source: source.to_string(),
            started_at: ts,
            model_id: "m".into(),
            provider_id: "p".into(),
            input_tokens: 1,
            output_tokens: 1,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            total_tokens: 2,
            cost_usd: 0.0,
            cost_cny: 0.0,
            session_id: None,
            project: None,
            duration_ms: None,
            ttft_ms: None,
            speed_tps: None,
            speed_quality: None,
            first_token_estimated_tps: None,
            device: None,
            row_key: format!("{source}|{ts}"),
            status: None,
            error_code: None,
            retry_count: 0,
            timing_estimated: false,
            service_tier: None,
        };
        let (totals, rows, failed) =
            collect_sources(&["codex", "kimi", "dsh"], |source| match source {
                "kimi" => Err("no such table: model_usage".to_string()),
                // dsh 库不存在（未安装）：正常 0 条，不算失败
                "dsh" => Ok((SourceTotals::default(), Vec::new())),
                other => Ok((
                    SourceTotals {
                        requests: 1,
                        ..Default::default()
                    },
                    vec![make_row(1000, other)],
                )),
            });
        let total: i64 = totals.iter().map(|(_, item)| item.requests).sum();
        assert_eq!(total, 1);
        assert_eq!(totals.len(), 2);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].source, "codex");
        assert_eq!(failed, vec!["kimi".to_string()]);
    }

    /// 具体设备筛选（device 非空）：远端请求改带 devices（不再 exclude 本机，
    /// 服务端 devices 优先级更高），且跳过全部本机来源拉取（行与聚合都只来自
    /// 该远端设备）；远端失败照常把 "remote" 计入 failed_sources（该口径下
    /// 唯一来源，total 为 0 时空表也要有提示）。
    #[test]
    fn device_filter_targets_remote_and_skips_local() {
        // 请求构造：devices / exclude_device 随筛选口径互换；单来源与模型透传
        let req = remote_records_request(
            &["codex"],
            0,
            1000,
            Some("glm-5"),
            20,
            Some("dev-x"),
            "dev-local",
        );
        assert_eq!(req.devices, "dev-x");
        assert_eq!(req.exclude_device, "");
        assert_eq!(req.source, "codex");
        assert_eq!(req.model_id, "glm-5");
        let req = remote_records_request(
            &["codex", "claude"],
            0,
            1000,
            None,
            40,
            None,
            "dev-local",
        );
        assert_eq!(req.exclude_device, "dev-local");
        assert_eq!(req.devices, "");
        assert_eq!(req.source, "");

        // 编排：具体设备筛选时 local_fetch 不被调用（scope 即使是 local，
        // 远端一路也必拉）；远端行 / 聚合照常归并。计数用 Cell：collect_sources
        // 的接缝是 Fn（&self 计数不改捕获，Fn 闭包内可自增）
        let local_calls = std::cell::Cell::new(0);
        let make_resp = || crate::sync::RemoteUsageRecords {
            total: 1,
            rows: vec![crate::sync::RemoteUsageRecord {
                service_tier: None,
                speed_evidence: None,
                device_id: "dev-x".into(),
                source: "codex".into(),
                local_rowid: 1,
                started_at: 1000,
                model_id: "m".into(),
                provider_id: "p".into(),
                input_tokens: 1,
                output_tokens: 2,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                reasoning_tokens: 0,
                computed_total_tokens: 3,
                session_id: None,
                project_key: None,
                project_display: None,
                duration_ms: None,
                time_to_first_token_ms: None,
                status: None,
                error_code: None,
                retry_count: 0,
                timing_estimated: None,
            }],
            by_model: vec![crate::sync::RemoteUsageModelGroup {
                source: "codex".into(),
                model_id: "m".into(),
                provider_id: "p".into(),
                requests: 1,
                input_tokens: 1,
                output_tokens: 2,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
                total_tokens: 3,
            }],
        };
        let (totals, rows, failed) = collect_log_lanes(
            &["codex", "claude"],
            false,
            Some("dev-x"),
            |_| {
                local_calls.set(local_calls.get() + 1);
                Ok((SourceTotals::default(), Vec::new()))
            },
            || Ok(make_resp()),
        );
        assert_eq!(local_calls.get(), 0, "具体设备筛选跳过全部本机来源拉取");
        assert!(failed.is_empty());
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].device.as_deref(), Some("dev-x"));
        let total: i64 = totals.iter().map(|(_, item)| item.requests).sum();
        assert_eq!(total, 1, "汇总同口径只聚合远端该设备");

        // 远端失败：唯一来源失败 → "remote" 计入 failed_sources（空表有提示）
        let (_, rows, failed) = collect_log_lanes(
            &["codex"],
            false,
            Some("dev-x"),
            |_| Err("具体设备筛选不应拉本机来源".to_string()),
            || Err("远端不可达".to_string()),
        );
        assert_eq!(failed, vec!["remote".to_string()]);
        assert!(rows.is_empty());
    }

    /// 会话元表相关子查询：有表才拼、无表降级为 NULL
    #[test]
    fn session_meta_project_expr_guards_missing_table() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE model_usage (session_id TEXT);")
            .unwrap();
        assert!(session_meta_project_expr(&conn).is_none());
        conn.execute_batch(
            "CREATE TABLE session_meta (session_id TEXT PRIMARY KEY, cwd TEXT, project_key TEXT);",
        )
        .unwrap();
        let expr = session_meta_project_expr(&conn).unwrap();
        assert!(expr.contains("sm.session_id = model_usage.session_id"));
        assert!(expr.contains("sm.project_key"));
    }

    /// scope 入参归一："all" = 全部设备；None / "local" / 未知值一律仅本机
    /// （缺省安全，旧前端不传该参数时行为不变）
    #[test]
    fn scope_all_parses() {
        assert!(scope_all(Some("all")));
        assert!(!scope_all(Some("local")));
        assert!(!scope_all(Some("")));
        assert!(!scope_all(Some("nope")));
        assert!(!scope_all(None));
    }

    /// 远端响应按真实 source 分桶：聚合来自 by_model（含 token 各项）、明细
    /// 行字段映射（proto 8 起耗时 / 首字透传、速度恒 None、project_display
    /// 优先、device 带回）；不在来源集合里的 source（cursor）跳过；空模型
    /// 分组只进总和。
    #[test]
    fn split_remote_records_buckets_by_source() {
        let resp = crate::sync::RemoteUsageRecords {
            total: 3,
            rows: vec![
                crate::sync::RemoteUsageRecord {
                service_tier: None,
                speed_evidence: None,
                    device_id: "dev-a".into(),
                    source: "claude".into(),
                    local_rowid: 7,
                    started_at: 2000,
                    model_id: "claude-x".into(),
                    provider_id: "p".into(),
                    input_tokens: 100,
                    output_tokens: 50,
                    cache_read_input_tokens: 30,
                    cache_creation_input_tokens: 20,
                    reasoning_tokens: 0,
                    computed_total_tokens: 170,
                    session_id: Some("s9".into()),
                    project_key: Some("/repo".into()),
                    project_display: Some("repo".into()),
                    duration_ms: Some(2500.0),
                    time_to_first_token_ms: Some(500.0),
                    status: None,
                    error_code: None,
                    retry_count: 0,
                    timing_estimated: None,
                },
                crate::sync::RemoteUsageRecord {
                service_tier: None,
                speed_evidence: None,
                    device_id: "dev-b".into(),
                    source: "cursor".into(), // 无本地来源路：应被跳过
                    local_rowid: 1,
                    started_at: 3000,
                    model_id: "cursor-m".into(),
                    provider_id: "p".into(),
                    input_tokens: 1,
                    output_tokens: 1,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                    reasoning_tokens: 0,
                    computed_total_tokens: 2,
                    session_id: None,
                    project_key: None,
                    project_display: None,
                    duration_ms: None,
                    time_to_first_token_ms: None,
                    status: None,
                    error_code: None,
                    retry_count: 0,
                    timing_estimated: None,
                },
            ],
            by_model: vec![
                crate::sync::RemoteUsageModelGroup {
                    source: "claude".into(),
                    model_id: "claude-x".into(),
                    provider_id: "p".into(),
                    requests: 1,
                    input_tokens: 100,
                    output_tokens: 50,
                    cache_read_tokens: 30,
                    cache_write_tokens: 20,
                    reasoning_tokens: 0,
                    total_tokens: 170,
                },
                // 空模型分组：计入总和、不进成本折算输入
                crate::sync::RemoteUsageModelGroup {
                    source: "codex".into(),
                    model_id: String::new(),
                    provider_id: String::new(),
                    requests: 2,
                    input_tokens: 10,
                    output_tokens: 5,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                    reasoning_tokens: 0,
                    total_tokens: 15,
                },
            ],
        };
        let lanes = split_remote_records(resp, &["codex", "claude"]);
        let codex = lanes.iter().find(|(s, _, _)| *s == "codex").unwrap();
        assert_eq!(codex.1.requests, 2);
        assert_eq!(codex.1.input_tokens, 10);
        assert!(codex.1.by_model.is_empty(), "空模型分组不进折算输入");
        assert!(codex.2.is_empty());

        let claude = lanes.iter().find(|(s, _, _)| *s == "claude").unwrap();
        assert_eq!(claude.1.requests, 1);
        assert_eq!(claude.1.total_tokens, 170);
        assert_eq!(claude.1.by_model.len(), 1);
        assert_eq!(claude.2.len(), 1);
        let row = &claude.2[0];
        assert_eq!(row.source, "claude");
        assert_eq!(row.device.as_deref(), Some("dev-a"));
        assert_eq!(row.project.as_deref(), Some("repo"));
        assert_eq!(row.total_tokens, 170);
        assert_eq!(row.duration_ms, Some(2500.0), "远端行耗时透传");
        assert_eq!(row.ttft_ms, Some(500.0), "远端行首字透传");
        assert!(row.speed_tps.is_some());
        assert_eq!(row.speed_quality, Some(crate::token_speed::SpeedQuality::RequestAverage));
        assert_eq!(row.session_id.as_deref(), Some("s9"));
    }

    /// 远端分桶并入归并集合：对应来源的聚合累加（by_model 追加）、本地缺失
    /// 的来源独立成条目；明细行进入全局列表。
    #[test]
    fn merge_remote_lanes_accumulates_into_lanes() {
        let lanes = split_remote_records(
            crate::sync::RemoteUsageRecords {
                total: 2,
                rows: vec![crate::sync::RemoteUsageRecord {
                service_tier: None,
                speed_evidence: None,
                    device_id: "dev-a".into(),
                    source: "codex".into(),
                    local_rowid: 1,
                    started_at: 1000,
                    model_id: "m".into(),
                    provider_id: "p".into(),
                    input_tokens: 1,
                    output_tokens: 1,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                    reasoning_tokens: 0,
                    computed_total_tokens: 2,
                    session_id: None,
                    project_key: None,
                    project_display: None,
                    duration_ms: None,
                    time_to_first_token_ms: None,
                    status: None,
                    error_code: None,
                    retry_count: 0,
                    timing_estimated: None,
                }],
                by_model: vec![crate::sync::RemoteUsageModelGroup {
                    source: "codex".into(),
                    model_id: "m".into(),
                    provider_id: "p".into(),
                    requests: 1,
                    input_tokens: 1,
                    output_tokens: 1,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                    reasoning_tokens: 0,
                    total_tokens: 2,
                }],
            },
            &["codex", "claude"],
        );
        let mut totals: Vec<(&'static str, SourceTotals)> = vec![(
            "codex",
            SourceTotals {
                requests: 3,
                input_tokens: 30,
                output_tokens: 10,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                total_tokens: 40,
                by_model: vec![ModelTokens {
                    model_id: "m".into(),
                    input_tokens: 30,
                    output_tokens: 10,
                    cache_read_tokens: 0,
                    total_tokens: 40,
    cache_write_tokens: 0,
                    billing: None,
}],
            },
        )];
        let mut rows: Vec<RequestLogRow> = Vec::new();
        merge_remote_lanes(&mut totals, &mut rows, lanes);
        let codex = totals.iter().find(|(s, _)| *s == "codex").unwrap();
        assert_eq!(codex.1.requests, 4);
        assert_eq!(codex.1.input_tokens, 31);
        assert_eq!(codex.1.by_model.len(), 2, "by_model 追加、不合并同模型");
        // 本地缺失的来源（claude 无本地条目）独立成条目（这里是 0 条聚合，
        // split 对不存在的数据同样产出空桶，并入无害）
        assert_eq!(totals.len(), 2);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].device.as_deref(), Some("dev-a"));
    }

    /// 归并排序加入 device 维度：同毫秒本机行（device None）恒排在远端行
    /// 之前，远端行之间按设备 id 稳定序，再按来源名稳定序。
    #[test]
    fn merged_sort_puts_local_before_remote_at_same_ms() {
        let make = |ts: i64, source: &str, device: Option<&str>| RequestLogRow {
            source: source.to_string(),
            started_at: ts,
            model_id: "m".into(),
            provider_id: "p".into(),
            input_tokens: 1,
            output_tokens: 1,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            total_tokens: 2,
            cost_usd: 0.0,
            cost_cny: 0.0,
            session_id: None,
            project: None,
            duration_ms: None,
            ttft_ms: None,
            speed_tps: None,
            speed_quality: None,
            first_token_estimated_tps: None,
            device: device.map(String::from),
            row_key: format!("{source}|{}", device.unwrap_or("local")),
            status: None,
            error_code: None,
            retry_count: 0,
            timing_estimated: false,
            service_tier: None,
        };
        let mut merged = vec![
            make(1000, "codex", Some("dev-b")),
            make(1000, "codex", None),
            make(1000, "claude", Some("dev-a")),
            make(2000, "codex", None),
        ];
        merged.sort_by(|a, b| {
            b.started_at
                .cmp(&a.started_at)
                .then_with(|| a.device.cmp(&b.device))
                .then_with(|| a.source.cmp(&b.source))
        });
        // 2000 本机 → 1000 本机 codex → 1000 远端 dev-a claude → 1000 远端 dev-b codex
        assert_eq!(merged[0].started_at, 2000);
        assert!(merged[0].device.is_none());
        assert_eq!(merged[1].source, "codex");
        assert!(merged[1].device.is_none());
        assert_eq!(merged[2].device.as_deref(), Some("dev-a"));
        assert_eq!(merged[2].source, "claude");
        assert_eq!(merged[3].device.as_deref(), Some("dev-b"));
        assert_eq!(merged[3].source, "codex");
    }

    /// 归并排序的确定性次序键：同源同设备同毫秒的并发记录以不同输入顺序排序
    /// 两次，输出顺序恒一致且等于按 row_key 倒序。
    #[test]
    fn merged_sort_orders_same_ms_same_source_by_row_key_desc() {
        let make = |row_key: &str| RequestLogRow {
            source: "codex".to_string(),
            started_at: 1000,
            model_id: "m".into(),
            provider_id: "p".into(),
            input_tokens: 1,
            output_tokens: 1,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            total_tokens: 2,
            cost_usd: 0.0,
            cost_cny: 0.0,
            session_id: None,
            project: None,
            duration_ms: None,
            ttft_ms: None,
            speed_tps: None,
            speed_quality: None,
            first_token_estimated_tps: None,
            device: Some("dev-a".to_string()),
            row_key: row_key.to_string(),
            status: None,
            error_code: None,
            retry_count: 0,
            timing_estimated: false,
            service_tier: None,
        };
        let mut first = vec![
            make("codex|dev-a|1"),
            make("codex|dev-a|3"),
            make("codex|dev-a|2"),
        ];
        let mut second = vec![
            make("codex|dev-a|2"),
            make("codex|dev-a|1"),
            make("codex|dev-a|3"),
        ];
        sort_merged_rows(&mut first);
        sort_merged_rows(&mut second);

        let keys_first: Vec<&str> = first.iter().map(|r| r.row_key.as_str()).collect();
        let keys_second: Vec<&str> = second.iter().map(|r| r.row_key.as_str()).collect();
        let expected = vec!["codex|dev-a|3", "codex|dev-a|2", "codex|dev-a|1"];
        assert_eq!(keys_first, keys_second);
        assert_eq!(keys_first, expected);
    }

    /// 远端行序列化：device 字段带回设备 id；本机行省略该字段（旧前端契约
    /// 不受影响）。proto 8：耗时/首字透传（服务端回传真实值），速度恒 null。
    #[test]
    fn remote_row_serialization_contract() {
        let mut local = crate::sync::RemoteUsageRecord {
                service_tier: None,
                speed_evidence: None,
            device_id: String::new(),
            source: "codex".into(),
            local_rowid: 1,
            started_at: 1000,
            model_id: "m".into(),
            provider_id: "p".into(),
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 2,
            session_id: None,
            project_key: None,
            project_display: None,
            duration_ms: Some(1200.0),
            time_to_first_token_ms: Some(300.0),
            status: None,
            error_code: None,
            retry_count: 0,
            timing_estimated: None,
        };
        local.device_id = "dev-a".into();
        let row = remote_row_to_log(&local);
        let json = serde_json::to_value(&row).unwrap();
        assert_eq!(json["device"], "dev-a");
        assert_eq!(json["duration_ms"], 1200.0, "远端行耗时透传");
        assert_eq!(json["ttft_ms"], 300.0, "远端行首字透传");
        assert!(json["speed_tps"].as_f64().unwrap() > 0.0);

        let mut local_row = row.clone();
        local_row.device = None;
        let json = serde_json::to_value(&local_row).unwrap();
        assert!(json.get("device").is_none(), "本机行不序列化 device 字段");
    }

    /// 稳定行键契约：本机行 = "{source}|{id}"（INTEGER / TEXT id 均按原值转
    /// 字符串，无 id 列的旧表回退 rowid 且不报错）；远端行 =
    /// "{source}|{device_id}|{local_rowid}"；select_list 的列数与 row_to_log
    /// 的读取下标一致（行键在下标 17）。
    #[test]
    fn row_key_is_stable_for_local_legacy_and_remote_rows() {
        // INTEGER id（claude 等导入库形态）：key = "claude|12"
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                id INTEGER PRIMARY KEY,
                started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER, computed_total_tokens INTEGER);
             INSERT INTO model_usage VALUES (12, 1000, 'm', 'p', 1, 2, 0, 0, 0, 3);",
        )
        .unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&conn, "claude"));
        let row = conn.query_row(&sql, [], |r| row_to_log(r, "claude")).unwrap();
        assert_eq!(row.row_key, "claude|12");
        // 行键在 17、状态扩展列在 18~20、请求模式在 21。
        let stmt = conn.prepare(&sql).unwrap();
        assert_eq!(stmt.column_count(), 22);
        assert!(row.service_tier.is_none());
        drop(stmt);

        conn.execute_batch("ALTER TABLE model_usage ADD COLUMN service_tier TEXT;
                            UPDATE model_usage SET service_tier = 'priority';").unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&conn, "codex"));
        let row = conn.query_row(&sql, [], |r| row_to_log(r, "codex")).unwrap();
        assert_eq!(row.row_key, "codex|12");
        assert_eq!(row.service_tier.as_deref(), Some("fast"));

        // TEXT id（ZCode 主库形态）：key 原样带文本，不被转成数字
        let zcode = Connection::open_in_memory().unwrap();
        zcode.execute_batch(
            "CREATE TABLE model_usage (
                id TEXT PRIMARY KEY,
                started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER, computed_total_tokens INTEGER, status TEXT);
             INSERT INTO model_usage VALUES
                ('row-abc', 1000, 'm', 'p', 1, 2, 0, 0, 0, 3, 'completed');",
        )
        .unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&zcode, "zcode"));
        let row = zcode.query_row(&sql, [], |r| row_to_log(r, "zcode")).unwrap();
        assert_eq!(row.row_key, "zcode|row-abc");

        // 无 id 列的旧表：回退 rowid（首行 rowid = 1），不报错
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                    input_tokens INTEGER, output_tokens INTEGER,
                    cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                    reasoning_tokens INTEGER, computed_total_tokens INTEGER);
                 INSERT INTO model_usage VALUES (1000, 'm', 'p', 1, 2, 0, 0, 0, 3);",
            )
            .unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&legacy, "kimi"));
        let row = legacy.query_row(&sql, [], |r| row_to_log(r, "kimi")).unwrap();
        assert_eq!(row.row_key, "kimi|1");

        // 远端行："{source}|{device_id}|{local_rowid}"
        let remote = crate::sync::RemoteUsageRecord {
            service_tier: None,
            speed_evidence: None,
            device_id: "dev-a".into(),
            source: "codex".into(),
            local_rowid: 7,
            started_at: 1000,
            model_id: "m".into(),
            provider_id: "p".into(),
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            reasoning_tokens: 0,
            computed_total_tokens: 2,
            session_id: None,
            project_key: None,
            project_display: None,
            duration_ms: None,
            time_to_first_token_ms: None,
            status: None,
            error_code: None,
            retry_count: 0,
            timing_estimated: None,
        };
        assert_eq!(remote_row_to_log(&remote).row_key, "codex|dev-a|7");
    }

    #[test]
    fn task_request_row_id_accepts_only_canonical_local_keys() {
        assert_eq!(task_request_row_id("codex", "codex|12"), Some(12));
        assert_eq!(task_request_row_id("claude", "claude|24"), Some(24));
        for (source, key) in [
            ("codex", "claude|12"),
            ("codex", "codex|device-a|12"),
            ("codex", "codex|012"),
            ("codex", "codex|"),
            ("codex", "codex|9223372036854775808"),
            ("kimi", "kimi|12"),
        ] {
            assert_eq!(task_request_row_id(source, key), None);
        }
    }

    #[test]
    fn task_request_log_requires_exact_unambiguous_row_and_session() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                id INTEGER,
                started_at INTEGER, session_id TEXT COLLATE NOCASE,
                model_id TEXT, provider_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER, computed_total_tokens INTEGER,
                status TEXT, error_code TEXT, retry_count INTEGER);
             INSERT INTO model_usage VALUES
                (12, 1000, 'Session-a', 'paid-model', 'p', 20, 5, 10, 0, 0, 25, 'error', 'rate_limit', 2),
                (13, 1000, 'Session-b', 'other-model', 'p', 20, 5, 10, 0, 0, 25, 'completed', NULL, 0),
                (12, 1001, 'Session-a', 'later-model', 'p', 20, 5, 10, 0, 0, 25, 'completed', NULL, 0);",
        )
        .unwrap();
        let detail = query_task_request_log(&conn, "codex", 12, 1000, "Session-a")
            .unwrap()
            .unwrap();
        assert_eq!(detail.row_key, "codex|12");
        assert_eq!(detail.model_id, "paid-model");
        assert_eq!(detail.session_id.as_deref(), Some("Session-a"));
        assert_eq!(detail.status.as_deref(), Some("error"));
        assert_eq!(detail.error_code.as_deref(), Some("rate_limit"));
        assert_eq!(detail.retry_count, 2);
        assert!(detail.device.is_none());
        for (id, ts, session) in [
            (12, 1000, "session-a"),
            (12, 1000, "Session-b"),
            (12, 1002, "Session-a"),
            (14, 1000, "Session-a"),
        ] {
            assert!(query_task_request_log(&conn, "codex", id, ts, session)
                .unwrap()
                .is_none());
        }
        conn.execute_batch("INSERT INTO model_usage SELECT * FROM model_usage WHERE id=12 AND started_at=1000")
            .unwrap();
        assert!(query_task_request_log(&conn, "codex", 12, 1000, "Session-a")
            .unwrap()
            .is_none());

        conn.execute_batch("ALTER TABLE model_usage DROP COLUMN id").unwrap();
        let legacy = query_task_request_log(&conn, "claude", 1, 1000, "Session-a")
            .unwrap()
            .unwrap();
        assert_eq!(legacy.row_key, "claude|1");
        conn.execute_batch("ALTER TABLE model_usage DROP COLUMN session_id")
            .unwrap();
        assert!(query_task_request_log(&conn, "claude", 1, 1000, "Session-a")
            .unwrap()
            .is_none());
    }

    /// 远端行的状态扩展列（proto 10）：status 经 normalize_status 归一（只认
    /// completed / cancelled / error，其它含空串归 None）、error_code 空串归
    /// None、retry_count / timing_estimated 透传（None 当 false）；速度逻辑
    /// 不变——带「明确不可用」空 span 证据时不回退总耗时，无证据时照旧按
    /// duration_ms 算请求均速。
    #[test]
    fn remote_row_status_fields_flow_through_and_normalize() {
        let make = |status: Option<&str>, error_code: Option<&str>, evidence: Option<crate::token_speed::SpeedEvidence>| {
            crate::sync::RemoteUsageRecord {
                service_tier: None,
                speed_evidence: evidence,
                device_id: "dev-a".into(),
                source: "claude".into(),
                local_rowid: 5,
                started_at: 1000,
                model_id: "m".into(),
                provider_id: "p".into(),
                input_tokens: 1,
                output_tokens: 500,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                reasoning_tokens: 0,
                computed_total_tokens: 501,
                session_id: None,
                project_key: None,
                project_display: None,
                duration_ms: Some(10_000.0),
                time_to_first_token_ms: None,
                status: status.map(str::to_string),
                error_code: error_code.map(str::to_string),
                retry_count: 2,
                timing_estimated: Some(true),
            }
        };
        // 白名单内状态原样下发；错误码 / 重试 / 估算标记透传（trim 由服务端
        // 入库前做，客户端只做空串防御）
        let row = remote_row_to_log(&make(Some("error"), Some("429"), None));
        assert_eq!(row.status.as_deref(), Some("error"));
        assert_eq!(row.error_code.as_deref(), Some("429"));
        assert_eq!(row.retry_count, 2);
        assert!(row.timing_estimated);
        // 非白名单状态（旧 ZCode 的 "success" 等）归未知态 None
        let row = remote_row_to_log(&make(Some("success"), None, None));
        assert_eq!(row.status, None);
        // 空串错误码归 None
        let row = remote_row_to_log(&make(Some("completed"), Some(""), None));
        assert_eq!(row.status.as_deref(), Some("completed"));
        assert_eq!(row.error_code, None);
        // timing_estimated 缺失（旧服务端不返回）当 false
        let mut record = make(Some("completed"), None, None);
        record.timing_estimated = None;
        assert!(!remote_row_to_log(&record).timing_estimated);

        // 速度逻辑不变（a）：无证据 → 按 duration_ms 回退算请求均速
        let row = remote_row_to_log(&make(Some("completed"), None, None));
        assert!(row.speed_tps.is_some());
        assert_eq!(row.speed_quality, Some(crate::token_speed::SpeedQuality::RequestAverage));

        // 速度逻辑不变（b）：「明确不可用」的空 span 证据（error 行随明细
        // 上传的形态）→ 不按总耗时回退，速度恒 None
        let unavailable = crate::token_speed::SpeedEvidence {
            version: 1,
            span_ms: None,
            quality: None,
        };
        let row = remote_row_to_log(&make(Some("error"), Some("429"), Some(unavailable)));
        assert_eq!(row.speed_tps, None, "显式不可用证据不得回退总耗时");
    }

    /// 状态扩展列（error_code / retry_count / timing_estimated）经
    /// select_list → row_to_log 正确下发；失败状态不产生速度（沿用
    /// is_completed_status 判定）；ZCode 库（有 status 列）的 completed
    /// 原样下发。
    #[test]
    fn status_columns_flow_through_row_to_log() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                id INTEGER PRIMARY KEY,
                started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER, computed_total_tokens INTEGER,
                duration_ms REAL, status TEXT,
                error_code TEXT, retry_count INTEGER, timing_estimated INTEGER);
             INSERT INTO model_usage VALUES
                (1, 1000, 'm', 'p', 1, 900, 0, 0, 0, 901, 8000.0, 'error', '429', 3, 1),
                (2, 2000, 'm', 'p', 1, 900, 0, 0, 0, 901, 8000.0, 'completed', NULL, 1, 0),
                (3, 3000, 'm', 'p', 1, 900, 0, 0, 0, 901, NULL, 'cancelled', NULL, 0, NULL);",
        )
        .unwrap();
        // 错误行：状态 / 错误码 / 重试 / 估算标记原样下发，无速度
        let sql = format!("SELECT {} FROM model_usage WHERE id = 1", select_list(&conn, "claude"));
        let row = conn.query_row(&sql, [], |r| row_to_log(r, "claude")).unwrap();
        assert_eq!(row.status.as_deref(), Some("error"));
        assert_eq!(row.error_code.as_deref(), Some("429"));
        assert_eq!(row.retry_count, 3);
        assert!(row.timing_estimated);
        assert_eq!(row.speed_tps, None, "error 行不产生速度");

        // 完成行：completed 下发、有速度
        let sql = format!("SELECT {} FROM model_usage WHERE id = 2", select_list(&conn, "claude"));
        let row = conn.query_row(&sql, [], |r| row_to_log(r, "claude")).unwrap();
        assert_eq!(row.status.as_deref(), Some("completed"));
        assert_eq!(row.error_code, None);
        assert_eq!(row.retry_count, 1);
        assert!(!row.timing_estimated);
        assert!(row.speed_tps.is_some(), "completed 行应有速度");
        // 序列化契约：None 的字段省略、非 None 输出
        let json = serde_json::to_value(&row).unwrap();
        assert_eq!(json["status"], "completed");
        assert!(json.get("error_code").is_none());

        // 中断行：cancelled 下发、无速度
        let sql = format!("SELECT {} FROM model_usage WHERE id = 3", select_list(&conn, "claude"));
        let row = conn.query_row(&sql, [], |r| row_to_log(r, "claude")).unwrap();
        assert_eq!(row.status.as_deref(), Some("cancelled"));
        assert_eq!(row.speed_tps, None, "cancelled 行不产生速度");

        // ZCode 库形态（status 列在 select_list 下标 15 已有）：同列同读
        let zcode = Connection::open_in_memory().unwrap();
        zcode.execute_batch(
            "CREATE TABLE model_usage (
                id TEXT PRIMARY KEY,
                started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER, computed_total_tokens INTEGER,
                status TEXT, error_code TEXT, retry_count INTEGER);
             INSERT INTO model_usage VALUES
                ('r1', 1000, 'm', 'p', 1, 900, 0, 0, 0, 901, 'error', 'timeout', 2);",
        )
        .unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&zcode, "zcode"));
        let row = zcode.query_row(&sql, [], |r| row_to_log(r, "zcode")).unwrap();
        assert_eq!(row.status.as_deref(), Some("error"));
        assert_eq!(row.error_code.as_deref(), Some("timeout"));
        assert_eq!(row.retry_count, 2);
        assert!(!row.timing_estimated, "ZCode 库无该列恒 false");
    }

    /// 无状态扩展列的旧库降级：error_code / timing_estimated 按 NULL、
    /// retry_count 按 0 下发，不报错；status 列存在但值为白名单外的字符串
    ///（如 "success"）时下发 None，但速度判定沿用原始值（success 视为完成）。
    #[test]
    fn status_columns_degrade_on_legacy_tables() {
        // 完全没有状态扩展列的库（如 kimi 旧表）
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE model_usage (
                    id INTEGER PRIMARY KEY,
                    started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                    input_tokens INTEGER, output_tokens INTEGER,
                    cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                    reasoning_tokens INTEGER, computed_total_tokens INTEGER);
                 INSERT INTO model_usage VALUES (1, 1000, 'm', 'p', 1, 900, 0, 0, 0, 901);",
            )
            .unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&legacy, "kimi"));
        let row = legacy.query_row(&sql, [], |r| row_to_log(r, "kimi")).unwrap();
        assert_eq!(row.status, None);
        assert_eq!(row.error_code, None);
        assert_eq!(row.retry_count, 0);
        assert!(!row.timing_estimated);
        // duration_ms 列都没有 → 无速度，但行本身可读
        assert_eq!(row.speed_tps, None);

        // 只有 status 列且值为白名单外字符串：下发 None、速度按完成算
        let with_status = Connection::open_in_memory().unwrap();
        with_status
            .execute_batch(
                "CREATE TABLE model_usage (
                    id INTEGER PRIMARY KEY,
                    started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                    input_tokens INTEGER, output_tokens INTEGER,
                    cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                    reasoning_tokens INTEGER, computed_total_tokens INTEGER,
                    duration_ms REAL, status TEXT);
                 INSERT INTO model_usage VALUES (1, 1000, 'm', 'p', 1, 900, 0, 0, 0, 901, 8000.0, 'success');",
            )
            .unwrap();
        let sql = format!("SELECT {} FROM model_usage", select_list(&with_status, "kimi"));
        let row = with_status.query_row(&sql, [], |r| row_to_log(r, "kimi")).unwrap();
        assert_eq!(row.status, None, "success 不在白名单，按未知下发");
        assert!(row.speed_tps.is_some(), "速度判定沿用原始 status（success 视为完成）");
    }

    /// 模型筛选清单忽略空模型名（Claude 历史失败行的模型名三级回退全部
    /// 失败时为空串），正常模型计数不受影响。
    #[test]
    fn source_models_skip_empty_model_ids() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL, model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER, computed_total_tokens INTEGER);
             INSERT INTO model_usage VALUES
                (100, 'glm-5.3', 'p', 1, 1, 0, 0, 0, 2),
                (200, '', 'p', 1, 1, 0, 0, 0, 2),
                (300, 'glm-5.3', 'p', 1, 1, 0, 0, 0, 2),
                (400, NULL, 'p', 1, 1, 0, 0, 0, 2);",
        )
        .unwrap();
        let models = query_source_models_at(&conn, 0, 1000).unwrap();
        assert_eq!(models.len(), 1, "空串与 NULL 模型名不进清单");
        assert_eq!(models[0].model_id, "glm-5.3");
        assert_eq!(models[0].count, 2);
    }

    #[test]
    fn only_registered_sync_sources_get_remote_lanes() {
        let lanes = split_remote_records(Default::default(), &SOURCES);
        let names: Vec<_> = lanes.iter().map(|lane| lane.0).collect();
        assert_eq!(names, ["zcode","codex","claude","kimi","dsh","opencode","minimaxcode"]);
        for source in ["copilot", "gemini"] {
            assert!(!is_remote_source(source));
            assert!(fetch_remote_lane(&[source], 0, 1, None, 1, None).unwrap().rows.is_empty());
        }
    }

    /// 查询前增量导入的分发覆盖面：覆盖所有带派生库导入路的来源，
    /// zcode（直接读主库、无独立导入路）不在集合里。
    #[test]
    fn pre_query_import_covers_every_derived_source() {
        let expected = [
            "copilot",
            "gemini",
            "claude",
            "codex",
            "dsh",
            "kimi",
            "minimaxcode",
            "opencode",
        ];
        for source in SOURCES {
            assert_eq!(
                import_fn_for_source(source).is_some(),
                expected.contains(&source),
                "来源 {source} 的导入分发判定与预期集合不一致"
            );
        }
        assert!(import_fn_for_source("zcode").is_none());
        assert!(import_fn_for_source("cursor").is_none());
        for source in expected {
            assert!(
                import_fn_for_source(source).is_some(),
                "来源 {source} 应有查询前导入路"
            );
        }
    }

    /// 灵动岛模型用量聚合：内存表插入 3 条数据（两个模型、其中一条 provider_id 不同），
    /// 断言聚合后行数、请求数、token 求和，以及 summary 严格等于逐行之和。
    #[test]
    fn model_usage_aggregates_by_provider_and_matches_summary() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL,
                provider_id TEXT,
                model_id TEXT,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cache_read_input_tokens INTEGER,
                cache_creation_input_tokens INTEGER,
                computed_total_tokens INTEGER
            );
            INSERT INTO model_usage VALUES
                (1000, 'prov-a', 'glm-5', 1000, 200, 300, 0, 1200),
                (2000, 'prov-b', 'glm-5', 2000, 500, 600, 100, 2500),
                (3000, 'prov-a', 'deepseek-r1', 800, 400, 0, 0, 1200);",
        )
        .unwrap();

        let mut pricing = BTreeMap::new();
        pricing.insert(
            "glm-5".to_string(),
            crate::pricing::ModelPrice {
                input: 1.0,
                output: 2.0,
                cache_read: 0.1,
                cache_write: None,
            },
        );
        let fx = 7.2;

        let (mut rows, hit_num, hit_den) =
            query_source_model_usage(&conn, "zcode", 0, 5000, &pricing, fx).unwrap();
        rows.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens));

        assert_eq!(rows.len(), 2, "同源同模型不同 provider_id 应合并为 1 行");
        assert_eq!(rows[0].model_id, "glm-5");
        assert_eq!(rows[0].requests, 2);
        assert_eq!(rows[0].input_tokens, 3000);
        assert_eq!(rows[0].output_tokens, 700);
        assert_eq!(rows[0].cache_read_tokens, 900);
        assert_eq!(rows[0].cache_write_tokens, 100);
        assert_eq!(rows[0].total_tokens, 3700);
        assert!(rows[0].has_price);
        assert!(rows[0].cost_usd > 0.0);

        assert_eq!(rows[1].model_id, "deepseek-r1");
        assert_eq!(rows[1].requests, 1);
        assert_eq!(rows[1].total_tokens, 1200);
        assert!(!rows[1].has_price);
        assert_eq!(rows[1].cost_usd, 0.0);

        let summary = summarize_model_usage(&rows, hit_num, hit_den);
        assert_eq!(summary.requests, rows.iter().map(|r| r.requests).sum::<i64>());
        assert_eq!(
            summary.input_tokens,
            rows.iter().map(|r| r.input_tokens).sum::<i64>()
        );
        assert_eq!(
            summary.output_tokens,
            rows.iter().map(|r| r.output_tokens).sum::<i64>()
        );
        assert_eq!(
            summary.cache_read_tokens,
            rows.iter().map(|r| r.cache_read_tokens).sum::<i64>()
        );
        assert_eq!(
            summary.cache_write_tokens,
            rows.iter().map(|r| r.cache_write_tokens).sum::<i64>()
        );
        assert_eq!(
            summary.total_tokens,
            rows.iter().map(|r| r.total_tokens).sum::<i64>()
        );
        let sum_usd: f64 = rows.iter().map(|r| r.cost_usd).sum();
        let sum_cny: f64 = rows.iter().map(|r| r.cost_cny).sum();
        assert!((summary.cost_usd - sum_usd).abs() < 1e-12);
        assert!((summary.cost_cny - sum_cny).abs() < 1e-12);
        assert_eq!(hit_num, 900);
        assert_eq!(hit_den, 3800);
        assert!((summary.cache_hit_rate.unwrap() - 900.0 / 3800.0).abs() < 1e-12);
        // 新增行级字段：首末时间跨 provider 组取 min/max；无耗时 / 首字列 → None
        assert_eq!(rows[0].first_seen_ms, 1000);
        assert_eq!(rows[0].last_seen_ms, 2000);
        assert!(rows[0].avg_duration_ms.is_none());
        assert!(rows[0].avg_ttft_ms.is_none());
        assert!(rows[0].avg_tps.is_none());
        assert_eq!(rows[0].failed_requests, 0);
        assert_eq!(rows[0].cancelled_requests, 0);
        // 行内命中率（zcode = included 源，分母 = input）：glm-5 = 900 / 3000
        let rate = rows[0].cache_hit_rate.expect("有输入应有命中率");
        assert!((rate - 900.0 / 3000.0).abs() < 1e-12);
    }

    /// 灵动岛趋势：小时桶按当天所有真实可表示小时补零（后续小时也占位），
    /// 各桶 total_tokens 之和与查询窗口内的总量一致；桶首尾严格相邻。
    #[test]
    fn model_usage_trend_pads_hour_buckets_to_full_day() {
        use chrono::TimeZone as _;
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (started_at INTEGER, model_id TEXT, \
             input_tokens INTEGER, output_tokens INTEGER, \
             cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, \
             computed_total_tokens INTEGER);",
        )
        .unwrap();
        let now = 1_700_000_000_000_i64;
        let from = crate::today_usage::local_day_start(now);
        let date = chrono::Local
            .timestamp_millis_opt(from)
            .single()
            .unwrap()
            .date_naive();
        let next = crate::today_usage::local_day_start_on_or_after_date(
            date.succ_opt().unwrap(),
        )
        .unwrap();
        let expected = expected_usage_buckets("hour", from, next);
        assert!(expected.len() > 2);
        // to 只到当前时刻时，小时列表仍覆盖完整当天，未来小时保持占位。
        let expected_to_now = expected_usage_buckets("hour", from, now);
        assert_eq!(expected_to_now.len(), expected.len());
        assert_eq!(expected_to_now.last().unwrap().2, next);
        // 数据只落最早与中间小时；后面的真实小时仍应补零占位。
        let second = expected.len() / 2;
        let (t1, t2) = (expected[0].1, expected[second].1);
        conn.execute(
            "INSERT INTO model_usage VALUES
             (?1,'m-a',1000000,0,250000,50000,1000000),
             (?2,'m-b',1200000,7000000,400000,0,8200000)",
            params![t1, t2],
        )
        .unwrap();
        let (model_rows, _, _) = query_source_model_usage(
            &conn,
            "zcode",
            from,
            next,
            &BTreeMap::new(),
            7.0,
        )
        .unwrap();
        let map = query_source_model_usage_trend(
            &conn,
            "zcode",
            from,
            next,
            trend_bucket_expr("hour").unwrap(),
            &BTreeMap::new(),
        )
        .unwrap();
        let per_source = vec![("zcode", map)];
        let (trend, truncated) =
            assemble_model_usage_trend(&per_source, "hour", from, next, 7.0);
        assert!(!truncated);
        assert_eq!(trend.bucket, "hour");
        assert_eq!(
            trend.buckets.len(),
            expected.len(),
            "桶数须等于当天真实可表示小时数"
        );
        let total: i64 = trend.buckets.iter().map(|b| b.total_tokens).sum();
        assert_eq!(total, 9_200_000, "补零后总和必须等于窗口内实际总量");
        // 四拆之和与模型行口径严格一致（缓存列与合计列沿用既有口径）
        let sum_in: i64 = trend.buckets.iter().map(|b| b.input_tokens).sum();
        let sum_out: i64 = trend.buckets.iter().map(|b| b.output_tokens).sum();
        let sum_read: i64 = trend.buckets.iter().map(|b| b.cache_read_tokens).sum();
        let sum_write: i64 = trend.buckets.iter().map(|b| b.cache_write_tokens).sum();
        assert_eq!(sum_in, model_rows.iter().map(|r| r.input_tokens).sum::<i64>());
        assert_eq!(sum_out, model_rows.iter().map(|r| r.output_tokens).sum::<i64>());
        assert_eq!(sum_read, model_rows.iter().map(|r| r.cache_read_tokens).sum::<i64>());
        assert_eq!(sum_write, model_rows.iter().map(|r| r.cache_write_tokens).sum::<i64>());
        assert_eq!(trend.buckets[0].input_tokens, 1_000_000);
        assert_eq!(trend.buckets[0].cache_read_tokens, 250_000);
        assert_eq!(trend.buckets[0].cache_write_tokens, 50_000);
        assert_eq!(trend.buckets[second].output_tokens, 7_000_000);
        let last = trend.buckets.len() - 1;
        assert!(last > second, "中间小时之后仍应有完整当天占位");
        assert_eq!(trend.buckets[last].total_tokens, 0, "后续真实小时补零占位");
        let empty_idx = (0..trend.buckets.len())
            .find(|index| *index != 0 && *index != second)
            .unwrap();
        assert_eq!(trend.buckets[empty_idx].input_tokens, 0);
        assert_eq!(trend.buckets[empty_idx].output_tokens, 0);
        assert_eq!(trend.buckets[empty_idx].cache_read_tokens, 0);
        assert_eq!(trend.buckets[empty_idx].cache_write_tokens, 0);
        let non_empty: Vec<_> = trend
            .buckets
            .iter()
            .enumerate()
            .filter(|(_, b)| b.total_tokens > 0)
            .collect();
        assert_eq!(non_empty.len(), 2);
        assert_eq!(non_empty[0].0, 0);
        assert_eq!(non_empty[1].0, second);
        // 真实相邻边界：首尾相接，不重叠不留空，最后一柱止于下一可表示日界。
        for pair in trend.buckets.windows(2) {
            assert!(pair[1].from_ms > pair[0].from_ms);
            assert_eq!(pair[1].from_ms, pair[0].to_ms);
        }
        assert_eq!(trend.buckets[last].to_ms, next);
        // 带数据的桶要挂 bySource 堆叠段；零值桶 bySource 为空
        assert_eq!(trend.buckets[0].by_source.len(), 1);
        assert_eq!(trend.buckets[0].by_source[0].source, "zcode");
        assert_eq!(trend.buckets[empty_idx].by_source.len(), 0);
        let hour = expected[second].0.rsplit('T').next().unwrap();
        assert_eq!(trend.buckets[second].label, format!("{hour}:00"));
    }

    /// 小时预期桶必须严格递增、首尾相接且标签唯一；缺失小时跳过、重复
    /// 小时合并，不按固定 24 个或固定 1 小时长度假定。
    #[test]
    fn model_usage_expected_hour_buckets_are_adjacent_and_unique() {
        use chrono::TimeZone as _;
        let now = 1_700_000_000_000_i64;
        let from = crate::today_usage::local_day_start(now);
        let date = chrono::Local
            .timestamp_millis_opt(from)
            .single()
            .unwrap()
            .date_naive();
        let next = crate::today_usage::local_day_start_on_or_after_date(
            date.succ_opt().unwrap(),
        )
        .unwrap();
        let buckets = expected_usage_buckets("hour", from, next);
        assert!(!buckets.is_empty());
        assert!(buckets.len() <= 24);
        assert_eq!(buckets[0].1, from);
        let mut keys = std::collections::HashSet::new();
        for (key, start, end) in &buckets {
            assert!(keys.insert(key.as_str()), "小时标签重复: {key}");
            assert!(*start < *end);
        }
        for pair in buckets.windows(2) {
            assert!(pair[1].1 > pair[0].1);
            assert_eq!(pair[1].1, pair[0].2);
        }
        assert_eq!(buckets.last().unwrap().2, next);
    }

    /// 日 / 月预期桶使用真实日界和月界；日保留至 to 所在日期、400 上限；
    /// 非法极值返回空列表而不 panic。
    #[test]
    fn expected_usage_buckets_day_and_month_use_real_boundaries() {
        use chrono::TimeZone as _;
        let now = 1_700_000_000_000_i64;
        let from = crate::today_usage::local_day_start_days_ago(now, 6);
        let days = expected_usage_buckets("day", from, now);
        assert!(!days.is_empty());
        for pair in days.windows(2) {
            assert!(pair[1].1 > pair[0].1);
            assert_eq!(pair[1].1, pair[0].2);
        }
        let to_date = chrono::Local
            .timestamp_millis_opt(now)
            .single()
            .unwrap()
            .date_naive();
        assert_eq!(days.last().unwrap().0, to_date.format("%Y-%m-%d").to_string());
        assert_eq!(expected_usage_buckets("day", 0, now).len(), 400);

        let months = expected_usage_buckets("month", from, now);
        assert_eq!(months.len(), 24);
        for pair in months.windows(2) {
            assert!(pair[1].1 > pair[0].1);
            assert_eq!(pair[1].1, pair[0].2);
        }
        for (key, start, end) in &months {
            assert!(key.len() == 7 && key.as_bytes()[4] == b'-');
            assert!(*start < *end);
        }
        assert_eq!(
            months.last().unwrap().0,
            to_date.format("%Y-%m").to_string(),
            "月列表包含 to 所在月"
        );
        for bucket in ["hour", "day", "month"] {
            assert!(expected_usage_buckets(bucket, i64::MIN, 0).is_empty());
        }
        assert!(expected_usage_buckets("day", 0, i64::MAX).is_empty());
        assert!(expected_usage_buckets("month", 0, i64::MAX).is_empty());
    }

    #[test]
    fn request_log_extreme_local_times_do_not_panic() {
        use chrono::{DateTime, Utc};
        let max_ms = DateTime::<Utc>::MAX_UTC
            .timestamp_millis()
            .saturating_sub(1);
        let min_ms = DateTime::<Utc>::MIN_UTC
            .timestamp_millis()
            .saturating_add(1);
        let _ = remote_bucket_key(&max_ms.to_string(), "hour", 0, max_ms);
        let _ = remote_bucket_key("11:00", "hour", min_ms, max_ms);
        let _ = remote_bucket_key("12-31", "day", min_ms, max_ms);
        for bucket in ["hour", "day", "month"] {
            let _ = expected_usage_buckets(bucket, min_ms, max_ms);
        }
        let _ = heat_days_for_window(min_ms, max_ms);
        let _ = heat_days_for_window(max_ms, max_ms);
    }

    /// 失败 / 中断计数与活跃日期键：按 status 精确统计（不过滤空模型名）；
    /// 日期键返回去重列表，同一天多条记录只产生 1 个键、跨两天产生 2 个键；
    /// status 列缺失的旧库按 0 / 空列表降级、不报错。
    #[test]
    fn source_status_counts_by_status_and_active_days() {
        let conn = Connection::open_in_memory().unwrap();
        let day = chrono::Local::now().date_naive();
        let at = |h: u32| {
            day.and_hms_opt(h, 0, 0)
                .unwrap()
                .and_local_timezone(chrono::Local)
                .earliest()
                .unwrap()
                .timestamp_millis()
        };
        conn.execute_batch(
            "CREATE TABLE model_usage (started_at INTEGER, model_id TEXT, status TEXT);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO model_usage VALUES
             (?1,'m-a','error'),      -- 失败
             (?2,'','error'),         -- 空模型名的失败行（Claude 历史形态）也必须计入
             (?3,'m-a','cancelled'),  -- 中断
             (?4,'m-b','completed'),
             (?5,'m-b',NULL),         -- 未知状态不计入失败 / 中断
             (?6,'m-c','error'),      -- 与第一行同一天：活跃天数仍是 2 不是 3
             (?7,'m-d','cancelled')",
            params![at(1), at(2), at(3), at(4), at(5), at(23), at(1)],
        )
        .unwrap();
        // 上面第 7 行放在昨天：验证跨天去重
        let yesterday = (day - chrono::Duration::days(1))
            .and_hms_opt(10, 0, 0)
            .unwrap()
            .and_local_timezone(chrono::Local)
            .earliest()
            .unwrap()
            .timestamp_millis();
        conn.execute(
            "UPDATE model_usage SET started_at = ?1 WHERE model_id = 'm-d'",
            params![yesterday],
        )
        .unwrap();

        let (total, failed, cancelled, day_keys) =
            query_source_status_counts(&conn, 0, i64::MAX).unwrap();
        assert_eq!(failed, 3, "error 计 3 条（含空模型名行）");
        assert_eq!(cancelled, 2);
        // 总行数（失败率分母）= 窗口内全部 7 行：含第 2 行空模型名失败行，
        // 而非空模型名行只有 6 行——总行数必须大于非空模型名行数
        assert_eq!(total, 7, "总行数含空模型名失败行");
        assert!(total > 6, "空模型名失败行只计入总行数、不计入非空模型名行数");
        assert_eq!(day_keys.len(), 2, "同一天 6 条只产生 1 个日期键，跨两天共 2 个键");
        let today_key = day.format("%Y-%m-%d").to_string();
        let yesterday_key = (day - chrono::Duration::days(1))
            .format("%Y-%m-%d")
            .to_string();
        assert!(
            day_keys.contains(&today_key) && day_keys.contains(&yesterday_key),
            "日期键应恰好是今天与昨天：{day_keys:?}"
        );

        // 窗口过滤生效：只看今天 02:00 以后（01:00 的失败行落在窗外）
        let today_end = day
            .and_hms_opt(23, 59, 59)
            .unwrap()
            .and_local_timezone(chrono::Local)
            .earliest()
            .unwrap()
            .timestamp_millis();
        let (total_window, failed_window, cancelled_window, day_keys_window) =
            query_source_status_counts(&conn, at(2), today_end).unwrap();
        assert_eq!(total_window, 5, "窗口内共 5 行（含 02:00 空模型名失败行）");
        assert_eq!(failed_window, 2, "02:00 空名行 + 23:00 m-c");
        assert_eq!(cancelled_window, 1, "03:00 m-a");
        assert_eq!(day_keys_window, vec![today_key.clone()], "窗口内只剩今天 1 个日期键");

        // status 列缺失的旧库：0 失败 / 0 中断 / 空日期键列表，不报错
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE model_usage (started_at INTEGER, model_id TEXT);",
            )
            .unwrap();
        let (total, failed, cancelled, day_keys) =
            query_source_status_counts(&legacy, 0, i64::MAX).unwrap();
        assert_eq!((total, failed, cancelled), (0, 0, 0));
        assert!(day_keys.is_empty(), "旧库无 status 列时日期键应为空列表");
    }

    /// B2 项目分组：含行内项目列（claude）、session_meta 子查询（codex）与无项目列（zcode→未归类），
    /// 断言未归类 key 为空串、跨来源同一项目合并、按 total_tokens 降序且花费走既有计价口径。
    #[test]
    fn model_usage_projects_group_includes_unclassified_and_sorts_by_tokens() {
        let claude = Connection::open_in_memory().unwrap();
        claude
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL,
                    provider_id TEXT,
                    model_id TEXT,
                    project_key TEXT,
                    cwd TEXT,
                    input_tokens INTEGER,
                    output_tokens INTEGER,
                    cache_read_input_tokens INTEGER,
                    cache_creation_input_tokens INTEGER,
                    computed_total_tokens INTEGER,
                    duration_ms INTEGER,
                    status TEXT
                );
                INSERT INTO model_usage VALUES
                    (1000, 'p1', 'claude-sonnet', 'd:/code/AgentHUD', NULL, 1000, 200, 300, 100, 1600, 2000, 'completed'),
                    (2000, 'p2', 'claude-sonnet', NULL, 'd:/code/SmallApp', 500, 100, 0, 0, 600, 1000, 'error'),
                    (3000, 'p1', 'claude-haiku', NULL, NULL, 400, 100, 0, 0, 500, 0, 'completed');",
            )
            .unwrap();

        let codex = Connection::open_in_memory().unwrap();
        codex
            .execute_batch(
                "CREATE TABLE session_meta (session_id TEXT PRIMARY KEY, project_key TEXT, cwd TEXT);
                 CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL,
                    session_id TEXT,
                    model_id TEXT,
                    input_tokens INTEGER,
                    output_tokens INTEGER,
                    cache_read_input_tokens INTEGER,
                    cache_creation_input_tokens INTEGER,
                    computed_total_tokens INTEGER
                );
                INSERT INTO session_meta VALUES ('s1', 'd:/code/AgentHUD', 'D:\\code\\AgentHUD');
                INSERT INTO model_usage VALUES
                    (4000, 's1', 'gpt-5.3-codex', 2000, 400, 500, 0, 2400);",
            )
            .unwrap();

        let zcode = Connection::open_in_memory().unwrap();
        zcode
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL,
                    model_id TEXT,
                    input_tokens INTEGER,
                    output_tokens INTEGER,
                    cache_read_input_tokens INTEGER,
                    cache_creation_input_tokens INTEGER,
                    computed_total_tokens INTEGER
                );
                INSERT INTO model_usage VALUES
                    (5000, 'glm-5', 2500, 500, 0, 0, 3000);",
            )
            .unwrap();

        let mut pricing = BTreeMap::new();
        pricing.insert(
            "claude-sonnet".to_string(),
            crate::pricing::ModelPrice {
                input: 3.0,
                output: 15.0,
                cache_read: 0.3,
                cache_write: Some(3.75),
            },
        );
        let fx = 7.2;

        let mut acc = BTreeMap::new();
        query_source_project_usage(&claude, "claude", 0, 10_000, &pricing, fx, &mut acc).unwrap();
        query_source_project_usage(&codex, "codex", 0, 10_000, &pricing, fx, &mut acc).unwrap();
        query_source_project_usage(&zcode, "zcode", 0, 10_000, &pricing, fx, &mut acc).unwrap();

        let list = finalize_group_rows(acc, false, 200);
        assert!(!list.truncated);
        assert_eq!(list.rows.len(), 3);
        // 排序：AgentHUD (1600+2400=4000) > 未归类 (500+3000=3500) > SmallApp (600)
        assert_eq!(list.rows[0].key, "d:/code/AgentHUD");
        assert_eq!(list.rows[0].label, "AgentHUD");
        assert_eq!(list.rows[0].subtitle, None);
        assert_eq!(list.rows[0].models_count, 2, "跨源两个不同模型");
        assert_eq!(list.rows[0].total_tokens, 4000);
        assert!(list.rows[0].cost_usd > 0.0);
        assert!((list.rows[0].cost_cny - list.rows[0].cost_usd * fx).abs() < 1e-12);
        assert_eq!(list.rows[0].avg_duration_ms, Some(2000.0));

        assert_eq!(list.rows[1].key, "");
        assert_eq!(list.rows[1].label, "未归类");
        assert_eq!(list.rows[1].total_tokens, 3500);
        assert_eq!(list.rows[1].requests, 2);

        assert_eq!(list.rows[2].key, "d:/code/SmallApp");
        assert_eq!(list.rows[2].label, "SmallApp");
        assert_eq!(list.rows[2].failed_requests, 1);
    }

    /// B2 会话分组：无 session_id 列返回空；有列时按 last_seen_ms 降序，
    /// 行内项目列与 session_meta 子查询都能正确带出 subtitle。
    #[test]
    fn model_usage_sessions_group_handles_missing_column_and_sorts_by_last_seen() {
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE model_usage (started_at INTEGER, model_id TEXT, computed_total_tokens INTEGER);
                 INSERT INTO model_usage VALUES (1000, 'm-a', 500);",
            )
            .unwrap();
        let mut empty_acc = BTreeMap::new();
        query_source_session_usage(&legacy, "claude", 0, 10_000, &BTreeMap::new(), 7.2, &mut empty_acc)
            .unwrap();
        let empty_list = finalize_group_rows(empty_acc, true, 200);
        assert!(empty_list.rows.is_empty(), "无 session_id 列时 sessions 应为空");

        let claude = Connection::open_in_memory().unwrap();
        claude
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER,
                    session_id TEXT,
                    model_id TEXT,
                    project_key TEXT,
                    input_tokens INTEGER,
                    output_tokens INTEGER,
                    cache_read_input_tokens INTEGER,
                    cache_creation_input_tokens INTEGER,
                    computed_total_tokens INTEGER
                );
                INSERT INTO model_usage VALUES
                    (1000, 'sess-older-1234567890', 'claude-sonnet', 'd:/code/ProjA', 100, 50, 0, 0, 150),
                    (2000, 'sess-older-1234567890', 'claude-haiku', NULL, 200, 50, 0, 0, 250);",
            )
            .unwrap();

        let codex = Connection::open_in_memory().unwrap();
        codex
            .execute_batch(
                "CREATE TABLE session_meta (session_id TEXT PRIMARY KEY, project_key TEXT);
                 CREATE TABLE model_usage (
                    started_at INTEGER,
                    session_id TEXT,
                    model_id TEXT,
                    input_tokens INTEGER,
                    output_tokens INTEGER,
                    cache_read_input_tokens INTEGER,
                    cache_creation_input_tokens INTEGER,
                    computed_total_tokens INTEGER
                );
                INSERT INTO session_meta VALUES ('s-newest', 'd:/code/ProjB');
                INSERT INTO model_usage VALUES
                    (5000, 's-newest', 'gpt-5.3-codex', 300, 100, 0, 0, 400);",
            )
            .unwrap();

        let mut acc = BTreeMap::new();
        query_source_session_usage(&claude, "claude", 0, 10_000, &BTreeMap::new(), 7.2, &mut acc)
            .unwrap();
        query_source_session_usage(&codex, "codex", 0, 10_000, &BTreeMap::new(), 7.2, &mut acc)
            .unwrap();
        let list = finalize_group_rows(acc, true, 200);
        assert_eq!(list.rows.len(), 2);
        // 按 last_seen_ms 降序：s-newest (5000) 在前，sess-older (2000) 在后
        assert_eq!(list.rows[0].key, "s-newest");
        assert_eq!(list.rows[0].label, "s-newest");
        assert_eq!(list.rows[0].subtitle.as_deref(), Some("d:/code/ProjB"));
        assert_eq!(list.rows[0].last_seen_ms, 5000);

        assert_eq!(list.rows[1].key, "sess-older-1234567890");
        assert_eq!(list.rows[1].label, "sess-old…");
        assert_eq!(list.rows[1].subtitle.as_deref(), Some("d:/code/ProjA"));
        assert_eq!(list.rows[1].models_count, 2);
        assert_eq!(list.rows[1].total_tokens, 400);
    }

    /// B3 时段热力图：窗口 ≤ 8 天提供（今日 1×24、近 7 天 7×24），> 8 天关闭，
    /// 跨来源同日同时段 Token 正确相加。
    #[test]
    fn model_usage_heat_matrix_shape_and_cross_source_sum() {
        let day = chrono::Local::now().date_naive();
        let day_ms = |offset_days: i64, hour: u32| {
            (day - chrono::Duration::days(offset_days))
                .and_hms_opt(hour, 15, 0)
                .unwrap()
                .and_local_timezone(chrono::Local)
                .earliest()
                .unwrap()
                .timestamp_millis()
        };
        let from_7d = day_ms(6, 0) - 15 * 60_000;
        let to_now = day_ms(0, 23);
        assert!(should_include_heat(from_7d, to_now));
        assert!(!should_include_heat(day_ms(29, 0), to_now), "30 天档不应提供热力图");
        assert!(!should_include_heat(0, to_now), "全部档不应提供热力图");

        let days_1d = heat_days_for_window(day_ms(0, 0) - 15 * 60_000, to_now);
        assert_eq!(days_1d.len(), 1);
        let days_7d = heat_days_for_window(from_7d, to_now);
        assert_eq!(days_7d.len(), 7);

        let src_a = Connection::open_in_memory().unwrap();
        src_a
            .execute_batch(
                "CREATE TABLE model_usage (started_at INTEGER, model_id TEXT, computed_total_tokens INTEGER);",
            )
            .unwrap();
        src_a
            .execute(
                "INSERT INTO model_usage VALUES (?1, 'm-a', 1000), (?2, 'm-a', 2500)",
                params![day_ms(6, 9), day_ms(0, 14)],
            )
            .unwrap();

        let src_b = Connection::open_in_memory().unwrap();
        src_b
            .execute_batch(
                "CREATE TABLE model_usage (started_at INTEGER, model_id TEXT, computed_total_tokens INTEGER);",
            )
            .unwrap();
        src_b
            .execute(
                "INSERT INTO model_usage VALUES (?1, 'm-b', 700)",
                params![day_ms(0, 14)],
            )
            .unwrap();

        let cells_a = query_source_heat(&src_a, "zcode", from_7d, to_now + 1).unwrap();
        let cells_b = query_source_heat(&src_b, "zcode", from_7d, to_now + 1).unwrap();
        let heat = assemble_model_usage_heat(days_7d, &[cells_a, cells_b]);
        assert_eq!(heat.cols, 24);
        assert_eq!(heat.days.len(), 7);
        assert_eq!(heat.tokens.len(), 7 * 24);
        assert_eq!(heat.tokens[0 * 24 + 9], 1000, "最旧一天 09:00");
        assert_eq!(heat.tokens[6 * 24 + 14], 3200, "今天 14:00 跨来源相加 2500 + 700");
        assert_eq!(heat.tokens[3 * 24 + 10], 0, "无数据时段为 0");
    }

    /// B4 连续活跃天数：覆盖「今天有请求」与「今天无请求但昨天起连续」两种情形。
    #[test]
    fn model_usage_streak_days_today_present_and_absent() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        let key = |d: i64| (today - chrono::Duration::days(d)).format("%Y-%m-%d").to_string();

        // 今天有请求：今天 + 昨天 + 前天，再往前断一天 → 连续 3 天
        let mut with_today = std::collections::HashSet::new();
        with_today.insert(key(0));
        with_today.insert(key(1));
        with_today.insert(key(2));
        with_today.insert(key(4));
        assert_eq!(compute_streak_days(&with_today, today), 3);

        // 今天无请求：从昨天起算，昨天 + 前天 → 连续 2 天
        let mut without_today = std::collections::HashSet::new();
        without_today.insert(key(1));
        without_today.insert(key(2));
        without_today.insert(key(5));
        assert_eq!(compute_streak_days(&without_today, today), 2);

        // 今天和昨天都无请求 → 0 天
        let mut broken = std::collections::HashSet::new();
        broken.insert(key(2));
        broken.insert(key(3));
        assert_eq!(compute_streak_days(&broken, today), 0);
    }

    #[test]
    fn window_span_limits_handle_overflow_negative_and_equality() {
        assert!(window_within(100, 100 + HEAT_MAX_SPAN_MS, HEAT_MAX_SPAN_MS));
        assert!(!window_within(
            100,
            101 + HEAT_MAX_SPAN_MS,
            HEAT_MAX_SPAN_MS
        ));
        assert!(window_within(100, 100, HEAT_MAX_SPAN_MS));
        assert!(!window_within(101, 100, HEAT_MAX_SPAN_MS));
        assert!(!window_within(i64::MIN, i64::MAX, HEAT_MAX_SPAN_MS));
        assert!(should_include_heat(0, HEAT_MAX_SPAN_MS));
        assert!(!should_include_heat(0, HEAT_MAX_SPAN_MS + 1));
        assert!(!should_include_heat(1, 0));
        assert!(!should_include_heat(i64::MIN, i64::MAX));
        assert!(should_include_speed(100, 100));
        assert!(should_include_speed(0, SPEED_MAX_SPAN_MS));
        assert!(!should_include_speed(0, SPEED_MAX_SPAN_MS + 1));
        assert!(!should_include_speed(1, 0));
        assert!(!should_include_speed(i64::MIN, i64::MAX));
    }

    #[test]
    fn remote_usage_windows_preserve_direction_and_chunk_bounds() {
        const W: i64 = REMOTE_USAGE_MAX_WINDOW_MS;
        assert_eq!(remote_usage_windows(0, 0), Vec::new());
        assert_eq!(remote_usage_windows(0, -1), Vec::new());
        assert_eq!(remote_usage_windows(10, 10), Vec::new());
        assert_eq!(remote_usage_windows(0, W), vec![(0, W)]);
        assert_eq!(remote_usage_windows(0, W + 1), vec![(1, W + 1), (0, 1)]);
        assert_eq!(remote_usage_windows(100, 100 + W), vec![(100, 100 + W)]);
        assert_eq!(
            remote_usage_windows(100, 100 + W + 1),
            vec![(100, 100 + W), (100 + W, 101 + W)]
        );

        let max = REMOTE_USAGE_MAX_CHUNKS as i64;
        let forward = remote_usage_windows(100, 100 + (max + 1) * W);
        assert_eq!(forward.len(), REMOTE_USAGE_MAX_CHUNKS);
        assert_eq!(forward[0], (100, 100 + W));
        assert_eq!(forward.last(), Some(&(100 + (max - 1) * W, 100 + max * W)));

        // from <= 0 从 to 向 0 回退，方向与边界不变。
        assert_eq!(
            remote_usage_windows(0, 2 * W + 5),
            vec![(W + 5, 2 * W + 5), (5, W + 5), (0, 5)]
        );

        // 极值：不溢出、不生成无效窗口，仍受分片上限约束。
        let near_max = i64::MAX - 100;
        assert_eq!(
            remote_usage_windows(near_max, i64::MAX),
            vec![(near_max, i64::MAX)]
        );
        assert_eq!(remote_usage_windows(i64::MAX, i64::MAX), Vec::new());
        for windows in [
            remote_usage_windows(0, i64::MAX),
            remote_usage_windows(i64::MIN, i64::MAX),
        ] {
            assert_eq!(windows.len(), REMOTE_USAGE_MAX_CHUNKS);
            assert!(windows
                .iter()
                .all(|(start, end)| *start >= 0 && start < end));
        }
    }

    fn remote_sync_config(
        enabled: bool,
        device_token: &str,
        device_id: &str,
    ) -> crate::sync::SyncConfig {
        crate::sync::SyncConfig {
            enabled,
            device_token: device_token.to_string(),
            device_id: device_id.to_string(),
            server_url: "https://sync.invalid".into(),
            ..Default::default()
        }
    }

    fn empty_remote_usage() -> crate::sync::RemoteUsage {
        crate::sync::RemoteUsage {
            from_ms: 0,
            to_ms: 0,
            overall: crate::sync::RemoteOverall::default(),
            by_model: Vec::new(),
            trend: Vec::new(),
            codex_modes: None,
        }
    }

    #[test]
    fn remote_records_scope_validation_covers_id_device_and_sync_matrix() {
        let invalid_all = [
            ("disabled", remote_sync_config(false, "token", "dev-1")),
            ("no token", remote_sync_config(true, "", "dev-1")),
            ("missing id", remote_sync_config(true, "token", "")),
            ("blank id", remote_sync_config(true, "token", " \t\n ")),
        ];
        for (label, cfg) in invalid_all {
            assert!(
                remote_records_request_for_scope(&cfg, &["codex"], 0, 1000, None, 10, None)
                    .is_err(),
                "{label}: all-device query must require reliable local exclusion"
            );
        }

        let valid = remote_sync_config(true, "token", " dev-1 ");
        let all = remote_records_request_for_scope(
            &valid, &["codex"], 0, 1000, None, 10, None,
        )
        .unwrap();
        assert_eq!(all.devices, "");
        assert_eq!(all.exclude_device, " dev-1 ");
        assert_eq!(all.source, "codex");

        // 指定具体设备只要求同步基础可用，不依赖本机 device_id。
        for (label, cfg) in [
            ("missing id", remote_sync_config(true, "token", "")),
            ("blank id", remote_sync_config(true, "token", " \t\n ")),
            ("valid id", valid.clone()),
        ] {
            let req = remote_records_request_for_scope(
                &cfg,
                &["codex"],
                0,
                1000,
                None,
                10,
                Some(" dev-2 "),
            )
            .unwrap_or_else(|e| panic!("{label}: selected device should be allowed: {e}"));
            assert_eq!(req.devices, "dev-2");
            assert_eq!(req.exclude_device, "");
            assert_eq!(req.source, "codex");
        }

        for (label, cfg) in [
            ("disabled", remote_sync_config(false, "token", "dev-1")),
            ("no token", remote_sync_config(true, "", "dev-1")),
        ] {
            assert!(
                remote_records_request_for_scope(
                    &cfg,
                    &["codex"],
                    0,
                    1000,
                    None,
                    10,
                    Some("dev-2"),
                )
                .is_err(),
                "{label}: selected device still requires usable sync"
            );
        }
        for (label, cfg) in [
            ("missing id", remote_sync_config(true, "token", "")),
            ("blank id", remote_sync_config(true, "token", " \t\n ")),
        ] {
            assert!(
                remote_records_request_for_scope(
                    &cfg,
                    &["codex"],
                    0,
                    1000,
                    None,
                    10,
                    Some(" \t "),
                )
                .is_err(),
                "{label}: blank device selection falls back to all-device gate"
            );
        }
    }

    #[test]
    fn remote_lane_and_model_group_requests_gate_before_fetch_and_reuse_config() {
        fn lane_probe(
            cfg: &crate::sync::SyncConfig,
            device: Option<&str>,
        ) -> (
            Result<crate::sync::RemoteUsageRecords, String>,
            Option<crate::sync::RemoteUsageRecordsRequest>,
        ) {
            let captured = std::cell::RefCell::new(None);
            let result = fetch_remote_lane_with_config(
                cfg,
                &["codex"],
                10,
                20,
                None,
                5,
                device,
                |req, used_cfg| {
                    assert!(std::ptr::eq(used_cfg, cfg));
                    *captured.borrow_mut() = Some(req);
                    Ok(Default::default())
                },
            );
            (result, captured.into_inner())
        }

        for (label, cfg) in [
            ("disabled", remote_sync_config(false, "token", "dev-1")),
            ("no token", remote_sync_config(true, "", "dev-1")),
            ("missing id", remote_sync_config(true, "token", "")),
            ("blank id", remote_sync_config(true, "token", " \t\n ")),
        ] {
            let (result, req) = lane_probe(&cfg, None);
            assert!(result.is_err(), "{label}: invalid all-device lane");
            assert!(req.is_none(), "{label}: must not issue remote request");
        }
        for (label, cfg) in [
            ("disabled", remote_sync_config(false, "token", "dev-1")),
            ("no token", remote_sync_config(true, "", "dev-1")),
        ] {
            let (result, req) = lane_probe(&cfg, Some("dev-2"));
            assert!(result.is_err(), "{label}: selected device requires sync");
            assert!(req.is_none(), "{label}: must not issue selected-device request");
        }

        let valid = remote_sync_config(true, "token", "dev-1");
        let (result, req) = lane_probe(&valid, None);
        assert!(result.is_ok());
        let req = req.expect("valid all-device lane should fetch");
        assert_eq!(req.devices, "");
        assert_eq!(req.exclude_device, "dev-1");
        assert_eq!(req.limit, 5);

        let missing_id = remote_sync_config(true, "token", " \t ");
        let (result, req) = lane_probe(&missing_id, Some(" dev-2 "));
        assert!(result.is_ok());
        let req = req.expect("selected device should fetch without local id");
        assert_eq!(req.devices, "dev-2");
        assert_eq!(req.exclude_device, "");

        let (non_remote, req) = {
            let captured = std::cell::RefCell::new(None);
            let result = fetch_remote_lane_with_config(
                &remote_sync_config(false, "", ""),
                &["cursor"],
                0,
                1,
                None,
                1,
                None,
                |req, _| {
                    *captured.borrow_mut() = Some(req);
                    Ok(Default::default())
                },
            );
            (result, captured.into_inner())
        };
        assert!(non_remote.unwrap().rows.is_empty());
        assert!(req.is_none());

        fn model_probe(
            cfg: &crate::sync::SyncConfig,
        ) -> (
            Result<crate::sync::RemoteUsageRecords, String>,
            Option<crate::sync::RemoteUsageRecordsRequest>,
        ) {
            let captured = std::cell::RefCell::new(None);
            let result = fetch_remote_model_groups_with_config(
                cfg,
                10,
                20,
                |req, used_cfg| {
                    assert!(std::ptr::eq(used_cfg, cfg));
                    *captured.borrow_mut() = Some(req);
                    Ok(Default::default())
                },
            );
            (result, captured.into_inner())
        }
        for (label, cfg) in [
            ("disabled", remote_sync_config(false, "token", "dev-1")),
            ("no token", remote_sync_config(true, "", "dev-1")),
            ("missing id", remote_sync_config(true, "token", "")),
            ("blank id", remote_sync_config(true, "token", " \t\n ")),
        ] {
            let (result, req) = model_probe(&cfg);
            assert!(result.is_err(), "{label}: invalid model groups query");
            assert!(req.is_none(), "{label}: must not issue model groups request");
        }
        let (result, req) = model_probe(&valid);
        assert!(result.is_ok());
        let req = req.expect("valid model groups should fetch");
        assert_eq!(req.source, "");
        assert_eq!(req.model_id, "");
        assert_eq!(req.devices, "");
        assert_eq!(req.exclude_device, "dev-1");
        assert_eq!(req.limit, 1);
    }

    #[test]
    fn merge_remote_usage_gates_exclusion_and_uses_same_config() {
        fn run(
            cfg: &crate::sync::SyncConfig,
            scope: UsageDeviceScope<'_>,
        ) -> (
            usize,
            Option<crate::sync::RemoteUsageRequest>,
            Vec<String>,
        ) {
            let calls = std::cell::Cell::new(0usize);
            let captured = std::cell::RefCell::new(None);
            let mut summary = RequestLogSummary::default();
            let mut codex_modes = CodexModeBreakdown::default();
            let mut trend = BTreeMap::new();
            let mut hit_numerator = 0;
            let mut hit_denominator = 0;
            let pricing = BTreeMap::new();
            let mut failed_sources = Vec::new();
            merge_remote_usage_with_fetch(
                &mut summary,
                &mut codex_modes,
                &mut trend,
                &mut hit_numerator,
                &mut hit_denominator,
                0,
                10,
                "day",
                &pricing,
                &mut failed_sources,
                cfg,
                scope,
                |req, used_cfg| {
                    assert!(std::ptr::eq(used_cfg, cfg));
                    calls.set(calls.get() + 1);
                    *captured.borrow_mut() = Some(req);
                    Ok(empty_remote_usage())
                },
            );
            (calls.get(), captured.into_inner(), failed_sources)
        }

        for (label, cfg) in [
            ("disabled", remote_sync_config(false, "token", "dev-1")),
            ("no token", remote_sync_config(true, "", "dev-1")),
        ] {
            let (calls, req, failed) = run(&cfg, UsageDeviceScope::All);
            assert_eq!(calls, 0, "{label}: must skip remote");
            assert!(req.is_none());
            assert!(failed.is_empty(), "{label}: disabled sync must not misreport failure");
        }
        for (label, cfg) in [
            ("missing id", remote_sync_config(true, "token", "")),
            ("blank id", remote_sync_config(true, "token", " \t\n ")),
        ] {
            let (calls, req, failed) = run(&cfg, UsageDeviceScope::All);
            assert_eq!(calls, 0, "{label}: cannot exclude local device");
            assert!(req.is_none());
            assert_eq!(failed, vec!["remote".to_string()]);
        }

        let valid = remote_sync_config(true, "token", " dev-1 ");
        let (calls, req, failed) = run(&valid, UsageDeviceScope::All);
        assert_eq!(calls, 1);
        assert!(failed.is_empty());
        let req = req.expect("valid config should query remote usage");
        assert_eq!(req.bucket, "hour");
        assert_eq!(req.exclude_device, " dev-1 ");
        assert_eq!(req.devices, "");
        assert_eq!(req.source, "");

        let (calls, req, failed) = run(&valid, UsageDeviceScope::Local);
        assert_eq!(calls, 0);
        assert!(req.is_none());
        assert!(failed.is_empty());

        let missing_local = remote_sync_config(true, "token", "");
        let (calls, req, failed) = run(&missing_local, UsageDeviceScope::Remote("windows"));
        assert_eq!(calls, 1);
        assert!(failed.is_empty());
        let req = req.expect("a remote device does not need a local device ID");
        assert_eq!(req.devices, "windows");
        assert!(req.exclude_device.is_empty());

        let disabled = remote_sync_config(false, "", "dev-1");
        let (calls, req, failed) = run(&disabled, UsageDeviceScope::Remote("windows"));
        assert_eq!(calls, 0);
        assert!(req.is_none());
        assert_eq!(failed, ["remote"]);
    }

    #[test]
    fn tray_remote_daily_trend_uses_local_days_and_checks_exact_coverage() {
        let from = crate::today_usage::local_day_start(1_798_000_000_000);
        let hour = 3_600_000;
        let run = |trend_tokens| {
            let mut summary = RequestLogSummary::default();
            let mut modes = CodexModeBreakdown::default();
            let mut trend = BTreeMap::new();
            let mut failures = Vec::new();
            merge_remote_usage_with_fetch(
                &mut summary, &mut modes, &mut trend, &mut 0, &mut 0,
                from, from + 2 * hour, "day", &BTreeMap::new(), &mut failures,
                &remote_sync_config(true, "token", "self"),
                UsageDeviceScope::All,
                |req, _| {
                    assert_eq!(req.bucket, "hour");
                    assert_eq!((req.from_ms, req.to_ms), (from, from + 2 * hour));
                    Ok(serde_json::from_value(serde_json::json!({
                        "from_ms": req.from_ms,
                        "to_ms": req.to_ms,
                        "overall": { "requests": 2, "total_tokens": 60 },
                        "by_model": [],
                        "trend": [
                            {"label": from.to_string(), "requests": 1, "total_tokens": 20},
                            {"label": (from + hour).to_string(), "requests": 1, "total_tokens": trend_tokens}
                        ],
                    })).unwrap())
                },
            );
            (summary, trend, failures)
        };
        let (summary, trend, failures) = run(40);
        let local_day = crate::local_day::local_naive_at(from).unwrap().format("%Y-%m-%d").to_string();
        assert_eq!(summary.total_tokens, 60);
        assert_eq!(trend[&local_day].total_tokens, summary.total_tokens);
        assert!(failures.is_empty());
        let (summary, trend, failures) = run(50);
        assert_eq!(summary.total_tokens, 60);
        assert!(trend.is_empty());
        assert_eq!(failures, ["remote_trend"]);
    }

    fn parity_case<'a>(fixture: &'a serde_json::Value, name: &str) -> &'a serde_json::Value {
        fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|case| case["name"].as_str() == Some(name))
            .unwrap_or_else(|| panic!("missing parity fixture case {name}"))
    }

    fn parity_close(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 1e-12,
            "actual {actual} != expected {expected}"
        );
    }

    /// 与 CLI 共享的离线 fixture 建一份真实 SQLite 表；usage_project 与
    /// session_id 都写固定值，保证项目/会话维度可做相同数值断言。
    fn parity_usage_conn(case: &serde_json::Value) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL,
                model_id TEXT,
                provider_id TEXT,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cache_read_input_tokens INTEGER,
                cache_creation_input_tokens INTEGER,
                computed_total_tokens INTEGER,
                reasoning_tokens INTEGER,
                session_id TEXT,
                usage_project TEXT,
                status TEXT,
                service_tier TEXT
            );",
        )
        .unwrap();
        let tier = if case["source"].as_str() == Some("codex") {
            Some("fast")
        } else {
            None
        };
        for row in case["rows"].as_array().unwrap() {
            conn.execute(
                "INSERT INTO model_usage VALUES (
                    ?1, ?2, 'fixture-provider', ?3, ?4, ?5, ?6, ?7, 0,
                    'session-parity', '/workspace/demo', 'completed', ?8
                )",
                params![
                    row["started_at"].as_i64().unwrap(),
                    row["model_id"].as_str().unwrap(),
                    row["input_tokens"].as_i64().unwrap(),
                    row["output_tokens"].as_i64().unwrap(),
                    row["cache_read_tokens"].as_i64().unwrap(),
                    row["cache_write_tokens"].as_i64().unwrap(),
                    row["total_tokens"].as_i64().unwrap(),
                    tier,
                ],
            )
            .unwrap();
        }
        conn
    }

    fn assert_group_parity(group: &GroupAcc, requests: i64, total_tokens: i64, cost: f64) {
        assert_eq!(group.requests, requests);
        assert_eq!(group.total_tokens, total_tokens);
        parity_close(group.cost_usd, cost);
    }

    /// 桌面真实 SQL 聚合必须与 CLI 共享 fixture 的逐行独立预期一致：
    /// Claude 逐行缓存写取大、Codex 非缓存输入下限与总量回退；同时核对
    /// 原始展示字段与 CLI prompt-side input 的口径差异。
    #[test]
    fn model_usage_shared_fixture_parity_covers_per_row_rules_and_empty_model_filter() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../crates/agenthud-core/fixtures/usage.json"
        ))
        .unwrap();
        let pricing: crate::pricing::PricingConfig = serde_json::from_str(include_str!(
            "../../crates/agenthud-core/fixtures/pricing.json"
        ))
        .unwrap();
        let usd = &pricing.usd;
        let fx = fixture["fx_rate"].as_f64().unwrap();

        for (name, model_id) in [
            ("claude-per-row-cache-write", "claude-sonnet"),
            ("codex-per-row-floor", "gpt-codex"),
        ] {
            let case = parity_case(&fixture, name);
            let source = case["source"].as_str().unwrap();
            let expected = &case["expected"];
            let conn = parity_usage_conn(case);

            let (rows, _, _) =
                query_source_model_usage(&conn, source, 0, i64::MAX, usd, fx).unwrap();
            assert_eq!(rows.len(), 1, "{name}");
            let row = &rows[0];
            assert_eq!(row.model_id, model_id, "{name}");
            assert_eq!(row.requests, 2, "{name}");
            // 展示列保持原始 input/output/cache；CLI input 是 prompt-side。
            assert_eq!(row.input_tokens, 200, "{name}");
            assert_eq!(row.output_tokens, 20, "{name}");
            assert_eq!(
                row.cache_read_tokens,
                expected["cache_read_tokens"].as_i64().unwrap(),
                "{name}"
            );
            assert_eq!(
                row.cache_write_tokens,
                expected["cache_write_tokens"].as_i64().unwrap(),
                "{name}"
            );
            assert_eq!(
                row.total_tokens,
                expected["total_tokens"].as_i64().unwrap(),
                "{name}"
            );
            assert!(row.has_price, "{name}");
            parity_close(row.cost_usd, expected["total"].as_f64().unwrap());
            parity_close(row.cost_cny, expected["cny"]["total"].as_f64().unwrap());
            let cli_input = expected["input_tokens"].as_i64().unwrap();
            assert_ne!(row.input_tokens, cli_input, "{name}");
            if source == "claude" {
                assert_eq!(
                    row.input_tokens + row.cache_read_tokens + row.cache_write_tokens,
                    cli_input
                );
            } else {
                assert_eq!(row.input_tokens + row.cache_write_tokens, cli_input);
            }

            let trend = query_source_model_usage_trend(
                &conn,
                source,
                0,
                i64::MAX,
                &trend_bucket_expr("day").unwrap(),
                usd,
            )
            .unwrap();
            assert_eq!(trend.len(), 1, "{name}");
            let bucket = trend.values().next().unwrap();
            assert_eq!(bucket.requests, 2, "{name}");
            assert_eq!(bucket.input_tokens, 200, "{name}");
            assert_eq!(bucket.total_tokens, row.total_tokens, "{name}");
            parity_close(bucket.cost_usd, row.cost_usd);

            let mut projects = BTreeMap::new();
            query_source_project_usage(&conn, source, 0, i64::MAX, usd, fx, &mut projects).unwrap();
            assert_eq!(projects.len(), 1, "{name}");
            assert_group_parity(
                &projects["/workspace/demo"],
                2,
                row.total_tokens,
                row.cost_usd,
            );
            assert_eq!(projects["/workspace/demo"].input_tokens, 200, "{name}");
            assert_eq!(projects["/workspace/demo"].output_tokens, 20, "{name}");

            let mut sessions = BTreeMap::new();
            query_source_session_usage(&conn, source, 0, i64::MAX, usd, fx, &mut sessions).unwrap();
            assert_eq!(sessions.len(), 1, "{name}");
            assert_group_parity(
                &sessions["session-parity"],
                2,
                row.total_tokens,
                row.cost_usd,
            );
            assert_eq!(sessions["session-parity"].input_tokens, 200, "{name}");
            assert_eq!(sessions["session-parity"].output_tokens, 20, "{name}");

            let heat = query_source_heat(&conn, source, 0, i64::MAX).unwrap();
            assert_eq!(heat.len(), 1, "{name}");
            assert_eq!(
                heat.iter().map(|cell| cell.2).sum::<i64>(),
                row.total_tokens,
                "{name}"
            );
            if source == "codex" {
                let modes = query_codex_modes(&conn, 0, i64::MAX).unwrap();
                assert_eq!(modes.requests, 2, "{name}");
                assert_eq!(modes.total_tokens, row.total_tokens, "{name}");
                assert_eq!(modes.modes["fast"].total_tokens, row.total_tokens, "{name}");
            }
        }

        // 跨日：前缀模型按共享价表计价、缺价/零价区分、空模型列按桌面
        // 既有 SQL 过滤排除（CLI 保留 "" 桶，差值为该行 55 tokens）。
        let case = parity_case(&fixture, "codex-cross-day-range");
        let expected = &case["expected"];
        let expected_models = case["expected_models"].as_array().unwrap();
        let conn = parity_usage_conn(case);
        let (rows, _, _) = query_source_model_usage(&conn, "codex", 0, i64::MAX, usd, fx).unwrap();
        assert_eq!(rows.len(), 3, "空模型行有意不进桌面模型列表");
        assert!(rows.iter().all(|row| !row.model_id.is_empty()));
        for row in &rows {
            let expected_model = expected_models
                .iter()
                .find(|model| model["model_id"] == row.model_id)
                .unwrap();
            assert_eq!(row.requests, 1, "{}", row.model_id);
            // CLI input 是 prompt-side；桌面展示保留原始 input。
            assert_eq!(
                row.input_tokens + row.cache_write_tokens,
                expected_model["input_tokens"].as_i64().unwrap()
            );
            assert_eq!(
                row.output_tokens,
                expected_model["output_tokens"].as_i64().unwrap()
            );
            assert_eq!(
                row.cache_read_tokens,
                expected_model["cache_read_tokens"].as_i64().unwrap()
            );
            assert_eq!(
                row.cache_write_tokens,
                expected_model["cache_write_tokens"].as_i64().unwrap()
            );
            assert_eq!(
                row.total_tokens,
                expected_model["total_tokens"].as_i64().unwrap()
            );
            assert_eq!(row.has_price, expected_model["total"].is_number());
            parity_close(
                row.cost_usd,
                expected_model["total"].as_f64().unwrap_or(0.0),
            );
            parity_close(
                row.cost_cny,
                expected_model["cny"]["total"].as_f64().unwrap_or(0.0),
            );
        }
        let prefix = rows
            .iter()
            .find(|row| row.model_id == "openai/gpt-codex")
            .unwrap();
        assert_ne!(
            prefix.input_tokens,
            expected_models[0]["input_tokens"].as_i64().unwrap()
        );
        assert!(prefix.has_price);
        let unknown = rows
            .iter()
            .find(|row| row.model_id == "unknown-model")
            .unwrap();
        assert!(!unknown.has_price);
        let free = rows
            .iter()
            .find(|row| row.model_id == "free-model")
            .unwrap();
        assert!(free.has_price, "显式零价与缺价必须区分");
        assert_eq!(free.cost_usd, 0.0);
        assert_eq!(rows.iter().map(|row| row.total_tokens).sum::<i64>(), 212);
        assert_eq!(
            expected["total_tokens"].as_i64().unwrap() - 212,
            55,
            "CLI 保留空模型行，桌面模型查询按既有 WHERE 排除"
        );
        assert_eq!(rows.iter().map(|row| row.input_tokens).sum::<i64>(), 150);
        assert_eq!(rows.iter().map(|row| row.output_tokens).sum::<i64>(), 19);
        assert_eq!(
            rows.iter().map(|row| row.cache_read_tokens).sum::<i64>(),
            105
        );
        assert_eq!(
            rows.iter().map(|row| row.cache_write_tokens).sum::<i64>(),
            25
        );
        parity_close(rows.iter().map(|row| row.cost_usd).sum(), 0.0001875);

        let trend = query_source_model_usage_trend(
            &conn,
            "codex",
            0,
            i64::MAX,
            &trend_bucket_expr("day").unwrap(),
            usd,
        )
        .unwrap();
        assert_eq!(trend.len(), 2, "跨本地自然日两个桶");
        let buckets: Vec<_> = trend.values().collect();
        assert_eq!(buckets[0].requests, 1);
        assert_eq!(buckets[0].input_tokens, 100);
        assert_eq!(buckets[0].total_tokens, 130);
        parity_close(buckets[0].cost_usd, 0.0001875);
        assert_eq!(buckets[1].requests, 2);
        assert_eq!(buckets[1].input_tokens, 50);
        assert_eq!(buckets[1].total_tokens, 82);
        parity_close(buckets[1].cost_usd, 0.0);

        let mut projects = BTreeMap::new();
        query_source_project_usage(&conn, "codex", 0, i64::MAX, usd, fx, &mut projects).unwrap();
        assert_eq!(projects.len(), 1);
        let project = &projects["/workspace/demo"];
        assert_group_parity(project, 3, 212, 0.0001875);
        assert_eq!(project.input_tokens, 150);
        assert_eq!(project.output_tokens, 19);
        assert_eq!(project.models.len(), 3);
        parity_close(project.cost_cny, 0.00135);

        let mut sessions = BTreeMap::new();
        query_source_session_usage(&conn, "codex", 0, i64::MAX, usd, fx, &mut sessions).unwrap();
        assert_eq!(sessions.len(), 1);
        let session = &sessions["session-parity"];
        assert_group_parity(session, 3, 212, 0.0001875);
        assert_eq!(session.input_tokens, 150);
        assert_eq!(session.output_tokens, 19);
        assert_eq!(session.models.len(), 3);
        parity_close(session.cost_cny, 0.00135);

        let heat = query_source_heat(&conn, "codex", 0, i64::MAX).unwrap();
        assert_eq!(heat.len(), 2);
        assert_eq!(heat.iter().map(|cell| cell.2).sum::<i64>(), 212);

        // 半开区间边界 [from, to)：从首行 inclusive 到次日首行 exclusive。
        let (bounded, _, _) =
            query_source_model_usage(&conn, "codex", 1710072000000, 1710158400000, usd, fx)
                .unwrap();
        assert_eq!(bounded.len(), 1);
        assert_eq!(bounded[0].model_id, "openai/gpt-codex");
        assert_eq!(bounded[0].requests, 1);
        assert_eq!(bounded[0].total_tokens, 130);
        parity_close(bounded[0].cost_usd, 0.0001875);

        let unknown_only =
            query_source_totals(&conn, "codex", 0, i64::MAX, Some("unknown-model")).unwrap();
        assert_eq!(unknown_only.requests, 1);
        assert_eq!(unknown_only.input_tokens, 30);
        assert_eq!(unknown_only.output_tokens, 7);
        assert_eq!(unknown_only.cache_read_tokens, 10);
        assert_eq!(unknown_only.cache_write_tokens, 5);
        assert_eq!(unknown_only.total_tokens, 60);
        let unknown_summary = merge_summaries(&[("codex", unknown_only)], usd, fx);
        assert_eq!(unknown_summary.total_tokens, 60);
        assert_eq!(unknown_summary.cost_usd, 0.0);
        assert_eq!(unknown_summary.cache_hit_rate, Some(10.0 / 30.0));

        let modes = query_codex_modes(&conn, 0, i64::MAX).unwrap();
        assert_eq!(modes.requests, 4);
        assert_eq!(modes.total_tokens, 267);
        assert_eq!(modes.modes["fast"].total_tokens, 267);
    }

    /// 用量总览本机汇总 `query_source_totals + merge_summaries` 与同页趋势
    /// `query_source_trend` 必须逐项一致；两组复现行分别验证 Claude 缓存写
    /// 逐行取大与 Codex 非缓存输入下限，汇总价不能再按聚合后的假想单行算。
    #[test]
    fn usage_overview_summary_matches_trend_for_per_row_billing() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../crates/agenthud-core/fixtures/usage.json"
        ))
        .unwrap();
        let pricing: crate::pricing::PricingConfig = serde_json::from_str(include_str!(
            "../../crates/agenthud-core/fixtures/pricing.json"
        ))
        .unwrap();
        let usd = &pricing.usd;
        let fx = fixture["fx_rate"].as_f64().unwrap();

        for name in [
            "claude-per-row-cache-write",
            "codex-per-row-floor",
            "codex-cross-day-range",
        ] {
            let case = parity_case(&fixture, name);
            let source = case["source"].as_str().unwrap();
            let expected = &case["expected"];
            let conn = parity_usage_conn(case);
            let totals = query_source_totals(&conn, source, 0, i64::MAX, None).unwrap();
            let summary = merge_summaries(&[(source, totals)], usd, fx);
            let trend = query_source_trend(
                &conn,
                source,
                0,
                i64::MAX,
                &trend_bucket_expr("day").unwrap(),
                usd,
            )
            .unwrap();
            let trend_requests: i64 = trend.iter().map(|item| item.requests).sum();
            let trend_input: i64 = trend.iter().map(|item| item.input_tokens).sum();
            let trend_output: i64 = trend.iter().map(|item| item.output_tokens).sum();
            let trend_read: i64 = trend.iter().map(|item| item.cache_read_tokens).sum();
            let trend_write: i64 = trend.iter().map(|item| item.cache_write_tokens).sum();
            let trend_total: i64 = trend.iter().map(|item| item.total_tokens).sum();
            let trend_cost: f64 = trend.iter().map(|item| item.cost_usd).sum();
            assert_eq!(summary.requests, trend_requests, "{name}");
            assert_eq!(summary.input_tokens, trend_input, "{name}");
            assert_eq!(summary.output_tokens, trend_output, "{name}");
            assert_eq!(summary.cache_read_tokens, trend_read, "{name}");
            assert_eq!(summary.cache_write_tokens, trend_write, "{name}");
            assert_eq!(summary.total_tokens, trend_total, "{name}");
            parity_close(summary.cost_usd, trend_cost);

            assert_eq!(
                summary.requests,
                expected["records"].as_i64().unwrap(),
                "{name}"
            );
            assert_eq!(
                summary.total_tokens,
                expected["total_tokens"].as_i64().unwrap(),
                "{name}"
            );
            assert_eq!(
                summary.output_tokens,
                expected["output_tokens"].as_i64().unwrap(),
                "{name}"
            );
            assert_eq!(
                summary.cache_read_tokens,
                expected["cache_read_tokens"].as_i64().unwrap(),
                "{name}"
            );
            assert_eq!(
                summary.cache_write_tokens,
                expected["cache_write_tokens"].as_i64().unwrap(),
                "{name}"
            );
            parity_close(summary.cost_usd, expected["total"].as_f64().unwrap());
            parity_close(summary.cost_cny, expected["cny"]["total"].as_f64().unwrap());
            // 桌面总览保留原始 input；与 CLI 的 prompt-side input 相差
            // separate 源的缓存读写 / included 源的缓存写。
            let cli_input = expected["input_tokens"].as_i64().unwrap();
            assert_ne!(summary.input_tokens, cli_input, "{name}");
            if source == "claude" {
                assert_eq!(
                    summary.input_tokens + summary.cache_read_tokens + summary.cache_write_tokens,
                    cli_input,
                    "{name}"
                );
            } else {
                assert_eq!(
                    summary.input_tokens + summary.cache_write_tokens,
                    cli_input,
                    "{name}"
                );
                let modes = query_codex_modes(&conn, 0, i64::MAX).unwrap();
                assert_eq!(modes.requests, trend_requests, "{name}");
                assert_eq!(modes.total_tokens, trend_total, "{name}");
            }
        }
    }

    /// 九来源共享合成 fixture：桌面真实 SQL 聚合（模型、日趋势、模型日趋势、汇总）
    /// 与 CLI 独立静态预期逐项对账。桌面 raw input 与 CLI prompt-side 的差异、
    /// 空模型过滤差异、Copilot legacy 仅被 usage_total 包含的差异均显式核对。
    #[test]
    fn nine_source_shared_fixture_matches_request_logs_summary_models_and_trends() {
        let fixture = usage_reconciliation::fixture();
        let pricing: crate::pricing::PricingConfig = serde_json::from_str(include_str!(
            "../../crates/agenthud-core/fixtures/pricing.json"
        ))
        .unwrap();
        let usd = &pricing.usd;
        let fx = fixture["fx_rate"].as_f64().unwrap();
        let day_keys = [
            usage_reconciliation::local_day_key(fixture["day1_ms"].as_i64().unwrap()),
            usage_reconciliation::local_day_key(fixture["day2_ms"].as_i64().unwrap()),
        ];
        assert_ne!(
            day_keys[0], day_keys[1],
            "day lanes must be distinct local dates"
        );
        assert_eq!(fixture["groups"].as_array().unwrap().len(), 5);

        for source in usage_reconciliation::SOURCES {
            let group = usage_reconciliation::group_for_source(&fixture, source);
            let expected = &group["expected"];
            let conn = Connection::open_in_memory().unwrap();
            usage_reconciliation::create_source_db(&conn, &fixture, source);
            let from = 0_i64;
            let to = i64::MAX;

            // 桌面汇总与 CLI top scope 对账；唯一有意的输入口径差异是
            // desktop raw input vs CLI prompt-side input。
            let totals = query_source_totals(&conn, source, from, to, None).unwrap();
            assert_eq!(
                totals.requests,
                expected["records"].as_i64().unwrap(),
                "{source}: desktop requests"
            );
            assert_eq!(
                totals.input_tokens,
                expected["desktop_raw_input_tokens"].as_i64().unwrap(),
                "{source}: desktop raw input (intentional difference from CLI prompt)"
            );
            assert_eq!(
                totals.output_tokens,
                expected["output_tokens"].as_i64().unwrap(),
                "{source}: desktop output"
            );
            assert_eq!(
                totals.cache_read_tokens,
                expected["cache_read_tokens"].as_i64().unwrap(),
                "{source}: desktop cache read"
            );
            assert_eq!(
                totals.cache_write_tokens,
                expected["cache_write_tokens"].as_i64().unwrap(),
                "{source}: desktop cache write"
            );
            assert_eq!(
                totals.total_tokens,
                expected["total_tokens"].as_i64().unwrap(),
                "{source}: desktop total tokens"
            );
            let summary = merge_summaries(&[(source, totals)], usd, fx);
            assert_eq!(
                summary.requests,
                expected["records"].as_i64().unwrap(),
                "{source}: summary requests"
            );
            assert_eq!(
                summary.input_tokens,
                expected["desktop_raw_input_tokens"].as_i64().unwrap(),
                "{source}: summary raw input"
            );
            assert_eq!(
                summary.output_tokens,
                expected["output_tokens"].as_i64().unwrap(),
                "{source}: summary output"
            );
            assert_eq!(
                summary.cache_read_tokens,
                expected["cache_read_tokens"].as_i64().unwrap(),
                "{source}: summary cache read"
            );
            assert_eq!(
                summary.cache_write_tokens,
                expected["cache_write_tokens"].as_i64().unwrap(),
                "{source}: summary cache write"
            );
            assert_eq!(
                summary.total_tokens,
                expected["total_tokens"].as_i64().unwrap(),
                "{source}: summary total"
            );
            parity_close(summary.cost_usd, expected["total"].as_f64().unwrap());
            parity_close(summary.cost_cny, expected["cny_total"].as_f64().unwrap());

            // 模型列表：真实桌面查询过滤空模型名；映射后核对集合完全一致，防重复/遗漏。
            let (rows, _, _) = query_source_model_usage(&conn, source, from, to, usd, fx).unwrap();
            let expected_models = expected["models"].as_array().unwrap();
            let expected_by_id: std::collections::BTreeMap<&str, &serde_json::Value> =
                expected_models
                    .iter()
                    .map(|model| (model["model_id"].as_str().unwrap(), model))
                    .collect();
            assert_eq!(
                expected_by_id.len(),
                expected_models.len(),
                "{source}: duplicate expected model records"
            );
            assert_eq!(
                rows.len(),
                expected_by_id.len(),
                "{source}: desktop model rows vs expected set"
            );
            let mut seen_models = std::collections::BTreeSet::new();
            for row in &rows {
                assert_eq!(row.source, source);
                assert!(
                    !row.model_id.is_empty(),
                    "{source}: desktop leaked empty model"
                );
                assert!(
                    seen_models.insert(row.model_id.as_str()),
                    "{source}: duplicate desktop model row {}",
                    row.model_id
                );
                let model = expected_by_id
                    .get(row.model_id.as_str())
                    .unwrap_or_else(|| {
                        panic!("{source}: unexpected desktop model {}", row.model_id)
                    });
                assert_eq!(row.requests, model["records"].as_i64().unwrap(), "{source}");
                assert_eq!(
                    row.input_tokens,
                    model["desktop_raw_input_tokens"].as_i64().unwrap(),
                    "{source}/{}: desktop raw input",
                    row.model_id
                );
                assert_eq!(row.output_tokens, model["output_tokens"].as_i64().unwrap());
                assert_eq!(
                    row.cache_read_tokens,
                    model["cache_read_tokens"].as_i64().unwrap()
                );
                assert_eq!(
                    row.cache_write_tokens,
                    model["cache_write_tokens"].as_i64().unwrap()
                );
                assert_eq!(row.total_tokens, model["total_tokens"].as_i64().unwrap());
                assert_eq!(
                    row.has_price,
                    model["total"].is_number(),
                    "{source}/{}: has_price",
                    row.model_id
                );
                match model["total"].as_f64() {
                    Some(total) => {
                        parity_close(row.cost_usd, total);
                        parity_close(row.cost_cny, model["cny_total"].as_f64().unwrap());
                    }
                    None => {
                        assert_eq!(
                            row.cost_usd, 0.0,
                            "{source}/{}: unpriced cost",
                            row.model_id
                        );
                        assert_eq!(row.cost_cny, 0.0, "{source}/{}: unpriced cny", row.model_id);
                    }
                }
                let denominator = if matches!(source, "claude" | "kimi") {
                    row.input_tokens + row.cache_read_tokens + row.cache_write_tokens
                } else {
                    row.input_tokens
                };
                match row.cache_hit_rate {
                    Some(rate) => {
                        assert!(denominator > 0, "{source}: hit denominator");
                        parity_close(rate, row.cache_read_tokens as f64 / denominator as f64);
                    }
                    None => assert_eq!(denominator, 0, "{source}: expected zero denominator"),
                }
            }
            for model_id in expected_by_id.keys() {
                assert!(
                    seen_models.contains(model_id),
                    "{source}: desktop omitted model {model_id}"
                );
            }
            assert_eq!(seen_models.len(), expected_by_id.len());

            // 模型筛选清单也排除空模型，计数必须与静态预期一致。
            let counts = query_source_models_at(&conn, from, to).unwrap();
            let count_map: std::collections::BTreeMap<&str, i64> = counts
                .iter()
                .map(|item| (item.model_id.as_str(), item.count))
                .collect();
            assert_eq!(
                count_map.len(),
                counts.len(),
                "{source}: duplicate model counts"
            );
            assert_eq!(
                count_map.len(),
                expected_by_id.len(),
                "{source}: model count set"
            );
            for (model_id, model) in &expected_by_id {
                assert_eq!(
                    count_map.get(model_id).copied(),
                    Some(model["records"].as_i64().unwrap()),
                    "{source}: model count for {model_id}"
                );
                assert!(!model_id.is_empty());
            }

            // 日趋势：实际桶键必须对应当前系统时区下每个 fixture 时间戳的本地日期。
            let bucket_expr = trend_bucket_expr("day").unwrap();
            let trend = query_source_trend(&conn, source, from, to, bucket_expr, usd).unwrap();
            let expected_days = expected["days"].as_array().unwrap();
            assert_eq!(
                trend.len(),
                expected_days.len(),
                "{source}: trend bucket count"
            );
            let trend_by_key: std::collections::BTreeMap<&str, &UsageTrendBucket> = trend
                .iter()
                .map(|item| (item.bucket.as_str(), item))
                .collect();
            assert_eq!(
                trend_by_key.len(),
                trend.len(),
                "{source}: duplicate trend buckets"
            );
            for day in expected_days {
                let lane = day["lane"].as_u64().unwrap() as usize;
                let key = day_keys.get(lane).unwrap();
                let item = trend_by_key
                    .get(key.as_str())
                    .unwrap_or_else(|| panic!("{source}: no trend bucket for lane {lane} ({key})"));
                assert_eq!(item.requests, day["records"].as_i64().unwrap());
                assert_eq!(
                    item.input_tokens,
                    day["desktop_raw_input_tokens"].as_i64().unwrap(),
                    "{source}: daily raw input"
                );
                assert_eq!(item.output_tokens, day["output_tokens"].as_i64().unwrap());
                assert_eq!(
                    item.cache_read_tokens,
                    day["cache_read_tokens"].as_i64().unwrap()
                );
                assert_eq!(
                    item.cache_write_tokens,
                    day["cache_write_tokens"].as_i64().unwrap()
                );
                assert_eq!(item.total_tokens, day["total_tokens"].as_i64().unwrap());
                parity_close(item.cost_usd, day["total"].as_f64().unwrap());
                // query_source_trend returns single-source USD only; the overview
                // layer assigns cost_cny = cost_usd * fx after merging sources.
                assert_eq!(
                    item.cost_cny, 0.0,
                    "{source}: raw trend cny before overview"
                );
                parity_close(item.cost_usd * fx, day["cny_total"].as_f64().unwrap());
            }

            // 模型×日趋势过滤空模型名；从静态日预期减去唯一的空模型静态预期。
            let empty_rows: Vec<_> = usage_reconciliation::group_rows(group)
                .iter()
                .filter(|row| row["model_id"].as_str() == Some(""))
                .collect();
            assert_eq!(empty_rows.len(), 1, "{source}: one empty-model raw row");
            let empty_lane = empty_rows[0]["lane"].as_u64().unwrap() as usize;
            let empty = &expected["empty_model"];
            let model_trend =
                query_source_model_usage_trend(&conn, source, from, to, bucket_expr, usd).unwrap();
            assert_eq!(model_trend.len(), expected_days.len());
            assert_eq!(
                model_trend
                    .keys()
                    .map(String::as_str)
                    .collect::<std::collections::BTreeSet<_>>(),
                day_keys.iter().map(String::as_str).collect(),
                "{source}: model trend date keys"
            );
            for day in expected_days {
                let lane = day["lane"].as_u64().unwrap() as usize;
                let item = model_trend
                    .get(&day_keys[lane])
                    .unwrap_or_else(|| panic!("{source}: missing model trend lane {lane}"));
                let subtract_empty = lane == empty_lane;
                let expected_requests = day["records"].as_i64().unwrap()
                    - if subtract_empty {
                        empty["records"].as_i64().unwrap()
                    } else {
                        0
                    };
                let expected_raw_input = day["desktop_raw_input_tokens"].as_i64().unwrap()
                    - if subtract_empty {
                        empty["desktop_raw_input_tokens"].as_i64().unwrap()
                    } else {
                        0
                    };
                let expected_output = day["output_tokens"].as_i64().unwrap()
                    - if subtract_empty {
                        empty["output_tokens"].as_i64().unwrap()
                    } else {
                        0
                    };
                let expected_read = day["cache_read_tokens"].as_i64().unwrap()
                    - if subtract_empty {
                        empty["cache_read_tokens"].as_i64().unwrap()
                    } else {
                        0
                    };
                let expected_write = day["cache_write_tokens"].as_i64().unwrap()
                    - if subtract_empty {
                        empty["cache_write_tokens"].as_i64().unwrap()
                    } else {
                        0
                    };
                let expected_total = day["total_tokens"].as_i64().unwrap()
                    - if subtract_empty {
                        empty["total_tokens"].as_i64().unwrap()
                    } else {
                        0
                    };
                assert_eq!(
                    item.requests, expected_requests,
                    "{source}: model trend requests"
                );
                assert_eq!(
                    item.input_tokens, expected_raw_input,
                    "{source}: model trend input"
                );
                assert_eq!(
                    item.output_tokens, expected_output,
                    "{source}: model trend output"
                );
                assert_eq!(
                    item.cache_read_tokens, expected_read,
                    "{source}: model trend cache read"
                );
                assert_eq!(
                    item.cache_write_tokens, expected_write,
                    "{source}: model trend cache write"
                );
                assert_eq!(
                    item.total_tokens, expected_total,
                    "{source}: model trend total tokens"
                );
                parity_close(item.cost_usd, day["total"].as_f64().unwrap());
            }

            // 显式核对事件 source 的镜像/去重/legacy 有意差异：
            // request_logs 与 CLI 都读过滤后的 model_usage；usage_total 仍包含 Copilot legacy。
            if matches!(source, "copilot" | "gemini") {
                let raw_events: i64 = conn
                    .query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))
                    .unwrap();
                let model_rows: i64 = conn
                    .query_row("SELECT COUNT(*) FROM model_usage", [], |row| row.get(0))
                    .unwrap();
                assert_eq!(
                    raw_events as usize,
                    usage_reconciliation::group_rows(group).len(),
                    "{source}: raw fixture rows"
                );
                assert_eq!(
                    model_rows,
                    expected["records"].as_i64().unwrap(),
                    "{source}: filtered model_usage rows"
                );
                assert!(
                    raw_events > model_rows,
                    "{source}: dedupe/filter must remove rows"
                );
                if source == "copilot" {
                    let total_rows: i64 = conn
                        .query_row("SELECT COUNT(*) FROM usage_total", [], |row| row.get(0))
                        .unwrap();
                    assert_eq!(
                        total_rows,
                        model_rows + 1,
                        "copilot usage_total includes the legacy row excluded from model_usage/CLI"
                    );
                }
            }
        }
    }
    fn cache_test_table(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL,
                model_id TEXT,
                provider_id TEXT,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cache_read_input_tokens INTEGER,
                cache_creation_input_tokens INTEGER,
                reasoning_tokens INTEGER,
                computed_total_tokens INTEGER
            );",
        )
        .unwrap();
    }

    fn cache_test_insert(
        conn: &Connection,
        started_at: i64,
        input: i64,
        output: i64,
        read: i64,
        write: i64,
    ) {
        conn.execute(
            "INSERT INTO model_usage (
                started_at, model_id, provider_id, input_tokens, output_tokens,
                cache_read_input_tokens, cache_creation_input_tokens
             ) VALUES (?1, 'm', 'p', ?2, ?3, ?4, ?5)",
            params![started_at, input, output, read, write],
        )
        .unwrap();
    }

    fn cache_test_day(offset: i64) -> i64 {
        let base = chrono::NaiveDate::from_ymd_opt(2024, 3, 1).unwrap();
        let date = base
            .checked_add_days(chrono::Days::new(offset as u64))
            .unwrap();
        crate::local_day::local_day_start_on_or_after_date(date).unwrap()
    }

    #[test]
    fn cache_hit_comparison_sums_before_dividing_and_uses_source_specific_denominators() {
        // 每期两行且单行命中率不同：必须先 SUM 分子/分母再相除，不能平均行命中率。
        for source in CACHE_HIT_COMPARISON_SOURCES {
            let conn = Connection::open_in_memory().unwrap();
            cache_test_table(&conn);
            cache_test_insert(&conn, 500, 10, 0, 0, 0);
            cache_test_insert(&conn, 1_100, 100, 5, 20, 20);
            cache_test_insert(&conn, 1_200, 300, 6, 20, 40);
            cache_test_insert(&conn, 2_100, 100, 7, 10, 5);
            cache_test_insert(&conn, 2_200, 150, 8, 0, 0);
            cache_test_insert(&conn, 3_000, 999, 0, 500, 0);

            let row =
                query_cache_hit_source(Some(&conn), source, 2_000, 3_000, 1_000, 2_000).unwrap();
            assert_eq!(row.source, source);
            assert_eq!(row.status, "comparable", "{source}");
            assert_eq!(row.earliest_ms, Some(500));
            assert!(!row.history_insufficient);
            assert_eq!(row.current.requests, 2, "{source}");
            assert_eq!(row.current.known_samples, 2, "{source}");
            assert_eq!(row.current.cache_read_tokens, Some(10), "{source}");
            assert_eq!(row.previous.cache_read_tokens, Some(40), "{source}");
            assert_eq!(row.previous.requests, 2, "{source}");
            if crate::pricing::source_is_separate(source) {
                assert_eq!(row.basis, "separate_input_cache_read_cache_write");
                assert_eq!(row.current.denominator_tokens, Some(265), "{source}");
                assert_eq!(row.previous.denominator_tokens, Some(500), "{source}");
                let current = 10.0 / 265.0;
                let previous = 40.0 / 500.0;
                assert!((row.current.cache_hit_rate.unwrap() - current).abs() < 1e-12);
                assert!((row.previous.cache_hit_rate.unwrap() - previous).abs() < 1e-12);
                assert!(
                    (row.delta_percentage_points.unwrap() - (current - previous) * 100.0).abs()
                        < 1e-12
                );
                // 简单平均单行命中率会得到不同结果，确认未采用平均百分比。
                let row1 = 10.0 / 115.0;
                let row2 = 0.0;
                assert!((current - (row1 + row2) / 2.0).abs() > 1e-4);
            } else {
                assert_eq!(row.basis, "included_input");
                assert_eq!(row.current.denominator_tokens, Some(250), "{source}");
                assert_eq!(row.previous.denominator_tokens, Some(400), "{source}");
                assert!((row.current.cache_hit_rate.unwrap() - 10.0 / 250.0).abs() < 1e-12);
                assert!((row.previous.cache_hit_rate.unwrap() - 40.0 / 400.0).abs() < 1e-12);
                assert!((row.delta_percentage_points.unwrap() - (-6.0)).abs() < 1e-12);
                assert!((row.current.cache_hit_rate.unwrap() - 0.05).abs() > 1e-4);
            }
        }
    }

    #[test]
    fn cache_hit_comparison_keeps_true_zero_distinct_from_unusable_periods() {
        // 真实零命中：分子为 0 但分母 > 0，仍是可比较的有效 0.00%，能识别下降。
        let conn = Connection::open_in_memory().unwrap();
        cache_test_table(&conn);
        cache_test_insert(&conn, 900, 100, 0, 0, 0);
        cache_test_insert(&conn, 1_100, 100, 0, 20, 0);
        cache_test_insert(&conn, 2_100, 100, 0, 0, 0);
        let zero =
            query_cache_hit_source(Some(&conn), "zcode", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(zero.status, "comparable");
        assert_eq!(zero.current.status, "ok");
        assert_eq!(zero.current.cache_hit_rate, Some(0.0));
        assert_eq!(zero.current.cache_read_tokens, Some(0));
        assert_eq!(zero.previous.cache_hit_rate, Some(0.2));
        assert!((zero.delta_percentage_points.unwrap() - (-20.0)).abs() < 1e-12);

        // 分母为 0：即使分子为 0 也不能当作 0% 命中率。
        let conn = Connection::open_in_memory().unwrap();
        cache_test_table(&conn);
        cache_test_insert(&conn, 900, 0, 0, 0, 0);
        cache_test_insert(&conn, 1_100, 0, 0, 0, 0);
        cache_test_insert(&conn, 2_100, 0, 0, 0, 0);
        let zero_den =
            query_cache_hit_source(Some(&conn), "zcode", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(zero_den.status, "zero_denominator");
        assert_eq!(zero_den.current.status, "zero_denominator");
        assert_eq!(zero_den.current.cache_read_tokens, Some(0));
        assert_eq!(zero_den.current.denominator_tokens, Some(0));
        assert_eq!(zero_den.current.cache_hit_rate, None);
        assert_eq!(zero_den.delta_percentage_points, None);

        // 旧库完全缺缓存列：不能把缺字段当成 0，更不产生下降。
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (started_at INTEGER, output_tokens INTEGER);
             INSERT INTO model_usage VALUES (1100, 5), (2100, 7);",
        )
        .unwrap();
        let old = query_cache_hit_source(Some(&conn), "zcode", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(old.status, "missing_fields");
        assert_eq!(old.current.status, "missing_fields");
        assert_eq!(old.current.known_samples, 0);
        assert_eq!(old.current.requests, 1);
        assert_eq!(old.current.cache_read_tokens, None);
        assert_eq!(old.current.denominator_tokens, None);
        assert_eq!(old.current.cache_hit_rate, None);
        assert_eq!(old.delta_percentage_points, None);
        assert!(old
            .current
            .missing_fields
            .contains(&"input_tokens".to_string()));
        assert!(old
            .current
            .missing_fields
            .contains(&"cache_read_input_tokens".to_string()));

        // separate 源缺缓存写列同样不可比较。
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (started_at INTEGER, input_tokens INTEGER,
                cache_read_input_tokens INTEGER);
             INSERT INTO model_usage VALUES (900, 10, 0), (1100, 100, 20), (2100, 100, 10);",
        )
        .unwrap();
        let old_separate =
            query_cache_hit_source(Some(&conn), "claude", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(old_separate.status, "missing_fields");
        assert!(old_separate
            .current
            .missing_fields
            .contains(&"cache_creation_input_tokens".to_string()));
        assert_eq!(old_separate.delta_percentage_points, None);

        // 行级缓存字段 NULL：不能只拿完整子集算命中率。
        let conn = Connection::open_in_memory().unwrap();
        cache_test_table(&conn);
        cache_test_insert(&conn, 900, 10, 0, 0, 0);
        cache_test_insert(&conn, 1_100, 100, 0, 20, 0);
        cache_test_insert(&conn, 2_100, 100, 0, 10, 0);
        conn.execute(
            "INSERT INTO model_usage (
                started_at, input_tokens, output_tokens, cache_read_input_tokens,
                cache_creation_input_tokens
             ) VALUES (2200, 50, 0, NULL, 0)",
            [],
        )
        .unwrap();
        let partial =
            query_cache_hit_source(Some(&conn), "zcode", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(partial.status, "missing_fields");
        assert_eq!(partial.current.requests, 2);
        assert_eq!(partial.current.known_samples, 1);
        assert_eq!(partial.current.cache_hit_rate, None);
        assert_eq!(partial.delta_percentage_points, None);
        assert_eq!(
            partial.current.missing_fields,
            vec!["cache_read_input_tokens"]
        );
    }

    #[test]
    fn cache_hit_comparison_rejects_untrusted_tokens_instead_of_clamping_false_result() {
        // included：缓存读取大于输入（无论原始值还是负数）不能算出 >100% 或归零假下降。
        let conn = Connection::open_in_memory().unwrap();
        cache_test_table(&conn);
        cache_test_insert(&conn, 900, 10, 0, 0, 0);
        cache_test_insert(&conn, 1_100, 100, 0, 20, 0);
        cache_test_insert(&conn, 2_100, 10, 0, 11, 0);
        let over =
            query_cache_hit_source(Some(&conn), "zcode", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(over.status, "invalid_tokens");
        assert_eq!(over.current.status, "invalid_tokens");
        assert_eq!(over.current.invalid_rows, 1);
        assert_eq!(over.current.cache_read_tokens, None);
        assert_eq!(over.current.denominator_tokens, None);
        assert_eq!(over.current.cache_hit_rate, None);
        assert_eq!(over.delta_percentage_points, None);

        let conn = Connection::open_in_memory().unwrap();
        cache_test_table(&conn);
        cache_test_insert(&conn, 900, 10, 0, 0, 0);
        cache_test_insert(&conn, 1_100, 100, 0, 20, 0);
        conn.execute(
            "INSERT INTO model_usage (
                started_at, input_tokens, output_tokens, cache_read_input_tokens,
                cache_creation_input_tokens
             ) VALUES (2100, 100, 0, -1, 0)",
            [],
        )
        .unwrap();
        let negative =
            query_cache_hit_source(Some(&conn), "zcode", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(negative.status, "invalid_tokens");
        assert_eq!(negative.current.invalid_rows, 1);
        assert_eq!(negative.current.cache_hit_rate, None);
        assert_eq!(negative.delta_percentage_points, None);

        // separate：任一项负数都不可信；分母包含缓存写也不能洗成合法 0%。
        let conn = Connection::open_in_memory().unwrap();
        cache_test_table(&conn);
        cache_test_insert(&conn, 900, 10, 0, 0, 0);
        cache_test_insert(&conn, 1_100, 100, 0, 20, 10);
        cache_test_insert(&conn, 2_100, 100, 0, 10, -1);
        let separate =
            query_cache_hit_source(Some(&conn), "claude", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(separate.status, "invalid_tokens");
        assert_eq!(separate.current.invalid_rows, 1);
        assert_eq!(separate.current.cache_hit_rate, None);
        assert_eq!(separate.delta_percentage_points, None);
    }

    #[test]
    fn cache_hit_comparison_reports_absent_previous_and_insufficient_history() {
        // 上期确实没有用量，但来源最早记录早于上期起点：无上期样本，不算下降。
        let conn = Connection::open_in_memory().unwrap();
        cache_test_table(&conn);
        cache_test_insert(&conn, 500, 10, 0, 0, 0);
        cache_test_insert(&conn, 2_100, 100, 0, 20, 0);
        let no_previous =
            query_cache_hit_source(Some(&conn), "zcode", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(no_previous.status, "no_previous");
        assert_eq!(no_previous.current.status, "ok");
        assert_eq!(no_previous.current.cache_hit_rate, Some(0.2));
        assert_eq!(no_previous.previous.status, "no_data");
        assert_eq!(no_previous.previous.cache_hit_rate, None);
        assert_eq!(no_previous.delta_percentage_points, None);

        // 历史最早记录落在上期内：上期只覆盖部分，命中率/变化均不比较。
        let conn = Connection::open_in_memory().unwrap();
        cache_test_table(&conn);
        cache_test_insert(&conn, 1_500, 100, 0, 80, 0);
        cache_test_insert(&conn, 2_100, 100, 0, 10, 0);
        let partial =
            query_cache_hit_source(Some(&conn), "zcode", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(partial.status, "insufficient_history");
        assert!(partial.history_insufficient);
        assert_eq!(partial.earliest_ms, Some(1_500));
        assert_eq!(partial.current.status, "ok");
        assert_eq!(partial.previous.status, "insufficient_history");
        assert_eq!(partial.previous.requests, 1);
        assert_eq!(partial.previous.cache_hit_rate, None);
        assert_eq!(partial.previous.cache_read_tokens, None);
        assert_eq!(partial.previous.denominator_tokens, None);
        assert_eq!(partial.delta_percentage_points, None);

        // 两期均无数据。
        let conn = Connection::open_in_memory().unwrap();
        cache_test_table(&conn);
        let empty =
            query_cache_hit_source(Some(&conn), "zcode", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(empty.status, "no_data");
        assert_eq!(empty.current.status, "no_data");
        assert_eq!(empty.previous.status, "no_data");
        assert_eq!(empty.current.cache_hit_rate, None);
        assert_eq!(empty.delta_percentage_points, None);
    }

    #[test]
    fn cache_hit_comparison_reads_readonly_database_without_changing_bytes() {
        let path = std::env::temp_dir().join(format!(
            "agenthud-cache-compare-readonly-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        {
            let conn = Connection::open(&path).unwrap();
            cache_test_table(&conn);
            cache_test_insert(&conn, 900, 10, 0, 0, 0);
            cache_test_insert(&conn, 1_100, 100, 0, 20, 0);
            cache_test_insert(&conn, 2_100, 100, 0, 10, 0);
        }
        let before = std::fs::read(&path).unwrap();
        let conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap();
        let row = query_cache_hit_source(Some(&conn), "zcode", 2_000, 3_000, 1_000, 2_000).unwrap();
        assert_eq!(row.status, "comparable");
        assert_eq!(row.current.cache_hit_rate, Some(0.1));
        drop(conn);
        assert_eq!(std::fs::read(&path).unwrap(), before);
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn cache_hit_comparison_whitelists_requested_sources_validates_calendar_windows_and_reports_failures(
    ) {
        use std::cell::RefCell;

        let prev_from = cache_test_day(0);
        let from = cache_test_day(1);
        let to = cache_test_day(2);
        assert!(validate_cache_comparison_windows(from, to, prev_from, from).is_ok());
        assert!(validate_cache_comparison_windows(
            cache_test_day(1),
            cache_test_day(2),
            prev_from,
            cache_test_day(1) - 1
        )
        .is_err());
        assert!(validate_cache_comparison_windows(
            cache_test_day(0),
            cache_test_day(2),
            cache_test_day(2),
            cache_test_day(3)
        )
        .is_err());

        let no_prices = BTreeMap::new();
        let calls = RefCell::new(Vec::new());
        let requested = vec![
            "claude".to_string(),
            "zcode".to_string(),
            "codex".to_string(),
            "zcode".to_string(),
        ];
        let result =
            collect_cache_hit_comparison_with(
                from,
                to,
                prev_from,
                from,
                &requested,
                &no_prices,
                1.0,
                |source| {
                calls.borrow_mut().push(source.to_string());
                match source {
                    "zcode" => {
                        let conn = Connection::open_in_memory().unwrap();
                        cache_test_table(&conn);
                        cache_test_insert(&conn, prev_from - 1_000, 10, 0, 0, 0);
                        cache_test_insert(&conn, prev_from + 1_000, 100, 0, 10, 0);
                        cache_test_insert(&conn, from + 1_000, 100, 0, 20, 0);
                        Ok(Some(conn))
                    }
                    "codex" => Ok(None),
                    "claude" => Err("synthetic open failure".to_string()),
                    other => panic!("hidden/unrequested source was queried: {other}"),
                }
            })
            .unwrap();
        assert_eq!(*calls.borrow(), vec!["zcode", "codex", "claude"]);
        assert_eq!(
            result
                .sources
                .iter()
                .map(|item| item.source.as_str())
                .collect::<Vec<_>>(),
            vec!["zcode", "codex", "claude"]
        );
        assert_eq!(result.sources[0].status, "comparable");
        assert_eq!(result.sources[1].status, "no_data");
        assert_eq!(result.sources[2].status, "error");
        assert_eq!(result.failed_sources, vec!["claude"]);

        let hidden_calls = RefCell::new(0usize);
        let unknown = collect_cache_hit_comparison_with(
            from,
            to,
            prev_from,
            from,
            &["gemini".to_string()],
            &no_prices,
            1.0,
            |_| {
                *hidden_calls.borrow_mut() += 1;
                Ok(None)
            },
        );
        assert!(unknown.is_err());
        assert_eq!(*hidden_calls.borrow(), 0);

        let empty = collect_cache_hit_comparison_with(
            from,
            to,
            prev_from,
            from,
            &[],
            &no_prices,
            1.0,
            |_| {
                *hidden_calls.borrow_mut() += 1;
                Ok(None)
            },
        )
        .unwrap();
        assert!(empty.sources.is_empty());
        assert!(empty.failed_sources.is_empty());
        assert_eq!(*hidden_calls.borrow(), 0);
    }
    fn outcome_test_table(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL,
                model_id TEXT,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cache_read_input_tokens INTEGER,
                cache_creation_input_tokens INTEGER,
                computed_total_tokens INTEGER,
                status TEXT,
                retry_count INTEGER
            );",
        )
        .unwrap();
    }

    fn outcome_test_insert(
        conn: &Connection,
        started_at: i64,
        model_id: &str,
        input: Option<i64>,
        output: Option<i64>,
        read: Option<i64>,
        write: Option<i64>,
        status: Option<&str>,
        retry: rusqlite::types::Value,
    ) {
        let total = match (input, output, read, write) {
            (Some(input), Some(output), Some(read), Some(write)) => {
                Some(input + output + read + write)
            }
            _ => None,
        };
        conn.execute(
            "INSERT INTO model_usage (
                started_at, model_id, input_tokens, output_tokens,
                cache_read_input_tokens, cache_creation_input_tokens,
                computed_total_tokens, status, retry_count
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                started_at, model_id, input, output, read, write, total, status, retry
            ],
        )
        .unwrap();
    }

    fn outcome_test_price(
        input: f64,
        output: f64,
        cache_read: f64,
        cache_write: Option<f64>,
    ) -> crate::pricing::ModelPrice {
        crate::pricing::ModelPrice {
            input,
            output,
            cache_read,
            cache_write,
        }
    }

    #[test]
    fn request_outcome_unions_mixed_status_and_retry_and_prices_confirmed_rows_once() {
        let conn = Connection::open_in_memory().unwrap();
        outcome_test_table(&conn);
        let m1 = outcome_test_price(2.0, 4.0, 0.5, Some(1.0));
        let mut pricing = BTreeMap::new();
        pricing.insert("m1".to_string(), m1.clone());
        // Row 1 is both failed and retried; row 5 has unknown status but retry>0,
        // so it is still a confirmed related row. Row 6 is entirely uncertain and
        // contributes neither to counts nor to zero-cost assumptions.
        outcome_test_insert(
            &conn, 2_000, "m1", Some(100), Some(10), Some(0), Some(0),
            Some("error"), rusqlite::types::Value::Integer(3),
        );
        outcome_test_insert(
            &conn, 2_100, "m1", Some(50), Some(5), Some(0), Some(0),
            Some("completed"), rusqlite::types::Value::Integer(2),
        );
        outcome_test_insert(
            &conn, 2_200, "m2", Some(10), Some(1), Some(0), Some(0),
            Some("cancelled"), rusqlite::types::Value::Integer(0),
        );
        outcome_test_insert(
            &conn, 2_300, "m2", Some(10), Some(1), Some(0), Some(0),
            Some("completed"), rusqlite::types::Value::Integer(0),
        );
        outcome_test_insert(
            &conn, 2_400, "m1", Some(200), Some(20), Some(0), Some(0),
            None, rusqlite::types::Value::Integer(1),
        );
        outcome_test_insert(
            &conn, 2_500, "m2", Some(10), Some(1), Some(0), Some(0),
            Some("mystery"), rusqlite::types::Value::Null,
        );
        let outcome =
            query_request_outcome(&conn, "zcode", 2_000, 3_000, &pricing, 7.0).unwrap();
        assert_eq!(outcome.status, "partial");
        assert_eq!(outcome.requests, 6);
        assert_eq!(outcome.failed_requests, Some(1));
        assert_eq!(outcome.cancelled_requests, Some(1));
        assert_eq!(outcome.retry_requests, Some(3));
        assert_eq!(outcome.retry_attempts, Some(6));
        assert_eq!(outcome.status_unknown_rows, 2);
        assert_eq!(outcome.retry_unknown_rows, 1);
        assert_eq!(outcome.related_requests, Some(4));
        assert!(outcome.related_partial);
        assert_eq!(outcome.related_priced_requests, 3);
        assert_eq!(outcome.related_unpriced_requests, 1);
        assert_eq!(outcome.related_invalid_token_rows, 0);
        assert!(!outcome.cost_error);
        let expected_usd = crate::pricing::price_cost(false, &m1, 100, 10, 0, 0, 110)
            + crate::pricing::price_cost(false, &m1, 50, 5, 0, 0, 55)
            + crate::pricing::price_cost(false, &m1, 200, 20, 0, 0, 220);
        assert!((outcome.related_cost_usd.unwrap() - expected_usd).abs() < 1e-12);
        assert!((outcome.related_cost_cny.unwrap() - expected_usd * 7.0).abs() < 1e-12);
    }

    #[test]
    fn request_outcome_respects_half_open_window_boundaries() {
        let conn = Connection::open_in_memory().unwrap();
        outcome_test_table(&conn);
        for (started_at, status) in [
            (999, "error"),
            (1_000, "error"),
            (1_999, "cancelled"),
            (2_000, "error"),
        ] {
            outcome_test_insert(
                &conn, started_at, "unknown", Some(10), Some(1), Some(0), Some(0),
                Some(status), rusqlite::types::Value::Integer(0),
            );
        }
        let outcome = query_request_outcome(
            &conn,
            "zcode",
            1_000,
            2_000,
            &BTreeMap::new(),
            7.0,
        )
        .unwrap();
        assert_eq!(outcome.requests, 2);
        assert_eq!(outcome.failed_requests, Some(1));
        assert_eq!(outcome.cancelled_requests, Some(1));
        assert_eq!(outcome.related_requests, Some(2));
        assert_eq!(outcome.related_unpriced_requests, 2);
        assert_eq!(outcome.related_cost_usd, None, "缺价不能当作 0");
        assert_eq!(outcome.related_cost_cny, None);
    }

    #[test]
    fn request_outcome_distinguishes_zero_price_partial_pricing_and_invalid_tokens() {
        let conn = Connection::open_in_memory().unwrap();
        outcome_test_table(&conn);
        let zero = outcome_test_price(0.0, 0.0, 0.0, Some(0.0));
        let known = outcome_test_price(2.0, 4.0, 0.5, Some(1.0));
        let mut pricing = BTreeMap::new();
        pricing.insert("zero".to_string(), zero.clone());
        pricing.insert("known".to_string(), known.clone());
        for (started_at, model, input, output, read, write) in [
            (2_000, "zero", Some(10), Some(1), Some(0), Some(0)),
            (2_100, "known", Some(10), Some(1), Some(0), Some(0)),
            (2_200, "missing", Some(10), Some(1), Some(0), Some(0)),
            (2_300, "known", None, Some(1), Some(0), Some(0)),
            (2_400, "known", Some(-1), Some(1), Some(0), Some(0)),
            (2_500, "known", Some(10), Some(1), Some(0), Some(0)),
        ] {
            outcome_test_insert(
                &conn, started_at, model, input, output, read, write,
                Some(if started_at == 2_500 { "completed" } else { "error" }),
                rusqlite::types::Value::Integer(0),
            );
        }
        let zero_only = query_request_outcome(&conn, "zcode", 2_000, 2_100, &pricing, 7.0).unwrap();
        assert_eq!(zero_only.related_requests, Some(1));
        assert_eq!(zero_only.related_priced_requests, 1);
        assert_eq!(zero_only.related_unpriced_requests, 0);
        assert_eq!(zero_only.related_cost_usd, Some(0.0), "明确零价是已知的 0");
        assert_eq!(zero_only.related_cost_cny, Some(0.0));
        assert_eq!(zero_only.related_invalid_token_rows, 0);

        let known_single =
            query_request_outcome(&conn, "zcode", 2_100, 2_200, &pricing, 7.0).unwrap();
        let known_cost = crate::pricing::price_cost(false, &known, 10, 1, 0, 0, 11);
        assert!((known_single.related_cost_usd.unwrap() - known_cost).abs() < 1e-12);
        assert!((known_single.related_cost_cny.unwrap() - known_cost * 7.0).abs() < 1e-12);

        let missing_price =
            query_request_outcome(&conn, "zcode", 2_200, 2_300, &pricing, 7.0).unwrap();
        assert_eq!(missing_price.related_requests, Some(1));
        assert_eq!(missing_price.related_priced_requests, 0);
        assert_eq!(missing_price.related_unpriced_requests, 1);
        assert_eq!(missing_price.related_cost_usd, None);
        assert_eq!(missing_price.related_cost_cny, None);

        let partial = query_request_outcome(&conn, "zcode", 2_000, 2_300, &pricing, 7.0).unwrap();
        assert_eq!(partial.related_requests, Some(3));
        assert_eq!(partial.related_priced_requests, 2);
        assert_eq!(partial.related_unpriced_requests, 1);
        assert!(!partial.related_partial, "状态/重试字段完整，仅价格覆盖不完整");
        assert!((partial.related_cost_usd.unwrap() - known_cost).abs() < 1e-12);
        assert!((partial.related_cost_cny.unwrap() - known_cost * 7.0).abs() < 1e-12);

        let invalid = query_request_outcome(&conn, "zcode", 2_300, 2_500, &pricing, 7.0).unwrap();
        assert_eq!(invalid.related_requests, Some(2));
        assert_eq!(invalid.related_priced_requests, 0);
        assert_eq!(invalid.related_unpriced_requests, 2);
        assert_eq!(invalid.related_invalid_token_rows, 2);
        assert_eq!(invalid.related_cost_usd, None, "无效 Token 不能按免费计");
        assert_eq!(invalid.related_cost_cny, None);
        assert!(!invalid.cost_error);
    }

    #[test]
    fn request_outcome_does_not_price_missing_token_columns_as_free() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL,
                model_id TEXT,
                output_tokens INTEGER,
                cache_read_input_tokens INTEGER,
                cache_creation_input_tokens INTEGER,
                status TEXT,
                retry_count INTEGER
            );
            INSERT INTO model_usage VALUES (1000, 'known', 1, 0, 0, 'error', 0);",
        )
        .unwrap();
        let mut pricing = BTreeMap::new();
        pricing.insert(
            "known".to_string(),
            outcome_test_price(2.0, 4.0, 0.5, Some(1.0)),
        );
        let outcome =
            query_request_outcome(&conn, "zcode", 0, 2_000, &pricing, 7.0).unwrap();
        assert_eq!(outcome.related_requests, Some(1));
        assert_eq!(outcome.related_priced_requests, 0);
        assert_eq!(outcome.related_unpriced_requests, 1);
        assert_eq!(outcome.related_invalid_token_rows, 1);
        assert_eq!(outcome.related_cost_usd, None);
        assert_eq!(outcome.related_cost_cny, None);
        assert!(!outcome.cost_error);
    }

    #[test]
    fn request_outcome_missing_columns_and_unknown_values_do_not_become_zero() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER NOT NULL,
                model_id TEXT,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cache_read_input_tokens INTEGER,
                cache_creation_input_tokens INTEGER,
                computed_total_tokens INTEGER
            );
            INSERT INTO model_usage VALUES (100, 'm', 10, 1, 0, 0, 11);
            INSERT INTO model_usage VALUES (200, 'm', 20, 2, 0, 0, 22);",
        )
        .unwrap();
        let no_fields =
            query_request_outcome(&conn, "zcode", 0, 1_000, &BTreeMap::new(), 7.0).unwrap();
        assert_eq!(no_fields.status, "missing_fields");
        assert_eq!(no_fields.requests, 2);
        assert_eq!(no_fields.failed_requests, None);
        assert_eq!(no_fields.cancelled_requests, None);
        assert_eq!(no_fields.retry_requests, None);
        assert_eq!(no_fields.retry_attempts, None);
        assert_eq!(no_fields.related_requests, None);
        assert_eq!(no_fields.related_cost_usd, None);
        assert_eq!(no_fields.related_cost_cny, None);
        assert!(no_fields.status_missing && no_fields.retry_missing);
        assert!(no_fields.related_partial);
        assert_eq!(no_fields.status_unknown_rows, 2);
        assert_eq!(no_fields.retry_unknown_rows, 2);
        let empty = query_request_outcome(&conn, "zcode", 5_000, 6_000, &BTreeMap::new(), 7.0)
            .unwrap();
        assert_eq!(empty.status, "no_data");
        assert_eq!(empty.requests, 0);
        assert_eq!(empty.related_requests, None);

        // The production source helper uses the cache query's request count when
        // both status and retry columns are absent (no extra full-table scan).
        let (cache_result, outcome_result) = query_cache_hit_and_outcomes_source(
            Some(&conn),
            "zcode",
            0,
            1_000,
            1_000,
            2_000,
            &BTreeMap::new(),
            7.0,
        );
        let cache = cache_result.unwrap();
        let outcome = outcome_result.unwrap();
        assert_eq!(outcome.requests, cache.current.requests);
        assert_eq!(outcome.status, "missing_fields");

        // One missing dimension still keeps confirmed counts and known cost.
        let status_only = Connection::open_in_memory().unwrap();
        status_only
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL, model_id TEXT,
                    input_tokens INTEGER, output_tokens INTEGER,
                    cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                    computed_total_tokens INTEGER, status TEXT
                );
                INSERT INTO model_usage VALUES (1000, 'm', 10, 1, 0, 0, 11, 'error');
                INSERT INTO model_usage VALUES (2000, 'm', 10, 1, 0, 0, 11, 'completed');",
            )
            .unwrap();
        let mut pricing = BTreeMap::new();
        let price = outcome_test_price(2.0, 4.0, 0.5, Some(1.0));
        pricing.insert("m".to_string(), price.clone());
        let status_only_outcome =
            query_request_outcome(&status_only, "zcode", 0, 1_500, &pricing, 7.0).unwrap();
        assert_eq!(status_only_outcome.status, "partial");
        assert!(!status_only_outcome.status_missing);
        assert!(status_only_outcome.retry_missing);
        assert_eq!(status_only_outcome.failed_requests, Some(1));
        assert_eq!(status_only_outcome.cancelled_requests, Some(0));
        assert_eq!(status_only_outcome.retry_requests, None);
        assert_eq!(status_only_outcome.related_requests, Some(1));
        assert!(status_only_outcome.related_partial);
        assert!(status_only_outcome.related_cost_usd.is_some());
        let none_confirmed =
            query_request_outcome(&status_only, "zcode", 1_500, 2_500, &pricing, 7.0).unwrap();
        assert_eq!(none_confirmed.failed_requests, Some(0));
        assert_eq!(none_confirmed.related_requests, None, "有未知重试字段，不显示假零");

        let invalid = Connection::open_in_memory().unwrap();
        outcome_test_table(&invalid);
        outcome_test_insert(
            &invalid, 3_000, "m", Some(10), Some(1), Some(0), Some(0),
            Some("error"), rusqlite::types::Value::Null,
        );
        outcome_test_insert(
            &invalid, 3_100, "m", Some(10), Some(1), Some(0), Some(0),
            Some("completed"), rusqlite::types::Value::Integer(-1),
        );
        outcome_test_insert(
            &invalid, 3_200, "m", Some(10), Some(1), Some(0), Some(0),
            Some("completed"), rusqlite::types::Value::Text("bad".to_string()),
        );
        outcome_test_insert(
            &invalid, 3_300, "m", Some(10), Some(1), Some(0), Some(0),
            None, rusqlite::types::Value::Integer(0),
        );
        outcome_test_insert(
            &invalid, 3_400, "m", Some(10), Some(1), Some(0), Some(0),
            Some("completed"), rusqlite::types::Value::Integer(0),
        );
        let null_retry =
            query_request_outcome(&invalid, "zcode", 3_000, 3_100, &pricing, 7.0).unwrap();
        assert_eq!(null_retry.retry_unknown_rows, 1);
        assert_eq!(null_retry.retry_requests, None);
        assert_eq!(null_retry.retry_attempts, None);
        assert_eq!(null_retry.failed_requests, Some(1));
        assert_eq!(null_retry.related_requests, Some(1));
        assert!(null_retry.related_partial);
        assert!(null_retry.related_cost_usd.is_some(), "已确认失败的已知费用仍保留");

        let invalid_retries =
            query_request_outcome(&invalid, "zcode", 3_100, 3_300, &pricing, 7.0).unwrap();
        assert_eq!(invalid_retries.retry_unknown_rows, 2);
        assert_eq!(invalid_retries.retry_requests, None);
        assert_eq!(invalid_retries.failed_requests, Some(0));
        assert_eq!(invalid_retries.related_requests, None, "无已确认相关行且不确定时不显示 0");
        assert_eq!(invalid_retries.related_cost_usd, None);

        let unknown_status =
            query_request_outcome(&invalid, "zcode", 3_300, 3_400, &pricing, 7.0).unwrap();
        assert_eq!(unknown_status.status_unknown_rows, 1);
        assert_eq!(unknown_status.failed_requests, None);
        assert_eq!(unknown_status.cancelled_requests, None);
        assert_eq!(unknown_status.related_requests, None);
        assert!(unknown_status.related_partial);
    }

    #[test]
    fn request_outcome_queries_fail_independently_and_cost_failure_keeps_counts() {
        let mut pricing = BTreeMap::new();
        pricing.insert("m".to_string(), outcome_test_price(2.0, 4.0, 0.5, Some(1.0)));

        let no_model_id = Connection::open_in_memory().unwrap();
        no_model_id
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL,
                    input_tokens INTEGER, output_tokens INTEGER,
                    cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                    computed_total_tokens INTEGER, status TEXT, retry_count INTEGER
                );
                INSERT INTO model_usage VALUES (1000, 10, 1, 0, 0, 11, 'error', 0);",
            )
            .unwrap();
        let cost_failed =
            query_request_outcome(&no_model_id, "zcode", 0, 2_000, &pricing, 7.0).unwrap();
        assert_eq!(cost_failed.status, "partial");
        assert_eq!(cost_failed.failed_requests, Some(1));
        assert_eq!(cost_failed.related_requests, Some(1));
        assert!(cost_failed.cost_error);
        assert_eq!(cost_failed.related_cost_usd, None);
        assert_eq!(cost_failed.related_priced_requests, 0);
        assert_eq!(cost_failed.related_unpriced_requests, 1);

        // Outcome aggregate overflows on retry_count while cache answer still exists.
        let outcome_fail = Connection::open_in_memory().unwrap();
        outcome_test_table(&outcome_fail);
        for started_at in [100, 200, 300] {
            outcome_test_insert(
                &outcome_fail, started_at, "m", Some(10), Some(1), Some(0), Some(0),
                Some("completed"), rusqlite::types::Value::Integer(i64::MAX),
            );
        }
        let (cache_result, outcome_result) = query_cache_hit_and_outcomes_source(
            Some(&outcome_fail),
            "zcode",
            0,
            1_000,
            -1_000,
            0,
            &pricing,
            7.0,
        );
        assert!(cache_result.is_ok(), "缓存结果不能因状态/重试查询失败而丢失");
        assert!(outcome_result.is_err());

        // Cache token-sum aggregate overflows while status/retry outcome succeeds.
        let cache_fail = Connection::open_in_memory().unwrap();
        cache_fail
            .execute_batch(
                "CREATE TABLE model_usage (
                    started_at INTEGER NOT NULL, model_id TEXT,
                    input_tokens INTEGER, output_tokens INTEGER,
                    cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
                    computed_total_tokens INTEGER, status TEXT, retry_count INTEGER
                );",
            )
            .unwrap();
        for started_at in [100, 200, 300] {
            cache_fail
                .execute(
                    "INSERT INTO model_usage VALUES (?1, 'm', ?2, 0, 0, 0, ?2, 'completed', 0)",
                    params![started_at, i64::MAX],
                )
                .unwrap();
        }
        let (cache_result, outcome_result) = query_cache_hit_and_outcomes_source(
            Some(&cache_fail),
            "zcode",
            0,
            1_000,
            -1_000,
            0,
            &pricing,
            7.0,
        );
        assert!(cache_result.is_err());
        let outcome = outcome_result.expect("状态/重试结果不能因缓存查询失败而丢失");
        assert_eq!(outcome.requests, 3);
        assert_eq!(outcome.related_requests, Some(0));
    }

}
