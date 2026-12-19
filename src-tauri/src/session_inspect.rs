//! 会话维度取数（主窗口「会话」页）。
//!
//! 数据源与请求日志页完全一致（`request_logs` 的本地来源，只读打开、
//! 查询前触发节流增量导入），按「来源 + 会话 id」分组。
//!
//! - 现在有哪些会话在跑、每个会话累计花了多少（实时会话账本）；
//! - 单个会话的上下文水位是怎么长起来的、被压缩过几次（上下文健康）；
//! - 仅在任务页查询本地父子关系及各会话最近的请求，不改变原账本统计。
//!
//! # 上下文口径
//!
//! 一次请求的 prompt 侧 token 就是"这一轮模型实际看到的上下文"。分源口径
//! 沿用 `request_logs`：`separate` 源（claude / kimi）的 `input_tokens`
//! **不含**缓存读写，prompt = input + cache_read + cache_write；其余
//! `included` 源 input 已含缓存读，prompt = input + cache_write。
//!
//! 压缩（compaction）没有跨来源统一的事件字段，这里用**水位骤降**做推断：
//! 按时间正序走一遍，若本轮 prompt 比上一轮低 45% 以上、且上一轮已经不小
//! （≥ 10k），记一次。这个口径对"自动压缩 / 清空会话 / 换分支重开"都成立，
//! 界面只报告大幅下降次数。
//!
#[cfg(test)]
mod fixture;
mod aggregate_cache;
mod watch;
mod refresh;
mod lineage;
mod insights;
pub(crate) use lineage::read_meta as read_codex_meta;

mod metadata;
pub(crate) mod tools;
use serde::Serialize;
use std::sync::Arc;
use std::collections::{BTreeMap, HashMap};

use crate::pricing::ModelPrice;
use crate::request_logs::{open_source, visit_log_rows, RequestLogRow, SOURCES};

/// A per-process link between the local notification and the exact indexed
/// transcript. It is deliberately unstable across launches and never persisted.
pub(crate) fn task_key(source: &str, path: &std::path::Path) -> String {
    use std::hash::{BuildHasher, RandomState};
    use std::sync::OnceLock;
    static KEYS: OnceLock<RandomState> = OnceLock::new();
    let hash = KEYS.get_or_init(RandomState::new).hash_one((source, path));
    format!("{hash:016x}")
}

/// 判定「运行中」的活跃窗口：最近一次请求距现在不超过这个值
const ACTIVE_WINDOW_MS: i64 = 3 * 60 * 1000;
/// 会话查询窗口（小时）的夹取范围与缺省
const MIN_WINDOW_HOURS: i64 = 1;
const MAX_WINDOW_HOURS: i64 = 72;
const DEFAULT_WINDOW_HOURS: i64 = 6;
/// 单会话上下文曲线的最大点数（超出按等距抽样，保首尾）
const MAX_CONTEXT_POINTS: usize = 600;
/// 压缩判定阈值：水位相对上一轮下降比例 + 上一轮的最小规模
const COMPACT_DROP_RATIO: f64 = 0.45;
const COMPACT_MIN_TOKENS: i64 = 10_000;

/// One USD/CNY pair for a cost component. `cny` is filled from the same fx
/// used for the existing TaskModel totals after all rows are aggregated.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct TaskCostAmount {
    pub usd: f64,
    pub cny: f64,
}

/// Four-estimate split of the known local-price cost for full-window rows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct TaskCostBreakdown {
    pub non_cache_input: TaskCostAmount,
    pub cache_read: TaskCostAmount,
    pub cache_write: TaskCostAmount,
    pub output: TaskCostAmount,
}

impl TaskCostBreakdown {
    fn add(&mut self, parts: crate::pricing::PriceCostParts) {
        self.non_cache_input.usd += parts.non_cache_input;
        self.cache_read.usd += parts.cache_read;
        self.cache_write.usd += parts.cache_write;
        self.output.usd += parts.output;
    }

    fn apply_fx(&mut self, fx: f64) {
        for part in [
            &mut self.non_cache_input,
            &mut self.cache_read,
            &mut self.cache_write,
            &mut self.output,
        ] {
            part.cny = part.usd * fx;
        }
    }

    fn from_parts(parts: crate::pricing::PriceCostParts, fx: f64) -> Self {
        let mut breakdown = Self::default();
        breakdown.add(parts);
        breakdown.apply_fx(fx);
        breakdown
    }
}

/// Full-window statistics for requests whose recorded `retry_count` is
/// positive. Each qualifying request is counted once; its whole estimate is
/// added once, never multiplied by the retry attempts.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct TaskRetryStats {
    pub requests: i64,
    pub retries: i64,
    pub cost_usd: f64,
    pub cost_cny: f64,
    pub unpriced_requests: i64,
}

/// Full-window totals, calculated before the 100-row preview limit. Retry
/// counts are metadata, not additional billable rows.
#[derive(Debug, Clone, Default, Serialize)]
pub struct TaskModel {
    pub model_id: String,
    pub requests: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub cost_cny: f64,
    pub unpriced_requests: i64,
    pub retries: i64,
    /// `None` when no row in this model had a local price (or IPC predates the
    /// field); an explicitly zero-priced model is `Some` with zero amounts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_breakdown: Option<TaskCostBreakdown>,
}

/// 一个会话的账本行（一次会话 = 同来源同 session_id 的全部请求）
#[derive(Debug, Clone, Serialize)]
pub struct LiveSession {
    /// 来源名（与请求日志的 RequestLogSource 同一套字面量）
    pub source: String,
    /// 会话 id；来源库没有该列（老库 / 部分 CLI）时为空串，前端归并成「未标注会话」
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    pub parent_missing: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub recent_requests: Arc<Vec<lineage::TaskRequest>>,
    /// Up to three highest known positive per-request costs across the full
    /// session window, ordered by unrounded USD cost (ties keep row order).
    pub top_requests: Vec<lineage::TaskRequest>,
    /// Requests with retry_count > 0 in the full window; costs are counted once.
    /// Present for task-capable Codex/Claude sessions (including an explicit
    /// zero count); omitted for non-task lists and older IPC payloads.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_stats: Option<TaskRetryStats>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub insights: Option<insights::TaskInsights>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub task_models: Vec<TaskModel>,
    pub title: Option<String>,
    pub points: Arc<Vec<ContextPoint>>,
    /// 项目（能低成本拿到的来源才给）
    pub project: Option<String>,
    /// 最近一次请求的模型
    pub model_id: String,
    /// 会话内最早 / 最近一次请求时间（毫秒）
    pub started_at: i64,
    pub last_at: i64,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub cost_cny: f64,
    pub unpriced_requests: i64,
    /// 最近一次请求的 prompt 侧 token（≈ 当前上下文占用）
    pub context_last: i64,
    /// 会话内 prompt 侧峰值
    pub context_peak: i64,
    /// prompt 侧骤降次数（≡ 上下文被压缩 / 清空，口径见模块注释）
    pub compactions: i64,
    /// 会话内缓存命中率（分子缓存读，分母按来源口径）
    pub cache_hit_rate: Option<f64>,
    /// 会话内按输出加权的平均输出速度（tok/s；无有效样本 → None）
    pub speed_tps: Option<f64>,
    /// 首字延迟均值（仅计 > 0 的样本）
    pub avg_ttft_ms: Option<f64>,
    /// "running"（最近 3 分钟内有请求）| "idle"
    pub state: String,
    /// 模型上下文窗口（仅日志明确记录时给，否则 None）
    pub context_limit: Option<i64>,
}

/// 实时会话账本的一次取数结果
#[derive(Debug, Clone, Serialize)]
pub struct SessionFeed {
    pub sessions: Vec<LiveSession>,
    /// 完整顺序；启用增量时 sessions 只含调用方缺少的版本。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub versions: Option<Vec<String>>,
    pub include_tasks: bool,
    /// 查询失败的来源（库损坏 / 权限），前端弱提示「数据可能不完整」
    pub failed_sources: Vec<String>,
    /// 取数时刻（前端显示"刷新于 HH:mm:ss"）
    pub generated_at: i64,
    /// 本次生效的窗口小时数（夹取后的真实值）
    pub window_hours: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day_start: Option<i64>,
}

/// 上下文曲线上的一个点（一次请求）
#[derive(Debug, Clone, Serialize)]
pub struct ContextPoint {
    pub ts: i64,
    /// 这一轮模型看到的上下文（prompt 侧 token）
    pub prompt_tokens: i64,
    pub output_tokens: i64,
    /// 这一轮的缓存读占比（0~1；分母同上，无有效分母 → None）
    pub cache_ratio: Option<f64>,
    pub model_id: String,
}

// The ledger and tool evidence must start at the same local calendar boundary.
fn session_start(now: i64, hours: i64, today: bool) -> i64 {
    if today {
        crate::local_day::local_day_start(now)
    } else {
        now.saturating_sub(hours * 3_600_000)
    }
}

/// 当前时刻（毫秒）
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 窗口小时数夹取（0 / 负数 / 缺省 → 6 小时；上下界夹到 1~72）
fn clamp_window(hours: Option<i64>) -> i64 {
    hours
        .filter(|h| *h > 0)
        .unwrap_or(DEFAULT_WINDOW_HOURS)
        .clamp(MIN_WINDOW_HOURS, MAX_WINDOW_HOURS)
}

/// prompt 侧 token 的口径本体（included / separate 两种来源分开处理）。
///
/// 共用实现在 agenthud-core，桌面与只读 CLI 共用同一份口径；`prompt_tokens`
/// 和单测直接调用它。
pub(crate) fn prompt_tokens_of(
    source: &str,
    input_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
) -> i64 {
    agenthud_core::usage::prompt_tokens_of(
        source,
        input_tokens,
        cache_read_tokens,
        cache_write_tokens,
    )
}

/// 一次请求的 prompt 侧 token（≈ 本轮上下文占用）
pub(crate) fn prompt_tokens(row: &RequestLogRow) -> i64 {
    prompt_tokens_of(
        &row.source,
        row.input_tokens,
        row.cache_read_tokens,
        row.cache_write_tokens,
    )
}

