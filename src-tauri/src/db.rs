use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
// TimeZone trait 提供 timestamp_millis_opt 等方法，用于把毫秒转回本地时间
use chrono::TimeZone;

/// Request/stream speed metrics. Additive output, milliseconds and sample
/// counts refer to the same validated rows. Approximate timing remains marked
/// request_average through alias folding and cross-device merges. TTFT has its
/// own independent sample count. Missing timing is None, never a zero rate.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SpeedMetrics {
    /// 平均输出速度（tok/s，仅统计可信样本）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_tps: Option<f64>,
    /// 最快一次输出速度（tok/s）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tps: Option<f64>,
    /// 平均首字延迟（毫秒，仅 zcode 库有 TTFT 数据）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_ttft_ms: Option<f64>,
    /// 速度合格样本的输出 token 合计（可加总分子；无合格样本为 None）
    #[serde(
        rename = "speedOutputTokens",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub speed_output_tokens: Option<i64>,
    /// 速度合格样本的生成毫秒合计（可加总分母；无合格样本为 None）
    #[serde(
        rename = "speedGenerationMs",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub speed_generation_ms: Option<i64>,
    /// 速度合格样本数（请求笔数口径之外的独立计数）
    #[serde(
        rename = "speedSampleCount",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub speed_sample_count: Option<i64>,
    /// TTFT 有效样本数（avg_ttft_ms 自己的样本集合，与速度样本独立）
    #[serde(
        rename = "ttftSampleCount",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub ttft_sample_count: Option<i64>,
    /// 速度口径质量标记：generation（可信首字到完成）/ request_average
    /// （仅请求总耗时的近似，界面带 ≈）。zcode 有合格样本时为 generation，
    /// 否则 None；claude/kimi 有速度时恒为 request_average。
    #[serde(
        rename = "speedQuality",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub(crate) speed_quality: Option<crate::token_speed::SpeedQuality>,
}

/// 单个模型在指定时间范围内的聚合统计
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelStat {
    pub model_id: String,
    pub provider_id: String,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    pub total_tokens: i64,
    #[serde(flatten)]
    pub speed: SpeedMetrics,
}

/// 整体统计（时间范围内汇总）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OverallStat {
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    pub total_tokens: i64,
    #[serde(flatten)]
    pub speed: SpeedMetrics,
}

/// 最近使用的模型（口径：全库最新一条用量记录，非配置态的"当前选中"）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CurrentModelStat {
    pub model_id: String,
    pub provider_id: String,
    /// 最近一次使用时间（毫秒时间戳）
    pub last_used_ms: i64,
}

/// get_stats 命令返回的完整结构
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Stats {
    pub from_ms: i64,
    pub to_ms: i64,
    pub overall: OverallStat,
    pub by_model: Vec<ModelStat>,
    /// 数据库中实际有数据的最早/最晚时间（用于判断是否有数据）
    pub earliest_ms: Option<i64>,
    pub latest_ms: Option<i64>,
    /// 最近使用的模型（与查询时间范围无关，取全库最新）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_model: Option<CurrentModelStat>,
}

/// 价格表中的一个模型的单价（每百万 token）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelInfo {
    pub model_id: String,
    pub provider_id: String,
}

/// 定位 ZCode 的 SQLite 数据库路径。
/// 优先级：环境变量 ZBAR_DB > ~/.zcode/cli/db/db.sqlite
/// 注意：CLI 数据库不跟随 ZCode 桌面端的「更改数据目录」（setting.json 的
/// dataBaseDir）迁移，始终在用户主目录下；若未来 ZCode 版本改变该行为，
/// 需要与 quota::zcode_v2_dir 的迁移解析对齐。
pub fn db_path() -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("ZBAR_DB") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Ok(pb);
        }
    }
    let home = dirs::home_dir().ok_or("无法定位用户主目录")?;
    let p = home.join(".zcode/cli/db/db.sqlite");
    if p.exists() {
        Ok(p)
    } else {
        Err(format!(
            "未找到 ZCode 数据库: {}。请确认 ZCode 已安装，或设置 ZBAR_DB 环境变量。",
            p.display()
        ))
    }
}

/// 以只读方式打开数据库，避免干扰 ZCode 的写入。
pub(crate) fn open_db() -> Result<Connection, String> {
    let path = db_path()?;
    let conn = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("打开数据库失败: {e}"))?;
    // 即使只读，WAL 模式下读取也需要等待写锁释放
    conn.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|e| format!("设置 busy_timeout 失败: {e}"))?;
    Ok(conn)
}

/// One-time repair for OpenCode and MiniMax derived databases only.
/// Both store cache reads in input and cache writes in a separate column.
pub(crate) fn backfill_cache_writes(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if version != 0 { return Ok(()); }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE model_usage SET computed_total_tokens = input_tokens + output_tokens + cache_creation_input_tokens,
             updated_at = MAX(updated_at + 1, ?1)
         WHERE cache_creation_input_tokens > 0 AND computed_total_tokens = input_tokens + output_tokens",
        [crate::provider_quota::now_ms()],
    ).map_err(|e| e.to_string())?;
    tx.execute_batch("PRAGMA user_version = 1").map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

/// 探测表列是否存在（速度聚合按列有无动态降级；table 为代码内常量，无注入风险）。
pub(crate) fn has_column(conn: &Connection, table: &str, column: &str) -> bool {
    let sql = format!("SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = ?1");
    conn.query_row(&sql, [column], |row| row.get::<_, i64>(0))
        .map(|c| c > 0)
        .unwrap_or(false)
}

/// Use exact request-linked first-content evidence for tool requests. Older
/// databases/logs without this evidence keep the labelled request-average rate.
pub(crate) fn zcode_first_token_expr(conn: &Connection) -> String {
    let first = if has_column(conn, "model_usage", "first_token_at") { "first_token_at" } else { "NULL" };
    let has_tools = has_column(conn, "model_usage", "tool_call_count");
    let has_finish = has_column(conn, "model_usage", "finish_reason");
    let tools = if has_tools { "COALESCE(tool_call_count,0)>0" } else { "0" };
    let finish = if has_finish { "COALESCE(finish_reason IN ('tool-calls','tool_calls','function_call'),0)" } else { "0" };
    if ["trace_id","span_id","session_id","started_at","completed_at"].iter()
        .all(|col|has_column(conn,"model_usage",col))
        && crate::zcode_speed_evidence::install(conn).unwrap_or(false) {
        return format!("agenthud_zcode_first_content(trace_id,span_id,session_id,started_at,completed_at,{first},({tools} OR {finish}))");
    }
    if !has_tools && !has_finish { return first.into(); }
    format!("CASE WHEN {tools} OR {finish} THEN NULL ELSE {first} END")
}

// ===== 输出速度（tok/s）与首字延迟（TTFT）聚合 =====
//
/// Duration-only sources already store either the request span or the stream
/// span (DSH). Subtracting TTFT would corrupt the latter. Both SQL consumers
/// use exactly the same sample set and weighted numerator/denominator.
fn duration_valid_sql() -> String {
    format!("output_tokens > 0 AND duration_ms BETWEEN {} AND {}",
        crate::token_speed::MIN_GEN_MS, crate::token_speed::MAX_GEN_MS)
}

pub(crate) fn speed_agg_columns(has_duration: bool, has_ttft: bool) -> String {
    if !has_duration { return ", NULL, NULL, NULL".into(); }
    let valid = duration_valid_sql();
    let ttft = if has_ttft { "CASE WHEN time_to_first_token_ms >= 0 THEN time_to_first_token_ms END" } else { "NULL" };
    format!(", SUM(CASE WHEN {valid} THEN output_tokens * 1000.0 END) / SUM(CASE WHEN {valid} THEN duration_ms END), MAX(CASE WHEN {valid} THEN output_tokens * 1000.0 / duration_ms END), AVG({ttft})")
}

/// Legacy field names tps_sum/tps_count now carry weighted output*1000 and
/// duration milliseconds, so combining model rows remains associative.
pub(crate) fn session_speed_agg_columns(has_duration: bool, has_ttft: bool) -> String {
    if !has_duration { return ", NULL, 0, NULL, 0".into(); }
    let valid = duration_valid_sql();
    let ttft = if has_ttft { "CASE WHEN time_to_first_token_ms >= 0 THEN time_to_first_token_ms END" } else { "NULL" };
    format!(", SUM(CASE WHEN {valid} THEN output_tokens * 1000.0 END), CAST(COALESCE(SUM(CASE WHEN {valid} THEN duration_ms END),0) AS INTEGER), SUM({ttft}), COUNT({ttft})")
}

/// 会话级 TTFT-only 聚合片段（2 列：有效 TTFT 行总和、行数）。供 zcode
/// 项目会话查询用——速度部分已切换为行级生成口径（B4，Rust 侧
/// token_speed::speed_sample 聚合），TTFT 是独立指标沿用列表达式；
/// Claude/Kimi/Codex 继续使用 session_speed_agg_columns 的完整片段。
pub(crate) fn session_ttft_agg_columns(has_duration: bool, has_ttft: bool) -> String {
    if !has_duration || !has_ttft {
        return ", NULL, 0".into();
    }
    let ttft = "CASE WHEN time_to_first_token_ms >= 0 \
               AND time_to_first_token_ms <= duration_ms \
          THEN time_to_first_token_ms END";
    format!(", SUM({ttft}), COUNT({ttft})")
}

/// 最近使用模型查询（全库最新一条；空模型名的行跳过，表空返回 None）。
pub(crate) fn query_current_model(conn: &Connection) -> Option<CurrentModelStat> {
    conn.query_row(
        "SELECT model_id, provider_id, started_at
         FROM model_usage
         WHERE model_id IS NOT NULL AND model_id != ''
         ORDER BY started_at DESC LIMIT 1",
        [],
        |row| {
            Ok(CurrentModelStat {
                model_id: row.get::<_, Option<String>>(0)?.unwrap_or_default(),
                provider_id: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                last_used_ms: row.get(2)?,
            })
        },
    )
    .ok()
}

/// ZCode 主库行级生成速度聚合的可加总中间值（V24.1 起替代
/// query_stats 路径的旧 speed_agg_columns 算法；Claude/Kimi 导入库仍走
/// 旧口径并标 request_average）。`[from,to)` 过滤按 started_at，与既有
/// 语义一致。
#[derive(Default, Debug, Clone)]
pub(crate) struct GenerationSpeedAgg {
    pool: crate::token_speed::SpeedTotals,
    /// TTFT 有效样本合计（独立口径，复用旧规则的 0 ≤ ttft ≤ duration）
    ttft_sum_ms: i64,
    /// TTFT 有效样本数
    ttft_sample_count: i64,
}

impl GenerationSpeedAgg {
    fn absorb(&mut self, sample: &crate::token_speed::GenerationSample) {
        self.pool.add(*sample);
    }

    fn absorb_ttft(&mut self, ttft_ms: i64) {
        self.ttft_sum_ms += ttft_ms;
        self.ttft_sample_count += 1;
    }

