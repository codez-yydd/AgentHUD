//! 通用 AI 服务凭证存储层（provider credentials）。
//!
//! 为后续接入的 AI 订阅服务（Gemini / Grok / DeepSeek 等）提供统一的凭证
//! 存取基建：每个 provider 一个 JSON 文件（`~/.agenthud/credentials/<provider>.json`），
//! 同一 provider 可保存多条凭证（主订阅 + 备用号并存）。本模块只负责本地
//! 存取，不发起任何网络请求——`record_credential_check` 供后续各 provider 的
//! 额度查询模块在查询完成后回写校验状态。
//!
//! 工程护栏（对齐 accounts.rs）：
//! - provider id 只允许小写字母数字，防 `<provider>.json` 路径注入；
//! - 凭证读写及首次迁移持锁，presence 只探测文件，不访问系统凭据库；
//! - 目录 0700 / 文件 0600（Unix；Windows 走 ACL 不处理）；
//! - secret 永不进入任何日志；错误消息不含 secret 片段；
//! - 前端永远拿不到明文：list 只返回掩码元数据（前 6 后 4），编辑时
//!   secret 留空表示不变更（update 的入参口径）。
//!
//! 字段契约：v1 明文在首次使用时迁移为 v2 加密文件，密钥由系统托管，
//! 返回前端的 CredentialMeta 用 camelCase（与 types.ts 的 ProviderCredentialMeta
//! 一一对应，参照 agent_theme 模块的 rename_all 先例）。

mod vault;
mod kimi_login;
pub(crate) use kimi_login::{
    active_kimi_key, add_kimi_web_login, current_kimi_secret, kimi_key, rotate_kimi_secret,
};

use crate::pricing::config_dir;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

/// 合法的凭证类型（后续各 provider 接入时按其认证方式选择）。
const KINDS: [&str; 3] = ["apiKey", "cookie", "token"];
/// 合法的区域值（部分 provider 区分站点：cn = 中国大陆、global = 国际站；
/// sgp = 新加坡站——目前仅 MiMo 的 Token Plan API Key 通道使用，它的两个
/// 站点是中国大陆 / 新加坡而非国内 / 国际）。区域与 provider 的绑定后端
/// 不做校验，语义由各 provider 模块自行解释。
const REGIONS: [&str; 3] = ["cn", "global", "sgp"];
/// 备注（label）长度上限，与 accounts.rs 的 display_name 约束一致。
const LABEL_MAX_CHARS: usize = 32;

// ============================================================
// 数据结构
// ============================================================

/// 最近一次校验结果（后续 provider 额度查询完成后回写）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialCheck {
    /// "ok" | "error"
    pub status: String,
    /// 校验时刻（ms 时间戳）
    pub at: i64,
    /// 失败原因（不含 secret；成功为 None）
    #[serde(default)]
    pub message: Option<String>,
}

/// 磁盘上的单条凭证（<provider>.json 的 entries 元素）。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct CredentialEntry {
    id: String,
    /// Random, encrypted with the credential. Never derived from an API key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quota_period: Option<String>,
    /// Presentation only. Retain the suffix when a sibling credential disappears.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quota_label_number: Option<u32>,
    label: String,
    /// "apiKey" | "cookie" | "token"
    kind: String,
    /// 内存中用于查询，写入时由 vault 整体加密
    secret: String,
    /// Some("cn") | Some("global") | None
    #[serde(default)]
    region: Option<String>,
    created_at: i64,
    updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_check: Option<CredentialCheck>,
}

impl CredentialEntry {
    fn quota_label(&self) -> String {
        match self.quota_label_number {
            Some(n) if n > 1 => format!("{} ({n})", self.label),
            _ => self.label.clone(),
        }
    }
}

/// Proto 7 stores a display label, not a credential identifier. Allocate names
/// across the whole file, including credentials skipped by the current query.
/// Reserve existing assignments and literal names like "Work (2)" first.
fn prepare_quota_labels(file: &mut ProviderFile) -> bool {
    let mut taken = std::collections::HashSet::new();
    let mut pending = Vec::new();
    for entry in &mut file.entries {
        if entry.quota_label_number.is_none() || !taken.insert(entry.quota_label()) {
            pending.push(entry);
        }
    }
    let changed = !pending.is_empty();
    pending.retain_mut(|entry| {
        if taken.insert(entry.label.clone()) {
            entry.quota_label_number = Some(1);
            return false;
        }
        true
    });
    for entry in pending {
        let mut n = 2;
        while !taken.insert(format!("{} ({n})", entry.label)) {
            n += 1;
        }
        entry.quota_label_number = Some(n);
    }
    changed
}

/// 返回前端的凭证元数据（不含 secret，只有掩码）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialMeta {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub masked_secret: String,
    pub region: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_check: Option<CredentialCheck>,
}

impl From<&CredentialEntry> for CredentialMeta {
    fn from(e: &CredentialEntry) -> Self {
        CredentialMeta {
            id: e.id.clone(),
            label: e.label.clone(),
            kind: e.kind.clone(),
            masked_secret: mask_secret(&e.secret),
            region: e.region.clone(),
            created_at: e.created_at,
            updated_at: e.updated_at,
            last_check: e.last_check.clone(),
        }
    }
}

