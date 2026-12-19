//! DeepSeek Harness (DSH) 会话用量导入模块。
//!
//! 数据来源：`~/.dsh/sessions/<projectKey>/<sessionId>/session.v4.jsonl.zstd`。
//! `ZBAR_DSH_HOME` 可覆盖 `.dsh` 根目录（测试/便携场景，对齐 claude.rs 的
//! ZBAR_CLAUDE_HOME 先例）。
//!
//! **为什么读事件日志而不是 session_projcache**：DSH 也把每个会话的投影快照
//! 落在 `~/.dsh/storages/session_projcache/sessions/<sid>.json`（明文 JSON），
//! 但它只是**节流（5s / 每 200 事件）的滞后缓存**——实测 8 个会话中 3 个落后于
//! 日志（活跃会话落后一个 turn）。且它只有「会话累计」一个数，没有逐 step 时间
//! 与逐模型明细，无法支撑「今日/7天/30天」范围筛选与模型分布。故本模块以**事件
//! 日志为权威源**，projcache 只用于两个旁路信号：补 `cwd`
//! （`project_cwd_fallback`）与判「生成中」（`session_generating`）。
//!
//! **文件格式要点（均已实测确认）**：
//! - 多帧串联 zstd：整个文件由上百个独立 zstd 帧首尾相接（实测 151~156 帧），
//!   每帧解压后得到**一个完整 JSON 行**。`ruzstd` 的 `StreamingDecoder` 只解单帧，
//!   必须自行按 magic 切分（见 `split_zstd_frames`）。
//! - append-only：帧只追加，故可用 `file_progress` 记录字节偏移做增量续读。
//!
//! **计费口径（关键，踩过坑）**：`assistant/message.data.usage` 里
//! - `inputTokens` 是**非缓存输入**（实测 197/197 条满足
//!   `inputTokens + cacheReadTokens + outputTokens == totalTokens`），
//!   而项目 `cost_for`（lib.rs）假定 `input_tokens` **已包含** cache_read
//!   （`non_cache_input = input - cache_read`）。故落库时归一化为
//!   `input_tokens = inputTokens + cacheReadTokens`，否则缓存读会被双重扣减。
//! - `totalTokens` 是**单次请求的上下文总量**（逐步 9,093 → 101,326 → … 递增），
//!   **不是会话总量**，求和会严重重复计数。故落库的 `computed_total_tokens`
//!   按 `input+output` 自行求和，绝不累加 `totalTokens`。
//! - `cacheReadTokens` 占绝对多数（本机样本 4,630 万 / 4,830 万），计费必须走
//!   缓存读价，否则数字离谱。
//!
//! **速度口径**：`assistant/message.time` 实测与末个 stream chunk 的 `time`
//! 相差 0~1ms，即该 step 的生成结束时刻。生成窗口取「末 chunk − 首 chunk
//! （block-start）」，TTFT 取「首 chunk − 该 step 起始时刻」。因此本模块产出的是
//! **真生成速度**（`SpeedQuality::Generation`，前端不带 ≈ 前缀），且**有真实
//! TTFT**——这两点是 claude/kimi 导入库给不出的（它们的 jsonl 只有请求总耗时）。
//!
//! **余额查询（已真机实测可用）**：DSH 把 DeepSeek 平台账号登录态存在
//! `~/.dsh/.credentials.yaml`（记录名 `deepseek-account-platform/default`，
//! `kind=grant`）。该记录的 `payload.token` 是**平台 grant token，不是开放平台
//! API Key**——拿它打 `GET https://api.deepseek.com/user/balance` 会 401。但它
//! 能作为 `x-dsh-auth-token` 请求头打
//! `GET https://platform.deepseek.com/api/v0/users/get_user_summary` 查到
//! 充值钱包余额（`normal_wallets`）与赠送余额（`bonus_wallets`）。
//! 注意：实测该 platform 端点**必须带浏览器特征请求头**（User-Agent / Referer /
//! Origin / Accept-Language 等），否则被 WAF 拦成 HTTP 429「Request Blocked」HTML
//! ——早前判「不可用」就是用了错误鉴权方式（Bearer）且缺这些头所致。
//! 余额查询在 `deepseek` provider 的零凭证回退链路里实现（见 deepseek.rs 的
//! `fetch_local_login_entry`），本模块只负责读凭证文件里的 grant token（且仅认
//! issuer 匹配 platform origin 的记录，绝不取 browser-session 的 secret）。
//! **0.3.0-rc.1 起凭证文件的记录顺序变了**：DSH 会在
//! `deepseek-account-platform/default` **之后**追加
//! `client-remote-connection/browser-session` 等新记录（`refs:` 仍留在末尾）。
//! 解析必须**与记录顺序无关**——只在目标记录块内取 payload.token，后续同层记录
//! 不得清空已收集结果（旧状态机只在目标记录是最后一条时才成立）。

use crate::db;
use crate::pricing::config_dir;
use rusqlite::Connection;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// zstd 帧 magic（小端 `0xFD2FB528`）。
pub(crate) const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];

// ============================================================
// 路径
// ============================================================

/// DSH 根目录（ZBAR_DSH_HOME 优先，其次 ~/.dsh）。不做存在性检查。
///
/// 供本模块读会话日志 / 凭证文件，也供 deepseek.rs 的版本探测读
/// `<home>/dsh-runtimes/*/runtime.json`（同一口径，ZBAR_DSH_HOME 覆盖时一致）。
pub(crate) fn dsh_home_path() -> PathBuf {
    if let Ok(home) = std::env::var("ZBAR_DSH_HOME") {
        let home = home.trim();
        if !home.is_empty() {
            return PathBuf::from(home);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".dsh")
}

/// 会话事件日志根目录：<home>/sessions。
pub(crate) fn sessions_root_path() -> PathBuf {
    dsh_home_path().join("sessions")
}

/// 投影快照目录（仅用于补 cwd；缺失不影响主流程）。
fn projcache_dir() -> PathBuf {
    dsh_home_path()
        .join("storages")
        .join("session_projcache")
        .join("sessions")
}

/// 自有导入库路径：~/.agenthud/dsh.sqlite（更名前 ~/.zbar，启动自动迁移）
pub(crate) fn dsh_db_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("dsh.sqlite"))
}

/// 本机是否装过 DSH 并产生过会话（presence 探测用：目录存在即可）。
pub fn has_local_data() -> bool {
    sessions_root_path().is_dir()
}

// ============================================================
// 平台 grant token（余额查询回退链路用）
// ============================================================

/// 目标凭证记录键：只认这一条，绝不取 `client-connection/browser-session`
/// 的 secret（那是另一套登录态，不能用来查平台余额）。
const PLATFORM_GRANT_RECORD: &str = "deepseek-account-platform/default";

/// 目标 issuer：必须与请求 origin（platform.deepseek.com）匹配，对齐 DSH 客户端
/// 「issuer must match that origin」的约束。允许尾斜杠差异。
const PLATFORM_GRANT_ISSUER: &str = "https://platform.deepseek.com";

/// 从 `.credentials.yaml` 文本里提取 `deepseek-account-platform/default` 记录
/// payload 的 token（纯函数，便于单测，不联网）。
///
/// 解析策略：**按缩进切记录块**，只在目标记录块内读它的 `payload.token` 与
/// `payload.issuer`，与记录顺序无关。0.3.0-rc.1 起 DSH 会在目标记录**之后**追加
/// `client-remote-connection/browser-session` 等新记录；旧实现用「当前是否处于
/// 目标记录内」的状态机，遇到后续同层记录键就把已收集的 token 清空，导致只有目标
/// 记录是文件最后一条时才解析成功（余额与 presence 同时失效）。
///
/// 安全边界：只认 `PLATFORM_GRANT_RECORD` 这一条记录键，绝不把
/// `client-connection/browser-session` / `client-remote-connection/browser-session`
/// 的 secret（或其它记录里同名的 `token:` 键）当 token；issuer 必须等于 platform
/// origin（允许尾斜杠差异）。token 为空 / issuer 缺失或不匹配 → None。
/// token 只在内存里流转，绝不写日志或错误消息。
fn parse_platform_grant(text: &str) -> Option<String> {
    // 层级（实测形态）：顶格 `records:` → 2 空格 `<记录键>:` → 4 空格 `payload:`
    // → 6 空格 `token:` / `issuer:`。用缩进切块而非顺序状态机。
    let mut in_records = false;
    // records 段内的记录键缩进：首次见到的记录键缩进即基准（实测 2 空格）。
    let mut record_indent: Option<usize> = None;
    let mut in_target = false;
    // 目标记录内 `payload:` 的缩进：只认比它更深处的 key，记录级同层字段不参与。
    let mut payload_indent: Option<usize> = None;
    let mut token: Option<String> = None;
    let mut issuer: Option<String> = None;

    for raw in text.lines() {
        // `lines()` 已吃掉 CRLF 的 `\r`，这里再 trim_end 兜住尾随空白。
        let line = raw.trim_end();
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue; // 空行与注释不参与缩进切块
        }
        let indent = line.len() - line.trim_start().len();
        let Some((key, value)) = yaml_key_value(trimmed) else {
            continue;
        };
        // 行尾注释（`payload:  # 凭据`）先剥掉再判「块起始」，否则会被当成
        // 「键带值」而漏掉记录键 / payload 块。
        let value = yaml_strip_comment(value);

        // 顶格键：`records:` 进入记录段；`version:` / `refs:` 等把它结束掉。
        // 这样 records 之外的顶格行（0.3.0-rc.1 的 `refs: {...}`）不会干扰切块。
        if indent == 0 {
            in_records = key == "records" && value.is_empty();
            record_indent = None;
            in_target = false;
            payload_indent = None;
            continue;
        }
        if !in_records {
            continue;
        }
        let rec_indent = *record_indent.get_or_insert(indent);
        if indent < rec_indent {
            // 段内更浅缩进（非实测形态）：保守放弃当前记录，不猜。
            in_target = false;
            payload_indent = None;
            continue;
        }
        if indent == rec_indent && value.is_empty() {
            // 记录键（只有键、无值）：命中目标记录才进入采集，其它记录一律跳过。
            // 这正是「后续新增记录不影响结果」的关键——切到别的记录只是翻转
            // in_target，绝不清空已收集的 token / issuer。
            in_target = key == PLATFORM_GRANT_RECORD;
            payload_indent = None;
            continue;
        }
        if !in_target {
            continue;
        }
        if key == "payload" && value.is_empty() {
            payload_indent = Some(indent);
            continue;
        }
        // 只认 payload 子块（比 `payload:` 更深）里的 token / issuer；
        // 记录级同层字段（kind 等）不参与，避免误取。
        let Some(pindent) = payload_indent else {
            continue;
        };
        if indent <= pindent {
            continue;
        }
        let scalar = yaml_scalar(value);
        if scalar.is_empty() {
            continue;
        }
        match key {
            "token" => token = Some(scalar),
            "issuer" => issuer = Some(scalar.trim_end_matches('/').to_string()),
            _ => {}
        }
    }

    let issuer_ok = issuer
        .as_deref()
        .is_some_and(|i| i.trim_end_matches('/') == PLATFORM_GRANT_ISSUER);
    if issuer_ok {
        token
    } else {
        None
    }
}

/// 拆一行 YAML 的 `key: value`（取首次出现的冒号；value 为空表示块起始行）。
/// 键里不允许空白（列表项 / 纯标量行一律视为非映射行，返回 None）。
fn yaml_key_value(line: &str) -> Option<(&str, &str)> {
    let (key, value) = line.split_once(':')?;
    let key = key.trim();
    if key.is_empty() || key.contains(char::is_whitespace) {
        return None;
    }
    Some((key, value.trim()))
}

/// 去掉 YAML 行尾注释并去首尾空白：`#` 只有位于行首或前面是空白时才起注释
/// 作用（`payload:  # 凭据` → ""；`token: abc  # 说明` → "abc"）。
/// 引号内的 `#` 本函数不区分——grant token 的字符集（base64 + `+` `/` `=`）
/// 不含 `#`，故对目标字段无影响。
fn yaml_strip_comment(value: &str) -> &str {
    let bytes = value.as_bytes();
    for (i, b) in bytes.iter().enumerate() {
        if *b == b'#' && (i == 0 || bytes[i - 1].is_ascii_whitespace()) {
            return value[..i].trim();
        }
    }
    value.trim()
}