/// 压缩判定：比上一轮低 45% 以上，且上一轮已经不小（≥ 10k）。
/// 只对完整序列计算，抽样用于绘图。
fn is_compaction(previous: i64, current: i64) -> bool {
    previous >= COMPACT_MIN_TOKENS
        && (current as f64) < previous as f64 * (1.0 - COMPACT_DROP_RATIO)
}

/// 单行的缓存读占比（分母按来源口径；分母为 0 → None）
fn cache_ratio_of(row: &RequestLogRow) -> Option<f64> {
    let denominator = prompt_tokens(row);
    (denominator > 0).then(|| row.cache_read_tokens.max(0) as f64 / denominator as f64)
}

/// 会话聚合的中间态
#[derive(Default)]
struct Agg {
    project: Option<String>,
    model_id: String,
    started_at: i64,
    last_at: i64,
    requests: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
    cost_usd: f64,
    unpriced_requests: i64,
    context_last: i64,
    context_peak: i64,
    compactions: i64,
    speed_weighted: f64,
    speed_output: i64,
    ttft_sum: f64,
    ttft_count: i64,
}

// 一轮刷新共享查价结果（含未定价模型），下次刷新重新读取价格配置。
struct SessionPrices<'a> {
    prices: &'a BTreeMap<String, ModelPrice>,
    resolved: HashMap<String, Option<&'a ModelPrice>>,
}

impl<'a> SessionPrices<'a> {
    fn new(prices: &'a BTreeMap<String, ModelPrice>) -> Self {
        Self { prices, resolved: HashMap::new() }
    }

    fn cost(&mut self, row: &RequestLogRow) -> Option<(f64, crate::pricing::PriceCostParts)> {
        let price = match self.resolved.get(&row.model_id) {
            Some(price) => *price,
            None => {
                let price = crate::pricing::lookup_model_price(self.prices, &row.model_id);
                self.resolved.insert(row.model_id.clone(), price);
                price
            }
        }?;
        Some(crate::pricing::price_cost_and_parts(
            crate::pricing::source_is_separate(&row.source),
            price,
            row.input_tokens,
            row.output_tokens,
            row.cache_read_tokens,
            row.cache_write_tokens,
            row.total_tokens,
        ))
    }
}

/// 把一个会话的行（已按时间正序）压成一行账本
fn aggregate(
    source: &str,
    session_id: &str,
    rows: &[RequestLogRow],
    pricing: &mut SessionPrices<'_>,
    fx: f64,
    now: i64,
    background: &std::collections::HashSet<String>,
    include_tasks: bool,
    include_points: bool,
) -> LiveSession {
    let task = include_tasks && matches!(source, "codex" | "claude") && !session_id.is_empty();
    let mut models = BTreeMap::new();
    let mut agg = Agg {
        started_at: rows.first().map(|row| row.started_at).unwrap_or(now),
        ..Agg::default()
    };
    let mut points = Vec::new();
    let mut previous_prompt: Option<i64> = None;
    let recent_start = rows.len().saturating_sub(lineage::RECENT_LIMIT);
    let mut recent_requests = if task {
        Vec::with_capacity(rows.len().min(lineage::RECENT_LIMIT))
    } else {
        Vec::new()
    };
    let mut top_requests = Vec::with_capacity(if task { lineage::TOP_LIMIT } else { 0 });
    let mut retry_stats = TaskRetryStats::default();
    let mut insights = task.then(insights::TaskInsights::default);
    let mut previous = None;
    for (index, row) in rows.iter().enumerate() {
        let prompt = prompt_tokens(row);
        agg.requests += 1;
        agg.input_tokens += prompt;
        agg.output_tokens += row.output_tokens.max(0);
        agg.cache_read_tokens += row.cache_read_tokens.max(0);
        agg.cache_write_tokens += row.cache_write_tokens.max(0);
        // Legacy OpenCode and MiniMax import rows omit cache writes from total.
        let tokens = agenthud_core::usage::total_tokens_of(
            source,
            prompt,
            row.output_tokens,
            row.total_tokens,
        );
        agg.total_tokens += tokens;
        let priced = pricing.cost(row);
        let (cost, parts) = match priced {
            Some((total, parts)) => (Some(total), Some(parts)),
            None => (None, None),
        };
        let unpriced = i64::from(tokens > 0 && cost.is_none());
        let cost_usd = cost.unwrap_or_default();
        if let Some(stats) = &mut insights {
            if row.status.as_deref() == Some("error") {
                stats.failures += 1;
                stats.failed_usd += cost_usd;
                stats.failed_cny = stats.failed_usd * fx;
                stats.unpriced_failures += i64::from(cost.is_none());
                stats.last_failure = Some(lineage::task_request(row, prompt, cost, fx, None));
            }
        }
        if task && row.retry_count > 0 {
            retry_stats.requests += 1;
            retry_stats.retries += row.retry_count.max(0);
            retry_stats.cost_usd += cost_usd;
            retry_stats.unpriced_requests += unpriced;
        }
        if task && index >= recent_start {
            recent_requests.push(lineage::task_request(row, prompt, cost, fx, None));
        }
        if task {
            if let Some(usd) = cost {
                if usd.is_finite()
                    && usd > 0.0
                    && (usd * fx).is_finite()
                    && (top_requests.len() < lineage::TOP_LIMIT
                        || top_requests
                            .last()
                            .map_or(true, |(worst, _, _)| usd > *worst))
                {
                    let breakdown = parts.map(|parts| TaskCostBreakdown::from_parts(parts, fx));
                    top_requests.push((
                        usd,
                        index,
                        lineage::task_request(row, prompt, Some(usd), fx, breakdown),
                    ));
                    top_requests.sort_by(|a, b| {
                        b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1))
                    });
                    top_requests.truncate(lineage::TOP_LIMIT);
                }
            }
        }
        agg.unpriced_requests += unpriced;
        agg.cost_usd += cost_usd;
        if task {
            let model = models
                .entry(row.model_id.as_str())
                .or_insert_with(|| TaskModel {
                    model_id: row.model_id.clone(),
                    ..Default::default()
                });
            model.requests += 1;
            model.total_tokens += tokens;
            model.cost_usd += cost_usd;
            model.cost_cny = model.cost_usd * fx;
            model.unpriced_requests += unpriced;
            model.retries += row.retry_count.max(0);
            if let Some(parts) = parts {
                model
                    .cost_breakdown
                    .get_or_insert_with(TaskCostBreakdown::default)
                    .add(parts);
            }
        }
        agg.last_at = agg.last_at.max(row.started_at);
        // Background title generation counts towards cost, never context.
        if background.contains(&row.row_key) {
            continue;
        }
        if !row.model_id.is_empty() {
            agg.model_id.clone_from(&row.model_id);
        }
        if let Some(project) = row.project.as_deref().filter(|p| !p.is_empty()) {
            agg.project = Some(project.to_string());
        }
        // 上下文水位：正序遍历，最后一行即"当前"。失败 / 中断行（prompt 侧
        // 为 0，Claude 的 error 行、ZCode 的 cancelled 行等）不参与水位与压缩
        // 判定——否则一次失败会被误读成"水位骤降 = 一次压缩"；请求数与
        // token 累计不受影响
        if prompt > 0 {
            if let Some(stats) = &mut insights {
                if let Some((prior, prior_prompt, prior_cost)) = previous {
                    stats.compare_models((prior, prior_prompt, prior_cost), (row, prompt, cost), fx);
                }
                previous = Some((row, prompt, cost));
            }
            if include_points || task {
                points.push(ContextPoint {
                    ts: row.started_at,
                    prompt_tokens: prompt,
                    output_tokens: row.output_tokens.max(0),
                    cache_ratio: cache_ratio_of(row),
                    model_id: if include_points { row.model_id.clone() } else { String::new() },
                });
            }
            agg.context_last = prompt;
            agg.context_peak = agg.context_peak.max(prompt);
            if let Some(previous) = previous_prompt {
                if is_compaction(previous, prompt) {
                    agg.compactions += 1;
                }
            }
            previous_prompt = Some(prompt);
        }
        // 速度只统计有输出且有速度样本的行，按输出量加权（长回答权重更高）
        if let Some(speed) = row.speed_tps.filter(|s| s.is_finite() && *s > 0.0) {
            if row.output_tokens > 0 {
                let weight = row.output_tokens as f64;
                agg.speed_weighted += speed * weight;
                agg.speed_output += row.output_tokens;
            }
        }
        if let Some(ttft) = row.ttft_ms.filter(|t| t.is_finite() && *t > 0.0) {
            agg.ttft_sum += ttft;
            agg.ttft_count += 1;
        }
    }
    let hit_denominator = agg.input_tokens;
    for model in models.values_mut() {
        if let Some(breakdown) = model.cost_breakdown.as_mut() {
            breakdown.apply_fx(fx);
        }
    }
    if let Some(stats) = &mut insights {
        stats.compare_phases(&points);
    }
    recent_requests.reverse();
    let retry_stats = if task {
        retry_stats.cost_cny = retry_stats.cost_usd * fx;
        Some(retry_stats)
    } else {
        None
    };
    let top_requests = top_requests
        .into_iter()
        .map(|(_, _, request)| request)
        .collect();
    LiveSession {
        source: source.to_string(),
        session_id: session_id.to_string(),
        project: agg.project,
        title: None,
        task_key: None,
        parent_session_id: None,
        parent_missing: false,
        recent_requests: Arc::new(recent_requests),
        top_requests,
        retry_stats,
        insights,
        task_models: models.into_values().collect(),
        points: Arc::new(if include_points { downsample(points, MAX_CONTEXT_POINTS) } else { Vec::new() }),
        context_limit: None,
        model_id: agg.model_id,
        started_at: agg.started_at,
        last_at: agg.last_at,
        requests: agg.requests,
        input_tokens: agg.input_tokens,
        output_tokens: agg.output_tokens,
        cache_read_tokens: agg.cache_read_tokens,
        cache_write_tokens: agg.cache_write_tokens,
        total_tokens: agg.total_tokens,
        cost_usd: agg.cost_usd,
        cost_cny: agg.cost_usd * fx,
        unpriced_requests: agg.unpriced_requests,
        context_last: agg.context_last,
        context_peak: agg.context_peak,
        compactions: agg.compactions,
        cache_hit_rate: (hit_denominator > 0)
            .then(|| agg.cache_read_tokens as f64 / hit_denominator as f64),
        speed_tps: (agg.speed_output > 0).then(|| agg.speed_weighted / agg.speed_output as f64),
        avg_ttft_ms: (agg.ttft_count > 0).then(|| agg.ttft_sum / agg.ttft_count as f64),
        state: activity_state(now, agg.last_at).into(),
    }
}