/// 解密后的凭证与操作期间持有的密钥。
#[derive(Serialize, Deserialize)]
struct ProviderFile {
    version: i32,
    entries: Vec<CredentialEntry>,
    #[serde(skip)]
    key: Option<vault::Key>,
}

impl ProviderFile {
    fn empty() -> Self {
        Self { version: 1, entries: Vec::new(), key: None }
    }
}

// ============================================================
// 存储护栏（照抄 accounts.rs）
// ============================================================

/// 全部写操作共用的互斥锁，防止并发写同一 provider 文件交错损坏。
static PROVIDER_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn provider_lock() -> &'static Mutex<()> {
    PROVIDER_LOCK.get_or_init(|| Mutex::new(()))
}

/// 凭证 id 生成序号（与时间戳组合避免同毫秒碰撞）。
static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 无 uuid 依赖的短 id：毫秒时间戳 36 进制 + 原子序号（本地文件非安全场景够用）。
fn new_entry_id() -> String {
    let seq = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{:x}-{:x}", now_ms(), seq & 0xfff)
}

/// provider id 只允许 1..=32 位小写字母数字（防 `<provider>.json` 注入路径）。
fn valid_provider(provider: &str) -> bool {
    !provider.is_empty()
        && provider.len() <= 32
        && provider
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

fn valid_kind(kind: &str) -> bool {
    KINDS.contains(&kind)
}

fn valid_region(region: Option<&str>) -> bool {
    match region {
        None => true,
        Some(r) => REGIONS.contains(&r),
    }
}

/// 凭证目录（~/.agenthud/credentials/）。
fn credentials_dir() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("credentials"))
}

fn provider_path(provider: &str) -> Result<PathBuf, String> {
    if !valid_provider(provider) {
        return Err("无效的服务标识".to_string());
    }
    Ok(credentials_dir()?.join(format!("{provider}.json")))
}

/// 目录权限收紧到 0700（仅 Unix；Windows 走 ACL 不处理）。
fn harden_dir(dir: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let _ = dir;
}

/// 文件权限收紧到 0600。
fn harden_file(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    let _ = path;
}

/// 同目录临时文件 + rename 原子写（凭证文件含 secret，必须避免半截文件）。
///
/// rename 前先对临时文件 `sync_all()` 强制落盘。真实事故（2026-11-03）：一次
/// 写入中断后 `~/.agenthud/credentials/opencodego.json` 变成 400 字节全 NUL
/// （NTFS 已分配空间但数据从未刷盘，rename 照常生效），凭证全部丢失。只 write
/// 不 fsync 时，崩溃窗口内 rename 进目标位置的可能就是这种未落盘的空数据。
///
/// 目录项一致性不做：Windows 没有可移植的目录 fsync（Unix 上 fsync 目录句柄
/// 的做法在 Windows 无对应物），极端崩溃下可能回退到旧文件——旧数据好过全
/// NUL，此处不做补救尝试。
pub(crate) fn atomic_write(path: &Path, contents: &str) -> Result<(), String> {
    let dir = path
        .parent()
        .ok_or_else(|| format!("路径缺少父目录: {}", path.display()))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into());
    // 每次写入使用独立的临时文件，并发保存时不会截断彼此的内容。
    let tmp = dir.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&tmp)
        .map_err(|e| format!("创建临时文件失败: {e}"))?;
    harden_file(&tmp);
    let flushed = file
        .write_all(contents.as_bytes())
        .map_err(|e| format!("写入临时文件失败: {e}"))
        .and_then(|()| file.sync_all().map_err(|e| format!("同步临时文件失败: {e}")));
    drop(file);
    let result =
        flushed.and_then(|()| fs::rename(&tmp, path).map_err(|e| format!("替换文件失败: {e}")));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// 首次读取可能需要迁移，调用方必须持有 provider_lock。
fn load_provider(provider: &str) -> Result<ProviderFile, String> {
    let result = vault::load(&provider_path(provider)?, provider);
    remember_periods(provider, result.as_ref().ok());
    result
}

fn save_provider(provider: &str, file: &ProviderFile) -> Result<(), String> {
    let dir = credentials_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建凭证目录失败: {e}"))?;
    harden_dir(&dir);
    vault::save(&provider_path(provider)?, provider, file)?;
    remember_periods(provider, Some(file));
    Ok(())
}

/// Only user edits invalidate the HUD. Recording a check must not trigger another query.
fn save_credential_change(provider: &str, file: &mut ProviderFile) -> Result<(), String> {
    if crate::provider_quota_history::is_sync_source(provider) {
        prepare_quota_labels(file);
    }
    if provider == "kimi" {
        kimi_login::prepare_web_logins(file);
    }
    save_provider(provider, file)?;
    if provider == "kimi" {
        kimi_login::prune(file);
    }
    if !file.entries.is_empty() {
        crate::provider_login::forget_fallback(provider);
    }
    crate::hud_bar::credentials_changed(provider);
    Ok(())
}