/// 去引号 + 去首尾空白（YAML 纯量：token 可能被单/双引号包裹）。
/// 只剥掉成对的同种引号，值内字符（`+` `/` `=`）保持原样。
fn yaml_scalar(value: &str) -> String {
    let v = value.trim();
    if v.len() >= 2 {
        let first = v.as_bytes()[0];
        if (first == b'"' || first == b'\'') && v.as_bytes()[v.len() - 1] == first {
            return v[1..v.len() - 1].trim().to_string();
        }
    }
    v.to_string()
}

/// 读 `<dsh_home>/.credentials.yaml` 里的平台 grant token（无网络）。
/// 文件缺失 / 读失败 / 记录缺失 / token 为空 / issuer 与 platform origin 不匹配
/// 一律返回 None（静默）。token 只在内存里流转，不写日志或错误消息。
pub(crate) fn read_platform_grant() -> Option<String> {
    let text = std::fs::read_to_string(dsh_home_path().join(".credentials.yaml")).ok()?;
    parse_platform_grant(&text)
}

/// 本机是否存有 DSH「DeepSeek 平台账号」登录态（grant token）。
///
/// 用途：App 层 deepseek 的 presence 探测。deepseek 是混合型 provider —— 有手动
/// API Key 时走开放平台余额接口，没有 Key 时后端回退到 DSH 本地登录条目。因此
/// 只要存在本地登录态，也应把 deepseek 的 presence 置为真，从而触发 120s 额度
/// 轮询，把本地余额条目拉取并展示出来。
/// 纯本地文件读，不联网、不返回 token 本身（无 grant 时返回 false）。
#[tauri::command]
pub fn has_dsh_platform_grant() -> bool {
    read_platform_grant().is_some()
}

// ============================================================
// 建库
// ============================================================

/// 进程内串行化建表（claude.rs schema_migration_lock 同款）。
static SCHEMA_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn schema_lock() -> &'static Mutex<()> {
    SCHEMA_LOCK.get_or_init(|| Mutex::new(()))
}

/// 打开（必要时创建）导入库并确保表结构就绪。
///
/// 去重键 dedupe_key = `<sessionId>:<turn>:<step>`：DSH 每一步只有一条
/// `assistant/message`，重试（`llm/retry-started`）后同 (turn,step) 会再落一条，
/// 按唯一键覆盖取终值即可，无需 message.id。
///
/// `time_to_first_token_ms` 是本库特有列（claude 库刻意没有，因为其数据源给不出
/// TTFT）。`delegation_depth` 标记子 agent 会话（>0），用于排查与可选分列。
fn open_dsh_db() -> Result<Connection, String> {
    let dir = config_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    let conn = Connection::open(dsh_db_path()?)
        .map_err(|e| format!("打开 DSH 导入库失败: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|e| format!("设置 busy_timeout 失败: {e}"))?;
    {
        let _guard = schema_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE IF NOT EXISTS model_usage (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                dedupe_key TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                model_id TEXT NOT NULL DEFAULT '',
                provider_id TEXT NOT NULL DEFAULT 'deepseek-account',
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
                reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                computed_total_tokens INTEGER NOT NULL DEFAULT 0,
                duration_ms REAL,
                time_to_first_token_ms INTEGER,
                updated_at INTEGER NOT NULL DEFAULT 0,
                cwd TEXT,
                project_key TEXT,
                delegation_depth INTEGER NOT NULL DEFAULT 0,
                UNIQUE(dedupe_key)
             );
             CREATE INDEX IF NOT EXISTS idx_dsh_mu_started ON model_usage(started_at);
             CREATE INDEX IF NOT EXISTS idx_dsh_mu_updated ON model_usage(updated_at);
             CREATE INDEX IF NOT EXISTS idx_dsh_mu_session ON model_usage(session_id);
             CREATE TABLE IF NOT EXISTS file_progress (
                path   TEXT    PRIMARY KEY,
                offset INTEGER NOT NULL,
                size   INTEGER NOT NULL
             );",
        )
        .map_err(|e| format!("初始化 DSH 导入库失败: {e}"))?;
    }
    Ok(conn)
}

// ============================================================
// 事件日志解析（纯函数，便于单测）
// ============================================================

/// 单步用量记录（从一条 assistant/message 提取）。
///
/// 生成窗口与 TTFT **不在此计算**：TTFT 需要 `step/start` 的起始时刻，而它出现
/// 在同一条 assistant/message **之前**的另一行里，解析单行时拿不到。故这里只
/// 提取 stream 的首末 chunk 时刻，落库前由 `derive_timing` 统一算。
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct StepRecord {
    pub turn: i64,
    pub step: i64,
    /// step 结束时刻（ms epoch，实测与末个 stream chunk 相差 0~1ms）。
    pub ended_at: i64,
    pub provider: String,
    pub model: String,
    /// 已归一化：uncachedInput + cacheRead（对齐 cost_for 的 input 口径）。
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    /// stream 首个带 time 的元素时刻（block-start）。
    pub first_chunk_at: Option<i64>,
    /// stream 末个带 time 的元素时刻。
    pub last_chunk_at: Option<i64>,
}

/// 从 stream 数组提取 (首个带 time 的元素时刻, 末个带 time 的元素时刻)：纯函数。
pub(crate) fn stream_bounds(stream: Option<&Value>) -> (Option<i64>, Option<i64>) {
    let Some(arr) = stream.and_then(|s| s.as_array()) else {
        return (None, None);
    };
    let mut first: Option<i64> = None;
    let mut last: Option<i64> = None;
    for item in arr {
        let Some(t) = item.get("time").and_then(|t| t.as_i64()) else {
            continue;
        };
        if first.is_none() {
            first = Some(t);
        }
        last = Some(t);
    }
    (first, last)
}

/// 由 stream 首末时刻与 step 起始时刻推导 (生成窗口ms, TTFTms)：纯函数。
///
/// - 生成窗口 = 末 chunk − 首 chunk（首 chunk 即 `block-start`，开始吐字时刻）；
///   窗口 ≤ 0 或时刻缺失 → None（绝不用 0 冒充）；
/// - TTFT = step 起始 → 首 chunk。缺 `step/start`、或首 chunk 落在
///   [step 起始, step 结束] 之外（计时异常）→ None。宁可不出数，也不把
///   生成耗时当 TTFT 展示。
pub(crate) fn derive_timing(
    first_chunk_at: Option<i64>,
    last_chunk_at: Option<i64>,
    step_started_at: Option<i64>,
    ended_at: i64,
) -> (Option<f64>, Option<i64>) {
    let (Some(start_chunk), Some(end_chunk)) = (first_chunk_at, last_chunk_at) else {
        return (None, None);
    };
    let duration = end_chunk - start_chunk;
    let duration_ms = if duration > 0 {
        Some(duration as f64)
    } else {
        None
    };
    let ttft_ms = match step_started_at {
        Some(st) if start_chunk >= st && start_chunk <= ended_at => Some(start_chunk - st),
        _ => None,
    };
    (duration_ms, ttft_ms)
}

/// 单条事件日志行的解析结果：要么是元信息（首行 header），要么是若干步用量。
#[derive(Debug, Default)]
pub(crate) struct ParsedLine {
    /// header 行携带的会话元信息（其余行为 None）。
    pub session: Option<SessionMeta>,
    pub steps: Vec<StepRecord>,
    /// `step/start` 携带的 (turn, step, 起始时刻)，供后续 assistant/message 算 TTFT。
    pub step_start: Option<(i64, i64, i64)>,
}

/// 会话元信息（事件日志首行 + projcache 兜底）。
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SessionMeta {
    pub id: String,
    pub created_at: i64,
    pub cwd: Option<String>,
    pub delegation_depth: i64,
}

/// 解析单条事件日志行（纯函数，单测直接喂真实行文本）。
/// 只关心 3 类事件（DSH 有 60 余种，其余一律忽略且不报错）：
/// `session`（首行元信息）、`step/start`（记起始时刻）、`assistant/message`（用量）。
pub(crate) fn parse_line(line: &str) -> Option<ParsedLine> {
    let v: Value = serde_json::from_str(line).ok()?;
    let kind = v.get("type").and_then(|t| t.as_str())?;
    match kind {
        "session" => {
            let id = v.get("id").and_then(|t| t.as_str())?.to_string();
            Some(ParsedLine {
                session: Some(SessionMeta {
                    id,
                    created_at: v.get("createdAt").and_then(|t| t.as_i64()).unwrap_or(0),
                    cwd: v
                        .get("cwd")
                        .and_then(|t| t.as_str())
                        .map(str::trim)
                        .filter(|c| !c.is_empty())
                        .map(|c| c.to_string()),
                    delegation_depth: v
                        .get("delegationDepth")
                        .and_then(|t| t.as_i64())
                        .unwrap_or(0),
                }),
                ..Default::default()
            })
        }
        "step/start" => {
            let data = v.get("data")?;
            let time = v.get("time").and_then(|t| t.as_i64())?;
            Some(ParsedLine {
                step_start: Some((
                    data.get("turn").and_then(|t| t.as_i64())?,
                    data.get("step").and_then(|t| t.as_i64())?,
                    time,
                )),
                ..Default::default()
            })
        }
        "assistant/message" => {
            let data = v.get("data")?;
            let ended_at = v.get("time").and_then(|t| t.as_i64())?;
            let turn = data.get("turn").and_then(|t| t.as_i64())?;
            let step = data.get("step").and_then(|t| t.as_i64())?;
            // A completed message may only carry usage in its last usage chunk.
            let usage = data.get("usage").filter(|v| v.is_object()).or_else(|| {
                data.get("stream")?.as_array()?.iter().rev().find_map(|item| {
                    let chunk = item.get("chunk")?;
                    if chunk.get("type")?.as_str()? != "usage" { return None; }
                    chunk.get("usage")
                })
            })?;
            let uncached = usage.get("inputTokens").and_then(|t| t.as_i64()).unwrap_or(0);
            let output = usage
                .get("outputTokens")
                .and_then(|t| t.as_i64())
                .unwrap_or(0);
            let cache_read = usage
                .get("cacheReadTokens")
                .and_then(|t| t.as_i64())
                .unwrap_or(0);
            let cache_write = usage
                .get("cacheWriteTokens")
                .and_then(|t| t.as_i64())
                .unwrap_or(0);
            let reasoning = usage.get("reasoningTokens").and_then(|v| v.as_i64())
                .filter(|n| *n >= 0 && *n <= output).unwrap_or(0);
            // Missing cache buckets can leave a gap in provider-reported input.
            // Preserve the exact prompt without attributing that gap to a cache.
            let mut input = uncached + cache_read;
            if usage.get("cacheReadTokens").and_then(|v| v.as_i64()).is_none()
                || usage.get("cacheWriteTokens").and_then(|v| v.as_i64()).is_none()
            {
                if let Some(total) = usage.get("totalTokens").and_then(|v| v.as_i64()) {
                    input = input.max(total.saturating_sub(output).saturating_sub(cache_write));
                }
            }
            // 全零的占位行跳过（与 claude 导入同款防御）
            if input + output + cache_write <= 0 {
                return Some(ParsedLine::default());
            }
            // provider/model 在 message.source；缺失时留默认值，不阻断导入
            let source = data.get("message").and_then(|m| m.get("source"));
            let provider = source
                .and_then(|s| s.get("provider"))
                .and_then(|t| t.as_str())
                .unwrap_or("deepseek-account")
                .to_string();
            let model = source
                .and_then(|s| s.get("model"))
                .and_then(|t| t.as_str())
                .unwrap_or("")
                .to_string();
            let (first_chunk_at, last_chunk_at) = stream_bounds(data.get("stream"));
            Some(ParsedLine {
                steps: vec![StepRecord {
                    turn,
                    step,
                    ended_at,
                    provider,
                    model,
                    // 归一化：cost_for 口径要求 input 已含 cache_read
                    input_tokens: input,
                    output_tokens: output,
                    cache_read_tokens: cache_read,
                    cache_write_tokens: cache_write,
                    reasoning_tokens: reasoning,
                    first_chunk_at,
                    last_chunk_at,
                }],
                ..Default::default()
            })
        }
        _ => Some(ParsedLine::default()),
    }
}

// ============================================================
// 多帧 zstd
// ============================================================

/// 按 magic 把多帧串联的 zstd 字节流切分为各帧的区间 [start, end)。
///
/// zstd 帧以 `28 B5 2F FD` 开头（skippable 帧另有一套 magic，DSH 未使用，故
/// 这里只认标准 magic）。刻意不解析帧头长度：按 magic 切分已在真实文件上验证过
/// （本机样本 825/825 帧切分正确）。
pub(crate) fn split_zstd_frames(buf: &[u8]) -> Vec<(usize, usize)> {
    let mut starts = Vec::new();
    if buf.len() < ZSTD_MAGIC.len() {
        return Vec::new();
    }
    for i in 0..=(buf.len() - ZSTD_MAGIC.len()) {
        if buf[i..i + ZSTD_MAGIC.len()] == ZSTD_MAGIC {
            starts.push(i);
        }
    }
    starts
        .iter()
        .enumerate()
        .map(|(k, &s)| (s, starts.get(k + 1).copied().unwrap_or(buf.len())))
        .collect()
}

/// 解压「以完整帧结尾」的字节前缀，返回 (解出的所有 JSON 行, 已确定完整的字节数)。
///
/// **一帧不一定只有一行**：实测本机会话日志 1342 帧中有 697 帧含多行（合计
/// 2114 行），早期只抽样看前几帧得出的「一帧一行」结论是错的 —— 若按帧当行，
/// 多行帧里的多个 JSON 会被粘成一段而整体解析失败（表现为 assistant/message
/// 一条都取不到）。故这里统一按换行切分，行内空白行丢弃。
///
/// 末尾帧若解压失败（DSH 正在写入 → 帧不完整），该帧被丢弃且**不计入已消费
/// 字节**（由调用方据返回的 `consumed` 决定进度），下次追加后重读，
/// 避免永久丢数据。
pub(crate) fn decode_frames(buf: &[u8]) -> (Vec<String>, usize) {
    let frames = split_zstd_frames(buf);
    let mut out = Vec::new();
    let mut consumed = 0usize;
    for &(start, end) in frames.iter() {
        let Ok(mut dec) = ruzstd::decoding::StreamingDecoder::new(&buf[start..end]) else {
            consumed = start;
            return (out, consumed);
        };
        let mut text = String::new();
        use std::io::Read;
        match dec.read_to_string(&mut text) {
            Ok(_) => {
                for line in text.split('\n') {
                    let line = line.trim_end_matches('\r').trim();
                    if !line.is_empty() {
                        out.push(line.to_string());
                    }
                }
                consumed = end;
            }
            Err(_) => {
                // 该帧不完整：不推进到它的结尾，停在这里
                consumed = start;
                return (out, consumed);
            }
        }
    }
    (out, consumed)
}

// ============================================================
// 会话投影快照（projcache）：cwd 兜底 + 生成中判定
// ============================================================
//
// 该缓存是**节流写**的（5s / 每 200 事件），只服务这两个旁路信号；累计用量
// 与逐模型明细一律以事件日志为准（见模块头）。

/// 生成中新鲜度上限（毫秒）：与 kimi 的 `GENERATING_FRESH_MS` 同量级。
/// 必要性见 `generating_from_projection`。
const GENERATING_FRESH_MS: i64 = 10 * 60 * 1000;

/// 读并校验指定路径的投影快照 → (快照, 文件修改时刻毫秒)。只认 unit version 7
/// + `identity.formatVersion == 4`，其余一律放弃（DSH 升级换格式时宁可少一个
/// cwd / 少一个状态信号，也不误解析）；半写状态解析失败返回 None（保守）。
///
/// mtime 是生成中判定的**新鲜度基准**：DSH 只在事件发生时改写该文件，
/// mtime 即"最后一次事件"的时刻（拿不到独立的轮起始时刻，见下）。
fn read_projection_at(path: &Path) -> Option<(Value, i64)> {
    let data = std::fs::read_to_string(path).ok()?;
    let mtime_ms = std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    let v: Value = serde_json::from_str(&data).ok()?;
    if v.get("version").and_then(|t| t.as_i64()) != Some(7) {
        return None;
    }
    if v.pointer("/record/identity/formatVersion")
        .and_then(|t| t.as_i64())
        != Some(4)
    {
        return None;
    }
    Some((v, mtime_ms))
}

/// 按会话 id 读投影快照。会话 id 只允许文件名安全字符集（字母数字 + `-` +
/// `_`，实测形态即 `session-<uuid>` / `<uuid>`），避免拼出目录外路径。
pub(crate) fn read_projection(session_id: &str) -> Option<(Value, i64)> {
    if session_id.is_empty()
        || !session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    read_projection_at(&projcache_dir().join(format!("{session_id}.json")))
}

/// 由投影快照判「生成中」（纯函数，单测直接喂快照 + mtime）：
/// `turnBoundary.val.openTurnStartSeq` 非空 = **当前轮未结束**，这正是 ZCode 侧
/// `generating` 的同义口径（"最新一轮未完成"），也保证了同一悬浮窗里各 agent 的
/// 状态点含义一致。
///
/// **为什么不用 `sessionStats.openStep`**（本机实测，2026-10）：openStep 只在
/// LLM 调用期间非空，工具执行期间恒为空（cargo test 这类长工具跑的时候
/// `openStep = null` 而 `openTurnStartSeq` 仍非空），按 step 判定会让状态点在
/// 每个 step 边界闪成"空闲"；轮级判定跨 step 稳定，且与本项目既有的"轮未完成"
/// 语义一致。
///
/// **新鲜度上限是必须的**：进程被强杀时该轮永远停在未结束——本机三例被崩溃
/// 带走的子代理会话（`openTurnStartSeq = 5`、投影 mtime 停在崩溃时刻）两小时后
/// 依然如此，没有该上限就会把僵尸轮一直显示成"生成中"。取 10 分钟（与 kimi
/// 同量级）：代价是"真实但超长的轮"（含长工具调用——实测事件间隔可达 40s+，
/// 且无法从快照里拿到轮起始时刻，只能用文件 mtime）超过 10 分钟时会被判空闲，
/// 方向保守：宁可少报生成中，也不谎报。
fn generating_from_projection(v: &Value, mtime_ms: i64, now_ms: i64) -> bool {
    let turn_open = v
        .pointer("/record/rows/turnBoundary/val/openTurnStartSeq")
        .is_some_and(|seq| !seq.is_null());
    turn_open && mtime_ms > 0 && now_ms.saturating_sub(mtime_ms) <= GENERATING_FRESH_MS
}

/// 会话是否正在生成（读盘版；文件缺失/格式不符/半写一律按空闲）。
fn session_generating(session_id: &str, now_ms: i64) -> bool {
    read_projection(session_id)
        .is_some_and(|(v, mtime_ms)| generating_from_projection(&v, mtime_ms, now_ms))
}

/// 从投影快照取 cwd（兜底用）：事件日志 header 缺失 cwd 时才读。
fn project_cwd_fallback(session_id: &str) -> Option<(String, i64)> {
    let (v, _mtime_ms) = read_projection(session_id)?;
    let identity = v.pointer("/record/identity")?;
    let cwd = identity
        .get("cwd")
        .and_then(|t| t.as_str())
        .map(str::trim)
        .filter(|c| !c.is_empty())?
        .to_string();
    let created_at = identity
        .get("createdAt")
        .and_then(|t| t.as_i64())
        .unwrap_or(0);
    Some((cwd, created_at))
}

// ============================================================
// 增量导入
// ============================================================

static IMPORT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static LAST_IMPORT_AT: OnceLock<Mutex<Option<std::time::Instant>>> = OnceLock::new();

fn import_lock() -> &'static Mutex<()> {
    IMPORT_LOCK.get_or_init(|| Mutex::new(()))
}

