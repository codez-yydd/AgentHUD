//! 今日各 Agent 的 token 用量快照 + 来源命名归一表。
//!
//! **为什么有这个模块**：HUD 停靠条要按「既没有订阅额度、今日也没有用量
//! 就隐藏；一旦有订阅或有用量就动态加回来」决定条目集合，而「今日用量」
//! 这笔数据托盘标题线程（`spawn_title_updater` → `today_tray_title`）本来
//! 就每 30s 算一遍：它需要把本机各来源今日用量 + 多设备同步合并成菜单栏
//! 的合计。停靠条直接读同一份结果，就不必在 30s 拍的数据线程里再跑一轮
//! 8 个本地库聚合（部分来源还会触发会话日志增量导入）＋一次同步服务请求
//! ——那会让停靠条数据明显变钝，还会和托盘线程抢 SQLite 写锁。
//!
//! **口径**：本地自然日 0 点起；含同步服务上其他设备（托盘标题的远端
//! 请求已带 `exclude_device=本机`，本机直读 + 远端两个集合不相交），与
//! 详情卡「全部设备」口径一致。
//!
//! **快照失效的兜底**：托盘线程还没跑完（冷启动 Cursor events 分页可能
//! 要几秒）或已停摆时，`fresh()` 为 false —— 消费方（hud_bar）把「不知道」
//! 当作「保守放行」（退回旧行为：设置里开启就显示占位条目），绝不能把
//! 「不知道」误判成「没用量」而把用户的图标藏掉。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

/// 快照多久没更新就视为不可信（生产线程 30s 一写，留 10 倍余量）
const STALE_MS: i64 = 5 * 60 * 1000;

/// 冷启动种子文件名（落在 ~/.agenthud）：托盘线程第一次跑完前（Cursor
/// events 冷缓存/远端请求可能要几秒到十几秒）先按上次退出前的同一天结果
/// 渲染，避免停靠条先冒出满屏图标、几秒后又缩回去的闪动。
const SEED_FILE: &str = "today-usage.json";

/// 一张快照：统计日 + 各来源今日 token（本地 + 其他设备）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TodayUsage {
    /// 统计区间起点（本地自然日 0 点，毫秒）
    pub(crate) day_start: i64,
    /// 写入时刻（毫秒）
    pub(crate) at: i64,
    /// HUD source → 今日 token（缺键视为 0）
    pub(crate) tokens: BTreeMap<String, i64>,
}

impl TodayUsage {
    /// 快照是否还能代表「今日」：同一自然日且未过期。
    ///
    /// 跨日（0 点后托盘线程还没刷新）与过期（线程停摆）都返回 false，
    /// 消费方据此退回「保守放行」。
    pub(crate) fn fresh(&self) -> bool {
        let now = now_ms();
        self.day_start == local_day_start(now) && now - self.at < STALE_MS
    }

    /// 该来源今日是否用过量（仅在 `fresh()` 为 true 时有意义）。
    pub(crate) fn used(&self, source: &str) -> bool {
        self.tokens.get(source).copied().unwrap_or(0) > 0
    }
}

/// 今日合计（托盘标题线程算完顺手缓存；灵动岛收起态直接读这里，
/// 不再自己跑一遍全部本地库 + 网络）。
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayUsageTotals {
    pub tokens: i64,
    pub cost: f64,
    pub currency: String,
    pub updated_at: i64,
}

fn totals_slot() -> &'static Mutex<Option<TodayUsageTotals>> {
    static TOTALS: OnceLock<Mutex<Option<TodayUsageTotals>>> = OnceLock::new();
    TOTALS.get_or_init(|| Mutex::new(None))
}

fn store_totals_value(summary: TodayUsageTotals) {
    if let Ok(mut guard) = totals_slot().lock() {
        *guard = Some(summary);
    }
}

pub(crate) fn totals() -> Option<TodayUsageTotals> {
    totals_slot().lock().ok().and_then(|guard| guard.clone())
}

/// 增量采集批次。批次号在真正开始采集前取得；提交时只接受当前最新批次。
static COLLECTION_SEQ: AtomicU64 = AtomicU64::new(0);
static COMMIT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn commit_lock() -> &'static Mutex<()> {
    COMMIT_LOCK.get_or_init(|| Mutex::new(()))
}

/// 一次采集的结果。提交前不得写任何共享状态。
pub(crate) struct TodayUsageCollected {
    pub(crate) day_start: i64,
    pub(crate) tokens: BTreeMap<String, i64>,
    pub(crate) total_tokens: i64,
    pub(crate) display_cost: f64,
    pub(crate) is_usd: bool,
}