    /// 组装为对外契约。分母为零（无合格样本）时全部速度字段为 None——
    /// 绝不以 0 t/s 冒充缺失。
    fn into_metrics(self) -> SpeedMetrics {
        let has_generation = self.pool.samples > 0 && self.pool.sum_ms > 0;
        SpeedMetrics {
            avg_tps: has_generation.then(|| {
                self.pool.sum_output as f64 * 1000.0 / self.pool.sum_ms as f64
            }),
            max_tps: (self.pool.samples > 0).then_some(self.pool.max_tps),
            avg_ttft_ms: (self.ttft_sample_count > 0)
                .then(|| self.ttft_sum_ms as f64 / self.ttft_sample_count as f64),
            speed_output_tokens: (self.pool.samples > 0).then_some(self.pool.sum_output),
            speed_generation_ms: (self.pool.samples > 0).then_some(self.pool.sum_ms),
            speed_sample_count: (self.pool.samples > 0).then_some(self.pool.samples),
            ttft_sample_count: (self.ttft_sample_count > 0).then_some(self.ttft_sample_count),
            // Streaming samples take precedence; request averages are fallback only.
            speed_quality: (self.pool.samples > 0)
                .then_some(if self.pool.approximate { crate::token_speed::SpeedQuality::RequestAverage } else { crate::token_speed::SpeedQuality::Generation }),
        }
    }
}

/// Source-native duration statistics, including the sample weights used by
/// the UI when model aliases are folded. Missing timing remains unavailable.
pub(crate) fn fill_duration_metrics(conn: &Connection, source: &str, from_ms: i64, to_ms: i64,
    overall: &mut OverallStat, models: &mut [ModelStat]) -> Result<(), String> {
    if !has_column(conn, "model_usage", "duration_ms") { return Ok(()); }
    let ttft = if has_column(conn, "model_usage", "time_to_first_token_ms") { "time_to_first_token_ms" } else { "NULL" };
    // 导入库的事件时刻列（claude 由导入器补齐）：无列的来源按 NULL 降级，
    // import_sample 退回 duration_ms 原口径，结果与旧版一致
    let first = if has_column(conn, "model_usage", "first_token_at") { "first_token_at" } else { "NULL" };
    let completed_at = if has_column(conn, "model_usage", "completed_at") { "completed_at" } else { "NULL" };
    let completed = completed_speed_sql(conn);
    let mut stmt = conn.prepare(&format!("SELECT COALESCE(provider_id,''), COALESCE(model_id,''), output_tokens, duration_ms, {ttft}, started_at, {first}, {completed_at} FROM model_usage WHERE started_at >= ?1 AND started_at < ?2 AND {completed}")).map_err(|e| e.to_string())?;
    let rows = stmt.query_map(rusqlite::params![from_ms,to_ms], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)?,r.get::<_,Option<f64>>(3)?,r.get::<_,Option<f64>>(4)?,r.get::<_,i64>(5)?,r.get::<_,Option<i64>>(6)?,r.get::<_,Option<i64>>(7)?))).map_err(|e|e.to_string())?;
    let mut total = GenerationSpeedAgg::default();
    let mut by_model: BTreeMap<(String,String), GenerationSpeedAgg> = BTreeMap::new();
    for row in rows {
        let (provider,model,output,duration,ttft,started_at,first,completed) = row.map_err(|e|e.to_string())?;
        let agg = by_model.entry((provider,model)).or_default();
        if let Some(ttft) = ttft.filter(|t| t.is_finite() && *t >= 0.0
            && (source == "dsh" || duration.is_some_and(|d| d.is_finite() && *t <= d))) {
            total.absorb_ttft(ttft as i64); agg.absorb_ttft(ttft as i64);
        }
        // 速度样本统一走 import_sample（事件时刻齐全 → 流式窗口；缺任一
        // 时刻退回 duration_ms 的来源口径），与 request_logs / model_speed
        // 同口径；导入库是已落库的历史行，observed 传 0 不做未来拒绝
        if let Some(sample) = crate::token_speed::import_sample(&crate::token_speed::ImportTiming {
            output_tokens: output,
            row_at: started_at,
            first_token_at: first,
            completed_at: completed,
            duration_ms: duration,
            fallback_quality: crate::token_speed::duration_quality(source),
            observed_at_ms: 0,
            // SQL 已按 completed_speed_sql 过滤出完成态行，速度判定传 true
            completed: true,
        }) {
            total.absorb(&sample); agg.absorb(&sample);
        }
    }
    overall.speed = total.into_metrics();
    for model in models {
        model.speed = by_model.remove(&(model.provider_id.clone(), model.model_id.clone())).unwrap_or_default().into_metrics();
    }
    Ok(())
}

pub(crate) fn completed_speed_sql(conn: &Connection) -> &'static str {
    if has_column(conn, "model_usage", "status") {
        "(status IS NULL OR status IN ('', 'completed', 'success'))"
    } else { "1=1" }
}

/// ZCode 主库专属的行级生成速度聚合（B2）：读 `model_usage` 的
/// status/started_at/first_token_at/completed_at/output_tokens，用共享的
/// token_speed::speed_sample 行级判定验证（真实生成样本要求
/// output>0 且 completed>first>0，外加 started 校验、未来时间拒绝与
/// 样本时长边界 [200ms, 1h]；>500 t/s 的高速样本不设上限阈值），在
/// Rust 侧累加 overall 与各 (provider_id, model_id) 的可加总分子/分母/
/// 样本数/max。首 Token 包括推理流，模型名不改变窗口。
/// TTFT 单独统计；旧库无首字时间时仅保留带 ≈ 的请求平均回退。
pub(crate) fn collect_generation_speed(
    conn: &Connection,
    from_ms: i64,
    to_ms: i64,
    observed_at_ms: i64,
) -> Result<(SpeedMetrics, BTreeMap<(String, String), SpeedMetrics>), String> {
    let mut overall = GenerationSpeedAgg::default();
    let mut by_model: BTreeMap<(String, String), GenerationSpeedAgg> = BTreeMap::new();
    let opt = |col: &str| {
        if col == "first_token_at" { return crate::db::zcode_first_token_expr(conn); }
        if has_column(conn, "model_usage", col) {
            col.to_string()
        } else {
            "NULL".to_string()
        }
    };
    let num = |col: &str| {
        if has_column(conn, "model_usage", col) {
            format!("COALESCE({col}, 0)")
        } else {
            "0".to_string()
        }
    };
    let (status, first, completed, ttft, duration, output) = (
        opt("status"),
        opt("first_token_at"),
        opt("completed_at"),
        opt("time_to_first_token_ms"),
        opt("duration_ms"),
        num("output_tokens"),
    );
    // 思考感知窗口（见 token_speed::thinking_generation_span）：老库缺
    // reasoning_tokens 列按 0 读出，构造点再按"列存在且 > 0"降级为 None
    let has_reasoning = has_column(conn, "model_usage", "reasoning_tokens");
    let reasoning = num("reasoning_tokens");
    let sql = format!(
        "SELECT COALESCE(provider_id, ''), COALESCE(model_id, ''), {status}, \
                started_at, {first}, {completed}, {output}, {ttft}, {duration}, {reasoning} \
         FROM model_usage \
         WHERE started_at >= ?1 AND started_at < ?2"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("准备生成速度查询失败: {e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![from_ms, to_ms], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, Option<i64>>(4)?,
                row.get::<_, Option<i64>>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, Option<i64>>(7)?,
                row.get::<_, Option<i64>>(8)?,
                row.get::<_, i64>(9)?,
            ))
        })
        .map_err(|e| format!("读取生成速度行失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取生成速度行失败: {e}"))?;

    for (provider, model, status, started, first, completed, output, ttft, duration, reasoning) in rows
    {
        // 完成判定：status 列缺失（老库完成即落行）或空值按完成降级
        if !crate::token_speed::is_completed_status(status.as_deref()) {
            continue;
        }
        let timing = crate::token_speed::RequestTiming {
            output_tokens: output.max(0),
            started_at: started.filter(|value| *value > 0),
            first_token_at: first,
            completed_at: completed,
            duration_ms: None,
            request_id: None,
            // 思考感知窗口信号：缺列（老库）或零值按 None；模型名原样
            // 透传（claude 系按名识别，大小写不敏感）
            reasoning_tokens: (has_reasoning && reasoning > 0).then_some(reasoning),
            model_id: (!model.is_empty()).then(|| model.clone()),
        };
        if let Some(sample) = crate::token_speed::speed_sample(&timing, observed_at_ms) {
            overall.absorb(&sample);
            if !model.is_empty() {
                by_model
                    .entry((provider.clone(), model.clone()))
                    .or_default()
                    .absorb(&sample);
            }
        }
        // TTFT 独立口径：列值非负且不超过 duration（duration 缺失的行与旧
        // SQL 表达式一致不参与）
        if let Some(ttft) = ttft.filter(|value| *value >= 0) {
            if duration.is_some_and(|dur| ttft <= dur) {
                overall.absorb_ttft(ttft);
                if !model.is_empty() {
                    by_model
                        .entry((provider, model))
                        .or_default()
                        .absorb_ttft(ttft);
                }
            }
        }
    }
    Ok((
        overall.into_metrics(),
        by_model
            .into_iter()
            .map(|(key, agg)| (key, agg.into_metrics()))
            .collect(),
    ))
}

/// 查询指定时间范围 [from_ms, to_ms] 内的统计（时间均为毫秒时间戳）。
/// V24.1 起 ZCode 主库的速度/TTFT 由 collect_generation_speed 行级聚合
/// （真实事件时间 + 可加总分子分母），不再使用 speed_agg_columns 的
/// duration−TTFT 估算法（该函数保留给 Claude/Kimi 导入库）。
pub fn query_stats(from_ms: i64, to_ms: i64) -> Result<Stats, String> {
    let conn = open_db()?;
    let observed_at_ms = chrono::Utc::now().timestamp_millis();
    let (overall_speed, by_model_speed) =
        collect_generation_speed(&conn, from_ms, to_ms, observed_at_ms)?;

    // 整体汇总
    let overall: OverallStat = conn
        .query_row(
            "SELECT
                COUNT(*),
                COALESCE(SUM(input_tokens),0),
                COALESCE(SUM(output_tokens),0),
                COALESCE(SUM(cache_read_input_tokens),0),
                COALESCE(SUM(cache_creation_input_tokens),0),
                COALESCE(SUM(reasoning_tokens),0),
                COALESCE(SUM(computed_total_tokens),0)
             FROM model_usage
             WHERE started_at >= ?1 AND started_at < ?2",
            rusqlite::params![from_ms, to_ms],
            |row| {
                Ok(OverallStat {
                    requests: row.get(0)?,
                    input_tokens: row.get(1)?,
                    output_tokens: row.get(2)?,
                    cache_read_tokens: row.get(3)?,
                    cache_write_tokens: row.get(4)?,
                    reasoning_tokens: row.get(5)?,
                    total_tokens: row.get(6)?,
                    speed: overall_speed,
                })
            },
        )
        .map_err(|e| format!("查询整体统计失败: {e}"))?;

    // 按模型分组
    let mut stmt = conn
        .prepare(
            "SELECT
                model_id,
                provider_id,
                COUNT(*),
                COALESCE(SUM(input_tokens),0),
                COALESCE(SUM(output_tokens),0),
                COALESCE(SUM(cache_read_input_tokens),0),
                COALESCE(SUM(cache_creation_input_tokens),0),
                COALESCE(SUM(reasoning_tokens),0),
                COALESCE(SUM(computed_total_tokens),0) AS total_tokens
             FROM model_usage
             WHERE started_at >= ?1 AND started_at < ?2
             GROUP BY provider_id, model_id
             ORDER BY total_tokens DESC",
        )
        .map_err(|e| format!("准备模型分组查询失败: {e}"))?;

    let mut by_model = stmt
        .query_map(rusqlite::params![from_ms, to_ms], |row| {
            Ok(ModelStat {
                model_id: row.get(0)?,
                provider_id: row.get(1)?,
                requests: row.get(2)?,
                input_tokens: row.get(3)?,
                output_tokens: row.get(4)?,
                cache_read_tokens: row.get(5)?,
                cache_write_tokens: row.get(6)?,
                reasoning_tokens: row.get(7)?,
                total_tokens: row.get(8)?,
                speed: SpeedMetrics::default(),
            })
        })
        .map_err(|e| format!("读取模型分组失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取模型分组失败: {e}"))?;
    for model in &mut by_model {
        let key = (model.provider_id.clone(), model.model_id.clone());
        model.speed = by_model_speed
            .get(&key)
            .cloned()
            .unwrap_or_default();
    }

    // 数据时间范围
    let (earliest_ms, latest_ms): (Option<i64>, Option<i64>) = conn
        .query_row(
            "SELECT MIN(started_at), MAX(started_at) FROM model_usage",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| format!("查询时间范围失败: {e}"))?;

    Ok(Stats {
        from_ms,
        to_ms,
        overall,
        by_model,
        earliest_ms,
        latest_ms,
        current_model: query_current_model(&conn),
    })
}