fn last_import_at() -> &'static Mutex<Option<std::time::Instant>> {
    LAST_IMPORT_AT.get_or_init(|| Mutex::new(None))
}

/// 增量导入（查询入口用，5 秒节流；失败也计入窗口避免重试风暴）。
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

/// 收集 `sessions/<projectKey>/<sessionId>/session.v4.jsonl.zstd`。
/// 层级固定两层，防御性下钻 3 层；只认 `.zstd` 后缀。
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
        } else if path
            .file_name()
            .map(|n| n.to_string_lossy().ends_with(".zstd"))
            .unwrap_or(false)
        {
            out.push(path);
        }
    }
}

/// 增量导入（不节流）：逐会话日志按字节偏移续读新增帧并入库。
/// 单个文件失败只记日志跳过，不阻断其他文件。
pub fn import_incremental_force() -> Result<(), String> {
    let _guard = import_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let root = sessions_root_path();
    if !root.is_dir() {
        // 未安装 DSH：不是错误，静默返回（tab 由 presence 决定不出现）
        return Ok(());
    }
    let mut conn = open_dsh_db()?;

    // Older imports discarded cacheWriteTokens. Replay existing logs once,
    // keeping row IDs stable via the original (session, turn, step) keys.
    if conn.query_row("PRAGMA user_version", [], |r| r.get::<_,i64>(0))
        .map_err(|e| e.to_string())? < 2 {
        let tx=conn.transaction().map_err(|e| e.to_string())?;
        tx.execute_batch("UPDATE file_progress SET offset=0; PRAGMA user_version=2;")
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    }

    let mut progress: HashMap<String, u64> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, offset FROM file_progress")
            .map_err(|e| format!("读取 DSH 导入进度失败: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(|e| format!("读取 DSH 导入进度失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取 DSH 导入进度失败: {e}"))?;
        for (p, off) in rows {
            progress.insert(p, off.max(0) as u64);
        }
    }

    let mut files = Vec::new();
    collect_session_files(&root, 3, &mut files);
    files.sort();

    for path in &files {
        let key = path.to_string_lossy().to_string();
        let known = progress.get(&key).copied();
        if let Err(e) = import_one_file(&mut conn, path, known) {
            eprintln!("[agenthud-dsh] 导入 {} 失败（下次重试）: {e}", path.display());
        }
    }
    Ok(())
}

/// 导入单个会话日志：从 `known_offset` 起读取新增字节，逐帧解压逐行解析入库。
///
/// 与 claude.rs 的差异：claude 是逐行 jsonl（末尾半行留待下次），DSH 是
/// **多帧 zstd**——一个 frame 就是一条完整 JSON 行，故进度以「完整解压成功的
/// 帧边界」为准，不完整的末帧不推进进度。
fn import_one_file(
    conn: &mut Connection,
    path: &Path,
    known: Option<u64>,
) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).map_err(|e| format!("打开会话日志失败: {e}"))?;
    let size = file
        .metadata()
        .map_err(|e| format!("读取会话日志元信息失败: {e}"))?
        .len();
    // 文件变短（被重写/轮转）→ 从头重解析，UNIQUE 键保证幂等
    let mut offset = match known {
        Some(off) if off <= size => off,
        _ => 0,
    };
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("定位会话日志失败: {e}"))?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)
        .map_err(|e| format!("读取会话日志失败: {e}"))?;

    let session_dir_name = path
        .parent()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();

    let (lines, consumed) = decode_frames(&buf);
    if lines.is_empty() && consumed == 0 {
        return Ok(()); // 无可解析内容（可能只追加了不完整帧）
    }

    let now = crate::provider_quota::now_ms();
    let tx = conn
        .transaction()
        .map_err(|e| format!("开启 DSH 导入事务失败: {e}"))?;

    // 会话元信息：优先事件日志 header；缺失时用 projcache 兜底
    let mut meta: Option<SessionMeta> = None;
    // step/start 的起始时刻，供同 (turn,step) 的 assistant/message 算 TTFT。
    // DSH 保证 step/start 先于该 step 的 assistant/message 落盘，故单遍扫描即可。
    let mut step_starts: HashMap<(i64, i64), i64> = HashMap::new();
    let mut raw_steps: Vec<StepRecord> = Vec::new();

    for line in &lines {
        let Some(parsed) = parse_line(line) else {
            continue;
        };
        if let Some(s) = parsed.session {
            if meta.is_none() {
                meta = Some(s);
            }
        }
        if let Some((turn, step, at)) = parsed.step_start {
            step_starts.insert((turn, step), at);
        }
        raw_steps.extend(parsed.steps);
    }

    let session_id = meta
        .as_ref()
        .map(|m| m.id.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| session_dir_name.clone());

    let mut cwd = meta.as_ref().and_then(|m| m.cwd.clone());
    let delegation_depth = meta.as_ref().map(|m| m.delegation_depth).unwrap_or(0);
    // 兜底：事件日志 header 未给 cwd 时读投影快照（只取 cwd，不取别的字段——
    // 快照是滞后缓存，用量绝不从这里取）
    if cwd.is_none() {
        if let Some((fb_cwd, _)) = project_cwd_fallback(&session_id) {
            cwd = Some(fb_cwd);
        }
    }

    let project_key = cwd.as_deref().and_then(crate::projects::normalize_cwd);

    // 逐 step 归一化后写库
    for r in &raw_steps {
        let step_started = step_starts.get(&(r.turn, r.step)).copied();
        let (duration_ms, ttft_ms) =
            derive_timing(r.first_chunk_at, r.last_chunk_at, step_started, r.ended_at);
        let computed_total = r.input_tokens + r.output_tokens + r.cache_write_tokens;
        let dedupe_key = format!("{session_id}:{}:{}", r.turn, r.step);
        tx.execute(
            "INSERT INTO model_usage
                (session_id, dedupe_key, started_at, model_id, provider_id,
                 input_tokens, output_tokens, cache_read_input_tokens,
                 cache_creation_input_tokens, reasoning_tokens, computed_total_tokens,
                 duration_ms, time_to_first_token_ms, updated_at, cwd, project_key,
                 delegation_depth)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?16, ?17, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
             ON CONFLICT(dedupe_key) DO UPDATE SET
                started_at = excluded.started_at,
                model_id = excluded.model_id,
                provider_id = excluded.provider_id,
                input_tokens = excluded.input_tokens,
                output_tokens = excluded.output_tokens,
                cache_read_input_tokens = excluded.cache_read_input_tokens,
                cache_creation_input_tokens = excluded.cache_creation_input_tokens,
                reasoning_tokens = excluded.reasoning_tokens,
                computed_total_tokens = excluded.computed_total_tokens,
                duration_ms = excluded.duration_ms,
                time_to_first_token_ms = excluded.time_to_first_token_ms,
                updated_at = ?12",
            rusqlite::params![
                session_id,
                dedupe_key,
                r.ended_at,
                r.model,
                r.provider,
                r.input_tokens,
                r.output_tokens,
                r.cache_read_tokens,
                computed_total,
                duration_ms,
                ttft_ms,
                now,
                cwd,
                project_key,
                delegation_depth,
                r.cache_write_tokens,
                r.reasoning_tokens,
            ],
        )
        .map_err(|e| format!("写入 DSH 用量记录失败: {e}"))?;
    }

    // 进度：只记录「所有解压成功的帧」已消费的字节数
    let key = path.to_string_lossy().to_string();
    offset += consumed as u64;
    tx.execute(
        "INSERT INTO file_progress (path, offset, size) VALUES (?1, ?2, ?3)
         ON CONFLICT(path) DO UPDATE SET offset = ?2, size = ?3",
        rusqlite::params![key, offset as i64, size as i64],
    )
    .map_err(|e| format!("记录 DSH 导入进度失败: {e}"))?;
    tx.commit()
        .map_err(|e| format!("提交 DSH 导入事务失败: {e}"))?;
    Ok(())
}

