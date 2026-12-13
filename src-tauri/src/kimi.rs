//! Kimi Code 用量统计模块。
//!
//! 数据来源：Kimi Code CLI 把每个会话记录在
//! ~/.kimi-code/sessions/<sessionId>/agents/<agentId>/wire.jsonl
//! （append-only，每行一个 JSON 事件；首行为会话 metadata，其余为 llm.request /
//! usage.record 等事件，本模块只关心最后一种）。token 用量在 type=usage.record
//! 行：usage.{inputOther, output, inputCacheRead, inputCacheCreation} 四项之和
//! 即总量，time 为毫秒时间戳，模型名直接取行内 model 字段。
//!
//! 与 Claude 模块的关键差异：
//! - **session_id 提取**：所有会话文件都叫 wire.jsonl，无法像 Claude 那样用
//!   文件名区分会话，改用路径回溯——仅当结构严格符合 sessions/<sessionId>/
//!   agents/<agentId>/wire.jsonl 时取 sessionId 目录名；嵌套/非标准布局退回
//!   文件全路径做全局唯一兜底。
//! - **去重键**：usage.record 行无唯一 id（不同于 Claude 的 message.id），用
//!   "<session_id>|<文件相对路径>|<usage 序号>"三段，序号只对 usage.record 行
//!   递增且按文件隔离（同一 session 下多个 agent 文件不得共享序号序列）；
//!   续读从该文件已入库最大序号恢复，文件被重写（变短）时从 0 重计，
//!   UNIQUE 键 + "总量更大者胜" upsert 保证幂等。
//! - **耗时数据**：TTFT 与流式时长来自 type=transcript.ops 行的 step.upsert
//!   （step.llmTiming.llmFirstTokenLatencyMs / llmStreamDurationMs，同一
//!   (turnId, stepId) 后到的 upsert 全字段覆盖先到的），入 step_meta 表供
//!   悬浮窗生成中判定 / TTFT / 生成口径速度聚合；旧版 CLI / 旧会话无该事件
//!   时 step_meta 为空，功能自然回退请求平均口径（≈），不报错。总耗时仍用
//!   事件时间差推算：同文件内顺序处理时维护"最近一条 llm.request 的 time"，
//!   usage.record 到来时取差值作 duration_ms——连续多条 llm.request（重试）
//!   天然取最近一条即成功那次；差值 <100ms 或 >600s（10 分钟）或无前置
//!   请求视为脏配对写 NULL，不兜底。
//! - **额度来源**：会话文件里没有 rate_limits，订阅额度实时调
//!   GET {apiBase}/usages（Kimi Code CLI 内部同款）。域名按 CLI 的
//!   ~/.kimi-code/region 分流：global → api.kimi.ai/coding/v1，否则（含
//!   文件缺失）默认 api.kimi.com/coding/v1。凭据只读 Kimi Code CLI 的
//!   ~/.kimi-code/credentials/*.json：OAuth 结构（access_token + expires_at +
//!   refresh_token 三者齐全）的 access_token 有效期仅 15 分钟且只有 CLI
//!   运行时才刷新，应用打开时大概率已过期，故过期时用 refresh_token 调
//!   POST {oauthHost}/api/oauth/token 换新——新 token 只存内存缓存，绝不
//!   写回凭据文件（CLI 自己管理该文件，应用只读；refresh_token 实测非
//!   rotation 型可复用，内存刷新不影响 CLI）。refresh_token 一旦被服务端判失效
//!   （invalid_grant），自动续期永远不可能成功，故两条链路都有失效熔断
//!   （见「OAuth 自动续期熔断」段）：连续多次「需重登」失败后停止重试。
//!
//! 实现方式与 claude.rs 同构：原始 jsonl 只读 + 派生自有库 ~/.agenthud/kimi.sqlite
//! （更名前 ~/.zbar，启动自动迁移），file_progress 偏移增量续读。

use rusqlite::{Connection, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::db;
use crate::pricing::config_dir;

// ===== 路径定位 =====

/// Kimi sessions 目录路径（不做存在性检查，供诊断展示）。
/// 环境变量 ZBAR_KIMI_HOME（指向 .kimi-code 根目录）优先，否则 ~/.kimi-code/sessions。
fn sessions_dir_path() -> PathBuf {
    if let Ok(home) = std::env::var("ZBAR_KIMI_HOME") {
        let home = home.trim();
        if !home.is_empty() {
            return PathBuf::from(home).join("sessions");
        }
    }
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    home.join(".kimi-code").join("sessions")
}

/// 定位 Kimi 会话目录。目录不存在返回友好中文错误（调用方按需容错降级）。
pub fn sessions_dir() -> Result<PathBuf, String> {
    let p = sessions_dir_path();
    if p.is_dir() {
        Ok(p)
    } else {
        Err(format!(
            "未找到 Kimi Code 会话目录: {}。请确认 Kimi Code CLI 已安装并使用过，或设置 ZBAR_KIMI_HOME 环境变量指向 .kimi-code 根目录。",
            p.display()
        ))
    }
}

/// 自有导入库路径：~/.agenthud/kimi.sqlite（更名前 ~/.zbar，启动自动迁移）
pub(crate) fn kimi_db_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("kimi.sqlite"))
}

/// 会话窗口查询（query_window_sessions）内层活跃扫查的行数上限（窗口内
/// 最近 N 笔请求，started_at 降序 LIMIT）：窗口内行数可能很大，以最近 N
/// 笔为界保证查询成本有硬上限；最新会话（排序前几名）必然在内层结果中
const WINDOW_SCAN_ROWS: i64 = 2000;

/// 生成中判定的 step 新鲜度窗口（毫秒）：CLI 被杀 / 崩溃时 running 的 step
/// 永远停留在 running（不会再有 completed 覆盖），超过该窗口仍 running 的
/// step 视为陈旧残留，回退空闲，防止误判常驻"生成中"。
const GENERATING_FRESH_MS: i64 = 10 * 60_000;

/// 打开（必要时创建）导入库并确保表结构就绪。这是自有库，读写均可用。
/// 与 claude.sqlite 同构，含 duration_ms 列（值来自 llm.request→usage.record
/// 事件时间差，口径见模块头）；无 TTFT 列（无数据源）。旧库缺列时 ALTER
/// 补加（见 ensure_duration_column），不重建、不丢已导入数据。
///
/// 去重键 dedupe_key（全局唯一）："<session_id>|<文件相对路径>|<usage 序号>"。
/// usage.record 行无唯一 id，序号只对 usage.record 行递增，且必须按文件隔离
/// （同一 session 的 agents/<agentId>/ 多个 wire.jsonl 共享 sessionId）。文件被
/// 重写（变短）时序号从 0 重计，重放行与该文件旧行撞相同键，靠"总量更大者
/// 胜"的 upsert 幂等去重。被覆盖的行 updated_at 记录修订时间，为将来同步
/// 补传预留（与 claude.rs 语义一致）。
fn open_kimi_db() -> Result<Connection, String> {
    let dir = config_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    open_kimi_db_at(&kimi_db_path()?)
}

/// 进程内串行化补列迁移（claude.rs SCHEMA_MIGRATION_LOCK 同款思路）：
/// 升级后首次启动多个查询命令并发 open，避免同时判缺列 + 交错重复 ALTER
/// （第二个 ALTER 会因列已存在而报错）。
static ENSURE_DURATION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// 在指定路径打开（必要时创建）导入库。表结构与生产库完全一致，
/// 供测试注入临时库文件（不触碰真实 ~/.agenthud/kimi.sqlite）。
fn open_kimi_db_at(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("打开 Kimi 导入库失败: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|e| format!("设置 busy_timeout 失败: {e}"))?;

    // synchronous=NORMAL 取舍：WAL 模式下仅在 checkpoint 时 fsync，掉电至多
    // 丢最后一个提交的事务；file_progress 与数据行同事务、丢失后一起回退，
    // 幂等重导即可补齐——统计型数据可接受，换来批量导入的写放大大幅下降。
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         CREATE TABLE IF NOT EXISTS model_usage (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            dedupe_key TEXT NOT NULL,
            started_at INTEGER NOT NULL,
            model_id TEXT NOT NULL DEFAULT '',
            provider_id TEXT NOT NULL DEFAULT 'kimi',
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
            cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
            reasoning_tokens INTEGER NOT NULL DEFAULT 0,
            computed_total_tokens INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER,
            updated_at INTEGER NOT NULL DEFAULT 0,
            UNIQUE(dedupe_key)
         );
         CREATE INDEX IF NOT EXISTS idx_kimi_model_usage_started ON model_usage(started_at);
         CREATE INDEX IF NOT EXISTS idx_kimi_model_usage_updated ON model_usage(updated_at);
         CREATE INDEX IF NOT EXISTS idx_kimi_mu_session ON model_usage(session_id);
         CREATE TABLE IF NOT EXISTS file_progress (
            path   TEXT    PRIMARY KEY,
            offset INTEGER NOT NULL,
            size   INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS session_meta (
            session_id  TEXT PRIMARY KEY,
            cwd         TEXT,
            project_key TEXT,
            captured_at INTEGER
         );
         CREATE TABLE IF NOT EXISTS step_meta (
            session_id TEXT NOT NULL,
            file_path  TEXT    NOT NULL,   -- wire.jsonl 相对路径（与 dedupe_key 文件段同口径）
            turn_id    INTEGER NOT NULL,
            step_key   TEXT    NOT NULL,   -- stepId 原值的字符串化
            state      TEXT    NOT NULL,   -- running/completed/interrupted/failed
            started_at INTEGER,            -- startedAt ISO 解析后的毫秒；失败 NULL
            ended_at   INTEGER,            -- endedAt ISO 解析后的毫秒；失败 NULL
            ttft_ms    REAL,               -- llmTiming.llmFirstTokenLatencyMs
            stream_ms  REAL,               -- llmTiming.llmStreamDurationMs
            output_tokens INTEGER NOT NULL DEFAULT 0,  -- step usage.output（生成速度分子）
            updated_at INTEGER NOT NULL DEFAULT 0,     -- 事件行 time（毫秒），覆盖时取 max
            PRIMARY KEY (file_path, turn_id, step_key)
         );
         CREATE INDEX IF NOT EXISTS idx_kimi_step_meta_session ON step_meta(session_id);",
    )
    .map_err(|e| format!("初始化 Kimi 导入库失败: {e}"))?;
    ensure_duration_column(&conn)?;
    Ok(conn)
}

/// 补列迁移：升级前创建的旧库 model_usage 无 duration_ms 列时
/// ALTER TABLE ADD COLUMN 补加（允许 NULL，旧行自然为 NULL）。加列保留
/// 既有数据与 file_progress 偏移，无需重导；新库已由 CREATE TABLE 直接
/// 带列，不走 ALTER 分支。
fn ensure_duration_column(conn: &Connection) -> Result<(), String> {
    let lock = ENSURE_DURATION_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if db::has_column(conn, "model_usage", "duration_ms") {
        return Ok(());
    }
    conn.execute_batch("ALTER TABLE model_usage ADD COLUMN duration_ms INTEGER")
        .map_err(|e| format!("迁移 Kimi 导入库（补 duration_ms 列）失败: {e}"))
}

// ===== jsonl 行解析结构（未知字段自动忽略，巨型请求行不会物化）=====

/// wire.jsonl 单行事件。只取关心的类型/模型/用量/毫秒时间戳。
#[derive(Debug, Deserialize)]
struct WireLine {
    #[serde(rename = "type", default)]
    line_type: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    usage: Option<UsagePayload>,
    /// 毫秒时间戳（usage.record 行自带，直接使用，无需时区换算）
    #[serde(default)]
    time: Option<i64>,
}

/// 单次 API 调用的 token 用量。字段映射到 zcode 口径：
/// inputOther→input、output→output、inputCacheRead→cache_read、
/// inputCacheCreation→cache_creation；无独立 reasoning 字段（恒 0），
/// 无 total 字段（四项之和即总量）。
#[derive(Debug, Default, Deserialize)]
struct UsagePayload {
    #[serde(rename = "inputOther", default)]
    input_other: i64,
    #[serde(default)]
    output: i64,
    #[serde(rename = "inputCacheRead", default)]
    input_cache_read: i64,
    #[serde(rename = "inputCacheCreation", default)]
    input_cache_creation: i64,
}

impl UsagePayload {
    fn computed_total(&self) -> i64 {
        self.input_other + self.output + self.input_cache_read + self.input_cache_creation
    }
}

/// transcript.ops 事件行（宽松解析：字段全 Option + default，未知字段自动
/// 忽略，CLI 协议演进自然兼容）。形态：
/// `{type:"transcript.ops", agent_id?, ops: TranscriptOperation[], seq?, time?}`。
/// 本模块只消费 `op === "step.upsert"`（step 状态与 llmTiming 是悬浮窗生成
/// 中判定 / TTFT / 生成口径速度的数据源），其余 op（turn/frame/marker/task/
/// todo 等）靠 ops 数组内逐条过滤跳过。注意外层事件字段是 snake_case，step
/// 内字段是 camelCase。
#[derive(Debug, Default, Deserialize)]
struct TranscriptOpsLine {
    #[serde(default)]
    ops: Vec<StepUpsertOp>,
}

/// ops 数组单条操作。只关心 op = "step.upsert"；其余 op 的字段反序列化为
/// 全 None（宽松容错），由调用方按 op 名过滤，不入库。
#[derive(Debug, Default, Deserialize)]
struct StepUpsertOp {
    #[serde(default)]
    op: Option<String>,
    /// 事件层 turnId（step 内另有 turnId，两者取先非空者优先）
    #[serde(rename = "turnId", default)]
    turn_id: Option<i64>,
    #[serde(default)]
    step: Option<StepPayload>,
}

/// step.upsert 的 step 载荷（camelCase 字段；字段缺省不报错防协议演进）。
#[derive(Debug, Default, Deserialize)]
struct StepPayload {
    /// stepId 原值（string | number），step_meta 主键组成部分；缺失/空串/
    /// 其他类型跳过该 op（无法安全构成主键）
    #[serde(rename = "stepId", default)]
    step_id: Option<serde_json::Value>,
    #[serde(rename = "turnId", default)]
    turn_id: Option<i64>,
    /// running | completed | interrupted | failed；未知值原样入库，查询侧
    /// 只认 running（生成中）与 completed（TTFT）
    #[serde(default)]
    state: Option<String>,
    /// ISO8601 字符串（RFC3339 解析，失败置 None——同 resetTime 口径）
    #[serde(rename = "startedAt", default)]
    started_at: Option<String>,
    #[serde(rename = "endedAt", default)]
    ended_at: Option<String>,
    #[serde(default)]
    usage: Option<StepUsagePayload>,
    #[serde(rename = "llmTiming", default)]
    llm_timing: Option<LlmTimingPayload>,
}

/// step 级用量（只取 output 作生成速度分子，其余字段忽略）。
#[derive(Debug, Default, Deserialize)]
struct StepUsagePayload {
    #[serde(default)]
    output: i64,
}

/// step 级 LLM 计时。llmFirstTokenLatencyMs 即 TTFT，llmStreamDurationMs
/// 为流式生成时长（毫秒），两者是生成口径速度的分子分母来源。
#[derive(Debug, Default, Deserialize)]
struct LlmTimingPayload {
    #[serde(rename = "llmFirstTokenLatencyMs", default)]
    first_token_latency_ms: Option<f64>,
    #[serde(rename = "llmStreamDurationMs", default)]
    stream_duration_ms: Option<f64>,
}

/// stepId 原值 → 字符串化主键段：字符串原样（空串拒绝）、数字 to_string、
/// 其余类型 None（跳过该 op，防脏数据构成不可预测的键）。
fn step_key_of(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(s) if !s.is_empty() => Some(s.clone()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// 从 wire.jsonl 路径提取会话标识。
/// 标准层级为 sessions/<sessionId>/agents/<agentId>/wire.jsonl，但文件名恒为
/// wire.jsonl（与 Claude 的 <uuid>.jsonl 不同），无法用 file_stem 区分会话，
/// 改用路径回溯。仅当结构严格符合标准层级（agents 目录的父级恰为 sessions
/// 根）时才取 sessionId 目录名；嵌套/非标准布局（如 sessions/<sid>/sub/
/// agents/<ag>/wire.jsonl 会回溯到中间目录名，不同会话的同名中间目录会共享
/// session_id）一律退回文件全路径做全局唯一兜底。
fn session_id_from_path(path: &Path, sessions_root: &Path) -> String {
    let agents_dir = path
        .parent() // <agentId>
        .and_then(|p| p.parent()); // agents
    let session_dir = agents_dir.and_then(|p| p.parent()); // <sessionId>
    let is_standard = agents_dir
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy() == "agents")
        .unwrap_or(false)
        // sessionId 目录的父级必须恰为 sessions 根（第 4 层校验）
        && session_dir
            .and_then(|p| p.parent())
            .map(|g| g == sessions_root)
            .unwrap_or(false);
    if is_standard {
        if let Some(name) = session_dir.and_then(|p| p.file_name()) {
            let sid = name.to_string_lossy().to_string();
            if !sid.is_empty() {
                return sid;
            }
        }
    }
    path.to_string_lossy().to_string()
}

/// 读取 wire.jsonl 前 N 行，取首个含 environmentDisclosure.cwd 的行。
/// 该字段挂在文件头部的环境披露事件上（实测在第 3 行左右，位置不保证），
/// 用宽松的 serde_json::Value 解析（行 type 不固定，不强校验）。
fn read_wire_cwd(path: &Path, max_lines: usize) -> Option<String> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).ok()?;
    for line in std::io::BufReader::new(file).lines().take(max_lines).flatten() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if let Some(cwd) = value
            .get("environmentDisclosure")
            .and_then(|env| env.get("cwd"))
            .and_then(|c| c.as_str())
            .map(str::trim)
            .filter(|c| !c.is_empty())
        {
            return Some(cwd.to_string());
        }
    }
    None
}

/// 写入/补齐会话的项目维度记录（幂等，与 codex.rs upsert_session_meta 同款）。
/// - 首次：直接插入（cwd 缺失时 project_key 存 NULL，作哨兵防止重复扫描）；
/// - 冲突：仅当库内 project_key 仍为 NULL 且新值非 NULL 时补上（同一 session
///   后续 agent 文件带 cwd 时可自愈早期哨兵行），已有值绝不覆盖。
fn upsert_session_meta(
    tx: &rusqlite::Transaction<'_>,
    session_id: &str,
    cwd_raw: Option<&str>,
) -> Result<(), String> {
    let project_key = cwd_raw.and_then(crate::projects::normalize_cwd);
    tx.execute(
        "INSERT INTO session_meta (session_id, cwd, project_key, captured_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(session_id) DO UPDATE SET
            cwd = COALESCE(excluded.cwd, session_meta.cwd),
            project_key = COALESCE(excluded.project_key, session_meta.project_key),
            captured_at = excluded.captured_at
         WHERE session_meta.project_key IS NULL AND excluded.project_key IS NOT NULL",
        rusqlite::params![
            session_id,
            cwd_raw,
            project_key,
            chrono::Local::now().timestamp_millis()
        ],
    )
    .map_err(|e| format!("写入 Kimi 会话项目维度失败: {e}"))?;
    Ok(())
}

/// step_meta 的 upsert SQL（与 upsert_step_meta 分离定义：语句由
/// import_one_file 在解析循环前 prepare 一次复用，避免每行重复解析 SQL）。
const STEP_META_UPSERT_SQL: &str = "INSERT INTO step_meta
            (session_id, file_path, turn_id, step_key, state, started_at, ended_at,
             ttft_ms, stream_ms, output_tokens, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(file_path, turn_id, step_key) DO UPDATE SET
            session_id = excluded.session_id,
            state = excluded.state,
            started_at = excluded.started_at,
            ended_at = excluded.ended_at,
            ttft_ms = excluded.ttft_ms,
            stream_ms = excluded.stream_ms,
            output_tokens = excluded.output_tokens,
            updated_at = MAX(step_meta.updated_at, excluded.updated_at)";

/// 写入/覆盖一条 step.upsert（upsert 幂等语义：同一 (file_path, turn_id,
/// step_key) 的 step 会被 CLI 多次 upsert——state 从 running → completed，
/// llmTiming 在完成后才填充——每次都是独立事件行追加，后到的全字段覆盖
/// 先到的；仅 updated_at 取 max 保持单调，防御乱序/重放把时间戳带回退）。
/// - session_id 由调用方按该文件目录归属直接传入（与 usage 导入同源），
///   存列不靠路径推导，查询侧免 JOIN；
/// - turnId 优先取 step 内的，缺失回退事件层的；
/// - startedAt/endedAt 为 ISO 字符串，RFC3339 解析失败置 NULL（不报错）；
/// - stepId 缺失/空串/其他类型直接跳过（无法安全构成主键）；
/// - SQL 语句由调用方 prepare 一次传入（STEP_META_UPSERT_SQL）。
fn upsert_step_meta(
    stmt: &mut rusqlite::Statement<'_>,
    session_id: &str,
    file_key: &str,
    op: &StepUpsertOp,
    step: &StepPayload,
    event_time_ms: i64,
) -> Result<(), String> {
    let Some(step_key) = step.step_id.as_ref().and_then(step_key_of) else {
        return Ok(());
    };
    let Some(turn_id) = step.turn_id.or(op.turn_id) else {
        return Ok(());
    };
    let state = step.state.clone().unwrap_or_default();
    let started_at = step.started_at.as_deref().and_then(parse_reset_time_ms);
    let ended_at = step.ended_at.as_deref().and_then(parse_reset_time_ms);
    let ttft_ms = step.llm_timing.as_ref().and_then(|t| t.first_token_latency_ms);
    let stream_ms = step
        .llm_timing
        .as_ref()
        .and_then(|t| t.stream_duration_ms);
    let output_tokens = step.usage.as_ref().map(|u| u.output).unwrap_or(0);
    stmt.execute(rusqlite::params![
        session_id,
        file_key,
        turn_id,
        step_key,
        state,
        started_at,
        ended_at,
        ttft_ms,
        stream_ms,
        output_tokens,
        event_time_ms,
    ])
    .map_err(|e| format!("写入 Kimi step 状态失败: {e}"))?;
    Ok(())
}

// ===== 增量导入 =====

/// 导入互斥锁：面板查询 / 托盘标题刷新可能并发触发导入，串行化避免同一
/// 文件被双份解析（唯一键可去重，但重复 IO 浪费）。
static IMPORT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn import_lock() -> &'static Mutex<()> {
    IMPORT_LOCK.get_or_init(|| Mutex::new(()))
}

/// 上次导入时间（节流用）。各查询入口都会触发导入，前端 30s 一轮 × 多个
/// 命令会放大扫描次数；会话文件分钟级追加，5 秒节流足够实时。
static LAST_IMPORT_AT: OnceLock<Mutex<Option<std::time::Instant>>> = OnceLock::new();

fn last_import_at() -> &'static Mutex<Option<std::time::Instant>> {
    LAST_IMPORT_AT.get_or_init(|| Mutex::new(None))
}

/// 增量导入（查询入口用，5 秒节流；失败也计入节流窗口，避免故障时重试风暴）。
pub fn import_incremental() -> Result<(), String> {
    {
        let mut last = last_import_at()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if last.map(|t| t.elapsed() < std::time::Duration::from_secs(5)) == Some(true) {
            return Ok(());
        }
        *last = Some(std::time::Instant::now());
    }
    import_incremental_force()
}

/// 递归收集 sessions 目录下所有 wire.jsonl。
/// 层级为 <sessionId>/agents/<agentId>/wire.jsonl，防御性下钻 6 层。
/// 结果排序保证导入顺序稳定。
fn collect_session_files(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if depth > 0 {
                collect_session_files(&path, depth - 1, out);
            }
        } else {
            let name = entry.file_name();
            if name.to_string_lossy() == "wire.jsonl" {
                out.push(path);
            }
        }
    }
}

/// 增量导入（不节流）：遍历 sessions 目录，把每个 wire.jsonl 新增部分解析入库。
/// - file_progress 记录"已处理到的字节偏移"（对齐完整行末尾）；文件变短
///   （被重写）时从头重新解析，UNIQUE 键保证幂等。
/// - 每个文件一个事务：中途崩溃/失败整体回滚，下次从旧偏移重来
///   （run_import_files）。
/// - 单文件失败只记日志跳过，不阻断其他文件。
pub fn import_incremental_force() -> Result<(), String> {
    let dir = sessions_dir()?;
    let db_path = kimi_db_path()?;
    import_incremental_into(&dir, &db_path)
}

