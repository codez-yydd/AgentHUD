use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

// 计费纯计算（含 ModelPrice 序列化契约）由独立 agenthud-core 提供，桌面
// 继续从这里取同一份 API；请勿在本文件另写公式。
pub use agenthud_core::pricing::{
    lookup_model_price, model_id_candidates, normalize_dots, price_cost, price_cost_and_parts,
    priced_cost_parts_for_model, source_is_separate, ModelPrice, PriceCostParts,
};

/// 完整价格配置：只存美元价（人民币按汇率自动折算，不再手工维护两套价格）。
/// 兼容旧版 pricing.json：其中已废弃的 cny 字段会被 serde 忽略，不影响解析。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PricingConfig {
    /// key = "model_id"，便于前端按模型查找
    pub usd: BTreeMap<String, ModelPrice>,
    /// 隐藏名单：价格设置页「删除」过的模型 id（serde default 兼容旧格式文件）。
    /// 仅用于把模型从列表与差异提醒中排除，不参与计费查找
    #[serde(default)]
    pub hidden: Vec<String>,
}

impl Default for PricingConfig {
    fn default() -> Self {
        Self {
            usd: BTreeMap::new(),
            hidden: Vec::new(),
        }
    }
}

/// 数据目录基名（ZBar → AgentHUD 更名：~/.zbar → ~/.agenthud）
const DATA_DIR_NAME: &str = ".agenthud";
/// 更名前的旧数据目录基名（迁移源，仅供迁移与旧路径自愈比对使用）
const LEGACY_DATA_DIR_NAME: &str = ".zbar";

/// 启动时一次性固定的数据基目录（migrate_data_dir 写入）：迁移成功或
/// 全新安装指向 ~/.agenthud；迁移失败回退 ~/.zbar（本次运行继续读旧
/// 数据，下次启动重试，应用绝不"失忆"）。未初始化（单测等未走 run()
/// 的场景）时按同样优先级即时解析，保证任何消费方拿到的都是"有数据的
/// 那一份"。
static BASE_DIR: OnceLock<PathBuf> = OnceLock::new();

/// ~/.agenthud/ 目录（更名前为 ~/.zbar，启动时自动迁移，见 migrate_data_dir）
pub fn config_dir() -> Result<PathBuf, String> {
    if let Some(dir) = BASE_DIR.get() {
        return Ok(dir.clone());
    }
    let home = dirs::home_dir().ok_or("无法定位用户主目录")?;
    Ok(resolve_base_dir(&home))
}

/// 旧数据目录 ~/.zbar（迁移源；仅供迁移与注入基目录/壁纸路径的旧值比对）
pub fn legacy_config_dir() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or("无法定位用户主目录")?;
    Ok(home.join(LEGACY_DATA_DIR_NAME))
}

/// 基目录即时解析（BASE_DIR 未初始化时的回退）：新目录存在优先；仅旧
/// 目录存在时用旧目录（与迁移失败的回退语义一致，避免读到空目录）；
/// 都不存在用新目录（全新安装）。
fn resolve_base_dir(home: &Path) -> PathBuf {
    let new_dir = home.join(DATA_DIR_NAME);
    if new_dir.is_dir() || !home.join(LEGACY_DATA_DIR_NAME).is_dir() {
        new_dir
    } else {
        home.join(LEGACY_DATA_DIR_NAME)
    }
}

// ============================================================
// 数据目录迁移（ZBar → AgentHUD 更名配套）
// ============================================================

/// 迁移结果（日志与单测断言用）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataDirOutcome {
    /// 旧目录不存在（全新安装或此前已完成迁移）：无操作，基目录 = 新目录
    Fresh,
    /// 同盘 rename 一步完成（原子、瞬间，保留全部权限位与隐藏文件）
    Renamed,
    /// rename 失败后的复制兜底：完整复制到临时目录再原子发布；旧目录保留不删
    Copied,
    /// 新旧目录同时存在：以新为准，不合并不动旧目录
    BothExist,
    /// rename 与复制兜底都失败：本次运行回退用旧目录（下次启动自动重试）
    FallbackOld,
}

/// 启动期数据目录迁移入口（run() 的 setup 最早期调用，必须早于任何
/// sqlite 打开、凭证读取、主题落盘与后台采集线程）。无论走哪条路径，
/// 都把最终基目录一次性固定进 BASE_DIR——失败时固定为旧目录，应用
/// 本次运行继续读旧数据；下次启动自动重试迁移。
pub fn migrate_data_dir() {
    let Some(home) = dirs::home_dir() else {
        // 无法定位主目录时 config_dir() 同样会失败，不固定 BASE_DIR
        eprintln!("[agenthud-migrate] 无法定位用户主目录，跳过数据目录迁移");
        return;
    };
    let (outcome, base) = migrate_data_dir_in(&home);
    let _ = BASE_DIR.set(base);
    match outcome {
        DataDirOutcome::Fresh => {
            eprintln!("[agenthud-migrate] 未发现旧数据目录 ~/.zbar，按全新安装使用 ~/.agenthud");
        }
        DataDirOutcome::Renamed => {
            eprintln!("[agenthud-migrate] 数据目录已原子迁移：~/.zbar → ~/.agenthud（rename）");
        }
        DataDirOutcome::Copied => {
            eprintln!(
                "[agenthud-migrate] 数据目录已复制迁移：~/.zbar → ~/.agenthud（rename 失败走复制兜底，旧目录保留未删）"
            );
        }
        DataDirOutcome::BothExist => {
            eprintln!(
                "[agenthud-migrate] 新旧数据目录同时存在，以 ~/.agenthud 为准（不合并、不动 ~/.zbar）"
            );
        }
        DataDirOutcome::FallbackOld => {
            eprintln!(
                "[agenthud-migrate] 数据目录迁移失败，本次运行回退使用 ~/.zbar（下次启动自动重试）"
            );
        }
    }
}

/// 迁移核心（显式 home 版，单测注入临时目录用；不触碰 BASE_DIR 与真实
/// 用户目录）。返回 (迁移路径, 最终基目录)。
pub(crate) fn migrate_data_dir_in(home: &Path) -> (DataDirOutcome, PathBuf) {
    let old_dir = home.join(LEGACY_DATA_DIR_NAME);
    let new_dir = home.join(DATA_DIR_NAME);
    if !old_dir.is_dir() {
        // 旧目录不存在（全新安装 / 此前已迁移完）：无操作
        return (DataDirOutcome::Fresh, new_dir);
    }
    if new_dir.is_dir() {
        // 新旧都在：以新为准，不合并不动旧（多见于上次复制兜底发布成功后
        // 用户又手动装过旧版等场景，数据归属以新目录为准）
        return (DataDirOutcome::BothExist, new_dir);
    }
    // 首选同盘原子 rename：瞬间完成，权限位与点开头隐藏文件一并保留
    match fs::rename(&old_dir, &new_dir) {
        Ok(()) => (DataDirOutcome::Renamed, new_dir),
        Err(e) => {
            eprintln!("[agenthud-migrate] 原子改名失败（{e}），改走复制兜底路径");
            match migrate_by_copy(&old_dir, &new_dir) {
                Ok(()) => (DataDirOutcome::Copied, new_dir),
                Err(e2) => {
                    eprintln!("[agenthud-migrate] 复制兜底也失败（{e2}），本次运行回退旧目录");
                    (DataDirOutcome::FallbackOld, old_dir)
                }
            }
        }
    }
}

/// 复制兜底：完整复制 old → ~/.agenthud.migrating 临时目录（含点开头
/// 的隐藏文件/目录），复制完成后 rename 原子发布为正式目录。任何失败
/// 都清理临时目录并上抛；**永不删除 old**——rename 失败的常见原因是旧
/// 目录内有文件被占用，此时数据仍在旧目录，删除即丢失。
fn migrate_by_copy(old_dir: &Path, new_dir: &Path) -> Result<(), String> {
    let tmp = new_dir.with_file_name(format!("{DATA_DIR_NAME}.migrating"));
    // 上次异常中断可能残留同名临时目录：它是本函数私有的中转站，先清再建
    if tmp.exists() {
        fs::remove_dir_all(&tmp)
            .map_err(|e| format!("清理上次残留的迁移临时目录失败: {e}"))?;
    }
    if let Err(e) = copy_dir_tree(old_dir, &tmp) {
        let _ = fs::remove_dir_all(&tmp);
        return Err(e);
    }
    // 发布前复查：并发场景下新目录可能已出现。此时放弃本次复制并以
    // Err 上抛，本次运行继续回退旧目录（不失忆）；下次启动迁移时命中
    // BothExist 分支，直接采用已存在的新目录完成切换
    if new_dir.exists() {
        let _ = fs::remove_dir_all(&tmp);
        return Err("发布前检测到 ~/.agenthud 已存在，放弃本次复制".to_string());
    }
    match fs::rename(&tmp, new_dir) {
        Ok(()) => Ok(()),
        Err(e) => {
            // 发布失败：清理临时目录（old 完好未动，下次启动重试）
            let _ = fs::remove_dir_all(&tmp);
            Err(format!("发布新数据目录失败: {e}"))
        }
    }
}

/// 递归复制目录树（含点开头的隐藏文件/目录——read_dir 天然返回它们，
/// 无需额外处理）。fs::copy 在 Unix 保留权限位（accounts 的 0700/0600
/// 加固随文件带走；Windows 无此语义，后续写入路径会重新加固）。符号
/// 链接按目标内容展开复制：数据目录内不应有链接，目录链接会让 fs::copy
/// 失败并使整体走回退路径，不做越界跟随。
fn copy_dir_tree(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建目录 {} 失败: {e}", dst.display()))?;
    let entries = fs::read_dir(src).map_err(|e| format!("读取目录 {} 失败: {e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("枚举 {} 失败: {e}", src.display()))?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let ftype = entry
            .file_type()
            .map_err(|e| format!("读取类型 {} 失败: {e}", from.display()))?;
        if ftype.is_dir() {
            copy_dir_tree(&from, &to)?;
        } else {
            // 常规文件与符号链接统一按内容复制（fs::copy 跟随链接目标）
            fs::copy(&from, &to).map_err(|e| format!("复制 {} 失败: {e}", from.display()))?;
        }
    }
    Ok(())
}

pub fn config_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("pricing.json"))
}

/// 读取价格配置；文件不存在则返回默认空配置（不报错）。
pub fn load_pricing() -> Result<PricingConfig, String> {
    let path = config_path()?;
    if !path.exists() {
        return Ok(PricingConfig::default());
    }
    let data = fs::read_to_string(&path)
        .map_err(|e| format!("读取价格配置失败: {e}"))?;
    serde_json::from_str::<PricingConfig>(&data)
        .map_err(|e| format!("解析价格配置失败: {e}"))
}

// Main window, tray and island read the same file. Compare bytes, not just
// length/mtime: a same-size external edit must be visible on the next read.
#[derive(Default)]
struct PriceReader {
    last: Mutex<Option<(PathBuf, Vec<u8>, Arc<PricingConfig>)>>,
}