/// 列出数据库中出现过的所有 (provider_id, model_id) 组合，供价格配置用。
pub fn list_models() -> Result<Vec<ModelInfo>, String> {
    let conn = open_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT provider_id, model_id
             FROM model_usage
             ORDER BY model_id",
        )
        .map_err(|e| format!("准备模型列表查询失败: {e}"))?;

    let models = stmt
        .query_map([], |row| {
            Ok(ModelInfo {
                provider_id: row.get(0)?,
                model_id: row.get(1)?,
            })
        })
        .map_err(|e| format!("读取模型列表失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取模型列表失败: {e}"))?;

    Ok(models)
}

// ===== 增量查询（多设备同步用） =====

/// source 字段缺省值：旧服务端/旧数据不区分来源，反序列化缺省按 zcode 处理。
pub(crate) fn default_source() -> String {
    "zcode".into()
}

/// 单条明细记录（供同步上传用）。
/// 字段与 zcode 的 model_usage 表对齐，多带一个 local_rowid 作为去重键。
/// source 标记数据来源："zcode"（本地 ZCode 库）| "codex"（Codex 导入库）。
/// proto 5 起每条记录额外携带会话/项目维度。三字段由 sync 模块按来源
/// 填充：zcode 源按 zcode_sessions 派生库的 session_id → 项目映射回填，
/// codex/claude 源由各自导入库填充；查不到映射的行保持 None。旧服务端
/// 反序列化时按 serde 默认忽略未知字段，序列化端 None 时跳过不发，
/// 双向兼容 proto 2/3/4。
/// proto 8 起还携带耗时/首字（来源库真实 duration_ms /
/// time_to_first_token_ms > 0 才给）。上传不按 proto 门控：旧服务端
/// insert_usage_records 用显式字段名的 r.get 逐键读取，未知 JSON 键
/// 天然忽略、多传字段无害（与 proto 5 门控的原因不同——那只是避免白传
/// 大对象；这两个字段很小，直接携带，服务端忽略即可）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageRow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed_evidence: Option<crate::token_speed::SpeedEvidence>,
    pub local_rowid: i64,
    pub started_at: i64,
    #[serde(default)]
    pub model_id: String,
    #[serde(default)]
    pub provider_id: String,
    #[serde(default)]
    pub input_tokens: i64,
    #[serde(default)]
    pub output_tokens: i64,
    #[serde(default)]
    pub cache_read_input_tokens: i64,
    #[serde(default)]
    pub cache_creation_input_tokens: i64,
    #[serde(default)]
    pub reasoning_tokens: i64,
    #[serde(default)]
    pub computed_total_tokens: i64,
    #[serde(default = "default_source")]
    pub source: String,
    /// 该行的会话 id（无会话维度的来源为 None）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// 归一化项目键（无项目维度为 None）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_key: Option<String>,
    /// 原始形态 cwd（保留大小写，供前端展示；无则为 None）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_display: Option<String>,
    /// 请求耗时毫秒（来源库真实 duration_ms > 0 才给；仅用于同步上传，
    /// 旧服务端忽略该字段，无需 proto 门控）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    /// 首字毫秒（来源库真实 time_to_first_token_ms > 0 才给；同上）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_to_first_token_ms: Option<f64>,
    /// 请求状态：completed / cancelled / error；未知为 None（proto 10 起上传。
    /// 原始值透传、白名单清洗由服务端统一做；无该列的来源构造时填 None）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// 最终失败的错误码，或最近一次重试的错误码（proto 10 起上传）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// 这条请求之前失败的尝试次数（proto 10 起上传）
    #[serde(default)]
    pub retry_count: i64,
    /// 请求起点是推断的（timing_estimated = 1，界面显示 ≈；proto 10 起上传）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timing_estimated: Option<bool>,
}

/// 查询 rowid > since 的明细记录（增量上传用）。
/// 只读连接也能 SELECT rowid。按 rowid 升序，便于游标推进。
pub fn query_since(since: i64, limit: usize) -> Result<Vec<UsageRow>, String> {
    let conn = open_db()?;
    query_since_at(&conn, since, limit)
}

/// `query_since` 的纯查询内核（连接注入版，供单元测试）。
pub(crate) fn query_since_at(
    conn: &Connection,
    since: i64,
    limit: usize,
) -> Result<Vec<UsageRow>, String> {
    // proto 8：耗时/首字按列存在性带出（口径与 request_logs 的行级查询
    // 一致——真实值 > 0 才给，老库无列恒 None；查询/同步层不做时间戳差
    // 相减，只转发主库已有的列）
    let (duration, ttft) = speed_columns(conn);
    // proto 10：状态扩展列同款按列存在性带出（追加在 SELECT 末尾，下标 12~15）
    let (status, error_code, retry_count, timing_estimated) = timing_columns(conn);
    let sql = format!(
        "SELECT rowid, started_at, model_id, provider_id,
                COALESCE(input_tokens,0), COALESCE(output_tokens,0),
                COALESCE(cache_read_input_tokens,0), COALESCE(cache_creation_input_tokens,0),
                COALESCE(reasoning_tokens,0), COALESCE(computed_total_tokens,0),
                {duration}, {ttft}, {status}, {error_code}, {retry_count}, {timing_estimated}
         FROM model_usage
         WHERE rowid > ?1
         ORDER BY rowid ASC
         LIMIT ?2"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("准备增量查询失败: {e}"))?;
    let mut rows = stmt
        .query_map(rusqlite::params![since, limit as i64], |row| {
            Ok(UsageRow {
                service_tier: None,
                speed_evidence: None,
                local_rowid: row.get(0)?,
                started_at: row.get(1)?,
                model_id: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                provider_id: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                input_tokens: row.get(4)?,
                output_tokens: row.get(5)?,
                cache_read_input_tokens: row.get(6)?,
                cache_creation_input_tokens: row.get(7)?,
                reasoning_tokens: row.get(8)?,
                computed_total_tokens: row.get(9)?,
                // 本库（zcode）的行固定标记为 zcode 来源
                source: "zcode".into(),
                // 本查询不回填维度；zcode 行的三字段由
                // sync::query_zcode_rows_with_sessions 按派生库映射填充后上传
                session_id: None,
                project_key: None,
                project_display: None,
                duration_ms: row.get(10)?,
                time_to_first_token_ms: row.get(11)?,
                // proto 10 状态扩展列（timing_columns 的 NULLIF 空串已归 NULL，
                // 这里对 error_code 再做一次空串防御与 row_to_log 口径一致）
                status: row.get(12)?,
                error_code: row.get::<_, Option<String>>(13)?.filter(|c| !c.is_empty()),
                retry_count: row.get(14)?,
                timing_estimated: row.get::<_, Option<i64>>(15)?.map(|v| v != 0),
            })
        })
        .map_err(|e| format!("读取增量记录失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取增量记录失败: {e}"))?;
    annotate_zcode_speed(conn, &mut rows)?;
    Ok(rows)
}

pub(crate) fn annotate_zcode_speed(conn: &Connection, rows: &mut [UsageRow]) -> Result<(), String> {
    if rows.is_empty() { return Ok(()); }
    let ids = rows.iter().map(|r| r.local_rowid.to_string()).collect::<Vec<_>>().join(",");
    let first = zcode_first_token_expr(conn);
    let completed = if has_column(conn,"model_usage","completed_at") { "completed_at" } else { "NULL" };
    let status = if has_column(conn,"model_usage","status") { "status" } else { "NULL" };
    let duration = if has_column(conn,"model_usage","duration_ms") { "duration_ms" } else { "NULL" };
    let sql = format!("SELECT rowid, started_at, output_tokens, {first}, {completed}, {status}, {duration} FROM model_usage WHERE rowid IN ({ids})");
    let mut stmt = conn.prepare(&sql).map_err(|e|e.to_string())?;
    let now = chrono::Utc::now().timestamp_millis();
    let values = stmt.query_map([], |r| {
        let timing = crate::token_speed::RequestTiming { started_at: Some(r.get(1)?), output_tokens: r.get(2)?,
            first_token_at:r.get(3)?, completed_at:r.get(4)?,
            duration_ms:r.get::<_,Option<f64>>(6)?.filter(|v|v.is_finite() && *v>0.0).map(|v|v as i64), ..Default::default() };
        let status: Option<String> = r.get(5)?;
        let sample = crate::token_speed::is_completed_status(status.as_deref()).then(|| crate::token_speed::speed_sample(&timing,now)).flatten();
        Ok((r.get::<_,i64>(0)?, crate::token_speed::SpeedEvidence { version:1,
            span_ms:sample.map(|s|s.generation_ms as f64), quality:sample.map(|s|s.quality) }))
    }).map_err(|e|e.to_string())?.collect::<Result<BTreeMap<_,_>,_>>().map_err(|e|e.to_string())?;
    for row in rows { row.speed_evidence = values.get(&row.local_rowid).cloned(); }
    Ok(())
}

/// 耗时/首字取值表达式（proto 8 同步上传用，两列拼进增量查询 SELECT 尾部）：
/// 只听来源库的**真实**列且值 > 0 才给，无列恒 NULL——与 request_logs 的
/// duration_expr / select_list 同款口径：查询/同步层不做时间戳差相减，
/// 只转发来源库已有的列（按时间戳差推出的估算值须在导入层带
/// timing_estimated 落库）。
pub(crate) fn speed_columns(conn: &Connection) -> (&'static str, &'static str) {
    (
        if has_column(conn, "model_usage", "duration_ms") {
            "CASE WHEN COALESCE(duration_ms,0) > 0 THEN duration_ms END"
        } else {
            "NULL"
        },
        if has_column(conn, "model_usage", "time_to_first_token_ms") {
            "CASE WHEN time_to_first_token_ms > 0 THEN time_to_first_token_ms END"
        } else {
            "NULL"
        },
    )
}

/// 状态扩展列取值表达式（proto 10 同步上传用，四列拼进增量查询 SELECT 尾部，
/// 仿 speed_columns）：status / error_code 空串归 NULL、retry_count 空值按
/// 0、timing_estimated 原样。来源库无对应列时给 NULL / 0 字面量占位（列数
/// 不变，读取下标稳定）。zcode 主库（db::query_since_at）、claude / codex
/// 导入库三处 SELECT 复用；无这些列的来源（kimi / dsh / opencode /
/// minimaxcode）不接入，构造 UsageRow 时填 None / 0。
pub(crate) fn timing_columns(
    conn: &Connection,
) -> (
    &'static str, // status
    &'static str, // error_code
    &'static str, // retry_count
    &'static str, // timing_estimated
) {
    (
        if has_column(conn, "model_usage", "status") { "NULLIF(status,'')" } else { "NULL" },
        if has_column(conn, "model_usage", "error_code") { "NULLIF(error_code,'')" } else { "NULL" },
        if has_column(conn, "model_usage", "retry_count") { "COALESCE(retry_count,0)" } else { "0" },
        if has_column(conn, "model_usage", "timing_estimated") { "timing_estimated" } else { "NULL" },
    )
}

/// 当前本地库的最大 rowid（供「待上传条数」显示用）。
pub fn max_rowid() -> Result<i64, String> {
    let conn = open_db()?;
    let max: i64 = conn
        .query_row("SELECT COALESCE(MAX(rowid), 0) FROM model_usage", [], |row| {
            row.get(0)
        })
        .map_err(|e| format!("查询最大 rowid 失败: {e}"))?;
    Ok(max)
}

// ===== 时间序列分桶聚合（趋势图用） =====

/// 某个桶内某模型的聚合。计费所需字段齐全，供 lib.rs 计算 cost。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BucketModelStat {
    pub model_id: String,
    pub provider_id: String,
    pub requests: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    /// Explicit cache writes when reported by the source (included in Copilot input).
    #[serde(default)]
    pub cache_write_tokens: i64,
    pub total_tokens: i64,
}