/// 导入驱动：每个文件一个事务（保持旧原子性边界——文件中途失败
/// （读取/写入/磁盘异常）时该文件已写行整体回滚，下次从旧偏移重导，
/// 续读的序号恢复始终基于干净数据，绝不产生序号漂移的孤儿行）。
/// - import 闭包返回 Err 时本函数记日志并丢弃事务（drop 即回滚），
/// 不阻断其他文件（对齐原有「单文件失败跳过」语义）；
/// - commit 失败同样记日志继续（该文件随事务回滚，下次重试）；
/// - prepared statement 复用不受影响：语句在 import_one_file 内按文件
/// prepare，提交由本函数在语句析构后进行。
/// 注：WAL + synchronous=NORMAL 下 commit 不再逐次 fsync，单文件事务的
/// 提交开销已足够低，无需为此上移事务边界引入孤儿行风险。
fn run_import_files<F>(
    conn: &mut Connection,
    files: &[PathBuf],
    fail_log_prefix: &str,
    import: F,
) -> Result<(), String>
where
    F: Fn(&mut Transaction<'_>, &Path) -> Result<(), String>,
{
    for path in files {
        let mut tx = conn
            .transaction()
            .map_err(|e| format!("开启导入事务失败: {e}"))?;
        if let Err(e) = import(&mut tx, path) {
            // 丢弃事务（循环体末尾 drop）→ 本文件已写行整体回滚
            eprintln!(
                "[agenthud-kimi] {fail_log_prefix} {} 失败（已回滚，下次重试）: {e}",
                path.display()
            );
            continue;
        }
        if let Err(e) = tx.commit() {
            eprintln!(
                "[agenthud-kimi] 提交导入事务失败（{}，下次重试）: {e}",
                path.display()
            );
        }
    }
    Ok(())
}

/// 导入内核：指定 sessions 目录与库文件（生产入口的参数化版本，
/// 供测试注入临时目录与临时 sqlite，不依赖真实 ~/.kimi-code 与 ~/.agenthud）。
fn import_incremental_into(dir: &Path, db_path: &Path) -> Result<(), String> {
    let _guard = import_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut conn = open_kimi_db_at(db_path)?;

    let mut progress: HashMap<String, (u64, u64)> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, offset, size FROM file_progress")
            .map_err(|e| format!("读取导入进度失败: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(|e| format!("读取导入进度失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取导入进度失败: {e}"))?;
        for (p, off, sz) in rows {
            progress.insert(p, (off.max(0) as u64, sz.max(0) as u64));
        }
    }

    let mut files = Vec::new();
    collect_session_files(&dir, 6, &mut files);
    files.sort();

    run_import_files(&mut conn, &files, "导入", |tx, path| {
        let key = path.to_string_lossy().to_string();
        let known = progress.get(&key).copied();
        // 文件维度标识：相对 sessions 根的规范化路径（strip 失败退回全路径）。
        // 同一 session 的 agents/<agentId>/ 下多个 wire.jsonl 共享 sessionId，
        // 去重键的序号序列必须按文件隔离，防止第二个 agent 文件首导（known
        // 为 None、序号从 0 重计）与第一个文件撞键被"总量更大者胜"静默吞掉
        let file_key = path
            .strip_prefix(dir)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| path.to_string_lossy().to_string());
        import_one_file(tx, dir, path, &file_key, known)
    })?;

    // 存量会话项目维度回填（节流 + 每批限量，幂等说明见函数注释）。
    // 仅生产路径触发；测试注入的临时目录/临时库不走回填（不触碰真实
    // sessions 目录，保持单测隔离）。
    if db_path == kimi_db_path()?.as_path() {
        if let Err(e) = backfill_session_meta_locked(&mut conn, dir) {
            eprintln!("[agenthud-kimi] 会话项目维度回填失败（下次重试）: {e}");
        }
    }
    Ok(())
}

/// 上次会话项目维度回填时间（节流用）。
static LAST_SESSION_META_BACKFILL_AT: OnceLock<Mutex<Option<std::time::Instant>>> = OnceLock::new();

/// 存量会话项目维度回填（调用方必须已持有 import_lock）。
///
/// 幂等性保证（重复调用不重复读文件）：
/// - 只选 model_usage 中存在、session_meta 中完全缺失的会话（LEFT JOIN NULL
///   过滤），已回填过的会话天然不在候选集里；
/// - 每个候选会话无论是否找到 cwd 都写入 session_meta（找不到时 project_key
///   为 NULL 的哨兵行），下一轮候选查询即把它排除，同一会话只做一次头部扫描；
/// - upsert 的冲突分支仅在「库内 project_key 为 NULL 且新值非空」时补值，
///   重复执行不会覆盖已回填的值；
/// - 30 秒节流 + 每批最多 500 个会话，量大时靠多轮调用分批消化。
fn backfill_session_meta_locked(conn: &mut Connection, sessions_root: &Path) -> Result<usize, String> {
    {
        let mut last = LAST_SESSION_META_BACKFILL_AT
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if last.map(|t| t.elapsed() < std::time::Duration::from_secs(30)) == Some(true) {
            return Ok(0);
        }
        *last = Some(std::time::Instant::now());
    }

    let missing: Vec<String> = {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT mu.session_id
                 FROM model_usage mu
                 LEFT JOIN session_meta sm ON sm.session_id = mu.session_id
                 WHERE sm.session_id IS NULL
                 LIMIT 500",
            )
            .map_err(|e| format!("查询待回填 Kimi 会话失败: {e}"))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| format!("查询待回填 Kimi 会话失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("查询待回填 Kimi 会话失败: {e}"))?;
        rows
    };
    if missing.is_empty() {
        return Ok(0);
    }

    // session_id → 源文件映射（session_id_from_path 的两种形态都覆盖：
    // 标准布局取 sessionId 目录名，非标准布局兜底为文件全路径）。
    let mut files = Vec::new();
    collect_session_files(sessions_root, 6, &mut files);
    let mut by_session: HashMap<String, &Path> = HashMap::new();
    for path in &files {
        by_session
            .entry(session_id_from_path(path, sessions_root))
            .or_insert(path);
    }

    let tx = conn
        .transaction()
        .map_err(|e| format!("开启 Kimi 回填事务失败: {e}"))?;
    for session_id in &missing {
        let cwd = by_session
            .get(session_id.as_str())
            .and_then(|path| read_wire_cwd(path, 50));
        upsert_session_meta(&tx, session_id, cwd.as_deref())?;
    }
    tx.commit()
        .map_err(|e| format!("提交 Kimi 回填事务失败: {e}"))?;
    Ok(missing.len())
}

/// 存量会话项目维度回填（公开入口，项目浏览器查询前调用）。
/// 与增量导入共用 IMPORT_LOCK 串行；内部自带节流与分批限量。
pub fn backfill_session_meta() -> Result<usize, String> {
    let _guard = import_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = sessions_dir()?;
    let mut conn = open_kimi_db()?;
    backfill_session_meta_locked(&mut conn, &dir)
}

/// 解析单个 wire.jsonl 的增量部分。known = 上次记录的 (offset, size)；
/// file_key = 相对 sessions 根的文件路径（去重键的文件维度，见调用方注释）。
/// 事务由调用方的 run_import_files 按文件提供（每文件一个，失败整体
/// 回滚，见 import_incremental_into）；行级 INSERT 与 step_meta upsert 在
/// 循环前 prepare 一次复用，避免每行重复解析 SQL。
fn import_one_file(
    tx: &Transaction<'_>,
    sessions_root: &Path,
    path: &Path,
    file_key: &str,
    known: Option<(u64, u64)>,
) -> Result<(), String> {
    let size = std::fs::metadata(path)
        .map_err(|e| format!("读取文件元信息失败: {e}"))?
        .len();

    // 无进度记录，或文件比记录时更短（被重写）→ 从头解析（唯一键幂等）
    let (start_offset, reparse) = match known {
        Some((off, prev_size)) if size >= prev_size => (off, false),
        _ => (0, true),
    };
    if !reparse && start_offset >= size {
        return Ok(()); // 文件无新增内容
    }

    let session_id = session_id_from_path(path, sessions_root);

    let mut file = std::fs::File::open(path).map_err(|e| format!("打开会话文件失败: {e}"))?;
    let mut reader = std::io::BufReader::new(&mut file);
    reader
        .seek(SeekFrom::Start(start_offset))
        .map_err(|e| format!("定位读取偏移失败: {e}"))?;

    // 项目维度：该会话尚无有效 project_key 时，单独读文件前 50 行找
    // environmentDisclosure.cwd（找到后 upsert 冲突分支不再触发；同一 session
    // 找不到 cwd 的后续 agent 文件每次导入最多重扫 50 行头部，量小可接受）。
    let has_project_key: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM session_meta
                          WHERE session_id = ?1 AND project_key IS NOT NULL)",
            rusqlite::params![session_id],
            |row| row.get(0),
        )
        .unwrap_or(false);
    if !has_project_key {
        let cwd = read_wire_cwd(path, 50);
        upsert_session_meta(&tx, &session_id, cwd.as_deref())?;
    }

    let mut pos = start_offset;
    let mut last_complete_end = start_offset;
    // usage.record 无唯一 id，去重键用"会话 + 文件 + usage 序号"三段：
    // - 文件段：同一 session 的 agents/<agentId>/ 多个 wire.jsonl 共享
    //   sessionId，序号若不带文件标识，第二个文件首次导入（known=None，
    //   序号从 0 重计）必然与第一个文件撞键，"总量更大者胜"会把小值行
    //   静默吞掉丢数据，故序号序列必须按文件隔离；
    // - 续读（文件增长）：从该文件已用的最大序号继续，避免 seq:N 与该文件
    //   历史行撞键错乱合并（撞键后"总量更大者胜"会把两条不同请求折叠成一条）；
    // - 重解析（文件变短被重写）：从 0 重计，重放行与该文件旧行撞相同键，
    //   靠"总量更大者胜"幂等去重。
    let mut line_seq: i64 = 0;
    if !reparse {
        let prefix = format!("{session_id}|{file_key}|");
        let keys: Vec<String> = {
            let mut stmt = match tx.prepare(
                "SELECT dedupe_key FROM model_usage WHERE session_id = ?1 AND dedupe_key LIKE ?2",
            ) {
                Ok(s) => s,
                Err(_) => return Err("准备序号恢复查询失败".into()),
            };
            let like = format!("{prefix}%");
            // 先绑定再 match：让 MappedRows 临时值在 stmt 之前析构
            let rows = stmt.query_map(rusqlite::params![session_id, like], |row| {
                row.get::<_, String>(0)
            });
            match rows {
                Ok(rows) => rows.filter_map(|r| r.ok()).collect(),
                Err(_) => Vec::new(),
            }
        };
        line_seq = keys
            .iter()
            .filter_map(|k| k.strip_prefix(&prefix))
            .filter_map(|s| s.parse::<i64>().ok())
            .max()
            .unwrap_or(0);
    }
    // 修订时间：同一键的新值覆盖旧值时打上修订标记（为将来同步补传预留）
    let now_ms = chrono::Local::now().timestamp_millis();

    // 行级语句预编译一次，循环内仅绑定执行（prepare 保留不可变借用，
    // commit 由调用方在语句析构后进行）
    let mut upsert_usage = tx
        .prepare(
            "INSERT INTO model_usage
                (session_id, dedupe_key, started_at, model_id, provider_id,
                 input_tokens, output_tokens, cache_read_input_tokens,
                 cache_creation_input_tokens, reasoning_tokens, computed_total_tokens,
                 duration_ms, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'kimi', ?5, ?6, ?7, ?8, 0, ?9, ?10, ?11)
             ON CONFLICT(dedupe_key) DO UPDATE SET
                started_at = excluded.started_at,
                model_id = excluded.model_id,
                input_tokens = excluded.input_tokens,
                output_tokens = excluded.output_tokens,
                cache_read_input_tokens = excluded.cache_read_input_tokens,
                cache_creation_input_tokens = excluded.cache_creation_input_tokens,
                computed_total_tokens = excluded.computed_total_tokens,
                duration_ms = excluded.duration_ms,
                updated_at = ?11
             WHERE excluded.computed_total_tokens > model_usage.computed_total_tokens",
        )
        .map_err(|e| format!("预编译用量写入语句失败: {e}"))?;
    let mut upsert_step = tx
        .prepare(STEP_META_UPSERT_SQL)
        .map_err(|e| format!("预编译 step 状态语句失败: {e}"))?;

    // 耗时配对状态：同文件顺序处理时维护"最近一条 llm.request 的 time"，
    // usage.record 到来时取差值作 duration_ms。作用域是单次导入循环——
    // 续读窗口内若无 llm.request（请求在上次已读部分）配不上就 NULL，
    // 不跨窗口猜测；连续多条 llm.request（重试）天然取最近一条。
    let mut last_request_time: Option<i64> = None;

    let mut buf: Vec<u8> = Vec::with_capacity(4096);
    loop {
        buf.clear();
        let n = reader
            .read_until(b'\n', &mut buf)
            .map_err(|e| format!("读取会话文件失败: {e}"))?;
        if n == 0 {
            break; // EOF
        }
        pos += n as u64;
        // 只把"完整行"（带换行符）计入进度：末尾半行留待下次追加完整后重读
        let complete = buf.last() == Some(&b'\n');
        if complete {
            last_complete_end = pos;
        }

        // 逐行容错：JSON 解析失败/字段异常只跳过该行（偏移仍推进）。
        // metadata 等非 usage.record 行全部忽略（protocol_version 不硬校验，
        // 未知行类型靠这里天然跳过，CLI 升级自然兼容）；llm.request 仅提取
        // time 供后续 usage.record 做耗时配对，本身不入库
        let Ok(line) = serde_json::from_slice::<WireLine>(&buf) else {
            continue;
        };
        if line.line_type.as_deref() == Some("llm.request") {
            if let Some(t) = line.time {
                last_request_time = Some(t);
            }
            continue;
        }
        // transcript.ops 行：逐条消费 step.upsert 维护 step_meta（生成中/
        // TTFT/生成口径速度数据源），其余 op 与解析失败的行整行跳过（偏移
        // 仍推进，不报错——旧版 CLI 无该事件时 step_meta 自然为空，功能
        // 回退请求平均口径）。宽松结构：未知字段/未知 op 一律忽略。
        if line.line_type.as_deref() == Some("transcript.ops") {
            if let Ok(ops_line) = serde_json::from_slice::<TranscriptOpsLine>(&buf) {
                for op in &ops_line.ops {
                    if op.op.as_deref() == Some("step.upsert") {
                        if let Some(step) = op.step.as_ref() {
                            upsert_step_meta(
                                &mut upsert_step,
                                &session_id,
                                file_key,
                                op,
                                step,
                                line.time.unwrap_or(0),
                            )?;
                        }
                    }
                }
            }
            continue;
        }
        if line.line_type.as_deref() != Some("usage.record") {
            continue;
        }
        // 无模型名无法归因到模型，跳过（偏移仍推进）
        let model = match line.model.as_deref() {
            Some(m) if !m.is_empty() => m.to_string(),
            _ => continue,
        };
        let Some(usage) = line.usage.as_ref() else {
            continue;
        };
        let total = usage.computed_total();
        if total <= 0 {
            // 0 值占位行 / 空调用，跳过
            continue;
        }
        // 没有时间戳无法归入统计区间，跳过（偏移仍推进）
        let Some(started_at) = line.time else {
            continue;
        };
        // 总耗时 = usage.record.time - 最近一条 llm.request.time。合理性
        // 过滤：无前置请求、差值 <100ms（同秒级脏配对）或 >600s（跨天脏
        // 配对）→ NULL（不参与速度聚合，不用其他值兜底顶替）
        let duration_ms = match last_request_time {
            Some(req_at) => {
                let diff = started_at - req_at;
                if (100..=600_000).contains(&diff) {
                    Some(diff)
                } else {
                    None
                }
            }
            None => None,
        };

        line_seq += 1;
        let dedupe_key = format!("{session_id}|{file_key}|{line_seq}");

        // 序号键在文件重写重放时会撞到旧行：仅当新行总量更大时覆盖，
        // 防御重放值意外回退为小值的脏数据。覆盖不改变自增 id（rowid 稳定），
        // 但打上 updated_at 修订标记；duration_ms 直写新值（新行胜出：
        // 重算后配不上就直写 NULL 抹掉旧值，避免新 tokens 混旧 duration
        // 得出错误的 TPS 样本；良性重放时重算结果相同无影响）。
        upsert_usage
            .execute(rusqlite::params![
                session_id,
                dedupe_key,
                started_at,
                model,
                usage.input_other,
                usage.output,
                usage.input_cache_read,
                usage.input_cache_creation,
                total,
                duration_ms,
                now_ms,
            ])
            .map_err(|e| format!("写入用量记录失败: {e}"))?;
    }
    drop(upsert_usage);
    drop(upsert_step);

    // 进度：对齐到最后一条完整行末尾（末尾半行下次重读，靠唯一键幂等）。
    // 与本文件数据行同事务提交，中途失败一起回滚（断点语义不变）。
    let key = path.to_string_lossy().to_string();
    tx.execute(
        "INSERT INTO file_progress (path, offset, size) VALUES (?1, ?2, ?3)
         ON CONFLICT(path) DO UPDATE SET offset = ?2, size = ?3",
        rusqlite::params![key, last_complete_end as i64, size as i64],
    )
    .map_err(|e| format!("记录导入进度失败: {e}"))?;

    Ok(())
}

// ===== 查询函数（与 claude.rs 同名同构，查 kimi.sqlite；查询前先增量导入）=====

/// 查询 [from_ms, to_ms) 内的统计（口径与 db::query_stats 完全一致）。
/// 速度口径：duration_ms 为 llm.request→usage.record 事件时间差（合理性
/// 过滤后配不上的行为 NULL，不参与速度均值）；无流式首 token 事件，
/// TTFT 恒 None（同 Claude 只有总耗时的口径）。
pub fn query_stats(from_ms: i64, to_ms: i64) -> Result<db::Stats, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    // 防御式按列有无降级（迁移后恒有列，与 claude.rs 同款写法）
    let speed =
        db::speed_agg_columns(db::has_column(&conn, "model_usage", "duration_ms"), false);

    let mut overall: db::OverallStat = conn
        .query_row(
            &format!(
                "SELECT
                    COUNT(*),
                    COALESCE(SUM(input_tokens),0),
                    COALESCE(SUM(output_tokens),0),
                    COALESCE(SUM(cache_read_input_tokens),0),
                    COALESCE(SUM(cache_creation_input_tokens),0),
                    COALESCE(SUM(reasoning_tokens),0),
                    COALESCE(SUM(computed_total_tokens),0)
                    {speed}
                 FROM model_usage
                 WHERE started_at >= ?1 AND started_at < ?2"
            ),
            rusqlite::params![from_ms, to_ms],
            |row| {
                Ok(db::OverallStat {
                    requests: row.get(0)?,
                    input_tokens: row.get(1)?,
                    output_tokens: row.get(2)?,
                    cache_read_tokens: row.get(3)?,
                    cache_write_tokens: row.get(4)?,
                    reasoning_tokens: row.get(5)?,
                    total_tokens: row.get(6)?,
                    speed: db::SpeedMetrics {
                        avg_tps: row.get(7)?,
                        max_tps: row.get(8)?,
                        avg_ttft_ms: row.get(9)?,
                        ..Default::default()
                    },
                })
            },
        )
        .map_err(|e| format!("查询 Kimi 整体统计失败: {e}"))?;

    let mut stmt = conn
        .prepare(&format!(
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
                {speed}
             FROM model_usage
             WHERE started_at >= ?1 AND started_at < ?2
             GROUP BY provider_id, model_id
             ORDER BY total_tokens DESC",
        ))
        .map_err(|e| format!("准备 Kimi 模型分组查询失败: {e}"))?;

    let mut by_model = stmt
        .query_map(rusqlite::params![from_ms, to_ms], |row| {
            Ok(db::ModelStat {
                model_id: row.get(0)?,
                provider_id: row.get(1)?,
                requests: row.get(2)?,
                input_tokens: row.get(3)?,
                output_tokens: row.get(4)?,
                cache_read_tokens: row.get(5)?,
                cache_write_tokens: row.get(6)?,
                reasoning_tokens: row.get(7)?,
                total_tokens: row.get(8)?,
                speed: db::SpeedMetrics {
                    avg_tps: row.get(9)?,
                    max_tps: row.get(10)?,
                    avg_ttft_ms: row.get(11)?,
                    ..Default::default()
                },
            })
        })
        .map_err(|e| format!("读取 Kimi 模型分组失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 Kimi 模型分组失败: {e}"))?;

    // B3 速度质量标记：Kimi 的耗时是 llm.request→usage.record 事件间隔估
    // 计值，速度只能算**请求平均**近似——显式标 request_average（TS 侧以
    // ≈ 前缀区分），不与 ZCode 的可信生成速度混为同一种 t/s。
    if overall.speed.avg_tps.is_some() {
        overall.speed.speed_quality = Some(crate::token_speed::SpeedQuality::RequestAverage);
    }
    for model in &mut by_model {
        if model.speed.avg_tps.is_some() {
            model.speed.speed_quality = Some(crate::token_speed::SpeedQuality::RequestAverage);
        }
    }

    db::fill_duration_metrics(&conn, "kimi", from_ms, to_ms, &mut overall, &mut by_model)?;

    let (earliest_ms, latest_ms): (Option<i64>, Option<i64>) = conn
        .query_row(
            "SELECT MIN(started_at), MAX(started_at) FROM model_usage",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| format!("查询 Kimi 时间范围失败: {e}"))?;

    Ok(db::Stats {
        from_ms,
        to_ms,
        overall,
        by_model,
        earliest_ms,
        latest_ms,
        current_model: db::query_current_model(&conn),
    })
}

/// 会话悬浮窗（session_hud）用：查询活跃窗口内的会话行。
///
/// 口径与 ZCode 组一致：
/// - 活跃判定 = `started_at >= window_start`（窗口内有 model_usage 落库）；
/// - 行累计为会话**全生命周期**合计（外层对窗口内会话集合不再加时间
///   过滤）：↑ = Σ max(0, input − cache_read)（SQLite 双参 MAX 逐行
///   clamp）、↓ = Σ output、⟲ = Σ cache_read、× = 行数；
/// - 排序按最近活动倒序（MAX(started_at) DESC），只取前 `limit` 条；
/// - `total_active` 为窗口内 distinct 会话总数（含未展示的，供折叠
///   提示"还有 N 个"）。
///
/// 项目目录取 session_meta.cwd（导入器按会话首事件 upsert，session_id
/// 主键等值查；无记录为 None，目录末段由 session_hud 侧解析）。查询前
/// 先增量导入（5 秒节流，未安装/失败静默返回 Err，由调用方跳过该组）。
///
/// kimi 增强（AgentSessionBrief.generating/ttft_ms/gen_*）：命中会话再
/// 聚合 step_meta（wire.jsonl transcript.ops 的 step.upsert）——生成中
/// 判定（新鲜 running step + 10 分钟新鲜度保护）、最新完成 step 的 TTFT、
/// 生成口径速度原料（Σoutput ÷ Σ流式时长）；无 transcript.ops 数据的
/// 旧会话字段保持默认（空闲 / None / 0），由 session_hud 侧回退请求
/// 平均速度口径。
pub fn query_window_sessions(
    window_start_ms: i64,
    limit: usize,
) -> Result<crate::session_hud::AgentWindowSessions, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    query_window_sessions_at(&conn, window_start_ms, limit, chrono::Utc::now().timestamp_millis())
}

/// 会话悬浮窗模型速度区：窗口内按模型的速度摘要。
///
/// 口径 = **请求平均**（本库 `duration_ms` 是 `llm.request → usage.record` 事件
/// 时间差 = 整请求耗时，前端带 ≈）。**为什么不用 step_meta 的生成口径**：
/// `step_meta` 没有 model 归属列（主键是 file_path/turn_id/step_key，模型只落在
/// `model_usage.model_id` 上），真流式时长无法拆到模型维度；会话行仍是生成口径
/// （见 `query_window_sessions_at` 的 step_meta 回填），两者不冲突——行是"这个
/// 会话多快"，模型区是"这个模型按请求平均多快"，各自标注口径。
pub fn query_window_model_speeds(
    window_start_ms: i64,
    limit: usize,
) -> Result<Vec<crate::session_hud::HudModelSpeed>, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    crate::session_hud::collect_derived_model_speeds(
        &conn,
        window_start_ms,
        limit,
        crate::local_agents::KIMI,
        crate::token_speed::SpeedQuality::RequestAverage,
    )
}

/// step_meta 的会话级聚合结果（回填 AgentSessionBrief 的 kimi 增强字段）。
#[derive(Debug, Default, Clone, PartialEq)]
struct StepMetaAgg {
    /// 存在新鲜 running step（生成中）
    generating: bool,
    /// 最新一笔完成 step 的 TTFT（毫秒，四舍五入取整）
    ttft_ms: Option<i64>,
    /// 生成口径速度分子：stream_ms>0 且 output_tokens>0 行的 Σoutput
    gen_out_tokens: i64,
    /// 生成口径速度分母：同范围行的 ΣllmStreamDurationMs（毫秒）
    gen_ms: f64,
}

/// step_meta 会话级聚合（仅对主查询 LIMIT 命中的会话，一次 IN 查询，
/// 避免逐会话 N 次查询）：
/// - generating：存在 state='running' 且 started_at（缺失回退 updated_at）
///   ≥ now − 新鲜度窗口的 step（GENERATING_FRESH_MS 保护，见常量注释）；
/// - ttft：state='completed' 且 ttft_ms 非空的 step 中按完成参考时刻
///   （ended_at 缺失回退 updated_at）最新一条的 ROUND 值（相关子查询，
///   走 session_id 索引，命中会话个位数成本可忽略）；
/// - gen 速度原料：Σoutput 与 Σstream_ms，仅统计 stream_ms > 0 且
///   output_tokens > 0 的行（分子分母同范围，防 0 行稀释均值）。
/// 无 step_meta 数据（旧版 CLI / 旧会话）返回空映射，调用方保持字段
/// 默认值即自然回退请求平均口径。
fn query_step_meta_aggregate(
    conn: &Connection,
    session_ids: &[String],
    now_ms: i64,
) -> Result<HashMap<String, StepMetaAgg>, String> {
    if session_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let placeholders = vec!["?"; session_ids.len()].join(", ");
    let sql = format!(
        "SELECT sm.session_id,
                COALESCE(MAX(CASE WHEN sm.state = 'running'
                                   AND COALESCE(sm.started_at, sm.updated_at) >= ?1
                                  THEN 1 ELSE 0 END), 0),
                (SELECT CAST(ROUND(st.ttft_ms) AS INTEGER) FROM step_meta st
                  WHERE st.session_id = sm.session_id
                    AND st.state = 'completed' AND st.ttft_ms IS NOT NULL
                  ORDER BY COALESCE(st.ended_at, st.updated_at) DESC
                  LIMIT 1),
                COALESCE(SUM(CASE WHEN sm.stream_ms BETWEEN 200 AND 3600000 AND sm.output_tokens > 0
                                  THEN sm.output_tokens ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN sm.stream_ms BETWEEN 200 AND 3600000 AND sm.output_tokens > 0
                                  THEN sm.stream_ms ELSE 0 END), 0.0)
         FROM step_meta sm
         WHERE sm.session_id IN ({placeholders})
         GROUP BY sm.session_id"
    );
    // 绑定顺序：?1 = 新鲜度下限，其后依次为 IN 列表
    let mut bind: Vec<rusqlite::types::Value> =
        vec![rusqlite::types::Value::Integer(now_ms - GENERATING_FRESH_MS)];
    bind.extend(
        session_ids
            .iter()
            .map(|s| rusqlite::types::Value::Text(s.clone())),
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("准备 Kimi step 聚合查询失败: {e}"))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(bind.iter()), |row| {
            let ttft: Option<i64> = row.get(2)?;
            Ok((
                row.get::<_, String>(0)?,
                StepMetaAgg {
                    generating: row.get::<_, i64>(1)? != 0,
                    ttft_ms: ttft,
                    gen_out_tokens: row.get(3)?,
                    gen_ms: row.get(4)?,
                },
            ))
        })
        .map_err(|e| format!("读取 Kimi step 聚合失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 Kimi step 聚合失败: {e}"))?;
    Ok(rows.into_iter().collect())
}