/// 在采集开始前取得递增序号；旧批次提交时据此被丢弃。
pub(crate) fn begin_collection() -> u64 {
    COLLECTION_SEQ.fetch_add(1, Ordering::AcqRel) + 1
}

/// 提交并发布同一份已验收汇总。提交/发布在独立锁内串行，时钟也在拿到
/// 锁之后读取；旧批次在检查最新序号与本地自然日后直接被丢弃，不会写
/// 快照/汇总/种子或触发发布。
pub(crate) fn commit_collection<C, F>(
    sequence: u64,
    collected: TodayUsageCollected,
    clock: C,
    publish: F,
) -> bool
where
    C: FnOnce() -> i64,
    F: FnOnce(&TodayUsageTotals),
{
    let _guard = commit_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = clock();
    // 只允许最新批次发布；同时拒绝跨午夜后才提交的昨日采集。
    if sequence != COLLECTION_SEQ.load(Ordering::Acquire)
        || collected.day_start != local_day_start(now)
    {
        return false;
    }
    let summary = TodayUsageTotals {
        tokens: collected.total_tokens,
        cost: collected.display_cost,
        currency: if collected.is_usd { "USD" } else { "CNY" }.to_string(),
        updated_at: now,
    };
    store(collected.day_start, collected.tokens);
    store_totals_value(summary.clone());
    publish(&summary);
    true
}

fn slot() -> &'static Mutex<Option<TodayUsage>> {
    static SLOT: OnceLock<Mutex<Option<TodayUsage>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

/// 是否已经尝试过读种子文件（只在快照为空时试一次，避免每拍 stat 磁盘）
fn seed_tried() -> &'static AtomicBool {
    static TRIED: AtomicBool = AtomicBool::new(false);
    &TRIED
}

/// 落盘形态：只存"哪天 + 各来源今日 token"。不存写入时刻——文件里的
/// 结果是上一个进程算的，可能已经过了一段时间；只要还是同一个自然日，
/// 「今日是否用过量」的结论就仍然成立（只会少算，不会多算，且托盘线程
/// 第一拍跑完就会覆盖）。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SeedFile {
    day_start: i64,
    #[serde(default)]
    tokens: BTreeMap<String, i64>,
}

fn seed_path() -> Option<PathBuf> {
    crate::pricing::config_dir()
        .ok()
        .map(|dir| dir.join(SEED_FILE))
}

/// 读种子文件：只接受同一个自然日的文件（跨日直接丢弃）。
fn read_seed(path: &std::path::Path) -> Option<TodayUsage> {
    let text = std::fs::read_to_string(path).ok()?;
    let seed: SeedFile = serde_json::from_str(&text).ok()?;
    let now = now_ms();
    if seed.day_start != local_day_start(now) {
        return None;
    }
    Some(TodayUsage {
        day_start: seed.day_start,
        // 种子的"写入时刻"按读到的此刻算：它只用于快照新鲜度（5 分钟窗口），
        // 而种子本身来自上一进程，真实时刻没有意义——用旧时刻会让这条
        // 快照在启动瞬间就被判过期，冷启动闪动照样出现。
        at: now,
        tokens: seed.tokens,
    })
}

/// 落盘（原子写，与其它配置文件同口径：先写临时文件再改名）。写失败
/// 静默降级——只影响下一次冷启动的首帧，不影响运行期判定。
fn write_seed(
    path: &std::path::Path,
    day_start: i64,
    tokens: &BTreeMap<String, i64>,
) -> std::io::Result<()> {
    let seed = SeedFile {
        day_start,
        tokens: tokens.clone(),
    };
    let json = serde_json::to_string_pretty(&seed).map_err(std::io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, path)
}

fn load_seed() -> Option<TodayUsage> {
    read_seed(&seed_path()?)
}

fn persist(day_start: i64, tokens: &BTreeMap<String, i64>) {
    if let Some(path) = seed_path() {
        let _ = write_seed(&path, day_start, tokens);
    }
}

#[cfg(test)]
static SEED_PERSIST_ATTEMPTS: AtomicU64 = AtomicU64::new(0);

fn persist_if_changed(day_start: i64, tokens: &BTreeMap<String, i64>, unchanged: bool) {
    if unchanged {
        return;
    }
    #[cfg(test)]
    {
        SEED_PERSIST_ATTEMPTS.fetch_add(1, Ordering::Relaxed);
    }
    // 单测不落盘：否则会写真实 ~/.agenthud 的用户数据（种子的读写逻辑
    // 由下面的临时文件用例单独覆盖）。
    if !cfg!(test) {
        persist(day_start, tokens);
    }
}