impl PriceReader {
    fn read(&self, path: &Path) -> Result<Arc<PricingConfig>, String> {
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                self.clear();
                return Ok(Arc::default());
            }
            Err(err) => return Err(format!("读取价格配置失败: {err}")),
        };
        // Keep at most one ordinary price table. Never cache parse failures.
        let parse = |data: &[u8]| serde_json::from_slice::<PricingConfig>(data)
            .map(Arc::new).map_err(|e| format!("解析价格配置失败: {e}"));
        if bytes.len() > 2 * 1024 * 1024 {
            self.clear();
            return parse(&bytes);
        }
        let mut last = self.last.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((file, data, value)) = last.as_ref() {
            if file == path && data == &bytes {
                return Ok(Arc::clone(value));
            }
        }
        let value = parse(&bytes)?;
        *last = Some((path.to_owned(), bytes, Arc::clone(&value)));
        Ok(value)
    }

    fn clear(&self) {
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

static SHARED: OnceLock<PriceReader> = OnceLock::new();

pub(crate) fn shared_pricing() -> Result<Arc<PricingConfig>, String> {
    SHARED.get_or_init(PriceReader::default).read(&config_path()?)
}

/// 写入价格配置。
pub fn save_pricing(cfg: &PricingConfig) -> Result<(), String> {
    let dir = config_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    let path = config_path()?;
    let data = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("序列化价格配置失败: {e}"))?;
    fs::write(&path, data).map_err(|e| format!("写入价格配置失败: {e}"))?;
    if let Some(reader) = SHARED.get() { reader.clear(); }
    Ok(())
}

// ===== 内置参考价格表 + 差异检查（用于"检查更新"提示，绝不自动覆盖）=====

/// 编译期嵌入的内置参考价格表（public/pricing-defaults.json，USD/百万 token）。
/// 定价数据源自 cc-switch 开源项目的成本定价模块，另有新模型时在本文件补充发布。
const DEFAULTS_JSON: &str = include_str!("../../public/pricing-defaults.json");

/// 内置默认表的反序列化结构（多一个 version / note 字段）。
#[derive(Debug, Deserialize)]
struct PricingDefaults {
    #[serde(default)]
    version: String,
    #[serde(default)]
    usd: BTreeMap<String, ModelPrice>,
}

/// 读取内置默认表（解析失败时返回空表，保证不阻塞主流程）。
fn load_defaults() -> &'static PricingDefaults {
    static DEFAULTS: OnceLock<PricingDefaults> = OnceLock::new();
    DEFAULTS.get_or_init(|| serde_json::from_str::<PricingDefaults>(DEFAULTS_JSON).unwrap_or_else(|_| PricingDefaults {
        version: String::new(),
        usd: BTreeMap::new(),
    }))
}

/// 等价花费：同一组 token 在**调用方指定**的参考模型上的折算价。
#[derive(Debug, Clone, Serialize)]
pub struct EquivalentCost {
    /// 参考表里的模型 id（未命中内置表时不会出现在结果里）
    pub model_id: String,
    pub usd: f64,
    /// 同 USD × 当前汇率，前端按币种偏好直接取用（免去再传汇率）
    pub cny: f64,
}

/// 内置参考表里的一个模型（「等价花费」的模型选择器用）。
#[derive(Debug, Clone, Serialize)]
pub struct ReferenceModel {
    pub model_id: String,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
}

/// 参考价表 + 新鲜度（前端据此说明「这些价是哪来的」）。
#[derive(Debug, Clone, Serialize)]
pub struct ReferenceTable {
    /// 可选模型（按输入价降序）
    pub models: Vec<ReferenceModel>,
    /// models.dev 在线表最近一次抓取时间（ms）；None = 从未同步成功，
    /// 当前只有编译期快照 + 本地价格表兜底
    pub fetched_at: Option<i64>,
}

/// models.dev 缓存的有效期：超过就由后台线程重新拉一次
const REFERENCE_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;

/// 合并后的参考价表：**编译期快照打底 → models.dev 缓存覆盖 → 本地价格表覆盖**。
///
/// 优先级理由：
/// - 快照保证离线 / 首次启动就有条目（不能因为没网就一条都选不了）；
/// - models.dev 缓存是**运行时数据**，后台每天刷新一次——新模型发布后自动出现，
///   不需要发新版，这就是「内置表会过时」的解法；
/// - 用户自己在价格页配过的价最贴近实际账单（可能是折扣价），优先采信。
fn reference_usd() -> (BTreeMap<String, ModelPrice>, Option<i64>) {
    let mut map = load_defaults().usd.clone();
    let mut fetched_at = None;
    if let Ok(cache) = load_modelsdev_cache() {
        if !cache.usd.is_empty() {
            fetched_at = Some(cache.fetched_at);
            for (key, price) in cache.usd {
                merge_price(&mut map, &key, price);
            }
        }
    }
    if let Ok(user) = load_pricing() {
        for (key, price) in user.usd {
            // 用户表里三项全 0 的条目是「还没定价」的占位，不能当成免费参考价
            if price.input <= 0.0 && price.output <= 0.0 && price.cache_read <= 0.0 {
                continue;
            }
            merge_price(&mut map, &key, price);
        }
    }
    (map, fetched_at)
}

/// 按 key 写入参考表：大小写 / 点号归一后同名时**覆盖已有条目**而不是并存，
/// 否则选择器里会出现「GLM-4.6」和「glm-4.6」两条同一个模型。
fn merge_price(map: &mut BTreeMap<String, ModelPrice>, key: &str, price: ModelPrice) {
    if map.contains_key(key) {
        map.insert(key.to_string(), price);
        return;
    }
    let target = normalize_dots(&key.to_lowercase());
    let existing = map
        .keys()
        .find(|candidate| normalize_dots(&candidate.to_lowercase()) == target)
        .cloned();
    match existing {
        Some(existing) => {
            map.insert(existing, price);
        }
        None => {
            map.insert(key.to_string(), price);
        }
    }
}

/// 在参考表里查单价：复用 `model_id_candidates`（原始 → 去 provider 前缀）与
/// 点号归一兜底，与 `cost_for_source` 的查找口径一致——否则「CLAUDE-SONNET-4.5」
/// 这类写法在参考表里永远查不到。
fn reference_price<'a>(
    map: &'a BTreeMap<String, ModelPrice>,
    model_id: &str,
) -> Option<&'a ModelPrice> {
    for candidate in model_id_candidates(model_id) {
        if let Some(price) = map.get(candidate) {
            return Some(price);
        }
        let target = normalize_dots(&candidate.to_lowercase());
        if let Some((_, price)) = map
            .iter()
            .find(|(key, _)| normalize_dots(&key.to_lowercase()) == target)
        {
            return Some(price);
        }
    }
    None
}

/// 参考表全量模型（选择器用）：按输入价降序，同价按 id 稳定排序。
///
/// 刻意**不内置任何「推荐模型」清单**：谁值得对比由调用方决定——日志页拿
/// 当前范围内最常用的模型作默认，用户也可从这张表里改选。
pub fn reference_table() -> ReferenceTable {
    let (map, fetched_at) = reference_usd();
    let mut models: Vec<ReferenceModel> = map
        .into_iter()
        .map(|(model_id, price)| ReferenceModel {
            model_id,
            input: price.input,
            output: price.output,
            cache_read: price.cache_read,
        })
        .collect();
    models.sort_by(|a, b| {
        b.input
            .partial_cmp(&a.input)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.model_id.cmp(&b.model_id))
    });
    ReferenceTable { models, fetched_at }
}

/// models.dev 参考价后台刷新：启动 3 分钟后首刷，之后每 6 小时检查一次，
/// 缓存超过 24 小时才真正联网（一次约 5MB JSON）。失败只记日志，下轮再试。
///
/// 这条链路让「新模型发布」不再需要发版：模型一旦进入 models.dev 白名单厂商，
/// 当天下一次刷新就会出现在选择器与折算里；编译期快照退化为离线兜底。
pub fn spawn_reference_refresher() {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(180));
        loop {
            let stale = load_modelsdev_cache()
                .map(|cache| {
                    chrono::Utc::now().timestamp_millis() - cache.fetched_at
                        > REFERENCE_MAX_AGE_MS
                })
                .unwrap_or(true);
            if stale {
                match fetch_modelsdev_diff() {
                    Ok((_, fetched_at, from_cache)) => eprintln!(
                        "[agenthud-pricing] 参考价表刷新完成（{}，fetched_at={fetched_at}）",
                        if from_cache { "网络失败，沿用缓存" } else { "在线" }
                    ),
                    Err(e) => eprintln!("[agenthud-pricing] 参考价表后台刷新失败: {e}"),
                }
            }
            std::thread::sleep(std::time::Duration::from_secs(6 * 60 * 60));
        }
    });
}

/// 一组 token 在指定参考模型上的折算价（估算用，不参与任何计费）。
///
/// `model_ids` 由前端给：不在内置参考表里的 id **直接跳过**，绝不返回 0 值占位
/// （那会被误读成「免费」）；重复 id 只算一次，结果顺序跟随入参。
pub fn equivalent_costs(
    model_ids: &[String],
    separate: bool,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
    fx: f64,
) -> Vec<EquivalentCost> {
    let (map, _) = reference_usd();
    let mut out: Vec<EquivalentCost> = Vec::with_capacity(model_ids.len());
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for model_id in model_ids {
        if !seen.insert(model_id.as_str()) {
            continue;
        }
        let Some(price) = reference_price(&map, model_id) else {
            continue;
        };
        let usd = price_cost(
            separate,
            price,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            total_tokens,
        );
        out.push(EquivalentCost {
            model_id: model_id.clone(),
            usd,
            cny: usd * fx,
        });
    }
    out
}

/// 单条差异（模型级）：判定基准 = 内置表 USD 原始价。
/// new_models = 参考有、用户未配置；changed = 用户已配但三项不等。
#[derive(Debug, Clone, Serialize)]
pub struct PriceDiffItem {
    /// 模型 id
    pub model_id: String,
    /// 用户当前 USD 价格（新增模型时为 None）
    pub user: Option<ModelPrice>,
    /// 参考 USD 价格（每百万 token）
    pub default: ModelPrice,
    /// 变体名回退匹配时实际命中的参考表模型 id（如 "gpt-5.6-sol" 命中 "gpt-5"
    /// 的参考价），供前端标注"参考自 xxx"；精确/点号归一命中时为 None
    pub reference_id: Option<String>,
}

/// 完整差异结果
#[derive(Debug, Clone, Serialize)]
pub struct PricingDiff {
    /// 内置参考表版本号
    pub version: String,
    /// 新增模型（参考有、用户未配置），默认勾选应用
    pub new_models: Vec<PriceDiffItem>,
    /// USD 价格变动（用户已配但与参考不同），默认不勾选以保护用户自定义
    pub changed: Vec<PriceDiffItem>,
    /// 实际在用但「参考表与本地配置都没有价格」的模型（花费按 0 计，需手动补价）
    pub missing: Vec<String>,
}

/// 对比用户当前 pricing 与内置参考表，返回差异（纯本地对比，无网络请求）。
/// 判定"是否变动"只看 USD 原始价（价格都是显式写死的配置值，用 == 比较即可）。
///
/// `relevant`: 实际调用过 ∪ 用户已配置的模型 id —— **遍历主体**，
/// 保证实际在用但参考表没收录的模型也能以 missing 暴露出来。
pub fn diff_pricing(
    user: &PricingConfig,
    relevant: &std::collections::HashSet<String>,
) -> PricingDiff {
    let d = load_defaults();
    diff_with_reference(user, relevant, &d.usd, &d.version)
}