/// query_window_sessions 的纯查询内核（连接注入版，供单元测试；now_ms
/// 由调用方传入保持纯函数可测——生成中新鲜度判定依赖当前时刻）。
pub(crate) fn query_window_sessions_at(
    conn: &Connection,
    window_start_ms: i64,
    limit: usize,
    now_ms: i64,
) -> Result<crate::session_hud::AgentWindowSessions, String> {
    // 内层子查询按 started_at 索引倒序取窗口内最近 N 笔的会话（成本
    // 硬上限，绝不全表扫），外层对命中的会话全生命周期聚合后取最新
    // `limit` 条
    let sql = "SELECT model_usage.session_id,
            MAX(model_usage.started_at),
            COALESCE(SUM(model_usage.input_tokens + model_usage.cache_creation_input_tokens), 0),
            COALESCE(SUM(model_usage.output_tokens), 0),
            COALESCE(SUM(model_usage.cache_read_input_tokens), 0),
            COUNT(*),
            GROUP_CONCAT(DISTINCT model_usage.model_id),
            (SELECT sm.cwd FROM session_meta sm
              WHERE sm.session_id = model_usage.session_id),
            -- 请求平均速度原料：仅统计 duration_ms > 0 的行，分子分母
            -- 同范围（NULL/0/负耗时行一并排除，防短耗时行放大均值）
            COALESCE(SUM(CASE WHEN model_usage.duration_ms BETWEEN 200 AND 3600000 AND model_usage.output_tokens > 0 THEN model_usage.output_tokens ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN model_usage.duration_ms BETWEEN 200 AND 3600000 AND model_usage.output_tokens > 0 THEN model_usage.duration_ms ELSE 0 END), 0)
         FROM model_usage
         WHERE model_usage.session_id IN (
            SELECT session_id FROM model_usage
             WHERE started_at >= ?1 ORDER BY started_at DESC LIMIT ?2
         )
         GROUP BY model_usage.session_id
         ORDER BY 2 DESC
         LIMIT ?3";
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("准备 Kimi 会话窗口查询失败: {e}"))?;
    let mut sessions = stmt
        .query_map(
            rusqlite::params![window_start_ms, WINDOW_SCAN_ROWS, limit as i64],
            |row| {
                Ok(crate::session_hud::AgentSessionBrief {
                    session_id: row.get(0)?,
                    last_at: row.get(1)?,
                    in_tokens: row.get(2)?,
                    out_tokens: row.get(3)?,
                    cache_read: row.get(4)?,
                    req_count: row.get(5)?,
                    models: row.get(6)?,
                    project: row.get(7)?,
                    // duration_ms 为 INTEGER，SUM 结果 rusqlite 读 f64 自动转换
                    speed_out_tokens: row.get(8)?,
                    speed_ms: row.get(9)?,
                    // kimi 增强字段先填默认（无 step_meta 数据时的回退形态），
                    // 下方按 step_meta 聚合结果回填
                    generating: false,
                    ttft_ms: None,
                    gen_out_tokens: 0,
                    gen_ms: 0.0,
                })
            },
        )
        .map_err(|e| format!("读取 Kimi 会话窗口失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 Kimi 会话窗口失败: {e}"))?;
    // kimi 增强（生成中 / TTFT / 生成口径速度）：对 LIMIT 命中的会话集合
    // 做一次 step_meta 聚合回填；无 step 数据的会话不在结果映射里，保持
    // 上面构造时的默认值（空闲 / 无 TTFT / 无生成速度原料）即自然回退
    if !sessions.is_empty() {
        let ids: Vec<String> = sessions.iter().map(|s| s.session_id.clone()).collect();
        let aggs = query_step_meta_aggregate(conn, &ids, now_ms)?;
        for s in &mut sessions {
            if let Some(agg) = aggs.get(&s.session_id) {
                s.generating = agg.generating;
                s.ttft_ms = agg.ttft_ms;
                s.gen_out_tokens = agg.gen_out_tokens;
                s.gen_ms = agg.gen_ms;
            }
        }
    }
    let total_active: usize = conn
        .query_row(
            "SELECT COUNT(DISTINCT session_id) FROM model_usage WHERE started_at >= ?1",
            [window_start_ms],
            |row| row.get::<_, i64>(0),
        )
        .map(|n| n.max(0) as usize)
        .map_err(|e| format!("统计 Kimi 活跃会话数失败: {e}"))?;
    Ok(crate::session_hud::AgentWindowSessions {
        total_active,
        sessions,
    })
}

/// 查询 [from_ms, to_ms) 内的分桶统计（与 db::query_trend 同思路，复用其对齐/标签函数）。
/// bucket 为 "hour" 或 "day"。
pub fn query_trend(
    from_ms: i64,
    to_ms: i64,
    bucket: &str,
) -> Result<Vec<db::TrendBucketRaw>, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    let width = if bucket == "hour" { 3_600_000 } else { 86_400_000 };

    let mut start = db::align_bucket_start(from_ms, bucket);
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
        .map_err(|e| format!("准备 Kimi 趋势查询失败: {e}"))?;

    let mut out: Vec<db::TrendBucketRaw> = Vec::new();
    while start < to_ms {
        let end = start + width;
        let by_model: Vec<db::BucketModelStat> = stmt
            .query_map(rusqlite::params![start, end], |row| {
                Ok(db::BucketModelStat {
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
            .map_err(|e| format!("读取 Kimi 趋势统计失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取 Kimi 趋势统计失败: {e}"))?;

        let total_tokens = by_model.iter().map(|m| m.total_tokens).sum();
        let requests = by_model.iter().map(|m| m.requests).sum();

        out.push(db::TrendBucketRaw {
            label: db::bucket_label(start, bucket),
            by_model,
            total_tokens,
            requests,
        });

        start = end;
    }

    Ok(out)
}

/// 查询 id > since 的明细记录（同步增量上传用，见 sync.rs 的 kimi 阶段）。
/// source 固定 "kimi"，local_rowid = id。项目维度（project_key / project_display）
/// 暂不带：kimi 的项目维度在 session_meta 表、需 join 才拿得到，而服务端的
/// 项目聚合接口已下线（维度仅落库存储），故按最小改动只带 session_id。
/// proto 8：附带耗时（本库 duration_ms 为真实请求耗时，无 TTFT 列 →
/// 首字恒 None）。
pub fn query_since(since: i64, limit: usize) -> Result<Vec<db::UsageRow>, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    // proto 8：耗时/首字按列存在性带出（真实值 > 0 才给，无列恒 None；
    // 本库无事件时刻列，查询/同步层不做时间戳差相减，只转发导入时落库
    // 的源数据值——duration_ms 为真实请求耗时，无 TTFT 列 → 首字恒 None；
    // 口径与 db::query_since 一致）
    let (duration, ttft) = db::speed_columns(&conn);
    let sql = format!(
        "SELECT id, started_at, model_id, provider_id,
                input_tokens, output_tokens, cache_read_input_tokens,
                cache_creation_input_tokens, reasoning_tokens, computed_total_tokens,
                session_id, {duration}, {ttft}
         FROM model_usage
         WHERE id > ?1
         ORDER BY id ASC
         LIMIT ?2"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("准备 Kimi 增量查询失败: {e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![since, limit as i64], |row| {
            Ok(db::UsageRow {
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
                source: "kimi".into(),
                session_id: row.get(10)?,
                project_key: None,
                project_display: None,
                duration_ms: row.get(11)?,
                time_to_first_token_ms: row.get(12)?,
                // Kimi 库无状态扩展列：proto 10 字段填空值，不改本来源 SQL
                status: None,
                error_code: None,
                retry_count: 0,
                timing_estimated: None,
            })
        })
        .map_err(|e| format!("读取 Kimi 增量记录失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 Kimi 增量记录失败: {e}"))?;
    Ok(rows)
}

/// 导入库当前最大 rowid（供「待上传条数」显示用，同步预留）。
#[allow(dead_code)]
pub fn max_rowid() -> Result<i64, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    let max: i64 = conn
        .query_row("SELECT COALESCE(MAX(id), 0) FROM model_usage", [], |row| {
            row.get(0)
        })
        .map_err(|e| format!("查询 Kimi 最大 rowid 失败: {e}"))?;
    Ok(max)
}

/// 查询修订行（updated_at > since_ts 的记录，同步补传用；见 sync.rs 的
/// kimi 修订扫描）。文件重写重放时新值覆盖旧行（id 不变）——常规的
/// id > 游标查询永远选不出它，本查询按修订时间选出这些行，供服务端以
/// "总量更大者胜"的 upsert 修正。
/// after_id 分页：按 id 升序、只取 id > after_id 的行，调用方逐批推进。
pub fn query_revised_since(
    since_ts: i64,
    after_id: i64,
    limit: usize,
) -> Result<Vec<db::UsageRow>, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    query_revised_since_at(&conn, since_ts, after_id, limit)
}

/// `query_revised_since` 的纯查询内核（连接注入版，供单元测试）。
pub(crate) fn query_revised_since_at(
    conn: &Connection,
    since_ts: i64,
    after_id: i64,
    limit: usize,
) -> Result<Vec<db::UsageRow>, String> {
    // proto 8：与 query_since 同款耗时/首字列（口径一致）
    let (duration, ttft) = db::speed_columns(conn);
    let sql = format!(
        "SELECT id, started_at, model_id, provider_id,
                input_tokens, output_tokens, cache_read_input_tokens,
                cache_creation_input_tokens, reasoning_tokens, computed_total_tokens,
                session_id, {duration}, {ttft}
         FROM model_usage
         WHERE updated_at > ?1 AND id > ?2
         ORDER BY id ASC
         LIMIT ?3"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("准备 Kimi 修订查询失败: {e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![since_ts, after_id, limit as i64], |row| {
            Ok(db::UsageRow {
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
                source: "kimi".into(),
                session_id: row.get(10)?,
                project_key: None,
                project_display: None,
                duration_ms: row.get(11)?,
                time_to_first_token_ms: row.get(12)?,
                // Kimi 库无状态扩展列：proto 10 字段填空值，不改本来源 SQL
                status: None,
                error_code: None,
                retry_count: 0,
                timing_estimated: None,
            })
        })
        .map_err(|e| format!("读取 Kimi 修订记录失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 Kimi 修订记录失败: {e}"))?;
    Ok(rows)
}

/// 列出导入库中出现过的所有 (provider_id, model_id) 组合，供价格配置用。
/// provider_id 恒为 "kimi"。
pub fn list_models() -> Result<Vec<db::ModelInfo>, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT provider_id, model_id
             FROM model_usage
             ORDER BY model_id",
        )
        .map_err(|e| format!("准备 Kimi 模型列表查询失败: {e}"))?;

    let models = stmt
        .query_map([], |row| {
            Ok(db::ModelInfo {
                provider_id: row.get(0)?,
                model_id: row.get(1)?,
            })
        })
        .map_err(|e| format!("读取 Kimi 模型列表失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 Kimi 模型列表失败: {e}"))?;
    Ok(models)
}

/// 按指定周期聚合 Kimi Token。
/// 对比页需要真实的 [reset_at, end_at) 边界，不能用只带 HH:00 的趋势 label 反推跨日周期。
pub fn query_period_buckets(
    periods: &[(i64, i64)],
) -> Result<Vec<db::PeriodBucket>, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT
                COALESCE(SUM(computed_total_tokens),0),
                COUNT(*)
             FROM model_usage
             WHERE started_at >= ?1 AND started_at < ?2",
        )
        .map_err(|e| format!("准备 Kimi 周期聚合查询失败: {e}"))?;

    let mut out = Vec::with_capacity(periods.len());
    for &(reset_at, end_at) in periods {
        let (total_tokens, requests): (i64, i64) = stmt
            .query_row(rusqlite::params![reset_at, end_at], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .map_err(|e| format!("查询 Kimi 周期聚合失败: {e}"))?;
        out.push(db::PeriodBucket {
            reset_at,
            end_at,
            total_tokens,
            requests,
        });
    }
    Ok(out)
}

// ===== 项目/会话维度查询（项目浏览器用，cwd 归一化见 projects.rs）=====

/// 按项目 × 模型聚合 [from_ms, to_ms) 的用量（SQL 侧 GROUP BY，不逐行加载）。
/// project_key 缺失（无 environmentDisclosure 的会话）归入 unknown 哨兵键。
pub fn query_project_model_rows(
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<crate::projects::ProjectModelRow>, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT COALESCE(sm.project_key, ?1),
                    mu.model_id,
                    COUNT(*),
                    COALESCE(SUM(mu.input_tokens),0),
                    COALESCE(SUM(mu.output_tokens),0),
                    COALESCE(SUM(mu.cache_read_input_tokens),0),
                    COALESCE(SUM(mu.computed_total_tokens),0)
             FROM model_usage mu
             LEFT JOIN session_meta sm ON sm.session_id = mu.session_id
             WHERE mu.started_at >= ?2 AND mu.started_at < ?3
             GROUP BY 1, 2",
        )
        .map_err(|e| format!("准备 Kimi 项目聚合查询失败: {e}"))?;
    let rows = stmt
        .query_map(
            rusqlite::params![crate::projects::UNKNOWN_PROJECT, from_ms, to_ms],
            |row| {
                Ok(crate::projects::ProjectModelRow {
                    project_key: row.get(0)?,
                    model_id: row.get(1)?,
                    requests: row.get(2)?,
                    input_tokens: row.get(3)?,
                    output_tokens: row.get(4)?,
                    cache_read_tokens: row.get(5)?,
                    total_tokens: row.get(6)?,
                })
            },
        )
        .map_err(|e| format!("读取 Kimi 项目聚合失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 Kimi 项目聚合失败: {e}"))?;
    Ok(rows)
}

/// 按项目统计 [from_ms, to_ms) 内的会话数（COUNT(DISTINCT session_id)）。
pub fn query_project_session_counts(
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<(String, i64)>, String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT COALESCE(sm.project_key, ?1), COUNT(DISTINCT mu.session_id)
             FROM model_usage mu
             LEFT JOIN session_meta sm ON sm.session_id = mu.session_id
             WHERE mu.started_at >= ?2 AND mu.started_at < ?3
             GROUP BY 1",
        )
        .map_err(|e| format!("准备 Kimi 项目会话统计失败: {e}"))?;
    let rows = stmt
        .query_map(
            rusqlite::params![crate::projects::UNKNOWN_PROJECT, from_ms, to_ms],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| format!("读取 Kimi 项目会话统计失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 Kimi 项目会话统计失败: {e}"))?;
    Ok(rows)
}

/// 项目键 → 原始形态 cwd（保留大小写，取字典序最小者做代表）。
pub fn query_project_display_paths() -> Result<Vec<(String, String)>, String> {
    let conn = open_kimi_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT project_key, MIN(cwd)
             FROM session_meta
             WHERE project_key IS NOT NULL AND cwd IS NOT NULL AND cwd != ''
             GROUP BY project_key",
        )
        .map_err(|e| format!("准备 Kimi 项目路径查询失败: {e}"))?;
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| format!("读取 Kimi 项目路径失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 Kimi 项目路径失败: {e}"))?;
    Ok(rows)
}

/// 分页查询指定项目的会话明细（按会话最后活跃时间降序）。
/// 返回 (匹配会话总数, 按会话 × 模型聚合的行)；offset/limit 作用在会话粒度。
/// project_key 传 UNKNOWN_PROJECT 时匹配 project_key 为 NULL 的会话。
pub fn query_project_sessions(
    project_key: &str,
    from_ms: i64,
    to_ms: i64,
    offset: u32,
    limit: u32,
) -> Result<(u32, Vec<crate::projects::ProjectSessionModelRow>), String> {
    import_incremental()?;
    let conn = open_kimi_db()?;
    let total: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM (
                SELECT DISTINCT mu.session_id
                FROM model_usage mu
                LEFT JOIN session_meta sm ON sm.session_id = mu.session_id
                WHERE mu.started_at >= ?1 AND mu.started_at < ?2
                  AND COALESCE(sm.project_key, ?3) = ?4
            )",
            rusqlite::params![from_ms, to_ms, crate::projects::UNKNOWN_PROJECT, project_key],
            |row| row.get(0),
        )
        .map_err(|e| format!("查询 Kimi 项目会话总数失败: {e}"))?;

    // 会话级速度聚合（口径与 query_stats 的面板统计完全一致；duration_ms 为
    // 事件时间差推算、无 TTFT 列 → ttft 恒 None；传 SUM/COUNT 供会话级跨模型
    // 合并，避免二次平均偏差。表达式引用的耗时/token 列仅 mu 表持有，与
    // session_meta JOIN 无同名列歧义）
    let speed = db::session_speed_agg_columns(
        db::has_column(&conn, "model_usage", "duration_ms"),
        false,
    );
    let mut stmt = conn
        .prepare(&format!(
            "SELECT mu.session_id, mu.model_id,
                    MIN(mu.started_at), MAX(mu.started_at), COUNT(*),
                    COALESCE(SUM(mu.input_tokens),0),
                    COALESCE(SUM(mu.output_tokens),0),
                    COALESCE(SUM(mu.cache_read_input_tokens),0),
                    COALESCE(SUM(mu.cache_creation_input_tokens),0)
                    {speed}
             FROM model_usage mu
             LEFT JOIN session_meta sm ON sm.session_id = mu.session_id
             WHERE mu.started_at >= ?1 AND mu.started_at < ?2
               AND COALESCE(sm.project_key, ?3) = ?4
               AND mu.session_id IN (
                   SELECT session_id FROM (
                       SELECT mu2.session_id AS session_id
                       FROM model_usage mu2
                       LEFT JOIN session_meta sm2 ON sm2.session_id = mu2.session_id
                       WHERE mu2.started_at >= ?1 AND mu2.started_at < ?2
                         AND COALESCE(sm2.project_key, ?3) = ?4
                       GROUP BY mu2.session_id
                       ORDER BY MAX(mu2.started_at) DESC
                       LIMIT ?5 OFFSET ?6
                   )
               )
             GROUP BY mu.session_id, mu.model_id"
        ))
        .map_err(|e| format!("准备 Kimi 项目会话查询失败: {e}"))?;
    let rows = stmt
        .query_map(
            rusqlite::params![
                from_ms,
                to_ms,
                crate::projects::UNKNOWN_PROJECT,
                project_key,
                limit as i64,
                offset as i64
            ],
            |row| {
                Ok(crate::projects::ProjectSessionModelRow {
                    session_id: row.get(0)?,
                    model_id: row.get(1)?,
                    first_at: row.get(2)?,
                    last_at: row.get(3)?,
                    requests: row.get(4)?,
                    input_tokens: row.get(5)?,
                    output_tokens: row.get(6)?,
                    cache_read_tokens: row.get(7)?,
                    cache_write_tokens: row.get(8)?,
                    tps_sum: row.get(9)?,
                    tps_count: row.get(10)?,
                    ttft_sum: row.get(11)?,
                    ttft_count: row.get(12)?,
                    gen_out: None,
                    gen_ms: None,
                    gen_count: 0,
                })
            },
        )
        .map_err(|e| format!("读取 Kimi 项目会话失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 Kimi 项目会话失败: {e}"))?;
    Ok((total.max(0) as u32, rows))
}

// ===== 实时额度（api.kimi.com coding usages 端点）=====

/// Kimi 订阅额度（字段口径与 CodexRateLimits/ClaudeRateLimits 对齐，前端同款渲染，
/// 额外多出加油包余额两个字段）。
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct KimiRateLimits {
    /// 会员档位名。优先取 GET {api_base}/me 的 user_level_name（官方会员档位
    /// 名，如 Moderato/Adagio/Allegro，面向用户展示）；该接口不可用时回退
    /// usages 响应的 user.membership.level（内部枚举值如 "LEVEL_BASIC"，仅作兜底）
    pub plan_type: Option<String>,
    /// 5 小时窗口已用百分比
    pub primary_pct: Option<f64>,
    /// 5 小时窗口重置时间（毫秒时间戳）
    pub primary_reset_at: Option<i64>,
    /// 周窗口已用百分比（(limit-remaining)/limit*100）
    pub secondary_pct: Option<f64>,
    /// 周窗口重置时间（毫秒时间戳）
    pub secondary_reset_at: Option<i64>,
    /// 加油包剩余额度（boosterWallet.balance.amountLeft）
    pub booster_balance: Option<f64>,
    /// 加油包本月已用（boosterWallet.monthlyUsed）
    pub booster_monthly_used: Option<f64>,
    /// 会员月总额度已用百分比（totalQuota；服务端当前普遍返回空对象 {}，
    /// 字段预埋，等填充后自动展示）
    pub monthly_pct: Option<f64>,
    /// 会员月总额度重置时间（毫秒时间戳；同样来自 totalQuota，预埋）
    pub monthly_reset_at: Option<i64>,
}

/// Kimi Code CLI 根目录（.kimi-code，与 sessions 的环境变量口径对齐）：
/// $ZBAR_KIMI_HOME（指向 .kimi-code 根）优先，其次 $KIMI_CODE_HOME
/// （CLI 自身变量），最后 ~/.kimi-code。region 文件与 credentials 目录
/// 都挂在这个根下。pub(crate)：kimi_oauth 模块的设备头 device_id 与
/// CLI 共享同一根目录下的 device_id 文件。
pub(crate) fn kimi_code_root() -> PathBuf {
    for key in ["ZBAR_KIMI_HOME", "KIMI_CODE_HOME"] {
        if let Ok(home) = std::env::var(key) {
            let home = home.trim();
            if !home.is_empty() {
                return PathBuf::from(home);
            }
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".kimi-code")
}

/// Kimi Code CLI 的 credentials 目录。
fn credentials_dir() -> PathBuf {
    kimi_code_root().join("credentials")
}

/// Kimi API 域名组（按 CLI 的 region 文件分流，两个端点共用）。
#[derive(Debug, Clone, Copy)]
struct KimiEndpoints {
    /// OAuth 刷新端点主机（POST {oauth_host}/api/oauth/token）
    oauth_host: &'static str,
    /// coding API 基址（GET {api_base}/usages）
    api_base: &'static str,
}

/// region 文件内容 → 域名组（纯函数，便于单测）：trim 后为 "global" →
/// .ai 域名；其余（含空/未知值）默认大陆 .com。
fn endpoints_for_region(region: &str) -> KimiEndpoints {
    if region.trim() == "global" {
        KimiEndpoints {
            oauth_host: "https://auth.kimi.ai",
            api_base: "https://api.kimi.ai/coding/v1",
        }
    } else {
        KimiEndpoints {
            oauth_host: "https://auth.kimi.com",
            api_base: "https://api.kimi.com/coding/v1",
        }
    }
}

/// 读 ~/.kimi-code/region 决定域名；文件缺失/读取失败按大陆默认 .com。
fn kimi_endpoints() -> KimiEndpoints {
    let region = std::fs::read_to_string(kimi_code_root().join("region")).unwrap_or_default();
    endpoints_for_region(&region)
}

/// 从凭据 JSON 中多键名容错探测 token：
/// 依次找 apiKey / api_key / accessToken / access_token / token 的非空字符串值
/// （Kimi Code CLI 不同版本/登录方式的字段名不统一，OAuth 文件带 accessToken，
/// API Key 模式带 apiKey）。
fn extract_token_from_value(v: &serde_json::Value) -> Option<String> {
    for key in ["apiKey", "api_key", "accessToken", "access_token", "token"] {
        if let Some(token) = v.get(key).and_then(|t| t.as_str()) {
            let token = token.trim();
            if !token.is_empty() {
                return Some(token.to_string());
            }
        }
    }
    None
}

/// CLI credentials 文件的 OAuth 凭据（kimi-code.json 标准结构）：
/// access_token + expires_at + refresh_token 三者齐全才视为 OAuth 模式，
/// 缺失任一则降级为普通 token 探测（extract_token_from_value）。
#[derive(Debug, Clone)]
struct KimiOAuthCredential {
    access_token: String,
    refresh_token: String,
    /// 统一折算为毫秒的过期时间
    expires_at_ms: i64,
}

/// expires_at 单位判别：> 10^12 视为毫秒原样保留，否则按秒 ×1000
/// （OAuth 凭据文件的 expires_at 专用，与 /usages 的 RFC3339 resetTime 无关）。
fn normalize_expires_at_ms(t: i64) -> i64 {
    if t > 1_000_000_000_000 {
        t
    } else {
        t.saturating_mul(1000)
    }
}

/// 从凭据 JSON 识别 OAuth 结构：access_token / refresh_token 需为非空
/// 字符串（trim 后），expires_at 需为整数；任一缺失/类型不符返回 None
/// （由调用方降级到多键名探测）。
fn parse_oauth_credential(v: &serde_json::Value) -> Option<KimiOAuthCredential> {
    let field = |key: &str| {
        v.get(key)
            .and_then(|t| t.as_str())
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(|t| t.to_string())
    };
    Some(KimiOAuthCredential {
        access_token: field("access_token")?,
        refresh_token: field("refresh_token")?,
        expires_at_ms: normalize_expires_at_ms(v.get("expires_at").and_then(|t| t.as_i64())?),
    })
}

/// CLI credentials 文件识别出的凭据。
#[derive(Debug)]
enum KimiCredential {
    /// OAuth 结构（过期可用 refresh_token 续期）
    OAuth(KimiOAuthCredential),
    /// 纯 token 结构（apiKey/token 等单键，无过期信息，视为长期有效）
    Plain(String),
}

/// 扫描 CLI credentials 目录（按 mtime 降序：多个凭据文件并存时优先取
/// 最新修改的，旧文件可能已被替换；mtime 读取失败的排在最后）识别凭据：
/// 每个文件先按 OAuth 结构识别（可续期），失败再降级多键名容错探测
/// （Kimi Code CLI 不同版本/登录方式的字段名不统一）。
fn scan_cli_credentials() -> Result<KimiCredential, String> {
    let dir = credentials_dir();
    if !dir.is_dir() {
        return Err("未找到 Kimi 凭据：请先登录 Kimi Code CLI（运行一次 kimi 命令），或在应用内添加网页登录凭证".into());
    }
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(&dir)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|e| {
                    let path = e.path();
                    if !path.extension().map(|x| x == "json").unwrap_or(false) {
                        return None;
                    }
                    let mtime = e
                        .metadata()
                        .and_then(|m| m.modified())
                        .unwrap_or(std::time::UNIX_EPOCH);
                    Some((mtime, path))
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in files {
        let Ok(data) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&data) else {
            continue;
        };
        if let Some(oauth) = parse_oauth_credential(&value) {
            return Ok(KimiCredential::OAuth(oauth));
        }
        if let Some(token) = extract_token_from_value(&value) {
            return Ok(KimiCredential::Plain(token));
        }
    }
    Err(format!(
        "未在 {} 中找到可用的 Kimi 凭据（apiKey/access_token 均缺失或为空），请先登录 Kimi Code CLI（运行一次 kimi 命令），或在应用内添加网页登录凭证",
        dir.display()
    ))
}

/// 内存 OAuth token 缓存：刷新换来的新 access_token 只存内存，绝不写回
/// ~/.kimi-code/credentials/**（该文件由 CLI 自己管理，应用只读）。
#[derive(Debug, Clone)]
struct OAuthTokenCache {
    access_token: String,
    expires_at_ms: i64,
}

static OAUTH_TOKEN_CACHE: OnceLock<Mutex<Option<OAuthTokenCache>>> = OnceLock::new();

fn oauth_token_cache() -> &'static Mutex<Option<OAuthTokenCache>> {
    OAUTH_TOKEN_CACHE.get_or_init(|| Mutex::new(None))
}