/// secret 掩码：前 6 后 4；5–10 字符只露首尾各 2 位，更短时全部隐藏，避免整串泄露。
fn mask_secret(secret: &str) -> String {
    let chars: Vec<char> = secret.chars().collect();
    let n = chars.len();
    if n <= 4 {
        return "…".to_string();
    }
    if n <= 10 {
        let head: String = chars.iter().take(2).collect();
        let tail: String = chars.iter().skip(n - 2).collect();
        return format!("{head}…{tail}");
    }
    let head: String = chars.iter().take(6).collect();
    let tail: String = chars.iter().skip(n - 4).collect();
    format!("{head}…{tail}")
}

/// 备注规范化：去首尾空白 + 32 字截断；空则给默认「凭证 N」。
fn normalize_label(label: &str, next_index: usize) -> String {
    let trimmed: String = label.trim().chars().take(LABEL_MAX_CHARS).collect();
    if trimmed.is_empty() {
        format!("凭证 {next_index}")
    } else {
        trimmed
    }
}

/// secret 预处理：去首尾空白；空串报错（错误不含 secret 内容）。
fn normalize_secret(secret: &str) -> Result<String, String> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        Err("凭证内容不能为空".to_string())
    } else {
        Ok(trimmed.to_string())
    }
}

/// region 预处理：去首尾空白；空串/纯空白视为未选择（None）。
/// 前端无区域下拉的服务（DeepSeek/Gemini/Grok 等）region state 初始为空串，
/// 原样提交 Some("") 会被 valid_region 判非法，这里兜底规范化。
fn normalize_region(region: Option<&str>) -> Option<String> {
    region
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(|r| r.to_string())
}

/// 按 id 找到条目下标（顺带校验 id 格式，非法 id 直接不匹配）。
fn find_entry(file: &ProviderFile, id: &str) -> Option<usize> {
    file.entries.iter().position(|e| e.id == id)
}

// ============================================================
// 纯函数核心（命令薄封装 + 单测入口）
// ============================================================

fn list_meta(provider: &str) -> Result<Vec<CredentialMeta>, String> {
    let _guard = provider_lock().lock().unwrap_or_else(|e| e.into_inner());
    Ok(load_provider(provider)?
        .entries
        .iter()
        .map(CredentialMeta::from)
        .collect())
}

fn has_credentials(provider: &str) -> Result<bool, String> {
    // 本地型 provider（Gemini CLI）特判：无凭证也能出数据——
    // 本地用量和 OAuth 额度独立，任一可用即可显示。
    if provider == "gemini" {
        return Ok(crate::gemini::has_local_data() || crate::gemini_usage::has_local_data());
    }
    // File discovery only. Opening the app never starts the Copilot runtime.
    if provider == "copilot" {
        return Ok(crate::copilot::has_local_data() || crate::copilot::quota::installed());
    }
    if provider == "dsh" {
        return Ok(crate::dsh::has_local_data());
    }
    // 混合型（本地数据 OR 手动凭证，两者任一即可出数据）：
    // - grok：本地 auth.json 存在即视为有数据；
    // - opencodego：本地 opencode.db 存在、或用户配了官方 API Key（不装 CLI
    //   只用 Key 的场景）都算有数据。本地没有时继续走下方通用凭证判断。
    if provider == "opencodego" && crate::opencodego::has_local_data() {
        return Ok(true);
    }
    // - minimax：MiniMax Code 的本地用量（读 ~/.minimax 的 runtime-state 库）
    //   与原有的 Coding Plan API Key 额度卡合并成同一个页签，故本地有用量数据
    //   也算有数据——只跑过 MiniMax Code、从没填过 `sk-cp-` Key 的用户同样能看到
    //   该页签（页签内额区块在无 Key 时自然不渲染）。凭证体系本身保持可选：
    //   下面那条通用判断仍然生效，两者是 OR 关系。
    if provider == "minimax"
        && (crate::minimaxcode::has_local_data() || crate::minimax::local_key().is_some())
    {
        return Ok(true);
    }
    if provider == "grok" && crate::grok::has_local_data() {
        return Ok(true);
    }
    Ok(has_credentials_at(&provider_path(provider)?))
}

/// 文件级三分支 presence 判断（path 注入版，供单测）：
/// - 文件不存在 → false（正常无凭证，首次添加前无需预建）；
/// - 文件存在但读取/解析失败 → true（语义是「有凭证，只是读不出」。若此处
///   返回 Err，前端 presence 键不写入，120s 轮询 / presence 补刷 / 面板挂载
///   补刷会整体跳过该 provider，凭证损坏故障完全静默——2026-11-03
///   opencodego 凭证文件损坏事故的另一半症状。让 presence 为 true 接上
///   轮询链路后，读取错误本身由额度查询链路透出给用户并触发自愈引导）；
/// - 正常 → 按 entries 是否为空。
fn has_credentials_at(path: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    // 不复用 load_provider：presence 只关心「读不读得出」，不需要错误文案
    let parsed: Option<ProviderFile> = fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok());
    match parsed {
        Some(file) => !file.entries.is_empty(),
        None => true,
    }
}