/// 单个桶的原始聚合结果（db 层不含花费，cost 在 lib.rs 结合 pricing 计算）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrendBucketRaw {
    /// 桶标签："14:00"（小时桶）或 "08-04"（日桶）
    pub label: String,
    /// 桶内按模型聚合（用于算 cost）
    pub by_model: Vec<BucketModelStat>,
    /// 桶内总 token
    pub total_tokens: i64,
    /// 桶内总请求数
    pub requests: i64,
}

/// 把毫秒时间戳对齐到桶起点。
/// - hour：对齐到所在小时的整点（按 UTC 毫秒取整，配合本地时区偏移）
/// - day ：对齐到所在本地自然日的日界（重复午夜取较早，缺失午夜取当天
///   首个有效时刻；极端不可表示时间回退原值）
/// codex 模块的趋势查询复用这两个函数，保持与 zcode 一致的桶边界。
pub(crate) fn align_bucket_start(ms: i64, bucket: &str) -> i64 {
    if bucket == "hour" {
        // 1 小时 = 3600000ms，直接按整除对齐到整点。
        // started_at 是 UTC 毫秒，整点对齐后用本地时区格式化标签，
        // 因此桶边界与本地时钟的整点是一致的。
        (ms / 3_600_000) * 3_600_000
    } else {
        day_bucket_start(ms).unwrap_or(ms)
    }
}

/// 本地自然日界统一由 `local_day` 提供；保留本模块既有接口。
pub(crate) use crate::local_day::{day_bucket_start, next_day_bucket_start};

/// 一个本地自然日桶的起点及严格裁剪到 [from, to) 后的 SQL 查询区间。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DayBucketRange {
    pub start_ms: i64,
    pub query_from: i64,
    pub query_to: i64,
}

pub(crate) const MAX_DAY_BUCKETS: usize = 5_000;

/// 按本地自然日推进 [from, to)：空/反向窗口不产生桶，首尾查询区间严格裁到
/// [from, to)，桶数沿用趋势查询的 5000 上限并防止无界极值卡死。
pub(crate) struct DayBuckets {
    from_ms: i64,
    to_ms: i64,
    next_start: Option<i64>,
    yielded: usize,
}

impl DayBuckets {
    pub(crate) fn new(from_ms: i64, to_ms: i64) -> Self {
        let next_start = (to_ms > from_ms)
            .then(|| day_bucket_start(from_ms))
            .flatten();
        Self {
            from_ms,
            to_ms,
            next_start,
            yielded: 0,
        }
    }
}

impl Iterator for DayBuckets {
    type Item = DayBucketRange;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if self.yielded >= MAX_DAY_BUCKETS {
                self.next_start = None;
                return None;
            }
            let start = self.next_start?;
            if start >= self.to_ms {
                self.next_start = None;
                return None;
            }
            let next = next_day_bucket_start(start);
            let end = next.unwrap_or(self.to_ms);
            let query_from = start.max(self.from_ms);
            let query_to = end.min(self.to_ms);
            self.next_start = match next {
                Some(next) if next > start && next < self.to_ms => Some(next),
                _ => None,
            };
            if query_from < query_to {
                self.yielded += 1;
                return Some(DayBucketRange {
                    start_ms: start,
                    query_from,
                    query_to,
                });
            }
        }
    }
}

const HOUR_MS: i64 = 3_600_000;

/// 一个趋势桶的起点及实际 SQL 查询区间。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TrendBucketRange {
    pub start_ms: i64,
    pub query_from: i64,
    pub query_to: i64,
}

enum TrendRangeState {
    Hour {
        next_start: i64,
        clip_to_window: bool,
        limit: Option<usize>,
        yielded: usize,
    },
    Day(DayBuckets),
}

/// 共享趋势区间迭代器：
/// - hour：保持原有 UTC 整点推进与（默认为不裁剪的）SQL 区间；只有
///   `clip_to_window` 时按 [from, to) 裁剪（session_usage 原行为）；
///   `hour_limit` 仅用于原本已有桶数上限的来源，其余不截断正常查询；
/// - day：复用 DayBuckets 的本地自然日边界、首尾裁剪与 5000 上限。
/// hour 路径不会计算任何本地日界，避免正常小时查询的额外开销。
pub(crate) struct TrendRanges {
    from_ms: i64,
    to_ms: i64,
    state: TrendRangeState,
}

impl TrendRanges {
    pub(crate) fn new(
        from_ms: i64,
        to_ms: i64,
        bucket: &str,
        clip_hour_to_window: bool,
        hour_limit: Option<usize>,
    ) -> Self {
        let state = if bucket == "hour" {
            TrendRangeState::Hour {
                next_start: align_bucket_start(from_ms, "hour"),
                clip_to_window: clip_hour_to_window,
                limit: hour_limit,
                yielded: 0,
            }
        } else {
            TrendRangeState::Day(DayBuckets::new(from_ms, to_ms))
        };
        Self {
            from_ms,
            to_ms,
            state,
        }
    }
}

impl Iterator for TrendRanges {
    type Item = TrendBucketRange;

    fn next(&mut self) -> Option<Self::Item> {
        match &mut self.state {
            TrendRangeState::Hour {
                next_start,
                clip_to_window,
                limit,
                yielded,
            } => {
                if limit.is_some_and(|limit| *yielded >= limit) {
                    return None;
                }
                let start = *next_start;
                if start >= self.to_ms {
                    return None;
                }
                let end = start.saturating_add(HOUR_MS);
                let query_from = if *clip_to_window {
                    start.max(self.from_ms)
                } else {
                    start
                };
                let query_to = if *clip_to_window {
                    end.min(self.to_ms)
                } else {
                    end
                };
                *next_start = end;
                *yielded += 1;
                Some(TrendBucketRange {
                    start_ms: start,
                    query_from,
                    query_to,
                })
            }
            TrendRangeState::Day(days) => days.next().map(|range| TrendBucketRange {
                start_ms: range.start_ms,
                query_from: range.query_from,
                query_to: range.query_to,
            }),
        }
    }
}

/// 桶起始毫秒 → 标签字符串。
pub(crate) fn bucket_label(start_ms: i64, bucket: &str) -> String {
    chrono::Local
        .timestamp_millis_opt(start_ms)
        .single()
        .map(|d| {
            if bucket == "hour" {
                d.format("%H:00").to_string()
            } else {
                d.format("%m-%d").to_string()
            }
        })
        .unwrap_or_default()
}

/// 查询 [from_ms, to_ms) 内的分桶统计。
///
/// `bucket` 为 "hour" 或 "day"。采用逐桶循环查询：
/// 小时桶保持原有整点推进；日桶按本地自然日推进并严格裁剪 SQL 首尾到
/// [from, to)，空/反向窗口不产生桶。
pub fn query_trend(
    from_ms: i64,
    to_ms: i64,
    bucket: &str,
) -> Result<Vec<TrendBucketRaw>, String> {
    let conn = open_db()?;
    query_trend_at(&conn, from_ms, to_ms, bucket)
}

/// HUD 24h 精确小时统计入口：仅用于本地 HUD 趋势，按 [from, to) 精确裁剪
/// 首尾部分小时；普通 `query_trend` / `query_trend_at` 仍保持整小时桶。
pub(crate) fn query_hud_hour_trend(
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<TrendBucketRaw>, String> {
    let conn = open_db()?;
    query_hud_hour_trend_at(&conn, from_ms, to_ms, None)
}

/// `query_trend` 的连接注入内核，供离线测试使用。
pub(crate) fn query_trend_at(
    conn: &Connection,
    from_ms: i64,
    to_ms: i64,
    bucket: &str,
) -> Result<Vec<TrendBucketRaw>, String> {
    query_trend_at_with(conn, from_ms, to_ms, bucket, false, None)
}

/// HUD 专用精确小时内核：clip_hour_to_window=true 裁剪首尾 SQL 区间；
/// 空/反向窗口不生成桶，其他状态与 `query_trend_at` 同源。
pub(crate) fn query_hud_hour_trend_at(
    conn: &Connection,
    from_ms: i64,
    to_ms: i64,
    hour_limit: Option<usize>,
) -> Result<Vec<TrendBucketRaw>, String> {
    if from_ms >= to_ms {
        return Ok(Vec::new());
    }
    query_trend_at_with(conn, from_ms, to_ms, "hour", true, hour_limit)
}

fn query_trend_at_with(
    conn: &Connection,
    from_ms: i64,
    to_ms: i64,
    bucket: &str,
    clip_hour_to_window: bool,
    hour_limit: Option<usize>,
) -> Result<Vec<TrendBucketRaw>, String> {
    let sql = "SELECT
                model_id,
                provider_id,
                COUNT(*),
                COALESCE(SUM(input_tokens),0),
                COALESCE(SUM(output_tokens),0),
                COALESCE(SUM(cache_read_input_tokens),0),
                COALESCE(SUM(computed_total_tokens),0)
             FROM model_usage
             WHERE started_at >= ?1 AND started_at < ?2
             GROUP BY provider_id, model_id";

    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("准备趋势查询失败: {e}"))?;

    let mut out: Vec<TrendBucketRaw> = Vec::new();
    for range in TrendRanges::new(
        from_ms,
        to_ms,
        bucket,
        clip_hour_to_window,
        hour_limit,
    ) {
        let by_model: Vec<BucketModelStat> = stmt
            .query_map(rusqlite::params![range.query_from, range.query_to], |row| {
                Ok(BucketModelStat {
                    model_id: row.get(0)?,
                    provider_id: row.get(1)?,
                    requests: row.get(2)?,
                    input_tokens: row.get(3)?,
                    output_tokens: row.get(4)?,
                    cache_read_tokens: row.get(5)?,
                    cache_write_tokens: 0,
                    total_tokens: row.get(6)?,
                })
            })
            .map_err(|e| format!("读取趋势统计失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取趋势统计失败: {e}"))?;

        let total_tokens = by_model.iter().map(|m| m.total_tokens).sum();
        let requests = by_model.iter().map(|m| m.requests).sum();

        out.push(TrendBucketRaw {
            label: bucket_label(range.start_ms, bucket),
            by_model,
            total_tokens,
            requests,
        });
    }

    Ok(out)
}