/// 当前时刻（毫秒）。抽成函数便于单测替换语义（单测直接构造结构体，
/// 不依赖真实时钟）。
pub(crate) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 在指定本地日期内按分钟找第一个可表示的本地时刻。
/// DST 可能让 00:00 不存在或重复；最多找 24 小时，找不到返回 None。
fn first_valid_day_start<F>(date: chrono::NaiveDate, mut resolve: F) -> Option<i64>
where
    F: FnMut(chrono::NaiveDateTime) -> Option<i64>,
{
    for minute in 0..(24_u32 * 60) {
        let Some(time) = chrono::NaiveTime::from_hms_opt(minute / 60, minute % 60, 0) else {
            continue;
        };
        if let Some(ms) = resolve(date.and_time(time)) {
            return Some(ms);
        }
    }
    None
}

/// 候选时间戳逐一转回本地并严格匹配请求的 naive 时间，再取最小有效值。
/// 时区库可能为夏令时切换返回伪候选（转回后日期/分钟不同），必须过滤。
fn earliest_matching_candidate<I, F>(
    naive: chrono::NaiveDateTime,
    candidates: I,
    local_naive_at: F,
) -> Option<i64>
where
    I: IntoIterator<Item = i64>,
    F: Fn(i64) -> Option<chrono::NaiveDateTime>,
{
    candidates
        .into_iter()
        .filter(|ms| local_naive_at(*ms) == Some(naive))
        .min()
}

/// 把本地 naive 时间解析成毫秒：重复时间取最早有效时间戳；缺失或只有
/// 伪候选时返回 None。
pub(crate) fn local_datetime_ms(naive: chrono::NaiveDateTime) -> Option<i64> {
    use chrono::TimeZone as _;
    let local_naive_at = |ms| {
        chrono::Local
            .timestamp_millis_opt(ms)
            .single()
            .map(|dt| dt.naive_local())
    };
    match chrono::Local.from_local_datetime(&naive) {
        chrono::LocalResult::Single(dt) => {
            earliest_matching_candidate(naive, [dt.timestamp_millis()], local_naive_at)
        }
        chrono::LocalResult::Ambiguous(a, b) => earliest_matching_candidate(
            naive,
            [a.timestamp_millis(), b.timestamp_millis()],
            local_naive_at,
        ),
        chrono::LocalResult::None => None,
    }
}

/// 整天被本地日历跳过时，最多向后寻找的可表示日数（避免异常时区数据导致
/// 无界扫描）。
const DAY_START_LOOKAHEAD_DAYS: usize = 7;

/// 从指定日期起找最早的可表示日界；若整天被跳过，则按后续可表示日的开始
/// 作为分界，最多向后看 DAY_START_LOOKAHEAD_DAYS 天。
fn local_day_start_on_or_after<F>(
    mut date: chrono::NaiveDate,
    mut resolve: F,
) -> Option<i64>
where
    F: FnMut(chrono::NaiveDateTime) -> Option<i64>,
{
    for _ in 0..=DAY_START_LOOKAHEAD_DAYS {
        if let Some(ms) = first_valid_day_start(date, &mut resolve) {
            return Some(ms);
        }
        date = date.succ_opt()?;
    }
    None
}

/// 指定本地日期最早可表示的日界；整天被跳过时返回 None。
pub(crate) fn local_day_start_on_date(date: chrono::NaiveDate) -> Option<i64> {
    first_valid_day_start(date, local_datetime_ms)
}

/// 从指定本地日期起第一个可表示的日界；整天被跳过时向后有界查找。
pub(crate) fn local_day_start_on_or_after_date(date: chrono::NaiveDate) -> Option<i64> {
    local_day_start_on_or_after(date, local_datetime_ms)
}

/// 本地自然日 0 点（毫秒）。DST 让 00:00 不存在时用当天第一个可表示时刻
/// （而非把区间退化成最近 24h）；找不到才回退 `now_ms`，不会无限循环。
pub(crate) fn local_day_start(now_ms: i64) -> i64 {
    use chrono::TimeZone as _;
    let Some(now) = chrono::Local.timestamp_millis_opt(now_ms).single() else {
        return now_ms;
    };
    local_day_start_on_date(now.date_naive()).unwrap_or(now_ms)
}

/// 本地自然日 days_ago 天前的开始（毫秒）。先按本地日期 `checked_sub_days`
/// 做日历回退（不能按固定 24 小时毫秒回退），再找当天最早可表示时刻；整天
/// 被跳过时向后取下一可表示日的开始。日期越界/找不到可表示日时回退 `now_ms`。
pub(crate) fn local_day_start_days_ago(now_ms: i64, days_ago: u32) -> i64 {
    use chrono::TimeZone as _;
    let Some(now) = chrono::Local.timestamp_millis_opt(now_ms).single() else {
        return now_ms;
    };
    let Some(date) = now
        .date_naive()
        .checked_sub_days(chrono::Days::new(u64::from(days_ago)))
    else {
        return now_ms;
    };
    local_day_start_on_or_after_date(date).unwrap_or(now_ms)
}