/// 手动添加和设备码登录共用。保存成功后、释放凭证锁前初始化内存状态，
/// 避免首次查询抢先续期。回调不得读写凭证库、等待单个登录的锁或发起网络请求。
fn add_entry(
    provider: &str,
    label: &str,
    kind: &str,
    secret: &str,
    region: Option<&str>,
    after_save: impl FnOnce(&CredentialEntry),
) -> Result<CredentialMeta, String> {
    if !valid_kind(kind) {
        return Err("无效的凭证类型".to_string());
    }
    // 空串/纯空白先规范化为 None 再校验（无区域下拉的服务提交空串不报错）
    let region = normalize_region(region);
    if !valid_region(region.as_deref()) {
        return Err("无效的区域值".to_string());
    }
    let secret = normalize_secret(secret)?;
    let _guard = provider_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut file = load_provider(provider)?;
    let entry = CredentialEntry {
        id: new_entry_id(),
        quota_period: None,
        quota_label_number: None,
        label: normalize_label(label, file.entries.len() + 1),
        kind: kind.to_string(),
        secret,
        region,
        created_at: now_ms(),
        updated_at: now_ms(),
        last_check: None,
    };
    let index = file.entries.len();
    file.entries.push(entry);
    save_credential_change(provider, &mut file)?;
    let saved = &file.entries[index];
    after_save(saved);
    Ok(CredentialMeta::from(saved))
}

/// 仅当该 provider 尚无任何条目时添加一条凭证（判断与写入在同一锁窗口内
/// 完成）。供旧配置一次性迁移用：多个线程/进程并发触发迁移也只会创建一条，
/// 天然幂等（已有任何条目即视为已迁移，无操作）。返回是否实际创建了条目。
pub(crate) fn add_entry_if_empty(
    provider: &str,
    label: &str,
    kind: &str,
    secret: &str,
) -> Result<bool, String> {
    if !valid_kind(kind) {
        return Err("无效的凭证类型".to_string());
    }
    let secret = normalize_secret(secret)?;
    let _guard = provider_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut file = load_provider(provider)?;
    if !file.entries.is_empty() {
        return Ok(false);
    }
    let entry = CredentialEntry {
        id: new_entry_id(),
        quota_period: None,
        quota_label_number: None,
        label: normalize_label(label, 1),
        kind: kind.to_string(),
        secret,
        region: None,
        created_at: now_ms(),
        updated_at: now_ms(),
        last_check: None,
    };
    file.entries.push(entry);
    save_credential_change(provider, &mut file)?;
    Ok(true)
}

/// 重置某 provider 的凭证文件：原子替换为空骨架（持锁，避免与并发写交错）。
/// 凭证文件损坏（JSON 解析失败）时 list/add/update/remove 全部失败，此为
/// 前端「重置凭证文件」自愈入口的内部实现；provider 合法性由 provider_path
/// 校验（防路径注入）。文件不存在视为已重置（幂等）。
fn reset_provider(provider: &str) -> Result<(), String> {
    let _guard = provider_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // 只有无法解析的旧文件能重置。锁定、缺少密钥或未知版本时保留原文件。
    match load_provider(provider) {
        Err(e) if e.starts_with("凭证文件解析失败") => save_credential_change(provider, &mut ProviderFile::empty()),
        Ok(file) if file.entries.is_empty() => Ok(()),
        Err(e) => Err(e),
        Ok(_) => Err("凭证文件可正常读取，请逐条删除凭证".into()),
    }
}

/// 更新凭证。三个可选字段的语义：
/// - label：Some → 更新（截断，空报错）；None → 不变；
/// - secret：Some 且 trim 非空 → 更新；None 或空串 → 不变（编辑留空占位）；
/// - region：Some("cn"/"global") → 设置；Some("") → 清除；None → 不变。
fn update_entry(
    provider: &str,
    id: &str,
    label: Option<&str>,
    secret: Option<&str>,
    region: Option<&str>,
) -> Result<CredentialMeta, String> {
    if let Some(r) = region {
        if !r.is_empty() && !REGIONS.contains(&r) {
            return Err("无效的区域值".to_string());
        }
    }
    // 先在锁外校验（错误早返回，不占锁）
    let new_secret = match secret.map(str::trim) {
        Some("") | None => None,
        Some(s) => Some(s.to_string()),
    };
    let new_label = match label {
        Some(l) => {
            let name: String = l.trim().chars().take(LABEL_MAX_CHARS).collect();
            if name.is_empty() {
                return Err("备注名称不能为空".to_string());
            }
            Some(name)
        }
        None => None,
    };

    let _guard = provider_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut file = load_provider(provider)?;
    let idx = find_entry(&file, id).ok_or_else(|| "未找到该凭证".to_string())?;
    let entry = &mut file.entries[idx];
    if let Some(name) = new_label.filter(|name| *name != entry.label) {
        entry.quota_label_number = None;
        entry.label = name;
    }
    update_auth(entry, new_secret, region);
    entry.updated_at = now_ms();
    let meta = CredentialMeta::from(&*entry);
    save_credential_change(provider, &mut file)?;
    Ok(meta)
}