fn activity_state(now: i64, last_at: i64) -> &'static str {
    if now.saturating_sub(last_at) <= ACTIVE_WINDOW_MS { "running" } else { "idle" }
}

// Read only display names, never use the conversation body as a title.
pub(crate) fn codex_titles() -> HashMap<String, String> {
    read_codex_titles(None)
}

fn read_codex_titles(active: Option<&std::collections::HashSet<&str>>) -> HashMap<String, String> {
    use std::io::{BufRead, BufReader};
    let mut titles = HashMap::new();
    if let Ok(file) = std::fs::File::open(crate::codex::codex_home().join("session_index.jsonl")) {
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            if let (Some(id), Some(name)) = (v["id"].as_str(), v["thread_name"].as_str()) {
                if active.is_none_or(|ids| ids.contains(id)) && !name.trim().is_empty() {
                    titles.insert(id.to_owned(), name.trim().to_owned());
                }
            }
        }
    }
    titles
}

pub(crate) fn codex_paths(
    conn: &rusqlite::Connection,
    active: &std::collections::HashSet<&str>,
) -> rusqlite::Result<HashMap<String, Option<std::path::PathBuf>>> {
    lineage::indexed_paths(conn, "codex", active)
}

#[derive(Default)]
struct CodexIndex {
    contexts: HashMap<String, crate::codex_quota_analysis::QuotaContext>,
    paths: Option<lineage::IndexedPaths>,
}

fn codex_metadata(
    conn: &rusqlite::Connection,
    active: &std::collections::HashSet<&str>,
    tasks: bool,
) -> rusqlite::Result<CodexIndex> {
    // 任务谱系还需要没有 quota_context 的路径，不能提前以 NULL 过滤。
    let sql = if tasks {
        "SELECT path, quota_context FROM file_progress"
    } else {
        "SELECT path, quota_context FROM file_progress WHERE quota_context IS NOT NULL"
    };
    let mut stmt = conn.prepare(sql)?;
    let mut rows = stmt.query([])?;
    let mut index = CodexIndex { paths: tasks.then(HashMap::new), ..Default::default() };
    while let Some(row) = rows.next()? {
        let path = std::path::PathBuf::from(row.get::<_, String>(0)?);
        let id = crate::codex::session_id_from_filename(&path);
        if !active.contains(id.as_str()) {
            continue;
        }
        if let Some(paths) = &mut index.paths {
            if path.extension().is_some_and(|ext| ext == "jsonl") {
                lineage::record_path(paths, id.clone(), path);
            }
        }
        if let Some(json) = row.get::<_, Option<String>>(1)? {
            if let Ok((_, context)) = serde_json::from_str::<(u64, crate::codex_quota_analysis::QuotaContext)>(&json) {
                index.contexts.insert(id, context);
            }
        }
    }
    Ok(index)
}

fn exclude_codex_replays(rows: &mut Vec<RequestLogRow>, mut meta: crate::codex_quota_analysis::QuotaContext) {
    // 同一毫秒可重复多次，只扣除对应数量的正用量行。
    let mut repeats = HashMap::<i64, usize>::new();
    for ts in meta.repeated_usage.drain(..) {
        *repeats.entry(ts).or_default() += 1;
    }
    rows.retain(|row| {
        if meta.inherited_at(row.started_at) {
            return false;
        }
        if row.total_tokens > 0 {
            if let Some(n) = repeats.get_mut(&row.started_at).filter(|n| **n > 0) {
                *n -= 1;
                return false;
            }
        }
        true
    });
}

fn session_groups(
    conn: &rusqlite::Connection,
    source: &str,
    from: i64,
    now: i64,
    kimi: &mut HashMap<String, metadata::Info>,
) -> Result<HashMap<String, Vec<RequestLogRow>>, String> {
    let mut groups: HashMap<String, Vec<RequestLogRow>> = HashMap::new();
    // Kimi 别名需要读文件，等 SQLite 游标释放后再按原始顺序归并。
    let mut pending = Vec::new();
    visit_log_rows(conn, source, from, now, None, -1, |mut row| {
        if source == "kimi" {
            pending.push(row);
        } else {
            let id = row.session_id.take().unwrap_or_default();
            groups.entry(id).or_default().push(row);
        }
    })?;
    let mut aliases = HashMap::new();
    for mut row in pending {
        let id = row.session_id.take().unwrap_or_default();
        let canonical = aliases.entry(id.clone()).or_insert_with(|| {
            let (key, info) = metadata::kimi_info(&id);
            kimi.insert(key.clone(), info);
            key
        });
        groups.entry(canonical.clone()).or_default().push(row);
    }
    Ok(groups)
}

enum Group {
    Rows(Vec<RequestLogRow>),
    Cached(Box<LiveSession>),
}

/// 实时会话账本的同步实现：近 window 小时内出现过的会话，按最近活动倒序。
///
/// 单个会话的累计值覆盖**整个查询窗口**（不是只算活跃那几分钟），否则一个
/// 跑了 3 小时、1 分钟前还在请求的会话会被算成"只有 1 分钟的量"。
pub fn collect_live_sessions(
    window_hours: Option<i64>,
    include_tasks: bool,
    today: bool,
    include_points: bool,
) -> Result<SessionFeed, String> {
    let now = now_ms();
    let hours = clamp_window(window_hours);
    let from = session_start(now, hours, today);
    let pricing = crate::load_pricing().unwrap_or_default();
    let mut prices = SessionPrices::new(&pricing.usd);
    let fx = crate::load_fx_rate();

    let mut cache = aggregate_cache::Round::begin(
        &pricing.usd, fx, hours, include_tasks, include_points, today,
    );
    let mut sessions = Vec::new();
    let mut failed_sources: Vec<String> = Vec::new();
    // 每个来源聚合完成后立即释放其明细，只保留跨来源的会话结果。
    for source in SOURCES {
        if let Some(import) = crate::request_logs::import_fn_for_source(source) {
            if let Err(error) = import() {
                eprintln!("[agenthud-session-inspect] {source}: {error}");
            }
        }
        let mut kimi = HashMap::new();
        let watched = !today && matches!(source, "codex" | "claude");
        let path = watched.then(|| crate::request_logs::source_db_path(source).ok()).flatten();
        let previous = cache.watches.remove(source);
        let result = (|| -> Result<_, String> {
            if let (Some(old), Some(path)) = (previous, path.as_deref()) {
                if old.reusable(path, from, now) {
                    if let Some(values) = cache.restore(source, now) {
                        let groups = values.into_iter().map(|(id, v)| (id, Group::Cached(Box::new(v)))).collect();
                        return Ok(Some((old.db, groups, Some(old.probe), old.earliest)));
                    }
                }
            }
            let file = path.as_deref().and_then(watch::identity);
            let Some(conn) = open_source(source)? else { return Ok(None) };
            let probe = file.and_then(|f| watch::Probe::start(&conn, f, from, now));
            let groups = session_groups(&conn, source, from, now, &mut kimi)?;
            // Rows arrive in descending timestamp order, before replay filtering.
            let earliest = groups.values().filter_map(|g| g.last()).map(|r| r.started_at).min().unwrap_or(i64::MAX);
            let groups = groups.into_iter().map(|(id, rows)| (id, Group::Rows(rows))).collect();
            Ok(Some((conn, groups, probe, earliest)))
        })();
        let (conn, groups, probe, earliest): (_, HashMap<String, Group>, _, _) = match result {
            Ok(Some(pair)) => pair,
            Ok(None) => continue,
            Err(error) => {
                eprintln!("[agenthud-session-inspect] 来源 {source} 会话查询失败，已跳过: {error}");
                failed_sources.push(source.to_string());
                continue;
            }
        };
        let count = groups.len();
        if count == 0 && probe.is_none() { continue; }
        let (mut titles, mut index) = if source == "codex" && count > 0 {
            let active = groups.keys().map(String::as_str).collect();
            let index = codex_metadata(&conn, &active, include_tasks).unwrap_or_else(|_| {
                failed_sources.push(source.to_string());
                CodexIndex::default()
            });
            (read_codex_titles(Some(&active)), index)
        } else {
            Default::default()
        };
        let start = sessions.len();
        let mut meta = metadata::Metadata::load(&conn, source, from, now);
        meta.kimi = kimi;
        for (session_id, group) in groups {
            let title = titles.remove(&session_id);
            let context = index.contexts.remove(&session_id);
            let limit = context.as_ref().and_then(|m| m.context_window);
            let mut session = match group {
                Group::Cached(value) => *value,
                Group::Rows(mut rows) => {
                    rows.sort_by_key(|row| row.started_at);
                    if let Some(meta) = context {
                        exclude_codex_replays(&mut rows, meta);
                    }
                    if rows.is_empty() {
                        continue;
                    }
                    cache.get_or_compute(
                        source, &session_id, rows, &meta.background, now,
                        |rows| aggregate(
                            source, &session_id, rows, &mut prices, fx, now, &meta.background,
                            include_tasks, include_points,
                        ),
                    )
                }
            };
            let info = meta.info(source, &session_id, &session.model_id);
            session.title = title.or(info.title);
            session.project = session.project.or(info.project);
            session.context_limit = limit.or(info.limit);
            sessions.push(session);
        }
        if include_tasks && sessions.len() > start {
            lineage::attach(&mut sessions[start..], &conn, source, index.paths);
        }
        if let (Some(probe), Some(path)) = (probe, path) {
            if !failed_sources.iter().any(|s| s == source) && cache.complete(source, count)
                && probe.valid(&conn, &path)
            {
                cache.watches.insert(source.to_owned(), watch::Watch { db: conn, probe, earliest });
            }
        }
    }
    cache.finish(pricing.usd);
    // 最近活动在前；同毫秒按来源 / 会话 id 稳定排序，避免每拍顺序抖动
    sessions.sort_by(|a, b| {
        b.last_at
            .cmp(&a.last_at)
            .then_with(|| a.source.cmp(&b.source))
            .then_with(|| a.session_id.cmp(&b.session_id))
    });

    Ok(SessionFeed {
        sessions,
        versions: None,
        include_tasks,
        failed_sources,
        generated_at: now,
        window_hours: hours,
        day_start: today.then_some(from),
    })
}