/// 生产端：托盘标题线程每次算完覆盖写一份（`now` 由本函数取，保证
/// 新鲜度判定与写入时刻一致）。
fn store(day_start: i64, tokens: BTreeMap<String, i64>) {
    // 内容没变就不落盘：空闲时每 30s 一拍不该产生磁盘写入
    let unchanged = slot()
        .lock()
        .map(|guard| {
            guard
                .as_ref()
                .is_some_and(|prev| prev.day_start == day_start && prev.tokens == tokens)
        })
        .unwrap_or(false);
    let mut guard = match slot().lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.replace(TodayUsage {
        day_start,
        at: now_ms(),
        tokens: tokens.clone(),
    });
    drop(guard);
    persist_if_changed(day_start, &tokens, unchanged);
}

/// 消费端：取一份快照（从未写入时 None）。拷贝量只有几个条目，开销可忽略。
pub(crate) fn snapshot() -> Option<TodayUsage> {
    {
        let guard = match slot().lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(snapshot) = guard.as_ref() {
            return Some(snapshot.clone());
        }
    }
    // 快照还没被生产过（进程刚起）：试一次冷启动种子（同日才认）。
    if !seed_tried().swap(true, Ordering::Relaxed) {
        if let Some(seeded) = load_seed() {
            let mut guard = match slot().lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            if guard.is_none() {
                *guard = Some(seeded.clone());
            }
            return guard.clone();
        }
    }
    None
}

// ============================================================
// 来源命名归一
// ============================================================

/// 同一个 Agent 在三个命名域里的名字：
/// - HUD source：停靠条条目 / 前端 `agent.source` / 设置页可见性键
///   （zai、opencodego、minimax …）；
/// - 同步服务 source：`/usage`、`/usage_records` 的 `source` 参数与服务端
///   `by_model[].source`（zcode、opencode、minimaxcode …；Cursor 不进
///   明细同步，故为 None）；
/// - 本地/后端 source：各模块 `query_*` 与 projects 的来源字符串
///   （zai、opencode、minimaxcode …）。
///
/// 三张域名两两不同名（zai↔zcode、opencodego↔opencode、
/// minimax↔minimaxcode），历史上每加一处跨域映射都是一次手写字面量，
/// 写错就静默查不到数据；这里收成一张表，两个方向都从它派生。
const SOURCE_NAMES: &[(&str, Option<&str>, &str)] = &[
    ("zai", Some("zcode"), "zai"),
    ("codex", Some("codex"), "codex"),
    ("claude", Some("claude"), "claude"),
    ("cursor", None, "cursor"),
    ("copilot", None, "copilot"),
    ("gemini", None, "gemini"),
    ("kimi", Some("kimi"), "kimi"),
    ("dsh", Some("dsh"), "dsh"),
    ("opencodego", Some("opencode"), "opencode"),
    ("minimax", Some("minimaxcode"), "minimaxcode"),
];

fn row_of(name: &str) -> Option<&'static (&'static str, Option<&'static str>, &'static str)> {
    SOURCE_NAMES.iter().find(|(hud, sync, local)| {
        *hud == name || *local == name || sync.is_some_and(|value| value == name)
    })
}

/// 任一命名域的名字 → HUD source（未知名称返回 None，调用方忽略即可）。
pub(crate) fn hud_source(name: &str) -> Option<&'static str> {
    row_of(name).map(|(hud, _, _)| *hud)
}

/// 把一份来源 token 按 HUD 命名累加进分来源汇总；同一来源的多行、本机与
/// 其他设备都相加，未知来源忽略，零值也会保留键。
pub(crate) fn add_source_tokens(totals: &mut BTreeMap<String, i64>, source: &str, tokens: i64) {
    if let Some(hud) = hud_source(source) {
        *totals.entry(hud.to_string()).or_insert(0) += tokens;
    }
}

/// 今日用量远端请求门槛：同步启用、有凭证且能可靠排除本机时，原样返回本机
/// device_id；缺/空白 ID 时服务端会返回本机已上传副本，和本地直读重复计算。
pub(crate) fn remote_usage_exclusion<'a>(
    enabled: bool,
    device_token: &str,
    device_id: &'a str,
) -> Option<&'a str> {
    if !enabled || device_token.is_empty() || device_id.trim().is_empty() {
        return None;
    }
    Some(device_id)
}