// ============================================================
// 查询（与 claude.rs 同名同构，查 dsh.sqlite；查询前先增量导入）
// ============================================================

/// 查询 [from_ms, to_ms) 内的统计。
///
/// 与 claude 的关键差异：**传 `has_ttft = true`** —— 本库有
/// `time_to_first_token_ms` 列，`db::speed_agg_columns` 会用
/// 「总耗时 − TTFT」当真生成窗口算 t/s，而不是把首字等待也算进速度。
/// 因此速度质量标 `Generation`（前端不带 ≈ 前缀），与 claude 的
/// `RequestAverage` 区分开。
pub fn query_stats(from_ms: i64, to_ms: i64) -> Result<db::Stats, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    let speed = db::speed_agg_columns(
        db::has_column(&conn, "model_usage", "duration_ms"),
        db::has_column(&conn, "model_usage", "time_to_first_token_ms"),
    );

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
        .map_err(|e| format!("查询 DSH 整体统计失败: {e}"))?;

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
        .map_err(|e| format!("准备 DSH 模型分组查询失败: {e}"))?;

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
        .map_err(|e| format!("读取 DSH 模型分组失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 DSH 模型分组失败: {e}"))?;

    // 速度质量：生成窗口取自 stream 首末 chunk（真生成区间），非请求总耗时
    if overall.speed.avg_tps.is_some() {
        overall.speed.speed_quality = Some(crate::token_speed::SpeedQuality::Generation);
    }
    for model in &mut by_model {
        if model.speed.avg_tps.is_some() {
            model.speed.speed_quality = Some(crate::token_speed::SpeedQuality::Generation);
        }
    }

    db::fill_duration_metrics(&conn, "dsh", from_ms, to_ms, &mut overall, &mut by_model)?;

    let (earliest_ms, latest_ms): (Option<i64>, Option<i64>) = conn
        .query_row(
            "SELECT MIN(started_at), MAX(started_at) FROM model_usage",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| format!("查询 DSH 时间范围失败: {e}"))?;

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

const MAX_TREND_BUCKETS: usize = 5_000;

/// 查询 [from_ms, to_ms) 内的分桶统计；bucket 为 "hour" 或 "day"。
///
/// **桶数上限**：本函数按桶逐个查询，桶数由时间跨度决定。若调用方传入
/// `to_ms = i64::MAX`（冒烟测试/异常调用），按天迭代会是 1 亿+ 次而实际卡死
/// —— 故设上限 `MAX_TREND_BUCKETS`：超出即截断到该数量的桶（正常 UI 范围
/// 最多 30 天/24 小时，远达不到上限，行为不变）。
pub fn query_trend(
    from_ms: i64,
    to_ms: i64,
    bucket: &str,
) -> Result<Vec<db::TrendBucketRaw>, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT
                model_id,
                provider_id,
                COUNT(*),
                COALESCE(SUM(input_tokens),0),
                COALESCE(SUM(output_tokens),0),
                COALESCE(SUM(cache_read_input_tokens),0),
                COALESCE(SUM(computed_total_tokens),0)
             FROM model_usage
             WHERE started_at >= ?1 AND started_at < ?2
             GROUP BY provider_id, model_id",
        )
        .map_err(|e| format!("准备 DSH 趋势查询失败: {e}"))?;

    let mut out: Vec<db::TrendBucketRaw> = Vec::new();
    for range in db::TrendRanges::new(
        from_ms,
        to_ms,
        bucket,
        false,
        Some(MAX_TREND_BUCKETS),
    ) {
        let by_model: Vec<db::BucketModelStat> = stmt
            .query_map(rusqlite::params![range.query_from, range.query_to], |row| {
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
            .map_err(|e| format!("读取 DSH 趋势统计失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取 DSH 趋势统计失败: {e}"))?;

        let total_tokens = by_model.iter().map(|m| m.total_tokens).sum();
        let requests = by_model.iter().map(|m| m.requests).sum();
        out.push(db::TrendBucketRaw {
            label: db::bucket_label(range.start_ms, bucket),
            by_model,
            total_tokens,
            requests,
        });
    }
    Ok(out)
}

/// HUD 24h 专用：复用 db 共享 SQL 的精确 [from, to) 小时裁剪。
pub(crate) fn query_hud_hour_trend(
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<db::TrendBucketRaw>, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    db::query_hud_hour_trend_at(&conn, from_ms, to_ms, Some(MAX_TREND_BUCKETS))
}

/// 列出出现过的所有 (provider_id, model_id)，供价格配置用。
pub fn list_models() -> Result<Vec<db::ModelInfo>, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT provider_id, model_id
             FROM model_usage
             ORDER BY model_id",
        )
        .map_err(|e| format!("准备 DSH 模型列表查询失败: {e}"))?;
    let models = stmt
        .query_map([], |row| {
            Ok(db::ModelInfo {
                provider_id: row.get(0)?,
                model_id: row.get(1)?,
            })
        })
        .map_err(|e| format!("读取 DSH 模型列表失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 DSH 模型列表失败: {e}"))?;
    Ok(models)
}

/// 按指定周期聚合 Token（对比页需要真实 [reset_at, end_at) 边界）。
pub fn query_period_buckets(periods: &[(i64, i64)]) -> Result<Vec<db::PeriodBucket>, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT COALESCE(SUM(computed_total_tokens),0), COUNT(*)
             FROM model_usage
             WHERE started_at >= ?1 AND started_at < ?2",
        )
        .map_err(|e| format!("准备 DSH 周期聚合查询失败: {e}"))?;
    let mut out = Vec::with_capacity(periods.len());
    for &(reset_at, end_at) in periods {
        let (total_tokens, requests): (i64, i64) = stmt
            .query_row(rusqlite::params![reset_at, end_at], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .map_err(|e| format!("查询 DSH 周期聚合失败: {e}"))?;
        out.push(db::PeriodBucket {
            reset_at,
            end_at,
            total_tokens,
            requests,
        });
    }
    Ok(out)
}

/// 查询 id > since 的明细记录（同步增量上传用）。
/// source 固定 "dsh"，local_rowid = 自增 id；带上 proto 5 的会话/项目维度。
/// proto 8：附带耗时/首字（本库两列均为源数据真实值）。
pub fn query_since(since: i64, limit: usize) -> Result<Vec<db::UsageRow>, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    // proto 8：耗时/首字按列存在性带出（真实值 > 0 才给，无列恒 None；
    // 本库无事件时刻列，查询/同步层不做时间戳差相减，只转发导入时落库
    // 的源数据值——两列均为源数据真实值；口径与 db::query_since 一致）
    let (duration, ttft) = db::speed_columns(&conn);
    let sql = format!(
        "SELECT id, started_at, model_id, provider_id,
                input_tokens, output_tokens, cache_read_input_tokens,
                cache_creation_input_tokens, reasoning_tokens, computed_total_tokens,
                session_id, project_key, cwd, {duration}, {ttft}
         FROM model_usage
         WHERE id > ?1
         ORDER BY id ASC
         LIMIT ?2"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("准备 DSH 明细查询失败: {e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![since, limit as i64], |row| {
            Ok(db::UsageRow {
                service_tier: None,
                speed_evidence: None,
                local_rowid: row.get(0)?,
                started_at: row.get(1)?,
                model_id: row.get(2)?,
                provider_id: row.get(3)?,
                input_tokens: row.get(4)?,
                output_tokens: row.get(5)?,
                cache_read_input_tokens: row.get(6)?,
                cache_creation_input_tokens: row.get(7)?,
                reasoning_tokens: row.get(8)?,
                computed_total_tokens: row.get(9)?,
                source: "dsh".to_string(),
                session_id: row.get(10)?,
                project_key: row.get(11)?,
                project_display: row.get(12)?,
                duration_ms: row.get(13)?,
                time_to_first_token_ms: row.get(14)?,
                // DSH 库无状态扩展列：proto 10 字段填空值，不改本来源 SQL
                status: None,
                error_code: None,
                retry_count: 0,
                timing_estimated: None,
            })
        })
        .map_err(|e| format!("读取 DSH 明细失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 DSH 明细失败: {e}"))?;
    Ok(rows)
}

/// 查询修订行（updated_at > since_ts，同步补传用）。
///
/// 为什么 DSH 也需要修订通道：我们以**事件日志**为准，但一个 step 的
/// `assistant/message` 可能先以较小值落盘（DSH 侧尚未写全）之后再被同键
/// `ON CONFLICT` 覆盖为终值 —— 行 id 不变，普通 `id > 游标` 查询永远选不出它，
/// 服务端会一直保留旧小值。本查询按修订时间选出这些行，上传后由服务端
/// 以「总量更大者胜」的 upsert 覆盖修正（见 server/db.py）。
/// after_id 分页：按 id 升序、只取 id > after_id 的行，调用方逐批推进。
pub fn query_revised_since(
    since_ts: i64,
    after_id: i64,
    limit: usize,
) -> Result<Vec<db::UsageRow>, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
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
                session_id, project_key, cwd, {duration}, {ttft}
         FROM model_usage
         WHERE updated_at > ?1 AND id > ?2
         ORDER BY id ASC
         LIMIT ?3"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("准备 DSH 修订查询失败: {e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![since_ts, after_id, limit as i64], |row| {
            Ok(db::UsageRow {
                service_tier: None,
                speed_evidence: None,
                local_rowid: row.get(0)?,
                started_at: row.get(1)?,
                model_id: row.get(2)?,
                provider_id: row.get(3)?,
                input_tokens: row.get(4)?,
                output_tokens: row.get(5)?,
                cache_read_input_tokens: row.get(6)?,
                cache_creation_input_tokens: row.get(7)?,
                reasoning_tokens: row.get(8)?,
                computed_total_tokens: row.get(9)?,
                source: "dsh".to_string(),
                session_id: row.get(10)?,
                project_key: row.get(11)?,
                project_display: row.get(12)?,
                duration_ms: row.get(13)?,
                time_to_first_token_ms: row.get(14)?,
                // DSH 库无状态扩展列：proto 10 字段填空值，不改本来源 SQL
                status: None,
                error_code: None,
                retry_count: 0,
                timing_estimated: None,
            })
        })
        .map_err(|e| format!("读取 DSH 修订行失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 DSH 修订行失败: {e}"))?;
    Ok(rows)
}