fn update_auth(entry: &mut CredentialEntry, secret: Option<String>, region: Option<&str>) {
    let region = region.map(|r| normalize_region(Some(r)));
    if secret.as_ref().is_some_and(|s| s != &entry.secret)
        || region.as_ref().is_some_and(|r| r != &entry.region)
    {
        entry.quota_period = None;
        entry.last_check = None;
    }
    if let Some(s) = secret {
        entry.secret = s;
    }
    if let Some(r) = region {
        entry.region = r;
    }
}

fn remove_entry(provider: &str, id: &str) -> Result<(), String> {
    let _guard = provider_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut file = load_provider(provider)?;
    let before = file.entries.len();
    file.entries.retain(|e| e.id != id);
    if file.entries.len() == before {
        return Err("未找到该凭证".to_string());
    }
    // 删空仍保存空文件（version 骨架保留，has_credentials 按 entries 判断）
    save_credential_change(provider, &mut file)
}

/// 额度查询用的凭证快照（含明文 secret：仅供 Rust 内部各 provider 额度查询
/// 模块构造鉴权头，永不下发前端、不进任何日志与错误消息）。
#[derive(Debug, Clone)]
pub(crate) struct CredentialQuerySnapshot {
    // Encrypted login generation. Only Kimi web sign-in keeps it across token rotations.
    pub auth_period: Option<String>,
    pub id: String,
    pub label: String,
    /// "apiKey" | "cookie" | "token"（kimi 凭证链路按类型分支：apiKey 直接
    /// 作 Bearer，token 视为 OAuth refresh_token 换新；其余余额型 provider
    /// 只用 apiKey，快照保持完整供后续接入）
    pub kind: String,
    pub secret: String,
    /// Some("cn") | Some("global") | Some("sgp") | None（区分站点的 provider 用）
    pub region: Option<String>,
}

fn into_queries(file: ProviderFile) -> Vec<CredentialQuerySnapshot> {
    file.entries.into_iter().map(|e| CredentialQuerySnapshot {
        auth_period: e.quota_period,
        id: e.id,
        label: e.label,
        kind: e.kind,
        secret: e.secret,
        region: e.region,
    }).collect()
}

/// 读取查询快照，首次访问迁移 v1 文件。
/// 供 provider_quota 在持锁窗口外取快照：先快照 → 网络查询 → 再回写，
/// 避免持 PROVIDER_LOCK 做网络请求。文件不存在视为空。
pub(crate) fn load_query_snapshots(
    provider: &str,
) -> Result<Vec<CredentialQuerySnapshot>, String> {
    if provider == "kimi" {
        return begin_quota_query(provider).map(|(snapshots, _)| snapshots);
    }
    let _guard = provider_lock().lock().unwrap_or_else(|e| e.into_inner());
    Ok(into_queries(load_provider(provider)?))
}

// History reads must not unlock the vault. Only expose periods from a successful
// vault read or write in this process. No secrets or credential IDs in this map.
type PeriodLabels = HashMap<String, String>;
static ACTIVE_PERIODS: OnceLock<Mutex<HashMap<String, PeriodLabels>>> = OnceLock::new();

fn remember_periods(provider: &str, file: Option<&ProviderFile>) {
    if !crate::provider_quota_history::is_provider_snapshot_source(provider) {
        return;
    }
    let labels = file.into_iter().flat_map(|f| &f.entries)
        .filter_map(|e| Some((e.quota_period.clone()?, e.quota_label())))
        .collect();
    ACTIVE_PERIODS.get_or_init(Default::default).lock()
        .unwrap_or_else(|e| e.into_inner()).insert(provider.to_string(), labels);
}

pub(crate) fn active_quota_periods() -> HashMap<String, PeriodLabels> {
    ACTIVE_PERIODS.get_or_init(Default::default).lock()
        .unwrap_or_else(|e| e.into_inner()).clone()
}

pub(crate) type QueryPeriods = HashMap<String, String>;

/// Capture the credential generation before network I/O, also for legacy entries.
pub(crate) fn begin_quota_query(provider: &str) -> Result<(Vec<CredentialQuerySnapshot>, QueryPeriods), String> {
    let _guard = provider_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut file = load_provider(provider)?;
    let mut periods = QueryPeriods::new();
    if provider == "kimi" {
        if kimi_login::prepare_web_logins(&mut file) {
            save_provider(provider, &file)?;
        }
        for entry in &file.entries {
            if let Some(period) = &entry.quota_period {
                periods.insert(entry.id.clone(), period.clone());
            }
        }
    } else if crate::provider_quota_history::is_provider_snapshot_source(provider) {
        let periods_changed = prepare_periods(&mut file, &mut periods);
        let labels_changed = crate::provider_quota_history::is_sync_source(provider)
            && prepare_quota_labels(&mut file);
        if periods_changed || labels_changed {
            save_provider(provider, &file)?;
        }
    }
    Ok((into_queries(file), periods))
}

fn prepare_periods(file: &mut ProviderFile, periods: &mut QueryPeriods) -> bool {
    let mut changed = false;
    let mut used = std::collections::HashSet::new();
    for entry in &mut file.entries {
        let valid = entry.quota_period.as_ref().is_some_and(|id| {
            uuid::Uuid::parse_str(id).is_ok() && used.insert(id.clone())
        });
        if !valid {
            entry.quota_period = Some(uuid::Uuid::new_v4().to_string());
            changed = true;
        }
        if let Some(period) = &entry.quota_period {
            periods.insert(entry.id.clone(), period.clone());
        }
    }
    changed
}