/// 更新内存缓存（短暂持锁，不与任何网络请求重叠）。
fn store_oauth_cache(access_token: String, expires_at_ms: i64) {
    *oauth_token_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(OAuthTokenCache {
        access_token,
        expires_at_ms,
    });
}

/// 清空内存缓存（usages 接口对 OAuth token 返回 401/403 时调用）：内存
/// token 可能已失效（如 region 切换后旧域名签发），置 None 使下次取 token
/// 走"重读凭据文件/刷新"路径，避免按过期时间判断仍可用而持续 401。
fn clear_oauth_cache() {
    *oauth_token_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

/// token 是否可用：距过期留 60 秒提前量（access_token 有效期仅 15 分钟，
/// 防止请求发出途中刚好过期）。
fn token_usable(expires_at_ms: i64, now_ms: i64) -> bool {
    now_ms + 60_000 < expires_at_ms
}

/// OAuth 刷新端点的 client_id（Kimi Code CLI 内置值，从 CLI 源码提取实测可用）。
/// pub(crate)：kimi_oauth 模块的设备码登录共用同一 client_id。
pub(crate) const KIMI_OAUTH_CLIENT_ID: &str = "17e5f671-d194-4dfb-9706-5516cb48c098";

/// POST {oauth_host}/api/oauth/token 的响应结构。响应里的 refresh_token
/// 实测为非 rotation 型（旧值可重复使用），且应用绝不写回凭据文件，
/// 故不解析该字段。
#[derive(Debug, Deserialize)]
struct OAuthTokenResponse {
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
}

/// 构建额度/刷新请求共用的 ureq Agent（10s 超时；复用 Codex 模块的代理
/// 探测——环境变量 > 系统代理 > 直连，Kimi API 在部分网络需代理才可达）。
/// pub(crate)：kimi_oauth 模块的设备码登录/轮询请求复用同一套超时与代理。
pub(crate) fn build_kimi_agent() -> ureq::Agent {
    let mut builder =
        ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(10));
    if let Some(url) = crate::codex::resolve_proxy() {
        match ureq::Proxy::new(&url) {
            Ok(p) => builder = builder.proxy(p),
            Err(e) => eprintln!("[agenthud-kimi] 代理地址无效（改为直连）: {url} ({e})"),
        }
    }
    builder.build()
}

// ===== OAuth 自动续期熔断 =====
//
// 背景：refresh_token 一旦被服务端判定失效（实测 HTTP 400 invalid_grant），
// 只有重新登录才能救活。旧实现每轮额度轮询都会白打一次刷新 HTTP、回退旧
// token、再用 401 清缓存，日志无限刷屏且永远不可能成功。故加进程内熔断：
// 连续 MAX_REFRESH_FAILURES 次「需重登」失败后停止自动重试，等凭据真正变化
// （用户重新登录 / 删除重录）时自动恢复。
//
// 本段的状态机与常量是 crate 内唯一的续期熔断实现，由 kimi 两条链路与
// gemini.rs（Google refresh_token 链路）共用：改动会同时影响两个 provider，
// 勿只按单条链路的语义单独修改。

/// 自动续期连续失败多少次触发熔断。三条链路（CLI 凭据 resolve_request_token、
/// 凭证体系 resolve_credential_token 与 gemini.rs 的 Google 刷新）共用同一
/// 阈值，改这里即全部同时生效——不要给某条链路另立常量。
///
/// 为什么是 10：单次失败可能是服务端抖动或代理瞬时故障，凭证链路 120s 一轮，
/// 连续 10 轮（约 20 分钟）仍失败才足以判定 refresh_token 已死；阈值太低会把
/// 短暂网络问题误判为需重登，反而停掉了本可自愈的自动续期。
pub(crate) const MAX_REFRESH_FAILURES: u32 = 10;

/// 「需重登」类失败的文案前缀：refresh_failure_message 的 400/401/403 分支
/// 必须以此开头，熔断按前缀分类错误串（先复用该常量拼文案，再单测锚定；
/// 改文案必须同步本常量，勿只改一处）。
const RELOGIN_FAILURE_PREFIX: &str = "refresh_token 已失效";

/// 一次刷新尝试的结果（熔断只对 RequiresRelogin 计数）。
/// pub(crate)：kimi 两条链路与 gemini.rs 的 Google 刷新共用一个分类口径。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RefreshOutcome {
    /// 刷新成功 → 计数清零并解除熔断
    Success,
    /// 需重登类失败（refresh_token 被服务端拒绝/已失效）→ 计数 +1
    RequiresRelogin,
    /// 网络类失败（抖动/服务不可用/响应异常）→ 不计数、不清零、不熔断
    NetworkFailure,
}

/// 单个凭据的续期熔断状态。
/// credential_hash 是当前 refresh_token / 凭证 secret 的进程内指纹——绝不存
/// 明文、不进日志，仅用于判断「用户是否换了凭据」。
/// pub(crate)：gemini.rs 用同款状态机（字段仍只在本模块内读写）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct RefreshCircuitState {
    credential_hash: u64,
    consecutive_failures: u32,
    tripped: bool,
}

/// refresh_token / secret 的进程内指纹（判断凭据是否变化用；不可逆、不落盘）。
/// pub(crate)：gemini.rs 对 Google 的 refresh_token 用同一指纹口径。
pub(crate) fn credential_fingerprint(secret: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    secret.hash(&mut hasher);
    hasher.finish()
}

/// 进入刷新前判定（纯函数）：凭据指纹变化（用户重新登录 CLI / 删除重录凭证）
/// → 计数与熔断一起清零（这是熔断后唯一的自动恢复机制，必须精确）。
/// 返回 (新状态, 是否跳过本次刷新)：tripped 时跳过，不再白打一次 HTTP。
pub(crate) fn circuit_before_refresh(
    state: RefreshCircuitState,
    credential_hash: u64,
) -> (RefreshCircuitState, bool) {
    if state.credential_hash != credential_hash {
        let reset = RefreshCircuitState {
            credential_hash,
            ..RefreshCircuitState::default()
        };
        return (reset, false);
    }
    (state, state.tripped)
}

/// 刷新结果回写（纯函数）：返回 (新状态, 本次是否刚触发熔断)。
/// 指纹不匹配（刷新 HTTP 期间用户已重新登录）→ 本次结果按陈旧结果丢弃，
/// 不污染新凭据的计数。just_tripped 用于只打一条汇总日志，之后静默。
pub(crate) fn circuit_after_refresh(
    state: RefreshCircuitState,
    credential_hash: u64,
    outcome: RefreshOutcome,
) -> (RefreshCircuitState, bool) {
    if state.credential_hash != credential_hash {
        return (state, false);
    }
    match outcome {
        RefreshOutcome::Success => (
            RefreshCircuitState {
                consecutive_failures: 0,
                tripped: false,
                ..state
            },
            false,
        ),
        RefreshOutcome::RequiresRelogin => {
            let consecutive_failures = state.consecutive_failures.saturating_add(1);
            let tripped = consecutive_failures >= MAX_REFRESH_FAILURES;
            let just_tripped = tripped && !state.tripped;
            (
                RefreshCircuitState {
                    consecutive_failures,
                    tripped,
                    ..state
                },
                just_tripped,
            )
        }
        // 网络抖动不计数也不清零：连续口径只针对「需重登」失败
        RefreshOutcome::NetworkFailure => (state, false),
    }
}

/// 刷新错误串 → 熔断事件（纯函数）。「需重登」类只由 refresh_failure_message
/// 的 400/401/403 分支产出，以 RELOGIN_FAILURE_PREFIX 开头；网络失败、响应
/// 解析失败、缺少 access_token 等一律归网络类不计数（宁可少判也不误停续期）。
fn classify_refresh_error(err: &str) -> RefreshOutcome {
    if err.starts_with(RELOGIN_FAILURE_PREFIX) {
        RefreshOutcome::RequiresRelogin
    } else {
        RefreshOutcome::NetworkFailure
    }
}

/// 刷新失败的 HTTP 状态 + 响应体 → 用户可执行的中文原因（纯函数，便于单测）。
///
/// 为什么单独分类：实测（2026-10 本机真实凭据）服务端对失效的 refresh_token
/// 返回 **HTTP 400**，体为
/// `{"error":"invalid_grant","error_description":"The provided authorization grant is invalid"}`，
/// 同时文件里的 access_token 走 `/usages` 也是 401——即「凭据已死，必须重新登录
/// CLI」，不是网络问题。旧实现把所有非 401/403 一律写成「网络错误或服务不可用」，
/// 用户看到 400 会以为是网络抖动，无从下手。
fn refresh_failure_message(status: u16, body: Option<&str>) -> String {
    match status {
        400 | 401 | 403 => {
            let detail = body.and_then(oauth_error_detail);
            // 前缀用 RELOGIN_FAILURE_PREFIX 拼接（与熔断分类锚定，见该常量注释）
            match detail {
                Some(d) => {
                    format!("{RELOGIN_FAILURE_PREFIX}（需重新登录 Kimi Code CLI）：{d}")
                }
                None => format!("{RELOGIN_FAILURE_PREFIX}（需重新登录 Kimi Code CLI）"),
            }
        }
        _ => format!("刷新请求失败（网络错误或服务不可用）: HTTP {status}"),
    }
}

/// 从 OAuth 错误响应体里摘出 error / error_description（纯函数）。
/// 只取这两个固定字段，绝不整段回显响应体——错误体里可能夹带 token 类字段，
/// 而这个字符串会进日志与面板文案。
fn oauth_error_detail(body: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let err = v.get("error").and_then(|e| e.as_str()).map(str::trim);
    let desc = v
        .get("error_description")
        .and_then(|d| d.as_str())
        .map(str::trim);
    match (err.filter(|s| !s.is_empty()), desc.filter(|s| !s.is_empty())) {
        (Some(e), Some(d)) => Some(format!("{e}: {d}")),
        (Some(e), None) => Some(e.to_string()),
        (None, Some(d)) => Some(d.to_string()),
        (None, None) => None,
    }
}

/// 用 refresh_token 换新 access_token（ureq 自带 form 编码，代理复用额度
/// 请求同一套）。返回的缓存条目由调用方决定只进内存，本函数不碰任何文件。
fn refresh_oauth_token(refresh_token: &str) -> Result<OAuthTokenCache, String> {
    let endpoints = kimi_endpoints();
    // 错误分支需要读响应体才能给出可执行原因，故先取出 owned 的 Result 再分类
    //（ureq 的 Error::Status 里带着 Response，map_err 拿到的只是引用，读不了体）。
    let resp = match build_kimi_agent()
        .post(&format!("{}/api/oauth/token", endpoints.oauth_host))
        .send_form(&[
            ("client_id", KIMI_OAUTH_CLIENT_ID),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ]) {
        Ok(resp) => resp,
        Err(ureq::Error::Status(code, resp)) => {
            let body = resp.into_string().ok();
            return Err(refresh_failure_message(code, body.as_deref()));
        }
        Err(e) => return Err(format!("刷新请求失败（网络错误或服务不可用）: {e}")),
    };
    let body: OAuthTokenResponse = resp
        .into_json()
        .map_err(|e| format!("解析刷新响应失败: {e}"))?;
    let access_token = body
        .access_token
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .ok_or("刷新响应缺少 access_token")?;
    // expires_in 缺失按 CLI 实测值 900 秒兜底
    let expires_in_s = body.expires_in.unwrap_or(900).max(0);
    let expires_at_ms = chrono::Utc::now().timestamp_millis() + expires_in_s.saturating_mul(1000);
    Ok(OAuthTokenCache {
        access_token,
        expires_at_ms,
    })
}

/// CLI 凭据链路的续期熔断状态（进程内，不持久化）。
///
/// 为什么不持久化：重启后最多再打 MAX_REFRESH_FAILURES 次刷新、再记同样多
/// 条日志，代价可接受；若落盘则要在「重新登录检测」（指纹比对）之外再维护
/// 过期清理逻辑，收益不抵复杂度。凭据文件 refresh_token 变化由指纹兜底恢复。
static CLI_REFRESH_CIRCUIT: OnceLock<Mutex<RefreshCircuitState>> = OnceLock::new();

fn cli_refresh_circuit() -> &'static Mutex<RefreshCircuitState> {
    CLI_REFRESH_CIRCUIT.get_or_init(|| Mutex::new(RefreshCircuitState::default()))
}

/// 进入刷新前：记录/重置指纹，返回是否应跳过刷新（短持锁，HTTP 在锁外）。
fn cli_circuit_before_refresh(credential_hash: u64) -> bool {
    let mut state = cli_refresh_circuit()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (next, skip) = circuit_before_refresh(*state, credential_hash);
    *state = next;
    skip
}

/// 回写刷新结果：返回本次是否刚触发熔断（调用方据此打唯一一条汇总日志）。
fn cli_circuit_after_refresh(credential_hash: u64, outcome: RefreshOutcome) -> bool {
    let mut state = cli_refresh_circuit()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (next, just_tripped) = circuit_after_refresh(*state, credential_hash, outcome);
    *state = next;
    just_tripped
}

/// 解析额度请求的 Bearer token（含 OAuth 内存续期）。优先级：
/// a. 内存缓存的新 access_token（未过期）；
/// b. 凭据文件的 access_token（未过期 → 直接用并同步内存缓存；CLI 运行
///    期间会自己刷新文件里的 token）；
/// c. 文件 token 过期但有 refresh_token → POST 刷新端点换新（仅进内存
///    缓存，不写文件）；连续「需重登」类失败达 MAX_REFRESH_FAILURES 次后
///    熔断（CLI_REFRESH_CIRCUIT），之后跳过刷新直接走 d，直至凭据变化；
/// d. 刷新失败（网络/HTTP 错误）或熔断中 → 回退文件旧 access_token 试一次，
///    由 /usages 的 401 分支给出最终指引。
/// 并发：锁只保护缓存读写，刷新 HTTP 在锁外执行，偶发重复刷新无害
/// （refresh_token 可复用）。
fn resolve_request_token() -> Result<String, String> {
    let now_ms = chrono::Utc::now().timestamp_millis();

    // a. 内存缓存（上次刷新得到的新 token；锁内只做读取判断）
    {
        let cache = oauth_token_cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cached) = cache.as_ref() {
            if token_usable(cached.expires_at_ms, now_ms) {
                return Ok(cached.access_token.clone());
            }
        }
    }

    match scan_cli_credentials()? {
        KimiCredential::Plain(token) => Ok(token),
        KimiCredential::OAuth(oauth) => {
            // b. 文件 token 未过期 → 直接用并同步内存缓存
            if token_usable(oauth.expires_at_ms, now_ms) {
                store_oauth_cache(oauth.access_token.clone(), oauth.expires_at_ms);
                return Ok(oauth.access_token);
            }
            // c. 过期但有 refresh_token → 换新（只进内存，不写文件）
            let credential_hash = credential_fingerprint(&oauth.refresh_token);
            if cli_circuit_before_refresh(credential_hash) {
                // 熔断中：该 refresh_token 已连续被服务端判失效（只有重新登录
                // 能救活），不再打刷新 HTTP、不再打逐轮日志；直接回退旧文件
                // token，由 /usages 的 401 分支给出最终指引
                return Ok(oauth.access_token);
            }
            match refresh_oauth_token(&oauth.refresh_token) {
                Ok(fresh) => {
                    let token = fresh.access_token.clone();
                    store_oauth_cache(token.clone(), fresh.expires_at_ms);
                    cli_circuit_after_refresh(credential_hash, RefreshOutcome::Success);
                    Ok(token)
                }
                Err(e) => {
                    // d. 刷新失败 → 回退旧 token 试一次
                    let just_tripped = cli_circuit_after_refresh(
                        credential_hash,
                        classify_refresh_error(&e),
                    );
                    if just_tripped {
                        // 只打一条汇总日志，之后静默（逐轮刷屏到此为止）
                        eprintln!(
                            "[agenthud-kimi] OAuth 续期连续 {MAX_REFRESH_FAILURES} 次失败（refresh_token 已失效），已停止自动重试；请重新登录 Kimi Code CLI 或在应用内重新网页登录"
                        );
                    } else {
                        eprintln!(
                            "[agenthud-kimi] OAuth token 自动续期失败（回退凭据文件 token 重试）: {e}"
                        );
                    }
                    Ok(oauth.access_token)
                }
            }
        }
    }
}

/// GET https://api.kimi.com/coding/v1/usages 的响应结构。
/// 顶层 usage 为总（周）额度；limits[] 为多窗口明细（如 5 小时窗口），按
/// window 折算时长归类；user.membership.level 为会员档位；boosterWallet 为
/// 加油包余额；totalQuota 为会员月总额度（实测当前普遍返回空对象 {}，
/// 复用 usage 块结构预埋解析，有值后自动生效）。全部字段 Option + 默认，
/// 结构不匹配时字段为 None（数值字段脏值也容错为 None，整体解析失败则
/// 报错字符串，不 panic）。
#[derive(Debug, Deserialize)]
struct KimiUsagesResponse {
    #[serde(default)]
    user: Option<KimiUser>,
    #[serde(default)]
    usage: Option<KimiUsageBlock>,
    #[serde(default)]
    limits: Vec<KimiLimitEntry>,
    #[serde(rename = "boosterWallet", default)]
    booster_wallet: Option<KimiBoosterWallet>,
    #[serde(rename = "totalQuota", default)]
    total_quota: Option<KimiUsageBlock>,
}

/// user 块：membership.level 为会员档位（如 "LEVEL_BASIC"）。
#[derive(Debug, Deserialize)]
struct KimiUser {
    #[serde(default)]
    membership: Option<KimiMembership>,
}

#[derive(Debug, Deserialize)]
struct KimiMembership {
    #[serde(default)]
    level: Option<String>,
}

/// usage / limits[].detail 共用的用量块：{limit, remaining, resetTime}。
/// 无 used 字段——已用 = limit - remaining；limit/remaining 实际为字符串
/// 数值（"100"，服务端 proto 风格 int64→string），双兼容数字。
#[derive(Debug, Deserialize)]
struct KimiUsageBlock {
    #[serde(default, deserialize_with = "deserialize_flexible_f64")]
    limit: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_flexible_f64")]
    remaining: Option<f64>,
    #[serde(rename = "resetTime", default)]
    reset_time: Option<String>,
}

#[derive(Debug, Deserialize)]
struct KimiLimitEntry {
    #[serde(default)]
    window: Option<KimiLimitWindow>,
    #[serde(default)]
    detail: Option<KimiUsageBlock>,
}

/// 窗口时长：duration（数字）+ timeUnit（枚举字符串，如 300
/// TIME_UNIT_MINUTE）。
#[derive(Debug, Deserialize)]
struct KimiLimitWindow {
    #[serde(default)]
    duration: Option<i64>,
    #[serde(rename = "timeUnit", default)]
    time_unit: Option<String>,
}

#[derive(Debug, Deserialize)]
struct KimiBoosterWallet {
    #[serde(default)]
    balance: Option<KimiBoosterBalance>,
    #[serde(
        rename = "monthlyUsed",
        default,
        deserialize_with = "deserialize_flexible_f64"
    )]
    monthly_used: Option<f64>,
}

#[derive(Debug, Deserialize)]
struct KimiBoosterBalance {
    #[serde(
        rename = "amountLeft",
        default,
        deserialize_with = "deserialize_flexible_f64"
    )]
    amount_left: Option<f64>,
}

/// 数值字段字符串/数字双兼容反序列化：/usages 的 limit/remaining 等字段为
/// proto 风格字符串数值（"100"），同名字段也可能直接是 JSON 数字；字符串
/// trim 后 parse::<f64>，数字直接取，其余类型（含 null）与解析失败一律
/// 容错为 None——单个字段脏值绝不让整体反序列化报错。
fn deserialize_flexible_f64<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(match serde_json::Value::deserialize(deserializer)? {
        serde_json::Value::Number(n) => n.as_f64(),
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    })
}

/// 窗口时长折算为秒（timeUnit 兼容服务端枚举值 TIME_UNIT_MINUTE 与简写
/// MINUTE/MINUTES 等大小写变体）。无法折算返回 None。
fn window_seconds(window: &KimiLimitWindow) -> Option<i64> {
    let duration = window.duration?;
    let unit = window.time_unit.as_deref()?.trim().to_ascii_uppercase();
    let mult: i64 = match unit.as_str() {
        "TIME_UNIT_SECOND" | "SECOND" | "SECONDS" => 1,
        "TIME_UNIT_MINUTE" | "MINUTE" | "MINUTES" => 60,
        "TIME_UNIT_HOUR" | "HOUR" | "HOURS" => 3_600,
        "TIME_UNIT_DAY" | "DAY" | "DAYS" => 86_400,
        "TIME_UNIT_WEEK" | "WEEK" | "WEEKS" => 604_800,
        _ => return None,
    };
    Some(duration.saturating_mul(mult))
}

/// resetTime（RFC3339 字符串，如 "2026-08-28T09:58:45.362281Z"）→ 毫秒
/// 时间戳；微秒精度自然截断到毫秒；解析失败返回 None。
fn parse_reset_time_ms(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s.trim())
        .ok()
        .map(|t| t.timestamp_millis())
}

/// (limit-remaining)/limit → 已用百分比（0-100）。limit/remaining 缺失或
/// limit 非正值时返回 None（防除零）。
fn pct_from_limit_remaining(limit: Option<f64>, remaining: Option<f64>) -> Option<f64> {
    let limit = limit?;
    let remaining = remaining?;
    if limit <= 0.0 {
        return None;
    }
    Some((limit - remaining) / limit * 100.0)
}

/// 响应 → 前端展示结构（纯函数，便于单测）：
/// - limits[] 按 window 折算秒数归类，≥2 天 → 周窗口槽，其余 → 5 小时窗口槽
///   （同槽后出现的覆盖先出现的，参照 codex.rs 的 classify 思路）；
/// - 顶层 usage 为周额度（权威口径），存在时覆盖 weekly 槽；
/// - totalQuota（会员月总额度）→ monthly 槽，空对象自然解析为全 None；
/// - 任一窗口或加油包字段有值才返回 Some，否则 None（额度块不展示）。
fn rate_limits_from_response(resp: &KimiUsagesResponse) -> Option<KimiRateLimits> {
    let mut hour5: Option<(Option<f64>, Option<i64>)> = None;
    let mut weekly: Option<(Option<f64>, Option<i64>)> = None;
    for entry in &resp.limits {
        let (Some(window), Some(detail)) = (entry.window.as_ref(), entry.detail.as_ref()) else {
            continue;
        };
        let slot = (
            pct_from_limit_remaining(detail.limit, detail.remaining),
            detail.reset_time.as_deref().and_then(parse_reset_time_ms),
        );
        if window_seconds(window).unwrap_or(0) >= 2 * 86_400 {
            weekly = Some(slot);
        } else {
            hour5 = Some(slot);
        }
    }
    if let Some(usage) = resp.usage.as_ref() {
        let slot = (
            pct_from_limit_remaining(usage.limit, usage.remaining),
            usage.reset_time.as_deref().and_then(parse_reset_time_ms),
        );
        if slot.0.is_some() || slot.1.is_some() {
            weekly = Some(slot);
        }
    }

    let plan_type = resp
        .user
        .as_ref()
        .and_then(|u| u.membership.as_ref())
        .and_then(|m| m.level.clone());
    let primary_pct = hour5.as_ref().and_then(|s| s.0);
    let primary_reset_at = hour5.as_ref().and_then(|s| s.1);
    let secondary_pct = weekly.as_ref().and_then(|s| s.0);
    let secondary_reset_at = weekly.as_ref().and_then(|s| s.1);
    let booster_balance = resp
        .booster_wallet
        .as_ref()
        .and_then(|w| w.balance.as_ref())
        .and_then(|b| b.amount_left);
    let booster_monthly_used = resp.booster_wallet.as_ref().and_then(|w| w.monthly_used);
    let monthly_pct = resp
        .total_quota
        .as_ref()
        .and_then(|q| pct_from_limit_remaining(q.limit, q.remaining));
    let monthly_reset_at = resp
        .total_quota
        .as_ref()
        .and_then(|q| q.reset_time.as_deref())
        .and_then(parse_reset_time_ms);

    if primary_pct.is_some()
        || secondary_pct.is_some()
        || booster_balance.is_some()
        || monthly_pct.is_some()
    {
        Some(KimiRateLimits {
            plan_type,
            primary_pct,
            primary_reset_at,
            secondary_pct,
            secondary_reset_at,
            booster_balance,
            booster_monthly_used,
            monthly_pct,
            monthly_reset_at,
        })
    } else {
        None
    }
}

/// 实时额度结果缓存（成功 60s / 失败 15s 双 TTL，照 claude.rs 模式）。
/// 成功缓存：前端多命令高频触发，防止打爆端点。失败负缓存：无凭据/网络
/// 不通时同样会被高频触发，短暂缓存失败结果避免重试风暴。
static LIVE_LIMITS_CACHE: OnceLock<
    Mutex<Option<(std::time::Instant, Result<Option<KimiRateLimits>, String>)>>,
> = OnceLock::new();

/// single-flight 在途标记：True = 有线程正在发真实 HTTP（照 codex.rs 模式）。
/// 同一轮多个命令并发同时 cache miss 时，只有首个线程发请求，其余在
/// Condvar 上等待共享同一份结果；kimi 的未缓存路径含「CLI 失败后逐凭证
/// 回退」的真实 HTTP（fallback_limits_from_credentials），并发重复执行
/// 既浪费也可能触发服务端限流。等待有上限（大于 HTTP 总超时），leader
/// 意外挂死时等待者超时后退回各自请求，不会永久阻塞。
static LIVE_LIMITS_INFLIGHT: OnceLock<(Mutex<bool>, std::sync::Condvar)> = OnceLock::new();

/// single-flight 等待上限：略大于 HTTP 总超时 10s，leader 正常必然先完成。
const LIVE_LIMITS_MAX_WAIT: std::time::Duration = std::time::Duration::from_secs(15);

/// 拉取 Kimi 订阅额度（带缓存版，供诊断/测试用）。
#[allow(dead_code)]
pub fn fetch_live_rate_limits() -> Result<Option<KimiRateLimits>, String> {
    fetch_live_rate_limits_with_freshness().map(|(limits, _)| limits)
}