/// 等距抽样（保首尾），用于超长会话的水位曲线
fn downsample(points: Vec<ContextPoint>, target: usize) -> Vec<ContextPoint> {
    if target < 2 || points.len() <= target {
        return points;
    }
    let step = points.len() as f64 / (target as f64 - 1.0);
    let last_index = points.len() - 1;
    let mut out = Vec::with_capacity(target);
    for index in 0..target - 1 {
        let source_index = ((index as f64 * step) as usize).min(last_index);
        out.push(points[source_index].clone());
    }
    out.push(points[last_index].clone());
    out
}

// ===== Tauri 命令（async 包装）=====
// 取数 = 多库 SQLite 只读查询（与请求日志页同量级），同步命令会跑在主线程
// 冻结托盘事件，统一 async + spawn_blocking 卸载到阻塞线程池。

impl SessionFeed {
    // 补齐最新标题、谱系和状态后计算版本，
    // 客户端按完整版本顺序重建列表，自然覆盖删除、重排和窗口过期。
    fn delta(mut self, known: Vec<String>) -> Result<Self, String> {
        use sha2::{Digest, Sha256};
        let known: std::collections::HashSet<_> = known.into_iter().collect();
        let mut versions = Vec::with_capacity(self.sessions.len());
        let mut changes = Vec::new();
        let mut buffer = Vec::new();
        for session in self.sessions {
            buffer.clear();
            serde_json::to_writer(&mut buffer, &session).map_err(|err| err.to_string())?;
            let version = format!("{:x}", Sha256::digest(&buffer));
            if !known.contains(&version) {
                changes.push(session);
            }
            versions.push(version);
        }
        self.sessions = changes;
        self.versions = Some(versions);
        Ok(self)
    }
}