/// 参考价三级查找（解决 CLI 模型名与参考表收录名不一致的问题）：
/// - L1 精确 / 点号归一："claude-sonnet-4-5"（CLI 落盘名）与参考表的
///   "claude-sonnet-4.5" 是同一模型的两种写法，'.' 与 '-' 统一后比较，
///   视为精确命中、不标注来源；
/// - L2 渐进去尾回退："gpt-5.6-sol" → "gpt-5.6" → "gpt-5"，命中即停，
///   视为变体名（-sol/-terra/-air/-max/日期后缀等）匹配基础模型参考价，
///   返回命中 id 供条目标注"参考自 xxx"，由用户知情勾选；
/// - 均未命中 → missing（未配价警示）。
/// 从差异检查的遍历主体中剔除隐藏名单里的模型（价格设置页「删除」过的模型，
/// 即使数据库仍出现过也不再进入 new/changed/missing 任何提醒）。
/// 匹配口径与 diff 一致：小写 + 点号归一（"GPT-4.1" 与 hidden 里的 "gpt-4-1"
/// 视为同一模型）。纯函数，供 collect_relevant_models（lib.rs）与单测复用。
pub(crate) fn filter_hidden_models(
    relevant: std::collections::HashSet<String>,
    hidden: &[String],
) -> std::collections::HashSet<String> {
    if hidden.is_empty() {
        return relevant;
    }
    let hidden_keys: std::collections::HashSet<String> = hidden
        .iter()
        .map(|h| normalize_dots(&h.to_lowercase()))
        .collect();
    relevant
        .into_iter()
        .filter(|id| {
            // 与价格查找同口径（见 model_id_candidates）：原始 id 未命中时再看
            // 去掉 provider 前段的形态，否则用户按裸模型名隐藏过的模型会因落盘
            // 带前缀而反复冒出来提醒
            !model_id_candidates(id)
                .iter()
                .any(|c| hidden_keys.contains(&normalize_dots(&c.to_lowercase())))
        })
        .collect()
}

/// 点号归一索引：归一 key → 参考表原始 key（参考表 key 全小写）
fn build_norm_index(map: &BTreeMap<String, ModelPrice>) -> BTreeMap<String, String> {
    map.iter()
        .filter(|(k, _)| k.contains('.'))
        .map(|(k, _)| (normalize_dots(k), k.clone()))
        .collect()
}

/// L1 查找：精确 → 点号归一。命中视为"参考表收录了该模型"。
fn lookup_exact<'a>(
    map: &'a BTreeMap<String, ModelPrice>,
    norm: &BTreeMap<String, String>,
    lc: &str,
) -> Option<&'a ModelPrice> {
    if let Some(p) = map.get(lc) {
        return Some(p);
    }
    norm.get(&normalize_dots(lc)).and_then(|orig| map.get(orig))
}

/// L2 查找：渐进去尾回退（'-' 与 '.' 都算分段边界，如 "gpt-5.6-sol" → "gpt-5.6"
/// → "gpt-5"），每级同时尝试原始与点号归一形态，命中即停。
/// 返回 (参考价, 命中的参考表模型 id)。
fn lookup_variant<'a>(
    map: &'a BTreeMap<String, ModelPrice>,
    norm: &BTreeMap<String, String>,
    lc: &str,
) -> Option<(&'a ModelPrice, String)> {
    let mut cur = lc.to_string();
    loop {
        // 取最靠右的 '-' 或 '.' 作为切点，保证每段（含点号段）都能被剥掉
        let cut = cur.rfind('-').max(cur.rfind('.'));
        let Some(pos) = cut else { break };
        cur.truncate(pos);
        if let Some(p) = map.get(&cur) {
            return Some((p, cur));
        }
        if let Some(orig) = norm.get(&normalize_dots(&cur)) {
            if let Some(p) = map.get(orig) {
                return Some((p, orig.clone()));
            }
        }
    }
    None
}