/// 任一命名域的名字 → 同步服务 source。该来源不进明细同步时返回 None
/// （Cursor 的用量在 Cursor 自己的 events 接口里）。
pub(crate) fn sync_source(name: &str) -> Option<&'static str> {
    row_of(name).and_then(|(_, sync, _)| *sync)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as TestMutex;

    static TEST_STATE_LOCK: TestMutex<()> = TestMutex::new(());

    fn lock_test_state() -> std::sync::MutexGuard<'static, ()> {
        TEST_STATE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 清空进程内缓存并禁止 snapshot 回退读取真实种子文件。
    fn reset_test_state() {
        *slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        *totals_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        seed_tried().store(true, Ordering::Relaxed);
        COLLECTION_SEQ.store(0, Ordering::SeqCst);
        SEED_PERSIST_ATTEMPTS.store(0, Ordering::Relaxed);
    }

    fn test_day_and_now() -> (i64, i64) {
        let base = local_day_start(1_700_000_000_000);
        let now = base + 12 * 60 * 60 * 1000;
        (local_day_start(now), now)
    }

    /// 三域名字两两互查：HUD id / 服务端 source / 本地 source 都能落到同一行。
    #[test]
    fn source_names_resolve_across_domains() {
        assert_eq!(hud_source("zai"), Some("zai"));
        assert_eq!(hud_source("zcode"), Some("zai"));
        assert_eq!(hud_source("opencode"), Some("opencodego"));
        assert_eq!(hud_source("opencodego"), Some("opencodego"));
        assert_eq!(hud_source("minimaxcode"), Some("minimax"));
        assert_eq!(hud_source("cursor"), Some("cursor"));
        assert_eq!(hud_source("unknown"), None);

        assert_eq!(sync_source("zai"), Some("zcode"));
        assert_eq!(sync_source("zcode"), Some("zcode"));
        assert_eq!(sync_source("opencodego"), Some("opencode"));
        assert_eq!(sync_source("minimax"), Some("minimaxcode"));
        // Cursor 不走明细同步：本地有数据也不该让 HUD 去同步服务查
        assert_eq!(sync_source("cursor"), None);
        assert_eq!(sync_source("unknown"), None);
    }

    /// 分来源累加：远端同一来源多行先到，本机 0 不覆盖、正数相加。
    #[test]
    fn source_tokens_merge_remote_rows_then_local_zero_and_positive() {
        let mut totals = BTreeMap::new();
        add_source_tokens(&mut totals, "codex", 400);
        add_source_tokens(&mut totals, "codex", 200);
        add_source_tokens(&mut totals, "claude", 300);
        add_source_tokens(&mut totals, "dsh", 70);
        // 本机查询失败/无数据时就是没有这次 add，远端结果应保持。
        assert_eq!(totals.get("codex"), Some(&600));
        assert_eq!(totals.get("claude"), Some(&300));
        assert_eq!(totals.get("dsh"), Some(&70));

        add_source_tokens(&mut totals, "codex", 0);
        add_source_tokens(&mut totals, "claude", 0);
        assert_eq!(totals.get("codex"), Some(&600));
        assert_eq!(totals.get("claude"), Some(&300));

        add_source_tokens(&mut totals, "codex", 10);
        add_source_tokens(&mut totals, "claude", 10);
        assert_eq!(totals.get("codex"), Some(&610));
        assert_eq!(totals.get("claude"), Some(&310));
        assert_eq!(totals.get("dsh"), Some(&70));
        assert_eq!(totals.len(), 3);
    }

    /// 别名累加、未知来源忽略、零值保留，本地与同步各自单独可用。
    #[test]
    fn source_tokens_map_aliases_ignore_unknown_and_keep_zero() {
        let mut remote_only = BTreeMap::new();
        add_source_tokens(&mut remote_only, "zcode", 5);
        add_source_tokens(&mut remote_only, "cursor", 0);
        add_source_tokens(&mut remote_only, "mystery", 99);
        assert_eq!(remote_only.get("zai"), Some(&5));
        assert_eq!(remote_only.get("cursor"), Some(&0));
        assert_eq!(remote_only.get("mystery"), None);
        assert_eq!(remote_only.len(), 2);

        let mut local_only = BTreeMap::new();
        add_source_tokens(&mut local_only, "zai", 3);
        add_source_tokens(&mut local_only, "opencode", 2);
        add_source_tokens(&mut local_only, "opencodego", 3);
        add_source_tokens(&mut local_only, "minimaxcode", 4);
        add_source_tokens(&mut local_only, "minimax", 1);
        add_source_tokens(&mut local_only, "dsh", 70);
        add_source_tokens(&mut local_only, "unknown", 7);
        assert_eq!(local_only.get("zai"), Some(&3));
        assert_eq!(local_only.get("opencodego"), Some(&5));
        assert_eq!(local_only.get("minimax"), Some(&5));
        assert_eq!(local_only.get("dsh"), Some(&70));
        assert_eq!(local_only.get("opencode"), None);
        assert_eq!(local_only.get("minimaxcode"), None);
        assert_eq!(local_only.get("unknown"), None);
        assert_eq!(local_only.len(), 4);
    }

    /// 缺本机 device_id 时不能拉远端，否则空 exclude_device 会返回含本机的
    /// 全部设备；正常 ID 必须原样传给请求。
    #[test]
    fn remote_usage_requires_reliable_local_exclusion() {
        assert_eq!(remote_usage_exclusion(true, "token", "dev-1"), Some("dev-1"));
        assert_eq!(
            remote_usage_exclusion(true, "token", " dev-1 "),
            Some(" dev-1 ")
        );
        assert_eq!(remote_usage_exclusion(false, "token", "dev-1"), None);
        assert_eq!(remote_usage_exclusion(true, "", "dev-1"), None);
        assert_eq!(remote_usage_exclusion(true, "token", ""), None);
        assert_eq!(remote_usage_exclusion(true, "token", " \t\n "), None);
    }

    /// 今日 0 点必须落在当天：区间 [day_start, day_start + 1s) 的日期等于 now
    /// 的日期（不用固定时间戳，避免依赖测试机器的时区/夏令时）。
    #[test]
    fn local_day_start_is_midnight_of_same_day() {
        use chrono::{Datelike as _, TimeZone as _};
        let now = now_ms();
        let start = local_day_start(now);
        let now_date = chrono::Local.timestamp_millis_opt(now).single().unwrap();
        let start_date = chrono::Local
            .timestamp_millis_opt(start)
            .single()
            .unwrap();
        assert_eq!(
            (now_date.year(), now_date.month(), now_date.day()),
            (start_date.year(), start_date.month(), start_date.day())
        );
        assert!(start <= now && now - start <= 25 * 60 * 60 * 1000);
    }

    /// DST 午夜不存在时跳到当天第一个有效时刻；找不到时必须终止。
    #[test]
    fn first_valid_day_start_handles_missing_midnight() {
        use chrono::NaiveDate;
        let date = NaiveDate::from_ymd_opt(2024, 1, 1).unwrap();
        let midnight = date.and_hms_opt(0, 0, 0).unwrap();
        let first = first_valid_day_start(date, |naive| {
            if naive == midnight {
                None
            } else {
                Some(naive.and_utc().timestamp_millis())
            }
        })
        .expect("00:01 应可用");
        assert_eq!(
            first,
            date.and_hms_opt(0, 1, 0)
                .unwrap()
                .and_utc()
                .timestamp_millis()
        );
        assert!(first_valid_day_start(date, |_| None).is_none());
    }

    /// 整天被跳过时推进到下一可表示日的开始；找不到时搜索有上限并返回 None。
    #[test]
    fn skipped_local_day_uses_next_representable_start() {
        use chrono::NaiveDate;
        let skipped = NaiveDate::from_ymd_opt(2011, 12, 30).unwrap();
        let next = skipped.succ_opt().unwrap();
        let next_start = next
            .and_hms_opt(0, 0, 0)
            .unwrap()
            .and_utc()
            .timestamp_millis();
        let mut dates = Vec::new();
        let resolved = local_day_start_on_or_after(skipped, |naive| {
            if dates.last() != Some(&naive.date()) {
                dates.push(naive.date());
            }
            (naive.date() != skipped).then(|| naive.and_utc().timestamp_millis())
        });
        assert_eq!(resolved, Some(next_start));
        assert_eq!(dates, vec![skipped, next]);
        assert_eq!(local_day_start_on_or_after(skipped, |_| None), None);
    }

    /// 日历回退的零天与 today 一致；日期越界/不可表示时保留 now_ms 兜底。
    #[test]
    fn local_day_start_days_ago_falls_back_on_extremes() {
        let now = 1_700_000_000_000_i64;
        assert_eq!(local_day_start_days_ago(now, 0), local_day_start(now));
        assert_eq!(local_day_start_days_ago(i64::MIN, 1), i64::MIN);
        assert_eq!(local_day_start_days_ago(now, u32::MAX), now);
    }

    /// 伪候选必须转回本地严格匹配请求的 naive datetime；真重复候选取较早。
    #[test]
    fn local_candidate_validation_filters_pseudo_and_picks_earliest() {
        use chrono::NaiveDate;
        let requested = NaiveDate::from_ymd_opt(2024, 11, 1)
            .unwrap()
            .and_hms_opt(0, 0, 0)
            .unwrap();
        let previous = NaiveDate::from_ymd_opt(2024, 10, 31)
            .unwrap()
            .and_hms_opt(23, 0, 0)
            .unwrap();
        let same_hour = requested + chrono::Duration::minutes(30);
        let back = |ms| match ms {
            1_730_412_000_000 => Some(requested), // Cairo 真午夜
            1_730_408_400_000 => Some(previous),  // Cairo 伪候选（前日 23:00）
            100 | 200 => Some(requested),         // 两个有效重复时刻
            150 => Some(same_hour),               // 日期小时相同但分钟不同
            _ => None,
        };
        assert_eq!(
            earliest_matching_candidate(
                requested,
                [1_730_408_400_000, 1_730_412_000_000],
                &back
            ),
            Some(1_730_412_000_000)
        );
        assert_eq!(
            earliest_matching_candidate(
                requested,
                [1_730_412_000_000, 1_730_408_400_000],
                &back
            ),
            Some(1_730_412_000_000)
        );
        assert_eq!(
            earliest_matching_candidate(requested, [200, 100], &back),
            Some(100)
        );
        assert_eq!(
            earliest_matching_candidate(requested, [150, 1_730_408_400_000], &back),
            None
        );
    }

    /// 快照新鲜度：同一自然日 + 未过期才算 fresh；跨日/过期都不算。
    #[test]
    fn snapshot_freshness_covers_day_and_staleness() {
        let now = now_ms();
        let today_start = local_day_start(now);
        let today = TodayUsage {
            day_start: today_start,
            at: now,
            tokens: BTreeMap::from([("zai".to_string(), 42)]),
        };
        assert!(today.fresh());
        assert!(today.used("zai"));
        assert!(!today.used("codex"));

        let yesterday = TodayUsage {
            day_start: local_day_start(today_start - 1),
            ..today.clone()
        };
        assert!(!yesterday.fresh());

        let stale = TodayUsage {
            at: now - STALE_MS - 1,
            ..today
        };
        assert!(!stale.fresh());
    }

    /// 种子的读写：同日文件能读回，跨日文件被丢弃（否则昨天"用过"的
    /// agent 今天会凭空多出来）。
    #[test]
    fn seed_file_round_trip_and_rejects_other_day() {
        let path = std::env::temp_dir().join(format!(
            "zbar-today-usage-seed-{}.json",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let now = now_ms();
        let today = local_day_start(now);
        let tokens = BTreeMap::from([("dsh".to_string(), 99_i64)]);
        write_seed(&path, today, &tokens).expect("种子应写入成功");
        let loaded = read_seed(&path).expect("同日种子应可读");
        assert_eq!(loaded.tokens.get("dsh"), Some(&99));
        assert!(loaded.fresh());

        // 跨日：即使文件存在也必须丢弃
        write_seed(&path, today - 86_400_000, &tokens).expect("种子应写入成功");
        assert!(read_seed(&path).is_none());
        let _ = std::fs::remove_file(&path);
    }

    /// 正常提交：缓存、发布使用同一份汇总；分来源未变不重写种子；
    /// 合法零值/下降与币种切换仍照常整份更新。
    #[test]
    fn commit_publishes_same_summary_and_seeds_on_change() {
        let _guard = lock_test_state();
        reset_test_state();
        let (day_start, now) = test_day_and_now();
        let mut published = Vec::new();
        assert!(commit_collection(
            begin_collection(),
            TodayUsageCollected {
                day_start,
                tokens: BTreeMap::from([("zai".to_string(), 132)]),
                total_tokens: 132,
                display_cost: 0.34,
                is_usd: false,
            },
            || now,
            |summary| published.push(summary.clone()),
        ));
        assert_eq!(published.len(), 1);
        assert_eq!(published[0].tokens, 132);
        assert_eq!(published[0].cost, 0.34);
        assert_eq!(published[0].currency, "CNY");
        assert_eq!(published[0].updated_at, now);
        assert_eq!(totals(), Some(published[0].clone()));
        assert_eq!(snapshot().unwrap().tokens.get("zai"), Some(&132));
        assert_eq!(SEED_PERSIST_ATTEMPTS.load(Ordering::Relaxed), 1);

        assert!(commit_collection(
            begin_collection(),
            TodayUsageCollected {
                day_start,
                tokens: BTreeMap::from([("zai".to_string(), 132)]),
                total_tokens: 200,
                display_cost: 2.0,
                is_usd: true,
            },
            || now + 1,
            |_| {},
        ));
        assert_eq!(
            SEED_PERSIST_ATTEMPTS.load(Ordering::Relaxed),
            1,
            "unchanged per-source snapshot rewrote the seed"
        );
        assert_eq!(totals().unwrap().currency, "USD");

        assert!(commit_collection(
            begin_collection(),
            TodayUsageCollected {
                day_start,
                tokens: BTreeMap::new(),
                total_tokens: 0,
                display_cost: 0.0,
                is_usd: false,
            },
            || now + 2,
            |_| {},
        ));
        let zero = totals().expect("零值汇总应被接受");
        assert_eq!((zero.tokens, zero.cost, zero.currency.as_str()), (0, 0.0, "CNY"));
        assert_eq!(SEED_PERSIST_ATTEMPTS.load(Ordering::Relaxed), 2);
    }

    /// 批次校验用的时钟必须在拿到提交锁之后读取，避免等锁跨日后用旧时间。
    #[test]
    fn commit_reads_clock_inside_commit_lock() {
        let _guard = lock_test_state();
        reset_test_state();
        let (day_start, now) = test_day_and_now();
        assert!(commit_collection(
            begin_collection(),
            TodayUsageCollected {
                day_start,
                tokens: BTreeMap::from([("zai".to_string(), 1)]),
                total_tokens: 1,
                display_cost: 1.0,
                is_usd: false,
            },
            || {
                assert!(
                    commit_lock().try_lock().is_err(),
                    "clock must be read after acquiring the commit lock"
                );
                now
            },
            |_| {},
        ));
    }

    /// A 先开始、B 后开始且先提交；A 晚到提交时不能写任何缓存/种子，
    /// 也不能触发发布回调（生产中的 tooltip / 岛事件）。
    #[test]
    fn stale_batch_cannot_write_or_publish_after_newer_batch() {
        let _guard = lock_test_state();
        reset_test_state();
        let (day_start, now) = test_day_and_now();
        let a_sequence = begin_collection();
        let b_sequence = begin_collection();
        let mut published = Vec::new();
        assert!(commit_collection(
            b_sequence,
            TodayUsageCollected {
                day_start,
                tokens: BTreeMap::from([("zai".to_string(), 98765)]),
                total_tokens: 98765,
                display_cost: 15.8,
                is_usd: true,
            },
            || now,
            |summary| published.push(summary.clone()),
        ));
        let totals_b = totals().expect("B 应已发布");
        let snapshot_b = snapshot().expect("B 应已写快照");
        let seed_count = SEED_PERSIST_ATTEMPTS.load(Ordering::Relaxed);

        let mut stale_publish = 0;
        assert!(!commit_collection(
            a_sequence,
            TodayUsageCollected {
                day_start,
                tokens: BTreeMap::from([("zai".to_string(), 132)]),
                total_tokens: 132,
                display_cost: 0.34,
                is_usd: false,
            },
            || now + 1,
            |_| stale_publish += 1,
        ));
        assert_eq!(stale_publish, 0, "stale batch published");
        assert_eq!(totals().as_ref(), Some(&totals_b));
        assert_eq!(snapshot().as_ref(), Some(&snapshot_b));
        assert_eq!(
            SEED_PERSIST_ATTEMPTS.load(Ordering::Relaxed),
            seed_count,
            "stale batch attempted a seed write"
        );
        assert_eq!(published, vec![totals_b]);
    }

    /// 昨天开始的采集在跨日后提交时必须整体丢弃。
    #[test]
    fn previous_day_collection_cannot_commit() {
        let _guard = lock_test_state();
        reset_test_state();
        let (day_start, now) = test_day_and_now();
        let mut published = 0;
        assert!(!commit_collection(
            begin_collection(),
            TodayUsageCollected {
                day_start: day_start - 86_400_000,
                tokens: BTreeMap::from([("zai".to_string(), 42)]),
                total_tokens: 42,
                display_cost: 4.2,
                is_usd: false,
            },
            || now,
            |_| published += 1,
        ));
        assert_eq!(published, 0);
        assert_eq!(totals(), None);
        assert_eq!(snapshot(), None);
        assert_eq!(SEED_PERSIST_ATTEMPTS.load(Ordering::Relaxed), 0);
    }

    /// store/snapshot 往返：写入即读到，覆盖写生效。
    #[test]
    fn store_and_snapshot_round_trip() {
        let _guard = lock_test_state();
        reset_test_state();
        let now = now_ms();
        let day_start = local_day_start(now);
        store(
            day_start,
            BTreeMap::from([("codex".to_string(), 7), ("kimi".to_string(), 3)]),
        );
        let got = snapshot().expect("刚写入的快照必须读得到");
        assert_eq!(got.day_start, day_start);
        assert_eq!(got.tokens.get("codex"), Some(&7));
        assert!(got.used("kimi"));
        assert!(got.fresh());

        store(day_start, BTreeMap::new());
        let got = snapshot().unwrap();
        assert!(got.tokens.is_empty());
        assert!(!got.used("codex"));
    }
}