/// 实时会话账本（近 `window_hours` 小时，缺省 6 小时）
#[tauri::command]
pub async fn get_live_sessions(
    window_hours: Option<i64>,
    include_tasks: Option<bool>,
    today: Option<bool>,
    include_points: Option<bool>,
    known_versions: Option<Vec<String>>,
) -> Result<SessionFeed, String> {
    let scope = refresh::Scope {
        hours: clamp_window(window_hours),
        tasks: include_tasks.unwrap_or(false),
        today: today.unwrap_or(false),
        points: include_points.unwrap_or(true),
    };
    let feed = refresh::load(scope).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let feed = Arc::unwrap_or_clone(feed);
        match known_versions {
            Some(known) => feed.delta(known),
            None => Ok(feed),
        }
    })
    .await
    .map_err(|e| format!("实时会话任务失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn aggregate(
        source: &str,
        session_id: &str,
        rows: &[RequestLogRow],
        pricing: &BTreeMap<String, ModelPrice>,
        fx: f64,
        now: i64,
        background: &std::collections::HashSet<String>,
        include_tasks: bool,
        include_points: bool,
    ) -> LiveSession {
        super::aggregate(source, session_id, rows, &mut SessionPrices::new(pricing), fx, now,
            background, include_tasks, include_points)
    }

    #[test]
    fn session_scan_matches_full_logs_with_ties_and_missing_ids() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage(started_at INTEGER, model_id TEXT, provider_id TEXT,
             input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER,
             cache_creation_input_tokens INTEGER, computed_total_tokens INTEGER,
             reasoning_tokens INTEGER, session_id TEXT);
             INSERT INTO model_usage VALUES
             (9,'m','p',1,2,0,0,3,0,'s'),(10,'a','p',1,2,0,0,3,0,'s'),
             (10,'b','p',2,3,0,0,5,0,'s'),(11,'m','p',1,2,0,0,3,0,NULL),
             (12,'m','p',1,2,0,0,3,0,''),(13,'m','p',1,2,0,0,3,0,'s');",
        ).unwrap();
        let (_, logs) = crate::request_logs::query_source_at(&conn, "codex", 10, 13, None, -1).unwrap();
        let groups = session_groups(&conn, "codex", 10, 13, &mut HashMap::new()).unwrap();
        assert_eq!(groups.len(), 2);
        for id in ["s", ""] {
            let expected: Vec<_> = logs.iter()
                .filter(|r| r.session_id.as_deref().unwrap_or_default() == id)
                .map(|r| &r.row_key)
                .collect();
            assert_eq!(expected.len(), 2);
            assert_eq!(groups[id].iter().map(|r| &r.row_key).collect::<Vec<_>>(), expected);
        }
        conn.execute("UPDATE model_usage SET session_id = x'ff' WHERE started_at = 10", []).unwrap();
        assert!(session_groups(&conn, "codex", 10, 13, &mut HashMap::new()).is_err());
    }

    #[test]
    fn daily_window_uses_calendar_midnight_and_preserves_rolling_windows() {
        for now in [1_773_002_400_000, 1_793_520_000_000, 1_798_000_000_000] {
            let start = crate::local_day::local_day_start(now);
            assert_eq!(session_start(now, 6, true), start);
            assert_eq!(session_start(start, 72, true), start);
            assert!(session_start(start - 1, 24, true) < start);
            assert_eq!(session_start(now, 6, false), now - 6 * 3_600_000);
        }
    }

    /// included 源（input 已含缓存读）：prompt = input + cache_write
    #[test]
    fn prompt_tokens_included_source() {
        assert_eq!(prompt_tokens_of("zcode", 1_000, 600, 100), 1_100);
        assert_eq!(prompt_tokens_of("codex", 1_000, 0, 0), 1_000);
    }

    /// separate 源（claude / kimi）：input 不含缓存读写，三项相加
    #[test]
    fn prompt_tokens_separate_source() {
        assert_eq!(prompt_tokens_of("claude", 400, 600, 100), 1_100);
        assert_eq!(prompt_tokens_of("kimi", 0, 900, 0), 900);
    }

    /// 脏数据（负值）按 0 计，不把水位算成负数
    #[test]
    fn prompt_tokens_clamps_negative() {
        assert_eq!(prompt_tokens_of("zcode", -5, -1, -2), 0);
        assert_eq!(prompt_tokens_of("claude", -5, 30, -2), 30);
    }

    /// 压缩判定：较上一轮降 45% 以上且上一轮 ≥ 10k 才算
    #[test]
    fn compaction_threshold() {
        assert!(is_compaction(100_000, 40_000));
        assert!(is_compaction(10_000, 1_000));
        // 只掉 40%：正常波动，不算压缩
        assert!(!is_compaction(100_000, 60_000));
        // 上一轮太小：换会话 / 首轮都会掉，不当作压缩
        assert!(!is_compaction(9_999, 100));
        assert!(!is_compaction(0, 0));
    }

    /// 超长会话等距抽样：保首尾、按目标条数收敛
    #[test]
    fn downsample_keeps_ends() {
        let points: Vec<ContextPoint> = (0..1_000)
            .map(|index| ContextPoint {
                ts: index,
                prompt_tokens: index,
                output_tokens: 1,
                cache_ratio: None,
                model_id: "m".to_string(),
            })
            .collect();
        let sampled = downsample(points, 100);
        assert_eq!(sampled.len(), 100);
        assert_eq!(sampled.first().unwrap().ts, 0);
        assert_eq!(sampled.last().unwrap().ts, 999);
    }

    /// 测试用构造一行请求日志（token 各列按 separate / included 口径填）
    pub(super) fn make_session_row(
        source: &str,
        started_at: i64,
        input_tokens: i64,
        cache_read_tokens: i64,
        cache_write_tokens: i64,
        output_tokens: i64,
    ) -> RequestLogRow {
        RequestLogRow {
            source: source.to_string(),
            started_at,
            model_id: "claude-sonnet".to_string(),
            provider_id: "p".to_string(),
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            reasoning_tokens: 0,
            total_tokens: input_tokens + output_tokens,
            cost_usd: 0.0,
            cost_cny: 0.0,
            session_id: Some("s-1".to_string()),
            project: None,
            duration_ms: None,
            ttft_ms: None,
            speed_tps: None,
            speed_quality: None,
            first_token_estimated_tps: None,
            device: None,
            row_key: format!("{source}|{started_at}"),
            status: None,
            error_code: None,
            retry_count: 0,
            timing_estimated: false,
            service_tier: None,
        }
    }

    #[test]
    fn active_index_preserves_missing_context_and_ambiguous_paths() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(r#"CREATE TABLE file_progress(path TEXT, quota_context TEXT);
            INSERT INTO file_progress VALUES
              ('old.jsonl','[1,{"context_window":10}]'),
              ('a.jsonl','[2,{"context_window":20}]'),
              ('other/a.jsonl',NULL), ('b.jsonl',NULL),
              ('c.jsonl','malformed'), ('d.txt','[3,{}]');"#).unwrap();
        conn.execute_batch(r#"WITH RECURSIVE seq(n) AS (
            SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<10000
        ) INSERT INTO file_progress SELECT n||'.jsonl','[0,{"context_window":42}]' FROM seq;"#).unwrap();
        let active = std::collections::HashSet::from(["a", "b", "c", "d"]);
        for tasks in [false, true] {
            let index = codex_metadata(&conn, &active, tasks).unwrap();
            assert_eq!(index.contexts.len(), 2);
            assert_eq!(index.contexts["a"].context_window, Some(20));
            assert_eq!(index.paths.is_some(), tasks);
            if let Some(paths) = index.paths {
                assert_eq!(paths, codex_paths(&conn, &active).unwrap());
                assert_eq!(paths["a"], None);
                assert!(paths["b"].is_some());
            }
        }
    }

    #[test]
    fn repeated_usage_counts_only_positive_non_inherited_rows() {
        let meta = serde_json::from_str(r#"{"forked_at":2,"repeated_usage":[2,2,1,3]}"#).unwrap();
        let mut rows = [(1, 1), (2, 0), (2, 2), (2, 3), (2, 4), (3, 0), (4, 5)]
            .into_iter().map(|(ts, n)| make_session_row("codex", ts, n, 0, 0, 0)).collect();
        exclude_codex_replays(&mut rows, meta);
        assert_eq!(rows.iter().map(|row| row.input_tokens).collect::<Vec<_>>(), [0, 4, 0, 5]);
    }

    #[test]
    fn cached_prices_preserve_source_rules_and_negative_hits() {
        let mut prices = BTreeMap::from([("claude-sonnet".into(), ModelPrice {
            input: 2.0, output: 10.0, cache_read: 0.1, ..Default::default()
        })]);
        let mut cache = SessionPrices::new(&prices);
        for source in ["codex", "claude", "kimi"] {
            let mut row = make_session_row(source, 1, 100, 40, 5, 20);
            for model in ["Claude-Sonnet", "unknown", "Claude-Sonnet"] {
                row.model_id = model.into();
                let expected = crate::priced_cost_parts_for_source(&row, &prices, source);
                assert_eq!(cache.cost(&row).map(|v| v.0), expected.map(|v| v.0));
            }
        }
        assert_eq!(cache.resolved.len(), 2);
        assert!(cache.resolved["unknown"].is_none());
        prices.insert("unknown".into(), ModelPrice::default());
        let mut row = make_session_row("codex", 1, 100, 0, 0, 1);
        row.model_id = "unknown".into();
        assert_eq!(SessionPrices::new(&prices).cost(&row).unwrap().0, 0.0);
    }

    #[test]
    fn task_requests_keep_latest_rows_even_when_context_is_empty() {
        let mut rows: Vec<_> = (1..=101)
            .map(|ts| make_session_row("claude", ts, 2, 3, 4, 5))
            .collect();
        rows.push(make_session_row("claude", 102, 0, 0, 0, 0));
        let session = aggregate(
            "claude",
            "demo",
            &rows,
            &BTreeMap::new(),
            7.0,
            1_000,
            &Default::default(),
            true, true,
        );
        let requests = serde_json::to_value(&session.recent_requests).unwrap();
        assert_eq!(requests.as_array().unwrap().len(), 100);
        assert_eq!(requests[0]["ts"], 102);
        assert_eq!(requests[1]["input"], 9);
        assert_eq!(requests[99]["ts"], 3);
        let session_json = serde_json::to_value(&session).unwrap();
        assert_eq!(session_json["top_requests"], serde_json::json!([]));
        assert_eq!(session_json["retry_stats"]["requests"], 0);
        assert_eq!(session_json["retry_stats"]["retries"], 0);
    }

    #[test]
    fn recent_task_requests_reuse_row_cost_cache_retry_and_invalid_rows() {
        let mut rows: Vec<_> = (1..=102)
            .map(|ts| make_session_row("codex", ts, 1000, 800, 100, 200))
            .collect();
        let prices = BTreeMap::from([
            (
                "claude-sonnet".into(),
                ModelPrice {
                    input: 2.0,
                    output: 10.0,
                    cache_read: 0.5,
                    cache_write: None,
                },
            ),
            ("free".into(), ModelPrice::default()),
            (
                "tiny".into(),
                ModelPrice {
                    input: 1.0,
                    ..Default::default()
                },
            ),
        ]);
        rows[101].retry_count = 4;
        rows[101].status = Some("completed".into());
        rows[100].model_id = "free".into();
        rows[100].status = Some("error".into());
        rows[99].model_id = "unknown".into();
        rows[99].retry_count = 2;
        rows[99].status = Some("error".into());
        rows[98].model_id = "missing-zero".into();
        rows[98].input_tokens = 0;
        rows[98].cache_read_tokens = 0;
        rows[98].cache_write_tokens = 0;
        rows[98].output_tokens = 0;
        rows[98].total_tokens = 0;
        rows[98].retry_count = 1;
        rows[98].status = Some("error".into());
        rows[97].model_id = "tiny".into();
        rows[97].input_tokens = 1;
        rows[97].cache_read_tokens = 0;
        rows[97].cache_write_tokens = 0;
        rows[97].output_tokens = 0;
        rows[97].total_tokens = 1;
        rows[2].status = Some("cancelled".into());
        let session = aggregate(
            "codex",
            "demo",
            &rows,
            &prices,
            7.5,
            1_000,
            &Default::default(),
            true, true,
        );
        let requests = serde_json::to_value(&session.recent_requests).unwrap();
        let requests = requests.as_array().expect("recent requests array");
        assert_eq!(requests.len(), 100);
        assert_eq!(requests[0]["ts"], 102);
        assert_eq!(requests[0]["input"], 1100, "cache read is already in the input");
        assert_eq!(requests[0]["output"], 200);
        assert_eq!(requests[0]["cache_read"], 800);
        assert_eq!(requests[0]["retry_count"], 4);
        assert_eq!(requests[0]["status"], "completed");
        close(requests[0]["cost_usd"].as_f64().unwrap(), 0.0028);
        close(requests[0]["cost_cny"].as_f64().unwrap(), 0.0028 * 7.5);

        assert_eq!(requests[1]["ts"], 101);
        assert_eq!(requests[1]["cost_usd"].as_f64(), Some(0.0));
        assert_eq!(requests[1]["cost_cny"].as_f64(), Some(0.0));
        assert_eq!(requests[1]["retry_count"], 0);

        assert_eq!(requests[2]["ts"], 100);
        assert!(requests[2]["cost_usd"].is_null());
        assert!(requests[2]["cost_cny"].is_null());
        assert_eq!(requests[2]["cache_read"], 800);
        assert_eq!(requests[2]["retry_count"], 2);

        assert_eq!(requests[3]["ts"], 99);
        assert_eq!(requests[3]["input"], 0);
        assert_eq!(requests[3]["cache_read"], 0);
        assert_eq!(requests[3]["retry_count"], 1);
        assert!(requests[3]["cost_usd"].is_null());
        assert_eq!(requests[3]["status"], "error");
        assert_eq!(session.unpriced_requests, 1, "zero-token failures stay unpriced=0");

        assert_eq!(requests[4]["ts"], 98);
        close(requests[4]["cost_usd"].as_f64().unwrap(), 0.000001);
        close(requests[4]["cost_cny"].as_f64().unwrap(), 0.0000075);
        assert_eq!(requests[99]["ts"], 3);
        assert_eq!(requests[99]["status"], "cancelled");
        assert!(requests.iter().all(|row| row.get("cost_breakdown").is_none()));

        assert_eq!(session.requests, 102);
        assert_eq!(session.recent_requests.len(), 100);
        close(session.cost_usd, 98.0 * 0.0028 + 0.000001);
    }

    #[test]
    fn insights_use_full_ledger_without_double_counting_retries_or_background_context() {
        let prices = BTreeMap::from([("claude-sonnet".into(), ModelPrice {
            output: 10.0, ..Default::default()
        })]);
        let mut rows: Vec<_> = (1..=605)
            .map(|ts| make_session_row("codex", ts, 100, 50, 0, 10)).collect();
        rows[0].status = Some("error".into());
        rows[0].retry_count = 5;
        rows[1].model_id = "missing".into();
        rows[1].status = Some("error".into());
        rows[2].status = Some("cancelled".into());
        rows[3].input_tokens = 999_999;
        rows[3].model_id = "background".into();
        let background = std::collections::HashSet::from([rows[3].row_key.clone()]);
        let run = |task| aggregate("codex", "s", &rows, &prices, 7.0, 1_000, &background, task, true);
        let compact = |task| aggregate("codex", "s", &rows, &prices, 7.0, 1_000, &background, task, false);
        for mode in [false, true] {
            let mut full = run(mode);
            Arc::make_mut(&mut full.points).clear();
            assert_eq!(serde_json::to_value(full).unwrap(), serde_json::to_value(compact(mode)).unwrap());
        }
        let normal = run(false);
        assert!(normal.insights.is_none());
        let task = run(true);
        assert_eq!(normal.cost_usd, task.cost_usd);
        assert_eq!(task.points.len(), MAX_CONTEXT_POINTS);
        assert_eq!(task.recent_requests.len(), 100);
        let stats = task.insights.unwrap();
        assert_eq!((stats.failures, stats.unpriced_failures), (2, 1));
        close(stats.failed_usd, 0.0001);
        close(stats.failed_cny, 0.0007);
        assert_eq!(stats.switches, 2);
        let json = serde_json::to_value(stats).unwrap();
        assert_eq!(json["last_failure"]["ts"], 2);
        assert_eq!(json["last_switch"][1]["ts"], 3);
        assert_eq!(json["phases"][0]["samples"], 302);
        assert_eq!(json["phases"][0]["mean_prompt"], 100.0);
    }

    #[test]
    fn insights_compare_equal_halves_and_weight_cache_by_prompt() {
        let mut rows = vec![];
        for (i, (input, cache)) in [(100,100), (300,0), (1000,1000), (200,50), (200,250)]
            .into_iter().enumerate() {
            rows.push(make_session_row("codex", i as i64 + 1, input, cache, 0, 0));
        }
        let run = |n| serde_json::to_value(aggregate("codex", "s", &rows[..n],
            &BTreeMap::new(), 7.0, 100, &Default::default(), true, true).insights).unwrap();
        assert!(run(3)["phases"].is_null());
        let data = run(5);
        assert_eq!(data["phases"][0]["cache_ratio"], 0.25);
        assert_eq!(data["phases"][1]["start"], 4);
        assert!(data["phases"][1]["cache_ratio"].is_null());
        assert_eq!(data["switches"], 0);
    }

    #[test]
    fn top_requests_cover_old_rows_raw_order_missing_prices_and_fx() {
        let mut rows: Vec<_> = (1..=104)
            .map(|ts| make_session_row("codex", ts, 0, 0, 0, 10))
            .collect();
        for (index, output) in [(0, 1090), (1, 1081), (2, 1080), (3, 1079)] {
            rows[index].output_tokens = output;
            rows[index].total_tokens = output;
        }
        rows[0].input_tokens = 950;
        rows[0].cache_read_tokens = 800;
        rows[0].cache_write_tokens = 50;
        rows[0].total_tokens = 950 + 1090;
        rows[99].model_id = "unknown".into();
        rows[99].output_tokens = 500_000;
        rows[99].total_tokens = 500_000;
        rows[100].model_id = "free".into();
        rows[100].output_tokens = 500_000;
        rows[100].total_tokens = 500_000;
        rows[101].model_id = "negative".into();
        rows[101].output_tokens = 1000;
        rows[101].total_tokens = 1000;
        rows[102].model_id = "nan".into();
        rows[102].output_tokens = 1000;
        rows[102].total_tokens = 1000;
        let prices = BTreeMap::from([
            (
                "claude-sonnet".into(),
                ModelPrice {
                    input: 2.0,
                    output: 10.0,
                    cache_read: 0.5,
                    cache_write: None,
                },
            ),
            ("free".into(), ModelPrice::default()),
            (
                "negative".into(),
                ModelPrice {
                    output: -10.0,
                    ..Default::default()
                },
            ),
            (
                "nan".into(),
                ModelPrice {
                    output: f64::NAN,
                    ..Default::default()
                },
            ),
        ]);
        let session = aggregate(
            "codex",
            "demo",
            &rows,
            &prices,
            7.5,
            1_000,
            &Default::default(),
            true, true,
        );
        let top = serde_json::to_value(&session.top_requests).unwrap();
        let top = top.as_array().expect("top requests array");
        assert_eq!(top.len(), 3);
        assert_eq!(
            top.iter().map(|row| row["ts"].as_i64().unwrap()).collect::<Vec<_>>(),
            [1, 2, 3],
            "raw cost order wins over equal displayed rounding; the 4th is out"
        );
        close(top[0]["cost_usd"].as_f64().unwrap(), 0.0116);
        close(top[1]["cost_usd"].as_f64().unwrap(), 0.01081);
        close(top[2]["cost_usd"].as_f64().unwrap(), 0.0108);
        close(top[0]["cost_cny"].as_f64().unwrap(), 0.0116 * 7.5);
        assert_eq!(top[0]["row_key"], "codex|1");
        assert_eq!(top[0]["model_id"], "claude-sonnet");
        let breakdown = &top[0]["cost_breakdown"];
        close(
            breakdown["non_cache_input"]["usd"].as_f64().unwrap(),
            100.0 * 2.0 / 1_000_000.0,
        );
        close(
            breakdown["cache_read"]["usd"].as_f64().unwrap(),
            800.0 * 0.5 / 1_000_000.0,
        );
        close(
            breakdown["cache_write"]["usd"].as_f64().unwrap(),
            50.0 * 2.0 / 1_000_000.0,
        );
        close(
            breakdown["output"]["usd"].as_f64().unwrap(),
            1090.0 * 10.0 / 1_000_000.0,
        );
        close(
            breakdown["non_cache_input"]["cny"].as_f64().unwrap(),
            100.0 * 2.0 / 1_000_000.0 * 7.5,
        );
        close(
            breakdown["cache_read"]["cny"].as_f64().unwrap(),
            800.0 * 0.5 / 1_000_000.0 * 7.5,
        );
        close(
            breakdown["cache_write"]["cny"].as_f64().unwrap(),
            50.0 * 2.0 / 1_000_000.0 * 7.5,
        );
        close(
            breakdown["output"]["cny"].as_f64().unwrap(),
            1090.0 * 10.0 / 1_000_000.0 * 7.5,
        );
        assert!(top.iter().all(|row| row.get("cost_breakdown").is_some()));
        assert!(top.iter().all(|row| !matches!(
            row["model_id"].as_str(),
            Some("unknown" | "free" | "negative" | "nan")
        )));
        let recent = serde_json::to_value(&session.recent_requests).unwrap();
        let recent = recent.as_array().unwrap();
        assert_eq!(recent.len(), 100);
        assert_eq!(recent[0]["ts"], 104);
        assert_eq!(recent[99]["ts"], 5, "the oldest top rows are outside recent 100");
        assert!(recent.iter().all(|row| row.get("cost_breakdown").is_none()));
        assert_eq!(session.unpriced_requests, 1);
        assert_eq!(session.requests, 104);
    }

    #[test]
    fn top_requests_keep_stable_row_order_for_equal_costs() {
        let rows: Vec<_> = (1..=4)
            .map(|ts| make_session_row("codex", ts, 0, 0, 0, 100))
            .collect();
        let prices = BTreeMap::from([(
            "claude-sonnet".into(),
            ModelPrice {
                output: 10.0,
                ..Default::default()
            },
        )]);
        let session = aggregate(
            "codex",
            "demo",
            &rows,
            &prices,
            7.0,
            1_000,
            &Default::default(),
            true, true,
        );
        let top = serde_json::to_value(&session.top_requests).unwrap();
        let top = top.as_array().unwrap();
        assert_eq!(top.len(), 3);
        assert_eq!(
            top.iter().map(|row| row["ts"].as_i64().unwrap()).collect::<Vec<_>>(),
            [1, 2, 3]
        );
        assert!(top.iter().all(|row| row["cost_usd"].as_f64() == Some(0.001)));
        assert!(top.iter().all(|row| {
            row["cost_breakdown"]["output"]["usd"].as_f64() == Some(0.001)
                && row["cost_breakdown"]["output"]["cny"].as_f64() == Some(0.007)
        }));
    }

    #[test]
    fn retry_stats_cover_full_window_once_with_zero_missing_tiny_and_fx() {
        let mut rows: Vec<_> = (1..=104)
            .map(|ts| make_session_row("codex", ts, 1000, 800, 100, 200))
            .collect();
        rows[0].retry_count = 3;
        rows[1].model_id = "unknown".into();
        rows[1].retry_count = 1;
        rows[2].model_id = "free".into();
        rows[2].retry_count = 2;
        rows[3].model_id = "tiny".into();
        rows[3].retry_count = 1;
        rows[3].input_tokens = 1;
        rows[3].cache_read_tokens = 0;
        rows[3].cache_write_tokens = 0;
        rows[3].output_tokens = 0;
        rows[3].total_tokens = 1;
        rows[99].retry_count = 4;
        rows[100].retry_count = 2;
        rows[101].retry_count = -1;
        let prices = BTreeMap::from([
            (
                "claude-sonnet".into(),
                ModelPrice {
                    input: 2.0,
                    output: 10.0,
                    cache_read: 0.5,
                    cache_write: None,
                },
            ),
            ("free".into(), ModelPrice::default()),
            (
                "tiny".into(),
                ModelPrice {
                    input: 1.0,
                    ..Default::default()
                },
            ),
        ]);
        let session = aggregate(
            "codex",
            "demo",
            &rows,
            &prices,
            7.5,
            10_000,
            &Default::default(),
            true, true,
        );
        assert_eq!(session.requests, 104);
        assert_eq!(session.recent_requests.len(), 100);
        assert_eq!(
            serde_json::to_value(&session.recent_requests).unwrap()[99]["ts"],
            5
        );
        let stats = session.retry_stats.as_ref().expect("task retry stats");
        assert_eq!(stats.requests, 6);
        assert_eq!(stats.retries, 13);
        assert_eq!(stats.unpriced_requests, 1);
        assert_eq!(session.unpriced_requests, 1);
        close(stats.cost_usd, 3.0 * 0.0028 + 0.000001);
        close(stats.cost_cny, (3.0 * 0.0028 + 0.000001) * 7.5);
        close(session.cost_usd, 101.0 * 0.0028 + 0.000001);
        let retry_json = serde_json::to_value(stats).unwrap();
        assert_eq!(retry_json["requests"], 6);
        assert_eq!(retry_json["retries"], 13);
        assert_eq!(retry_json["unpriced_requests"], 1);
        close(retry_json["cost_usd"].as_f64().unwrap(), 3.0 * 0.0028 + 0.000001);
        let non_task = aggregate(
            "codex",
            "demo",
            &rows,
            &prices,
            7.5,
            10_000,
            &Default::default(),
            false, true,
        );
        assert!(non_task.retry_stats.is_none());
        assert!(serde_json::to_value(&non_task).unwrap().get("retry_stats").is_none());
    }

    #[test]
    fn delta_preserves_order_and_detects_changes_without_new_requests() {
        let a = aggregate_rows("codex", vec![make_session_row("codex", 1, 100, 5, 0, 1)]);
        let mut b = a.clone();
        b.source = "claude".into();
        let feed = SessionFeed {
            sessions: vec![a, b], include_tasks: false, failed_sources: vec![],
            generated_at: 1, window_hours: 6, day_start: None, versions: None,
        };
        let first = feed.clone().delta(vec![]).unwrap();
        let mut versions = first.versions.clone().unwrap();
        assert_eq!(first.sessions.len(), 2);
        assert_ne!(versions[0], versions[1]);
        let mut next = feed;
        next.generated_at += 1;
        next.sessions.reverse();
        let unchanged = next.clone().delta(versions.clone()).unwrap();
        assert!(unchanged.sessions.is_empty());
        versions.reverse();
        assert_eq!(unchanged.versions.unwrap(), versions);
        next.sessions.pop();
        next.sessions[0].title = Some("updated".into());
        let changed = next.delta(versions).unwrap();
        assert_eq!(changed.sessions.len(), 1);
        assert_eq!(changed.versions.unwrap().len(), 1);
    }

    fn aggregate_rows(source: &str, rows: Vec<RequestLogRow>) -> LiveSession {
        let pricing = BTreeMap::new();
        aggregate(
            source,
            "s-1",
            &rows,
            &pricing,
            7.0,
            10_000,
            &Default::default(),
            false, true,
        )
    }

    fn close(actual: f64, expected: f64) {
        let scale = actual.abs().max(expected.abs()).max(1e-12);
        assert!(
            (actual - expected).abs() <= 1e-12 * scale,
            "{actual} != {expected}"
        );
    }

    fn breakdown_total(parts: &TaskCostBreakdown) -> f64 {
        parts.non_cache_input.usd
            + parts.cache_read.usd
            + parts.cache_write.usd
            + parts.output.usd
    }

    #[test]
    fn task_breakdown_covers_full_window_and_preserves_missing_price() {
        let mut rows: Vec<_> = (0..101)
            .map(|i| make_session_row("claude", i, 10_000, 0, 0, 0))
            .collect();
        rows[0].retry_count = 3;
        rows[1].model_id = "free".into();
        rows[2].model_id = "unknown".into();
        let prices = BTreeMap::from([
            (
                "claude-sonnet".into(),
                ModelPrice {
                    input: 2.0,
                    ..Default::default()
                },
            ),
            ("free".into(), ModelPrice::default()),
        ]);
        let s = aggregate(
            "claude",
            "demo",
            &rows,
            &prices,
            7.0,
            200,
            &Default::default(),
            true, true,
        );
        assert_eq!(s.recent_requests.len(), 100);
        assert_eq!(s.task_models.len(), 3);
        let m = &s.task_models[0];
        assert_eq!((m.requests, m.retries, m.total_tokens), (99, 3, 990_000));
        assert!((m.cost_usd - 1.98).abs() < 1e-9);
        assert!((m.cost_cny - s.cost_cny).abs() < 1e-9);
        let breakdown = m.cost_breakdown.as_ref().expect("priced task model has parts");
        close(breakdown.non_cache_input.usd, 1.98);
        close(breakdown.cache_read.usd, 0.0);
        close(breakdown.cache_write.usd, 0.0);
        close(breakdown.output.usd, 0.0);
        close(breakdown.non_cache_input.cny, 1.98 * 7.0);
        close(breakdown.non_cache_input.usd + breakdown.cache_read.usd
            + breakdown.cache_write.usd + breakdown.output.usd, m.cost_usd);
        let free = &s.task_models[1];
        assert_eq!(free.cost_breakdown, Some(TaskCostBreakdown::default()));
        assert_eq!(free.unpriced_requests, 0, "zero price is known, not missing");
        assert_eq!(s.task_models[1].unpriced_requests, 0);
        assert!(s.task_models[2].cost_breakdown.is_none());
        assert_eq!(s.task_models[2].unpriced_requests, 1);
        assert_eq!(s.unpriced_requests, 1);
        let unknown_json = serde_json::to_value(&s.task_models[2]).unwrap();
        assert!(unknown_json.get("cost_breakdown").is_none());
        assert!(aggregate_rows("claude", rows).task_models.is_empty());
    }

    #[test]
    fn task_cost_parts_cover_full_window_models_and_cache_zero_tiny_retries() {
        let mut rows: Vec<_> = (0..101)
            .map(|i| {
                let mut row = make_session_row("codex", i, 1000, 800, 100, 200);
                row.model_id = "gpt-codex".into();
                row.total_tokens = 1300;
                if i == 0 {
                    row.retry_count = 4;
                }
                row
            })
            .collect();
        let mut free = make_session_row("codex", 1000, 500, 0, 0, 0);
        free.model_id = "free".into();
        free.total_tokens = 500;
        rows.push(free);
        let mut unknown = make_session_row("codex", 1001, 500, 0, 0, 0);
        unknown.model_id = "unknown".into();
        unknown.total_tokens = 500;
        rows.push(unknown);
        let mut tiny = make_session_row("codex", 1002, 1, 0, 0, 0);
        tiny.model_id = "tiny".into();
        tiny.total_tokens = 1;
        rows.push(tiny);
        let mut legacy = make_session_row("codex", 1003, 300, 0, 0, 100);
        legacy.model_id = "legacy".into();
        legacy.total_tokens = 400;
        rows.push(legacy);
        let prices = BTreeMap::from([
            (
                "gpt-codex".into(),
                ModelPrice {
                    input: 2.0,
                    output: 10.0,
                    cache_read: 0.5,
                    cache_write: None,
                },
            ),
            ("free".into(), ModelPrice::default()),
            (
                "tiny".into(),
                ModelPrice {
                    input: 0.000001,
                    output: 0.000002,
                    cache_read: 0.0,
                    cache_write: None,
                },
            ),
            (
                "legacy".into(),
                ModelPrice {
                    input: 1.0,
                    output: 2.0,
                    cache_read: 0.0,
                    cache_write: None,
                },
            ),
        ]);
        let session = aggregate(
            "codex",
            "demo",
            &rows,
            &prices,
            7.0,
            2_000,
            &Default::default(),
            true, true,
        );
        let find = |id: &str| {
            session
                .task_models
                .iter()
                .find(|model| model.model_id == id)
                .unwrap()
        };
        assert_eq!(session.recent_requests.len(), 100);
        assert_eq!(session.task_models.len(), 5);
        let gpt = find("gpt-codex");
        assert_eq!((gpt.requests, gpt.retries, gpt.unpriced_requests), (101, 4, 0));
        let b = gpt.cost_breakdown.as_ref().expect("codex priced parts");
        close(b.non_cache_input.usd, 101.0 * 100.0 * 2.0 / 1_000_000.0);
        close(b.cache_read.usd, 101.0 * 800.0 * 0.5 / 1_000_000.0);
        close(b.cache_write.usd, 101.0 * 100.0 * 2.0 / 1_000_000.0);
        close(b.output.usd, 101.0 * 200.0 * 10.0 / 1_000_000.0);
        close(breakdown_total(b), gpt.cost_usd);
        close(gpt.cost_usd, 0.2828);
        close(gpt.cost_cny, 0.2828 * 7.0);
        close(b.non_cache_input.cny, b.non_cache_input.usd * 7.0);

        let free = find("free");
        assert_eq!(free.cost_breakdown, Some(TaskCostBreakdown::default()));
        assert_eq!(free.unpriced_requests, 0);
        let free_json = serde_json::to_value(free).unwrap();
        assert_eq!(free_json["cost_breakdown"]["cache_read"]["usd"], 0.0);
        let unknown = find("unknown");
        assert!(unknown.cost_breakdown.is_none());
        assert_eq!(unknown.unpriced_requests, 1);

        let tiny = find("tiny");
        assert_eq!(tiny.unpriced_requests, 0);
        let tb = tiny.cost_breakdown.as_ref().expect("tiny priced parts");
        assert!(tb.non_cache_input.usd > 0.0);
        close(tb.non_cache_input.usd, 1.0 * 0.000001 / 1_000_000.0);
        close(breakdown_total(tb), tiny.cost_usd);
        let legacy = find("legacy");
        let lb = legacy.cost_breakdown.as_ref().expect("legacy priced parts");
        close(lb.non_cache_input.usd, 300.0 / 1_000_000.0);
        close(lb.output.usd, 100.0 * 2.0 / 1_000_000.0);
        assert_eq!(lb.cache_read.usd, 0.0);
        assert_eq!(lb.cache_write.usd, 0.0);
        close(breakdown_total(lb), legacy.cost_usd);
        assert_eq!(session.unpriced_requests, 1);
    }

    #[test]
    fn claude_task_parts_handle_separate_explicit_derived_cache_write_and_fx() {
        let mut row1 = make_session_row("claude", 1, 1000, 100, 50, 200);
        row1.model_id = "sonnet".into();
        row1.total_tokens = 1350; // derived cache write = 1350-1000-200-100 = 50
        let mut row2 = make_session_row("claude", 2, 100, 20, 30, 50);
        row2.model_id = "sonnet".into();
        row2.total_tokens = 150; // derived 0, explicit 30 wins
        let mut separate = make_session_row("claude", 3, 500, 400, 30, 100);
        separate.model_id = "opus".into();
        separate.total_tokens = 1050; // derived 50 > explicit 30
        let prices = BTreeMap::from([
            (
                "sonnet".into(),
                ModelPrice {
                    input: 2.0,
                    output: 10.0,
                    cache_read: 0.5,
                    cache_write: None,
                },
            ),
            (
                "opus".into(),
                ModelPrice {
                    input: 3.0,
                    output: 15.0,
                    cache_read: 0.3,
                    cache_write: Some(3.75),
                },
            ),
        ]);
        let session = aggregate(
            "claude",
            "demo",
            &[row1, row2, separate],
            &prices,
            7.5,
            1_000,
            &Default::default(),
            true, true,
        );
        let find = |id: &str| {
            session
                .task_models
                .iter()
                .find(|model| model.model_id == id)
                .unwrap()
        };
        let sonnet = find("sonnet");
        assert_eq!(sonnet.requests, 2);
        let b = sonnet.cost_breakdown.as_ref().expect("sonnet parts");
        close(b.non_cache_input.usd, 0.0022);
        close(b.cache_read.usd, 0.00006);
        close(b.cache_write.usd, 0.00016);
        close(b.output.usd, 0.0025);
        close(breakdown_total(b), sonnet.cost_usd);
        close(sonnet.cost_usd, 0.00492);
        close(sonnet.cost_cny, 0.00492 * 7.5);
        close(b.output.cny, 0.0025 * 7.5);

        let opus = find("opus");
        let ob = opus.cost_breakdown.as_ref().expect("opus parts");
        close(ob.non_cache_input.usd, 0.0015);
        close(ob.cache_read.usd, 0.00012);
        close(ob.cache_write.usd, 0.0001875);
        close(ob.output.usd, 0.0015);
        close(breakdown_total(ob), opus.cost_usd);
        close(opus.cost_usd, 0.0033075);
        close(ob.cache_write.cny, 0.0001875 * 7.5);
    }

    #[test]
    fn cache_writes_and_reasoning_count_once() {
        for source in ["opencode", "minimaxcode"] {
            let mut row = make_session_row(source, 1, 100, 80, 15, 20);
            row.reasoning_tokens = 5;
            let s = aggregate_rows(source, vec![row]);
            assert_eq!(
                (s.input_tokens, s.output_tokens, s.total_tokens),
                (115, 20, 135)
            );
        }
    }

    #[test]
    fn title_requests_cost_tokens_without_changing_context() {
        let rows = vec![
            make_session_row("zcode", 1, 50000, 0, 0, 10),
            make_session_row("zcode", 2, 100, 0, 0, 5),
        ];
        let s = aggregate(
            "zcode",
            "s",
            &rows,
            &Default::default(),
            1.0,
            3,
            &[rows[1].row_key.clone()].into(),
            false, true,
        );
        assert_eq!(
            (s.requests, s.total_tokens, s.context_last, s.compactions),
            (2, 50115, 50000, 0)
        );
        assert_eq!(s.points.len(), 1);
    }

    #[test]
    fn session_totals_and_peak_precede_chart_sampling() {
        let mut rows: Vec<_> = (0..1202)
            .map(|i| make_session_row("codex", i, 100, 80, 0, 5))
            .collect();
        rows[1].input_tokens = 20_000;
        rows[1].total_tokens = 0;
        let session = aggregate_rows("codex", rows);
        assert_eq!(session.requests, 1202);
        assert_eq!(session.points.len(), MAX_CONTEXT_POINTS);
        assert_eq!(session.context_peak, 20_000);
        assert_eq!(session.compactions, 1);
        assert_eq!(session.total_tokens, 1201 * 105 + 20_005);
        assert_eq!(session.input_tokens, 1201 * 100 + 20_000);
    }

    /// 0 token 失败行不进上下文水位：夹在两次正常请求之间的一次失败（prompt
    /// 为 0）既不算压缩、也不把峰值 / 当前水位拉低；请求数与 token 累计照常。
    #[test]
    fn zero_prompt_rows_do_not_distort_context() {
        let rows = vec![
            make_session_row("claude", 1000, 120_000, 0, 0, 500),
            // 失败行（Claude 的 error 行：token 全 0）
            make_session_row("claude", 2000, 0, 0, 0, 0),
            make_session_row("claude", 3000, 110_000, 0, 0, 500),
        ];
        let session = aggregate_rows("claude", rows);
        assert_eq!(session.requests, 3, "失败行计入请求数");
        assert_eq!(session.context_peak, 120_000, "峰值只来自正常行");
        assert_eq!(session.context_last, 110_000, "当前水位取最后一个正常行");
        assert_eq!(session.compactions, 0, "失败行不误判成一次压缩");
        assert_eq!(
            session.total_tokens, 231_000,
            "token 累计包含失败行（全 0）"
        );

        // 对照：去掉失败行的正常序列，水位完全一致
        let clean = vec![
            make_session_row("claude", 1000, 120_000, 0, 0, 500),
            make_session_row("claude", 3000, 110_000, 0, 0, 500),
        ];
        let session = aggregate_rows("claude", clean);
        assert_eq!(session.context_peak, 120_000);
        assert_eq!(session.context_last, 110_000);
        assert_eq!(session.compactions, 0);
    }

    /// 全是失败行的会话：水位保持 0，不产生压缩判定，请求数照常。
    #[test]
    fn all_zero_prompt_session_keeps_zero_context() {
        let rows = vec![
            make_session_row("claude", 1000, 0, 0, 0, 0),
            make_session_row("claude", 2000, 0, 0, 0, 0),
        ];
        let session = aggregate_rows("claude", rows);
        assert_eq!(session.requests, 2);
        assert_eq!(session.context_peak, 0);
        assert_eq!(session.context_last, 0);
        assert_eq!(session.compactions, 0);
    }

    /// included 源（ZCode）的失败行（input/cache_write 全 0）同样不进水位：
    /// ZCode 主库的 cancelled / error 行此前会把曲线拉低并误判压缩。
    #[test]
    fn zcode_failed_rows_skip_context_curve() {
        let rows = vec![
            // 正常行（included 口径：prompt = input + cache_write）
            make_session_row("zcode", 1000, 200_000, 0, 10_000, 500),
            // 失败行
            make_session_row("zcode", 2000, 0, 0, 0, 0),
            // 正常行（低于压缩阈值：210k → 100k 是 52% 降幅，超过 45% 判压缩）
            make_session_row("zcode", 3000, 95_000, 0, 5_000, 500),
        ];
        // 曲线点：失败行不产出点
        let points = aggregate_rows("zcode", rows.clone()).points;
        let session = aggregate_rows("zcode", rows);
        assert_eq!(session.requests, 3);
        assert_eq!(session.context_peak, 210_000);
        assert_eq!(session.context_last, 100_000);
        assert_eq!(session.compactions, 1, "真实的压缩仍然被识别");

        assert_eq!(points.len(), 2);
        assert!(points.iter().all(|point| point.prompt_tokens > 0));
        assert_eq!(points[0].ts, 1000);
        assert_eq!(points[1].ts, 3000);
    }

    #[derive(serde::Deserialize)]
    struct UsageFixture {
        fx_rate: f64,
        cases: Vec<UsageFixtureCase>,
    }

    #[derive(serde::Deserialize)]
    struct UsageFixtureCase {
        source: String,
        rows: Vec<UsageFixtureRow>,
        expected: serde_json::Value,
    }

    #[derive(serde::Deserialize)]
    struct UsageFixtureRow {
        started_at: i64,
        model_id: String,
        input_tokens: i64,
        output_tokens: i64,
        cache_read_tokens: i64,
        cache_write_tokens: i64,
        total_tokens: i64,
        retry_count: i64,
    }

    #[test]
    fn cli_usage_fixture_matches_desktop_session_inspect_aggregate() {
        let fixture: UsageFixture = serde_json::from_str(include_str!(
            "../../crates/agenthud-core/fixtures/usage.json"
        ))
        .expect("usage fixture parses");
        let pricing: crate::pricing::PricingConfig = serde_json::from_str(include_str!(
            "../../crates/agenthud-core/fixtures/pricing.json"
        ))
        .expect("shared pricing fixture parses");
        for case in fixture.cases {
            let mut rows: Vec<RequestLogRow> = case
                .rows
                .iter()
                .map(|row| RequestLogRow {
                    source: case.source.clone(),
                    started_at: row.started_at,
                    model_id: row.model_id.clone(),
                    provider_id: "fixture".to_string(),
                    input_tokens: row.input_tokens,
                    output_tokens: row.output_tokens,
                    cache_read_tokens: row.cache_read_tokens,
                    cache_write_tokens: row.cache_write_tokens,
                    reasoning_tokens: 0,
                    total_tokens: row.total_tokens,
                    cost_usd: 0.0,
                    cost_cny: 0.0,
                    session_id: Some("fixture".to_string()),
                    project: None,
                    duration_ms: None,
                    ttft_ms: None,
                    speed_tps: None,
                    speed_quality: None,
                    first_token_estimated_tps: None,
                    device: None,
                    row_key: format!("{}|{}", case.source, row.started_at),
                    status: None,
                    error_code: None,
                    retry_count: row.retry_count,
                    timing_estimated: false,
                    service_tier: None,
                })
                .collect();
            rows.sort_by_key(|row| row.started_at);
            let session = aggregate(
                &case.source,
                "fixture",
                &rows,
                &pricing.usd,
                fixture.fx_rate,
                0,
                &Default::default(),
                true, true,
            );
            let expected = &case.expected;
            assert_eq!(session.source, case.source);
            assert_eq!(session.requests, expected["records"].as_i64().unwrap());
            assert_eq!(
                session.requests - session.unpriced_requests,
                expected["priced_records"].as_i64().unwrap()
            );
            assert_eq!(
                session.unpriced_requests,
                expected["unpriced_records"].as_i64().unwrap()
            );
            assert_eq!(
                session.total_tokens,
                expected["total_tokens"].as_i64().unwrap()
            );
            assert_eq!(
                session.input_tokens,
                expected["input_tokens"].as_i64().unwrap()
            );
            assert_eq!(
                session.output_tokens,
                expected["output_tokens"].as_i64().unwrap()
            );
            assert_eq!(
                session.cache_read_tokens,
                expected["cache_read_tokens"].as_i64().unwrap()
            );
            assert_eq!(
                session.cache_write_tokens,
                expected["cache_write_tokens"].as_i64().unwrap()
            );
            close(session.cost_usd, expected["total"].as_f64().unwrap());
            close(session.cost_cny, expected["cny"]["total"].as_f64().unwrap());
            let mut parts = TaskCostBreakdown::default();
            for model in &session.task_models {
                if let Some(breakdown) = model.cost_breakdown {
                    parts.non_cache_input.usd += breakdown.non_cache_input.usd;
                    parts.cache_read.usd += breakdown.cache_read.usd;
                    parts.cache_write.usd += breakdown.cache_write.usd;
                    parts.output.usd += breakdown.output.usd;
                }
            }
            close(
                parts.non_cache_input.usd,
                expected["parts"]["non_cache_input"].as_f64().unwrap(),
            );
            close(
                parts.cache_read.usd,
                expected["parts"]["cache_read"].as_f64().unwrap(),
            );
            close(
                parts.cache_write.usd,
                expected["parts"]["cache_write"].as_f64().unwrap(),
            );
            close(
                parts.output.usd,
                expected["parts"]["output"].as_f64().unwrap(),
            );
        }
    }
}