fn apply_quota_checks(
    provider: &str,
    file: &mut ProviderFile,
    snapshots: &[CredentialQuerySnapshot],
    periods: &QueryPeriods,
    entries: &mut Vec<crate::provider_quota::ProviderQuotaEntry>,
) -> bool {
    let mut changed = false;
    entries.retain_mut(|result| {
        if result.credential_id == "local" {
            return true;
        }
        let Some(before) = snapshots.iter().find(|e| e.id == result.credential_id) else {
            return false;
        };
        let Some(current) = file.entries.iter_mut().find(|e| e.id == before.id) else {
            return false;
        };
        let same_web_login = provider == "kimi" && kimi_login::same_login(current, before);
        if (!same_web_login && current.secret != before.secret) || current.kind != before.kind
            || current.region != before.region || current.quota_period.as_ref() != periods.get(&before.id)
        {
            return false;
        }
        if current.label != before.label || current.quota_label_number.is_some_and(|n| n > 1) {
            let detail = result.label.strip_prefix(&before.label).unwrap_or_default();
            result.label = format!("{}{detail}", current.quota_label());
        }
        let ok = result.status == "ok";
        current.last_check = Some(CredentialCheck {
            status: if ok { "ok" } else { "error" }.into(),
            at: result.updated_at,
            message: if ok { None } else { result.message.as_ref().map(|m| m.chars().take(200).collect()) },
        });
        changed = true;
        true
    });
    changed
}

/// Recheck the file once for the entire batch. A late response must never
/// validate a replacement credential or bring a deleted account back.
pub(crate) fn finish_quota_query(
    provider: &str,
    snapshots: &[CredentialQuerySnapshot],
    periods: &QueryPeriods,
    entries: &mut Vec<crate::provider_quota::ProviderQuotaEntry>,
) -> Result<HashMap<String, String>, String> {
    let _guard = provider_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut file = load_provider(provider)?;
    if matches!(provider, "minimax" | "deepseek") && !file.entries.is_empty() {
        entries.retain(|e| e.credential_id != "local");
    }
    if apply_quota_checks(provider, &mut file, snapshots, periods, entries) {
        if let Err(e) = save_provider(provider, &file) {
            eprintln!("[agenthud-quota] 回写 {provider} 校验状态失败: {e}");
        }
    }
    // Save only the chosen remarks, without remote usernames added for display.
    Ok(file.entries.iter().filter(|e| periods.contains_key(&e.id))
        .map(|entry| (entry.id.clone(), entry.quota_label())).collect())
}

/// 手动回写校验状态。批量查询走 finish_quota_query。
pub(crate) fn record_check(
    provider: &str,
    id: &str,
    status: &str,
    message: Option<&str>,
) -> Result<(), String> {
    if !matches!(status, "ok" | "error") {
        return Err("无效的校验状态".to_string());
    }
    let _guard = provider_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut file = load_provider(provider)?;
    let idx = find_entry(&file, id).ok_or_else(|| "未找到该凭证".to_string())?;
    file.entries[idx].last_check = Some(CredentialCheck {
        status: status.to_string(),
        at: now_ms(),
        message: message.map(|m| m.chars().take(200).collect()),
    });
    save_provider(provider, &file)
}

// ============================================================
// Tauri commands
// ============================================================
// 全部文件 IO，统一 async + spawn_blocking（与 accounts 命令同款纪律），
// 避免同步命令在主线程执行时拖慢托盘/窗口事件。

/// 列出某 provider 的全部凭证（仅元数据 + 掩码，不含明文 secret）。
#[tauri::command]
pub async fn list_provider_credentials(
    provider: String,
) -> Result<Vec<CredentialMeta>, String> {
    tauri::async_runtime::spawn_blocking(move || list_meta(&provider))
        .await
        .map_err(|e| format!("读取凭证列表任务失败: {e}"))?
}

/// 添加一条凭证（secret 去首尾空白；label 为空时默认「凭证 N」）。
#[tauri::command]
pub async fn add_provider_credentials(
    provider: String,
    label: String,
    kind: String,
    secret: String,
    region: Option<String>,
) -> Result<CredentialMeta, String> {
    tauri::async_runtime::spawn_blocking(move || {
        add_entry(&provider, &label, &kind, &secret, region.as_deref(), |_| {})
    })
    .await
    .map_err(|e| format!("添加凭证任务失败: {e}"))?
}

/// 重置某 provider 的凭证文件（自愈损坏文件的入口；清除该服务全部已存
/// 凭证，前端二次确认后调用）。
#[tauri::command]
pub async fn reset_provider_credentials(provider: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || reset_provider(&provider))
        .await
        .map_err(|e| format!("重置凭证文件任务失败: {e}"))?
}