/// 纯对比逻辑（便于测试）：参考价 map 的 key 需为小写模型 id。
/// 判定基准 = 参考表 USD 原始价。
fn diff_with_reference(
    user: &PricingConfig,
    relevant: &std::collections::HashSet<String>,
    ref_usd: &BTreeMap<String, ModelPrice>,
    version: &str,
) -> PricingDiff {
    // 小写归一：db 里的 model_id 大小写可能与参考表不一致（参考表全小写）。
    // 用户配置按「小写 + 点号归一」建索引：db 原始 id 能命中用户以另一种大小写
    // 或点号/连字符形态保存的价格（手输 claude-sonnet-4.5 ↔ db 的 claude-sonnet-4-5）
    let user_usd: BTreeMap<String, &ModelPrice> = user
        .usd
        .iter()
        .map(|(k, v)| (normalize_dots(&k.to_lowercase()), v))
        .collect();
    let norm_usd = build_norm_index(ref_usd);

    let mut new_models = Vec::new();
    let mut changed = Vec::new();
    let mut missing = Vec::new();
    let mut relevant_sorted: Vec<&String> = relevant.iter().collect();
    relevant_sorted.sort();
    // relevant 可能同时含同一模型的多种形态（db 原始 id + 用户配置 key，
    // 大小写或点号/连字符写法不同），归一去重避免同一模型输出多条条目
    let mut seen = std::collections::HashSet::new();

    for model_id in relevant_sorted {
        let lc = model_id.to_lowercase();
        let key = normalize_dots(&lc);
        if !seen.insert(key.clone()) {
            continue;
        }
        // 候选形态：原始 id 优先，其次去掉 provider 前段（见 model_id_candidates）。
        // 「用户是否已配价」与 L1/L2 都按同一候选序列查找——否则落盘带
        // provider 前缀时，用户明明按裸模型名配过价，也会被误报成「新增模型」
        let cands: Vec<String> = model_id_candidates(model_id)
            .into_iter()
            .map(|c| c.to_lowercase())
            .collect();
        let user_u: Option<ModelPrice> = cands
            .iter()
            .find_map(|c| user_usd.get(&normalize_dots(c)).map(|p| (*p).clone()));

        // L1（精确/点号归一）命中：参考表收录了该模型，正常走 new/changed 判定
        if let Some(default_usd) = cands
            .iter()
            .find_map(|c| lookup_exact(ref_usd, &norm_usd, c))
        {
            let item = |user: Option<ModelPrice>| PriceDiffItem {
                model_id: model_id.clone(),
                user,
                default: default_usd.clone(),
                reference_id: None,
            };

            match user_u {
                // 已配 USD：三项不等才提示变动（默认不勾，保护用户自定义）
                Some(u) => {
                    let same = u.input == default_usd.input
                        && u.output == default_usd.output
                        && u.cache_read == default_usd.cache_read
                        && u.cache_write == default_usd.cache_write;
                    if !same {
                        changed.push(item(Some(u)));
                    }
                }
                // 未配置 → 新增模型（默认勾选，一键应用参考价）
                None => {
                    new_models.push(item(None));
                }
            }
            continue;
        }

        // L1 未命中但本地已配 → 用户自定义价格，不用近似参考去打扰
        if user_u.is_some() {
            continue;
        }
        // L2 变体回退：未配置模型拿基础模型参考价兜底（如 gpt-5.6-sol → gpt-5），
        // 条目标注实际参考来源，默认勾选、由用户知情决定是否应用
        if let Some((usd_ref, hit_id)) = cands
            .iter()
            .find_map(|c| lookup_variant(ref_usd, &norm_usd, c))
        {
            new_models.push(PriceDiffItem {
                model_id: model_id.clone(),
                user: None,
                default: usd_ref.clone(),
                reference_id: Some(hit_id),
            });
            continue;
        }
        // 三级均未命中 → missing（花费按 0，最该提醒手动补价）
        missing.push(model_id.clone());
    }

    PricingDiff {
        version: version.to_string(),
        new_models,
        changed,
        missing,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_reader_detects_same_size_edits_errors_and_removal() {
        let reader = PriceReader::default();
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("pricing.json");
        let mut cfg = PricingConfig::default();
        cfg.usd.insert("demo".into(), price(1., 2., 0.));
        fs::write(&path, serde_json::to_vec(&cfg).unwrap()).unwrap();
        let first = reader.read(&path).unwrap();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| assert!(Arc::ptr_eq(&first, &reader.read(&path).unwrap())));
            }
        });
        cfg.usd.get_mut("demo").unwrap().input = 9.;
        fs::write(&path, serde_json::to_vec(&cfg).unwrap()).unwrap();
        assert_eq!(reader.read(&path).unwrap().usd["demo"].input, 9.);
        assert_eq!(first.usd["demo"].input, 1.);
        fs::write(&path, "{").unwrap();
        assert!(reader.read(&path).is_err());
        fs::remove_file(&path).unwrap();
        assert!(reader.read(&path).unwrap().usd.is_empty());
        fs::write(&path, serde_json::to_vec(&cfg).unwrap()).unwrap();
        assert_eq!(reader.read(&path).unwrap().usd, cfg.usd);
    }

    #[test]
    fn compare_shared_price_reads() {
        let reader = PriceReader::default();
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("pricing.json");
        fs::write(&path, DEFAULTS_JSON).unwrap();
        let first = reader.read(&path).unwrap();
        let start = std::time::Instant::now();
        for _ in 0..30 {
            let data = fs::read_to_string(&path).unwrap();
            assert_eq!(serde_json::from_str::<PricingConfig>(&data).unwrap().usd.len(), first.usd.len());
        }
        let full = start.elapsed();
        let start = std::time::Instant::now();
        for _ in 0..30 {
            assert!(Arc::ptr_eq(&first, &reader.read(&path).unwrap()));
        }
        eprintln!("30 reads: full {full:?}, shared {:?}", start.elapsed());
    }

    fn price(input: f64, output: f64, cache_read: f64) -> ModelPrice {
        ModelPrice {
            input,
            output,
            cache_read,
            cache_write: None,
        }
    }

    /// diff 分类：new / changed / missing + 大小写归一
    #[test]
    fn diff_classifies_new_changed_missing() {
        let mut user = PricingConfig::default();
        // glm-4.5：与参考一致 → 无条目
        user.usd.insert("glm-4.5".into(), price(0.7, 2.1, 0.07));
        // glm-4-air：与参考不同 → changed
        user.usd.insert("glm-4-air".into(), price(0.1, 0.4, 0.01));
        // gpt-5：用户小写配置 + relevant 混入 db 大写形态，归一后一致 → 无条目
        user.usd.insert("gpt-5".into(), price(1.25, 10.0, 0.125));

        let relevant: std::collections::HashSet<String> = [
            "glm-4.5".to_string(),
            "GLM-4.6".to_string(), // 数据库大写，未配置 → 新增（保留 db 原始 id）
            "glm-4-air".to_string(),
            "GPT-5".to_string(), // 与用户小写 key 归一去重
            "gpt-5".to_string(),
            "glm-x-new".to_string(), // 实际在用但参考表与本地都无 → missing
        ]
        .into_iter()
        .collect();

        let ref_usd = BTreeMap::from([
            ("glm-4.5".to_string(), price(0.7, 2.1, 0.07)),
            ("glm-4.6".to_string(), price(0.6, 2.2, 0.11)),
            ("glm-4-air".to_string(), price(0.11, 0.42, 0.011)),
            ("gpt-5".to_string(), price(1.25, 10.0, 0.125)),
        ]);

        let diff = diff_with_reference(&user, &relevant, &ref_usd, "test");

        // 新增：仅 glm-4.6（gpt-5 归一后已配置）
        assert_eq!(diff.new_models.len(), 1);
        assert_eq!(diff.new_models[0].model_id, "GLM-4.6");
        assert_eq!(diff.new_models[0].default, price(0.6, 2.2, 0.11));
        // 变动：仅 glm-4-air（三项不等）
        assert_eq!(diff.changed.len(), 1);
        assert_eq!(diff.changed[0].model_id, "glm-4-air");
        assert_eq!(diff.changed[0].user, Some(price(0.1, 0.4, 0.01)));
        // missing：glm-x-new
        assert_eq!(diff.missing, vec!["glm-x-new".to_string()]);
        assert_eq!(diff.version, "test");
    }

    /// 变体名三级匹配：点号归一视为精确、去尾回退标注参考来源、已配置不近似打扰
    #[test]
    fn diff_matches_variant_model_names() {
        let user = PricingConfig::default();
        // 场景数据：参考表只有基础模型（模拟 gpt-5.6 系列尚未收录）
        let ref_usd = BTreeMap::from([
            ("gpt-5".to_string(), price(1.25, 10.0, 0.125)),
            ("gpt-5.5".to_string(), price(1.5, 12.0, 0.15)),
            ("claude-sonnet-4.5".to_string(), price(3.0, 15.0, 0.3)),
            ("glm-4.5".to_string(), price(0.5, 2.0, 0.05)),
        ]);

        let relevant: std::collections::HashSet<String> = [
            "gpt-5.6-sol".to_string(),          // 两级去尾 → gpt-5，标注参考来源
            "gpt-5.6-terra".to_string(),        // 同上
            "gpt-5.5-codex-low".to_string(),    // 一级去尾 → gpt-5.5（含点号，直接命中）
            "claude-sonnet-4-5".to_string(),    // 点号归一 → claude-sonnet-4.5，视为精确
            "glm-4.5-air".to_string(),          // 一级去尾 → glm-4.5
            "glm-x-unknown".to_string(),        // 三级均 miss → missing
        ]
        .into_iter()
        .collect();

        let diff = diff_with_reference(&user, &relevant, &ref_usd, "test");

        assert_eq!(diff.new_models.len(), 5, "五个未配置模型都应有参考价");
        let by_id: std::collections::HashMap<&str, &PriceDiffItem> = diff
            .new_models
            .iter()
            .map(|i| (i.model_id.as_str(), i))
            .collect();
        // 点号归一命中视为精确，不标注来源
        assert_eq!(by_id["claude-sonnet-4-5"].reference_id, None);
        assert_eq!(by_id["claude-sonnet-4-5"].default, price(3.0, 15.0, 0.3));
        // 去尾回退命中标注实际参考来源
        assert_eq!(by_id["gpt-5.6-sol"].reference_id, Some("gpt-5".to_string()));
        assert_eq!(by_id["gpt-5.6-terra"].reference_id, Some("gpt-5".to_string()));
        assert_eq!(
            by_id["gpt-5.5-codex-low"].reference_id,
            Some("gpt-5.5".to_string())
        );
        assert_eq!(by_id["glm-4.5-air"].reference_id, Some("glm-4.5".to_string()));
        assert_eq!(by_id["gpt-5.6-sol"].default, price(1.25, 10.0, 0.125));
        // 三级均 miss → missing
        assert_eq!(diff.missing, vec!["glm-x-unknown".to_string()]);
    }

    /// 已配置的变体模型不被近似参考打扰：用户给 gpt-5.6-sol 手动配过价时，
    /// 不拿 gpt-5 的参考价去提示变动（近似参考只服务未配置模型的首次配价）
    #[test]
    fn diff_skips_configured_variant_models() {
        let mut user = PricingConfig::default();
        user.usd.insert(
            "gpt-5.6-sol".to_string(),
            price(1.25, 10.0, 0.125),
        );
        let ref_usd = BTreeMap::from([("gpt-5".to_string(), price(2.0, 20.0, 0.2))]);

        let relevant: std::collections::HashSet<String> =
            ["gpt-5.6-sol".to_string()].into_iter().collect();
        let diff = diff_with_reference(&user, &relevant, &ref_usd, "test");

        assert!(diff.new_models.is_empty());
        assert!(diff.changed.is_empty(), "不拿基础模型参考价判变动");
        assert!(diff.missing.is_empty(), "已配置不算 missing");
    }

    /// 用户手输点号形态（claude-sonnet-4.5）与 db 连字符形态（claude-sonnet-4-5）
    /// 视为同一模型：已配置不误报新增，应用后收敛为单一 key
    #[test]
    fn diff_normalizes_user_dot_notation() {
        let mut user = PricingConfig::default();
        // 用户照抄参考表形态手动配置的价格
        user.usd.insert("claude-sonnet-4.5".to_string(), price(3.0, 15.0, 0.3));

        let relevant: std::collections::HashSet<String> = [
            "claude-sonnet-4-5".to_string(), // db 落盘形态
            "claude-sonnet-4.5".to_string(),  // 用户配置 key（归一后与上一条同模型）
        ]
        .into_iter()
        .collect();
        let ref_usd = BTreeMap::from([("claude-sonnet-4.5".to_string(), price(3.0, 15.0, 0.3))]);

        let diff = diff_with_reference(&user, &relevant, &ref_usd, "test");
        // 已配置（点号形态命中）且与参考一致 → 不产出任何条目
        assert!(diff.new_models.is_empty(), "用户点号配置应被识别，不误报新增");
        assert!(diff.changed.is_empty());
        assert!(diff.missing.is_empty());

        // 应用写入连字符形态时收敛掉点号旧 key
        let mut map = BTreeMap::from([("claude-sonnet-4.5".to_string(), price(1.0, 5.0, 0.1))]);
        collapse_insert(&mut map, "claude-sonnet-4-5", price(3.0, 15.0, 0.3));
        assert_eq!(map.len(), 1, "点号/连字符形态应收敛为单一 key");
        assert!(map.contains_key("claude-sonnet-4-5"));
    }

    /// apply_updates 写入前收敛同模型大小写重复 key：
    /// 否则归一索引取旧值、应用写入新形态，changed 条目应用后仍不清零
    #[test]
    fn collapse_insert_removes_case_variants() {
        let mut map = BTreeMap::from([
            ("glm-4.6".to_string(), price(0.6, 2.2, 0.11)), // 手输小写旧值
            ("gpt-5".to_string(), price(1.25, 10.0, 0.125)), // 无关模型，应保留
        ]);
        collapse_insert(&mut map, "GLM-4.6", price(0.35, 1.4, 0.035));
        assert_eq!(map.len(), 2, "同模型应收敛为单一 key");
        assert_eq!(map.get("GLM-4.6"), Some(&price(0.35, 1.4, 0.035)));
        assert!(map.get("glm-4.6").is_none(), "旧小写形态应被清除");
        assert!(map.contains_key("gpt-5"), "其他模型不受影响");
    }

    /// 内置参考表可解析且条目非空（防止 JSON 格式损坏后静默退化为空表）
    #[test]
    fn builtin_defaults_load_nonempty() {
        let d = load_defaults();
        assert!(!d.version.is_empty(), "内置表应带版本号");
        assert!(d.usd.len() > 100, "内置表条目异常少: {}", d.usd.len());
        // 关键模型抽查（数据源自 cc-switch 成本定价模块）
        assert_eq!(d.usd["gpt-5.6-sol"], price(5.0, 30.0, 0.5));
        assert_eq!(d.usd["glm-4.6"], price(0.6, 2.2, 0.11));
        assert_eq!(d.usd["claude-sonnet-5"], price(3.0, 15.0, 0.3));
        assert!(d.usd.contains_key("glm-4.5"), "Z.ai 特有模型应保留");
    }

    /// models.dev 解析（白名单 + 真实接口形态的小样例）：
    /// 白名单外厂商跳过、key 取 "/" 最后一段并小写、cost 缺失字段按 0
    #[test]
    fn modelsdev_parse_filters_whitelist_and_normalizes_keys() {
        // 样例结构照 /tmp/modelsdev.json 实测：顶层按 provider 分组，
        // 模型带 cost{input,output,cache_read,cache_write}（cache_write 不入库）
        let sample = r#"{
            "deepinfra": { "models": {
                "meta-llama/Llama-3.3-70B-Instruct-Turbo": {
                    "cost": { "input": 0.01, "output": 0.02, "cache_read": 0.001 }
                }
            }},
            "zai": { "models": {
                "glm-4.6": { "cost": { "input": 0.6, "output": 2.2, "cache_read": 0.11, "cache_write": 0.0 } },
                "GLM-4.5-Air": { "cost": { "input": 0.11, "output": 0.42 } }
            }},
            "anthropic": { "models": {
                "claude-sonnet-4-5": { "cost": { "input": 3.0, "output": 15.0, "cache_read": 0.3 } },
                "org-prefix/claude-haiku-4-5": { "cost": { "input": 1.0, "output": 5.0, "cache_read": 0.1 } }
            }},
            "openai": { "models": {
                "gpt-image-1": { "id": "gpt-image-1" },
                "gpt-image-2": { "cost": null }
            }},
            "moonshotai-cn": { "models": {
                "kimi-k2.7-code": { "cost": { "input": 1.0, "output": 5.0, "cache_read": 0.1 } }
            }},
            "qwen": {}
        }"#;
        let root: serde_json::Value = serde_json::from_str(sample).unwrap();
        let m = parse_modelsdev_prices(&root);

        // 白名单外（deepinfra）不收录
        assert!(!m.contains_key("llama-3.3-70b-instruct-turbo"), "白名单外厂商应跳过");
        // 白名单内但无 models 的厂商（qwen）自然跳过，不影响其他厂商
        assert_eq!(m.get("glm-4.6"), Some(&ModelPrice { cache_write: Some(0.0), ..price(0.6, 2.2, 0.11) }));
        // 模型 id 大写归一小写；cost 缺 cache_read 按 0
        assert_eq!(m.get("glm-4.5-air"), Some(&price(0.11, 0.42, 0.0)));
        // 带 org 前缀的 id 取 "/" 最后一段
        assert_eq!(m.get("claude-haiku-4-5"), Some(&price(1.0, 5.0, 0.1)));
        assert_eq!(m.get("claude-sonnet-4-5"), Some(&price(3.0, 15.0, 0.3)));
        // Moonshot 官方价实际挂在 moonshotai / moonshotai-cn（moonshot id 不存在）
        assert_eq!(m.get("kimi-k2.7-code"), Some(&price(1.0, 5.0, 0.1)));
        // 完全没有 cost 的条目（官方未公布价格）跳过，不生成全 0 参考价
        assert!(!m.contains_key("gpt-image-1"), "无 cost 的条目应跳过");
        // cost 为 JSON null 同样视为未公布，跳过不生成全 0 参考价
        assert!(!m.contains_key("gpt-image-2"), "cost=null 的条目应跳过");
    }

    /// 同一 key 重复（多家厂商各有一份同 id 价）保留首个，且
    /// 提取结果可直接喂给 diff_with_reference 当参考表
    #[test]
    fn modelsdev_duplicate_key_keeps_first_and_feeds_diff() {
        let sample = r#"{
            "openai": { "models": {
                "gpt-5": { "cost": { "input": 1.25, "output": 10.0, "cache_read": 0.125 } }
            }},
            "azure": { "models": {
                "gpt-5": { "cost": { "input": 9.9, "output": 9.9, "cache_read": 9.9 } }
            }}
        }"#;
        let root: serde_json::Value = serde_json::from_str(sample).unwrap();
        let ref_usd = parse_modelsdev_prices(&root);
        assert_eq!(
            ref_usd.get("gpt-5"),
            Some(&price(1.25, 10.0, 0.125)),
            "重复 key 应保留首个（openai）"
        );

        // 提取表可作为 diff_with_reference 的参考表（在线同步的复用路径）：
        // 未配置 → new，参考表与本地都没有 → missing。
        // 注意第二个 id 不能形如 "gpt-5-xxx"——变体名回退会命中 gpt-5 进 new
        let user = PricingConfig::default();
        let relevant: std::collections::HashSet<String> =
            ["gpt-5".to_string(), "totally-unknown".to_string()]
                .into_iter()
                .collect();
        let diff = diff_with_reference(&user, &relevant, &ref_usd, MODELSDEV_VERSION);
        assert_eq!(diff.new_models.len(), 1);
        assert_eq!(diff.new_models[0].model_id, "gpt-5");
        assert_eq!(diff.new_models[0].default, price(1.25, 10.0, 0.125));
        // 参考表没有的模型照常走 missing
        assert_eq!(diff.missing, vec!["totally-unknown".to_string()]);
        assert_eq!(diff.version, "models.dev");

        let mut configured = PricingConfig::default();
        configured.usd.insert("gpt-5".to_string(), price(2.0, 8.0, 0.1));
        let diff = diff_with_reference(&configured, &relevant, &ref_usd, MODELSDEV_VERSION);
        assert_eq!(diff.changed.len(), 1, "与官方价不同应报 changed");
        assert_eq!(diff.changed[0].default, price(1.25, 10.0, 0.125));
    }

    /// 旧格式 pricing.json（无 hidden 字段）可正常解析：serde default 补空名单，
    /// 向后兼容存量用户文件
    #[test]
    fn pricing_config_parses_legacy_json_without_hidden() {
        let legacy = r#"{
            "usd": {
                "gpt-5": { "input": 1.25, "output": 10.0, "cache_read": 0.125 },
                "glm-4.6": { "input": 0.6, "output": 2.2, "cache_read": 0.11 }
            },
            "cny": { "gpt-5": { "input": 9.0, "output": 72.0, "cache_read": 0.9 } }
        }"#;
        let cfg: PricingConfig = serde_json::from_str(legacy).unwrap();
        assert_eq!(cfg.usd.len(), 2);
        assert_eq!(cfg.usd["gpt-5"], price(1.25, 10.0, 0.125));
        assert!(cfg.hidden.is_empty(), "旧格式无 hidden 字段应解析为空名单");
        // 废弃 cny 字段被 serde 忽略，不进任何字段；usd 为 BTreeMap 按键序序列化
        assert_eq!(
            serde_json::to_string(&cfg).unwrap(),
            r#"{"usd":{"glm-4.6":{"input":0.6,"output":2.2,"cache_read":0.11},"gpt-5":{"input":1.25,"output":10.0,"cache_read":0.125}},"hidden":[]}"#
        );
    }

    /// 隐藏名单过滤：filter_hidden_models 剔除命中归一口径的模型（含大小写/
    /// 点号变体写法），过滤后的遍历主体进 diff 时 new/changed/missing 全无该模型
    #[test]
    fn hidden_models_filtered_out_of_diff() {
        let mut user = PricingConfig::default();
        user.usd.insert("glm-4-air".into(), price(0.1, 0.4, 0.01));
        // 用户把 gpt-4.1 配了价又从列表删除：usd 条目已被前端清掉，
        // hidden 里记录 db 形态 gpt-4-1
        user.hidden = vec!["gpt-4-1".to_string(), "glm-x-new".to_string()];

        let relevant: std::collections::HashSet<String> = [
            "GLM-4.6".to_string(),   // 未隐藏、未配置 → new（应保留）
            "GPT-4-1".to_string(),   // hidden "gpt-4-1" 的大写变体 → 应剔除
            "gpt-4.1".to_string(),   // hidden 的点号形态 → 应剔除
            "glm-4-air".to_string(), // 已配置且与参考不同 → changed（应保留）
            "GLM-X-NEW".to_string(), // hidden "glm-x-new" 的大写形态 → 应剔除
        ]
        .into_iter()
        .collect();

        let ref_usd = BTreeMap::from([
            ("glm-4.6".to_string(), price(0.6, 2.2, 0.11)),
            ("gpt-4.1".to_string(), price(2.0, 8.0, 0.4)),
            ("glm-4-air".to_string(), price(0.11, 0.42, 0.011)),
        ]);

        // 模拟 collect_relevant_models 末尾的过滤调用
        let filtered = filter_hidden_models(relevant, &user.hidden);
        let diff = diff_with_reference(&user, &filtered, &ref_usd, "test");

        // 隐藏模型不出现在任何差异条目
        assert!(
            !diff.new_models.iter().any(|i| i.model_id.to_lowercase().contains("gpt-4")),
            "隐藏模型不应出现在 new：{:?}",
            diff.new_models.iter().map(|i| &i.model_id).collect::<Vec<_>>()
        );
        assert!(
            !diff.changed.iter().any(|i| i.model_id.to_lowercase().contains("gpt-4")),
            "隐藏模型不应出现在 changed"
        );
        assert!(
            !diff.missing.iter().any(|m| m.to_lowercase().contains("gpt-4")),
            "隐藏模型不应出现在 missing"
        );
        // 未隐藏模型的正常提醒不受影响
        assert_eq!(diff.new_models.len(), 1);
        assert_eq!(diff.new_models[0].model_id, "GLM-4.6");
        assert_eq!(diff.new_models[0].user, None);
        assert_eq!(diff.new_models[0].default, price(0.6, 2.2, 0.11));
        assert_eq!(diff.new_models[0].reference_id, None);
        assert_eq!(diff.changed.len(), 1);
        assert_eq!(diff.changed[0].model_id, "glm-4-air");
        // 隐藏的 glm-x-new 不再以 missing 提醒
        assert!(diff.missing.is_empty());

        // 空名单直通：不过滤任何条目（常见路径零开销）
        let keep: std::collections::HashSet<String> = ["a".to_string()].into_iter().collect();
        assert_eq!(filter_hidden_models(keep, &[]).len(), 1);
    }

    /// 候选形态：原始 id 恒为首位；只在含 "/" 时追加「去掉首段」的形态；
    /// 模型名自身带 "/" 时保留其余部分（`provider/a/b` → `a/b`），
    /// 绝不取最后一段（那会把模型名截断成 `b`）。
    #[test]
    fn model_id_candidates_never_truncates_model_name() {
        assert_eq!(model_id_candidates("glm-5.3-flash"), vec!["glm-5.3-flash"]);
        assert_eq!(
            model_id_candidates("zhipuai-coding-plan/glm-5.3-flash"),
            vec!["zhipuai-coding-plan/glm-5.3-flash", "glm-5.3-flash"],
            "带 provider 前缀时应追加裸模型名候选，且原始 id 优先"
        );
        assert_eq!(
            model_id_candidates("provider/a/b"),
            vec!["provider/a/b", "a/b"],
            "按首个 '/' 切分，保留模型名自身的 '/'"
        );
        assert_eq!(
            model_id_candidates("stealth/ox-alpha"),
            vec!["stealth/ox-alpha", "ox-alpha"],
            "名字自带 '/' 的模型：原始形态仍为首选"
        );
        // 边界：首段为空 / 尾段为空时不产出空候选
        assert_eq!(model_id_candidates("/glm"), vec!["/glm"]);
        assert_eq!(model_id_candidates("zhipuai/"), vec!["zhipuai/"]);
    }

    /// 落盘带 provider 前缀的模型（Kimi Code 的 usage.record.model =
    /// "zhipuai-coding-plan/glm-5.3-flash"）应能对上用户按裸模型名配置的价格，
    /// 从而不再被误报成「新增模型 / 缺失价格」。
    #[test]
    fn diff_matches_provider_prefixed_model_id() {
        let mut user = PricingConfig::default();
        user.usd.insert("GLM-5.3-Flash".into(), price(0.3, 1.2, 0.03));
        let relevant: std::collections::HashSet<String> =
            ["zhipuai-coding-plan/glm-5.3-flash".to_string()]
                .into_iter()
                .collect();
        let ref_usd = BTreeMap::from([("glm-5.3-flash".to_string(), price(0.3, 1.2, 0.03))]);

        let diff = diff_with_reference(&user, &relevant, &ref_usd, "test");
        assert!(diff.new_models.is_empty(), "已配价却被当成新增模型");
        assert!(diff.changed.is_empty(), "价格一致不应报变动");
        assert!(diff.missing.is_empty(), "参考表已收录不应算缺失");
    }

    /// 原始 id 优先于「去掉前缀」形态：名字自带 "/" 的模型按自己的名字命中，
    /// 不会被另一个同名裸模型（ox-alpha）的价格抢走。
    #[test]
    fn exact_slash_name_wins_over_stripped_candidate() {
        let mut user = PricingConfig::default();
        user.usd.insert("stealth/ox-alpha".into(), price(1.0, 2.0, 0.1));
        // 另一个真实存在的裸模型，价格完全不同：一旦命中它会报 changed
        user.usd.insert("ox-alpha".into(), price(9.0, 9.0, 9.0));
        let relevant: std::collections::HashSet<String> =
            ["stealth/ox-alpha".to_string()].into_iter().collect();
        let ref_usd = BTreeMap::from([("stealth/ox-alpha".to_string(), price(1.0, 2.0, 0.1))]);

        let diff = diff_with_reference(&user, &relevant, &ref_usd, "test");
        assert!(
            diff.changed.is_empty() && diff.new_models.is_empty() && diff.missing.is_empty(),
            "应命中自身精确价格（1/2/0.1），而不是截断形态 ox-alpha 的 9/9/9"
        );
    }

    /// 隐藏名单同一口径：用户按裸模型名隐藏后，落盘带 provider 前缀的同一模型
    /// 也不应再冒出来提醒。
    #[test]
    fn hidden_matches_provider_prefixed_form() {
        let relevant: std::collections::HashSet<String> = [
            "zhipuai-coding-plan/glm-5.3-flash".to_string(),
            "stealth/ox-alpha".to_string(),
        ]
        .into_iter()
        .collect();
        let hidden = vec!["glm-5.3-flash".to_string(), "stealth/ox-alpha".to_string()];
        let left = filter_hidden_models(relevant, &hidden);
        assert!(left.is_empty(), "两条都应被隐藏，剩余: {left:?}");
    }

    // ===== 数据目录迁移（ZBar → AgentHUD 更名配套）=====
    // 全部走显式 home 的迁移核心（migrate_data_dir_in / migrate_by_copy），
    // 绝不触碰真实 ~/.zbar 与 ~/.agenthud。

    /// 每个测试独立的临时 home 目录，结束时清理
    fn migrate_home(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "zbar-migrate-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis()
        ));
        fs::create_dir_all(&dir).expect("创建临时 home 失败");
        dir
    }

    /// 在 old 下铺一份含点开头文件/目录的样本数据（模拟真实 ~/.zbar 的
    /// 派生库、credentials、accounts/.last、隐藏缓存文件）
    fn seed_old_data(old: &Path) {
        fs::write(old.join("kimi.sqlite"), "db").unwrap();
        fs::create_dir_all(old.join("credentials")).unwrap();
        fs::write(old.join("credentials").join("kimi.json"), "{}").unwrap();
        fs::create_dir_all(old.join("accounts").join(".last")).unwrap();
        fs::write(old.join("accounts").join(".last").join("config.json"), "{}").unwrap();
        fs::write(old.join(".zcode-exe-path"), r"D:\app\ZCode\ZCode.exe").unwrap();
        fs::write(old.join("pin.json"), "true").unwrap();
    }

    /// 断言 new 下的样本数据与 seed_old_data 铺的内容一致（含点开头文件）
    fn assert_data_migrated(new: &Path) {
        assert_eq!(fs::read_to_string(new.join("kimi.sqlite")).unwrap(), "db");
        assert_eq!(
            fs::read_to_string(new.join("credentials").join("kimi.json")).unwrap(),
            "{}"
        );
        assert_eq!(
            fs::read_to_string(new.join("accounts").join(".last").join("config.json")).unwrap(),
            "{}"
        );
        assert_eq!(
            fs::read_to_string(new.join(".zcode-exe-path")).unwrap(),
            r"D:\app\ZCode\ZCode.exe"
        );
        assert_eq!(fs::read_to_string(new.join("pin.json")).unwrap(), "true");
    }

    #[test]
    fn 迁移_旧目录单独存在_rename一步完成() {
        let home = migrate_home("rename");
        let old = home.join(".zbar");
        let new = home.join(".agenthud");
        fs::create_dir_all(&old).unwrap();
        seed_old_data(&old);

        let (outcome, base) = migrate_data_dir_in(&home);
        assert_eq!(outcome, DataDirOutcome::Renamed);
        assert_eq!(base, new, "迁移成功后基目录应指向新目录");
        assert_data_migrated(&new);
        assert!(!old.exists(), "rename 路径旧目录应消失（改名而非复制）");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn 迁移_新旧同在_以新为准不动旧() {
        let home = migrate_home("both");
        let old = home.join(".zbar");
        let new = home.join(".agenthud");
        fs::create_dir_all(old.join("accounts")).unwrap();
        fs::write(old.join("accounts").join("legacy.marker"), "old").unwrap();
        fs::create_dir_all(&new).unwrap();
        fs::write(new.join("fresh.marker"), "new").unwrap();

        let (outcome, base) = migrate_data_dir_in(&home);
        assert_eq!(outcome, DataDirOutcome::BothExist);
        assert_eq!(base, new);
        // 不合并：新目录内容原样、旧目录原样保留
        assert_eq!(fs::read_to_string(new.join("fresh.marker")).unwrap(), "new");
        assert!(!new.join("accounts").join("legacy.marker").exists());
        assert!(old.join("accounts").join("legacy.marker").exists());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn 迁移_都不存在_无操作() {
        let home = migrate_home("fresh");
        let (outcome, base) = migrate_data_dir_in(&home);
        assert_eq!(outcome, DataDirOutcome::Fresh);
        assert_eq!(base, home.join(".agenthud"));
        assert!(!home.join(".agenthud").exists(), "无操作路径不应创建目录");
        assert!(!home.join(".zbar").exists());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn 迁移_复制兜底_含点开头文件且永不删旧目录() {
        let home = migrate_home("copy");
        let old = home.join(".zbar");
        let new = home.join(".agenthud");
        fs::create_dir_all(&old).unwrap();
        seed_old_data(&old);

        // 直接测复制兜底核心（rename 失败的兜底路径）
        migrate_by_copy(&old, &new).expect("复制兜底应成功");
        assert_data_migrated(&new);
        assert!(old.join("kimi.sqlite").exists(), "复制路径永不删除旧目录");
        assert!(
            !home.join(".agenthud.migrating").exists(),
            "发布后临时目录应已改名消失"
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn 迁移_复制兜底_发布前新目录已出现则放弃并清理() {
        let home = migrate_home("conflict");
        let old = home.join(".zbar");
        let new = home.join(".agenthud");
        fs::create_dir_all(&old).unwrap();
        seed_old_data(&old);
        // 预置新目录（模拟并发场景）：发布前复查命中 → 放弃复制
        fs::create_dir_all(&new).unwrap();
        fs::write(new.join("winner.marker"), "new").unwrap();

        let err = migrate_by_copy(&old, &new).expect_err("发布前已有新目录应放弃");
        assert!(err.contains("已存在"), "错误信息应说明放弃原因：{err}");
        assert!(
            !home.join(".agenthud.migrating").exists(),
            "放弃路径应清理临时目录"
        );
        assert!(new.join("winner.marker").exists(), "已存在的新目录不应被动");
        assert!(old.exists(), "旧目录不应被触碰");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn 迁移_兜底失败_回退旧目录() {
        let home = migrate_home("fallback");
        let old = home.join(".zbar");
        fs::create_dir_all(&old).unwrap();
        seed_old_data(&old);
        // 复制兜底的临时目录位置被普通文件占据：清理残留一步即失败。
        // rename 侧的失败注入按平台选择（见下方 cfg 块），两步都失败后
        // 整体应回退旧目录
        fs::write(home.join(".agenthud.migrating"), "not a dir").unwrap();

        #[cfg(windows)]
        let lock = {
            // Windows：以无共享标志的独占句柄占用旧目录内文件，目录改名
            // 随即失败（share_mode(0) 是稳定 std API）
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(old.join("kimi.sqlite"))
                .expect("独占句柄打开失败")
        };
        #[cfg(unix)]
        {
            // Unix：新目录位置放一个普通文件，rename(目录 → 已有文件)
            // 以 ENOTDIR 失败（Windows 上该调用会成功替换，不可用）
            fs::write(home.join(".agenthud"), "not a dir").unwrap();
        }

        let (outcome, base) = migrate_data_dir_in(&home);
        assert_eq!(outcome, DataDirOutcome::FallbackOld);
        assert_eq!(base, old, "迁移失败应回退旧目录，保证本次运行不失忆");
        assert!(old.join("credentials").join("kimi.json").exists(), "旧目录数据原样");
        #[cfg(windows)]
        drop(lock);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn 基目录回退解析_有数据的优先() {
        let home = migrate_home("resolve");
        // 都不存在 → 新目录（全新安装）
        assert_eq!(resolve_base_dir(&home), home.join(".agenthud"));
        // 仅旧目录存在 → 旧目录（与迁移失败回退一致，避免读到空目录）
        fs::create_dir_all(home.join(".zbar")).unwrap();
        assert_eq!(resolve_base_dir(&home), home.join(".zbar"));
        // 新目录出现 → 新目录优先
        fs::create_dir_all(home.join(".agenthud")).unwrap();
        assert_eq!(resolve_base_dir(&home), home.join(".agenthud"));
        let _ = fs::remove_dir_all(&home);
    }

    // ===== 币种偏好（路径注入版纯函数，temp 目录，不触碰真实 ~/.agenthud）=====

    /// 每个测试独立的临时文件路径，父目录随用随建、结束时清理。
    struct TempCurrencyPref(PathBuf);

    impl TempCurrencyPref {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "zbar-currency-test-{tag}-{}-{}",
                std::process::id(),
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
            ));
            fs::create_dir_all(&dir).expect("创建临时目录失败");
            TempCurrencyPref(dir.join("currency.json"))
        }

        fn write_raw(&self, text: &str) {
            fs::write(&self.0, text).expect("写入测试文件失败");
        }
    }

    impl Drop for TempCurrencyPref {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.0.parent().unwrap());
        }
    }

    /// 旧格式文件（无 mode 字段）零行为变化：生效币种仍按 currency 字段
    /// 判定（usd → usd，其余 → cny），设置页读到 follow。
    #[test]
    fn 币种_旧格式无mode行为不变() {
        let p = TempCurrencyPref::new("legacy");
        p.write_raw(r#"{"currency":"usd"}"#);
        let pref = load_currency_pref_at(&p.0).expect("旧格式应可解析");
        assert_eq!(effective_currency(&pref), "usd");
        assert_eq!(setting_mode(pref.mode.as_deref()), "follow");

        p.write_raw(r#"{"currency":"cny"}"#);
        let pref = load_currency_pref_at(&p.0).expect("旧格式应可解析");
        assert_eq!(effective_currency(&pref), "cny");
        // 升级前的宽松口径保留：currency 乱值（非 usd）一律按 cny
        p.write_raw(r#"{"currency":"eur"}"#);
        let pref = load_currency_pref_at(&p.0).expect("旧格式应可解析");
        assert_eq!(effective_currency(&pref), "cny");
    }

    /// 手动 mode 优先于快照字段：load_currency 两条路径结论一致。
    #[test]
    fn 币种_手动mode优先生效() {
        let p = TempCurrencyPref::new("manual");
        p.write_raw(r#"{"currency":"cny","mode":"usd"}"#);
        let pref = load_currency_pref_at(&p.0).expect("应可解析");
        assert_eq!(effective_currency(&pref), "usd");
        assert_eq!(setting_mode(pref.mode.as_deref()), "usd");
        // 非法 mode 收敛为 follow（手改配置的脏值防御）
        p.write_raw(r#"{"currency":"usd","mode":"eur"}"#);
        let pref = load_currency_pref_at(&p.0).expect("应可解析");
        assert_eq!(effective_currency(&pref), "usd");
        assert_eq!(setting_mode(pref.mode.as_deref()), "follow");
    }

    /// 文件缺失 / 损坏 / 非法 JSON：读取返回 None（调用方回退默认口径）。
    #[test]
    fn 币种_缺失与损坏回退默认() {
        let p = TempCurrencyPref::new("broken");
        assert!(load_currency_pref_at(&p.0).is_none(), "文件不存在应返回 None");
        p.write_raw("not json");
        assert!(load_currency_pref_at(&p.0).is_none(), "非法 JSON 应返回 None");
    }

    /// 面板语言跟随链（save_currency）不得推翻手动 mode：读-改-写保留
    /// mode 字段；follow 模式下写出的文件与升级前同构（仅 currency 字段，
    /// mode 缺省不落盘）。
    #[test]
    fn 币种_保存快照保留手动mode() {
        let p = TempCurrencyPref::new("preserve");
        // follow 模式：写入后文件仅含 currency 字段（与升级前逐字节同构）
        save_currency_pref_at(&p.0, &CurrencyPref { currency: "usd".into(), mode: None }).unwrap();
        assert_eq!(
            fs::read_to_string(&p.0).unwrap(),
            "{\n  \"currency\": \"usd\"\n}",
            "follow 模式落盘内容与升级前一致"
        );

        // 手动 mode 下走 save_currency 语义（只改快照字段）：
        // 模拟读-改-写：load → 只改 currency → save
        let mut pref = load_currency_pref_at(&p.0).unwrap();
        pref.mode = Some("usd".into());
        pref.currency = "cny".into();
        save_currency_pref_at(&p.0, &pref).unwrap();
        let mut next = load_currency_pref_at(&p.0).unwrap();
        next.currency = "cny".into(); // 面板语言链只覆盖快照字段
        save_currency_pref_at(&p.0, &next).unwrap();
        let after = load_currency_pref_at(&p.0).unwrap();
        assert_eq!(after.mode.as_deref(), Some("usd"), "手动 mode 不得被语言链覆盖");
        assert_eq!(effective_currency(&after), "usd", "手动指定仍是生效币种");
    }

    /// save_currency_mode（设置页入口）：手动指定同步快照字段；改回
    /// follow 保留快照（展示沿用最近的语言推导值）。
    #[test]
    fn 币种_设置页mode落盘与回退() {
        let p = TempCurrencyPref::new("mode");
        // follow（默认）→ 手动 cny：文件自洽，两条读取路径都是 cny
        save_currency_pref_at(&p.0, &CurrencyPref { currency: "usd".into(), mode: None }).unwrap();
        let pref = load_currency_pref_at(&p.0).unwrap();
        let manual = normalize_mode(Some("cny")).unwrap();
        let mut next = pref.clone();
        next.mode = Some(manual.to_string());
        next.currency = manual.to_string();
        save_currency_pref_at(&p.0, &next).unwrap();
        let after = load_currency_pref_at(&p.0).unwrap();
        assert_eq!(effective_currency(&after), "cny");
        assert_eq!(setting_mode(after.mode.as_deref()), "cny");

        // 手动 → follow：mode 清空、快照保留原值
        let mut back = after.clone();
        back.mode = None;
        save_currency_pref_at(&p.0, &back).unwrap();
        let after = load_currency_pref_at(&p.0).unwrap();
        assert_eq!(setting_mode(after.mode.as_deref()), "follow");
        assert_eq!(effective_currency(&after), "cny", "回退 follow 后沿用快照值");
    }
}

/// 把用户勾选的若干 (model_id, currency, price) 合并进 pricing 并保存。
/// 已存在的会被覆盖（用户主动勾选即视为同意）。
/// currency 参数保留以兼容前端结构，实际一律写入 usd（只存美元价）。
pub fn apply_updates(items: &[(String, String, ModelPrice)]) -> Result<PricingConfig, String> {
    let mut cfg = load_pricing()?;
    for (model_id, _currency, price) in items {
        collapse_insert(&mut cfg.usd, model_id, price.clone());
    }
    save_pricing(&cfg)?;
    Ok(cfg)
}

/// 删除同模型其他写法（大小写、点号/连字符）的旧 key 后写入（收敛为单一 key）。
/// 如手输的 "glm-4.6" / "claude-sonnet-4.5" 与应用写入的 "GLM-4.6" /
/// "claude-sonnet-4-5" 并存时，diff 的归一索引会取到旧值，
/// 导致应用后条目仍不清零、红点反复出现。
fn collapse_insert(map: &mut BTreeMap<String, ModelPrice>, model_id: &str, price: ModelPrice) {
    let same_model = |k: &str, target: &str| {
        normalize_dots(&k.to_lowercase()) == normalize_dots(&target.to_lowercase())
    };
    map.retain(|k, _| !same_model(k, model_id));
    map.insert(model_id.to_string(), price);
}

// ===== 货币偏好（面板 / 灵动岛据此显示 ¥ / $；主窗口设置页可手动指定）=====

/// 币种偏好文件（~/.agenthud/currency.json）。
///
/// - `currency`：生效币种的落盘快照（面板语言跟随链继续写：语言切换时
///   App.tsx 把语言推导值经 save_currency 写进来）；
/// - `mode`：来源标记——`None`/缺省 = 跟随语言（默认，升级前旧文件即此
///   形态，行为逐字节一致）；`Some("cny"|"usd")` = 用户在主窗口设置页
///   手动指定（load_currency 以手动值为准，语言跟随链的写入只更新快照
///   字段、不推翻手动选择）。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct CurrencyPref {
    #[serde(default = "default_currency")]
    currency: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mode: Option<String>,
}

fn default_currency() -> String {
    "cny".to_string()
}

/// 币种设置（get_currency_setting 命令回执）：mode + 解析后的生效币种。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrencySetting {
    /// "follow" | "cny" | "usd"（非法/缺失收敛为 follow）
    pub mode: String,
    /// 生效币种（follow 时与 currency 字段一致）
    pub currency: String,
}

/// mode 字符串收敛："cny"/"usd" → 手动；其余（含 None/未知值）→ follow
fn normalize_mode(mode: Option<&str>) -> Option<&str> {
    match mode {
        Some("cny") | Some("usd") => mode,
        _ => None,
    }
}

/// 读取币种偏好文件（路径注入版，单测用 temp 路径）：文件不存在或损坏
/// 返回 None（由调用方按默认口径回退）。
fn load_currency_pref_at(path: &Path) -> Option<CurrencyPref> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<CurrencyPref>(&s).ok())
}

/// 生效币种：手动 mode 优先；否则按 language 快照字段（usd 之外一律 cny，
/// 与升级前逐字节一致）。
fn effective_currency(pref: &CurrencyPref) -> String {
    match normalize_mode(pref.mode.as_deref()) {
        Some(mode) => mode.to_string(),
        None => {
            if pref.currency == "usd" {
                "usd".to_string()
            } else {
                "cny".to_string()
            }
        }
    }
}

/// 把 mode 字符串收敛为设置页三态："cny"/"usd" 原样，其余 "follow"
fn setting_mode(mode: Option<&str>) -> String {
    normalize_mode(mode).unwrap_or("follow").to_string()
}

/// 币种偏好落盘（路径注入版）：先写临时文件再改名（原子写，照 hud-bar.json
/// / session_hud 先例，避免半截 JSON 让下次读取整文件失配）。
fn save_currency_pref_at(path: &Path, pref: &CurrencyPref) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let data = serde_json::to_string_pretty(pref)
        .map_err(|e| format!("序列化货币偏好失败: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, data).map_err(|e| format!("写入货币偏好失败: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("保存货币偏好失败: {e}"))
}

fn currency_pref_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("currency.json"))
}