/// 会话悬浮窗（session_hud）用：查询活跃窗口内的会话行。
///
/// 口径与 claude::query_window_sessions 一致（内层按 started_at 索引取窗口内
/// 最近 N 笔的会话，成本硬上限；外层对命中会话做全生命周期聚合），差异在于
/// **本模块多出真生成速度原料与 TTFT**：
/// - `gen_out_tokens` / `gen_ms`：`duration_ms > 0` 且 `output_tokens > 0` 行的
///   Σoutput 与 Σduration（分子分母同范围）→ session_hud 侧标 Generation；
/// - `ttft_ms`：最新一条有 TTFT 的 step 值；
/// - `generating`：读**会话投影缓存**的 `turnBoundary.val.openTurnStartSeq`
///   （非空 = 当前轮未结束，工具执行期间也非空），带 10 分钟新鲜度保护——事件
///   日志里没有"运行中"标记，要推断它必须解压整个文件读到末尾，成本与 2 秒
///   一拍的悬浮窗不成比例，而投影缓存是 DSH 自己维护的小 JSON。见
///   `generating_from_projection`。
///
/// 注意 `input_tokens` 在本库**已含** cache_read（见模块头计费口径），
/// 故非缓存输入 = input_tokens − cache_read_input_tokens。
pub fn query_window_sessions(
    window_start_ms: i64,
    limit: usize,
) -> Result<crate::session_hud::AgentWindowSessions, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    query_window_sessions_at(
        &conn,
        window_start_ms,
        limit,
        chrono::Utc::now().timestamp_millis(),
    )
}

/// query_window_sessions 的纯查询内核（连接注入版，供单元测试；now_ms 由
/// 调用方传入——生成中新鲜度判定依赖当前时刻，注入后判定可测）。
pub(crate) fn query_window_sessions_at(
    conn: &Connection,
    window_start_ms: i64,
    limit: usize,
    now_ms: i64,
) -> Result<crate::session_hud::AgentWindowSessions, String> {
    /// 内层候选行上限（与 claude 同量级：限制成本，不全表扫）。
    const WINDOW_SCAN_ROWS: i64 = 2000;

    let sql = "SELECT session_id,
            MAX(started_at),
            COALESCE(SUM(MAX(0, input_tokens - cache_read_input_tokens)), 0),
            COALESCE(SUM(output_tokens), 0),
            COALESCE(SUM(cache_read_input_tokens), 0),
            COUNT(*),
            GROUP_CONCAT(DISTINCT model_id),
            (SELECT m2.cwd FROM model_usage m2
              WHERE m2.session_id = model_usage.session_id
                AND m2.cwd IS NOT NULL AND m2.cwd != ''
              ORDER BY m2.started_at DESC LIMIT 1),
            COALESCE(SUM(CASE WHEN duration_ms BETWEEN 200 AND 3600000 AND output_tokens > 0 THEN output_tokens ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN duration_ms BETWEEN 200 AND 3600000 AND output_tokens > 0 THEN duration_ms ELSE 0.0 END), 0.0),
            (SELECT CAST(ROUND(m3.time_to_first_token_ms) AS INTEGER)
               FROM model_usage m3
              WHERE m3.session_id = model_usage.session_id
                AND m3.time_to_first_token_ms IS NOT NULL
              ORDER BY m3.started_at DESC LIMIT 1)
         FROM model_usage
         WHERE session_id IN (
            SELECT session_id FROM model_usage
             WHERE started_at >= ?1 ORDER BY started_at DESC LIMIT ?2
         )
         GROUP BY session_id
         ORDER BY 2 DESC
         LIMIT ?3";
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("准备 DSH 会话窗口查询失败: {e}"))?;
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
                    speed_out_tokens: row.get(8)?,
                    speed_ms: row.get(9)?,
                    // 生成中先填 false，下方由会话投影（当前轮是否结束）回填
                    generating: false,
                    ttft_ms: row.get(10)?,
                    gen_out_tokens: row.get(8)?,
                    gen_ms: row.get(9)?,
                })
            },
        )
        .map_err(|e| format!("读取 DSH 会话窗口失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 DSH 会话窗口失败: {e}"))?;
    let total_active: usize = conn
        .query_row(
            "SELECT COUNT(DISTINCT session_id) FROM model_usage WHERE started_at >= ?1",
            [window_start_ms],
            |row| row.get::<_, i64>(0),
        )
        .map(|n| n.max(0) as usize)
        .map_err(|e| format!("统计 DSH 活跃会话数失败: {e}"))?;
    // 生成中：逐会话读投影缓存（实测每个约 30KB，HUD 2 秒一拍 × ≤3 个会话，
    // 成本可忽略）；文件缺失/半写/格式变化一律保守判空闲，不臆造状态
    for s in &mut sessions {
        s.generating = session_generating(&s.session_id, now_ms);
    }
    Ok(crate::session_hud::AgentWindowSessions {
        total_active,
        sessions,
    })
}

/// 会话悬浮窗模型速度区：窗口内按模型的速度摘要。
///
/// 口径 = **真生成窗口**（本库 `duration_ms` 就是 stream 首末 chunk 之差，
/// 见模块头速度口径），聚合本身复用各来源派生库通用的
/// `session_hud::collect_derived_model_speeds`。
pub fn query_window_model_speeds(
    window_start_ms: i64,
    limit: usize,
) -> Result<Vec<crate::session_hud::HudModelSpeed>, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    crate::session_hud::collect_derived_model_speeds(
        &conn,
        window_start_ms,
        limit,
        crate::local_agents::DSH,
        crate::token_speed::SpeedQuality::Generation,
    )
}

/// 按项目 × 模型聚合 [from_ms, to_ms) 的用量（SQL 侧 GROUP BY，不逐行加载）。
/// project_key 为 NULL/空串（未回填或无 cwd）归入 unknown 哨兵键。
pub fn query_project_model_rows(
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<crate::projects::ProjectModelRow>, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT COALESCE(NULLIF(project_key, ''), ?1),
                    model_id,
                    COUNT(*),
                    COALESCE(SUM(input_tokens),0),
                    COALESCE(SUM(output_tokens),0),
                    COALESCE(SUM(cache_read_input_tokens),0),
                    COALESCE(SUM(computed_total_tokens),0)
             FROM model_usage
             WHERE started_at >= ?2 AND started_at < ?3
             GROUP BY 1, 2",
        )
        .map_err(|e| format!("准备 DSH 项目聚合查询失败: {e}"))?;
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
        .map_err(|e| format!("读取 DSH 项目聚合失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 DSH 项目聚合失败: {e}"))?;
    Ok(rows)
}

/// 按项目统计 [from_ms, to_ms) 内的会话数（COUNT(DISTINCT session_id)）。
pub fn query_project_session_counts(
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<(String, i64)>, String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT COALESCE(NULLIF(project_key, ''), ?1), COUNT(DISTINCT session_id)
             FROM model_usage
             WHERE started_at >= ?2 AND started_at < ?3
             GROUP BY 1",
        )
        .map_err(|e| format!("准备 DSH 项目会话统计失败: {e}"))?;
    let rows = stmt
        .query_map(
            rusqlite::params![crate::projects::UNKNOWN_PROJECT, from_ms, to_ms],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| format!("读取 DSH 项目会话统计失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 DSH 项目会话统计失败: {e}"))?;
    Ok(rows)
}

/// 项目键 → 原始形态 cwd（保留大小写，取字典序最小者做代表）。
pub fn query_project_display_paths() -> Result<Vec<(String, String)>, String> {
    let conn = open_dsh_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT project_key, MIN(cwd)
             FROM model_usage
             WHERE project_key IS NOT NULL AND project_key != ?1
               AND cwd IS NOT NULL AND cwd != ''
             GROUP BY project_key",
        )
        .map_err(|e| format!("准备 DSH 项目路径查询失败: {e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![crate::projects::UNKNOWN_PROJECT], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .map_err(|e| format!("读取 DSH 项目路径失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 DSH 项目路径失败: {e}"))?;
    Ok(rows)
}

/// 分页查询指定项目的会话明细（按会话最后活跃时间降序）。
/// 返回 (匹配会话总数, 按会话 × 模型聚合的行)；offset/limit 作用在会话粒度。
/// project_key 传 UNKNOWN_PROJECT 时匹配 NULL/空串/哨兵的会话。
/// 与 claude 的差异：本库有 `time_to_first_token_ms`，故传 `has_ttft = true`，
/// 会话级速度与 TTFT 均为真生成口径。
pub fn query_project_sessions(
    project_key: &str,
    from_ms: i64,
    to_ms: i64,
    offset: u32,
    limit: u32,
) -> Result<(u32, Vec<crate::projects::ProjectSessionModelRow>), String> {
    import_incremental()?;
    let conn = open_dsh_db()?;
    let total: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM (
                SELECT DISTINCT session_id
                FROM model_usage
                WHERE started_at >= ?1 AND started_at < ?2
                  AND COALESCE(NULLIF(project_key, ''), ?3) = ?4
            )",
            rusqlite::params![from_ms, to_ms, crate::projects::UNKNOWN_PROJECT, project_key],
            |row| row.get(0),
        )
        .map_err(|e| format!("查询 DSH 项目会话总数失败: {e}"))?;

    let speed = db::session_speed_agg_columns(
        db::has_column(&conn, "model_usage", "duration_ms"),
        db::has_column(&conn, "model_usage", "time_to_first_token_ms"),
    );
    let mut stmt = conn
        .prepare(&format!(
            "SELECT session_id, model_id,
                    MIN(started_at), MAX(started_at), COUNT(*),
                    COALESCE(SUM(input_tokens),0),
                    COALESCE(SUM(output_tokens),0),
                    COALESCE(SUM(cache_read_input_tokens),0),
                    COALESCE(SUM(cache_creation_input_tokens),0)
                    {speed}
             FROM model_usage
             WHERE started_at >= ?1 AND started_at < ?2
               AND COALESCE(NULLIF(project_key, ''), ?3) = ?4
               AND session_id IN (
                   SELECT session_id FROM (
                       SELECT session_id
                       FROM model_usage
                       WHERE started_at >= ?1 AND started_at < ?2
                         AND COALESCE(NULLIF(project_key, ''), ?3) = ?4
                       GROUP BY session_id
                       ORDER BY MAX(started_at) DESC
                       LIMIT ?5 OFFSET ?6
                   )
               )
             GROUP BY session_id, model_id"
        ))
        .map_err(|e| format!("准备 DSH 项目会话查询失败: {e}"))?;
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
                    // session_speed_agg_columns 的 4 列：Σtps、COUNT(tps)、Σttft、COUNT(ttft)
                    tps_sum: row.get(9)?,
                    tps_count: row.get(10)?,
                    ttft_sum: row.get(11)?,
                    ttft_count: row.get(12)?,
                    // 生成口径原料由 zcode 的行级采样提供，DSH 走 tps_sum 通道
                    gen_out: None,
                    gen_ms: None,
                    gen_count: 0,
                })
            },
        )
        .map_err(|e| format!("读取 DSH 项目会话失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取 DSH 项目会话失败: {e}"))?;
    Ok((total.max(0) as u32, rows))
}

/// 库内最大自增 id（「待上传条数」展示用，与 claude/codex 同款）。
/// 不触发增量导入（只读游标口径，避免为一次计数做全量扫描）。
pub fn max_rowid() -> Result<i64, String> {
    let conn = open_dsh_db()?;
    let max: Option<i64> = conn
        .query_row("SELECT MAX(id) FROM model_usage", [], |row| row.get(0))
        .map_err(|e| format!("查询 DSH 最大 rowid 失败: {e}"))?;
    Ok(max.unwrap_or(0))
}