// ===== 按周期分桶聚合（对比页用）=====

/// 单个周期的 token 聚合结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeriodBucket {
    /// 周期开始（重置时间）
    pub reset_at: i64,
    /// 周期结束时间
    pub end_at: i64,
    /// 桶内总 token
    pub total_tokens: i64,
    /// 桶内总请求数
    pub requests: i64,
}

/// 对一组 [reset_at, end_at) 周期，逐周期聚合本地 model_usage 的 token。
/// 用于对比页"实际 token"列（本地部分，远端部分由前端调用 sync 合并）。
pub fn query_period_buckets(periods: &[(i64, i64)]) -> Result<Vec<PeriodBucket>, String> {
    let conn = open_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT
                COALESCE(SUM(computed_total_tokens),0),
                COUNT(*)
             FROM model_usage
             WHERE started_at >= ?1 AND started_at < ?2",
        )
        .map_err(|e| format!("准备周期聚合查询失败: {e}"))?;

    let mut out = Vec::with_capacity(periods.len());
    for &(reset_at, end_at) in periods {
        let (total_tokens, requests): (i64, i64) = stmt
            .query_row(rusqlite::params![reset_at, end_at], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .map_err(|e| format!("查询周期聚合失败: {e}"))?;
        out.push(PeriodBucket {
            reset_at,
            end_at,
            total_tokens,
            requests,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_day::{
        day_start_on_or_after_with, earliest_roundtrip_candidate, first_valid_day_start_with,
    };

    #[test]
    fn session_inspect_backfills_writes_once() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE model_usage(input_tokens, output_tokens, cache_creation_input_tokens, computed_total_tokens, updated_at);
            INSERT INTO model_usage VALUES(100,20,5,120,1),(100,20,5,125,1);").unwrap();
        for _ in 0..2 {
            backfill_cache_writes(&conn).unwrap();
            let sum: i64 = conn.query_row("SELECT SUM(computed_total_tokens) FROM model_usage", [], |r| r.get(0)).unwrap();
            assert_eq!(sum,250);
        }
    }

    /// 建一个模拟 zcode model_usage 的内存表（带 duration/TTFT 列）并返回连接
    fn zcode_like_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER, model_id TEXT, provider_id TEXT,
                input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
                cache_read_input_tokens INTEGER DEFAULT 0,
                cache_creation_input_tokens INTEGER DEFAULT 0,
                reasoning_tokens INTEGER DEFAULT 0,
                computed_total_tokens INTEGER DEFAULT 0,
                duration_ms INTEGER, time_to_first_token_ms INTEGER
            );",
        )
        .unwrap();
        conn
    }

    fn insert(conn: &Connection, ms: i64, output: i64, dur: Option<i64>, ttft: Option<i64>) {
        conn.execute(
            "INSERT INTO model_usage (started_at, model_id, provider_id, output_tokens,
                input_tokens, computed_total_tokens, duration_ms, time_to_first_token_ms)
             VALUES (?1, 'm', 'p', ?2, 0, ?2, ?3, ?4)",
            rusqlite::params![ms, output, dur, ttft],
        )
        .unwrap();
    }

    fn approx(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-6
    }

    /// 速度/TTFT 聚合口径：正常流式、整块下发、噪声过滤、TTFT 异常值忽略。
    #[test]
    fn speed_aggregation_semantics() {
        let conn = zcode_like_db();
        // 正常流式：生成窗口 = 2000-500 = 1500ms，300 tok → 200 tok/s
        insert(&conn, 1_000, 300, Some(2000), Some(500));
        // 整块下发：TTFT(1900) ≥ 90%×2000 → 窗口=1900，950 tok → 500 tok/s
        insert(&conn, 2_000, 950, Some(2000), Some(1900));
        // 输出 <10 tok：不可信，不计入
        insert(&conn, 3_000, 5, Some(2000), Some(500));
        // 生成窗口 50-10=40ms <100ms：计时噪声，不计入
        insert(&conn, 4_000, 100, Some(50), Some(10));
        // 10000 tok / 1s = 10000 tok/s >500：计时异常，不计入
        insert(&conn, 5_000, 10_000, Some(1000), Some(0));
        // TTFT 缺失：窗口退化为总耗时，300/3s = 100 tok/s
        insert(&conn, 6_000, 300, Some(3000), None);
        // TTFT > 总耗时（异常）：窗口退化总耗时 100 tok/s，TTFT 本身也不计均值
        insert(&conn, 7_000, 300, Some(3000), Some(4000));
        // 总耗时缺失：完全无速度信息
        insert(&conn, 8_000, 300, None, Some(100));

        let speed = speed_agg_columns(true, true);
        let (avg, max, ttft): (Option<f64>, Option<f64>, Option<f64>) = conn
            .query_row(
                &format!("SELECT COUNT(*) {speed} FROM model_usage"),
                [],
                |r| Ok((r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        // 可信样本 = {200, 500, 100, 100}；TTFT 样本 = {500,1900,500,10,0}
        assert!(approx(avg.unwrap(), 11855000.0 / 13000.0), "avg={avg:?}");
        assert!(approx(max.unwrap(), 10000.0), "max={max:?}");
        assert!(approx(ttft.unwrap(), 7010.0 / 7.0), "ttft={ttft:?}");
    }

    /// 无耗时列的库（Codex 导入库同构）：占位 NULL，查询不报错。
    #[test]
    fn speed_columns_missing_degrade_to_null() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER, model_id TEXT, provider_id TEXT,
                output_tokens INTEGER DEFAULT 0,
                input_tokens INTEGER DEFAULT 0,
                cache_read_input_tokens INTEGER DEFAULT 0,
                cache_creation_input_tokens INTEGER DEFAULT 0,
                reasoning_tokens INTEGER DEFAULT 0,
                computed_total_tokens INTEGER DEFAULT 0
            );
            INSERT INTO model_usage (started_at, model_id, provider_id, output_tokens)
             VALUES (1000, 'm', 'p', 300);",
        )
        .unwrap();
        assert!(!has_column(&conn, "model_usage", "duration_ms"));
        let speed = speed_agg_columns(false, false);
        let (avg, max, ttft): (Option<f64>, Option<f64>, Option<f64>) = conn
            .query_row(
                &format!("SELECT COUNT(*) {speed} FROM model_usage"),
                [],
                |r| Ok((r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!((avg, max, ttft), (None, None, None));
    }

    /// 最近使用模型：取 started_at 最新一条（跳过空模型名行）；空表为 None。
    #[test]
    fn current_model_takes_latest_row() {
        let conn = zcode_like_db();
        assert!(query_current_model(&conn).is_none());
        insert(&conn, 1_000, 10, None, None);
        insert(&conn, 9_000, 10, None, None);
        insert(&conn, 5_000, 10, None, None);
        let cur = query_current_model(&conn).unwrap();
        assert_eq!(cur.last_used_ms, 9_000);
        assert_eq!(cur.model_id, "m");
        assert_eq!(cur.provider_id, "p");
    }

    /// 会话级速度聚合片段（session_speed_agg_columns）：SUM/COUNT 口径与
    /// 面板级 speed_agg_columns 的 AVG 完全等价（同样本同结果），跨分组
    /// （会话 × 模型）分别累加 SUM/COUNT 后相除仍等于整体 AVG。
    #[test]
    fn session_speed_agg_matches_panel_avg() {
        let conn = zcode_like_db();
        // 与 speed_aggregation_semantics 相同的样本：可信 avg = 225、ttft = 582
        insert(&conn, 1_000, 300, Some(2000), Some(500));
        insert(&conn, 2_000, 950, Some(2000), Some(1900));
        insert(&conn, 3_000, 5, Some(2000), Some(500));
        insert(&conn, 4_000, 100, Some(50), Some(10));
        insert(&conn, 5_000, 10_000, Some(1000), Some(0));
        insert(&conn, 6_000, 300, Some(3000), None);
        insert(&conn, 7_000, 300, Some(3000), Some(4000));
        insert(&conn, 8_000, 300, None, Some(100));

        let speed = session_speed_agg_columns(true, true);
        // 模拟项目浏览器真实路径：SQL 按「会话 × 模型」（此处按 model_id）
        // 分组产出各分组 SUM/COUNT，Rust 侧累加后相除得会话级平均
        let mut stmt = conn
            .prepare(&format!(
                "SELECT model_id{speed} FROM model_usage GROUP BY model_id"
            ))
            .unwrap();
        let mut rows = stmt.query([]).unwrap();
        let (mut sum, mut cnt, mut tsum, mut tcnt) = (0.0f64, 0i64, 0.0f64, 0i64);
        while let Some(r) = rows.next().unwrap() {
            if let Some(s) = r.get::<_, Option<f64>>(1).unwrap() {
                sum += s;
            }
            cnt += r.get::<_, i64>(2).unwrap();
            if let Some(s) = r.get::<_, Option<f64>>(3).unwrap() {
                tsum += s;
            }
            tcnt += r.get::<_, i64>(4).unwrap();
        }
        let panel_avg = 11855000.0 / 13000.0;
        let panel_ttft = 7010.0 / 7.0;
        assert!(cnt > 0 && (sum / cnt as f64 - panel_avg).abs() < 1e-6);
        assert!(tcnt > 0 && (tsum / tcnt as f64 - panel_ttft).abs() < 1e-6);
    }

    /// 无耗时列：会话级片段占位 NULL/0，调用方读得 None。
    #[test]
    fn session_speed_agg_missing_columns_degrade() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER, model_id TEXT, provider_id TEXT,
                output_tokens INTEGER DEFAULT 0
            );
            INSERT INTO model_usage (started_at, model_id, provider_id, output_tokens)
             VALUES (1000, 'm', 'p', 300);",
        )
        .unwrap();
        let speed = session_speed_agg_columns(false, false);
        let (sum, cnt, tsum, tcnt): (Option<f64>, i64, Option<f64>, i64) = conn
            .query_row(
                &format!("SELECT 1 AS one{speed} FROM model_usage"),
                [],
                |r| Ok((r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!((sum, cnt, tsum, tcnt), (None, 0, None, 0));
    }

    /// V24.1 行级生成速度聚合测试库（带 status/first_token_at/completed_at）
    fn generation_db() -> Connection {
        let conn = zcode_like_db();
        conn.execute_batch(
            "ALTER TABLE model_usage ADD COLUMN status TEXT;
             ALTER TABLE model_usage ADD COLUMN first_token_at INTEGER;
             ALTER TABLE model_usage ADD COLUMN completed_at INTEGER;",
        )
        .unwrap();
        conn
    }

    /// 插入一行带事件时间的请求（first/completed 为 NULL 时用 None）
    fn insert_timed(
        conn: &Connection,
        ms: i64,
        model: &str,
        output: i64,
        first: Option<i64>,
        completed: Option<i64>,
        status: Option<&str>,
        ttft: Option<i64>,
        dur: Option<i64>,
    ) {
        conn.execute(
            "INSERT INTO model_usage (started_at, model_id, provider_id, output_tokens,
                input_tokens, computed_total_tokens, duration_ms, time_to_first_token_ms,
                status, first_token_at, completed_at)
             VALUES (?1, ?2, 'p', ?3, 0, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![ms, model, output, dur, ttft, status, first, completed],
        )
        .unwrap();
    }

    /// 生成口径核心断言：1000 Token / 首 Token 到完成 8s = 125 t/s（TTFT
    /// 92s 不改用旧公式）；合法 250ms 短样本与 >500 t/s 不因"速度阈值"
    /// 丢弃（<200ms 抖动样本由 token_speed::MIN_GEN_MS 整体拒收）；
    /// 逆序/未来/未完成/零输出无速度；首 Token 缺失不算生成样本；TTFT
    /// 独立样本集。
    #[test]
    fn generation_speed_semantics() {
        let conn = generation_db();
        // 模型 A：1000 tok，first 92000 → completed 100000（生成 8s）→ 125
        insert_timed(
            &conn, 0, "A", 1000, Some(92_000), Some(100_000), Some("completed"), Some(92_000), Some(100_000),
        );
        // 模型 A：合法 250ms 短样本：50 tok → 200 t/s（无 1 秒地板，
        // 窗口不放大；10ms 抖动样本会被 MIN_GEN_MS 拒收）
        insert_timed(
            &conn, 1_000, "A", 50, Some(101_000), Some(101_250), Some("completed"), None, None,
        );
        // 模型 B：逆序（completed < first）→ 无样本
        insert_timed(
            &conn, 2_000, "B", 100, Some(103_000), Some(102_999), Some("completed"), None, None,
        );
        // 模型 B：未来时刻（completed 晚于观测时刻 110_000）→ 无样本
        insert_timed(
            &conn, 3_000, "B", 100, Some(119_000), Some(119_500), Some("completed"), None, None,
        );
        // 模型 B：未完成状态 → 无样本
        insert_timed(
            &conn, 4_000, "B", 100, Some(105_000), Some(105_500), Some("running"), None, None,
        );
        // 模型 B：零输出 → 无样本
        insert_timed(
            &conn, 5_000, "B", 0, Some(106_000), Some(106_500), Some("completed"), None, None,
        );
        // 模型 B：首 Token 缺失（duration 可用）→ 不混入生成均速
        insert_timed(&conn, 6_000, "B", 300, None, Some(107_000), Some("completed"), None, Some(3_000));
        // 模型 B：first 早于 started → 无样本（共享判定的补齐项）
        insert_timed(
            &conn, 7_000, "B", 100, Some(6_999), Some(108_000), Some("completed"), None, None,
        );
        // 模型 B：TTFT 异常（> duration）→ TTFT 不计入，但速度样本有效
        insert_timed(
            &conn, 8_000, "B", 200, Some(109_000), Some(109_400), Some("completed"), Some(5_000), Some(1_000),
        );

        let (overall, by_model) = collect_generation_speed(&conn, 0, 200_000, 110_000).unwrap();
        // overall：样本 = A 两笔（8s+250ms）+ B 的 109000→109400（400ms）→
        // 加权 (1000+50+200)×1000/(8000+250+400) ≈ 144.64
        assert_eq!(overall.speed_sample_count, Some(3));
        assert_eq!(overall.speed_output_tokens, Some(1_250));
        assert_eq!(overall.speed_generation_ms, Some(8_650));
        assert!(approx(overall.avg_tps.unwrap(), 1_250_000.0 / 8_650.0), "{overall:?}");
        assert!(approx(overall.max_tps.unwrap(), 500.0), "max 应取单请求最快且不封顶");
        assert_eq!(overall.speed_quality, Some(crate::token_speed::SpeedQuality::Generation));
        // TTFT 独立样本集：A 的 92000（≤ duration）与 B 的 5000（> duration
        // 剔除）、B 首字缺失行 TTFT 无值 → 仅 1 个样本
        assert_eq!(overall.ttft_sample_count, Some(1));
        assert!(approx(overall.avg_ttft_ms.unwrap(), 92_000.0));

        let a = by_model.get(&("p".to_string(), "A".to_string())).unwrap();
        assert!(approx(a.avg_tps.unwrap(), 1_050_000.0 / 8_250.0));
        let b = by_model.get(&("p".to_string(), "B".to_string())).unwrap();
        // B 仅 109000→109400 一笔有效：200 tok / 0.4s = 500 t/s
        assert_eq!(b.speed_sample_count, Some(1));
        assert!(approx(b.avg_tps.unwrap(), 500.0));
        assert_eq!(b.ttft_sample_count, None, "TTFT 异常行不计入（无样本为 None）");

        // 可加总性：总体分子/分母/样本数 = Σ模型
        let mut sum_out = 0;
        let mut sum_ms = 0;
        let mut sum_count = 0;
        for agg in by_model.values() {
            sum_out += agg.speed_output_tokens.unwrap_or(0);
            sum_ms += agg.speed_generation_ms.unwrap_or(0);
            sum_count += agg.speed_sample_count.unwrap_or(0);
        }
        assert_eq!(sum_out, overall.speed_output_tokens.unwrap());
        assert_eq!(sum_ms, overall.speed_generation_ms.unwrap());
        assert_eq!(sum_count, overall.speed_sample_count.unwrap());
    }

    /// 老库缺列（无 status/first_token_at/completed_at）安全降级：无生成
    /// 样本时全部速度字段 None（绝不是 0），TTFT 口径照旧可用。
    #[test]
    fn generation_speed_old_schema_degrades() {
        let conn = zcode_like_db();
        insert(&conn, 1_000, 300, Some(2000), Some(500));
        let (overall, by_model) = collect_generation_speed(&conn, 0, 100_000, 200_000).unwrap();
        assert_eq!(overall.avg_tps, None, "缺事件时间列不得伪造速度");
        assert_eq!(overall.max_tps, None);
        assert_eq!(overall.speed_sample_count, None);
        assert_eq!(overall.speed_output_tokens, None);
        assert_eq!(overall.speed_generation_ms, None);
        assert_eq!(overall.speed_quality, None);
        assert_eq!(overall.ttft_sample_count, Some(1), "TTFT 列仍在时独立口径可用");
        assert!(approx(overall.avg_ttft_ms.unwrap(), 500.0));
        let m = by_model.get(&("p".to_string(), "m".to_string())).unwrap();
        assert_eq!(m.avg_tps, None);
        assert_eq!(m.ttft_sample_count, Some(1));
    }

    /// 分母为零绝不产出 0 t/s；[from,to) 按 started_at 过滤保持既有语义。
    #[test]
    fn generation_speed_window_and_zero_denominator() {
        let conn = generation_db();
        insert_timed(
            &conn, 50_000, "A", 100, Some(50_100), Some(50_200), Some("completed"), None, None,
        );
        // 窗口外（started_at >= 100_000 才计入）
        insert_timed(
            &conn, 100_000, "A", 999, Some(100_100), Some(100_300), Some("completed"), None, None,
        );
        let (overall, _) = collect_generation_speed(&conn, 90_000, 200_000, 300_000).unwrap();
        assert_eq!(overall.speed_sample_count, Some(1));
        // 窗口内仅 started 100_000 的行：999 tok / 200ms（恰在 MIN_GEN_MS
        // 下限边界上，有效样本）→ 4995 t/s（>500 不封顶）
        assert!(approx(overall.avg_tps.unwrap(), 4_995.0));
        // 空窗口：全部 None（不是 0）
        let (empty, by_model) = collect_generation_speed(&conn, 500_000, 600_000, 700_000).unwrap();
        assert_eq!(empty.avg_tps, None);
        assert!(by_model.is_empty());
    }

    /// 新字段序列化契约：camelCase 键名 + None 时省略（flatten 进
    /// ModelStat/OverallStat 后的 JSON 形状与直接加字段一致）。
    #[test]
    fn speed_metrics_serialization_contract() {
        let metrics = SpeedMetrics {
            avg_tps: Some(63.1),
            max_tps: Some(1911.11),
            avg_ttft_ms: Some(812.5),
            speed_output_tokens: Some(1_234_567),
            speed_generation_ms: Some(19_568_000),
            speed_sample_count: Some(1_627),
            ttft_sample_count: Some(1_500),
            speed_quality: Some(crate::token_speed::SpeedQuality::Generation),
        };
        let json = serde_json::to_string(&metrics).unwrap();
        for key in [
            "\"avg_tps\":63.1",
            "\"max_tps\":1911.11",
            "\"avg_ttft_ms\":812.5",
            "\"speedOutputTokens\":1234567",
            "\"speedGenerationMs\":19568000",
            "\"speedSampleCount\":1627",
            "\"ttftSampleCount\":1500",
            "\"speedQuality\":\"generation\"",
        ] {
            assert!(json.contains(key), "缺少契约键 {key}: {json}");
        }
        // None 字段省略（旧缓存/旧载荷反序列化按缺省 None 兜底）
        let none_json = serde_json::to_string(&SpeedMetrics::default()).unwrap();
        assert_eq!(none_json, "{}", "{none_json}");
        let back: SpeedMetrics = serde_json::from_str(&none_json).unwrap();
        assert_eq!(back, SpeedMetrics::default());
    }

    /// 折叠基线（验收示例）：两个同名模型变体各 100 Token，生成时长分别
    /// 0.9s 与 0.2s（单行 ≈111.1 / 500 t/s，均落在 MIN_GEN_MS 样本时长
    /// 边界内的可信窗口）——真实合并均速 = 200×1000÷1100 ≈ 181.8 t/s；
    /// 按输出 Token 加权的错误算法会得到 ≈305.6。Rust 侧保证字段可加总
    ///（总体分子/分母 = Σ变体），TS 折叠（批次 2）按同公式求和后相除即
    /// 可得到与总体一致的均速。
    #[test]
    fn generation_speed_fold_baseline_181() {
        let conn = generation_db();
        // 变体一：100 tok / 0.9s → ≈111.1 t/s；变体二：100 tok / 0.2s → 500 t/s
        insert_timed(
            &conn, 1_000, "GLM-5.3", 100, Some(1_100), Some(2_000), Some("completed"), None, None,
        );
        insert_timed(
            &conn, 3_000, "GLM-5.3", 100, Some(3_100), Some(3_300), Some("completed"), None, None,
        );
        // 两个 (provider, model) 分组、model 同名（模拟 foldModelStatRows 折叠）
        conn.execute_batch(
            "UPDATE model_usage SET provider_id = 'p1' WHERE started_at = 1000;
             UPDATE model_usage SET provider_id = 'p2' WHERE started_at = 3000;",
        )
        .unwrap();
        let (overall, by_model) = collect_generation_speed(&conn, 0, 100_000, 200_000).unwrap();
        assert_eq!(by_model.len(), 2);
        let mut sum_out = 0;
        let mut sum_ms = 0;
        for agg in by_model.values() {
            sum_out += agg.speed_output_tokens.unwrap();
            sum_ms += agg.speed_generation_ms.unwrap();
        }
        assert_eq!(sum_out, 200);
        assert_eq!(sum_ms, 1_100);
        // 总体（与折叠后同公式）：200×1000÷1100 ≈ 181.8，而不是 550
        assert!(approx(overall.avg_tps.unwrap(), 200_000.0 / 1_100.0));
        assert!((overall.avg_tps.unwrap() - 181.8).abs() < 0.1);
        assert_eq!(overall.speed_output_tokens, Some(sum_out));
        assert_eq!(overall.speed_generation_ms, Some(sum_ms));
        assert_eq!(overall.speed_sample_count, Some(2));
        assert!(approx(overall.max_tps.unwrap(), 500.0));
    }

    /// query_since 的 SELECT 动态拼列 ↔ 数字下标映射回归测试：SELECT 尾部由
    /// speed_columns 动态拼入耗时/首字两列，行读取用数字下标——列序与下标
    /// 错位会让相邻字段串值。含两列的库验证全字段映射，缺两列的库验证
    /// 降级 None（NULL 占位分支，列数不变）。
    #[test]
    fn query_since_maps_speed_columns() {
        // 分支一：含 duration_ms / time_to_first_token_ms 两列（zcode_like_db 同构）
        let conn = zcode_like_db();
        insert(&conn, 1000, 30, Some(1500), Some(220));
        insert(&conn, 2000, 8, Some(0), Some(0));
        let rows = query_since_at(&conn, 0, 10).unwrap();
        assert_eq!(rows.len(), 2);
        let first = &rows[0];
        assert_eq!(first.started_at, 1000);
        assert_eq!(first.output_tokens, 30);
        assert_eq!(first.computed_total_tokens, 30);
        assert_eq!(first.source, "zcode");
        assert!((first.duration_ms.unwrap() - 1500.0).abs() < 1e-6);
        assert!((first.time_to_first_token_ms.unwrap() - 220.0).abs() < 1e-6);
        assert_eq!(rows[1].duration_ms, None, "duration_ms=0 不给值");
        assert_eq!(rows[1].time_to_first_token_ms, None, "ttft=0 不给值");

        // 分支二：缺两列的库（老结构同构）：两字段降级 None，查询不报错
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER, model_id TEXT, provider_id TEXT,
                output_tokens INTEGER DEFAULT 0,
                input_tokens INTEGER DEFAULT 0,
                cache_read_input_tokens INTEGER DEFAULT 0,
                cache_creation_input_tokens INTEGER DEFAULT 0,
                reasoning_tokens INTEGER DEFAULT 0,
                computed_total_tokens INTEGER DEFAULT 0
            );
            INSERT INTO model_usage (started_at, model_id, provider_id, output_tokens, computed_total_tokens)
             VALUES (3000, 'm', 'p', 300, 300);",
        )
        .unwrap();
        let rows = query_since_at(&conn, 0, 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].output_tokens, 300, "COALESCE 后 token 列映射不应受拼列影响");
        assert_eq!(rows[0].duration_ms, None, "无 duration_ms 列应恒 None");
        assert_eq!(rows[0].time_to_first_token_ms, None, "无 ttft 列应恒 None");
    }

    /// proto 10 状态扩展列的 SELECT 动态拼列 ↔ 数字下标映射回归测试：SELECT
    /// 末尾由 timing_columns 动态拼入四列（下标 12~15），含列库验证全字段
    /// 映射（空串 error_code → NULL），缺列库验证降级（NULL / 0 占位，查询
    /// 不报错）。
    #[test]
    fn query_since_maps_timing_columns() {
        // 分支一：含四列的库（Claude / Codex 导入库、新版 ZCode 主库同构）
        let conn = zcode_like_db();
        conn.execute_batch(
            "ALTER TABLE model_usage ADD COLUMN status TEXT;
             ALTER TABLE model_usage ADD COLUMN error_code TEXT;
             ALTER TABLE model_usage ADD COLUMN retry_count INTEGER;
             ALTER TABLE model_usage ADD COLUMN timing_estimated INTEGER;
             INSERT INTO model_usage (started_at, model_id, provider_id, output_tokens,
                input_tokens, computed_total_tokens, status, error_code, retry_count, timing_estimated)
             VALUES (1000, 'm', 'p', 30, 0, 30, 'error', '', 2, 1),
                    (2000, 'm', 'p', 8, 0, 8, 'completed', '429', NULL, NULL);",
        )
        .unwrap();
        let rows = query_since_at(&conn, 0, 10).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].status.as_deref(), Some("error"));
        assert_eq!(rows[0].error_code, None, "空串 error_code 经 NULLIF 归 None");
        assert_eq!(rows[0].retry_count, 2);
        assert_eq!(rows[0].timing_estimated, Some(true));
        assert_eq!(rows[1].status.as_deref(), Some("completed"));
        assert_eq!(rows[1].error_code.as_deref(), Some("429"));
        assert_eq!(rows[1].retry_count, 0, "retry_count NULL 经 COALESCE 归 0");
        assert_eq!(rows[1].timing_estimated, None, "timing_estimated NULL 保持 None");

        // 分支二：缺四列的库（旧库同构）：降级 None / 0，查询不报错
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER, model_id TEXT, provider_id TEXT,
                input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
                cache_read_input_tokens INTEGER DEFAULT 0,
                cache_creation_input_tokens INTEGER DEFAULT 0,
                reasoning_tokens INTEGER DEFAULT 0,
                computed_total_tokens INTEGER DEFAULT 0);
             INSERT INTO model_usage VALUES (3000, 'm', 'p', 0, 300, 0, 0, 0, 300);",
        )
        .unwrap();
        let rows = query_since_at(&conn, 0, 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, None, "无 status 列应恒 None");
        assert_eq!(rows[0].error_code, None);
        assert_eq!(rows[0].retry_count, 0);
        assert_eq!(rows[0].timing_estimated, None);
    }

    /// UsageRow 同步契约（proto 10）：状态扩展字段序列化时非 None 输出、
    /// None 省略（skip_serializing_if），retry_count 恒输出（serde default
    /// 兜底旧服务端 / 旧客户端的缺键读取）。
    #[test]
    fn usage_row_serializes_timing_fields() {
        let full = UsageRow {
            service_tier: None,
            speed_evidence: None,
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
            source: "claude".into(),
            session_id: None,
            project_key: None,
            project_display: None,
            duration_ms: None,
            time_to_first_token_ms: None,
            status: Some("error".into()),
            error_code: Some("429".into()),
            retry_count: 3,
            timing_estimated: Some(true),
        };
        let json = serde_json::to_value(&full).unwrap();
        assert_eq!(json["status"], "error");
        assert_eq!(json["error_code"], "429");
        assert_eq!(json["retry_count"], 3);
        assert_eq!(json["timing_estimated"], true);

        // 未知态（kimi / dsh 等来源构造形态）：三字段省略、retry_count 仍输出
        let empty = UsageRow { status: None, error_code: None, retry_count: 0, timing_estimated: None, ..full };
        let json = serde_json::to_value(&empty).unwrap();
        assert!(json.get("status").is_none());
        assert!(json.get("error_code").is_none());
        assert!(json.get("timing_estimated").is_none());
        assert_eq!(json["retry_count"], 0);
    }

    fn insert_trend_row(conn: &Connection, started_at: i64, tokens: i64) {
        conn.execute(
            "INSERT INTO model_usage
                (started_at, model_id, provider_id, input_tokens, output_tokens,
                 cache_read_input_tokens, computed_total_tokens)
             VALUES (?1, 'm', 'p', 0, 0, 0, ?2)",
            rusqlite::params![started_at, tokens],
        )
        .unwrap();
    }

    /// 午夜重复取较早有效候选、伪候选过滤、缺失午夜从当天首个有效分钟起。
    #[test]
    fn local_midnight_resolution_handles_ambiguous_missing_and_skipped() {
        use chrono::{Duration, NaiveDate};
        let date = NaiveDate::from_ymd_opt(2024, 1, 1).unwrap();
        let midnight = date.and_hms_opt(0, 0, 0).unwrap();
        let pseudo = midnight - Duration::minutes(30);
        let roundtrip = |ms: i64| match ms {
            1_000 => Some(midnight),
            1_500 => Some(pseudo),
            2_000 => Some(midnight),
            _ => None,
        };
        assert_eq!(
            earliest_roundtrip_candidate(midnight, [2_000, 1_500, 1_000], roundtrip),
            Some(1_000),
            "重复午夜应取较早时间戳，伪候选必须丢弃"
        );

        let first = first_valid_day_start_with(date, &mut |naive| {
            (naive != midnight).then(|| naive.and_utc().timestamp_millis())
        })
        .expect("00:01 应为当天首个有效分钟");
        assert_eq!(first, date.and_hms_opt(0, 1, 0).unwrap().and_utc().timestamp_millis());
        assert!(first_valid_day_start_with(date, &mut |_| None).is_none());

        let skipped = NaiveDate::from_ymd_opt(2011, 12, 30).unwrap();
        let next = skipped.succ_opt().unwrap();
        let next_start = next.and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp_millis();
        let mut called_dates = Vec::new();
        let found = day_start_on_or_after_with(skipped, &mut |naive| {
            let day = naive.date();
            if called_dates.last() != Some(&day) {
                called_dates.push(day);
            }
            (day != skipped && naive.time() == chrono::NaiveTime::MIN)
                .then(|| naive.and_utc().timestamp_millis())
        });
        assert_eq!(found, Some(next_start), "整日跳过时推进到下一可表示日界");
        assert_eq!(called_dates, vec![skipped, next]);
        assert!(day_start_on_or_after_with(skipped, &mut |_| None).is_none());
    }

    /// 日桶严格按本地自然日推进，SQL 首尾裁到 [from, to)，空/反向为空。
    #[test]
    fn day_buckets_clip_and_stay_strictly_increasing() {
        use chrono::{Datelike as _, TimeZone as _};
        let anchor = chrono::Local
            .with_ymd_and_hms(2026, 1, 15, 12, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis();
        let d1 = day_bucket_start(anchor).expect("正常本地日界");
        let d2 = next_day_bucket_start(d1).expect("下一日界");
        let d3 = next_day_bucket_start(d2).expect("再下一日界");
        assert_eq!(day_bucket_start(anchor), Some(d1));
        assert_eq!(align_bucket_start(anchor, "day"), d1);
        assert!(d1 <= anchor && anchor < d2 && d2 < d3);
        let local = chrono::Local.timestamp_millis_opt(d1).single().unwrap();
        assert_eq!(
            bucket_label(d1, "day"),
            format!("{:02}-{:02}", local.month(), local.day())
        );

        let from = d1 + 1_234;
        let to = d2 + 5_678;
        let ranges: Vec<_> = DayBuckets::new(from, to).collect();
        assert_eq!(
            ranges,
            vec![
                DayBucketRange {
                    start_ms: d1,
                    query_from: from,
                    query_to: d2,
                },
                DayBucketRange {
                    start_ms: d2,
                    query_from: d2,
                    query_to: to,
                },
            ]
        );
        assert!(DayBuckets::new(from, from).next().is_none());
        assert!(DayBuckets::new(to, from).next().is_none());
        assert!(DayBuckets::new(i64::MIN, 0).next().is_none());
        assert_eq!(
            TrendRanges::new(from, to, "day", false, None)
                .map(|range| (range.start_ms, range.query_from, range.query_to))
                .collect::<Vec<_>>(),
            ranges
                .iter()
                .map(|range| (range.start_ms, range.query_from, range.query_to))
                .collect::<Vec<_>>()
        );

        let mut bounded = DayBuckets::new(0, i64::MAX);
        let mut previous = None;
        let mut count = 0;
        while let Some(range) = bounded.next() {
            if let Some(prev) = previous {
                assert!(range.start_ms > prev, "日桶必须严格推进");
            }
            assert_eq!(range.query_from, range.start_ms.max(0));
            assert!(range.query_from < range.query_to);
            previous = Some(range.start_ms);
            count += 1;
        }
        assert_eq!(count, MAX_DAY_BUCKETS);
    }

    /// 极值本地日期不可表示时返回空/有界结果，不因 naive_local 溢出 panic。
    #[test]
    fn local_day_extremes_do_not_panic() {
        use chrono::{DateTime, Utc};
        let max_ms = DateTime::<Utc>::MAX_UTC.timestamp_millis().saturating_sub(1);
        let min_ms = DateTime::<Utc>::MIN_UTC.timestamp_millis().saturating_add(1);
        let _ = day_bucket_start(max_ms);
        let _ = day_bucket_start(min_ms);
        let _ = next_day_bucket_start(max_ms);
        let _ = next_day_bucket_start(min_ms);
        assert!(DayBuckets::new(max_ms, i64::MAX).count() <= MAX_DAY_BUCKETS);
        assert!(DayBuckets::new(min_ms, i64::MAX).count() <= MAX_DAY_BUCKETS);
    }

    /// 小时趋势保持原始区间/裁剪/上限规则；步进防溢出，未设上限不被截断。
    #[test]
    fn trend_ranges_hour_semantics_and_overflow() {
        const HOUR: i64 = 3_600_000;
        let from = HOUR + 123;
        let to = 4 * HOUR + 456;
        let plain: Vec<_> = TrendRanges::new(from, to, "hour", false, None).collect();
        assert_eq!(plain.len(), 4);
        assert_eq!(
            plain[0],
            TrendBucketRange {
                start_ms: HOUR,
                query_from: HOUR,
                query_to: 2 * HOUR,
            }
        );
        let clipped: Vec<_> = TrendRanges::new(from, to, "hour", true, None).collect();
        assert_eq!(
            clipped[0],
            TrendBucketRange {
                start_ms: HOUR,
                query_from: from,
                query_to: 2 * HOUR,
            }
        );
        assert_eq!(clipped.last().unwrap().query_to, to);

        assert_eq!(
            TrendRanges::new(0, 5_001 * HOUR, "hour", false, None).count(),
            5_001
        );
        assert_eq!(
            TrendRanges::new(0, 5_001 * HOUR, "hour", false, Some(5_000)).count(),
            5_000
        );

        let block = (i64::MAX / HOUR) * HOUR;
        let near = block - 2 * HOUR;
        let end: Vec<_> = TrendRanges::new(near, i64::MAX, "hour", false, None).collect();
        assert_eq!(end.len(), 3);
        assert_eq!(end.last().unwrap().query_to, i64::MAX);
    }

    /// 日趋势按本地自然日分桶，SQL 严格裁到 [from,to)；连续两自然日
    /// 的次日零点前 1ms / 次日零点 / 结束前 1ms / 结束时刻分别归 1 和 6。
    #[test]
    fn query_trend_day_buckets_use_local_boundaries_and_clip_sql() {
        use chrono::TimeZone as _;
        const HOUR: i64 = 3_600_000;
        const MINUTE: i64 = 60_000;
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER, model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, computed_total_tokens INTEGER
            );",
        )
        .unwrap();

        for (year, month, day) in [
            (2026, 3, 8),
            (2026, 11, 1),
            (2026, 4, 5),
            (2026, 10, 4),
            (2011, 12, 29),
        ] {
            let noon = chrono::Local
                .with_ymd_and_hms(year, month, day, 12, 0, 0)
                .single()
                .unwrap()
                .timestamp_millis();
            let d1 = day_bucket_start(noon).unwrap();
            let d2 = next_day_bucket_start(d1).unwrap();
            let d3 = next_day_bucket_start(d2).unwrap();
            conn.execute("DELETE FROM model_usage", []).unwrap();
            insert_trend_row(&conn, d2 - 1, 1);
            insert_trend_row(&conn, d2, 2);
            insert_trend_row(&conn, d3 - 1, 4);
            insert_trend_row(&conn, d3, 8);
            let trend = query_trend_at(&conn, d1, d3, "day").unwrap();
            assert_eq!(
                trend.iter().map(|b| b.total_tokens).collect::<Vec<_>>(),
                vec![1, 6]
            );
            assert_eq!(
                trend.iter().map(|b| b.requests).collect::<Vec<_>>(),
                vec![1, 2]
            );
            assert_eq!(
                trend.iter().map(|b| b.label.as_str()).collect::<Vec<_>>(),
                vec![
                    bucket_label(d1, "day").as_str(),
                    bucket_label(d2, "day").as_str(),
                ]
            );

            // 首尾非整点窗口：from 前、to 后的数据不得混入首末桶。
            conn.execute("DELETE FROM model_usage", []).unwrap();
            let from = d2 - HOUR;
            let to = d2 + HOUR;
            insert_trend_row(&conn, d2 - 2 * HOUR, 100);
            insert_trend_row(&conn, from, 10);
            insert_trend_row(&conn, d2, 2);
            insert_trend_row(&conn, d2 + 30 * MINUTE, 20);
            insert_trend_row(&conn, d2 + 2 * HOUR, 200);
            let clipped = query_trend_at(&conn, from, to, "day").unwrap();
            assert_eq!(
                clipped.iter().map(|b| b.total_tokens).collect::<Vec<_>>(),
                vec![10, 22]
            );
            assert!(query_trend_at(&conn, to, to, "day").unwrap().is_empty());
            assert!(query_trend_at(&conn, to, from, "day").unwrap().is_empty());
        }

        let capped = query_trend_at(&conn, 0, i64::MAX, "day").unwrap();
        assert_eq!(capped.len(), MAX_DAY_BUCKETS);
        assert!(query_trend_at(&conn, i64::MIN, 0, "day").unwrap().is_empty());
    }

    /// HUD 精确小时窗按 [from, to) 裁剪首尾部分小时；普通查询仍保留整小时桶。
    #[test]
    fn query_hud_hour_trend_clips_partial_bounds_and_keeps_ordinary_full_hours() {
        const HOUR: i64 = 3_600_000;
        const MINUTE: i64 = 60_000;
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE model_usage (
                started_at INTEGER, model_id TEXT, provider_id TEXT,
                input_tokens INTEGER, output_tokens INTEGER,
                cache_read_input_tokens INTEGER, computed_total_tokens INTEGER
            );",
        )
        .unwrap();
        let insert =
            |started_at: i64, input: i64, output: i64, cache: i64, total: i64| {
                conn.execute(
                    "INSERT INTO model_usage
                        (started_at, model_id, provider_id, input_tokens, output_tokens,
                         cache_read_input_tokens, computed_total_tokens)
                     VALUES (?1, 'm', 'p', ?2, ?3, ?4, ?5)",
                    rusqlite::params![started_at, input, output, cache, total],
                )
                .unwrap();
            };

        let base = 1_797_386_400_000_i64; // UTC 整点
        let from = base + 30 * MINUTE;
        let to = from + 24 * HOUR;
        insert(from - 1, 80, 5, 5, 90);
        insert(from, 4, 3, 3, 10);
        insert(to - 1, 3, 1, 1, 5);
        insert(to, 50, 0, 0, 50);
        insert(to + 1, 60, 0, 0, 60);

        let hud = query_hud_hour_trend_at(&conn, from, to, None).unwrap();
        assert_eq!(hud.len(), 25, "非整点 24h 窗口横跨 25 个小时段");
        assert_eq!(hud[0].total_tokens, 10, "起点前 1ms 的 90 不得计入首段");
        assert_eq!(hud[0].requests, 1);
        assert_eq!(
            (
                hud[0].by_model[0].input_tokens,
                hud[0].by_model[0].output_tokens,
                hud[0].by_model[0].cache_read_tokens,
                hud[0].by_model[0].total_tokens,
            ),
            (4, 3, 3, 10)
        );
        assert_eq!(hud[24].total_tokens, 5);
        assert_eq!(hud[24].requests, 1);
        assert_eq!(
            (
                hud[24].by_model[0].input_tokens,
                hud[24].by_model[0].output_tokens,
                hud[24].by_model[0].cache_read_tokens,
                hud[24].by_model[0].total_tokens,
            ),
            (3, 1, 1, 5)
        );
        assert_eq!(
            hud.iter().map(|bucket| bucket.total_tokens).sum::<i64>(),
            15,
            "结束时刻及其后数据不得计入"
        );
        assert_eq!(hud[0].label, bucket_label(base, "hour"));
        assert_eq!(hud[24].label, bucket_label(base + 24 * HOUR, "hour"));

        let full = query_trend_at(&conn, from, to, "hour").unwrap();
        assert_eq!(full.len(), 25);
        assert_eq!(full[0].total_tokens, 100, "普通查询首桶保留整小时");
        assert_eq!(full[0].requests, 2);
        assert_eq!(full[24].total_tokens, 115, "普通查询末桶仍含整小时数据");
        assert_eq!(full[24].requests, 3);

        let aligned_base = base + 10 * 86_400_000;
        let aligned_to = aligned_base + 86_400_000;
        insert(aligned_base - 1, 80, 5, 5, 90);
        insert(aligned_base, 4, 3, 3, 10);
        insert(aligned_to - 1, 3, 1, 1, 5);
        insert(aligned_to, 50, 0, 0, 50);
        insert(aligned_to + 1, 60, 0, 0, 60);
        let aligned = query_hud_hour_trend_at(&conn, aligned_base, aligned_to, None).unwrap();
        assert_eq!(aligned.len(), 24, "整点 24h 窗口保持 24 桶");
        assert_eq!(aligned[0].total_tokens, 10);
        assert_eq!(aligned[23].total_tokens, 5);
        assert_eq!(
            aligned.iter().map(|bucket| bucket.total_tokens).sum::<i64>(),
            15
        );

        assert!(query_hud_hour_trend_at(&conn, from, from, None)
            .unwrap()
            .is_empty());
        assert!(query_hud_hour_trend_at(&conn, to, from, None)
            .unwrap()
            .is_empty());
    }
}