/// 读取货币偏好（生效币种）；文件不存在或非法时返回 "cny"（升级前行为）。
pub fn load_currency() -> String {
    let path = match currency_pref_path() {
        Ok(p) => p,
        Err(_) => return "cny".to_string(),
    };
    load_currency_pref_at(&path)
        .map(|p| effective_currency(&p))
        .unwrap_or_else(|| "cny".to_string())
}

/// 读取完整币种设置（主窗口设置页 / 面板启动对齐用）。
///
/// 注意 follow 模式下返回的 `currency` 字段语义：它取 currency.json 里的
/// `currency` 快照值（经 load_currency，文件缺失/损坏时兜底 "cny"），该
/// 快照由「面板语言跟随链」在语言切换/启动时刷新——因此它只反映**最近
/// 一次落盘**的语言推导结果，可能与按当前界面语言实时推导的值不一致
/// （典型：语言刚切换、跟随链尚未写盘的窗口期）。该字段当前无前端展示
/// 消费方；如需「语言实际推导的币种」应按界面语言推导，勿以本字段为准
/// （手动 cny/usd 模式下两者天然一致，不受此影响）。
pub fn load_currency_setting() -> CurrencySetting {
    let mode = currency_pref_path()
        .ok()
        .and_then(|p| load_currency_pref_at(&p))
        .map(|p| setting_mode(p.mode.as_deref()))
        .unwrap_or_else(|| "follow".to_string());
    CurrencySetting {
        currency: if mode == "follow" {
            load_currency()
        } else {
            mode.clone()
        },
        mode,
    }
}