/// 更新凭证（secret 传 None/空串 = 不变更；编辑回显只有掩码，明文不外发）。
#[tauri::command]
pub async fn update_provider_credential(
    provider: String,
    id: String,
    label: Option<String>,
    secret: Option<String>,
    region: Option<String>,
) -> Result<CredentialMeta, String> {
    tauri::async_runtime::spawn_blocking(move || {
        update_entry(
            &provider,
            &id,
            label.as_deref(),
            secret.as_deref(),
            region.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("更新凭证任务失败: {e}"))?
}

/// 删除一条凭证（仅删本应用保存的记录，不动 provider 服务端）。
#[tauri::command]
pub async fn remove_provider_credentials(
    provider: String,
    id: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || remove_entry(&provider, &id))
        .await
        .map_err(|e| format!("删除凭证任务失败: {e}"))?
}

/// 回写最近一次校验状态（额度查询模块成功/失败后调用）。
#[tauri::command]
pub async fn record_credential_check(
    provider: String,
    id: String,
    status: String,
    message: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        record_check(&provider, &id, &status, message.as_deref())
    })
    .await
    .map_err(|e| format!("回写校验状态任务失败: {e}"))?
}

/// 该 provider 是否已有凭证（前端「有凭证自动显示 tab」判断）。
#[tauri::command]
pub async fn has_provider_credentials(provider: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || has_credentials(&provider))
        .await
        .map_err(|e| format!("查询凭证存在任务失败: {e}"))?
}

// Only report presence. A failing provider must not discard the others.
fn presence_batch(
    providers: Vec<String>,
    probe: impl Fn(&str) -> Result<bool, String>,
    grant: impl Fn() -> bool,
) -> std::collections::BTreeMap<String, bool> {
    let mut values = std::collections::BTreeMap::new();
    for provider in providers.into_iter().collect::<std::collections::BTreeSet<_>>() {
        let result = probe(&provider);
        if provider == "deepseek" {
            values.insert(provider, result.unwrap_or(false) || grant());
        } else if let Ok(present) = result {
            values.insert(provider, present);
        }
    }
    values
}

#[tauri::command]
pub async fn dashboard_presence(
    providers: Vec<String>,
) -> Result<std::collections::BTreeMap<String, bool>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        presence_batch(providers, has_credentials, crate::dsh::has_dsh_platform_grant)
    })
    .await
    .map_err(|e| format!("读取来源状态失败: {e}"))
}