/// 拉取实时额度并标记本次结果是否来自新的 HTTP 请求。
/// 缓存命中仍可用于当前进度展示，但不应作为新的历史采样。
/// single-flight 的等待者拿到的是 leader 新请求的结果，但标记为 false：
/// 同一轮的采样由 leader 完成一次即可，避免并发命令各自重复写入历史。
pub fn fetch_live_rate_limits_with_freshness(
) -> Result<(Option<KimiRateLimits>, bool), String> {
    loop {
        // 1) 缓存命中（双 TTL）：Ok 60s / Err 15s（负缓存防重试风暴）
        let cache = LIVE_LIMITS_CACHE.get_or_init(|| Mutex::new(None));
        {
            let guard = cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((at, val)) = guard.as_ref() {
                let ttl = if val.is_ok() { 60 } else { 15 };
                if at.elapsed() < std::time::Duration::from_secs(ttl) {
                    return val.clone().map(|limits| (limits, false));
                }
            }
        }

        // 2) single-flight：有在途请求则等待（leader 完成后先写缓存再清标记，
        //    醒来回到循环头必然命中缓存）；等待超时视为 leader 挂死，退回直接请求
        let (lock, cond) = LIVE_LIMITS_INFLIGHT
            .get_or_init(|| (Mutex::new(false), std::sync::Condvar::new()));
        {
            let mut inflight = lock.lock().unwrap_or_else(|p| p.into_inner());
            if *inflight {
                let deadline = std::time::Instant::now() + LIVE_LIMITS_MAX_WAIT;
                while *inflight {
                    let remain = deadline.saturating_duration_since(std::time::Instant::now());
                    if remain.is_zero() {
                        break;
                    }
                    let (guard, _) = cond
                        .wait_timeout(inflight, remain)
                        .unwrap_or_else(|p| p.into_inner());
                    inflight = guard;
                }
                if !*inflight {
                    continue; // leader 已完成并写入缓存，回循环头取结果
                }
                // 超时（leader 意外挂死）：放弃等待，本线程直接请求
                //（退化为无 single-flight 的旧行为，多发一次无害）
                eprintln!("[agenthud-kimi] 实时额度在途请求等待超时，本线程改为直接请求");
            }
            *inflight = true;
        }

        // 3) leader：执行真实 HTTP（含逐凭证回退），写缓存后广播唤醒所有等待者
        // CLI 链路失败（无 CLI 登录态/网络不通）时回退凭证体系：~/.agenthud/credentials/
        // kimi.json 里的应用内网页登录凭证。回退本身是逐凭证的真实 HTTP 查询，
        // 与 CLI 直连同样按 Ok 缓存 60s TTL（防止与凭证体系前端 120s 轮询叠加成
        // 高频请求），freshness 由返回值标记为 true（可进历史采样）；回退失败
        // 维持原 CLI 错误（文案已含 CLI 与网页登录双路径引导），负缓存 15s 不变。
        let result = match fetch_live_rate_limits_uncached() {
            Ok(limits) => Ok(limits),
            Err(cli_err) => fallback_limits_from_credentials()
                .map(Some)
                .ok_or(cli_err),
        };
        *cache.lock().unwrap_or_else(|p| p.into_inner()) =
            Some((std::time::Instant::now(), result.clone()));
        {
            let mut inflight = lock.lock().unwrap_or_else(|p| p.into_inner());
            *inflight = false;
            cond.notify_all();
        }
        return result.map(|limits| (limits, true));
    }
}

// ===== 官方会员档位名（GET {api_base}/me，档位展示优化）=====

/// GET {api_base}/me 的响应结构（实测返回 user_id/nickname/user_level/
/// user_level_name/region 等）。只关心 user_level_name——官方会员档位名
/// （Adagio/Andante/Moderato/Allegretto/Allegro）。字段全 Option + serde
/// default，缺字段不报错；user_level_name 类型不符（脏值）时整体解析失败，
/// 由 parse_user_level_name 容错为 None。
#[derive(Debug, Deserialize)]
struct MeResponse {
    #[serde(default)]
    user_level_name: Option<String>,
}

/// 解析 /me 响应体中的官方会员档位名（纯函数，便于单测）：
/// user_level_name trim 后非空才返回；字段缺失/为空/类型脏值/整体非法 JSON
/// 一律 None。与 user.membership.level 的区别：前者是官方对外的会员档位名
/// （如 "Moderato"），后者是 usages 接口的内部枚举（如 "LEVEL_BASIC"），用户
/// 看不懂，故仅作回退。
fn parse_user_level_name(body: &str) -> Option<String> {
    let resp: MeResponse = serde_json::from_str(body).ok()?;
    resp.user_level_name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
}

/// 档位名缓存 TTL：10 分钟。成功与失败统一缓存——官方档位极少变化，无需每次
/// 刷新额度都打一次 /me；401（OAuth 过期）/网络故障同样进负缓存，刷新 OAuth
/// 后最迟 10 分钟自动恢复显示官方名，期间回退 membership.level，不值得频繁重试。
const USER_LEVEL_NAME_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(600);

static USER_LEVEL_NAME_CACHE: OnceLock<Mutex<Option<(std::time::Instant, Option<String>)>>> =
    OnceLock::new();

fn user_level_name_cache()
-> &'static Mutex<Option<(std::time::Instant, Option<String>)>> {
    USER_LEVEL_NAME_CACHE.get_or_init(|| Mutex::new(None))
}

/// 获取官方会员档位名（GET {api_base}/me 的 user_level_name，带 10 分钟缓存）。
/// 任何失败（无凭据 / 401/403 / 网络错误 / 解析失败 / 字段为空）一律返回 None，
/// 由调用方回退 user.membership.level——本接口只为档位展示可读性服务，绝不做
/// 阻断性诊断依据；401 时也不清 OAuth 缓存（usages 请求会自行处理凭据失效）。
fn fetch_user_level_name() -> Option<String> {
    // 缓存命中：成功与失败同按 10 分钟 TTL 复用（锁内只做读取判断）
    {
        let guard = user_level_name_cache()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some((at, val)) = guard.as_ref() {
            if at.elapsed() < USER_LEVEL_NAME_CACHE_TTL {
                return val.clone();
            }
        }
    }

    let fetched: Option<String> = (|| {
        let token = resolve_request_token().ok()?;
        let endpoints = kimi_endpoints();
        match build_kimi_agent()
            .get(&format!("{}/me", endpoints.api_base))
            .set("Authorization", &format!("Bearer {token}"))
            .set("Accept", "application/json")
            .call()
        {
            Ok(resp) => match resp.into_string() {
                Ok(body) => parse_user_level_name(&body),
                Err(e) => {
                    eprintln!("[agenthud-kimi] 读取 /me 响应体失败（回退 usages 枚举档位）: {e}");
                    None
                }
            },
            Err(e) => {
                eprintln!("[agenthud-kimi] 获取官方会员档位失败（回退 usages 枚举档位）: {e}");
                None
            }
        }
    })();

    *user_level_name_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some((std::time::Instant::now(), fetched.clone()));
    fetched
}

fn fetch_live_rate_limits_uncached() -> Result<Option<KimiRateLimits>, String> {
    let token = resolve_request_token()?;
    let endpoints = kimi_endpoints();
    let agent = build_kimi_agent();

    let resp_result = agent
        .get(&format!("{}/usages", endpoints.api_base))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "application/json")
        .call();
    let resp = resp_result.map_err(|e| match &e {
        // OAuth token 被服务端拒绝：清空内存缓存，下次取 token 改走
        // 重读凭据文件/刷新路径，避免无效 token 在缓存 TTL 内反复 401
        ureq::Error::Status(401, _) | ureq::Error::Status(403, _) => {
            clear_oauth_cache();
            "Kimi 额度接口鉴权失败（OAuth 凭据已过期且自动续期失败）：请运行一次 kimi 命令刷新登录"
                .to_string()
        }
        _ => format!("Kimi 实时额度请求失败（网络错误或服务不可用）: {e}"),
    })?;
    let usages: KimiUsagesResponse = resp
        .into_json()
        .map_err(|e| format!("解析实时额度失败: {e}"))?;
    let mut limits = rate_limits_from_response(&usages);
    // 档位合并：官方会员档位名（/me 的 user_level_name）优先，获取失败回退
    // user.membership.level。rate_limits_from_response 保持纯函数不动（单测
    // 直接断言其原始输出），合并只发生在真实调用侧。
    if let Some(entry) = limits.as_mut() {
        entry.plan_type = fetch_user_level_name().or(entry.plan_type.take());
    }
    Ok(limits)
}

/// CLI 链路失败时的凭证体系回退：读 ~/.agenthud/credentials/kimi.json 全部凭证
/// （应用内网页登录保存的 refresh_token / 手动 API Key），复用凭证链路逐条
/// 查询，取第一条查询成功（status=ok）且带窗口数据的条目映射为
/// KimiRateLimits。无凭证 / 读取失败 / 全部凭证查询失败返回 None，调用方
/// 维持原 CLI 错误。每次回退都是真实 HTTP 查询（逐凭证串行），频率由
/// LIVE_LIMITS_CACHE 的成功 60s TTL 兜住，不会与前端凭证轮询叠加成高频请求。
fn fallback_limits_from_credentials() -> Option<KimiRateLimits> {
    let snapshots = crate::provider_credentials::load_query_snapshots("kimi").ok()?;
    if snapshots.is_empty() {
        return None;
    }
    let entry = fetch_quota_entries(&snapshots)
        .into_iter()
        .find(|e| e.status == "ok" && !e.windows.is_empty())?;
    limits_from_quota_entry(&entry)
}

/// ProviderQuotaEntry → KimiRateLimits 纯映射（单测覆盖）：窗口按 key 归位
/// （hour5→primary / weekly→secondary / monthly→monthly 的已用百分比与重置
/// 时间），balance.amount → booster_balance（加油包月已用凭证条目无来源，
/// 恒 None 不伪造），plan_name → plan_type。归位后三个窗口槽全空（key 均
/// 无法识别 / 百分比全缺）视为回退失败返回 None——只有余额、没有任何窗口
/// 百分比的条目撑不起额度卡的窗口行。
fn limits_from_quota_entry(
    entry: &crate::provider_quota::ProviderQuotaEntry,
) -> Option<KimiRateLimits> {
    let mut limits = KimiRateLimits {
        plan_type: entry.plan_name.clone(),
        booster_balance: entry.balance.as_ref().map(|b| b.amount),
        booster_monthly_used: None,
        ..KimiRateLimits::default()
    };
    for w in &entry.windows {
        match w.key.as_str() {
            "hour5" => {
                limits.primary_pct = w.used_percent;
                limits.primary_reset_at = w.resets_at;
            }
            "weekly" => {
                limits.secondary_pct = w.used_percent;
                limits.secondary_reset_at = w.resets_at;
            }
            "monthly" => {
                limits.monthly_pct = w.used_percent;
                limits.monthly_reset_at = w.resets_at;
            }
            // 未知 key（未来新增窗口形态）：忽略，不影响其余窗口归位
            _ => {}
        }
    }
    let usable = limits.primary_pct.is_some()
        || limits.secondary_pct.is_some()
        || limits.monthly_pct.is_some();
    usable.then_some(limits)
}

// ===== 通用凭证体系链路（provider="kimi"，~/.agenthud/credentials/kimi.json）=====
//
// 与上方 CLI 链路的关系（对齐 claude/cursor 先例）：本地 CLI 登录态继续走
// resolve_request_token / fetch_live_rate_limits*（主面板额度卡，带缓存与
// 历史采样），凭证体系的每条凭证独立走本链路（get_provider_quota("kimi")，
// 面板「其他账号」区），两路互不并入、避免双查询。
//
// 凭证语义：
// - kind=apiKey：secret 即 API Key，直接作 Bearer（服务端与 OAuth token
//   同一 usages 接口，不区分鉴权形态）；
// - kind=token：secret 是 OAuth refresh_token（网页登录/CLI 凭据的
//   refresh_token，实测非 rotation 型可复用），先换新 access_token 再查询；
// - region：凭证所属区域决定域名组（None/空按大陆 .com，与 CLI region
//   文件语义一致）。

/// 凭证链路的 access_token 内存缓存（key = credential_id）：token 型凭证
/// 的 secret 是长效 refresh_token，access_token 短效（15 分钟），仅在缓存
/// 缺失/过期时换新。并发口径与 CLI 链路 OAUTH_TOKEN_CACHE 一致——锁只保护
/// 哈希表读写，换新 HTTP 在锁外执行，偶发重复换新无害（refresh_token 可复用）。
static CREDENTIAL_TOKEN_CACHE: OnceLock<Mutex<HashMap<String, OAuthTokenCache>>> =
    OnceLock::new();

fn credential_token_cache() -> &'static Mutex<HashMap<String, OAuthTokenCache>> {
    CREDENTIAL_TOKEN_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 清空某条凭证的缓存（usages 对换新后的 access_token 仍返回 401/403 时
/// 调用：token 可能已被服务端吊销，置空使下次查询重新走换新路径，避免
/// 无效 token 在缓存有效期内反复 401）。
fn clear_credential_token_cache(credential_id: &str) {
    credential_token_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(credential_id);
}

/// 凭证链路 refresh_token 换新失败分类。
#[derive(Debug)]
enum CredentialTokenFailure {
    /// refresh_token 被服务端拒绝（401/403）→ 条目按 expired 处理，引导重新登录
    Rejected,
    /// 网络/服务不可用或响应异常 → 条目按 error 处理（不误导为过期）
    Network(String),
}

/// 用 refresh_token 换新 access_token（指定 oauth_host：凭证区域可能与
/// CLI region 文件不同，域名随凭证 region 走）。返回的缓存条目由调用方
/// 决定只进内存，本函数不碰任何文件（凭证 secret 本身就是 refresh_token）。
fn refresh_credential_token(
    oauth_host: &str,
    refresh_token: &str,
) -> Result<OAuthTokenCache, CredentialTokenFailure> {
    let resp = build_kimi_agent()
        .post(&format!("{oauth_host}/api/oauth/token"))
        .send_form(&[
            ("client_id", KIMI_OAUTH_CLIENT_ID),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ]);
    let resp = match resp {
        Ok(resp) => resp,
        // refresh_token 被服务端拒绝：明确引导重新登录
        Err(ureq::Error::Status(401, _)) | Err(ureq::Error::Status(403, _)) => {
            return Err(CredentialTokenFailure::Rejected);
        }
        Err(e) => {
            return Err(CredentialTokenFailure::Network(format!(
                "刷新登录凭证失败（网络错误或服务不可用）: {e}"
            )));
        }
    };
    let body: OAuthTokenResponse = resp
        .into_json()
        .map_err(|e| CredentialTokenFailure::Network(format!("解析刷新响应失败: {e}")))?;
    let access_token = body
        .access_token
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .ok_or(CredentialTokenFailure::Network(
            "刷新响应缺少 access_token".to_string(),
        ))?;
    // expires_in 缺失按 CLI 实测值 900 秒兜底（与 CLI 链路同口径）
    let expires_in_s = body.expires_in.unwrap_or(900).max(0);
    let expires_at_ms = chrono::Utc::now().timestamp_millis() + expires_in_s.saturating_mul(1000);
    Ok(OAuthTokenCache {
        access_token,
        expires_at_ms,
    })
}

/// 凭证体系链路的续期熔断状态（key = credential_id，进程内，不持久化；阈值
/// 与 CLI 链路共用 MAX_REFRESH_FAILURES）。
///
/// 为什么不清理已删除凭证的状态：HashMap 体量极小（每条凭证一个定长状态），
/// 且重新添加凭证必然带来新 secret → 指纹不同自动重置，无需删除钩子；
/// 重启后状态归零也只会多打最多 MAX_REFRESH_FAILURES 次换新请求。
static CREDENTIAL_REFRESH_CIRCUIT: OnceLock<Mutex<HashMap<String, RefreshCircuitState>>> =
    OnceLock::new();

fn credential_refresh_circuit() -> &'static Mutex<HashMap<String, RefreshCircuitState>> {
    CREDENTIAL_REFRESH_CIRCUIT.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 进入换新前：记录/重置指纹，返回是否应跳过换新（短持锁，HTTP 在锁外）。
fn credential_circuit_before_refresh(credential_id: &str, credential_hash: u64) -> bool {
    let mut map = credential_refresh_circuit()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = map.entry(credential_id.to_string()).or_default();
    let (next, skip) = circuit_before_refresh(*entry, credential_hash);
    *entry = next;
    skip
}

/// 回写换新结果：返回本次是否刚触发熔断（调用方据此打唯一一条汇总日志）。
fn credential_circuit_after_refresh(
    credential_id: &str,
    credential_hash: u64,
    outcome: RefreshOutcome,
) -> bool {
    let mut map = credential_refresh_circuit()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = map.entry(credential_id.to_string()).or_default();
    let (next, just_tripped) = circuit_after_refresh(*entry, credential_hash, outcome);
    *entry = next;
    just_tripped
}

/// 解析单条凭证查询用的 Bearer token（apiKey 直接用；token 型查缓存/换新，
/// 换新成功写入内存缓存。锁内只做读写判断，换新 HTTP 在锁外）。token 型连续
/// 「需重登」类失败达 MAX_REFRESH_FAILURES 次后熔断（CREDENTIAL_REFRESH_CIRCUIT），
/// 之后不再发换新 HTTP，直接按 Rejected 返回（条目文案不变），直至 secret 变化。
fn resolve_credential_token(
    credential_id: &str,
    kind: &str,
    secret: &str,
    oauth_host: &str,
) -> Result<String, CredentialTokenFailure> {
    let secret = secret.trim();
    if secret.is_empty() {
        // 存储层已拦截空 secret，防御性兜底（不暴露任何内容）
        return Err(CredentialTokenFailure::Network("凭证内容为空".to_string()));
    }
    if kind == "apiKey" {
        return Ok(secret.to_string());
    }
    // token 型：secret 视为 refresh_token，先查缓存（60 秒过期提前量同 CLI 链路）
    let now_ms = chrono::Utc::now().timestamp_millis();
    {
        let cache = credential_token_cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cached) = cache.get(credential_id) {
            if token_usable(cached.expires_at_ms, now_ms) {
                return Ok(cached.access_token.clone());
            }
        }
    }
    let credential_hash = credential_fingerprint(secret);
    if credential_circuit_before_refresh(credential_id, credential_hash) {
        // 熔断中：secret 已连续被服务端拒绝（需重登），不再白打换新 HTTP；
        // 直接按「登录已失效」返回，条目继续显示既有引导文案
        return Err(CredentialTokenFailure::Rejected);
    }
    match refresh_credential_token(oauth_host, secret) {
        Ok(fresh) => {
            let token = fresh.access_token.clone();
            credential_token_cache()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(credential_id.to_string(), fresh);
            credential_circuit_after_refresh(
                credential_id,
                credential_hash,
                RefreshOutcome::Success,
            );
            Ok(token)
        }
        Err(failure) => {
            // Rejected 天然就是「需重登」类；Network 不计数（可能是抖动）
            let outcome = match &failure {
                CredentialTokenFailure::Rejected => RefreshOutcome::RequiresRelogin,
                CredentialTokenFailure::Network(_) => RefreshOutcome::NetworkFailure,
            };
            let just_tripped =
                credential_circuit_after_refresh(credential_id, credential_hash, outcome);
            if just_tripped {
                eprintln!(
                    "[agenthud-kimi] 凭证 {credential_id} 的 OAuth 续期连续 {MAX_REFRESH_FAILURES} 次失败（refresh_token 已失效），已停止自动重试；请删除该凭证后重新添加（支持网页登录）"
                );
            }
            Err(failure)
        }
    }
}