/// 保存货币偏好（面板语言跟随链调用）：只更新生效币种快照字段，
/// **读-改-写保留 mode**——用户手动指定的币种不因语言切换被推翻；
/// mode 为 follow 时写出的文件与升级前逐字节同构（仅 currency 字段）。
pub fn save_currency(currency: &str) -> Result<(), String> {
    let path = currency_pref_path()?;
    let mut pref = load_currency_pref_at(&path).unwrap_or(CurrencyPref {
        currency: default_currency(),
        mode: None,
    });
    pref.currency = currency.to_string();
    save_currency_pref_at(&path, &pref)
}

/// 保存币种来源标记（主窗口设置页调用）：
/// - "cny"/"usd"：手动指定，快照字段同步为该值（文件自洽，load_currency
///   的两条路径结论一致）；
/// - 其余（"follow"）：回到跟随语言，快照字段保留（面板语言链会在下次
///   语言切换/启动时刷新它；期间 load_currency 按旧快照展示，与升级前
///   行为一致）。
/// 返回落定后的完整设置。
pub fn save_currency_mode(mode: &str) -> Result<CurrencySetting, String> {
    let path = currency_pref_path()?;
    let mut pref = load_currency_pref_at(&path).unwrap_or(CurrencyPref {
        currency: default_currency(),
        mode: None,
    });
    let manual = normalize_mode(Some(mode));
    pref.mode = manual.map(str::to_string);
    if let Some(m) = manual {
        pref.currency = m.to_string();
    }
    save_currency_pref_at(&path, &pref)?;
    Ok(CurrencySetting {
        mode: setting_mode(pref.mode.as_deref()),
        currency: effective_currency(&pref),
    })
}