// ============================================================
// 单元测试（纯函数部分；文件 IO 走 config_dir 不在测试范围）
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dashboard_presence_deduplicates_and_isolates_errors() {
        let calls = std::cell::Cell::new(0);
        let values = presence_batch(
            ["grok", "grok", "deepseek", "missing", "kimi"].map(String::from).to_vec(),
            |name| {
                calls.set(calls.get() + 1);
                match name {
                    "missing" | "deepseek" => Err("unavailable".into()),
                    _ => Ok(name == "grok"),
                }
            },
            || true,
        );
        assert_eq!(calls.get(), 4);
        assert!(values["grok"] && values["deepseek"]);
        assert!(!values["kimi"]);
        assert!(!values.contains_key("missing"));
    }

    // 端到端文件链路（手写 moonshot.json → has/list/mask → 删除 → presence
    // 翻转 → UI 添加路径 → 清理）已在开发机用临时测试实测通过后移除，
    // 避免长期测试反复写真实 ~/.agenthud/credentials/ 用户目录。

    #[test]
    fn provider_id_validation() {
        assert!(valid_provider("moonshot"));
        assert!(valid_provider("alibabatoken"));
        assert!(!valid_provider("")); // 空
        assert!(!valid_provider("Moonshot")); // 大写
        assert!(!valid_provider("my-provider")); // 连字符（防路径注入）
        assert!(!valid_provider("../zbar")); // 路径穿越
        assert!(!valid_provider("a".repeat(33).as_str())); // 超长
    }

    #[test]
    fn secret_mask_never_leaks_full_value() {
        // 长串：前 6 后 4
        assert_eq!(mask_secret("sk-1234567890abcdef"), "sk-123…cdef");
        // 短串：只露首尾 2 位
        assert_eq!(mask_secret("a"), "…");
        assert_eq!(mask_secret("abc"), "…");
        assert_eq!(mask_secret("1234567890"), "12…90");
        assert_eq!(mask_secret(""), "…");
        // 掩码永远短于明文（长串 6+1+4=11 < 明文）
        let m = mask_secret("sk-very-long-secret-value");
        assert!(m.chars().count() < "sk-very-long-secret-value".chars().count());
    }

    #[test]
    fn label_defaults_and_truncation() {
        assert_eq!(normalize_label("", 2), "凭证 2");
        assert_eq!(normalize_label("  ", 3), "凭证 3");
        assert_eq!(normalize_label(" Pro 订阅 ", 1), "Pro 订阅");
        let long = "x".repeat(50);
        assert_eq!(normalize_label(&long, 1).chars().count(), LABEL_MAX_CHARS);
    }

    #[test]
    fn secret_must_be_nonempty_after_trim() {
        assert!(normalize_secret("  ").is_err());
        assert!(normalize_secret(" sk-xxx ").is_ok());
        assert_eq!(normalize_secret(" sk-xxx ").unwrap(), "sk-xxx");
    }

    #[test]
    fn add_region_empty_normalizes_to_none() {
        // 无区域下拉的服务（前端 region 初始为空串）原样提交 Some("")：
        // 规范化为 None 后 valid_region 通过，添加不再报「无效的区域值」，
        // 入库 region 存 None
        assert_eq!(normalize_region(Some("")), None);
        assert_eq!(normalize_region(Some("   ")), None);
        assert_eq!(normalize_region(None), None);
        assert!(valid_region(normalize_region(Some("")).as_deref()));
        // 带空白的合法值 trim 后保留；非法值仍原样返回（由 valid_region 拒绝）
        assert_eq!(normalize_region(Some(" cn ")).as_deref(), Some("cn"));
        assert_eq!(normalize_region(Some("global")).as_deref(), Some("global"));
    }

    #[test]
    fn add_rejects_unknown_region_before_io() {
        // 非法区域值仍报错；region 校验位于 secret 校验与文件 IO 之前
        // （secret 传空串即证明未触达 normalize_secret 之后的写盘路径）
        let err = add_entry("deepseek", "x", "apiKey", "", Some("xx"), |_| {}).unwrap_err();
        assert_eq!(err, "无效的区域值");
    }

    #[test]
    fn disk_json_shape_round_trip() {
        // 磁盘契约：snake_case + version/entries（与手写的测试文件兼容）
        let raw = r#"{
            "version": 1,
            "entries": [
                {
                    "id": "abc-1",
                    "label": "Pro 订阅",
                    "kind": "apiKey",
                    "secret": "sk-1234567890abcdef",
                    "region": null,
                    "created_at": 1730000000000,
                    "updated_at": 1730000000000,
                    "last_check": null
                }
            ]
        }"#;
        let file: ProviderFile = serde_json::from_str(raw).unwrap();
        assert_eq!(file.entries.len(), 1);
        assert_eq!(file.entries[0].kind, "apiKey");
        // 前端元数据契约：camelCase + 掩码
        let meta = CredentialMeta::from(&file.entries[0]);
        let json = serde_json::to_value(&meta).unwrap();
        assert_eq!(json["maskedSecret"], "sk-123…cdef");
        assert_eq!(json["createdAt"], serde_json::json!(1730000000000i64));
        assert!(json.get("secret").is_none());
    }

    #[test]
    fn atomic_write_round_trip_and_tmp_cleanup() {
        // atomic_write 接收任意路径，用系统临时目录实测（不触碰真实
        // ~/.agenthud）：写入 → rename 后目标内容一致、临时文件已消失；
        // 覆盖写走同一链路（临时文件重建后再 rename）
        let dir = std::env::temp_dir()
            .join(format!("agenthud_atomic_write_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("cred.json");

        let contents = r#"{"secret":"sk-1234567890abcdef"}"#;
        atomic_write(&path, contents).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), contents);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);

        let updated = r#"{"secret":"sk-updated"}"#;
        atomic_write(&path, updated).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), updated);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);

        let blocked_path = dir.join("blocked.json");
        fs::create_dir(&blocked_path).unwrap();
        assert!(atomic_write(&blocked_path, updated).is_err());
        assert!(blocked_path.is_dir());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn has_credentials_three_branches() {
        // has_credentials_at 接收任意路径，用系统临时目录实测（不触碰真实
        // ~/.agenthud）：三分支语义——不存在 / 存在但损坏 / 正常
        let dir = std::env::temp_dir()
            .join(format!("agenthud_has_cred_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();

        // 1) 文件不存在 → 无凭证（首次添加前的正常态）
        assert!(!has_credentials_at(&dir.join("absent.json")));

        // 2a) 全 NUL 坏文件（写入中断事故形态：NTFS 已分配空间但数据未落盘）
        //     → 仍视为有凭证：presence 为 true 才能让 120s 轮询与错误 banner
        //     链路接上，故障不至于完全静默
        let corrupt = dir.join("corrupt.json");
        fs::write(&corrupt, vec![0u8; 400]).unwrap();
        assert!(has_credentials_at(&corrupt));

        // 2b) 非 UTF-8 乱码损坏（read_to_string 直接失败）→ 同分支
        let garbage = dir.join("garbage.json");
        fs::write(&garbage, [0xff, 0xfe, 0x00, 0x01]).unwrap();
        assert!(has_credentials_at(&garbage));

        // 2c) 合法 UTF-8 但不是 JSON（手改出错）→ 同分支
        let not_json = dir.join("not_json.json");
        fs::write(&not_json, "not a json").unwrap();
        assert!(has_credentials_at(&not_json));

        // 3a) 正常含凭证文件 → 有凭证
        let ok = dir.join("ok.json");
        fs::write(
            &ok,
            r#"{"version":1,"entries":[{"id":"a","label":"x","kind":"apiKey","secret":"sk-1234567890abcdef","region":null,"created_at":1,"updated_at":1}]}"#,
        )
        .unwrap();
        assert!(has_credentials_at(&ok));

        // 3b) 正常但 entries 为空（删空后保留的骨架）→ 无凭证
        let empty = dir.join("empty.json");
        fs::write(&empty, r#"{"version":1,"entries":[]}"#).unwrap();
        assert!(!has_credentials_at(&empty));

        fs::remove_dir_all(&dir).unwrap();
    }
}