/// GET {api_base}/usages 单凭证查询（展平为 (HTTP 状态码, 响应体)；
/// 网络层彻底失败变 Err 中文原因）。结构与 CLI 链路的同名请求一致，
/// 独立成函数以便凭证循环复用 provider_quota::flatten_response 口径。
fn fetch_credential_usages_raw(
    api_base: &str,
    token: &str,
) -> Result<(u16, Option<String>), String> {
    let result = build_kimi_agent()
        .get(&format!("{api_base}/usages"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "application/json")
        .call();
    crate::provider_quota::flatten_response(result)
}

/// usages 响应 → 单个展示窗口（KimiUsageBlock → ProviderQuotaWindow 的
/// 公共部分；key/title 由调用方按窗口槽补齐）。
fn credential_window_from_block(
    block: &KimiUsageBlock,
) -> crate::provider_quota::ProviderQuotaWindow {
    crate::provider_quota::ProviderQuotaWindow {
        key: String::new(),
        title: String::new(),
        used_percent: pct_from_limit_remaining(block.limit, block.remaining),
        // 已用 = limit - remaining（remaining 超出 limit 时按 0 兜底）
        used: match (block.limit, block.remaining) {
            (Some(limit), Some(remaining)) => Some((limit - remaining).max(0.0)),
            _ => None,
        },
        total: block.limit,
        // 服务端未提供明确的数量单位口径，不标注（前端只展示数值与百分比）
        unit: None,
        resets_at: block
            .reset_time
            .as_deref()
            .and_then(parse_reset_time_ms),
    }
}

/// usages 响应 → 展示条目（纯函数，单测覆盖）：
/// - limits[] 按 window 折算秒数归类：≥2 天 → 周窗，其余 → 5 小时窗
///   （同槽后出现的覆盖先出现的，与 rate_limits_from_response 同口径）；
/// - 顶层 usage 为周额度权威口径，有值（pct/reset 任一非 None）时覆盖周窗；
/// - totalQuota（会员月总额度）→ 月窗（空对象 {} 自然全 None，不产出窗口）；
/// - boosterWallet.balance.amountLeft → balance（币种 ¥；口径与主面板
///   KimiRateLimits.booster_balance 一致，不做单位换算）；
/// - plan_name 取 user.membership.level（内部枚举值；凭证链路不为档位名
///   额外调 /me，主面板已展示官方名）。
fn quota_entry_from_response(
    credential_id: &str,
    label: &str,
    resp: &KimiUsagesResponse,
) -> crate::provider_quota::ProviderQuotaEntry {
    use crate::provider_quota::{now_ms, ProviderQuotaBalance, ProviderQuotaEntry};

    let mut hour5: Option<crate::provider_quota::ProviderQuotaWindow> = None;
    let mut weekly: Option<crate::provider_quota::ProviderQuotaWindow> = None;
    for entry in &resp.limits {
        let (Some(window), Some(detail)) = (entry.window.as_ref(), entry.detail.as_ref()) else {
            continue;
        };
        let win = credential_window_from_block(detail);
        if window_seconds(window).unwrap_or(0) >= 2 * 86_400 {
            weekly = Some(win);
        } else {
            hour5 = Some(win);
        }
    }
    // 顶层 usage 优先（权威周口径）
    if let Some(usage) = resp.usage.as_ref() {
        let win = credential_window_from_block(usage);
        if win.used_percent.is_some() || win.resets_at.is_some() {
            weekly = Some(win);
        }
    }

    let mut windows = Vec::new();
    if let Some(mut win) = hour5 {
        win.key = "hour5".to_string();
        win.title = "5h".to_string();
        windows.push(win);
    }
    if let Some(mut win) = weekly {
        win.key = "weekly".to_string();
        win.title = "本周".to_string();
        windows.push(win);
    }
    if let Some(quota) = resp.total_quota.as_ref() {
        let win = credential_window_from_block(quota);
        // 空对象（服务端当前普遍形态）全 None：不产出空窗口
        if win.used_percent.is_some() || win.total.is_some() || win.resets_at.is_some() {
            windows.push(crate::provider_quota::ProviderQuotaWindow {
                key: "monthly".to_string(),
                title: "本月".to_string(),
                ..win
            });
        }
    }

    let balance = resp
        .booster_wallet
        .as_ref()
        .and_then(|w| w.balance.as_ref())
        .and_then(|b| b.amount_left)
        .map(|amount| ProviderQuotaBalance {
            amount,
            currency: "¥".to_string(),
            granted: None,
            topped_up: None,
            total_cost: None,
        });
    let plan_name = resp
        .user
        .as_ref()
        .and_then(|u| u.membership.as_ref())
        .and_then(|m| m.level.clone());

    ProviderQuotaEntry {
        credential_id: credential_id.to_string(),
        label: label.to_string(),
        status: "ok".to_string(),
        windows,
        balance,
        plan_name,
        message: None,
        updated_at: now_ms(),
    }
}

/// 单凭证查询原始结果 → 展示条目（纯函数，单测覆盖）。分支对齐 claude.rs
/// entry_from_usage_raw：401/403(expired「登录已失效」引导重新登录) >
/// 网络失败(error) > 非 200(error) > 解析失败/缺用量(error) > 成功(ok)。
fn quota_entry_from_raw(
    credential_id: &str,
    label: &str,
    raw: &Result<(u16, Option<String>), String>,
) -> crate::provider_quota::ProviderQuotaEntry {
    use crate::provider_quota::{now_ms, ProviderQuotaEntry};
    let fail = |status: &str, message: String| ProviderQuotaEntry {
        credential_id: credential_id.to_string(),
        label: label.to_string(),
        status: status.to_string(),
        windows: vec![],
        balance: None,
        plan_name: None,
        message: Some(message),
        updated_at: now_ms(),
    };
    let (status, body) = match raw {
        Ok(pair) => pair.clone(),
        Err(e) => return fail("error", e.clone()),
    };
    if status == 401 || status == 403 {
        // 换新后的 access_token 被服务端拒绝：调用方已清该凭证的 token 缓存，
        // 下一轮查询会重新换新（region 切换等场景可自愈），故不引导删除凭证，
        // 只提示稍后手动刷新；refresh_token 本身失效走 Rejected 分支（另有文案）
        return fail(
            "expired",
            "登录状态已重置，请稍后手动刷新重试".to_string(),
        );
    }
    if status != 200 {
        return fail("error", format!("Kimi 额度查询失败（HTTP {status}）"));
    }
    let resp: KimiUsagesResponse = match serde_json::from_str(body.as_deref().unwrap_or_default())
    {
        Ok(resp) => resp,
        Err(e) => return fail("error", format!("Kimi 额度响应解析失败: {e}")),
    };
    let entry = quota_entry_from_response(credential_id, label, &resp);
    if entry.windows.is_empty() && entry.balance.is_none() {
        return fail("error", "Kimi 额度响应缺少用量数据".to_string());
    }
    entry
}

/// 查询凭证体系（provider="kimi"）全部凭证的订阅额度：逐条凭证换 token
/// （apiKey 直用 / token 型 refresh_token 换新，按 credential_id 缓存）→
/// 调该凭证 region 对应域名组的 usages → 映射为展示条目。单条失败产出
/// error/expired 条目不阻塞其他条目（对齐 claude.rs fetch_manual_quota_entries）。
pub(crate) fn fetch_quota_entries(
    snapshots: &[crate::provider_credentials::CredentialQuerySnapshot],
) -> Vec<crate::provider_quota::ProviderQuotaEntry> {
    let mut entries = Vec::new();
    for cred in snapshots {
        // 域名组随凭证 region（None/空 = 大陆 .com，语义与 CLI region 文件一致）
        let endpoints = endpoints_for_region(cred.region.as_deref().unwrap_or(""));
        let entry = match resolve_credential_token(&cred.id, &cred.kind, &cred.secret, endpoints.oauth_host)
        {
            Ok(token) => {
                let raw = fetch_credential_usages_raw(endpoints.api_base, &token);
                let entry = quota_entry_from_raw(&cred.id, &cred.label, &raw);
                // 换新后的 access_token 仍被服务端拒绝：清该凭证缓存，下一轮
                // 查询重新换新（token 可能已被吊销，避免缓存有效期内反复 401）
                if entry.status == "expired" {
                    clear_credential_token_cache(&cred.id);
                }
                entry
            }
            Err(failure) => {
                let (status, message) = match &failure {
                    CredentialTokenFailure::Rejected => (
                        "expired",
                        "登录已失效，请删除该凭证后重新添加（支持网页登录）".to_string(),
                    ),
                    CredentialTokenFailure::Network(m) => ("error", m.clone()),
                };
                crate::provider_quota::ProviderQuotaEntry {
                    credential_id: cred.id.clone(),
                    label: cred.label.clone(),
                    status: status.to_string(),
                    windows: vec![],
                    balance: None,
                    plan_name: None,
                    message: Some(message),
                    updated_at: crate::provider_quota::now_ms(),
                }
            }
        };
        entries.push(entry);
    }
    entries
}

// ============================================================
// 翻译链路（只读登录态探测 + 按需换新，供 island/translate/platforms 使用）
// ============================================================

/// 翻译链路：本机 Kimi Code CLI 登录态是否可用于翻译（只读文件探测，不刷新）。
pub(crate) fn has_local_translation_login() -> bool {
    scan_cli_credentials().is_ok()
}

/// 翻译链路：读取本机 CLI 登录态的 Bearer 与区域（api.kimi.ai → Some("global")）。
/// 复用 resolve_request_token 的既有内存缓存/换新/熔断逻辑；错误为中文且不含
/// secret。刷新失败时沿既有口径回退文件旧 token，由实际翻译请求的 401 兜底。
pub(crate) fn local_translation_bearer() -> Result<(String, Option<String>), String> {
    let token = resolve_request_token()?;
    let region = (kimi_endpoints().api_base == "https://api.kimi.ai/coding/v1")
        .then(|| "global".to_string());
    Ok((token, region))
}

/// 翻译链路：凭证体系里的 Kimi 凭证 → Bearer 与 API 基址。
/// apiKey 直接作 Bearer；token 型 secret 是 refresh_token，复用既有换新/缓存/
/// 熔断链路。失败返回中文原因（不含 secret）。
pub(crate) fn translation_bearer_for_credential(
    credential_id: &str,
    kind: &str,
    secret: &str,
    region: Option<&str>,
) -> Result<(String, &'static str), String> {
    let endpoints = endpoints_for_region(region.unwrap_or(""));
    let token = resolve_credential_token(credential_id, kind, secret, endpoints.oauth_host)
        .map_err(|failure| match failure {
            CredentialTokenFailure::Rejected => {
                "Kimi 登录已失效，请删除该凭证后重新添加（支持网页登录）".to_string()
            }
            CredentialTokenFailure::Network(message) => message,
        })?;
    Ok((token, endpoints.api_base))
}

// ===== 诊断 =====

/// Kimi 诊断信息（排查"无数据"问题）
#[derive(Debug, Clone, Serialize)]
pub struct KimiDebugInfo {
    /// sessions 目录路径
    pub sessions_dir: String,
    /// 目录是否存在
    pub sessions_dir_exists: bool,
    /// 目录下 wire.jsonl 文件数
    pub session_files: usize,
    /// 导入库累计记录数
    pub imported_records: i64,
    /// 最新一条用量的时间（毫秒）
    pub latest_session_ms: Option<i64>,
}

/// 诊断信息（get_claude_debug 同款用途）。导入失败不阻断——目录不存在时
/// 恰恰要靠这些字段定位问题。诊断必须真实执行导入（绕过节流）。
pub fn debug_info() -> Result<KimiDebugInfo, String> {
    if let Err(e) = import_incremental_force() {
        eprintln!("[agenthud-kimi] 诊断时增量导入失败: {e}");
    }

    let dir = sessions_dir_path();
    let mut files = Vec::new();
    if dir.is_dir() {
        collect_session_files(&dir, 6, &mut files);
    }

    let (imported_records, latest_session_ms) = open_kimi_db()
        .map(|conn| {
            conn.query_row(
                "SELECT COUNT(*), MAX(started_at) FROM model_usage",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap_or((0, None))
        })
        .unwrap_or((0, None));

    Ok(KimiDebugInfo {
        sessions_dir: dir.display().to_string(),
        sessions_dir_exists: dir.is_dir(),
        session_files: files.len(),
        imported_records,
        latest_session_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// usage.record 字段映射与 computed_total：四字段映射到 zcode 口径，
    /// 缺失字段按 0 容错，总量为四项之和。
    #[test]
    fn usage_record_field_mapping_and_total() {
        let line: WireLine = serde_json::from_str(
            r#"{"type":"usage.record","model":"kimi-k2-0905","time":1756000000000,
                "usage":{"inputOther":100,"output":50,"inputCacheRead":200,"inputCacheCreation":30}}"#,
        )
        .expect("usage.record 解析失败");
        assert_eq!(line.line_type.as_deref(), Some("usage.record"));
        assert_eq!(line.model.as_deref(), Some("kimi-k2-0905"));
        assert_eq!(line.time, Some(1_756_000_000_000));
        let usage = line.usage.expect("usage 缺失");
        assert_eq!(usage.input_other, 100);
        assert_eq!(usage.output, 50);
        assert_eq!(usage.input_cache_read, 200);
        assert_eq!(usage.input_cache_creation, 30);
        assert_eq!(usage.computed_total(), 380);

        // 部分字段缺失：缺省按 0，总量为剩余项之和
        let partial: WireLine = serde_json::from_str(
            r#"{"type":"usage.record","model":"m","time":1,"usage":{"output":7}}"#,
        )
        .expect("部分字段解析失败");
        assert_eq!(partial.usage.unwrap().computed_total(), 7);
    }

    /// session_id 路径回溯：严格三层标准布局取 sessionId 目录名；嵌套
    /// （agents 不在 sessions 根下一层）与无 agents 层的结构一律全路径兜底，
    /// 防止不同会话的同名中间目录共享 session_id。
    #[test]
    fn session_id_from_wire_path() {
        let root = Path::new("/h/.kimi-code/sessions");
        // 标准布局 root/<sessionId>/agents/<agentId>/wire.jsonl
        let std = root.join("sess-a").join("agents").join("ag-1").join("wire.jsonl");
        assert_eq!(session_id_from_path(&std, root), "sess-a");
        // 嵌套布局：回溯会取到中间目录 sub → 必须全路径兜底
        let nested = root.join("sess-b").join("sub").join("agents").join("ag").join("wire.jsonl");
        assert_eq!(
            session_id_from_path(&nested, root),
            nested.to_string_lossy().to_string()
        );
        // 无 agents 层 → 全路径兜底（保证唯一）
        let flat = root.join("sess-c").join("wire.jsonl");
        assert_eq!(
            session_id_from_path(&flat, root),
            flat.to_string_lossy().to_string()
        );
    }

    /// usages 响应（真实线上结构，回归：旧结构按数字 used/resetTime 解析，
    /// 遇字符串 "100" 直接整体报错）：字符串数值、RFC3339 resetTime、
    /// user.membership.level 档位、300 分钟窗口 → 5h 槽、顶层 usage → 周槽。
    #[test]
    fn usages_response_window_classification_and_reset_time() {
        let resp: KimiUsagesResponse = serde_json::from_str(
            r#"{
                "user": {"region":"REGION_CN","membership":{"level":"LEVEL_BASIC"},"businessId":""},
                "usage": {"limit":"100","remaining":"100","resetTime":"2026-08-28T09:58:45.362281Z"},
                "limits": [
                    {"window":{"duration":300,"timeUnit":"TIME_UNIT_MINUTE"},
                     "detail":{"limit":"100","remaining":"100","resetTime":"2026-08-27T10:58:45.362281Z"}}
                ],
                "parallel": {"limit":"10"},
                "totalQuota": {},
                "authentication": {"method":"METHOD_ACCESS_TOKEN","scope":"FEATURE_CODING"},
                "subType": "TYPE_PURCHASE",
                "domain": "DOMAIN_NEXUS"
            }"#,
        )
        .expect("响应解析失败");
        let limits = rate_limits_from_response(&resp).expect("应组装出额度");
        // 档位来自 user.membership.level
        assert_eq!(limits.plan_type.as_deref(), Some("LEVEL_BASIC"));
        // 300 分钟 = 5 小时 → primary：100 剩 100 → 已用 0%
        assert_eq!(limits.primary_pct, Some(0.0));
        assert_eq!(limits.primary_reset_at, Some(1_787_828_325_362));
        // 顶层 usage → weekly 槽：同样 0%，resetTime 为次日（微秒截断到毫秒 362）
        assert_eq!(limits.secondary_pct, Some(0.0));
        assert_eq!(limits.secondary_reset_at, Some(1_787_911_125_362));
        // 该账号无加油包 → None
        assert_eq!(limits.booster_balance, None);
        assert_eq!(limits.booster_monthly_used, None);
        // totalQuota 为空对象 {}（服务端当前普遍形态）→ monthly 全 None
        assert_eq!(limits.monthly_pct, None);
        assert_eq!(limits.monthly_reset_at, None);

        // 窗口归类 + 已用计算：5 小时用掉 75（100 剩 25 → 75%），
        // 7 天 TIME_UNIT_DAY ≥ 2 天 → 周槽；数字型 limit/remaining 同样可解析
        let classified: KimiUsagesResponse = serde_json::from_str(
            r#"{
                "usage": null,
                "limits": [
                    {"window":{"duration":300,"timeUnit":"TIME_UNIT_MINUTE"},
                     "detail":{"limit":"100","remaining":"25","resetTime":"2026-08-27T10:58:45Z"}},
                    {"window":{"duration":7,"timeUnit":"TIME_UNIT_DAY"},
                     "detail":{"limit":200,"remaining":150,"resetTime":"2026-08-31T00:00:00.5Z"}}
                ]
            }"#,
        )
        .expect("混合数值解析失败");
        let mixed = rate_limits_from_response(&classified).expect("应组装出额度");
        assert_eq!(mixed.plan_type, None);
        assert_eq!(mixed.primary_pct, Some(75.0));
        assert_eq!(mixed.primary_reset_at, Some(1_787_828_325_000));
        // 周槽来自 limits（无顶层 usage）：(200-150)/200 = 25%，500µs → 500ms
        assert_eq!(mixed.secondary_pct, Some(25.0));
        assert_eq!(mixed.secondary_reset_at, Some(1_788_134_400_500));

        // 全空响应 → None（额度块不展示）
        let empty: KimiUsagesResponse =
            serde_json::from_str("{}").expect("空响应解析失败");
        assert!(rate_limits_from_response(&empty).is_none());
    }

    /// totalQuota（会员月总额度）预埋解析：有值时按 usage 块同款口径计算
    /// pct/reset；仅 totalQuota 有值即可独立让额度块成立（Some 判定含
    /// monthly_pct）；字段缺失或 limit 脏值 → None，额度块不成立。
    #[test]
    fn usages_total_quota_monthly_slot() {
        // 有值样例：结构与 usage 块相同（字符串数值 + RFC3339 resetTime），
        // (1000-250)/1000 = 75%，resetTime → 毫秒时间戳
        let resp: KimiUsagesResponse = serde_json::from_str(
            r#"{
                "totalQuota": {"limit":"1000","remaining":"250","resetTime":"2026-09-01T00:00:00Z"}
            }"#,
        )
        .expect("totalQuota 响应解析失败");
        let limits = rate_limits_from_response(&resp).expect("仅 totalQuota 有值也应组装出额度");
        assert_eq!(limits.monthly_pct, Some(75.0));
        assert_eq!(limits.monthly_reset_at, Some(1_788_220_800_000));
        // 其余窗口未提供 → None（monthly 不污染既有槽位）
        assert_eq!(limits.primary_pct, None);
        assert_eq!(limits.primary_reset_at, None);
        assert_eq!(limits.secondary_pct, None);
        assert_eq!(limits.secondary_reset_at, None);

        // totalQuota 字段缺失 → monthly 全 None，额度块不成立
        let missing: KimiUsagesResponse =
            serde_json::from_str(r#"{"usage": null, "limits": []}"#).expect("缺失样例解析失败");
        assert!(rate_limits_from_response(&missing).is_none());

        // limit 脏值（非法字符串）→ pct None；resetTime 单独有值不算数，
        // 额度块不成立（与 primary/secondary 只认 pct 的口径一致）
        let dirty: KimiUsagesResponse = serde_json::from_str(
            r#"{"totalQuota": {"limit":"abc","remaining":10,"resetTime":"2026-09-01T00:00:00Z"}}"#,
        )
        .expect("脏值应容错为 None 而非报错");
        assert!(rate_limits_from_response(&dirty).is_none());
    }

    /// 数值字段字符串/数字双兼容：字符串 trim 后可解析、JSON 数字直取、
    /// 非法字符串/null/bool 容错为 None（不得让整体反序列化报错）。
    #[test]
    fn usages_flexible_number_fields() {
        let block: KimiUsageBlock = serde_json::from_str(
            r#"{"limit":" 100 ","remaining":42.5,"resetTime":"2026-08-27T10:58:45.362281Z"}"#,
        )
        .expect("字符串/数字混合应解析成功");
        assert_eq!(block.limit, Some(100.0));
        assert_eq!(block.remaining, Some(42.5));
        assert_eq!(block.reset_time.as_deref(), Some("2026-08-27T10:58:45.362281Z"));

        // 脏值容错：非法字符串 / null / 布尔 → None，不报错
        let dirty: KimiUsageBlock = serde_json::from_str(
            r#"{"limit":"abc","remaining":null,"resetTime":null}"#,
        )
        .expect("脏值应容错为 None 而非报错");
        assert_eq!(dirty.limit, None);
        assert_eq!(dirty.remaining, None);
        assert_eq!(dirty.reset_time, None);
        let bool_block: KimiUsageBlock =
            serde_json::from_str(r#"{"limit":true}"#).expect("布尔也应容错");
        assert_eq!(bool_block.limit, None);

        // limit<=0 → 百分比 None（防除零）；正常值 (100-30)/100 = 70%
        assert_eq!(pct_from_limit_remaining(Some(0.0), Some(0.0)), None);
        assert_eq!(pct_from_limit_remaining(None, Some(30.0)), None);
        assert_eq!(pct_from_limit_remaining(Some(100.0), None), None);
        assert_eq!(pct_from_limit_remaining(Some(100.0), Some(30.0)), Some(70.0));
    }

    /// RFC3339 resetTime 解析：微秒截断到毫秒、无小数秒、非法输入 None、
    /// 非零时区偏移按绝对时间折算。
    #[test]
    fn reset_time_rfc3339_parsing() {
        // .362281Z（微秒）→ 362 毫秒
        assert_eq!(
            parse_reset_time_ms("2026-08-27T10:58:45.362281Z"),
            Some(1_787_828_325_362)
        );
        // 无小数秒 → 整秒
        assert_eq!(
            parse_reset_time_ms("2026-08-27T10:58:45Z"),
            Some(1_787_828_325_000)
        );
        // 带空白 → trim 后仍可解析
        assert_eq!(
            parse_reset_time_ms(" 2026-08-27T10:58:45Z "),
            Some(1_787_828_325_000)
        );
        // 非零时区偏移：+08:00 的 18:58:45 与 UTC 10:58:45 同一时刻
        assert_eq!(
            parse_reset_time_ms("2026-08-27T18:58:45+08:00"),
            Some(1_787_828_325_000)
        );
        // 非法输入 → None
        assert_eq!(parse_reset_time_ms("not-a-time"), None);
        assert_eq!(parse_reset_time_ms(""), None);
        assert_eq!(parse_reset_time_ms("1756200000"), None);
    }

    /// 凭据多键名容错探测：五种键名依次生效，空串/非字符串/未知键跳过。
    #[test]
    fn credentials_token_multi_key_probe() {
        let probe = |json: &str| -> Option<String> {
            let v: serde_json::Value = serde_json::from_str(json).unwrap();
            extract_token_from_value(&v)
        };
        assert_eq!(probe(r#"{"apiKey":"k-1"}"#).as_deref(), Some("k-1"));
        assert_eq!(probe(r#"{"api_key":"k-2"}"#).as_deref(), Some("k-2"));
        assert_eq!(probe(r#"{"accessToken":"t-3"}"#).as_deref(), Some("t-3"));
        assert_eq!(probe(r#"{"access_token":"t-4"}"#).as_deref(), Some("t-4"));
        assert_eq!(probe(r#"{"token":"t-5"}"#).as_deref(), Some("t-5"));
        // 多键并存：按探测顺序取先出现者
        assert_eq!(
            probe(r#"{"token":"t","apiKey":"k"}"#).as_deref(),
            Some("k")
        );
        // 空串 / 非字符串 / 未知键 → None（trim 后为空同样跳过）
        assert_eq!(probe(r#"{"apiKey":""}"#), None);
        assert_eq!(probe(r#"{"apiKey":"  "}"#), None);
        assert_eq!(probe(r#"{"apiKey":123}"#), None);
        assert_eq!(probe(r#"{"other":"x"}"#), None);
    }

    /// OAuth 凭据识别：access_token + expires_at + refresh_token 三字段
    /// 齐全才视为 OAuth 模式（expires_at 兼容秒/毫秒），任一缺失/为空/
    /// 类型不符均降级（返回 None，走多键名探测）。
    #[test]
    fn oauth_credential_detection_and_expires_unit() {
        let parse = |json: &str| {
            parse_oauth_credential(&serde_json::from_str::<serde_json::Value>(json).unwrap())
        };
        // 三字段齐全（CLI 登录后的真实结构，expires_at 为秒）→ 折算毫秒
        let cred = parse(
            r#"{"access_token":"at","refresh_token":"rt","expires_at":1756000000,
                "expires_in":900,"token_type":"Bearer","scope":"openid"}"#,
        )
        .expect("三字段齐全应识别为 OAuth");
        assert_eq!(cred.access_token, "at");
        assert_eq!(cred.refresh_token, "rt");
        assert_eq!(cred.expires_at_ms, 1_756_000_000_000);
        // expires_at 为毫秒 → 原样保留
        let cred_ms =
            parse(r#"{"access_token":"at","refresh_token":"rt","expires_at":1756000900000}"#)
                .expect("毫秒 expires_at 应识别");
        assert_eq!(cred_ms.expires_at_ms, 1_756_000_900_000);
        // 字段带空白 → trim 后仍可用
        let cred_pad =
            parse(r#"{"access_token":" at ","refresh_token":" rt ","expires_at":1756000000}"#)
                .expect("带空白字段应识别");
        assert_eq!(cred_pad.access_token, "at");
        assert_eq!(cred_pad.refresh_token, "rt");
        // 缺任一字段 → 降级（非 OAuth）
        assert!(
            parse(r#"{"access_token":"at","expires_at":123}"#).is_none(),
            "缺 refresh_token 应降级"
        );
        assert!(
            parse(r#"{"refresh_token":"rt","expires_at":123}"#).is_none(),
            "缺 access_token 应降级"
        );
        assert!(
            parse(r#"{"access_token":"at","refresh_token":"rt"}"#).is_none(),
            "缺 expires_at 应降级"
        );
        // 空串 / 非字符串 / expires_at 非整数 → 降级
        assert!(parse(r#"{"access_token":"","refresh_token":"rt","expires_at":123}"#).is_none());
        assert!(parse(r#"{"access_token":"at","refresh_token":"  ","expires_at":123}"#).is_none());
        assert!(parse(r#"{"access_token":"at","refresh_token":"rt","expires_at":"123"}"#).is_none());
        // 纯 apiKey 文件 → 非 OAuth
        assert!(parse(r#"{"apiKey":"k-1"}"#).is_none());
    }

    /// expires_at 单位判别边界：秒 ×1000、毫秒原样、0 与负值安全折算。
    #[test]
    fn expires_at_unit_detection() {
        assert_eq!(normalize_expires_at_ms(1_756_000_000), 1_756_000_000_000); // 秒
        assert_eq!(normalize_expires_at_ms(1_756_000_000_000), 1_756_000_000_000); // 毫秒
        assert_eq!(normalize_expires_at_ms(0), 0);
        assert_eq!(normalize_expires_at_ms(-5), -5_000);
    }

    /// region 域名分流：global → .ai；mainland-cn/缺失/未知值 → 默认 .com。
    #[test]
    fn region_endpoint_routing() {
        let global = endpoints_for_region("global");
        assert_eq!(global.oauth_host, "https://auth.kimi.ai");
        assert_eq!(global.api_base, "https://api.kimi.ai/coding/v1");
        // 带空白 trim 后仍识别为 global
        assert_eq!(
            endpoints_for_region("  global\n").oauth_host,
            "https://auth.kimi.ai"
        );
        // 大陆 / 缺失（空串）/ 未知值 → 默认 .com
        for region in ["mainland-cn", "", "unknown-region", "GLOBAL"] {
            let ep = endpoints_for_region(region);
            assert_eq!(ep.oauth_host, "https://auth.kimi.com", "region={region}");
            assert_eq!(ep.api_base, "https://api.kimi.com/coding/v1", "region={region}");
        }
    }

    /// token 可用性判别：60 秒提前量（剩余寿命 > 60s 才可用）。
    #[test]
    fn token_usable_60s_lead_time() {
        let now = 1_000_000_000_000i64;
        assert!(token_usable(now + 60_001, now), "剩余 > 60s 可用");
        assert!(!token_usable(now + 60_000, now), "剩余 = 60s 不可用（提前量边界）");
        assert!(!token_usable(now + 59_999, now), "剩余 < 60s 不可用");
        assert!(!token_usable(now - 1, now), "已过期不可用");
    }

    /// /me 响应解析出官方会员档位名：正常值原样返回、带空白 trim、空串/纯
    /// 空白/字段缺失/类型脏值/非法 JSON/空响应体一律 None（不 panic）。
    #[test]
    fn me_response_user_level_name_parsing() {
        // 正常：实测响应结构，user_level_name 即官方档位名
        assert_eq!(
            parse_user_level_name(
                r#"{"user_id":"u-1","nickname":"n","user_level":20,
                    "user_level_name":"Moderato","region":"REGION_CN"}"#,
            ),
            Some("Moderato".to_string())
        );
        // 带空白 → trim 后返回
        assert_eq!(
            parse_user_level_name(r#"{"user_level_name":"  Allegretto  ","region":"REGION_CN"}"#),
            Some("Allegretto".to_string())
        );
        // 空串 / 纯空白 → None
        assert_eq!(parse_user_level_name(r#"{"user_level_name":""}"#), None);
        assert_eq!(parse_user_level_name(r#"{"user_level_name":"   "}"#), None);
        // 字段缺失 → None
        assert_eq!(parse_user_level_name(r#"{"user_id":"u-1"}"#), None);
        // 类型脏值（数字而非字符串）→ 整体解析降级 None
        assert_eq!(parse_user_level_name(r#"{"user_level_name":20}"#), None);
        // 非法 JSON / 空响应体 → None
        assert_eq!(parse_user_level_name("not-json"), None);
        assert_eq!(parse_user_level_name(""), None);
    }

    /// 临时库计数的辅助断言：(记录数, computed_total 合计)。
    fn usage_count(conn: &Connection) -> (i64, i64) {
        conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(computed_total_tokens), 0) FROM model_usage",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("临时库计数查询失败")
    }

    /// 临时库 duration 的辅助断言：按 started_at 升序返回 duration_ms 列表。
    fn durations(conn: &Connection) -> Vec<Option<i64>> {
        conn.prepare("SELECT duration_ms FROM model_usage ORDER BY started_at ASC")
            .expect("准备 duration 查询失败")
            .query_map([], |row| row.get(0))
            .expect("读取 duration 失败")
            .filter_map(|r| r.ok())
            .collect()
    }

    /// wire.jsonl 导入幂等冒烟：临时目录造样例文件 + 临时 sqlite（不依赖真实
    /// ~/.kimi-code 与网络，也不触碰 ~/.agenthud/kimi.sqlite），干扰行全部跳过；
    /// 重复导入记录数不变；追加行后序号续读不重复。
    #[test]
    fn wire_import_idempotent_smoke() {
        let tmp = std::env::temp_dir().join(format!("zbar-kimi-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let sessions_root = tmp.join("sessions");
        let db_path = tmp.join("kimi-test.sqlite");
        let wire_dir = sessions_root.join("sess-001").join("agents").join("ag-1");
        std::fs::create_dir_all(&wire_dir).expect("创建样例目录失败");
        std::fs::write(
            wire_dir.join("wire.jsonl"),
            concat!(
                r#"{"type":"metadata","protocolVersion":1,"sessionId":"sess-001"}"#,
                "\n",
                r#"{"type":"llm.request","model":"kimi-k2","time":1755999936000,"usage":{"inputOther":999}}"#,
                "\n",
                r#"{"type":"usage.record","model":"kimi-k2-0905","time":1756000000000,"usage":{"inputOther":100,"output":50,"inputCacheRead":200,"inputCacheCreation":30}}"#,
                "\n",
                r#"{"type":"usage.record","model":"kimi-k2-thinking","time":1756000060000,"usage":{"inputOther":10,"output":5}}"#,
                "\n",
                r#"{"type":"usage.record","model":"","time":1756000120000,"usage":{"inputOther":1,"output":1}}"#,
                "\n",
                r#"{"type":"usage.record","model":"kimi-k2-0905","usage":{"inputOther":7,"output":7}}"#,
                "\n",
                r#"{"type":"usage.record","model":"kimi-k2-0905","time":1756000180000,"usage":{"inputOther":0,"output":0}}"#,
                "\n",
                "不是 JSON 的脏行\n",
            ),
        )
        .expect("写入样例文件失败");

        // 注入临时 sessions 目录与临时库（参数化内核，无全局状态）
        import_incremental_into(&sessions_root, &db_path).expect("增量导入失败");
        // 干扰行（metadata/llm.request/空模型/缺 time/零值/脏行）全部跳过
        let conn = Connection::open(&db_path).expect("打开临时库失败");
        assert_eq!(usage_count(&conn), (2, 380 + 15), "有效 usage.record 应为 2 条");
        // session_id 路径回溯 + provider 归属
        let sessions: Vec<String> = conn
            .prepare("SELECT DISTINCT session_id FROM model_usage")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        assert_eq!(sessions, vec!["sess-001".to_string()], "session 提取异常");
        let providers: Vec<String> = conn
            .prepare("SELECT DISTINCT provider_id FROM model_usage")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        assert_eq!(providers, vec!["kimi".to_string()], "provider 归属异常");
        // 耗时落库：前置 llm.request time=1755999936000，两条 usage.record
        // 均与"最近一条 llm.request"配对（64000 / 124000ms，都在合理区间）
        assert_eq!(
            durations(&conn),
            vec![Some(64_000), Some(124_000)],
            "duration 应按事件时间差落库"
        );

        // 幂等：再导一次，记录数不变
        import_incremental_into(&sessions_root, &db_path).expect("二次导入失败");
        assert_eq!(usage_count(&conn), (2, 380 + 15), "重复导入导致记录数变化");
        assert_eq!(
            durations(&conn),
            vec![Some(64_000), Some(124_000)],
            "重复导入不得改动 duration"
        );

        // 追加新行：续读只解析新增部分，序号从该文件已入库最大值恢复，不重复
        let wire_path = wire_dir.join("wire.jsonl");
        let mut appended = std::fs::read_to_string(&wire_path).unwrap();
        appended.push_str(
            r#"{"type":"usage.record","model":"kimi-k2-0905","time":1756000240000,"usage":{"inputOther":8,"output":8}}"#,
        );
        appended.push('\n');
        std::fs::write(&wire_path, appended).expect("追加样例行失败");
        import_incremental_into(&sessions_root, &db_path).expect("追加后导入失败");
        assert_eq!(usage_count(&conn), (3, 380 + 15 + 16), "追加 1 行后应为 3 条");
        // 追加行 time=1756000240000：续读窗口内无 llm.request（请求在已读
        // 部分）→ 该行 duration NULL；已入库两行的旧值不受影响
        assert_eq!(
            durations(&conn),
            vec![Some(64_000), Some(124_000), None],
            "续读窗口内无 llm.request 的新行 duration 应为 NULL"
        );
        // 再导一次仍幂等
        import_incremental_into(&sessions_root, &db_path).expect("追加重放导入失败");
        assert_eq!(usage_count(&conn), (3, 380 + 15 + 16), "追加重放导致重复计数");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 同一 session 多个 agent 文件的序号隔离（回归：dedupe_key 无文件维度时，
    /// 第二个文件首导从 0 重计序号会与第一个文件撞键，"总量更大者胜"静默丢
    /// 数据）+ 文件重写 reparse 路径 + 同键 upsert 冲突的双向行为
    /// （大值覆盖 / 小值不覆盖）。
    #[test]
    fn wire_import_multi_agent_and_reparse() {
        let tmp = std::env::temp_dir().join(format!("zbar-kimi-multi-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let sessions_root = tmp.join("sessions");
        let db_path = tmp.join("kimi-multi.sqlite");
        let main_dir = sessions_root.join("sess-9").join("agents").join("main");
        let sub_dir = sessions_root.join("sess-9").join("agents").join("researcher");
        std::fs::create_dir_all(&main_dir).expect("创建 main 目录失败");
        std::fs::create_dir_all(&sub_dir).expect("创建 researcher 目录失败");
        let wire = |dir: &Path, lines: &[&str]| {
            let mut data = lines.join("\n");
            data.push('\n');
            std::fs::write(dir.join("wire.jsonl"), data).expect("写入样例文件失败");
        };

        // 第 1 步：main 两条（100 / 50），researcher 一条（15）——同一 session
        // 两个 agent 文件，序号各自从 1 计，不得互相吞并
        wire(&main_dir, &[
            r#"{"type":"usage.record","model":"kimi-k2","time":1756000000000,"usage":{"inputOther":100}}"#,
            r#"{"type":"usage.record","model":"kimi-k2","time":1756000060000,"usage":{"inputOther":50}}"#,
        ]);
        wire(&sub_dir, &[
            r#"{"type":"usage.record","model":"kimi-k2","time":1756000120000,"usage":{"inputOther":15}}"#,
        ]);
        import_incremental_into(&sessions_root, &db_path).expect("多文件导入失败");
        let conn = Connection::open(&db_path).expect("打开临时库失败");
        assert_eq!(usage_count(&conn), (3, 100 + 50 + 15), "两个 agent 文件应各计各的");

        // 第 2 步：main 重写为更短的 1 条且值更大（120 < 两行字节数 → reparse
        // 从 0 重计）：seq=1 撞旧 seq=1，120>100 覆盖；旧 seq=2 行按设计残留
        wire(&main_dir, &[
            r#"{"type":"usage.record","model":"kimi-k2","time":1756000000000,"usage":{"inputOther":120}}"#,
        ]);
        import_incremental_into(&sessions_root, &db_path).expect("reparse 导入失败");
        assert_eq!(
            usage_count(&conn),
            (3, 120 + 50 + 15),
            "reparse 不得重复计数，大值应覆盖同键小值"
        );

        // 第 3 步：main 首行保持 120 不变、追加第二行 90（文件变长 → 续读）：
        // 序号恢复取该文件全部键（含上一步残留的 seq=2）的最大值 2，新行记为
        // seq=3，不与任何已有键冲突；残留的 50 按设计保留
        wire(&main_dir, &[
            r#"{"type":"usage.record","model":"kimi-k2","time":1756000000000,"usage":{"inputOther":120}}"#,
            r#"{"type":"usage.record","model":"kimi-k2","time":1756000060000,"usage":{"inputOther":90}}"#,
        ]);
        import_incremental_into(&sessions_root, &db_path).expect("续读导入失败");
        assert_eq!(
            usage_count(&conn),
            (4, 120 + 50 + 90 + 15),
            "续读序号应从该文件已入库最大序号（含残留）恢复"
        );

        // 第 4 步：main 再重写为更短的 1 条小值（80 < 120，触发 reparse 重放）：
        // 同键小值不得覆盖已入库大值
        wire(&main_dir, &[
            r#"{"type":"usage.record","model":"kimi-k2","time":1756000000000,"usage":{"inputOther":80}}"#,
        ]);
        import_incremental_into(&sessions_root, &db_path).expect("小值重放导入失败");
        assert_eq!(
            usage_count(&conn),
            (4, 120 + 50 + 90 + 15),
            "小值重放不得覆盖已入库大值"
        );
        // 全程样例无 llm.request 前置 → duration 全 NULL（每文件独立配对，
        // 不跨文件猜测、不用其他值兜底）
        let non_null: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM model_usage WHERE duration_ms IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(non_null, 0, "无 llm.request 前置时 duration 应全为 NULL");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 耗时配对口径与合理性过滤（duration = usage.record.time - 最近一条
    /// llm.request.time）：正常配对 / 无前置请求 / 差值 <100ms / 差值 >600s /
    /// 连续多条 llm.request（重试）取最近一条。
    #[test]
    fn duration_pairing_and_bounds() {
        let tmp = std::env::temp_dir().join(format!("zbar-kimi-pair-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let sessions_root = tmp.join("sessions");
        let db_path = tmp.join("kimi-pair.sqlite");
        let wire_dir = sessions_root.join("sess-p").join("agents").join("ag-1");
        std::fs::create_dir_all(&wire_dir).expect("创建样例目录失败");
        std::fs::write(
            wire_dir.join("wire.jsonl"),
            concat!(
                // 无前置 llm.request → NULL
                r#"{"type":"usage.record","model":"kimi-k2","time":500,"usage":{"inputOther":10}}"#,
                "\n",
                // 正常配对：65000 - 1000 = 64000
                r#"{"type":"llm.request","turnStep":"0.1","time":1000}"#,
                "\n",
                r#"{"type":"usage.record","model":"kimi-k2","time":65000,"usage":{"inputOther":11}}"#,
                "\n",
                // 差值 50ms（<100）→ NULL
                r#"{"type":"llm.request","turnStep":"0.2","time":70000}"#,
                "\n",
                r#"{"type":"usage.record","model":"kimi-k2","time":70050,"usage":{"inputOther":12}}"#,
                "\n",
                // 差值 700000ms（>600s）→ NULL
                r#"{"type":"llm.request","turnStep":"0.3","time":80000}"#,
                "\n",
                r#"{"type":"usage.record","model":"kimi-k2","time":780000,"usage":{"inputOther":13}}"#,
                "\n",
                // 连续两条 llm.request（重试）→ 取最近一条：799000 - 795000 = 4000
                r#"{"type":"llm.request","turnStep":"0.4","time":790000}"#,
                "\n",
                r#"{"type":"llm.request","turnStep":"0.4","time":795000}"#,
                "\n",
                r#"{"type":"usage.record","model":"kimi-k2","time":799000,"usage":{"inputOther":14}}"#,
                "\n",
            ),
        )
        .expect("写入样例文件失败");

        import_incremental_into(&sessions_root, &db_path).expect("配对样例导入失败");
        let conn = Connection::open(&db_path).expect("打开临时库失败");
        assert_eq!(usage_count(&conn).0, 5, "配对样例应有 5 条有效记录");
        assert_eq!(
            durations(&conn),
            vec![None, Some(64_000), None, None, Some(4_000)],
            "耗时配对口径异常（边界过滤或取最近一条规则失效）"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 旧库迁移：升级前创建的库（无 duration_ms 列）在 open 时自动 ALTER
    /// 补列，既有数据保留，新列可写（NULL 允许），重复 open 幂等。
    #[test]
    fn legacy_db_migration_adds_duration_column() {
        let tmp = std::env::temp_dir().join(format!("zbar-kimi-mig-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("创建临时目录失败");
        let db_path = tmp.join("kimi-legacy.sqlite");
        {
            // 旧版 DDL（无 duration_ms 列）建库并造 1 条数据
            let conn = Connection::open(&db_path).expect("建旧库失败");
            conn.execute_batch(
                "CREATE TABLE model_usage (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT NOT NULL,
                    dedupe_key TEXT NOT NULL,
                    started_at INTEGER NOT NULL,
                    model_id TEXT NOT NULL DEFAULT '',
                    provider_id TEXT NOT NULL DEFAULT 'kimi',
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
                    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                    computed_total_tokens INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(dedupe_key)
                 );
                 CREATE TABLE file_progress (
                    path   TEXT    PRIMARY KEY,
                    offset INTEGER NOT NULL,
                    size   INTEGER NOT NULL
                 );",
            )
            .expect("旧版建表失败");
            conn.execute(
                "INSERT INTO model_usage
                    (session_id, dedupe_key, started_at, model_id, computed_total_tokens)
                 VALUES ('s', 's|f|1', 1756000000000, 'kimi-k2', 100)",
                [],
            )
            .expect("写入旧数据失败");
            assert!(
                !db::has_column(&conn, "model_usage", "duration_ms"),
                "前置条件：旧库应无 duration_ms 列"
            );
        }
        // 重新 open：自动补列，旧数据保留
        let conn = open_kimi_db_at(&db_path).expect("迁移 open 失败");
        assert!(
            db::has_column(&conn, "model_usage", "duration_ms"),
            "迁移后应存在 duration_ms 列"
        );
        let (count, total): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(computed_total_tokens),0) FROM model_usage",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("迁移后计数失败");
        assert_eq!((count, total), (1, 100), "迁移不得丢既有数据");
        // 旧行 duration 自然为 NULL，且新列可写可读
        assert_eq!(durations(&conn), vec![None], "旧行 duration 应为 NULL");
        conn.execute(
            "UPDATE model_usage SET duration_ms = 64000 WHERE dedupe_key = 's|f|1'",
            [],
        )
        .expect("补列后写入失败");
        assert_eq!(durations(&conn), vec![Some(64_000)], "补列后读取失败");
        // 重复 open 幂等：列已存在不重复 ALTER、不报错
        drop(conn);
        open_kimi_db_at(&db_path).expect("二次 open（幂等迁移）失败");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    // ===== 通用凭证体系链路（quota_entry_from_response / quota_entry_from_raw）=====

    /// 凭证条目窗口映射：5h 窗（<2 天）→ "hour5"/"5h"、周窗（≥2 天 limits +
    /// 顶层 usage 优先覆盖）→ "weekly"/"本周"、totalQuota → "monthly"/"本月"、
    /// 加油包余额（¥，与主面板口径一致）与档位名。
    #[test]
    fn credential_entry_window_mapping() {
        let resp: KimiUsagesResponse = serde_json::from_str(
            r#"{
                "user": {"membership":{"level":"LEVEL_PLUS"}},
                "usage": {"limit":"2000","remaining":"500","resetTime":"2026-08-31T00:00:00Z"},
                "limits": [
                    {"window":{"duration":300,"timeUnit":"TIME_UNIT_MINUTE"},
                     "detail":{"limit":"100","remaining":"25","resetTime":"2026-08-27T10:58:45Z"}},
                    {"window":{"duration":7,"timeUnit":"TIME_UNIT_DAY"},
                     "detail":{"limit":800,"remaining":600,"resetTime":"2026-09-01T00:00:00.5Z"}}
                ],
                "boosterWallet": {"balance":{"amountLeft":"12.5"},"monthlyUsed":"3"},
                "totalQuota": {"limit":"10000","remaining":"2500","resetTime":"2026-09-01T00:00:00Z"}
            }"#,
        )
        .expect("响应解析失败");
        let entry = quota_entry_from_response("cred-1", "主账号", &resp);
        assert_eq!(entry.credential_id, "cred-1");
        assert_eq!(entry.label, "主账号");
        assert_eq!(entry.status, "ok");
        // 窗口顺序：5h → 周 → 月
        assert_eq!(entry.windows.len(), 3);
        assert_eq!(entry.windows[0].key, "hour5");
        assert_eq!(entry.windows[0].title, "5h");
        assert_eq!(entry.windows[0].used_percent, Some(75.0));
        assert_eq!(entry.windows[0].used, Some(75.0));
        assert_eq!(entry.windows[0].total, Some(100.0));
        assert_eq!(entry.windows[0].resets_at, Some(1_787_828_325_000));
        // 顶层 usage 覆盖 limits 的周窗：(2000-500)/2000 = 75%
        assert_eq!(entry.windows[1].key, "weekly");
        assert_eq!(entry.windows[1].title, "本周");
        assert_eq!(entry.windows[1].used_percent, Some(75.0));
        assert_eq!(entry.windows[1].used, Some(1500.0));
        assert_eq!(entry.windows[1].total, Some(2000.0));
        assert_eq!(entry.windows[1].resets_at, Some(1_788_134_400_000));
        // totalQuota → 月窗：(10000-2500)/10000 = 75%
        assert_eq!(entry.windows[2].key, "monthly");
        assert_eq!(entry.windows[2].title, "本月");
        assert_eq!(entry.windows[2].used_percent, Some(75.0));
        // 加油包余额：amountLeft 原样（¥，与主面板口径一致）；档位为内部枚举
        assert_eq!(entry.balance.as_ref().map(|b| b.amount), Some(12.5));
        assert_eq!(entry.balance.as_ref().map(|b| b.currency.as_str()), Some("¥"));
        assert_eq!(entry.plan_name.as_deref(), Some("LEVEL_PLUS"));
    }

    /// 凭证条目退化形态：无顶层 usage 时周窗来自 limits；totalQuota 空对象
    /// 不产出月窗；全空响应 windows 空且 balance None（调用方按缺数据报错）。
    #[test]
    fn credential_entry_degenerate_shapes() {
        // 周窗仅来自 limits（7 天窗口），无顶层 usage、无月窗数据
        let resp: KimiUsagesResponse = serde_json::from_str(
            r#"{
                "limits": [
                    {"window":{"duration":7,"timeUnit":"TIME_UNIT_DAY"},
                     "detail":{"limit":"800","remaining":"600","resetTime":"2026-09-01T00:00:00Z"}}
                ],
                "totalQuota": {}
            }"#,
        )
        .expect("响应解析失败");
        let entry = quota_entry_from_response("cred-2", "备用号", &resp);
        assert_eq!(entry.windows.len(), 1);
        assert_eq!(entry.windows[0].key, "weekly");
        assert_eq!(entry.windows[0].used_percent, Some(25.0));
        assert!(entry.balance.is_none());
        assert_eq!(entry.plan_name, None);

        // 全空响应：windows 空 + balance None → quota_entry_from_raw 判 error
        let empty: KimiUsagesResponse = serde_json::from_str("{}").expect("空响应解析失败");
        let entry = quota_entry_from_response("cred-3", "x", &empty);
        assert!(entry.windows.is_empty());
        assert!(entry.balance.is_none());
    }

    /// 凭证条目 raw 分支：网络失败(error) > 401/403(expired 引导重新登录) >
    /// 非 200(error) > 解析失败(error) > 200 缺用量(error) > 成功(ok)。
    #[test]
    fn credential_entry_raw_status_branches() {
        let entry = quota_entry_from_raw("c", "L", &Err("网络错误或服务不可用: timeout".to_string()));
        assert_eq!(entry.status, "error");
        assert!(entry.message.as_deref().unwrap_or_default().contains("网络错误"));

        for status in [401u16, 403] {
            let entry =
                quota_entry_from_raw("c", "L", &Ok((status, Some("unauthorized".to_string()))));
            assert_eq!(entry.status, "expired", "HTTP {status} 应判过期");
            assert!(
                entry
                    .message
                    .as_deref()
                    .unwrap_or_default()
                    .contains("稍后手动刷新"),
                "expired 应提示重置后稍后刷新（不引导删除凭证）"
            );
        }

        let entry = quota_entry_from_raw("c", "L", &Ok((500, None)));
        assert_eq!(entry.status, "error");
        assert!(entry.message.as_deref().unwrap_or_default().contains("500"));

        let entry = quota_entry_from_raw("c", "L", &Ok((200, Some("not json".to_string()))));
        assert_eq!(entry.status, "error");
        assert!(entry
            .message
            .as_deref()
            .unwrap_or_default()
            .contains("解析失败"));

        // 200 但全空响应（totalQuota {}）→ 缺少用量数据
        let entry = quota_entry_from_raw("c", "L", &Ok((200, Some(r#"{"totalQuota":{}}"#.to_string()))));
        assert_eq!(entry.status, "error");
        assert!(entry
            .message
            .as_deref()
            .unwrap_or_default()
            .contains("缺少用量数据"));

        // 成功：单 5h 窗即成立
        let entry = quota_entry_from_raw(
            "c",
            "L",
            &Ok((
                200,
                Some(
                    r#"{"limits":[{"window":{"duration":300,"timeUnit":"TIME_UNIT_MINUTE"},
                        "detail":{"limit":"100","remaining":"25"}}]}"#
                        .to_string(),
                ),
            )),
        );
        assert_eq!(entry.status, "ok");
        assert_eq!(entry.windows.len(), 1);
        assert_eq!(entry.windows[0].key, "hour5");
        assert_eq!(entry.windows[0].used_percent, Some(75.0));
    }

    /// CLI 链路失败的凭证回退映射：窗口按 key 归位（hour5/weekly/monthly）、
    /// balance.amount → 加油包余额、plan_name → 档位；booster_monthly_used
    /// 凭证条目无来源恒 None；未知 key 忽略；窗口百分比全缺（仅余额）视为
    /// 回退失败返回 None，单窗口有值即可用。
    #[test]
    fn fallback_limits_from_quota_entry_mapping() {
        use crate::provider_quota::{ProviderQuotaBalance, ProviderQuotaEntry, ProviderQuotaWindow};
        let win = |key: &str, pct: Option<f64>, reset: Option<i64>| ProviderQuotaWindow {
            key: key.to_string(),
            title: key.to_string(),
            used_percent: pct,
            used: None,
            total: None,
            unit: None,
            resets_at: reset,
        };
        let entry = |windows: Vec<ProviderQuotaWindow>,
                     balance: Option<ProviderQuotaBalance>|
         -> ProviderQuotaEntry {
            ProviderQuotaEntry {
                credential_id: "cred-1".into(),
                label: "网页登录".into(),
                status: "ok".into(),
                windows,
                balance,
                plan_name: Some("LEVEL_BASIC".into()),
                message: None,
                updated_at: 1_730_000_000_000,
            }
        };

        // 三窗口齐全：各归其位 + 余额转加油包
        let full = entry(
            vec![
                win("hour5", Some(75.0), Some(1_787_828_325_000)),
                win("weekly", Some(25.0), Some(1_788_134_400_500)),
                win("monthly", Some(10.0), Some(1_788_220_800_000)),
            ],
            Some(ProviderQuotaBalance {
                amount: 66.5,
                currency: "¥".into(),
                granted: None,
                topped_up: None,
                total_cost: None,
            }),
        );
        let limits = limits_from_quota_entry(&full).expect("全窗口条目应映射成功");
        assert_eq!(limits.plan_type.as_deref(), Some("LEVEL_BASIC"));
        assert_eq!(limits.primary_pct, Some(75.0));
        assert_eq!(limits.primary_reset_at, Some(1_787_828_325_000));
        assert_eq!(limits.secondary_pct, Some(25.0));
        assert_eq!(limits.secondary_reset_at, Some(1_788_134_400_500));
        assert_eq!(limits.monthly_pct, Some(10.0));
        assert_eq!(limits.monthly_reset_at, Some(1_788_220_800_000));
        assert_eq!(limits.booster_balance, Some(66.5));
        // 凭证条目无加油包月已用来源：恒 None
        assert_eq!(limits.booster_monthly_used, None);

        // 仅余额、窗口 key 均无法识别（百分比全缺）→ 回退失败
        let unknown_only = entry(
            vec![win("unknown", Some(50.0), Some(1))],
            Some(ProviderQuotaBalance {
                amount: 10.0,
                currency: "¥".into(),
                granted: None,
                topped_up: None,
                total_cost: None,
            }),
        );
        assert!(limits_from_quota_entry(&unknown_only).is_none());

        // 单 5h 窗口（无周/月/余额）也可用，其余槽保持 None
        let hour5_only = entry(vec![win("hour5", Some(40.0), None)], None);
        let partial = limits_from_quota_entry(&hour5_only).expect("单窗口也应映射成功");
        assert_eq!(partial.primary_pct, Some(40.0));
        assert_eq!(partial.primary_reset_at, None);
        assert_eq!(partial.secondary_pct, None);
        assert_eq!(partial.monthly_pct, None);
        assert_eq!(partial.booster_balance, None);

        // 已知 key（hour5）但百分比缺失（仅 resets_at 有值）：窗口可归位却
        // 填不进任何百分比槽，usable 判定 false → 整体仍视为回退失败返回
        // None（与 unknown key 的区别在于 key 被识别，语义同为撑不起窗口行）
        let hour5_no_pct = entry(vec![win("hour5", None, Some(1_787_828_325_000))], None);
        assert!(limits_from_quota_entry(&hour5_no_pct).is_none());
    }
    /// 会话悬浮窗窗口查询（query_window_sessions_at）的 SQL 聚合口径：
    /// 活跃判定看窗口、累计看全生命周期（↑ 逐行 clamp / ⟲ / ×）、
    /// 请求平均速度仅统计 duration_ms > 0 行（NULL/负值排除）、
    /// total_active 含未展示会话、排序按最近活动倒序、limit 截断、
    /// session_meta.cwd 作为项目目录。
    #[test]
    fn hud_window_sessions_aggregation() {
        let tmp = std::env::temp_dir().join(format!("zbar-kimi-hudwin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("创建临时目录失败");
        let db_path = tmp.join("kimi-hudwin.sqlite");
        let conn = open_kimi_db_at(&db_path).expect("打开临时库失败");
        let now = 1_000_000_000_000_i64;
        let win = now - 10 * 60_000;
        conn.execute_batch(&format!(
            "INSERT INTO model_usage
                (session_id, dedupe_key, started_at, model_id,
                 input_tokens, output_tokens, cache_read_input_tokens, computed_total_tokens, duration_ms)
             VALUES
                -- s-new：窗口内 1 分钟前，两行（含 cache_read > input 的 clamp 行）；
                -- 两行均有有效耗时 → 速度原料 Σout = 10 / Σms = 2500
                ('s-new', 'd1', {a}, 'kimi-k2', 30, 7, 50, 37, 1000),
                ('s-new', 'd2', {b}, 'kimi-k2', 100, 3, 40, 103, 1500),
                -- s-old：全生命周期有早期大额行，但窗口内仅一小行（活跃判定）；
                -- 耗时 NULL / 负值的行不参与速度聚合
                ('s-old', 'd3', {early}, 'kimi-k2', 9000, 8000, 100, 17000, NULL),
                ('s-old', 'd4', {c}, 'kimi-k3', 10, 1, 0, 11, -1),
                -- s-ghost：仅窗口外活跃 → 不算活跃、不入结果
                ('s-ghost', 'd5', {early2}, 'kimi-k2', 5, 5, 0, 10, 800);
             INSERT INTO session_meta (session_id, cwd, project_key, captured_at)
             VALUES ('s-new', '/Users/a/proj-n/', 'k', 1);",
            a = now - 60_000,
            b = now - 30_000,
            c = now - 120_000,
            early = now - 3 * 3600_000,
            early2 = now - 5 * 3600_000,
        ))
        .expect("写入样例行失败");

        let found = query_window_sessions_at(&conn, win, 3, now).expect("窗口查询失败");
        assert_eq!(found.total_active, 2, "s-ghost 窗口外不计活跃");
        assert_eq!(found.sessions.len(), 2);
        // 排序：最近活动倒序（s-new > s-old）
        assert_eq!(found.sessions[0].session_id, "s-new");
        assert_eq!(found.sessions[1].session_id, "s-old");
        // s-new 全生命周期累计：↑ = max(0,30−50) + (100−40) = 60、
        // ↓ = 10、⟲ = 90、× = 2；项目目录来自 session_meta.cwd 原值
        let s_new = &found.sessions[0];
        assert_eq!(s_new.in_tokens, 130);
        assert_eq!(s_new.out_tokens, 10);
        assert_eq!(s_new.cache_read, 90);
        assert_eq!(s_new.req_count, 2);
        assert_eq!(s_new.models.as_deref(), Some("kimi-k2"));
        assert_eq!(s_new.project.as_deref(), Some("/Users/a/proj-n/"));
        // s-new 速度原料：两行耗时均有效 → Σout = 10、Σms = 2500
        // （换算为 4.0 t/s 由 brief_from_agent_row 完成）
        assert_eq!(s_new.speed_out_tokens, 10);
        assert!((s_new.speed_ms - 2500.0).abs() < f64::EPSILON);
        // s-old 全生命周期累计含窗口外大额行（活跃判定与累计口径分离）：
        // ↑ = 8900 + 10、↓ = 8001、⟲ = 100、× = 2；NULL/负耗时行全部
        // 排除 → 无速度原料
        let s_old = &found.sessions[1];
        assert_eq!(s_old.in_tokens, 9010);
        assert_eq!(s_old.out_tokens, 8001);
        assert_eq!(s_old.cache_read, 100);
        assert_eq!(s_old.req_count, 2);
        assert_eq!(s_old.project, None, "无 session_meta 记录时目录为 None");
        assert_eq!(s_old.speed_out_tokens, 0);
        assert!((s_old.speed_ms - 0.0).abs() < f64::EPSILON);
        // 本库无 step_meta 数据（未导入 transcript.ops）：kimi 增强字段
        // 全部默认——空闲 / 无 TTFT / 无生成口径原料（session_hud 侧对该
        // 形态回退请求平均速度口径，见 brief_from_agent_row）
        assert!(!s_new.generating, "无 step 数据不得误报生成中");
        assert_eq!(s_new.ttft_ms, None);
        assert_eq!(s_new.gen_out_tokens, 0);
        assert!((s_new.gen_ms - 0.0).abs() < f64::EPSILON);

        // 模型速度区（悬浮窗底部）：按「来源 × 模型」聚合，请求平均口径
        //（step_meta 没有 model 归属列，按模型只能走 duration_ms）
        let speeds = crate::session_hud::collect_derived_model_speeds(
            &conn,
            win,
            3,
            crate::local_agents::KIMI,
            crate::token_speed::SpeedQuality::RequestAverage,
        )
        .expect("模型速度聚合失败");
        assert_eq!(
            speeds.len(),
            1,
            "窗口内只有 kimi-k2 有可信耗时（k3 的 -1 不可信）：{speeds:?}"
        );
        assert_eq!(speeds[0].model, "kimi-k2");
        assert_eq!(speeds[0].agent, "kimi");
        // Σout = 7 + 3 = 10、Σms = 1000 + 1500 → 均 4 t/s；
        // 最近一笔 = 3 ÷ 1500ms = 2 t/s
        assert!((speeds[0].avg_tps - 4.0).abs() < 1e-9, "{speeds:?}");
        assert!((speeds[0].tps - 2.0).abs() < 1e-9, "{speeds:?}");
        assert_eq!(speeds[0].samples, 2);
        assert_eq!(
            speeds[0].quality,
            crate::token_speed::SpeedQuality::RequestAverage
        );

        // limit 截断：只取最新 1 条，total_active 仍为窗口内全部
        let found = query_window_sessions_at(&conn, win, 1, now).expect("limit 查询失败");
        assert_eq!(found.total_active, 2);
        assert_eq!(found.sessions.len(), 1);
        assert_eq!(found.sessions[0].session_id, "s-new");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// transcript.ops 解析（step_meta 端到端）：step.upsert 入库、同 step
    /// 二次 upsert（running → completed + llmTiming）全字段覆盖、非
    /// step.upsert op 与缺 stepId/turnId 的 op 跳过、ISO 时间解析毫秒、
    /// 数字 stepId 字符串化、重复导入幂等、乱序重放 updated_at 取 max 不
    /// 回退。
    #[test]
    fn transcript_ops_step_meta_parsing() {
        let tmp = std::env::temp_dir().join(format!("zbar-kimi-ops-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let sessions_root = tmp.join("sessions");
        let db_path = tmp.join("kimi-ops.sqlite");
        let wire_dir = sessions_root.join("sess-step").join("agents").join("ag-1");
        std::fs::create_dir_all(&wire_dir).expect("创建样例目录失败");
        let started_iso = "2026-01-01T00:00:10Z";
        let ended_iso = "2026-01-01T00:00:20.5Z";
        let started_ms = chrono::DateTime::parse_from_rfc3339(started_iso)
            .unwrap()
            .timestamp_millis();
        let ended_ms = chrono::DateTime::parse_from_rfc3339(ended_iso)
            .unwrap()
            .timestamp_millis();
        std::fs::write(
            wire_dir.join("wire.jsonl"),
            format!(
                concat!(
                    r#"{{"type":"metadata","protocolVersion":"1.3","sessionId":"sess-step"}}"#,
                    "\n",
                    // 有效 usage 行（与 step_meta 无关，验证两类事件同文件共存）
                    r#"{{"type":"usage.record","model":"kimi-k2","time":1000,"usage":{{"inputOther":10,"output":5}}}}"#,
                    "\n",
                    // 第 1 条 transcript.ops：turn.upsert 忽略 + step.upsert running
                    r#"{{"type":"transcript.ops","agent_id":"ag-1","seq":1,"time":2000,"ops":[{{"op":"turn.upsert","turnId":0,"turn":{{"state":"active"}}}},{{"op":"step.upsert","turnId":1,"step":{{"stepId":"s-1","turnId":1,"state":"running","startedAt":"{started}"}}}}]}}"#,
                    "\n",
                    // 第 2 条：同 step 二次 upsert → completed + llmTiming 覆盖
                    r#"{{"type":"transcript.ops","agent_id":"ag-1","seq":2,"time":3000,"ops":[{{"op":"step.upsert","turnId":1,"step":{{"stepId":"s-1","turnId":1,"state":"completed","startedAt":"{started}","endedAt":"{ended}","usage":{{"inputOther":100,"output":50}},"llmTiming":{{"llmRequestBuildMs":12,"llmFirstTokenLatencyMs":1234.6,"llmStreamDurationMs":8000.25}}}}}}]}}"#,
                    "\n",
                    // 第 3 条：数字 stepId 字符串化生效；缺 stepId / 两层都缺
                    // turnId / frame.upsert 全部跳过
                    r#"{{"type":"transcript.ops","agent_id":"ag-1","seq":3,"time":4000,"ops":[{{"op":"step.upsert","turnId":1,"step":{{"stepId":7,"turnId":1,"state":"running"}}}},{{"op":"step.upsert","turnId":2,"step":{{"turnId":2,"state":"running"}}}},{{"op":"step.upsert","step":{{"stepId":"s-x","state":"running"}}}},{{"op":"frame.upsert","frame":{{"text":"ignored"}}}}]}}"#,
                    "\n",
                    "不是 JSON 的脏行\n",
                ),
                started = started_iso,
                ended = ended_iso,
            ),
        )
        .expect("写入样例文件失败");

        import_incremental_into(&sessions_root, &db_path).expect("增量导入失败");
        let conn = Connection::open(&db_path).expect("打开临时库失败");
        // usage.record 正常入库，step_meta 2 行（s-1 与 "7"）
        assert_eq!(usage_count(&conn), (1, 15), "usage.record 应正常入库");
        let expect_file_key = Path::new("sess-step")
            .join("agents")
            .join("ag-1")
            .join("wire.jsonl")
            .to_string_lossy()
            .to_string();
        let step = |step_key: &str| -> (String, String, i64, String, Option<i64>, Option<i64>, Option<f64>, Option<f64>, i64, i64) {
            conn.query_row(
                "SELECT session_id, file_path, turn_id, state, started_at, ended_at,
                        ttft_ms, stream_ms, output_tokens, updated_at
                 FROM step_meta WHERE step_key = ?1",
                [step_key],
                |row| {
                    Ok((
                        row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?,
                        row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?,
                        row.get(8)?, row.get(9)?,
                    ))
                },
            )
            .expect("查询 step_meta 失败")
        };
        // s-1：二次 upsert 覆盖为 completed，llmTiming/usage/ISO 时间全落库
        let (sid, fp, turn, state, s_at, e_at, ttft, stream, out, upd) = step("s-1");
        assert_eq!(sid, "sess-step");
        assert_eq!(fp, expect_file_key, "file_path 应与 dedupe_key 文件段同口径");
        assert_eq!(turn, 1);
        assert_eq!(state, "completed", "后到的 upsert 应覆盖 running");
        assert_eq!(s_at, Some(started_ms), "ISO startedAt 应解析为毫秒");
        assert_eq!(e_at, Some(ended_ms), "ISO endedAt（带小数秒）应解析为毫秒");
        assert_eq!(ttft, Some(1234.6), "llmFirstTokenLatencyMs 即 TTFT");
        assert_eq!(stream, Some(8000.25), "llmStreamDurationMs 应落库");
        assert_eq!(out, 50, "step usage.output 应落库");
        assert_eq!(upd, 3000, "updated_at 取事件行 time");
        // "7"：数字 stepId 字符串化，running 原样入库
        let (sid, _, turn, state, s_at, e_at, ttft, stream, out, upd) = step("7");
        assert_eq!(sid, "sess-step");
        assert_eq!(turn, 1);
        assert_eq!(state, "running");
        assert_eq!(s_at, None);
        assert_eq!(e_at, None);
        assert_eq!(ttft, None);
        assert_eq!(stream, None);
        assert_eq!(out, 0);
        assert_eq!(upd, 4000);

        // 幂等：重复导入行数与内容不变
        import_incremental_into(&sessions_root, &db_path).expect("二次导入失败");
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM step_meta", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 2, "重复导入不得产生重复/丢失");

        // 追加乱序重放：同 step 的旧事件（time=2500 < 已入库 3000）覆盖
        // 其余字段但 updated_at 保持 max 单调不回退
        let wire_path = wire_dir.join("wire.jsonl");
        let mut appended = std::fs::read_to_string(&wire_path).unwrap();
        appended.push_str(
            r#"{"type":"transcript.ops","agent_id":"ag-1","seq":4,"time":2500,"ops":[{"op":"step.upsert","turnId":1,"step":{"stepId":"s-1","turnId":1,"state":"completed","startedAt":"2026-01-01T00:00:10Z","endedAt":"2026-01-01T00:00:20.5Z","usage":{"output":50},"llmTiming":{"llmFirstTokenLatencyMs":1234.6,"llmStreamDurationMs":8000.25}}}]}"#,
        );
        appended.push('\n');
        std::fs::write(&wire_path, appended).expect("追加样例行失败");
        import_incremental_into(&sessions_root, &db_path).expect("追加后导入失败");
        let (_, _, _, state, _, _, ttft, stream, out, upd) = step("s-1");
        assert_eq!(state, "completed");
        assert_eq!(ttft, Some(1234.6));
        assert_eq!(stream, Some(8000.25));
        assert_eq!(out, 50);
        assert_eq!(upd, 3000, "乱序重放 updated_at 应保持 max 不回退");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// step_meta 聚合（query_window_sessions_at 的 kimi 增强口径）：
    /// 生成中判定（新鲜 running / 陈旧 running 超 10 分钟回退空闲 /
    /// completed 恒空闲 / started_at 缺失回退 updated_at 参与新鲜度）、
    /// TTFT 取完成参考时刻最新一条（ROUND 取整）、生成速度原料仅统计
    /// stream_ms 与 output 同时 > 0 的行。
    #[test]
    fn hud_generating_ttft_and_gen_speed_from_step_meta() {
        let tmp = std::env::temp_dir().join(format!("zbar-kimi-gen-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("创建临时目录失败");
        let db_path = tmp.join("kimi-gen.sqlite");
        let conn = open_kimi_db_at(&db_path).expect("打开临时库失败");
        let now = 10_000_000_000_000_i64;
        let win = now - 10 * 60_000;
        // 四个窗口内活跃会话（model_usage 是活跃判定与累计的数据源）
        conn.execute_batch(&format!(
            "INSERT INTO model_usage
                (session_id, dedupe_key, started_at, model_id,
                 input_tokens, output_tokens, cache_read_input_tokens, computed_total_tokens)
             VALUES
                ('s-live', 'd1', {a}, 'kimi-k2', 10, 5, 0, 15),
                ('s-stale', 'd2', {b}, 'kimi-k2', 10, 5, 0, 15),
                ('s-done', 'd3', {c}, 'kimi-k2', 10, 5, 0, 15),
                ('s-mix', 'd4', {d}, 'kimi-k2', 10, 5, 0, 15);",
            a = now - 60_000,
            b = now - 120_000,
            c = now - 90_000,
            d = now - 30_000,
        ))
        .expect("写入 model_usage 失败");
        // step_meta 样本（file_path 模拟真实形态：相对 sessions 根、带会话
        // 前缀，跨会话不重；主键即 (file_path, turn_id, step_key)）
        conn.execute_batch(&format!(
            "INSERT INTO step_meta
                (session_id, file_path, turn_id, step_key, state, started_at, ended_at,
                 ttft_ms, stream_ms, output_tokens, updated_at)
             VALUES
                -- s-live：新鲜 running（1 分钟前开始）→ 生成中
                ('s-live', 's-live/agents/main/wire.jsonl', 1, 'a', 'running', {live_started}, NULL,
                 NULL, NULL, 0, {live_started}),
                -- s-live：另一 agent 文件已完成 step，不影响任一 running 判定
                ('s-live', 's-live/agents/sub/wire.jsonl', 1, 'a', 'completed', {old}, {old},
                 100.0, 2000.0, 10, {old}),
                -- s-stale：running 但开始于 11 分钟前 → 超新鲜度窗口回退空闲
                ('s-stale', 's-stale/agents/main/wire.jsonl', 1, 'a', 'running', {stale_started}, NULL,
                 NULL, NULL, 0, {stale_started}),
                -- s-stale：completed 且 ttft 带小数 → ROUND 取整为 1235
                ('s-stale', 's-stale/agents/main/wire.jsonl', 2, 'b', 'completed', {old}, {fresh},
                 1234.6, 3000.0, 20, {fresh}),
                -- s-done：两条 completed，TTFT 取完成参考时刻（ended_at）最新的 500
                ('s-done', 's-done/agents/main/wire.jsonl', 1, 'a', 'completed', {old}, {done_old},
                 100.0, 1000.0, 10, {done_old}),
                ('s-done', 's-done/agents/main/wire.jsonl', 2, 'b', 'completed', {done_new_s}, {done_new_e},
                 500.0, 4000.0, 30, {done_new_e}),
                -- s-mix：一条有效（stream/out 双正）+ stream=0 + output=0 各一条
                -- → 速度原料 Σout=400 / Σms=8000，零行全部排除
                ('s-mix', 's-mix/agents/main/wire.jsonl', 1, 'a', 'completed', {old}, {old},
                 900.0, 8000.0, 400, {old}),
                ('s-mix', 's-mix/agents/main/wire.jsonl', 2, 'b', 'completed', {old}, {old},
                 900.0, 0.0, 999, {old}),
                ('s-mix', 's-mix/agents/main/wire.jsonl', 3, 'c', 'completed', {old}, {old},
                 900.0, 5000.0, 0, {old});",
            live_started = now - 60_000,
            stale_started = now - 11 * 60_000,
            old = now - 30 * 60_000,
            fresh = now - 40_000,
            done_old = now - 90_000,
            done_new_s = now - 80_000,
            done_new_e = now - 50_000,
        ))
        .expect("写入 step_meta 失败");

        let found = query_window_sessions_at(&conn, win, 8, now).expect("窗口查询失败");
        let by_id: HashMap<String, &crate::session_hud::AgentSessionBrief> = found
            .sessions
            .iter()
            .map(|s| (s.session_id.clone(), s))
            .collect();
        assert_eq!(found.sessions.len(), 4, "四个窗口内活跃会话");

        let live = by_id.get("s-live").expect("s-live 缺失");
        assert!(live.generating, "新鲜 running step → 生成中");
        assert_eq!(
            live.ttft_ms,
            Some(100),
            "生成中也可带最近完成 step 的 TTFT（另一 agent 文件的 completed 行）"
        );

        let stale = by_id.get("s-stale").expect("s-stale 缺失");
        assert!(
            !stale.generating,
            "running 超 10 分钟新鲜度窗口应回退空闲"
        );
        assert_eq!(
            stale.ttft_ms,
            Some(1235),
            "TTFT 取 completed 行 ROUND 值"
        );

        let done = by_id.get("s-done").expect("s-done 缺失");
        assert!(!done.generating, "completed 恒空闲");
        assert_eq!(
            done.ttft_ms,
            Some(500),
            "TTFT 应取完成参考时刻最新一条"
        );
        assert_eq!(done.gen_out_tokens, 40, "生成速度分子 Σoutput（两行）");
        assert!((done.gen_ms - 5000.0).abs() < f64::EPSILON, "Σstream_ms");

        let mix = by_id.get("s-mix").expect("s-mix 缺失");
        assert!(!mix.generating);
        assert_eq!(mix.ttft_ms, Some(900));
        assert_eq!(
            mix.gen_out_tokens, 400,
            "stream_ms=0 的行应排除出分子"
        );
        assert!(
            (mix.gen_ms - 8000.0).abs() < f64::EPSILON,
            "output_tokens=0 的行应排除出分母"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 刷新失败的分类（纯函数）：4xx 一律是「凭据已失效，需重新登录 CLI」，
    /// 并把服务端的 error / error_description 带出来（实测 invalid_grant）；
    /// 其余状态码才按网络/服务不可用措辞。
    #[test]
    fn refresh_failure_message_classifies_status() {
        // 本机真实响应体（2026-10 实测）
        let real = r#"{"error":"invalid_grant","error_description":"The provided authorization grant is invalid"}"#;
        let msg = refresh_failure_message(400, Some(real));
        assert!(msg.contains("refresh_token 已失效"), "{msg}");
        assert!(msg.contains("重新登录 Kimi Code CLI"), "{msg}");
        assert!(msg.contains("invalid_grant"), "要带上服务端原因: {msg}");
        assert!(
            msg.contains("The provided authorization grant is invalid"),
            "error_description 也要带: {msg}"
        );

        // 无 body / 坏 body：仍给可执行结论，但不编造原因
        for status in [400u16, 401, 403] {
            let msg = refresh_failure_message(status, None);
            assert!(msg.contains("重新登录 Kimi Code CLI"), "{msg}");
            assert!(!msg.contains("网络错误"), "4xx 不该说成网络问题: {msg}");
        }
        assert_eq!(
            refresh_failure_message(401, Some("not json")),
            "refresh_token 已失效（需重新登录 Kimi Code CLI）"
        );
        // 只有 error 或只有 error_description 也要能用
        assert_eq!(
            oauth_error_detail(r#"{"error":"invalid_client"}"#),
            Some("invalid_client".to_string())
        );
        assert_eq!(
            oauth_error_detail(r#"{"error_description":" revoked "}"#),
            Some("revoked".to_string())
        );
        assert_eq!(oauth_error_detail(r#"{"error":"  "}"#), None);
        assert_eq!(oauth_error_detail("{}"), None);
        assert_eq!(oauth_error_detail("not json"), None);

        // 5xx / 429 等：保持原网络/服务措辞 + 状态码
        let msg = refresh_failure_message(503, Some(real));
        assert!(msg.contains("网络错误或服务不可用"), "{msg}");
        assert!(msg.contains("503"), "{msg}");
    }

    /// 便捷：走一遍「进入刷新前」记录指纹，得到可回写结果的初始状态
    /// （circuit_after_refresh 对指纹不匹配的陈旧结果一律丢弃）。
    fn circuit_enter(secret: &str) -> (u64, RefreshCircuitState) {
        let hash = credential_fingerprint(secret);
        (
            hash,
            circuit_before_refresh(RefreshCircuitState::default(), hash).0,
        )
    }

    /// 熔断计数：连续「需重登」失败第 9 次不熔断、第 10 次熔断，且熔断后
    /// 进入刷新前判定直接跳过（不再白打 HTTP、不再逐轮刷日志）。
    #[test]
    fn refresh_circuit_trips_on_tenth_relogin_failure() {
        let (hash, mut state) = circuit_enter("rt-dead");
        for i in 1..MAX_REFRESH_FAILURES {
            let (next, just_tripped) =
                circuit_after_refresh(state, hash, RefreshOutcome::RequiresRelogin);
            state = next;
            assert_eq!(state.consecutive_failures, i);
            assert!(!state.tripped, "第 {i} 次失败不该熔断");
            assert!(!just_tripped, "第 {i} 次失败不该报汇总日志");
        }
        let (state, just_tripped) =
            circuit_after_refresh(state, hash, RefreshOutcome::RequiresRelogin);
        assert_eq!(state.consecutive_failures, MAX_REFRESH_FAILURES);
        assert!(
            state.tripped,
            "连续 {MAX_REFRESH_FAILURES} 次需重登失败应熔断"
        );
        assert!(just_tripped, "首次熔断要打唯一一条汇总日志");

        let (state, skip) = circuit_before_refresh(state, hash);
        assert!(skip, "熔断中必须跳过刷新");
        assert!(state.tripped);
    }

    /// 凭据指纹变化（用户重新登录 CLI / 删除重录凭证）→ 计数与熔断清零，
    /// 这是熔断后唯一的恢复机制；换凭据期间返回的陈旧结果不得污染新计数。
    #[test]
    fn refresh_circuit_resets_on_credential_change() {
        let (dead, mut state) = circuit_enter("rt-dead");
        for _ in 0..MAX_REFRESH_FAILURES {
            state = circuit_after_refresh(state, dead, RefreshOutcome::RequiresRelogin).0;
        }
        assert!(state.tripped);

        let fresh = credential_fingerprint("rt-fresh");
        let (state, skip) = circuit_before_refresh(state, fresh);
        assert!(!skip, "换凭据后必须恢复自动续期");
        assert_eq!(state.consecutive_failures, 0);
        assert!(!state.tripped);
        assert_eq!(state.credential_hash, fresh);
        // 旧凭据的失败结果（HTTP 返回晚于用户重新登录）必须丢弃
        let (state, just_tripped) =
            circuit_after_refresh(state, dead, RefreshOutcome::RequiresRelogin);
        assert!(!just_tripped);
        assert_eq!(state.consecutive_failures, 0, "陈旧结果不得污染新凭据计数");
        assert!(!state.tripped);
    }

    /// 成功 → 清零；网络失败不计数、不清零（连续口径只认「需重登」）。
    #[test]
    fn refresh_circuit_ignores_network_and_clears_on_success() {
        let (hash, mut state) = circuit_enter("rt-x");
        for _ in 0..3 {
            state = circuit_after_refresh(state, hash, RefreshOutcome::RequiresRelogin).0;
        }
        assert_eq!(state.consecutive_failures, 3);

        let (after_network, just_tripped) =
            circuit_after_refresh(state, hash, RefreshOutcome::NetworkFailure);
        assert_eq!(
            after_network.consecutive_failures, 3,
            "网络失败不计数也不清零"
        );
        assert!(!after_network.tripped);
        assert!(!just_tripped);

        let (after_success, _) =
            circuit_after_refresh(after_network, hash, RefreshOutcome::Success);
        assert_eq!(after_success.consecutive_failures, 0);
        assert!(!after_success.tripped);
    }

    /// 熔断分类与 refresh_failure_message 文案锚定：4xx（含无 body / 坏 body）
    /// 归「需重登」，5xx 与网络/解析异常归网络类。改 refresh_failure_message
    /// 的 400/401/403 前缀会让本测试先红（提示同步 RELOGIN_FAILURE_PREFIX）。
    #[test]
    fn classify_refresh_error_anchors_on_failure_message() {
        let real = r#"{"error":"invalid_grant","error_description":"The provided authorization grant is invalid"}"#;
        for status in [400u16, 401, 403] {
            assert_eq!(
                classify_refresh_error(&refresh_failure_message(status, Some(real))),
                RefreshOutcome::RequiresRelogin,
                "HTTP {status} 应归需重登"
            );
            assert_eq!(
                classify_refresh_error(&refresh_failure_message(status, None)),
                RefreshOutcome::RequiresRelogin,
                "HTTP {status} 无 body 也应归需重登"
            );
        }
        assert_eq!(
            classify_refresh_error(&refresh_failure_message(503, Some(real))),
            RefreshOutcome::NetworkFailure
        );
        assert_eq!(
            classify_refresh_error("刷新请求失败（网络错误或服务不可用）: timeout"),
            RefreshOutcome::NetworkFailure
        );
        assert_eq!(
            classify_refresh_error("解析刷新响应失败: expected value"),
            RefreshOutcome::NetworkFailure
        );
        assert_eq!(
            classify_refresh_error("刷新响应缺少 access_token"),
            RefreshOutcome::NetworkFailure
        );
    }

    /// 指纹只用于区分凭据、不泄露内容：同 token 同 hash、不同 token 不同 hash。
    #[test]
    fn credential_fingerprint_distinguishes_tokens() {
        assert_eq!(
            credential_fingerprint("rt-abc"),
            credential_fingerprint("rt-abc")
        );
        assert_ne!(
            credential_fingerprint("rt-abc"),
            credential_fingerprint("rt-abd")
        );
    }

    /// query_revised_since 的 SELECT 动态拼列 ↔ 数字下标映射回归测试：
    /// SELECT 尾部由 speed_columns 动态拼入耗时/首字两列（本库生产 schema 只有
    /// duration_ms、无 ttft 列，这里建含两列的库验证完整映射），行读取用
    /// 数字下标——列序与下标错位会让相邻字段串值。缺两列的库再验证降级 None。
    #[test]
    fn revised_query_maps_speed_and_session_columns() {
        let conn = Connection::open_in_memory().expect("打开内存库失败");
        // 与 open_kimi_db_at 的建表同构，另补 time_to_first_token_ms 列
        conn.execute_batch(
            "CREATE TABLE model_usage (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                dedupe_key TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                model_id TEXT NOT NULL DEFAULT '',
                provider_id TEXT NOT NULL DEFAULT 'kimi',
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
                reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                computed_total_tokens INTEGER NOT NULL DEFAULT 0,
                duration_ms INTEGER,
                time_to_first_token_ms REAL,
                updated_at INTEGER NOT NULL DEFAULT 0,
                UNIQUE(dedupe_key)
             );
             INSERT INTO model_usage (session_id, dedupe_key, started_at, model_id,
                input_tokens, output_tokens, computed_total_tokens, duration_ms,
                time_to_first_token_ms, updated_at)
             VALUES
                ('s-1', 'd-1', 1000, 'kimi-k3', 80, 40, 120, 1800, 260.5, 900),
                -- 0 值耗时不给值（CASE WHEN > 0 口径）
                ('s-1', 'd-2', 2000, 'kimi-k3', 10, 5, 15, 0, 0, 950);",
        )
        .expect("建表并写入样例行失败");

        let rows = query_revised_since_at(&conn, 800, 0, 10).expect("修订查询失败");
        assert_eq!(rows.len(), 2);
        let first = &rows[0];
        // 逐字段对齐 SELECT 列序（session_id 紧邻耗时列，一并断言防错位串值）
        assert_eq!(first.local_rowid, 1);
        assert_eq!(first.session_id.as_deref(), Some("s-1"));
        assert_eq!(first.model_id, "kimi-k3");
        assert_eq!(first.computed_total_tokens, 120);
        assert!((first.duration_ms.unwrap() - 1800.0).abs() < 1e-6);
        assert!((first.time_to_first_token_ms.unwrap() - 260.5).abs() < 1e-6);
        assert_eq!(rows[1].duration_ms, None, "duration_ms=0 不给值");
        assert_eq!(rows[1].time_to_first_token_ms, None, "ttft=0 不给值");

        // 缺耗时/首字两列的库：两字段降级 None，查询不报错（列数仍以 NULL 占位）
        conn.execute_batch(
            "DROP TABLE model_usage;
             CREATE TABLE model_usage (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                dedupe_key TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                model_id TEXT NOT NULL DEFAULT '',
                provider_id TEXT NOT NULL DEFAULT '',
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
                reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                computed_total_tokens INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0
             );
             INSERT INTO model_usage (session_id, dedupe_key, started_at, updated_at)
             VALUES ('s-9', 'd-9', 1000, 999);",
        )
        .expect("重建缺列表失败");
        let rows = query_revised_since_at(&conn, 900, 0, 10).expect("缺列库修订查询失败");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].duration_ms, None, "无 duration_ms 列应恒 None");
        assert_eq!(rows[0].time_to_first_token_ms, None, "无 ttft 列应恒 None");
        assert_eq!(rows[0].session_id.as_deref(), Some("s-9"));
    }
}