// ===== models.dev 官方价格在线同步（用户手动触发，含本地缓存降级）=====

/// models.dev 在线价格源（GET 无鉴权，约 5MB JSON；顶层按 provider 分组）
const MODELSDEV_URL: &str = "https://models.dev/api.json";
/// 在线参考表的版本号（前端差异面板标题直接展示该值）
pub const MODELSDEV_VERSION: &str = "models.dev";

/// 只采信这些官方厂商的自营价格：社区/中转站在 models.dev 上的价格不可信，
/// 白名单外的厂商直接跳过（不存在的 id 同样自然跳过，不报错）。
const MODELSDEV_PROVIDERS: &[&str] = &[
    "anthropic",
    "openai",
    "google",
    "zai",
    "deepseek",
    // Moonshot 官方价实际挂在 moonshotai / moonshotai-cn 两家（models.dev 上
    // 不存在 moonshot、baidu 这两个 id）：两家模型集互补，同 key 保留首条的
    // 解析语义下互补模型都能入库
    "moonshotai",
    "moonshotai-cn",
    "minimax",
    "xai",
    "mistral",
    "cohere",
    "alibaba",
    "qwen",
    "stepfun",
    "perplexity",
    "amazon-bedrock",
    "azure",
    // OpenCode（开源 agent）的两条自营 provider：其订阅/Zen 模型价格挂在
    // models.dev 上（实测 opencode-go/deepseek-v4.1-flash = 0.15/0.6/0.003），
    // 不纳入白名单则价格配置页永远拿不到这些模型的参考价
    "opencode",
    "opencode-go",
];

/// models.dev 同步结果的本地缓存（~/.agenthud/modelsdev-cache.json）。
/// 只存白名单厂商提取后的参考表（数百条，远小于源 JSON）：
/// 网络失败时降级用上次成功数据，保证离线也能出差异。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelsdevCache {
    /// 抓取时间（ms 时间戳，前端展示"数据时间"）
    pub fetched_at: i64,
    /// 官方参考价（USD/百万 token），key = 小写模型 id
    pub usd: BTreeMap<String, ModelPrice>,
}

/// 缓存文件路径
fn modelsdev_cache_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("modelsdev-cache.json"))
}

/// 读取 modelsdev 缓存；文件不存在或损坏返回 Err（调用方决定是否报错）
fn load_modelsdev_cache() -> Result<ModelsdevCache, String> {
    let path = modelsdev_cache_path()?;
    if !path.exists() {
        return Err("暂无 models.dev 本地缓存".to_string());
    }
    let data =
        fs::read_to_string(&path).map_err(|e| format!("读取 models.dev 缓存失败: {e}"))?;
    serde_json::from_str(&data).map_err(|e| format!("解析 models.dev 缓存失败: {e}"))
}

/// 写入 modelsdev 缓存
fn save_modelsdev_cache(cache: &ModelsdevCache) -> Result<(), String> {
    let dir = config_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    let data =
        serde_json::to_string(cache).map_err(|e| format!("序列化 models.dev 缓存失败: {e}"))?;
    fs::write(modelsdev_cache_path()?, data).map_err(|e| format!("写入 models.dev 缓存失败: {e}"))
}

/// 从 models.dev 顶层 JSON（serde_json::Value，避免为 225 家厂商建全量结构体）
/// 提取白名单厂商的参考价表。纯函数，供在线同步与单测复用：
/// - key = model_id 的 "/" 最后一段 to_lowercase（官方家多为裸 id，个别带
///   org 前缀；与本应用"参考表 key 全小写"的口径对齐）；
/// - 同一 key 重复时保留首个（不同厂商偶然同名时以先遍历到的为准，不抖动）；
/// - cost 缺失或为 null 的条目（官方未公布价格）跳过；cost 存在但缺
///   input/output/cache_read 缺失按 0.0；cache_write 为可选价，缺失按普通输入价估算。
fn parse_modelsdev_prices(root: &serde_json::Value) -> BTreeMap<String, ModelPrice> {
    let mut out = BTreeMap::new();
    for pid in MODELSDEV_PROVIDERS {
        let Some(models) = root
            .get(*pid)
            .and_then(|p| p.get("models"))
            .and_then(|m| m.as_object())
        else {
            continue;
        };
        for (model_id, mv) in models {
            // cost 需存在且为对象才入表：完全没有 cost（如 openai 的图像模型）或
            // cost 为 JSON null 都是官方未公布价格，跳过而不是按全 0 入表，否则会
            // 把用户已配的价格误报成"变动 → $0"（new_models 默认勾选，一键应用即写 0）。
            // cost 存在但缺 input/output/cache_read 某个字段时才按 0.0
            let Some(cost_obj) = mv.get("cost").and_then(|c| c.as_object()) else {
                continue;
            };
            // 只剥掉 org/provider 前缀（**首个** "/" 之前那一段），保留模型名自身的
            // "/"：rsplit 取最后一段会把 `org/a/b` 的模型名截断成 `b`。
            // 无 "/" 与单 "/" 的 id 两种写法结果相同（官方家绝大多数如此），
            // 差异只出现在 2 段以上，此时「org 前缀」按约定就是首段。
            let key = model_id
                .split_once('/')
                .map(|(_, rest)| rest)
                .unwrap_or(model_id)
                .to_lowercase();
            let cost = |name: &str| {
                cost_obj
                    .get(name)
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0)
            };
            out.entry(key).or_insert(ModelPrice {
                input: cost("input"),
                output: cost("output"),
                cache_read: cost("cache_read"),
                cache_write: cost_obj.get("cache_write").and_then(|v| v.as_f64()).filter(|v| v.is_finite() && *v >= 0.0),
            });
        }
    }
    out
}