/// 诊断信息（设置页/排障用）。
#[derive(Debug, serde::Serialize)]
pub struct DshDebugInfo {
    pub sessions_dir: String,
    pub sessions_dir_exists: bool,
    /// 会话日志文件数
    pub session_files: u64,
    /// 导入库记录数
    pub imported_records: i64,
    /// 最新一条记录时间
    pub latest_record_ms: Option<i64>,
}

pub fn debug_info() -> Result<DshDebugInfo, String> {
    let dir = sessions_root_path();
    let mut files = Vec::new();
    if dir.is_dir() {
        collect_session_files(&dir, 3, &mut files);
    }
    let (imported_records, latest_record_ms) = match open_dsh_db() {
        Ok(conn) => {
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM model_usage", [], |row| row.get(0))
                .unwrap_or(0);
            let latest: Option<i64> = conn
                .query_row("SELECT MAX(started_at) FROM model_usage", [], |row| {
                    row.get(0)
                })
                .unwrap_or(None);
            (count, latest)
        }
        Err(_) => (0, None),
    };
    Ok(DshDebugInfo {
        sessions_dir: dir.display().to_string(),
        sessions_dir_exists: dir.is_dir(),
        session_files: files.len() as u64,
        imported_records,
        latest_record_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 平台 grant 解析：只认 deepseek-account-platform/default 记录，绝不取
    /// browser-session 的 secret；issuer 必须与 platform origin 匹配（允许尾斜杠）。
    #[test]
    fn parses_platform_grant_only_from_target_record() {
        const YAML: &str = r#"version: 1
records:
  client-connection/browser-session:
    kind: grant
    payload:
      version: 1
      secret: browser-session-secret-must-not-be-used
  deepseek-account-platform/device:
    kind: grant
    payload:
      id: device-id-only
  deepseek-account-platform/default:
    kind: grant
    payload:
      version: 1
      token: platform-grant-token-value
      issuer: https://platform.deepseek.com
"#;
        assert_eq!(
            parse_platform_grant(YAML).as_deref(),
            Some("platform-grant-token-value")
        );
        // 尾斜杠差异仍匹配
        let trailing = YAML.replace("https://platform.deepseek.com\n", "https://platform.deepseek.com/\n");
        assert_eq!(
            parse_platform_grant(&trailing).as_deref(),
            Some("platform-grant-token-value")
        );
        // issuer 不匹配 → None（即便 token 存在）
        let wrong = YAML.replace("issuer: https://platform.deepseek.com", "issuer: https://evil.example.com");
        assert!(parse_platform_grant(&wrong).is_none());
        // 目标记录里 token 为空 → None
        let empty = YAML.replace("token: platform-grant-token-value", "token: ''");
        assert!(parse_platform_grant(&empty).is_none());
        // 只有 browser-session、没有目标记录 → None（绝不回退到 secret）
        let no_target = r#"version: 1
records:
  client-connection/browser-session:
    kind: grant
    payload:
      secret: only-secret-here
"#;
        assert!(parse_platform_grant(no_target).is_none());
    }

    /// 0.3.0-rc.1 真机形状（token 已替换为同字符集的假值）：目标记录**不是**
    /// 最后一条——其后还有 `client-remote-connection/browser-session`，末尾还有
    /// 顶格 `refs:`。这正是本次事故的回归测试：旧状态机在这里会清空 token。
    const CREDENTIALS_030_RC1: &str = r#"version: 1
records:
  client-connection/browser-session:
    kind: grant
    payload:
      version: 1
      secret: browser-session-secret-must-not-be-used
  deepseek-account-platform/device:
    kind: grant
    payload:
      id: device-id-only
  deepseek-account-platform/default:
    kind: grant
    payload:
      version: 1
      token: FaKe+Tok/en0123456789abcdefghij
      issuer: https://platform.deepseek.com
  client-remote-connection/browser-session:
    kind: grant
    payload:
      version: 1
      secret: remote-browser-session-secret-must-not-be-used
refs: { OPENCODE_GO_API_KEY: oc_sk_decoy }
"#;

    /// 目标记录在中间 / 在末尾 / 后面追加任意新记录，解析结果都必须一致。
    #[test]
    fn parses_platform_grant_after_target_record_has_more_records() {
        assert_eq!(
            parse_platform_grant(CREDENTIALS_030_RC1).as_deref(),
            Some("FaKe+Tok/en0123456789abcdefghij")
        );
        // 记录顺序无关：目标记录在最前、且后面还有记录（含 browser-session）
        const TARGET_FIRST: &str = r#"version: 1
records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      token: FaKe+Tok/en0123456789abcdefghij
      issuer: https://platform.deepseek.com
  client-remote-connection/browser-session:
    kind: grant
    payload:
      secret: remote-browser-session-secret-must-not-be-used
refs: []
"#;
        assert_eq!(
            parse_platform_grant(TARGET_FIRST).as_deref(),
            Some("FaKe+Tok/en0123456789abcdefghij"),
            "目标记录位置变化不应影响解析结果"
        );
        // CRLF 行尾（Windows 上 DSH 重写文件可能带 \r\n）
        let crlf = CREDENTIALS_030_RC1.replace('\n', "\r\n");
        assert_eq!(
            parse_platform_grant(&crlf).as_deref(),
            Some("FaKe+Tok/en0123456789abcdefghij")
        );
        // 单引号 / 双引号包裹的 token 与 issuer
        for quoted in [
            "\"FaKe+Tok/en0123456789abcdefghij\"",
            "'FaKe+Tok/en0123456789abcdefghij'",
        ] {
            let text = CREDENTIALS_030_RC1.replace(
                "token: FaKe+Tok/en0123456789abcdefghij",
                &format!("token: {quoted}"),
            );
            assert_eq!(
                parse_platform_grant(&text).as_deref(),
                Some("FaKe+Tok/en0123456789abcdefghij"),
                "引号包裹的 token 应被正确剥离"
            );
        }
        let quoted_issuer = CREDENTIALS_030_RC1.replace(
            "issuer: https://platform.deepseek.com",
            "issuer: \"https://platform.deepseek.com/\"",
        );
        assert_eq!(
            parse_platform_grant(&quoted_issuer).as_deref(),
            Some("FaKe+Tok/en0123456789abcdefghij"),
            "带引号 + 尾斜杠的 issuer 仍应匹配 platform origin"
        );
    }

    /// 其它记录里的 `token:` 键（诱饵）绝不被取用：
    /// - 目标记录存在 → 取目标记录的 token，而不是同名记录 / 诱饵的；
    /// - 只有诱饵记录、没有目标记录 → None（绝不回退，尤其不取 secret）。
    #[test]
    fn ignores_token_keys_outside_target_record() {
        const WITH_DECOY: &str = r#"version: 1
records:
  client-remote-connection/browser-session:
    kind: grant
    payload:
      token: decoy-token-in-other-record
      issuer: https://platform.deepseek.com
  deepseek-account-platform/default:
    kind: grant
    payload:
      token: real-token-in-target
      issuer: https://platform.deepseek.com
"#;
        assert_eq!(
            parse_platform_grant(WITH_DECOY).as_deref(),
            Some("real-token-in-target")
        );

        const DECOY_ONLY: &str = r#"version: 1
records:
  client-remote-connection/browser-session:
    kind: grant
    payload:
      token: decoy-token-only
      issuer: https://platform.deepseek.com
"#;
        assert!(
            parse_platform_grant(DECOY_ONLY).is_none(),
            "没有目标记录时不得回退到其它记录的 token"
        );

        // 目标记录的 issuer 不匹配时同样不得回退到诱饵记录
        let wrong_issuer = WITH_DECOY.replace(
            "      token: real-token-in-target\n      issuer: https://platform.deepseek.com",
            "      token: real-token-in-target\n      issuer: https://evil.example.com",
        );
        assert!(parse_platform_grant(&wrong_issuer).is_none());
    }

    /// 行尾注释（YAML 允许）不得干扰「块起始」判定：目标记录键与 `payload:`
    /// 都带 `# 注释` 时仍必须解析出 token（未来 DSH 或用户手改都可能出现）。
    #[test]
    fn parses_platform_grant_with_trailing_comments() {
        const YAML: &str = r#"version: 1
records:
  client-connection/browser-session:  # 浏览器会话（不得取 secret）
    kind: grant
    payload:
      secret: browser-session-secret-must-not-be-used
  deepseek-account-platform/default:  # 平台账号
    kind: grant  # 授权
    payload:  # 凭据
      token: FaKe+Tok/en0123456789abcdefghij  # grant token
      issuer: https://platform.deepseek.com  # 发行方
  client-remote-connection/browser-session:
    kind: grant
    payload:
      secret: remote-browser-session-secret-must-not-be-used
refs: { OPENCODE_GO_API_KEY: oc_sk_decoy }
"#;
        assert_eq!(
            parse_platform_grant(YAML).as_deref(),
            Some("FaKe+Tok/en0123456789abcdefghij"),
            "记录键 / payload 带行尾注释时仍应解析出 token"
        );
    }

    /// 真机冒烟（只读、绝不打印 token）：本机 `.credentials.yaml` 含目标记录键时，
    /// 解析必须成功且非空——验收「0.3.0-rc.1 在目标记录后追加新记录后仍能取到
    /// 余额 token」。文件不存在 / 无目标记录时静默跳过（CI/他机不算失败）。
    #[test]
    fn real_credentials_file_parses_platform_grant() {
        let path = dsh_home_path().join(".credentials.yaml");
        let Ok(text) = std::fs::read_to_string(&path) else {
            eprintln!("[test] 本机无 .credentials.yaml，跳过");
            return;
        };
        if !text.contains(PLATFORM_GRANT_RECORD) {
            eprintln!("[test] 本机凭证文件无目标记录，跳过");
            return;
        }
        match parse_platform_grant(&text) {
            Some(token) => {
                assert!(!token.is_empty(), "解析出的 grant token 不应为空");
                eprintln!("[test] 真机凭证解析成功（token 长度 {}，不打印内容）", token.len());
            }
            None => panic!(
                "凭证文件含目标记录却解析不出 token（解析回归）：{}",
                path.display()
            ),
        }
    }

    /// 真实事件的 JSON 行（从本机 DSH 日志采样，形状与字段名均为实测）。
    const ASSISTANT_LINE: &str = r#"{"type":"assistant/message","seq":26,"time":1791820208130,"data":{"turn":1,"step":1,"message":{"role":"assistant","source":{"kind":"model","provider":"deepseek-account","model":"deepseek-flash"}},"usage":{"inputTokens":7578,"outputTokens":139,"cacheReadTokens":0,"cacheWriteTokens":0,"totalTokens":7717},"stream":[{"type":"chunk","time":1791820206402,"chunk":{"type":"block-start"}},{"type":"reasoning-chunks","time0":1791820207629,"dt":[54,13]},{"type":"chunk","time":1791820208129,"chunk":{"type":"block-stop"}}]}}"#;

    /// 取本机任意一个真实会话日志的原始字节（无则 None → 相关测试跳过）。
    fn real_session_bytes() -> Option<Vec<u8>> {
        let root = sessions_root_path();
        if !root.is_dir() {
            return None;
        }
        let mut files = Vec::new();
        collect_session_files(&root, 3, &mut files);
        files.sort();
        files
            .into_iter()
            .find_map(|p| std::fs::read(&p).ok().filter(|b| b.len() > 64))
    }

    /// 投影快照最小形态（用真实字段路径：record.rows.turnBoundary.val.openTurnStartSeq
    /// 与 record.rows.sessionStats.val.openStep）
    fn projection_json(open_turn: &str, open_step: &str) -> String {
        format!(
            r#"{{"version":7,"record":{{"identity":{{"formatVersion":4,"cwd":"D:\\code\\demo"}},"rows":{{"turnBoundary":{{"val":{{"openTurnStartSeq":{open_turn},"lastStepBoundary":{{"kind":"start","seq":9}}}}}},"sessionStats":{{"val":{{"openStep":{open_step}}}}}}}}}}}"#
        )
    }

    /// 生成中判定（投影的"当前轮未结束" + 新鲜度上限）：
    /// - 轮未结束（openTurnStartSeq 非空）且投影新鲜 → 生成中；
    /// - 轮已收尾（null，本机实测正常收尾的会话恒如此）→ 空闲；
    /// - **step 边界不闪**：工具执行期间 openStep 为空但轮未结束 → 仍算生成中
    ///   （这是选轮级信号而非 openStep 的原因，见函数注释）；
    /// - 僵尸轮（进程被强杀，mtime 停在崩溃时刻）→ 新鲜度上限判空闲。
    #[test]
    fn generating_from_projection_uses_open_turn_with_freshness() {
        let now = 1_791_840_000_000_i64;
        let parse = |s: String| serde_json::from_str::<Value>(&s).expect("测试 JSON 应可解析");

        // 轮未结束 + 投影 5 秒前写过 → 生成中
        let live = parse(projection_json("6999", "null"));
        assert!(generating_from_projection(&live, now - 5_000, now));
        // 同上但 step 也开着（LLM 调用中）
        let live_step = parse(projection_json(
            "6999",
            &format!(r#"{{"turn":33,"step":20,"startTime":{}}}"#, now - 3_000),
        ));
        assert!(generating_from_projection(&live_step, now - 3_000, now));

        // 轮已收尾 → 空闲（无论 step 字段是什么）
        assert!(!generating_from_projection(
            &parse(projection_json("null", "null")),
            now - 5_000,
            now
        ));

        // 边界：mtime 恰好等于上限仍算生成中（闭区间），超 1ms 即空闲
        let live = parse(projection_json("6999", "null"));
        assert!(generating_from_projection(
            &live,
            now - GENERATING_FRESH_MS,
            now
        ));
        assert!(!generating_from_projection(
            &live,
            now - GENERATING_FRESH_MS - 1,
            now
        ));
        // mtime 缺失（0）/ 路径缺失 → 空闲（不臆造）
        assert!(!generating_from_projection(&live, 0, now));
        assert!(!generating_from_projection(
            &parse(r#"{"version":7,"record":{"identity":{"formatVersion":4},"rows":{}}}"#.into()),
            now,
            now
        ));
    }

    /// 投影快照读取的守卫：只认 version 7 + formatVersion 4；半写/损坏 JSON
    /// 返回 None（保守判空闲）；会话 id 只允许文件名安全字符集（不拼目录外路径）；
    /// mtime 随读取一并取出（生成中判定的新鲜度基准）。
    #[test]
    fn read_projection_guards_format_and_session_id() {
        let dir = std::env::temp_dir().join(format!("zbar-dsh-proj-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let ok = dir.join("session-abc.json");
        std::fs::write(&ok, projection_json("null", "null")).unwrap();
        let (v, mtime_ms) = read_projection_at(&ok).expect("合法形态应可读");
        assert_eq!(
            v.pointer("/record/identity/cwd").and_then(|c| c.as_str()),
            Some(r"D:\code\demo")
        );
        assert!(mtime_ms > 0, "mtime 必须一并取出（新鲜度基准）");

        // version 不是 7 / formatVersion 不是 4：放弃（升级换格式时不误解析）
        std::fs::write(
            &ok,
            projection_json("null", "null").replace("\"version\":7", "\"version\":8"),
        )
        .unwrap();
        assert!(read_projection_at(&ok).is_none());
        std::fs::write(
            &ok,
            projection_json("null", "null").replace("\"formatVersion\":4", "\"formatVersion\":5"),
        )
        .unwrap();
        assert!(read_projection_at(&ok).is_none());

        // 半写状态：截断的 JSON 解析失败 → None（不 panic、不误判）
        std::fs::write(&ok, &projection_json("null", "null")[..40]).unwrap();
        assert!(read_projection_at(&ok).is_none());
        // 文件不存在 → None
        assert!(read_projection_at(&dir.join("nope.json")).is_none());

        // 会话 id 守卫：路径分隔/上跳一律不读（返回 None，不构造目录外路径）
        assert!(read_projection("../secrets").is_none());
        assert!(read_projection("a/b").is_none());
        assert!(read_projection("a\\b").is_none());
        assert!(read_projection("").is_none());
        assert!(read_projection("..").is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 会话 header 行解析：id / createdAt / cwd / delegationDepth。
    #[test]
    fn parses_session_header() {
        let line = r#"{"type":"session","version":4,"id":"session-abc","createdAt":1791820037486,"cwd":"D:\\code\\demo","isSeeded":false,"delegationDepth":2,"agentPreset":"standard"}"#;
        let p = parse_line(line).expect("应解析成功");
        let s = p.session.expect("应带会话元信息");
        assert_eq!(s.id, "session-abc");
        assert_eq!(s.created_at, 1791820037486);
        assert_eq!(s.cwd.as_deref(), Some(r"D:\code\demo"));
        assert_eq!(s.delegation_depth, 2);
        assert!(p.steps.is_empty());
    }

    /// cwd 缺失/空白 → None（不产生空字符串脏值）。
    #[test]
    fn session_cwd_blank_becomes_none() {
        let line =
            r#"{"type":"session","version":4,"id":"s1","createdAt":1,"cwd":"   ","delegationDepth":0}"#;
        let p = parse_line(line).expect("应解析成功");
        assert_eq!(p.session.unwrap().cwd, None);
    }

    /// step/start 解析出 (turn, step, 起始时刻)，供 TTFT 计算。
    #[test]
    fn stream_usage_respects_total_and_reasoning_subset() {
        let line = r#"{"type":"assistant/message","time":5,"data":{"turn":1,"step":1,"stream":[{"chunk":{"type":"usage","usage":{"inputTokens":10,"outputTokens":5,"totalTokens":55,"reasoningTokens":3}}}]}}"#;
        let steps = parse_line(line).unwrap().steps;
        assert_eq!((steps[0].input_tokens,steps[0].output_tokens,steps[0].reasoning_tokens),(50,5,3));
    }

    #[test]
    fn retains_cache_write_tokens() {
        let line = ASSISTANT_LINE.replace(r#""cacheWriteTokens":0"#,r#""cacheWriteTokens":512"#);
        let parsed = parse_line(&line).unwrap();
        assert_eq!(parsed.steps[0].cache_write_tokens,512);
    }

    #[test]
    fn parses_step_start() {
        let line =
            r#"{"type":"step/start","seq":2,"time":1791820205000,"data":{"turn":1,"step":1}}"#;
        let p = parse_line(line).expect("应解析成功");
        assert_eq!(p.step_start, Some((1, 1, 1791820205000)));
        assert!(p.steps.is_empty());
    }

    /// **计费口径核心断言**：inputTokens 是「非缓存输入」，落库必须归一化为
    /// uncached + cacheRead（cost_for 假定 input 已含 cache_read）。
    /// 真实行 A：uncached=7578、cacheRead=0 → input=7578。
    #[test]
    fn assistant_usage_is_normalized_to_cache_inclusive_input() {
        let p = parse_line(ASSISTANT_LINE).expect("应解析成功");
        assert_eq!(p.steps.len(), 1);
        let s = &p.steps[0];
        assert_eq!(s.turn, 1);
        assert_eq!(s.step, 1);
        assert_eq!(s.ended_at, 1791820208130);
        assert_eq!(s.provider, "deepseek-account");
        assert_eq!(s.model, "deepseek-flash");
        assert_eq!(s.input_tokens, 7578);
        assert_eq!(s.output_tokens, 139);
        assert_eq!(s.first_chunk_at, Some(1791820206402));
        assert_eq!(s.last_chunk_at, Some(1791820208129));
    }

    /// 归一化的关键场景：cacheRead 非零时必须并入 input（否则缓存读被双重扣减）。
    /// 真实行 B（第二次调用，命中缓存）：uncached=190、cacheRead=7680 → input=7870。
    #[test]
    fn cache_read_tokens_are_folded_into_input() {
        let line = r#"{"type":"assistant/message","seq":30,"time":100,"data":{"turn":1,"step":2,"message":{"source":{"provider":"deepseek-account","model":"deepseek-flash"}},"usage":{"inputTokens":190,"outputTokens":137,"cacheReadTokens":7680,"cacheWriteTokens":0,"totalTokens":8007}}}"#;
        let s = &parse_line(line).expect("应解析成功").steps[0];
        assert_eq!(s.cache_read_tokens, 7680);
        assert_eq!(s.input_tokens, 7870, "input 必须是 uncached + cacheRead");
        // 归一化后 total 由 input+output 自算；绝不等于原始 totalTokens 的累加口径
        assert_eq!(s.input_tokens + s.output_tokens, 8007);
    }

    /// stream 首末时刻提取：跳过无 time 的元素（如 reasoning-chunks 只有 time0）。
    #[test]
    fn stream_bounds_skips_untimed_entries() {
        let (f, l) = stream_bounds(Some(&serde_json::json!([
            {"type": "reasoning-chunks", "time0": 111},
            {"type": "chunk", "time": 500},
            {"type": "chunk", "time": 900}
        ])));
        assert_eq!((f, l), (Some(500), Some(900)));
        assert_eq!(stream_bounds(None), (None, None));
        assert_eq!(stream_bounds(Some(&serde_json::json!({}))), (None, None));
        assert_eq!(
            stream_bounds(Some(&serde_json::json!([{"x": 1}]))),
            (None, None)
        );
    }

    /// 生成窗口与 TTFT：用真实样本时刻。
    /// 首 chunk 1791820206402、末 1791820208129 → 窗口 1727ms；
    /// step 起始 1791820205000 → TTFT 1402ms。
    #[test]
    fn derives_generation_window_and_ttft() {
        let (dur, ttft) = derive_timing(
            Some(1791820206402),
            Some(1791820208129),
            Some(1791820205000),
            1791820208130,
        );
        assert_eq!(dur, Some(1727.0));
        assert_eq!(ttft, Some(1402));
    }

    /// 缺 step/start → 不算 TTFT（宁可不给，也不把生成耗时当首字延迟）；
    /// 时刻倒挂同样判异常；窗口 ≤0 不给窗口。
    #[test]
    fn timing_rejects_missing_or_inverted_bounds() {
        let (dur, ttft) = derive_timing(Some(1000), Some(2000), None, 2000);
        assert_eq!(dur, Some(1000.0));
        assert_eq!(ttft, None);
        assert_eq!(derive_timing(Some(900), Some(2000), Some(1000), 2000).1, None);
        assert_eq!(
            derive_timing(Some(2500), Some(2600), Some(1000), 2000).1,
            None
        );
        assert_eq!(derive_timing(Some(2000), Some(2000), None, 2000).0, None);
        assert_eq!(derive_timing(Some(3000), Some(2000), None, 3000).0, None);
        assert_eq!(
            derive_timing(None, Some(2000), Some(1000), 2000),
            (None, None)
        );
        assert_eq!(
            derive_timing(Some(1000), None, Some(900), 2000),
            (None, None)
        );
    }

    /// 全零 usage 的占位行跳过（与 claude 导入同款防御），不产生 0 token 记录。
    #[test]
    fn zero_usage_placeholder_is_skipped() {
        let line = r#"{"type":"assistant/message","seq":9,"time":100,"data":{"turn":1,"step":1,"message":{"source":{"provider":"x","model":"m"}},"usage":{"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0,"totalTokens":0}}}"#;
        assert!(parse_line(line).expect("应解析成功").steps.is_empty());
    }

    /// 缺 model 时留空串而非报错；provider 缺失回退默认值。
    #[test]
    fn missing_model_and_provider_fall_back() {
        let line = r#"{"type":"assistant/message","seq":1,"time":100,"data":{"turn":2,"step":3,"message":{},"usage":{"inputTokens":10,"outputTokens":5}}}"#;
        let s = &parse_line(line).expect("应解析成功").steps[0];
        assert_eq!(s.model, "");
        assert_eq!(s.provider, "deepseek-account");
        assert_eq!(s.input_tokens, 10);
        assert_eq!((s.first_chunk_at, s.last_chunk_at), (None, None));
    }

    /// 未知事件类型（DSH 有 60 余种）与坏 JSON 一律静默忽略，不报错。
    #[test]
    fn unknown_events_and_bad_json_are_ignored() {
        assert!(parse_line(r#"{"type":"tool/call","seq":5,"time":1,"data":{}}"#)
            .expect("应解析成功")
            .steps
            .is_empty());
        assert!(parse_line("not json").is_none());
        assert!(parse_line(r#"{"no_type":1}"#).is_none());
    }

    /// 空/过短字节流不 panic，且切不出帧。
    #[test]
    fn splits_empty_and_short_input() {
        assert!(split_zstd_frames(&[]).is_empty());
        assert!(split_zstd_frames(&[0x28, 0xb5, 0x2f]).is_empty());
        // 只有 magic、没有帧体：切出 1 段（解压时自然失败，按不完整帧处理）
        assert_eq!(split_zstd_frames(&ZSTD_MAGIC).len(), 1);
    }

    /// **多帧切分与解压（真实文件）**：本机会话日志应切出多帧、每段以 magic
    /// 开头且首尾相接；解压后**行数 ≥ 帧数**（一帧可含多行，实测多数帧含多行），
    /// 全部解压成功且 consumed 覆盖整个输入。
    #[test]
    fn real_file_splits_and_decodes_all_frames() {
        let Some(bytes) = real_session_bytes() else {
            eprintln!("[test] 本机无 DSH 会话日志，跳过");
            return;
        };
        let frames = split_zstd_frames(&bytes);
        assert!(frames.len() > 1, "真实会话日志应为多帧串联");
        assert_eq!(frames[0].0, 0, "首帧从 0 开始");
        for w in frames.windows(2) {
            assert_eq!(w[0].1, w[1].0, "帧区间应首尾相接");
        }
        for &(s, _) in frames.iter().take(5) {
            assert_eq!(&bytes[s..s + 4], &ZSTD_MAGIC);
        }
        let (lines, consumed) = decode_frames(&bytes);
        assert!(lines.len() >= frames.len(), "行数不应少于帧数");
        assert_eq!(consumed, bytes.len(), "完整流应全部消费");
        assert!(
            lines.iter().any(|l| l.contains(r#""type":"session""#)),
            "应含会话 header 行"
        );
        // 每行都应是可独立解析的 JSON —— 这是「一帧多行」被打散的直接证据
        let parsed = lines
            .iter()
            .filter(|l| serde_json::from_str::<Value>(l).is_ok())
            .count();
        assert_eq!(parsed, lines.len(), "所有行都应是独立可解析的 JSON");
    }

    /// **截断帧不得推进进度**（DSH 正在写入时的关键防护）：
    /// 拼接前 N 帧 + 下一帧的前 10 字节，则前 N 帧应解出，而 consumed
    /// 必须停在第 N+1 帧的起点，绝不越过——否则该帧数据会被永久跳过。
    #[test]
    fn truncated_frame_does_not_advance_progress() {
        let Some(bytes) = real_session_bytes() else {
            eprintln!("[test] 本机无 DSH 会话日志，跳过");
            return;
        };
        let frames = split_zstd_frames(&bytes);
        if frames.len() < 4 {
            eprintln!("[test] 会话日志帧数不足，跳过");
            return;
        }
        let keep = 3; // 保留前 3 整帧
        let next_start = frames[keep].0;
        let truncated = &bytes[..next_start + 10];
        let (lines, consumed) = decode_frames(truncated);
        // 只保留前 keep 帧（每帧可能多行）：把前 keep 帧单独解压做基准对比
        let baseline = decode_frames(&bytes[..next_start]).0;
        assert_eq!(lines.len(), baseline.len(), "仅前 {keep} 帧的行应可解");
        assert_eq!(consumed, next_start, "进度必须停在第 {} 帧起点", keep + 1);
        assert!(consumed < truncated.len(), "不得把截断帧算作已消费");
    }

    /// 冒烟：对本机真实 `~/.dsh` 执行增量导入并做全范围查询。
    /// 本机无 DSH 数据时早退（他人机器/CI 上不算失败）。断言重点：
    /// - 幂等：连跑两次导入，记录数不变（帧偏移续读 + UNIQUE 键）；
    /// - 口径自洽：overall.total_tokens == by_model 求和、趋势求和 == 总量；
    /// - 归一化落地：input_tokens 必须 ≥ cache_read（因 input 已含缓存读）；
    /// - 真速度：本库有 TTFT 列，应能算出 avg_tps 或 avg_ttft_ms。
    #[test]
    fn real_home_import_and_query_smoke() {
        if !sessions_root_path().is_dir() {
            eprintln!("[test] 本机无 DSH 会话目录，跳过");
            return;
        }
        import_incremental_force().expect("首次增量导入失败");
        let first = query_stats(0, i64::MAX).expect("全范围查询失败");
        import_incremental_force().expect("二次增量导入失败");
        let second = query_stats(0, i64::MAX).expect("二次查询失败");
        assert_eq!(
            first.overall.requests, second.overall.requests,
            "重复导入导致记录数变化（幂等被破坏）"
        );
        if first.overall.requests == 0 {
            eprintln!("[test] DSH 目录存在但无用量记录，跳过后续断言");
            return;
        }
        let sum: i64 = first.by_model.iter().map(|m| m.total_tokens).sum();
        assert_eq!(
            first.overall.total_tokens, sum,
            "overall 与 by_model 汇总不一致"
        );
        assert!(
            first.overall.input_tokens >= first.overall.cache_read_tokens,
            "input_tokens({}) 应 >= cache_read_tokens({})（归一化失效？）",
            first.overall.input_tokens,
            first.overall.cache_read_tokens
        );
        assert!(
            first.overall.speed.avg_tps.is_some() || first.overall.speed.avg_ttft_ms.is_some(),
            "真实 DSH 数据应能算出速度或 TTFT"
        );
        if first.overall.speed.avg_tps.is_some() {
            assert_eq!(
                first.overall.speed.speed_quality,
                Some(crate::token_speed::SpeedQuality::Generation),
                "DSH 速度应为真生成口径（Generation）"
            );
        }
        let trend =
            query_trend(first.earliest_ms.unwrap_or(0), first.latest_ms.unwrap_or(0) + 1, "day")
                .expect("趋势查询失败");
        let trend_total: i64 = trend.iter().map(|b| b.total_tokens).sum();
        assert_eq!(
            trend_total, first.overall.total_tokens,
            "趋势总量与 overall 不一致"
        );

        // 会话窗口（悬浮窗分组）：行内不变式——in 为非缓存输入（≤ 原值）、
        // 生成口径分子分母同范围、项目/模型集合可解析；不假设本机恰好有几行
        let window = query_window_sessions(0, 3).expect("会话窗口查询失败");
        if !window.sessions.is_empty() {
            assert!(window.sessions.len() <= 3, "limit 未生效");
            assert!(window.total_active >= window.sessions.len());
            for s in &window.sessions {
                assert!(!s.session_id.is_empty());
                assert!(s.in_tokens >= 0 && s.out_tokens >= 0 && s.cache_read >= 0);
                assert!(s.req_count > 0, "会话行应有 model_usage 计行");
                assert_eq!(
                    s.gen_out_tokens > 0,
                    s.gen_ms > 0.0,
                    "生成口径分子分母必须同范围（有分子必有分母）：{s:?}"
                );
            }
        }

        // 模型速度区：窗口覆盖全量 → 每个模型一行，口径必须是生成口径
        // （duration_ms = stream 首末 chunk 差），且 tps 全部为正有限值
        let speeds = query_window_model_speeds(0, 3).expect("模型速度查询失败");
        assert!(!speeds.is_empty(), "有真实数据时速度区不该为空");
        for row in &speeds {
            assert_eq!(row.agent, "dsh");
            assert_eq!(
                row.quality,
                crate::token_speed::SpeedQuality::Generation,
                "DSH 的 duration_ms 是生成窗口，不是请求总耗时"
            );
            assert!(row.samples > 0 && row.last_at > 0);
            assert!(
                row.tps.is_finite() && row.tps > 0.0 && row.avg_tps > 0.0,
                "速度必须是正有限值：{row:?}"
            );
            // 样本池极值关系：最近值来自同一样本池，必落在 [min, max] 内
            assert!(row.min_tps <= row.max_tps, "样本池极值关系被破坏");
            assert!(
                row.tps >= row.min_tps - 1e-6 && row.tps <= row.max_tps + 1e-6,
                "最近值必须落在样本池极值内：{row:?}"
            );
        }
    }

    /// query_trend 的桶数上限：`to_ms = i64::MAX` 这类无界调用必须被截断而不是
    /// 迭代上亿次（此前会真实卡死）。用真实库 + 超大范围验证能立即返回。
    #[test]
    fn trend_bucket_count_is_bounded() {
        if !sessions_root_path().is_dir() {
            eprintln!("[test] 本机无 DSH 会话目录，跳过");
            return;
        }
        let started = std::time::Instant::now();
        let buckets = query_trend(0, i64::MAX, "day").expect("趋势查询应返回而不卡死");
        assert!(
            buckets.len() <= 5_000,
            "桶数应被上限截断，实际 {}",
            buckets.len()
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(30),
            "应快速返回，实际耗时 {:?}",
            started.elapsed()
        );
    }

    /// query_revised_since 的 SELECT 动态拼列 ↔ 数字下标映射回归测试：
    /// SELECT 尾部由 speed_columns 动态拼入耗时/首字两列，行读取用数字
    /// 下标——一旦列序与下标错位（相邻字段互换）或越界，字段值就会串位。
    /// 建含 duration_ms / time_to_first_token_ms 两列的库验证全字段映射，
    /// 再用缺两列的库验证降级为 None（has_column 分支，列数仍以 NULL 占位）。
    #[test]
    fn revised_query_maps_speed_and_session_columns() {
        let conn = Connection::open_in_memory().expect("打开内存库失败");
        // 与 open_dsh_db 的建表同构（列名必须与生产 schema 一致才能测出映射）
        conn.execute_batch(
            "CREATE TABLE model_usage (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                dedupe_key TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                model_id TEXT NOT NULL DEFAULT '',
                provider_id TEXT NOT NULL DEFAULT 'deepseek-account',
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
                reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                computed_total_tokens INTEGER NOT NULL DEFAULT 0,
                duration_ms REAL,
                time_to_first_token_ms INTEGER,
                updated_at INTEGER NOT NULL DEFAULT 0,
                cwd TEXT,
                project_key TEXT,
                delegation_depth INTEGER NOT NULL DEFAULT 0,
                UNIQUE(dedupe_key)
             );",
        )
        .expect("建测试表失败");
        conn.execute_batch(
            "INSERT INTO model_usage (session_id, dedupe_key, started_at, model_id,
                input_tokens, output_tokens, computed_total_tokens, duration_ms,
                time_to_first_token_ms, updated_at, cwd, project_key)
             VALUES
                ('s-1', 'd-1', 1000, 'deepseek-flash', 100, 20, 120, 2500.5, 310.0, 500, '/w/p1', 'p1'),
                -- 0/NULL 的耗时首字不给值（CASE WHEN > 0 口径），但列映射必须正确
                ('s-1', 'd-2', 2000, 'deepseek-flash', 10, 5, 15, 0, NULL, 600, '/w/p1', 'p1'),
                -- updated_at 不达标的行不被选出
                ('s-2', 'd-3', 3000, 'deepseek-flash', 1, 1, 2, 900.0, 100.0, 400, '/w/p2', 'p2');",
        )
        .expect("写入样例行失败");

        let rows = query_revised_since_at(&conn, 450, 0, 10).expect("修订查询失败");
        assert_eq!(rows.len(), 2, "updated_at > 450 的行只有两行");
        let first = &rows[0];
        // 逐字段对齐 SELECT 列序（相邻字段一并断言，防错位串值）
        assert_eq!(first.local_rowid, 1);
        assert_eq!(first.session_id.as_deref(), Some("s-1"));
        assert_eq!(first.project_key.as_deref(), Some("p1"));
        assert_eq!(first.project_display.as_deref(), Some("/w/p1"));
        assert_eq!(first.output_tokens, 20);
        assert_eq!(first.computed_total_tokens, 120);
        assert!((first.duration_ms.unwrap() - 2500.5).abs() < 1e-6);
        assert!((first.time_to_first_token_ms.unwrap() - 310.0).abs() < 1e-6);
        let second = &rows[1];
        assert_eq!(second.duration_ms, None, "duration_ms=0 不给值");
        assert_eq!(second.time_to_first_token_ms, None, "ttft NULL 不给值");

        // 缺耗时/首字两列的库（老结构同构）：两字段降级 None，查询不报错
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
                updated_at INTEGER NOT NULL DEFAULT 0,
                cwd TEXT,
                project_key TEXT
             );
             INSERT INTO model_usage (session_id, dedupe_key, started_at, updated_at)
             VALUES ('s-9', 'd-9', 1000, 700);",
        )
        .expect("重建缺列表失败");
        let rows = query_revised_since_at(&conn, 650, 0, 10).expect("缺列库修订查询失败");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].duration_ms, None, "无 duration_ms 列应恒 None");
        assert_eq!(rows[0].time_to_first_token_ms, None, "无 ttft 列应恒 None");
        assert_eq!(rows[0].session_id.as_deref(), Some("s-9"));
    }
}