/// 从 models.dev 在线同步官方厂商价格并生成差异（复用内置检查的判定逻辑）。
/// 返回 (差异, 数据抓取时间 ms, 是否来自缓存)。
/// - 网络走 net_config 的统一代理配置（空 = 直连），读取超时 30s；
/// - 成功后写缓存（fetched_at = 当前毫秒）；写入失败仅记日志不阻断（缓存
///   只是降级手段，不影响本次结果）；
/// - 拉取/解析失败时降级用本地合法缓存（from_cache = true）；无缓存才报错。
pub fn fetch_modelsdev_diff() -> Result<(PricingDiff, i64, bool), String> {
    let fetched: Result<(BTreeMap<String, ModelPrice>, i64), String> = (|| {
        let agent = crate::net_config::http_agent(30)?;
        let resp = agent
            .get(MODELSDEV_URL)
            .set("Accept", "application/json")
            .call()
            .map_err(|e| format!("拉取 models.dev 价格失败: {e}"))?;
        let root: serde_json::Value = resp
            .into_json()
            .map_err(|e| format!("解析 models.dev 响应失败: {e}"))?;
        let prices = parse_modelsdev_prices(&root);
        // 空表说明响应结构与预期不符（如被网关劫持返回错误页 JSON）：
        // 不能当"白名单厂商都没价"处理，否则会误导用户清空参考价
        if prices.is_empty() {
            return Err("models.dev 响应中未找到白名单厂商的价格数据".to_string());
        }
        Ok((prices, chrono::Utc::now().timestamp_millis()))
    })();

    let (ref_usd, fetched_at, from_cache) = match fetched {
        Ok((prices, at)) => {
            let cache = ModelsdevCache {
                fetched_at: at,
                usd: prices.clone(),
            };
            if let Err(e) = save_modelsdev_cache(&cache) {
                eprintln!("[agenthud-pricing] models.dev 缓存写入失败: {e}");
            }
            (prices, at, false)
        }
        Err(net_err) => match load_modelsdev_cache() {
            // 合法缓存才降级：空表缓存与无缓存同等对待
            Ok(cache) if !cache.usd.is_empty() => {
                eprintln!("[agenthud-pricing] models.dev 拉取失败，降级用本地缓存: {net_err}");
                (cache.usd, cache.fetched_at, true)
            }
            _ => return Err(net_err),
        },
    };

    // 遍历主体与判定逻辑与内置检查完全一致（collect_relevant_models 在 lib.rs，
    // 两种来源的差异口径共用一套，避免同一模型两处结论矛盾）
    let user = load_pricing()?;
    let relevant = crate::collect_relevant_models(&user)?;
    let diff = diff_with_reference(&user, &relevant, &ref_usd, MODELSDEV_VERSION);
    Ok((diff, fetched_at, from_cache))
}

#[cfg(test)]
mod reference_table_tests {
    use super::*;

    fn price(input: f64, output: f64, cache_read: f64) -> ModelPrice {
        ModelPrice {
            input,
            output,
            cache_read,
            cache_write: None,
        }
    }

    /// 大小写 / 点号归一后同名要覆盖：否则选择器里会出现两条同一个模型
    #[test]
    fn merge_price_overrides_case_variant() {
        let mut map = BTreeMap::new();
        map.insert("glm-4.6".to_string(), price(0.6, 2.2, 0.11));
        merge_price(&mut map, "GLM-4.6", price(0.5, 2.0, 0.1));
        assert_eq!(map.len(), 1, "归一后同名应覆盖而不是并存");
        assert_eq!(map["glm-4.6"].input, 0.5, "后写入的价表优先");
        merge_price(&mut map, "brand-new-model", price(1.0, 2.0, 0.1));
        assert_eq!(map.len(), 2, "真正的新模型正常追加");
    }

    /// 查找口径要与计费一致：带 provider 前缀、点号写法都要能命中
    #[test]
    fn reference_price_matches_prefixed_and_dotted_ids() {
        let mut map = BTreeMap::new();
        map.insert("claude-sonnet-4-5".to_string(), price(3.0, 15.0, 0.3));
        assert!(reference_price(&map, "claude-sonnet-4-5").is_some());
        assert!(
            reference_price(&map, "anthropic/claude-sonnet-4.5").is_some(),
            "去前缀 + 点号归一后应命中"
        );
        assert!(
            reference_price(&map, "CLAUDE-SONNET-4-5").is_some(),
            "大小写不敏感"
        );
        assert!(reference_price(&map, "unknown-model").is_none());
    }
}

#[cfg(test)]
mod cost_parts_tests {
    use super::*;

    fn close(actual: f64, expected: f64) {
        let scale = actual.abs().max(expected.abs()).max(1e-12);
        assert!(
            (actual - expected).abs() <= 1e-12 * scale,
            "{actual} != {expected}"
        );
    }

    fn priced(cache_write: Option<f64>) -> ModelPrice {
        ModelPrice {
            input: 2.0,
            output: 10.0,
            cache_read: 0.5,
            cache_write,
        }
    }

    fn parts_total(parts: &PriceCostParts) -> f64 {
        parts.non_cache_input + parts.cache_read + parts.cache_write + parts.output
    }

    #[test]
    fn price_cost_and_parts_share_the_same_cache_rules_and_total() {
        // Included source (Codex): input already contains cache reads/writes.
        let (total, parts) = price_cost_and_parts(false, &priced(Some(2.5)), 1000, 200, 400, 100, 1300);
        close(parts.non_cache_input, 500.0 * 2.0 / 1_000_000.0);
        close(parts.cache_read, 400.0 * 0.5 / 1_000_000.0);
        close(parts.cache_write, 100.0 * 2.5 / 1_000_000.0);
        close(parts.output, 200.0 * 10.0 / 1_000_000.0);
        close(parts_total(&parts), total);
        close(price_cost(false, &priced(Some(2.5)), 1000, 200, 400, 100, 1300), total);

        // Missing cache-write price falls back to the input price.
        let (_, default_write) = price_cost_and_parts(false, &priced(None), 1000, 200, 400, 100, 1300);
        close(default_write.cache_write, 100.0 * 2.0 / 1_000_000.0);
        close(parts_total(&default_write), 0.0034);

        // Separate source (Claude): explicit cache write vs total-derived write.
        let (separate_total, separate) = price_cost_and_parts(true, &priced(Some(2.5)), 500, 200, 400, 100, 1300);
        close(separate.non_cache_input, 500.0 * 2.0 / 1_000_000.0);
        close(separate.cache_write, 200.0 * 2.5 / 1_000_000.0);
        close(parts_total(&separate), separate_total);
        let (_, explicit) = price_cost_and_parts(true, &priced(Some(2.5)), 500, 200, 400, 250, 1300);
        close(explicit.cache_write, 250.0 * 2.5 / 1_000_000.0);

        // Included input can subtract below zero: clamp only non-cache input.
        let (clamped_total, clamped) = price_cost_and_parts(false, &priced(Some(2.5)), 100, 20, 80, 30, 150);
        assert_eq!(clamped.non_cache_input, 0.0);
        close(clamped.cache_read, 80.0 * 0.5 / 1_000_000.0);
        close(clamped.cache_write, 30.0 * 2.5 / 1_000_000.0);
        close(parts_total(&clamped), clamped_total);
    }

    #[test]
    fn zero_price_is_a_real_zero_and_tiny_cost_stays_nonzero() {
        let free = ModelPrice {
            input: 0.0,
            output: 0.0,
            cache_read: 0.0,
            cache_write: Some(0.0),
        };
        let (total, parts) = price_cost_and_parts(false, &free, 1_000_000, 1_000_000, 500_000, 250_000, 1_750_000);
        assert_eq!(total, 0.0);
        assert_eq!(parts, PriceCostParts::default());
        assert_eq!(parts_total(&parts), 0.0);

        let tiny = ModelPrice {
            input: 0.000001,
            output: 0.000002,
            cache_read: 0.0000005,
            cache_write: None,
        };
        let (tiny_total, tiny_parts) = price_cost_and_parts(false, &tiny, 2, 1, 1, 0, 3);
        assert!(tiny_total > 0.0);
        assert!(tiny_parts.non_cache_input > 0.0);
        assert!(tiny_parts.cache_read > 0.0);
        assert!(tiny_parts.output > 0.0);
        close(parts_total(&tiny_parts), tiny_total);
        close(price_cost(false, &tiny, 2, 1, 1, 0, 3), 3.5e-12);
    }

    #[derive(serde::Deserialize)]
    struct SharedCliFixture {
        source: String,
        input_tokens: i64,
        output_tokens: i64,
        cache_read_tokens: i64,
        cache_write_tokens: i64,
        total_tokens: i64,
        price: ModelPrice,
    }

    struct SharedCliUsage {
        model_id: String,
        input_tokens: i64,
        output_tokens: i64,
        cache_read_tokens: i64,
        cache_write_tokens: i64,
        total_tokens: i64,
    }

    impl crate::Billable for SharedCliUsage {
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

    #[test]
    fn shared_cli_fixture_matches_desktop_cost_parts_and_expected_json() {
        // The independent CLI integration test and this real desktop API test
        // consume the same input and expected result files.
        let fixture: SharedCliFixture = serde_json::from_str(include_str!(
            "../../crates/agenthud-core/fixtures/sample.json"
        ))
        .expect("shared CLI fixture parses");
        let expected: serde_json::Value = serde_json::from_str(include_str!(
            "../../crates/agenthud-core/fixtures/sample.expected.json"
        ))
        .expect("shared expected JSON parses");
        assert_eq!(fixture.source, "claude");
        assert!(fixture.price.cache_write.is_none());
        assert_eq!(fixture.cache_write_tokens, 0);

        let mut prices = BTreeMap::new();
        prices.insert("synthetic-fixture".to_string(), fixture.price.clone());
        let usage = SharedCliUsage {
            model_id: "synthetic-fixture".to_string(),
            input_tokens: fixture.input_tokens,
            output_tokens: fixture.output_tokens,
            cache_read_tokens: fixture.cache_read_tokens,
            cache_write_tokens: fixture.cache_write_tokens,
            total_tokens: fixture.total_tokens,
        };
        let (total, parts) =
            crate::priced_cost_parts_for_source(&usage, &prices, &fixture.source)
                .expect("fixture price is explicitly provided");
        close(total, expected["total"].as_f64().expect("expected total"));
        for (name, part) in [
            ("non_cache_input", parts.non_cache_input),
            ("cache_read", parts.cache_read),
            ("cache_write", parts.cache_write),
            ("output", parts.output),
        ] {
            close(part, expected["parts"][name].as_f64().expect("expected part"));
        }
        close(parts.cache_write, 0.45); // omitted cache-write price -> input price

        let separate = crate::pricing::source_is_separate(&fixture.source);
        let (direct_total, direct_parts) = price_cost_and_parts(
            separate,
            &fixture.price,
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens,
            usage.cache_write_tokens,
            usage.total_tokens,
        );
        close(direct_total, total);
        assert_eq!(direct_parts, parts);
        close(price_cost(separate, &fixture.price, usage.input_tokens, usage.output_tokens, usage.cache_read_tokens, usage.cache_write_tokens, usage.total_tokens), total);
    }
}
