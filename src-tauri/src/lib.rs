#![allow(linker_messages)]

mod accounts;
mod agent_assets;
mod agent_quota_history;
mod agent_theme;
mod agent_visibility;
mod alibaba;
mod alibabatoken;
mod claude;
mod cli_quota;
mod codex;
mod copilot;
mod codex_quota_analysis;
mod combined_usage;
mod cookie_util;
mod credential_overview;
mod cursor;
mod db;
mod deepseek;
mod dsh;
mod gemini;
mod gemini_usage;
mod session_usage;
mod grok;
mod hud_bar;
mod island;
// 灵动岛设置独立窗口：岛展开面板齿轮打开的 1100×720 无边框大窗，建窗铁律
// 与 main_window 同源（懒创建、关闭=隐藏），见模块 doc
mod island_settings_window;
mod kimi;
mod login_cache;
mod kimi_oauth;
mod local_agents;
mod local_day;
mod longcat;
mod main_window;
mod minimax;
mod minimaxcode;
mod mimo;
mod model_speed;
mod moonshot;
mod net_config;
mod opencode;
mod opencodego;
// panel 悬浮窗：按设置按需建窗 + 启用开关（原 tauri.conf.json 静态定义
// 已移除，见 panel.rs 模块注释）
mod panel;
mod pet;
mod pets;
mod pricing;
mod pricing_sync;
mod projects;
mod provider_credentials;
mod provider_login;
mod provider_quota;
mod subscription_quota;
mod provider_quota_history;
mod qoder;
mod quota;
mod quota_history;
#[cfg(test)]
mod quota_samples;
// 额度重置提醒：额度窗口临近重置时弹系统通知（只读内存登记表，不发网络请求）
mod quota_reminder;
mod remote_time;
mod request_logs;
mod session_hud;
// 主窗口「会话」页取数：实时会话账本 + 单会话上下文水位（复用 request_logs
// 的来源查询，只按会话重新分组，见模块注释）
mod session_inspect;
mod shortcut;
mod snippets;
mod stepfun;
mod sync;
mod today_usage;
mod token_speed;
mod toolbox;
// 自定义托盘右键菜单窗口：macOS 与 Windows 编译。macOS 是被迫摘菜单——
// 挂原生 NSMenu 会让托盘点击事件不再送达（上游 tray-icon#355），右键改弹
// HTML 菜单窗口；Windows 是主动采用同一面板（右键事件无此问题，纯产品
// 决策统一体验）；Linux 保留原生菜单，本模块不参与编译，保证 Linux 零
// 行为变化。见 tray_menu.rs 模块注释
#[cfg(any(target_os = "macos", target_os = "windows"))]
mod tray_menu;
// WebView2 建窗参数统一辅助：所有窗口共用 --process-per-site 合并渲染
// 进程（内存压降专项，见模块注释）
mod webview_args;
mod zai;
mod zcode_crypto;
mod zcode_sessions;
mod zcode_speed_evidence;

use pricing::{load_pricing, save_pricing, ModelPrice, PricingConfig};
use quota::QuotaResult;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
// 原生菜单类型仅 Linux 使用（macOS 托盘不再挂 NSMenu、Windows 改用
// tray_menu 自定义面板，见 setup_tray 注释）；两平台上不加 cfg 会变成
// 未使用导入告警
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
use tauri::menu::{CheckMenuItem, Menu, MenuItem};
use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, LogicalPosition, Manager, PhysicalSize, WindowEvent,
};
use tauri_plugin_updater::UpdaterExt;

/// 计费所需的字段抽象。ModelStat / BucketModelStat / request_logs::RequestLogRow
/// 都实现它，这样 cost_for 可同时服务 compute_cost、get_trend 与请求日志页的
/// 逐行折算（get_codex_usage / get_claude_usage 的桶内模型聚合同款）。
pub(crate) trait Billable {
    fn model_id(&self) -> &str;
    fn input_tokens(&self) -> i64;
    fn output_tokens(&self) -> i64;
    fn cache_read_tokens(&self) -> i64;
    fn cache_write_tokens(&self) -> i64 { 0 }
    fn total_tokens(&self) -> i64 { self.input_tokens() + self.output_tokens() }
}

impl Billable for db::ModelStat {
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

impl Billable for db::BucketModelStat {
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

/// 按 price map 计算单个模型的花费（每百万 token 计价）。
/// input_tokens 已包含 cache_read_tokens，缓存读部分按缓存价计费，
/// 剩余非缓存输入部分才按输入价计费。
/// 查找按 pricing::model_id_candidates 的候选顺序：原始 db 形态优先，未命中时
/// 再试「去掉 provider 前段」的形态（第三方 CLI 会把 provider 配置名拼进模型 id，
/// 如 zhipuai-coding-plan/glm-5.3-flash）；每一形态都先精确匹配、再按
/// 「小写 + 点号归一」兜底（价格条目与 db 的 model_id 大小写或点号/连字符写法可能
/// 不一致，让任何形态都能算出花费）。原始形态恒优先，模型名自身带 "/" 时不会被
/// 截断形态抢先命中。线性扫描仅在 miss 时发生。
pub(crate) fn cost_for<B: Billable>(s: &B, map: &BTreeMap<String, ModelPrice>) -> f64 {
    cost_for_source(s, map, "zcode")
}

pub(crate) fn cost_for_source<B: Billable>(s: &B, map: &BTreeMap<String, ModelPrice>, source: &str) -> f64 {
    priced_cost_for_source(s, map, source).unwrap_or_default()
}

/// Preserve the distinction between an explicitly free model and a missing
/// local price. Existing totals retain their zero fallback.
pub(crate) fn priced_cost_for_source<B: Billable>(
    s: &B,
    map: &BTreeMap<String, ModelPrice>,
    source: &str,
) -> Option<f64> {
    priced_cost_parts_for_source(s, map, source).map(|(total, _)| total)
}

/// Same resolved price as `priced_cost_for_source`, plus its four USD cost parts.
/// Unknown model prices remain `None`; an explicitly zero-priced model is `Some(0)`.
pub(crate) fn priced_cost_parts_for_source<B: Billable>(
    s: &B,
    map: &BTreeMap<String, ModelPrice>,
    source: &str,
) -> Option<(f64, pricing::PriceCostParts)> {
    pricing::priced_cost_parts_for_model(
        map,
        s.model_id(),
        source,
        s.input_tokens(),
        s.output_tokens(),
        s.cache_read_tokens(),
        s.cache_write_tokens(),
        s.total_tokens(),
    )
}

/// 当前 USD→CNY 汇率（与 Cursor 配置共用同一来源，每日自动更新；非法值回退 7.2）。
/// 价格只存美元，人民币花费 = 美元花费 × 该汇率实时折算。
#[tauri::command]
fn load_fx_rate() -> f64 {
    let rate = cursor::load_cursor_config()
        .map(|c| c.usd_cny_rate)
        .unwrap_or(7.2);
    if rate > 0.0 {
        rate
    } else {
        7.2
    }
}

/// get_stats 命令的入参
#[derive(Debug, Deserialize)]
struct StatsRequest {
    from_ms: i64,
    to_ms: i64,
}

/// get_stats：返回时间范围内的统计 + 按模型分组。
/// async + spawn_blocking：SQLite 查询（busy_timeout 3s），前端每 30s 高频调用，
/// ZCode 写入高峰期同步执行会让主线程秒级阻塞，卸载到阻塞线程池。
#[tauri::command]
async fn get_stats(req: StatsRequest) -> Result<db::Stats, String> {
    tauri::async_runtime::spawn_blocking(move || db::query_stats(req.from_ms, req.to_ms))
        .await
        .map_err(|e| format!("统计查询任务失败: {e}"))?
}

/// list_models：列出所有出现过的模型，价格设置页的配价表单数据源。
/// 来源 = 本地 ZCode 库 ∪ Codex 导入库 ∪ Claude 导入库 ∪ 注册表内的本地读取型
/// agent（kimi/dsh/opencode/未来新增）∪ 远端同步的全部设备模型
/// （让"其他设备在用、本机没有"的模型也能直接配价并参与价格更新检查）。
/// 按 (provider_id, model_id) 去重、按 model_id 排序。
/// 远端清单带 5 分钟缓存、失败静默降级为空；远端 HTTP 不能跑在主线程，
/// 与其他含网络/磁盘 I/O 的命令一样 async + spawn_blocking。
#[tauri::command]
async fn list_models() -> Result<Vec<db::ModelInfo>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        // ZCode 本地库是主数据源，但未安装/未使用 ZCode 的机器上库可能不存在
        // 或打不开：按空列表降级，不能让价格设置页整体加载失败。codex/claude/
        // 注册表来源/远端为增量来源，同样静默降级。注册表来源由 local_agents
        // 遍历产出——新增 agent 只要注册表加一行，这里就自动进价格配置页。
        let zcode = zcode_models_or_empty(db::list_models());
        let codex_models = codex::list_models().unwrap_or_default();
        let claude_models = claude::list_models().unwrap_or_default();
        let remote = sync::remote_models_cached()
            .into_iter()
            .map(|m| db::ModelInfo {
                // 远端记录 provider_id 可能为空，用来源标识兜底，保证去重键稳定
                provider_id: if m.provider_id.is_empty() {
                    m.source
                } else {
                    m.provider_id
                },
                model_id: m.model_id,
            })
            .collect();
        let mut lists = vec![zcode, codex_models, claude_models];
        lists.extend(local_agents::model_lists(local_agents::all()));
        lists.push(remote);
        Ok(merge_model_lists(lists))
    })
    .await
    .map_err(|e| format!("模型列表查询任务失败: {e}"))?
}

/// ZCode 本地库缺失/打开失败时按空列表降级（与 codex/claude 等增量来源的
/// 降级惯例一致），保证未使用 ZCode 的机器上价格清单与更新检查仍可用。
fn zcode_models_or_empty(result: Result<Vec<db::ModelInfo>, String>) -> Vec<db::ModelInfo> {
    match result {
        Ok(models) => models,
        Err(e) => {
            eprintln!("[agenthud-pricing] ZCode 模型清单不可用，已按空列表降级: {e}");
            Vec::new()
        }
    }
}

/// 合并多个来源的模型清单：(provider_id, model_id) 去重、按 model_id 排序。
/// 纯函数（list_models 命令用），抽出来便于测试多来源去重与排序。
fn merge_model_lists(lists: Vec<Vec<db::ModelInfo>>) -> Vec<db::ModelInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut all: Vec<db::ModelInfo> = Vec::new();
    for m in lists.into_iter().flatten() {
        if seen.insert((m.provider_id.clone(), m.model_id.clone())) {
            all.push(m);
        }
    }
    all.sort_by(|a, b| a.model_id.cmp(&b.model_id).then(a.provider_id.cmp(&b.provider_id)));
    all
}

/// get_pricing：读取价格配置
#[tauri::command]
fn get_pricing() -> Result<PricingConfig, String> {
    load_pricing()
}

/// set_pricing：保存价格配置
#[tauri::command]
fn set_pricing(config: PricingConfig) -> Result<(), String> {
    let old = load_pricing().unwrap_or_default();
    save_pricing(&config)?;
    // 未配置同步服务时只记内存/落盘，不产生任何网络请求
    pricing_sync::record_local_change(&old, &config);
    // 通知主面板/大窗重读本地价格（无服务端时也生效）
    sync::emit_pricing_updated(false, true);
    Ok(())
}

/// currency.json 的两个写方（set_currency / set_currency_mode）共用的互斥锁：
/// 两者都是「读→改→写」，无锁并发时毫秒级交错会把对方刚写入的字段用旧
/// 快照冲掉（典型：语言跟随链的 set_currency 丢失用户手动 mode）。
/// 照 accounts.rs 的 accounts_lock 先例（OnceLock + 毒锁恢复）。
static CURRENCY_LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();

fn currency_lock() -> &'static std::sync::Mutex<()> {
    CURRENCY_LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

/// set_currency：保存货币偏好。前端切换货币时同步给后端，面板 / 主窗口的
/// 花费口径据此刷新（菜单栏已不显示文字，不再刷新标题）。
/// 今日用量刷新含 SQLite 查询（开启同步后还有 HTTP 请求），必须卸载到阻塞
/// 线程池，否则同步 command 在主线程执行会阻塞 UI。
#[tauri::command]
fn set_currency(currency: String, app: AppHandle) -> Result<(), String> {
    // 持 CURRENCY_LOCK 罩住「读→改→写」临界区，与 set_currency_mode 串行化；
    // 临界区仅覆盖落盘（毫秒级文件 IO），锁随函数返回释放
    let _guard = currency_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    pricing::save_currency(&currency)?;
    let _ = tauri::async_runtime::spawn_blocking(move || {
        refresh_today_usage(&app);
    });
    Ok(())
}

/// 币种来源变化事件（set_currency_mode 落盘后广播）：payload =
/// { mode, currency }。面板与主窗口各窗监听后同步本地展示——主窗口改了
/// 币种，面板的花费口径与灵动岛上的金额跟着变。事件名风格
/// 沿 zbar://pricing-updated。
const CURRENCY_CHANGED_EVENT: &str = "zbar://currency-changed";

/// get_currency_setting：读取币种设置（mode 三态 + 生效币种）。
/// 主窗口设置页与面板启动对齐用（轻量文件读，无需 spawn_blocking）。
#[tauri::command]
fn get_currency_setting() -> Result<pricing::CurrencySetting, String> {
    Ok(pricing::load_currency_setting())
}

/// set_currency_mode：设置币种来源（follow / cny / usd，主窗口设置页入口）。
/// 落盘后广播币种变化事件（面板 + 主窗口各窗同步），并立即刷新一次今日
/// 用量（生效币种可能已切换，灵动岛上的花费不必等 30s 周期）。刷新含
/// SQLite 查询，卸载到阻塞线程池（与 set_currency 同款模式）。
#[tauri::command]
fn set_currency_mode(mode: String, app: AppHandle) -> Result<pricing::CurrencySetting, String> {
    // 持 CURRENCY_LOCK：与 set_currency 的「读→改→写」串行化（同上），
    // 防止手动 mode 写入被语言跟随链的旧快照交错覆盖
    let _guard = currency_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let setting = pricing::save_currency_mode(&mode)?;
    let payload = serde_json::json!({
        "mode": setting.mode,
        "currency": setting.currency,
    });
    let _ = app.emit(CURRENCY_CHANGED_EVENT, payload);
    let _ = tauri::async_runtime::spawn_blocking(move || {
        refresh_today_usage(&app);
    });
    Ok(setting)
}

/// 汇总价格差异检查的遍历主体：「实际调用过 ∪ 用户已配置 ∪ 远端同步」的模型 id。
/// check_pricing_updates（内置参考表）与 pricing::fetch_modelsdev_diff（在线官方价）
/// 共用同一构建，保证两种参考源对同一模型的 new/changed/missing 结论口径一致。
/// 多库查询（SQLite/文件 IO），须在 spawn_blocking 内调用。
pub(crate) fn collect_relevant_models(
    user: &PricingConfig,
) -> Result<std::collections::HashSet<String>, String> {
    // 相关模型 = 数据库里出现过的 + 用户已配置的
    let mut relevant: std::collections::HashSet<String> = std::collections::HashSet::new();
    zcode_models_or_empty(db::list_models())
        .into_iter()
        .for_each(|m| {
            relevant.insert(m.model_id);
        });
    // Codex 导入库出现过的模型也纳入检查主体（未安装/导入失败时静默跳过，
    // 不影响其他来源的检查；ZCode 库缺失同样按空列表跳过）
    if let Ok(models) = codex::list_models() {
        models.into_iter().for_each(|m| {
            relevant.insert(m.model_id);
        });
    }
    // Claude 导入库同上
    if let Ok(models) = claude::list_models() {
        models.into_iter().for_each(|m| {
            relevant.insert(m.model_id);
        });
    }
    // 注册表内的本地读取型 agent（kimi/dsh/opencode/未来新增）同上：
    // 新增 agent 只要注册表加一行就自动进价格检查主体，不必再改这里。
    // 尤其 dsh / opencode 的 provider 是自由字符串（deepseek-account /
    // opencode-go / 第三方路由），更要靠这里把实际用到的 model_id 纳入，
    // 避免价格配置页漏项。
    for models in local_agents::model_lists(local_agents::all()) {
        models.into_iter().for_each(|m| {
            relevant.insert(m.model_id);
        });
    }
    // 远端同步（其他设备上传）的模型同样纳入：本机没有但其他设备在用的
    // 模型（如 gpt-5.6-sol）也需要配价——参考表收录则提示新增可一键应用，
    // 未收录则以 missing 暴露提醒手动补价；服务器不可用时静默降级为空
    sync::remote_models_cached().into_iter().for_each(|m| {
        relevant.insert(m.model_id);
    });
    relevant.extend(user.usd.keys().cloned());
    // 隐藏名单过滤：价格设置页「删除」过的模型不再进入差异检查主体——两个参考源
    // （内置表/models.dev）共用本构建，同步生效；计费查找 cost_for 不受影响
    Ok(pricing::filter_hidden_models(relevant, &user.hidden))
}

/// check_pricing_updates：对比用户当前配置与内置参考表（编译期嵌入），返回差异。
/// 仅用于"检查更新"提示，绝不自动覆盖。价格对比本身无网络请求（唯一例外：
/// 启用多设备同步时 remote_models_cached 缓存过期会顺带刷新一次设备模型清单）。
/// 差异判定只看 USD 原始价（人民币按汇率折算展示，由前端实时计算）。
/// 遍历主体见 collect_relevant_models：实际在用但两边都没价格的模型会以
/// missing 暴露（花费按 0 计）。
/// async + spawn_blocking：多库查询（SQLite/文件 IO）不能跑在主线程。
#[tauri::command]
async fn check_pricing_updates() -> Result<pricing::PricingDiff, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let user = load_pricing()?;
        let relevant = collect_relevant_models(&user)?;
        Ok(pricing::diff_pricing(&user, &relevant))
    })
    .await
    .map_err(|e| format!("检查任务执行失败: {e}"))?
}

/// apply_pricing_updates：把用户勾选的价格项合并进 pricing 并保存。
/// items: Vec<{model_id, currency, price}>
#[derive(Debug, Deserialize)]
struct ApplyPriceItem {
    model_id: String,
    currency: String,
    price: pricing::ModelPrice,
}

#[tauri::command]
fn apply_pricing_updates(items: Vec<ApplyPriceItem>) -> Result<PricingConfig, String> {
    let tuples: Vec<(String, String, pricing::ModelPrice)> = items
        .into_iter()
        .map(|i| (i.model_id, i.currency, i.price))
        .collect();
    let old = load_pricing().unwrap_or_default();
    let updated = pricing::apply_updates(&tuples)?;
    // 与 set_pricing 同一路径：同步服务可用时记 pending，下一轮按模型下发
    pricing_sync::record_local_change(&old, &updated);
    sync::emit_pricing_updated(false, true);
    Ok(updated)
}

/// get_shortcut_config：读取全局快捷键配置
#[tauri::command]
fn get_shortcut_config() -> Result<shortcut::ShortcutConfig, String> {
    Ok(shortcut::load_shortcut())
}

/// set_shortcut_config：先验证再应用，成功后才持久化。
/// 顺序很重要：若先保存非法 accelerator，会导致后续启动永久注册失败。
/// apply 失败时（如 accelerator 非法/被占用），回滚到之前已保存的旧配置，
/// 保证运行时快捷键不会因一次失败的尝试而彻底失效。
#[tauri::command]
fn set_shortcut_config(
    config: shortcut::ShortcutConfig,
    app: AppHandle,
) -> Result<(), String> {
    // 记住旧配置，用于失败回滚
    let old = shortcut::load_shortcut();
    // 先应用（内部会先 unregister_all 再 register，注册失败返回 Err）
    if let Err(e) = apply_shortcut(&app, &config) {
        // 回滚：重新注册旧配置（旧配置此前已验证可用）
        let _ = apply_shortcut(&app, &old);
        return Err(e);
    }
    // 应用成功才保存，避免非法配置落盘
    shortcut::save_shortcut(&config)
}

/// 注销当前快捷键（设置关闭时用）。
#[tauri::command]
fn unregister_shortcut(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let gs = app.global_shortcut();
    gs.unregister_all().map_err(|e| format!("注销快捷键失败: {e}"))
}

/// fetch_quota：实时查询 Coding Plan 额度（5小时窗口 + 每周）。
/// 凭证与端点由后端自动推断（只读 ZCode 客户端登录态，无入参）。
/// async + spawn_blocking：内部为同步 HTTP（ureq），必须卸载到阻塞线程池，
/// 否则同步 command 在主线程执行时，网络慢会冻结托盘/窗口事件（前端每 30s 调一次）。
#[tauri::command]
async fn fetch_quota() -> Result<QuotaResult, String> {
    tauri::async_runtime::spawn_blocking(quota::fetch_quota)
        .await
        .map_err(|e| format!("额度查询任务失败: {e}"))?
}

// ===== 多智谱账号切换（accounts.rs）=====
// 以下命令是全应用唯一允许写 ~/.zcode/v2/（credentials.json / config.json）
// 的入口，且只发生在 switch_account 的事务内部；额度查询路径始终只读。

/// 列出账号快照 + 实时解密推断当前登录账号（文件 IO + AES 解密）。
#[tauri::command]
async fn list_accounts() -> Result<accounts::AccountsState, String> {
    tauri::async_runtime::spawn_blocking(accounts::list_accounts)
        .await
        .map_err(|e| format!("读取账号列表任务失败: {e}"))?
}

/// 捕获当前 ZCode 登录为快照（读两文件 + 写快照，文件 IO）。
#[tauri::command]
async fn capture_account() -> Result<accounts::CaptureOutcome, String> {
    tauri::async_runtime::spawn_blocking(accounts::capture_account)
        .await
        .map_err(|e| format!("捕获账号任务失败: {e}"))?
}

/// 切换登录账号：备份 → 退出 ZCode → 写回凭证 → 重启（Windows 下含 exe 路径
/// 捕获 + 优雅/强杀两级轮询，最坏 15s 上下；macOS 轮询最长约 8s。重 IO，必须
/// spawn_blocking，否则冻结托盘/窗口事件）。
/// expect_fingerprint：无人值守自动切换传入触发时观察到的当前登录指纹，
/// 持锁后现场不符则取消切换（防排队期间用户手动切换被覆盖）；手动切换不传。
#[tauri::command]
async fn switch_account(
    app: AppHandle,
    id: String,
    expect_fingerprint: Option<String>,
) -> Result<accounts::SwitchOutcome, String> {
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        accounts::switch_account(&id, expect_fingerprint.as_deref())
    })
    .await
    .map_err(|e| format!("切换账号任务失败: {e}"))??;
    use tauri::Emitter;
    let _ = app.emit("zbar://account-changed", ());
    Ok(outcome)
}

/// 删除账号快照（仅删本应用快照文件，不影响 ZCode 当前登录）。
/// 持 ACCOUNTS_LOCK（与切换事务互斥，切换最长约 8s），必须 spawn_blocking
/// 避免同步命令在主线程等锁冻结托盘/窗口事件。
#[tauri::command]
async fn remove_account(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || accounts::remove_account(&id))
        .await
        .map_err(|e| format!("删除账号任务失败: {e}"))?
}

/// 重命名账号快照（只改 display_name）。同 remove_account：持锁操作
/// 统一卸载到阻塞线程池。
#[tauri::command]
async fn rename_account(id: String, name: String) -> Result<accounts::AccountMeta, String> {
    tauri::async_runtime::spawn_blocking(move || accounts::rename_account(&id, &name))
        .await
        .map_err(|e| format!("重命名账号任务失败: {e}"))?
}

/// 查询全部账号快照各自的订阅额度（读快照 + 按账号并行 HTTP，
/// 单账号 15s 超时独立计时）。凭证取自各账号捕获时的快照，不依赖当前
/// 登录态；查询成功的同时写带指纹的历史采样（各账号"今日增量"的数据源），
/// 读路径按指纹过滤，不污染当前账号。
#[tauri::command]
async fn account_quotas() -> Result<Vec<accounts::AccountQuotaEntry>, String> {
    tauri::async_runtime::spawn_blocking(accounts::account_quotas)
        .await
        .map_err(|e| format!("多账号额度查询任务失败: {e}"))?
}

// ===== 应用级设置（accounts.rs 的 ~/.agenthud/app-settings.json）=====
// 主窗口设置页读写；自动捕获线程每周期自己重读文件，命令侧无需通知线程
//（改完下一周期即生效）。

/// 读取应用设置（自动捕获开关等；轻量文件读）。
#[tauri::command]
fn get_app_settings() -> Result<accounts::AppSettings, String> {
    Ok(accounts::load_app_settings())
}

/// app-settings.json 的写方（set_auto_capture）互斥锁：该命令是「读→改→写」，
/// 连点/多窗并发会让两次读改写交错——临时文件同名时物理交错可损坏文件，
/// 而损坏回退默认开（与用户关闭意图相反）。照 accounts_lock 先例。
static APP_SETTINGS_LOCK: std::sync::OnceLock<std::sync::Mutex<()>> =
    std::sync::OnceLock::new();

fn app_settings_lock() -> &'static std::sync::Mutex<()> {
    APP_SETTINGS_LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

/// 写自动捕获开关（读-改-写：先取最新设置，只覆盖目标字段，防止未来
/// 文件里新增字段被整份旧快照写回冲掉）。
#[tauri::command]
fn set_auto_capture(enabled: bool) -> Result<accounts::AppSettings, String> {
    // 持 APP_SETTINGS_LOCK 罩住「读→改→写」临界区，串行化并发调用，
    // 防止交错丢更新或临时文件物理交错损坏 JSON
    let _guard = app_settings_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut settings = accounts::load_app_settings();
    settings.auto_capture = enabled;
    accounts::save_app_settings_raw(&settings)?;
    Ok(settings)
}

// ===== 周额度追踪 / 对比页 =====
// 以下命令内部为全文件读取/逐行解析（quota_history，90 天约 38MB）或 SQLite 查询
// （busy_timeout 3s），对比页每 60s 触发一轮，统一 async + spawn_blocking
// 卸载到阻塞线程池，避免阻塞主线程（与 get_stats 同款模式）。

/// 读取额度快照历史（按 ts 升序）。默认为"当前账号视角"：
/// 过滤为"当前账号指纹 + 旧版无账号快照"——多账号并行采样写入后，
/// 其他账号的历史不得混入当前账号的趋势图（过滤规则见 filter_for_current）。
/// all=true 返回全部账号的本机快照（各账号"今日增量"多端合并计算用）；
/// from_ms 非空时只返回 ts >= from_ms 的快照（今日增量的 60s 轮询只需
/// 当日数据，避免 90 天全量 ~38MB 逐轮过 IPC）。
#[tauri::command]
async fn get_quota_history(
    all: Option<bool>,
    from_ms: Option<i64>,
) -> Result<std::sync::Arc<Vec<quota_history::QuotaSnapshot>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let snaps = quota_history::load_all()?;
        // 返回类型为 Arc 共享：缓存命中路径（60s 轮询）零克隆直达 IPC 序列化；
        // 只有 from_ms 过滤需要新组装一份当日子集
        Ok(match from_ms {
            Some(from) => std::sync::Arc::new(
                snaps
                    .iter()
                    .filter(|s| s.ts >= from)
                    .cloned()
                    .collect::<Vec<_>>(),
            ),
            None => snaps,
        })
        .map(|snaps| {
            if all.unwrap_or(false) {
                return snaps;
            }
            let current = accounts::current_fingerprint().map(|fp| fp.user_id);
            std::sync::Arc::new(quota_history::filter_for_current(&snaps, &current))
        })
    })
    .await
    .map_err(|e| format!("读取快照历史任务失败: {e}"))?
}

/// 解析快照为"智谱重置周期"列表（对比页用，当前账号视角，过滤同上）。
#[tauri::command]
async fn get_weekly_compare() -> Result<Vec<quota_history::WeeklyPeriod>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let current = accounts::current_fingerprint().map(|fp| fp.user_id);
        let all = quota_history::load_all()?;
        let filtered = quota_history::filter_for_current(&all, &current);
        Ok(quota_history::split_periods(&filtered))
    })
    .await
    .map_err(|e| format!("周期解析任务失败: {e}"))?
}

/// 用指定快照解析周额度周期。
/// 对比页在启用多设备筛选时会把本机与远端快照合并后传入，避免周期列表
/// 永远只由本机历史决定，导致“远端设备”没有周期或周期边界与 Token 不一致。
#[tauri::command]
async fn get_weekly_compare_for_snapshots(
    snapshots: Vec<quota_history::QuotaSnapshot>,
) -> Result<Vec<quota_history::WeeklyPeriod>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(quota_history::split_periods(&snapshots))
    })
    .await
    .map_err(|e| format!("指定快照周期解析任务失败: {e}"))?
}

/// 今日增量：(增量百分比, 今日采样数)，按当前登录账号指纹过滤。
/// 指纹严格匹配（旧版无账号快照不参与）——切号当日的混合序列一旦计入，
/// 峰值与首条分属不同账号，增量会跨账号失真。拿不到指纹（未登录）给 (0, 0)。
#[tauri::command]
async fn get_today_delta() -> Result<(u32, u32), String> {
    tauri::async_runtime::spawn_blocking(|| {
        let fp = accounts::current_fingerprint().map(|f| f.user_id);
        match fp {
            Some(fp) => Ok(quota_history::today_deltas(&[fp])
                .map_err(|e| format!("读取今日增量失败: {e}"))?
                .into_values()
                .next()
                .unwrap_or((0, 0))),
            None => Ok((0, 0)),
        }
    })
    .await
    .map_err(|e| format!("今日增量任务失败: {e}"))?
}

/// 读取本机额度快照。可选来源用于其他窗口更新单个订阅后的局部刷新。
#[derive(Debug, Deserialize)]
struct AgentQuotaHistoryRequest {
    from_ms: i64,
    to_ms: i64,
    #[serde(default)]
    latest_per_source: bool,
    source: Option<String>,
}

/// Opaque markers only. A dashboard returning to the foreground can check
/// whether the login changed without querying any subscription service.
#[tauri::command]
async fn get_agent_quota_periods() -> Result<agent_quota_history::Periods, String> {
    tauri::async_runtime::spawn_blocking(agent_quota_history::Periods::dashboard)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_agent_quota_history(
    req: AgentQuotaHistoryRequest,
) -> Result<Vec<agent_quota_history::AgentQuotaSnapshot>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(source) = req.source {
            return agent_quota_history::load_source(
                &agent_quota_history::history_path()?,
                &source,
                req.from_ms..req.to_ms,
                req.latest_per_source,
            );
        }
        if req.latest_per_source {
            return agent_quota_history::latest_by_source(
                &agent_quota_history::history_path()?,
                req.from_ms,
                req.to_ms,
            );
        }
        agent_quota_history::load_range(req.from_ms, req.to_ms)
    })
    .await
    .map_err(|e| format!("读取 Agent 额度快照任务失败: {e}"))?
}

#[tauri::command]
async fn get_codex_quota_analysis() -> Result<Option<codex_quota_analysis::QuotaAnalysis>, String> {
    tauri::async_runtime::spawn_blocking(codex_quota_analysis::analyze)
        .await
        .map_err(|e| format!("读取 Codex 额度分析任务失败: {e}"))?
}

/// 读取 provider 通道额度快照历史（provider_quota_history：凭证型
/// provider，按已确认的本机凭证周期区分）。主窗口「额度驾驶舱」页
/// （QuotaPage）的纯本地历史读取，不发 HTTP。复用 AgentQuotaHistoryRequest
/// 的 {from_ms, to_ms} 形状，spawn_blocking 卸载全文件逐行解析。
#[tauri::command]
async fn get_provider_quota_history(
    req: AgentQuotaHistoryRequest,
) -> Result<Vec<provider_quota_history::ProviderQuotaHistorySnapshot>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        provider_quota_history::load_range(req.from_ms, req.to_ms)
    })
    .await
    .map_err(|e| format!("读取 provider 额度快照任务失败: {e}"))?
}

/// 清空额度快照历史（设置页"清理历史"用）。provider 快照历史
/// （provider_quota_history）与 Agent 快照历史一并清理，保持口径一致。
#[tauri::command]
fn clear_quota_history() -> Result<(), String> {
    quota_history::clear_history()?;
    agent_quota_history::clear_history()?;
    codex_quota_analysis::clear_history()?;
    provider_quota_history::clear_history()
}

/// 对比页"实际 token"列（本地部分）：对一组周期 [reset_at, end_at)
/// 逐周期聚合本地 model_usage 的 token。前端再合并远端。
#[tauri::command]
async fn get_compare_tokens(
    periods: Vec<(i64, i64)>,
) -> Result<Vec<WeeklyTokenBucket>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let buckets = db::query_period_buckets(&periods)?;
        Ok(buckets
            .into_iter()
            .map(|b| WeeklyTokenBucket {
                reset_at: b.reset_at,
                end_at: b.end_at,
                total_tokens: b.total_tokens,
                requests: b.requests,
            })
            .collect())
    })
    .await
    .map_err(|e| format!("对比 token 任务失败: {e}"))?
}

/// 按 Agent 和指定周期聚合 Token。
/// source: zai / codex / claude / cursor ∪ 注册表内的本地读取型 agent
/// （kimi / dsh / opencode / 未来新增）；周期区间统一使用 [reset_at, end_at)。
#[tauri::command]
async fn get_compare_tokens_for_agent(
    source: String,
    periods: Vec<(i64, i64)>,
) -> Result<Vec<WeeklyTokenBucket>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        compare_tokens_for_agent_blocking(&source, &periods)
    })
    .await
    .map_err(|e| format!("按 Agent 对比 token 任务失败: {e}"))?
}

/// 按来源聚合 Token 的阻塞实现：`get_compare_tokens_for_agent` 与 HUD
/// 详情卡的今日/24h 汇总共用同一套来源路由（zai/codex/claude/cursor ∪
/// 本地注册表 kimi/dsh/opencode/minimaxcode）。HUD 的 agent id 与后端
/// 来源名在调用侧做一次别名映射。
fn compare_tokens_for_agent_blocking(
    source: &str,
    periods: &[(i64, i64)],
) -> Result<Vec<WeeklyTokenBucket>, String> {
    let buckets = match source {
        "zai" => db::query_period_buckets(periods),
        "codex" => codex::query_period_buckets(periods),
        "claude" => claude::query_period_buckets(periods),
        "cursor" => {
            let from_ms = periods.iter().map(|(from, _)| *from).min().unwrap_or(0);
            let to_ms = periods.iter().map(|(_, to)| *to).max().unwrap_or(0);
            cursor::fetch_cursor_period_buckets(from_ms, to_ms, periods)
        }
        other => match local_agents::compare_period_buckets(
            local_agents::all(),
            other,
            periods,
        ) {
            Some(result) => result,
            None => Err(format!("未知的对比 Agent: {source}")),
        },
    }?;
    Ok(buckets
        .into_iter()
        .map(|b| WeeklyTokenBucket {
            reset_at: b.reset_at,
            end_at: b.end_at,
            total_tokens: b.total_tokens,
            requests: b.requests,
        })
        .collect())
}

/// HUD 详情卡 24h 柱状图的单小时桶。
///
/// 除总量外拆出输入/输出/缓存三段：详情卡画堆叠柱（与参考产品
/// agent-hud-open 的 Tokens 直方图同构），图例与 tooltip 也用这三段。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentTokenBucket {
    /// 本地整点标签（"14:00"）
    label: String,
    tokens: i64,
    requests: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_tokens: i64,
}

/// HUD 详情卡的 Token 汇总（点击/悬浮条目时才查询，避免 30s 轮询里反复
/// 扫全部 agent 库）：今日（本地自然日）+ 最近 24h 的 token / 请求数 +
/// 24h 小时分布（柱状图）。
///
/// **口径为全部设备**：多设备同步可用时，会并入同步服务上其他设备（排除
/// 本机 device_id，本机部分仍直读本地库，避免双计）的今日/24h/累计；
/// 同步未启用、未注册或请求失败则退回纯本机口径，并通过 `all_devices`
/// 告诉前端当前是哪种口径。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentTokenSummary {
    today_tokens: i64,
    today_requests: i64,
    day_tokens: i64,
    day_requests: i64,
    /// 累计（全时段）：24h 为空时详情卡仍能给出"用过量"的实据，而不是
    /// 整块显示 0。Cursor 无本地/同步明细，恒 0（前端显示「—」）。
    total_tokens: i64,
    total_requests: i64,
    /// true = 已并入其他设备（全部设备口径）；false = 仅本机。
    all_devices: bool,
    buckets: Vec<AgentTokenBucket>,
}

/// 按来源查最近 24h 小时桶（HUD 详情卡柱状图）。
///
/// 与 `compare_tokens_for_agent_blocking` 相同的来源映射与容错口径：查询
/// 失败不让整个汇总失败（汇总仍可显示今日/24h 数字），Cursor 没有本地
/// 小时库，直接返回空数组（前端只画汇总不画柱）。
fn agent_token_trend_blocking(
    source: &str,
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<AgentTokenBucket>, String> {
    let buckets = match source {
        "zai" => db::query_hud_hour_trend(from_ms, to_ms),
        "codex" => codex::query_hud_hour_trend(from_ms, to_ms),
        "claude" => claude::query_hud_hour_trend(from_ms, to_ms),
        "kimi" => kimi::query_hud_hour_trend(from_ms, to_ms),
        "dsh" => dsh::query_hud_hour_trend(from_ms, to_ms),
        "opencode" => opencode::query_hud_hour_trend(from_ms, to_ms),
        "minimaxcode" => minimaxcode::query_hud_hour_trend(from_ms, to_ms),
        // Session importers register their query implementation in local_agents.
        // Cursor and unknown sources have no local hourly series.
        other => match local_agents::find(other) {
            Some(agent) => agent.query_trend(from_ms, to_ms, "hour"),
            None => return Ok(Vec::new()),
        },
    }?;
    Ok(buckets
        .into_iter()
        .map(|b| AgentTokenBucket {
            label: b.label,
            tokens: b.total_tokens,
            requests: b.requests,
            input_tokens: b.by_model.iter().map(|m| m.input_tokens).sum(),
            output_tokens: b.by_model.iter().map(|m| m.output_tokens).sum(),
            cache_tokens: b.by_model.iter().map(|m| m.cache_read_tokens).sum(),
        })
        .collect())
}

/// HUD 详情卡「其他设备」的 Token 汇总。
///
/// 只保存三档合计 + 24h 小时桶：足够与本地直读结果合并出「全部设备」
/// 口径，又不把远端逐条明细搬进 HUD。
struct HudRemoteTokens {
    today_tokens: i64,
    today_requests: i64,
    day_tokens: i64,
    day_requests: i64,
    total_tokens: i64,
    total_requests: i64,
    trend: Vec<sync::RemoteTrendBucket>,
}

/// 拉取其他设备的 Token 汇总（恒排除本机 device_id，本机部分由本地库直读）。
///
/// 三次请求都是聚合，不拉逐条明细：
/// 1. `/usage` 24h（hour 桶）→ 24h 合计 + 直方图桶；
/// 2. `/usage` 今日（day 桶；`overall` 仍按精确区间统计）→ 今日合计；
/// 3. `/usage_records` 累计（limit=0，只要 by_model 汇总）→ 累计合计。
///    不走 `/usage` 是因为它从 from_ms 起逐桶循环，0 → now 的日桶有上万个。
///
/// 同步未启用、未注册、缺本机 device_id（无法排除本机）或任一请求失败
/// 都返回 None：HUD 宁可少算，不能双计或把失败伪装成全部设备。
fn fetch_hud_remote_tokens(
    backend_source: &str,
    today_start: i64,
    now: i64,
) -> Option<HudRemoteTokens> {
    fetch_hud_remote_tokens_with(
        backend_source,
        today_start,
        now,
        sync::load_sync_config,
        sync::fetch_hud_remote_usage_with_config,
        sync::fetch_remote_usage_records_with_config,
    )
}

/// 可注入同步查询的 HUD 远端 Token 核心（单测用）；生产入口保持原签名。
fn fetch_hud_remote_tokens_with<C, U, R>(
    backend_source: &str,
    today_start: i64,
    now: i64,
    load_config: C,
    mut fetch_usage: U,
    fetch_records: R,
) -> Option<HudRemoteTokens>
where
    C: FnOnce() -> Result<sync::SyncConfig, String>,
    U: FnMut(
        sync::RemoteUsageRequest,
        &sync::SyncConfig,
    ) -> Result<sync::RemoteUsage, String>,
    R: FnOnce(
        sync::RemoteUsageRecordsRequest,
        &sync::SyncConfig,
    ) -> Result<sync::RemoteUsageRecords, String>,
{
    // 后端来源名 → 同步服务 source（`zai` 在服务端叫 `zcode`、`opencode`
    // 等异名映射统一在 today_usage 的命名表里，别再手写字面量）
    let sync_source = crate::today_usage::sync_source(backend_source)?;
    let cfg = load_config().ok()?;
    let exclude_device = crate::today_usage::remote_usage_exclusion(
        cfg.enabled,
        &cfg.device_token,
        &cfg.device_id,
    )?;
    let request = |from_ms: i64, bucket: &str| sync::RemoteUsageRequest {
        from_ms,
        to_ms: now,
        bucket: bucket.to_string(),
        exclude_device: exclude_device.to_string(),
        devices: String::new(),
        source: sync_source.to_string(),
    };
    let day = fetch_usage(request(now - 86_400_000, "hour"), &cfg).ok()?;
    let today = fetch_usage(request(today_start, "day"), &cfg).ok()?;
    let records = fetch_records(
        sync::RemoteUsageRecordsRequest {
            from_ms: 0,
            to_ms: now,
            source: sync_source.to_string(),
            model_id: String::new(),
            exclude_device: exclude_device.to_string(),
            devices: String::new(),
            limit: 0,
            offset: 0,
        },
        &cfg,
    )
    .ok()?;
    Some(HudRemoteTokens {
        today_tokens: today.overall.total_tokens,
        today_requests: today.overall.requests,
        day_tokens: day.overall.total_tokens,
        day_requests: day.overall.requests,
        total_tokens: records.by_model.iter().map(|m| m.total_tokens).sum(),
        total_requests: records.by_model.iter().map(|m| m.requests).sum(),
        trend: day.trend,
    })
}

/// 远端桶起始时间 → UTC 毫秒。复用共享的绝对时间解析（正整数秒/毫秒与
/// 严格带时区 ISO），共享入口已确保 Chrono UTC 可表示；无效输入返回 None。
fn remote_trend_ms(label: &str) -> Option<i64> {
    crate::remote_time::parse_remote_absolute_ms(label)
}

/// 本地 24h 轴的完整小时桶序列（含首尾对齐后的第一桶与空桶）。
fn hour_axis(from_ms: i64, to_ms: i64) -> Vec<AgentTokenBucket> {
    const HOUR_MS: i64 = 3_600_000;
    let mut at = db::align_bucket_start(from_ms, "hour");
    let mut out = Vec::new();
    while at < to_ms {
        out.push(AgentTokenBucket {
            label: db::bucket_label(at, "hour"),
            tokens: 0,
            requests: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_tokens: 0,
        });
        let Some(next) = at.checked_add(HOUR_MS) else {
            break;
        };
        at = next;
    }
    out
}

/// 把远端小时桶按真实 UTC 毫秒位置并入本地桶。桶位置以查询窗口
/// `[from_ms, to_ms)` 与本地 `align_bucket_start` 对齐为准；同标签的
/// 首尾/夏令时重复小时靠绝对时间区分，远端乱序或稀疏不影响位置。
fn merge_remote_trend(
    buckets: &mut [AgentTokenBucket],
    remote: &[sync::RemoteTrendBucket],
    from_ms: i64,
    to_ms: i64,
) {
    const HOUR_MS: i64 = 3_600_000;
    let start = db::align_bucket_start(from_ms, "hour");
    if to_ms <= start {
        return;
    }
    for r in remote {
        let Some(ms) = remote_trend_ms(&r.label) else {
            continue;
        };
        // 先用未取整的原始时间校验窗口，避免 14:30 的越界标签被向下
        // 对齐到 14:00 后落进最后一桶。
        if ms < start || ms >= to_ms {
            continue;
        }
        let at = db::align_bucket_start(ms, "hour");
        if at < start || at >= to_ms {
            continue;
        }
        let Some(index) = at
            .checked_sub(start)
            .and_then(|diff| usize::try_from(diff / HOUR_MS).ok())
        else {
            continue;
        };
        let Some(bucket) = buckets.get_mut(index) else {
            continue;
        };
        bucket.tokens += r.total_tokens;
        bucket.requests += r.requests;
        bucket.input_tokens += r.by_model.iter().map(|m| m.input_tokens).sum::<i64>();
        bucket.output_tokens += r.by_model.iter().map(|m| m.output_tokens).sum::<i64>();
        bucket.cache_tokens += r.by_model.iter().map(|m| m.cache_read_tokens).sum::<i64>();
    }
}

/// 本机没有小时库时，用同一本地窗口轴承载远端桶；窗口内没有真实用量
/// （或只有越界/无效时间）则保持空态，不伪造一整排零桶。
fn remote_only_trend(
    from_ms: i64,
    to_ms: i64,
    remote: &[sync::RemoteTrendBucket],
) -> Vec<AgentTokenBucket> {
    let mut buckets = hour_axis(from_ms, to_ms);
    merge_remote_trend(&mut buckets, remote, from_ms, to_ms);
    if buckets.iter().any(|b| b.tokens > 0 || b.requests > 0) {
        buckets
    } else {
        Vec::new()
    }
}

/// HUD Token 的本地今日起点与滚动 24h 起点（同一个 now）。
fn hud_token_ranges(now: i64) -> (i64, i64) {
    (
        crate::today_usage::local_day_start(now),
        now - 86_400_000,
    )
}

#[tauri::command]
async fn get_agent_token_summary(source: String) -> Result<AgentTokenSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let now = crate::today_usage::now_ms();
        let (today_start, day_start) = hud_token_ranges(now);
        let periods = vec![(today_start, now), (day_start, now)];
        // HUD 侧的 source 用 UI agent id；后端本地注册表的 source 名略有
        // 差异（opencodego → opencode、minimax → minimaxcode）。
        let backend_source = match source.as_str() {
            "opencodego" => "opencode",
            "minimax" => "minimaxcode",
            other => other,
        };
        let buckets = compare_tokens_for_agent_blocking(backend_source, &periods)?;
        let today = buckets.first();
        let day = buckets.get(1);
        // 累计只对本地来源查；Cursor 的 usage 在远端 events 接口，
        // 全时段拉取代价过大且没有本地小时库，保持 0（前端显示「—」）。
        let (mut total_tokens, mut total_requests) = if backend_source == "cursor" {
            (0, 0)
        } else {
            compare_tokens_for_agent_blocking(backend_source, &[(0, now)])
                .ok()
                .and_then(|all| all.into_iter().next())
                .map(|b| (b.total_tokens, b.requests))
                .unwrap_or((0, 0))
        };
        let mut today_tokens = today.map(|b| b.total_tokens).unwrap_or(0);
        let mut today_requests = today.map(|b| b.requests).unwrap_or(0);
        let mut day_tokens = day.map(|b| b.total_tokens).unwrap_or(0);
        let mut day_requests = day.map(|b| b.requests).unwrap_or(0);
        // 柱状图失败只丢图，不让整张卡的汇总一起失败。
        let mut trend =
            agent_token_trend_blocking(backend_source, day_start, now).unwrap_or_default();
        // 全部设备口径：本机部分上面已直读，这里并入同步服务上其他设备
        // （远端恒带 exclude_device=本机，两个集合不相交，相加即免去重）。
        // 同步未启用/不可达 → None，保持纯本机并由 all_devices 告知前端。
        let remote = fetch_hud_remote_tokens(backend_source, today_start, now);
        if let Some(remote) = &remote {
            today_tokens += remote.today_tokens;
            today_requests += remote.today_requests;
            day_tokens += remote.day_tokens;
            day_requests += remote.day_requests;
            total_tokens += remote.total_tokens;
            total_requests += remote.total_requests;
            if trend.is_empty() {
                // 本机没有该来源的库、但其他设备用过：用远端桶撑起时间轴。
                // 远端服务即使零数据也会返回整段空桶；此时保持空轴（前端
                // 显示「—」），别把「哪儿都没有数据」伪装成「24h 零调用」。
                let has_remote_data = remote.total_tokens > 0
                    || remote
                        .trend
                        .iter()
                        .any(|b| b.total_tokens > 0 || b.requests > 0);
                if has_remote_data {
                    trend = remote_only_trend(day_start, now, &remote.trend);
                }
            } else {
                merge_remote_trend(&mut trend, &remote.trend, day_start, now);
            }
        }
        Ok(AgentTokenSummary {
            today_tokens,
            today_requests,
            day_tokens,
            day_requests,
            total_tokens,
            total_requests,
            all_devices: remote.is_some(),
            buckets: trend,
        })
    })
    .await
    .map_err(|e| format!("HUD Token 汇总任务失败: {e}"))?
}

/// 主面板把 localStorage 里的 agent 展示开关同步到 Rust 侧镜像文件，
/// 供 ZCode 注入额度线程过滤「设置里开启的 agent」。
#[tauri::command]
fn save_agent_visibility(
    visibility: std::collections::BTreeMap<String, bool>,
) -> Result<(), String> {
    crate::agent_visibility::save(&visibility)
}

// ===== Cursor 用量统计 =====

/// get_cursor_usage 的入参
#[derive(Debug, Deserialize)]
struct CursorUsageRequest {
    from_ms: i64,
    to_ms: i64,
}

/// Only aggregate events. This command never writes a quota sample.
#[tauri::command]
async fn get_cursor_usage_events(req: CursorUsageRequest) -> Result<cursor::CursorEventUsage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        cursor::fetch_cursor_usage_events(req.from_ms, req.to_ms)
    })
    .await
    .map_err(|e| format!("Cursor 用量查询失败: {e}"))?
}

#[tauri::command]
async fn get_cursor_usage_period() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(cursor::usage_period)
        .await
        .map_err(|e| e.to_string())
}

/// 额度驾驶舱刷新后重读本机历史。仅返回是否取得有效的个人额度窗口。
#[tauri::command]
async fn refresh_cursor_quota() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(reading) = cursor::fetch_plan()? else {
            return Ok(false);
        };
        if cursor::current_period().as_ref() != Some(&reading.period) {
            return Err("Cursor 登录已变更，请刷新额度".into());
        }
        let windows = reading.plan.quota_windows(reading.cycle_end.as_deref());
        if windows.is_empty() {
            return Ok(false);
        }
        // A cache hit must retain the original sampling time.
        append_agent_quota_snapshot_at(
            "cursor",
            reading.membership,
            reading.observed_at,
            windows,
            Some(reading.period),
        );
        Ok(true)
    })
    .await
    .map_err(|e| format!("Cursor 额度查询失败: {e}"))?
}

/// 拉取 Cursor 用量快照（套餐额度 + events 明细）。
/// async + spawn_blocking：内部为同步 HTTP（ureq），必须卸载到阻塞线程池，
/// 避免网络 I/O 冻结 Tauri 主线程（托盘、窗口事件循环）。
#[tauri::command]
async fn get_cursor_usage(req: CursorUsageRequest) -> Result<cursor::CursorSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut result = cursor::fetch_cursor_snapshot(req.from_ms, req.to_ms);
        if let Ok(snapshot) = &mut result {
            if cursor::current_period().as_ref() != Some(&snapshot.login_period) {
                return Err("Cursor 登录已变更，请刷新额度".into());
            }
            let now = crate::today_usage::now_ms();
            snapshot.today_quota = cursor::fresh_today_quota(snapshot.today_quota.take(), now);
            let has_today_quota = snapshot
                .today_quota
                .as_ref()
                .map(|quota| quota.auto_pct.is_some() || quota.api_pct.is_some())
                .unwrap_or(false);
            if has_today_quota {
                append_cursor_today_quota_snapshot(snapshot, now);
            } else if let Some(plan) = &snapshot.plan {
                append_agent_quota_snapshot_at(
                    "cursor",
                    snapshot.membership_type.clone(),
                    now,
                    plan.quota_windows_at(snapshot.billing_cycle_end.as_deref(), now),
                    Some(snapshot.login_period.clone()),
                );
            }
            // 历史处理可能阻塞到次日；返回前再核对归属日，过期增量不得泄漏给界面。
            snapshot.today_quota = cursor::fresh_today_quota(
                snapshot.today_quota.take(),
                crate::today_usage::now_ms(),
            );
        }
        result
    })
    .await
    .map_err(|e| format!("Cursor 后台任务失败: {e}"))?
}

/// 读取 Cursor 配置
#[tauri::command]
fn get_cursor_config() -> Result<cursor::CursorConfig, String> {
    cursor::load_cursor_config()
}

/// 保存 Cursor 配置
#[tauri::command]
fn set_cursor_config(config: cursor::CursorConfig) -> Result<(), String> {
    cursor::save_cursor_config(&config)
}

/// fetch_fx_rate：立即联网获取最新 USD→CNY 汇率（多源容错）并写入 cursor 配置，
/// 返回 (汇率, 来源名)。设置页「立即更新」按钮用。
/// async + spawn_blocking：内部为同步 HTTP（ureq），必须卸载到阻塞线程池，
/// 避免网络 I/O 冻结 Tauri 主线程（与 check_pricing_updates 同款模式）。
#[tauri::command]
async fn fetch_fx_rate() -> Result<(f64, String), String> {
    tauri::async_runtime::spawn_blocking(cursor::fetch_fx_rate)
        .await
        .map_err(|e| format!("汇率获取任务失败: {e}"))?
}

// ===== 网络代理（models.dev 价格同步与汇率更新共用）=====

/// get_proxy_config：读取网络代理配置（proxy 为空 = 直连）
#[tauri::command]
fn get_proxy_config() -> Result<net_config::ProxyConfig, String> {
    net_config::load_proxy_config()
}

/// set_proxy_config：保存网络代理配置（仅持久化，不发探测请求——
/// 代理是否可用以实际同步/汇率更新时的报错为准）
#[tauri::command]
fn set_proxy_config(proxy: String) -> Result<(), String> {
    net_config::save_proxy_config(&proxy)
}

/// sync_modelsdev_pricing 命令的返回结构
#[derive(Debug, Serialize)]
struct ModelsdevSyncResult {
    /// 与内置检查同构的价格差异（version 固定为 "models.dev"）
    diff: pricing::PricingDiff,
    /// 数据抓取时间（ms 时间戳，前端格式化为"数据时间"）
    fetched_at: i64,
    /// 是否来自本地缓存（网络失败降级，前端标注"缓存（离线）"）
    from_cache: bool,
}

/// sync_modelsdev_pricing：从 models.dev 在线同步官方厂商价格并生成差异
/// （仅用户手动触发，不做自动定时同步）。代理走 net_config 统一配置。
/// async + spawn_blocking：内部为同步 HTTP（ureq，约 5MB 下载，超时 30s），
/// 必须卸载到阻塞线程池，避免网络慢冻结托盘/窗口事件（与 fetch_fx_rate 同款模式）。
#[tauri::command]
async fn sync_modelsdev_pricing() -> Result<ModelsdevSyncResult, String> {
    tauri::async_runtime::spawn_blocking(pricing::fetch_modelsdev_diff)
        .await
        .map_err(|e| format!("models.dev 同步任务失败: {e}"))?
        .map(|(diff, fetched_at, from_cache)| ModelsdevSyncResult {
            diff,
            fetched_at,
            from_cache,
        })
}

// ===== Codex 用量统计 =====

/// The quota cockpit reads the actual samples from history after refreshing.
#[tauri::command]
async fn refresh_cli_quota(source: cli_quota::Source) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || source.refresh())
        .await
        .map_err(|_| "订阅额度查询任务失败".to_owned())?
        .map_err(|_| "无法刷新订阅额度".to_owned())
}

/// Shared Codex, Claude and Kimi request. Older callers still get live quota.
#[derive(Debug, Deserialize)]
struct CliUsageRequest {
    from_ms: i64,
    to_ms: i64,
    bucket: String,
    #[serde(default)]
    with_modes: bool,
    #[serde(default)]
    usage_only: bool,
}

impl CliUsageRequest {
    // Skip the entire quota path, including account lookup, fallback and sampling.
    fn start_quota<T>(&self, start: impl FnOnce() -> T) -> Option<T> {
        (!self.usage_only).then(start)
    }
}

/// get_codex_usage 返回的 Codex 快照：
/// 本地导入库统计 + 趋势（含花费，与 get_trend 同款计算）+ 最新订阅额度。
#[derive(Debug, Serialize)]
struct CodexSnapshot {
    no_local_logs: bool,
    stats: db::Stats,
    trend: Vec<TrendBucket>,
    rate_limits: Option<codex::CodexRateLimits>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    mode_usage: Vec<codex::ModeUsageBucket>,
}

fn codex_snapshot(
    stats: db::Stats,
    trend: Vec<TrendBucket>,
    mode_usage: Vec<codex::ModeUsageBucket>,
    missing_dir: bool,
    rate_limits: Option<codex::CodexRateLimits>,
) -> Result<CodexSnapshot, String> {
    if missing_dir && rate_limits.as_ref().is_none_or(|r| r.login_period.is_none()) {
        return Err("未找到 Codex 会话目录或可用的订阅额度".into());
    }
    Ok(CodexSnapshot {
        no_local_logs: stats.earliest_ms.is_none() && rate_limits.is_some(),
        stats,
        trend,
        rate_limits,
        mode_usage,
    })
}

/// 拉取 Codex 用量快照（本地 sessions jsonl 增量导入 + 聚合查询）。
/// async + spawn_blocking：首次导入要解析大量会话文件（文件 IO + SQLite 写入），
/// 与 get_stats 同款卸载到阻塞线程池，避免阻塞主线程。
#[tauri::command]
async fn get_codex_usage(req: CliUsageRequest) -> Result<CodexSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 额度拉取（60s 缓存 / 负缓存 / single-flight，见 codex.rs）与
        // stats/trend/花费折算无数据依赖：先起线程发 HTTP，本线程继续
        // 本地查询，最后 join 取结果——cache miss 时 HTTP（最坏 10s）不再
        // 串行阻塞本地聚合。采样写入只看 freshness，语义不变。
        let missing_dir = matches!(codex::sessions_dir_path().try_exists(), Ok(false));
        if req.usage_only && missing_dir {
            return Err("未找到 Codex 会话目录".into());
        }
        let live = req.start_quota(|| {
            (codex::current_key(), std::thread::spawn(codex::panel_limits))
        });
        let stats = if missing_dir {
            db::Stats { from_ms: req.from_ms, to_ms: req.to_ms, ..Default::default() }
        } else {
            codex::query_stats(req.from_ms, req.to_ms)?
        };
        let (buckets, mode_usage) = if stats.earliest_ms.is_none() {
            (Vec::new(), Vec::new())
        } else {
            codex::query_trend_and_modes(req.from_ms, req.to_ms, &req.bucket, req.with_modes)?
        };
        let pricing = load_pricing().unwrap_or_default();
        let (login, rate_limits) = live
            .map(|(login, handle)| (login, handle.join().unwrap_or_default()))
            .unwrap_or_default();
        if let Some(live) = rate_limits.as_ref().filter(|r| codex::confirmed(r)) {
            if !missing_dir {
                if let Err(error) = codex::backfill(live, || Ok(())) {
                    eprintln!("[agenthud-codex] 无法补齐本机额度历史: {error}");
                }
            }
        }

        // 花费计算与 get_trend 完全同款：桶内按模型聚合后用 cost_for 求和。
        // 只存美元价：人民币花费 = 美元花费 × 当前汇率（实时折算）
        let fx = load_fx_rate();
        let trend = buckets
            .into_iter()
            .map(|b| {
                let cost_usd = b
                    .by_model
                    .iter()
                    .map(|m| cost_for(m, &pricing.usd))
                    .sum::<f64>();
                TrendBucket {
                    label: b.label,
                    total_tokens: b.total_tokens,
                    requests: b.requests,
                    cost_cny: cost_usd * fx,
                    cost_usd,
                    by_model: bucket_models(&b.by_model),
                }
            })
            .collect();

        let rate_limits = rate_limits.filter(|r| {
            login.is_some() && login == codex::current_key()
                && (r.login_period.is_none() || codex::confirmed(r))
        });
        codex_snapshot(stats, trend, mode_usage, missing_dir, rate_limits)
    })
    .await
    .map_err(|e| format!("Codex 查询任务失败: {e}"))?
}

/// 诊断 Codex 数据导入（排查"暂无数据"问题）
#[tauri::command]
async fn get_codex_debug() -> Result<codex::CodexDebugInfo, String> {
    tauri::async_runtime::spawn_blocking(codex::debug_info)
        .await
        .map_err(|e| format!("Codex 诊断任务失败: {e}"))?
}

// ===== Claude 用量统计 =====

/// get_claude_usage 返回的 Claude 快照：
/// 本地导入库统计 + 趋势（含花费，与 get_trend 同款计算）+ 实时订阅额度。
#[derive(Debug, Serialize)]
struct ClaudeSnapshot {
    stats: db::Stats,
    trend: Vec<TrendBucket>,
    no_local_logs: bool,
    rate_limits: Option<claude::ClaudeRateLimits>,
    /// 授权类额度失败的明确提示（OAuth 凭证缺失 / token 被拒 401/403，
    /// 用户可自助修复）；网络类失败与成功路径为 None（保持既有静默降级）。
    rate_limits_error: Option<String>,
}

// A new login may have a valid subscription but no projects directory yet.
// Keep missing logs distinct from a measured zero and from a database error.
fn claude_quota_only(
    req: &CliUsageRequest,
    live: Result<(Option<claude::ClaudeRateLimits>, bool), claude::ClaudeUsageFailure>,
) -> Result<ClaudeSnapshot, String> {
    let Ok((Some(limits), _)) = live else {
        return Err("未找到 Claude 会话目录或可用的订阅额度".into());
    };
    Ok(ClaudeSnapshot {
        stats: db::Stats { from_ms: req.from_ms, to_ms: req.to_ms, ..Default::default() },
        trend: Vec::new(),
        no_local_logs: true,
        rate_limits: Some(limits),
        rate_limits_error: None,
    })
}

/// 拉取 Claude 用量快照（本地 projects jsonl 增量导入 + 聚合查询）。
/// async + spawn_blocking：与 get_codex_usage 同款卸载到阻塞线程池。
/// 额度只有实时来源（会话文件无 rate_limits，与 Codex 不同）：网络类失败
/// （未登录订阅/网络不通/第三方中转）静默降级为 null，额度块不展示；
/// 授权类失败（OAuth 条目缺失 / token 失效）经 rate_limits_error 透出
/// 明确中文提示，供前端在额度卡位置展示。
#[tauri::command]
async fn get_claude_usage(req: CliUsageRequest) -> Result<ClaudeSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 额度拉取与 stats/trend/花费折算无数据依赖：先起线程发 HTTP，
        // 本线程继续本地查询，最后 join 取结果（同 get_codex_usage 模式）。
        let live_handle = req.start_quota(|| {
            std::thread::spawn(claude::fetch_live_rate_limits_with_freshness)
        });
        let finish_live = || {
            let Some(handle) = live_handle else { return Ok((None, false)) };
            let result = handle.join().unwrap_or_else(|_| {
                Err(claude::ClaudeUsageFailure::Other("实时额度线程异常退出".into()))
            });
            // The HUD can detect a new login while this command imports logs.
            if let Ok((Some(limits), _)) = &result {
                if limits.login_period != claude::current_period() {
                    return Err(claude::ClaudeUsageFailure::Other("Claude 登录已变更".into()));
                }
            }
            result
        };
        if matches!(claude::projects_dir_path().try_exists(), Ok(false)) {
            if req.usage_only {
                return Err("未找到 Claude 会话目录".into());
            }
            return claude_quota_only(&req, finish_live());
        }
        let stats = claude::query_stats(req.from_ms, req.to_ms)?;
        let buckets = if stats.earliest_ms.is_none() {
            Vec::new()
        } else {
            claude::query_trend(req.from_ms, req.to_ms, &req.bucket)?
        };
        let pricing = load_pricing().unwrap_or_default();
        let (rate_limits, rate_limits_error) = match finish_live() {
            Ok((live, _)) => (live, None),
            Err(f) => (None, f.user_message()),
        };
        // 花费计算与 get_trend 完全同款：桶内按模型聚合后用 cost_for 求和。
        // 只存美元价：人民币花费 = 美元花费 × 当前汇率（实时折算）
        let fx = load_fx_rate();
        let trend = buckets
            .into_iter()
            .map(|b| {
                let cost_usd = b
                    .by_model
                    .iter()
                    .map(|m| cost_for_source(m, &pricing.usd, "claude"))
                    .sum::<f64>();
                TrendBucket {
                    label: b.label,
                    total_tokens: b.total_tokens,
                    requests: b.requests,
                    cost_cny: cost_usd * fx,
                    cost_usd,
                    by_model: bucket_models(&b.by_model),
                }
            })
            .collect();

        Ok(ClaudeSnapshot {
            no_local_logs: stats.earliest_ms.is_none() && rate_limits.is_some(),
            stats,
            trend,
            rate_limits,
            rate_limits_error,
        })
    })
    .await
    .map_err(|e| format!("Claude 查询任务失败: {e}"))?
}

/// 诊断 Claude 数据导入（排查"暂无数据"问题）
#[tauri::command]
async fn get_claude_debug() -> Result<claude::ClaudeDebugInfo, String> {
    tauri::async_runtime::spawn_blocking(claude::debug_info)
        .await
        .map_err(|e| format!("Claude 诊断任务失败: {e}"))?
}

// ===== Kimi 用量统计 =====

/// get_kimi_usage 返回的 Kimi 快照：
/// 本地导入库统计 + 趋势（含花费，与 get_trend 同款计算）+ 实时订阅额度。
/// 额度失败（未配置凭据/网络不通）不阻断 stats/trend，中文原因单独返回。
#[derive(Debug, Serialize)]
struct KimiSnapshot {
    no_local_logs: bool,
    stats: db::Stats,
    trend: Vec<TrendBucket>,
    rate_limits: Option<kimi::KimiRateLimits>,
    /// 额度获取失败的中文原因（额度块不展示，用量统计不受影响）
    rate_limits_error: Option<String>,
}

fn kimi_snapshot(
    stats: db::Stats,
    trend: Vec<TrendBucket>,
    missing_dir: bool,
    live: Result<(Option<kimi::KimiRateLimits>, bool), String>,
    current_period: Option<String>,
) -> Result<KimiSnapshot, String> {
    let (rate_limits, rate_limits_error) = match live {
        Ok((Some(limits), _)) if current_period.is_some() && limits.login_period == current_period => {
            (Some(limits), None)
        }
        Ok((Some(_), _)) => (None, Some("Kimi 登录已变更，请刷新额度".into())),
        Ok((None, _)) => (None, None),
        Err(e) => (None, Some(e)),
    };
    if missing_dir && rate_limits.is_none() {
        return Err(rate_limits_error.unwrap_or_else(|| "未找到 Kimi 会话目录或可用的订阅额度".into()));
    }
    Ok(KimiSnapshot {
        no_local_logs: stats.earliest_ms.is_none() && rate_limits.is_some(),
        stats,
        trend,
        rate_limits,
        rate_limits_error,
    })
}

/// 拉取 Kimi 用量快照（本地 wire.jsonl 增量导入 + 聚合查询）。
/// async + spawn_blocking：与 get_claude_usage 同款卸载到阻塞线程池。
/// 额度只有实时来源（会话文件无 rate_limits）：usages 端点失败（未配置
/// API Key/未登录 CLI/网络不通）降级为 rate_limits=None + 中文错误说明。
#[tauri::command]
async fn get_kimi_usage(req: CliUsageRequest) -> Result<KimiSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 额度拉取与 stats/trend/花费折算无数据依赖：先起线程发 HTTP，
        // 本线程继续本地查询，最后 join 取结果（同 get_codex_usage 模式）。
        let missing_dir = matches!(kimi::sessions_dir_path().try_exists(), Ok(false));
        if req.usage_only && missing_dir {
            return Err("未找到 Kimi Code 会话目录".into());
        }
        let live_handle = req.start_quota(|| {
            std::thread::spawn(kimi::fetch_live_rate_limits_with_freshness)
        });
        let stats = if missing_dir {
            db::Stats { from_ms: req.from_ms, to_ms: req.to_ms, ..Default::default() }
        } else {
            kimi::query_stats(req.from_ms, req.to_ms)?
        };
        let buckets = if stats.earliest_ms.is_none() {
            Vec::new()
        } else {
            kimi::query_trend(req.from_ms, req.to_ms, &req.bucket)?
        };
        let pricing = load_pricing().unwrap_or_default();
        let live_rate_limits = match live_handle {
            Some(handle) => handle.join().unwrap_or_else(|_| Err("实时额度线程异常退出".into())),
            None => Ok((None, false)),
        };
        // 花费计算与 get_trend 完全同款：桶内按模型聚合后用 cost_for 求和。
        // 只存美元价：人民币花费 = 美元花费 × 当前汇率（实时折算）
        let fx = load_fx_rate();
        let trend = buckets
            .into_iter()
            .map(|b| {
                let cost_usd = b
                    .by_model
                    .iter()
                    .map(|m| cost_for_source(m, &pricing.usd, "kimi"))
                    .sum::<f64>();
                TrendBucket {
                    label: b.label,
                    total_tokens: b.total_tokens,
                    requests: b.requests,
                    cost_cny: cost_usd * fx,
                    cost_usd,
                    by_model: bucket_models(&b.by_model),
                }
            })
            .collect();

        let period = req.start_quota(kimi::current_period).flatten();
        kimi_snapshot(stats, trend, missing_dir, live_rate_limits, period)
    })
    .await
    .map_err(|e| format!("Kimi 查询任务失败: {e}"))?
}

/// 诊断 Kimi 数据导入（排查"暂无数据"问题）
#[tauri::command]
async fn get_kimi_debug() -> Result<kimi::KimiDebugInfo, String> {
    tauri::async_runtime::spawn_blocking(kimi::debug_info)
        .await
        .map_err(|e| format!("Kimi 诊断任务失败: {e}"))?
}

// ===== DeepSeek Harness 用量统计 =====

/// get_dsh_usage 的入参：时间范围 + 分桶粒度（"hour" | "day"）
#[derive(Debug, Deserialize)]
struct DshUsageRequest {
    from_ms: i64,
    to_ms: i64,
    bucket: String,
}

/// get_dsh_usage 返回的 DSH 快照：本地事件日志导入库的统计 + 趋势（含花费）。
/// **无额度字段**：DSH 的账户 grant 走未文档化的平台内部端点（x-dsh-auth-token），
/// 本项目不接；DeepSeek 余额请用 deepseek 服务（公开 /user/balance 接口）。
#[derive(Debug, Serialize)]
struct DshSnapshot {
    stats: db::Stats,
    trend: Vec<TrendBucket>,
}

/// 拉取 DSH 用量快照（本地 session.v4.jsonl.zstd 增量导入 + 聚合查询）。
/// async + spawn_blocking：与 get_claude_usage 同款卸载到阻塞线程池。
#[tauri::command]
async fn get_dsh_usage(req: DshUsageRequest) -> Result<DshSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let stats = dsh::query_stats(req.from_ms, req.to_ms)?;
        let buckets = dsh::query_trend(req.from_ms, req.to_ms, &req.bucket)?;
        let pricing = load_pricing().unwrap_or_default();

        // 花费计算与 get_claude_usage 同款：桶内按模型聚合后用 cost_for 求和。
        // 只存美元价：人民币花费 = 美元花费 × 当前汇率（实时折算）。
        // DSH 的 provider 是自由字符串（deepseek-account / deepseek-official /
        // opencode-go / 任意第三方），故按 model_id 查价并允许 miss → 0。
        let fx = load_fx_rate();
        let trend = buckets
            .into_iter()
            .map(|b| {
                let cost_usd = b
                    .by_model
                    .iter()
                    .map(|m| cost_for(m, &pricing.usd))
                    .sum::<f64>();
                TrendBucket {
                    label: b.label,
                    total_tokens: b.total_tokens,
                    requests: b.requests,
                    cost_cny: cost_usd * fx,
                    cost_usd,
                    by_model: bucket_models(&b.by_model),
                }
            })
            .collect();

        Ok(DshSnapshot { stats, trend })
    })
    .await
    .map_err(|e| format!("DSH 查询任务失败: {e}"))?
}

/// 诊断 DSH 数据导入（排查"暂无数据"问题）
#[tauri::command]
async fn get_dsh_debug() -> Result<dsh::DshDebugInfo, String> {
    tauri::async_runtime::spawn_blocking(dsh::debug_info)
        .await
        .map_err(|e| format!("DSH 诊断任务失败: {e}"))?
}

// ===== OpenCode（本地读取型）用量统计 =====

/// get_opencode_usage 的入参：时间范围 + 分桶粒度（"hour" | "day"）
#[derive(Debug, Deserialize)]
struct LocalUsageRequest {
    from_ms: i64,
    to_ms: i64,
    bucket: String,
}

/// get_opencode_usage 返回的 OpenCode 快照：本地 opencode.db 导入库的统计 +
/// 趋势（含花费）。**无额度字段**：Go 套餐额度走 opencodego 服务（官方
/// /zen/go/v1/usage 或本地估算），本命令只出「本地会话用量」。
#[derive(Debug, Serialize)]
struct LocalUsageSnapshot {
    stats: db::Stats,
    trend: Vec<TrendBucket>,
}

/// 拉取 OpenCode 用量快照（本地 opencode.db 增量导入 + 聚合查询）。
/// async + spawn_blocking：与 get_dsh_usage 同款卸载到阻塞线程池。
///
/// 花费计算与 get_dsh_usage 同款（桶内按模型聚合后用 cost_for 求和）。
/// 注意 OpenCode 自己在 `$.cost` 里记了成本，本模块的派生库把它另存为
/// `reported_cost_usd`（见 opencode.rs 模块头）；本命令暂仍按本项目价格表
/// 重算，需要官方口径时改用 opencode::query_reported_cost。
#[tauri::command]
async fn get_opencode_usage(req: LocalUsageRequest) -> Result<LocalUsageSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let stats = opencode::query_stats(req.from_ms, req.to_ms)?;
        let buckets = opencode::query_trend(req.from_ms, req.to_ms, &req.bucket)?;
        Ok(local_usage_snapshot(stats, buckets))
    })
    .await
    .map_err(|e| format!("OpenCode 查询任务失败: {e}"))?
}

#[tauri::command]
async fn get_copilot_usage(req: LocalUsageRequest) -> Result<LocalUsageSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (stats, buckets) = copilot::SOURCE.snapshot(req.from_ms, req.to_ms, &req.bucket)?;
        Ok(local_usage_snapshot(stats, buckets))
    })
    .await
    .map_err(|e| format!("Copilot CLI 查询任务失败: {e}"))?
}

#[tauri::command]
async fn get_gemini_usage(req: LocalUsageRequest) -> Result<LocalUsageSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (stats, buckets) = gemini_usage::SOURCE.snapshot(req.from_ms, req.to_ms, &req.bucket)?;
        Ok(local_usage_snapshot(stats, buckets))
    })
    .await
    .map_err(|e| format!("Gemini CLI 查询任务失败: {e}"))?
}

fn local_usage_snapshot(stats: db::Stats, buckets: Vec<db::TrendBucketRaw>) -> LocalUsageSnapshot {
    let pricing = load_pricing().unwrap_or_default();

    let fx = load_fx_rate();
    let trend = buckets
        .into_iter()
        .map(|b| {
            let cost_usd = b
                .by_model
                .iter()
                .map(|m| cost_for(m, &pricing.usd))
                .sum::<f64>();
            TrendBucket {
                label: b.label,
                total_tokens: b.total_tokens,
                requests: b.requests,
                cost_cny: cost_usd * fx,
                cost_usd,
                by_model: bucket_models(&b.by_model),
            }
        })
        .collect();

    LocalUsageSnapshot { stats, trend }
}

/// 诊断 OpenCode 数据导入（排查"暂无数据"问题）
#[tauri::command]
async fn get_opencode_debug() -> Result<opencode::OpencodeDebugInfo, String> {
    tauri::async_runtime::spawn_blocking(opencode::debug_info)
        .await
        .map_err(|e| format!("OpenCode 诊断任务失败: {e}"))?
}

// ===== MiniMax Code（本地读取型）用量统计 =====

/// get_minimaxcode_usage 的入参：时间范围 + 分桶粒度（"hour" | "day"）
#[derive(Debug, Deserialize)]
struct MinimaxcodeUsageRequest {
    from_ms: i64,
    to_ms: i64,
    bucket: String,
}

/// get_minimaxcode_usage 返回的 MiniMax Code 快照：本地 runtime-state.sqlite
/// 导入库的统计 + 趋势（含花费）。字段与 `LocalUsageSnapshot` 逐字段一致
/// （前端复用同一个用量面板组件，形状不同会渲染不出来），故与 OpenCode 一样
/// **不含额度字段**：Coding Plan 额度是并列的另一条来源，走 get_provider_quota
/// （provider 仍是既有的 `minimax`），本命令只出「本地用量」。
#[derive(Debug, Serialize)]
struct MinimaxcodeSnapshot {
    stats: db::Stats,
    trend: Vec<TrendBucket>,
}

/// 拉取 MiniMax Code 用量快照（本地 runtime-state.sqlite 增量导入 + 聚合查询）。
/// async + spawn_blocking：与 get_opencode_usage 同款卸载到阻塞线程池。
///
/// 花费计算与 get_dsh_usage / get_opencode_usage 同款（桶内按模型聚合后用
/// cost_for 求和）。注意 MiniMax Code 自己在 `cost_usd` 列记了成本，本模块的
/// 派生库把它另存为 `reported_cost_usd`（见 minimaxcode.rs 模块头）；本命令暂仍
/// 按本项目价格表重算，需要官方口径时改用 minimaxcode::query_reported_cost。
#[tauri::command]
async fn get_minimaxcode_usage(req: MinimaxcodeUsageRequest) -> Result<MinimaxcodeSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let stats = minimaxcode::query_stats(req.from_ms, req.to_ms)?;
        let buckets = minimaxcode::query_trend(req.from_ms, req.to_ms, &req.bucket)?;
        let pricing = load_pricing().unwrap_or_default();

        let fx = load_fx_rate();
        let trend = buckets
            .into_iter()
            .map(|b| {
                let cost_usd = b
                    .by_model
                    .iter()
                    .map(|m| cost_for(m, &pricing.usd))
                    .sum::<f64>();
                TrendBucket {
                    label: b.label,
                    total_tokens: b.total_tokens,
                    requests: b.requests,
                    cost_cny: cost_usd * fx,
                    cost_usd,
                    by_model: bucket_models(&b.by_model),
                }
            })
            .collect();

        Ok(MinimaxcodeSnapshot { stats, trend })
    })
    .await
    .map_err(|e| format!("MiniMax Code 查询任务失败: {e}"))?
}

/// 诊断 MiniMax Code 数据导入（排查"暂无数据"问题）
#[tauri::command]
async fn get_minimaxcode_debug() -> Result<minimaxcode::MinimaxcodeDebugInfo, String> {
    tauri::async_runtime::spawn_blocking(minimaxcode::debug_info)
        .await
        .map_err(|e| format!("MiniMax Code 诊断任务失败: {e}"))?
}

fn agent_quota_snapshot_at(
    source: &str,
    plan_type: Option<String>,
    ts: i64,
    windows: Vec<agent_quota_history::AgentQuotaWindow>,
    login_period: Option<String>,
) -> agent_quota_history::AgentQuotaSnapshot {
    agent_quota_history::AgentQuotaSnapshot {
        login_period,
        source: source.to_string(),
        ts,
        plan_type,
        windows,
        label: None,
        plan_name: None,
        balance: None,
        message: None,
        grok_monthly: None,
    }
}

fn append_agent_quota_snapshot_at(
    source: &str,
    plan_type: Option<String>,
    ts: i64,
    windows: Vec<agent_quota_history::AgentQuotaWindow>,
    login_period: Option<String>,
) {
    agent_quota_history::append_snapshot(&agent_quota_snapshot_at(
        source,
        plan_type,
        ts,
        windows,
        login_period,
    ));
}

/// 将 Cursor events 的今日扣费换算成 Auto / API 的今日百分比增量。
/// 旧历史里保存的是 provider 当前周期百分比，因此首次切换到 events 口径时
/// 先写入一个当天基线，再写入“基线 + 今日扣费”，避免丢掉已有采样或重复累计。
struct CursorTodayQuotaWrites {
    baseline: Vec<agent_quota_history::AgentQuotaWindow>,
    current: Vec<agent_quota_history::AgentQuotaWindow>,
}

fn cursor_today_quota_writes(
    snapshot: &cursor::CursorSnapshot,
    day_start: i64,
    existing: &[agent_quota_history::AgentQuotaSnapshot],
) -> Option<CursorTodayQuotaWrites> {
    let Some(today) = snapshot.today_quota.as_ref() else {
        return None;
    };
    if today.day_start != day_start {
        return None;
    }
    let Some(plan) = snapshot.plan.as_ref() else {
        return None;
    };
    let reset_at = snapshot
        .billing_cycle_end
        .as_deref()
        .and_then(parse_iso_ts_ms);
    let existing = existing
        .iter()
        .filter(|row| {
            row.login_period.as_ref() == Some(&snapshot.login_period)
                && row.ts >= day_start
        })
        .collect::<Vec<_>>();

    let mut baseline_windows = Vec::new();
    let mut current_windows = Vec::new();
    for (key, daily_pct, current_pct) in [
        ("cursor_auto", today.auto_pct, plan.auto_pct),
        ("cursor_api", today.api_pct, plan.api_pct),
    ] {
        let Some(daily_pct) = daily_pct.filter(|pct| pct.is_finite() && *pct > 0.0) else {
            continue;
        };
        let baseline = existing
            .iter()
            .filter(|snapshot| snapshot.source == "cursor")
            .flat_map(|item| {
                item.windows
                    .iter()
                    .filter(move |window| window.key == key && window.reset_at == reset_at)
                    .map(|window| window.used_pct)
            })
            .filter(|pct| pct.is_finite())
            .min_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal))
            .unwrap_or_else(|| (current_pct.unwrap_or(daily_pct) - daily_pct).max(0.0));
        let has_day_baseline = existing.iter().any(|item| {
            item.source == "cursor"
                && item.ts / 1000 == day_start / 1000
                && item
                    .windows
                    .iter()
                    .any(|window| window.key == key && window.reset_at == reset_at)
        });
        if !has_day_baseline {
            baseline_windows.push(agent_quota_history::AgentQuotaWindow {
                key: key.to_string(),
                used_pct: baseline,
                reset_at,
            });
        }
        current_windows.push(agent_quota_history::AgentQuotaWindow {
            key: key.to_string(),
            used_pct: (baseline + daily_pct).clamp(0.0, 100.0),
            reset_at,
        });
    }

    if current_windows.is_empty() {
        return None;
    }

    Some(CursorTodayQuotaWrites {
        baseline: baseline_windows,
        current: current_windows,
    })
}

fn append_cursor_today_quota_snapshot(snapshot: &cursor::CursorSnapshot, now: i64) {
    let Some(today) = snapshot.today_quota.as_ref() else {
        return;
    };
    let day_start = crate::today_usage::local_day_start(now);
    if today.day_start != day_start || snapshot.plan.is_none() {
        return;
    }
    let existing = agent_quota_history::load_range(day_start, now.saturating_add(1))
        .unwrap_or_default();
    let Some(writes) = cursor_today_quota_writes(snapshot, day_start, &existing) else {
        return;
    };
    if !writes.baseline.is_empty() {
        agent_quota_history::append_cursor_day_baseline(&agent_quota_snapshot_at(
            "cursor",
            snapshot.membership_type.clone(),
            day_start,
            writes.baseline,
            Some(snapshot.login_period.clone()),
        ));
    }
    append_agent_quota_snapshot_at(
        "cursor",
        snapshot.membership_type.clone(),
        now,
        writes.current,
        Some(snapshot.login_period.clone()),
    );
}

fn parse_iso_ts_ms(value: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// 对比页：单个周期的 token 聚合结果。
#[derive(Debug, Serialize)]
struct WeeklyTokenBucket {
    /// 周期开始（重置时间），作为 label 匹配键
    reset_at: i64,
    /// 周期结束时间
    end_at: i64,
    /// 桶内总 token
    total_tokens: i64,
    /// 桶内总请求数
    requests: i64,
}

/// compute_cost：根据统计 + 价格，计算花费（前端也会自己算，这里提供一份供托盘文字用）
#[derive(Debug, Serialize)]
struct CostResult {
    total_cny: f64,
    total_usd: f64,
    per_model_cny: Vec<ModelCost>,
    per_model_usd: Vec<ModelCost>,
}

#[derive(Debug, Serialize)]
struct ModelCost {
    model_id: String,
    cost: f64,
}

/// async + spawn_blocking：内部为 SQLite 查询（busy_timeout 3s），前端每 30s
/// 高频调用，与 get_stats 同款卸载到阻塞线程池，避免写入高峰期阻塞主线程。
#[tauri::command]
async fn compute_cost(req: StatsRequest) -> Result<CostResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let stats = db::query_stats(req.from_ms, req.to_ms)?;
        let pricing = load_pricing().unwrap_or_default();
        // 只存美元价：人民币花费 = 美元花费 × 当前汇率（实时折算）
        let fx = load_fx_rate();

        let per_model_usd: Vec<ModelCost> = stats
            .by_model
            .iter()
            .map(|s| ModelCost {
                model_id: s.model_id.clone(),
                cost: cost_for(s, &pricing.usd),
            })
            .collect();
        let per_model_cny: Vec<ModelCost> = per_model_usd
            .iter()
            .map(|m| ModelCost {
                model_id: m.model_id.clone(),
                cost: m.cost * fx,
            })
            .collect();

        Ok(CostResult {
            total_cny: per_model_cny.iter().map(|m| m.cost).sum(),
            total_usd: per_model_usd.iter().map(|m| m.cost).sum(),
            per_model_cny,
            per_model_usd,
        })
    })
    .await
    .map_err(|e| format!("花费计算任务失败: {e}"))?
}

/// 把报告内容写入 ~/.agenthud/reports/<filename>（更名前 ~/.zbar，启动自动迁移），
/// 并在系统文件管理器中打开该目录。
/// content: Markdown 文本；filename: 如 "周报-2026-08-05.md"
#[tauri::command]
fn save_report(content: String, filename: String) -> Result<String, String> {
    let dir = pricing::config_dir()?.join("reports");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建报告目录失败: {e}"))?;
    let path = dir.join(&filename);
    std::fs::write(&path, content).map_err(|e| format!("写入报告失败: {e}"))?;
    // 打开所在目录（而非文件本身），便于用户查看
    open::that(&dir).map_err(|e| format!("打开目录失败: {e}"))?;
    Ok(path.display().to_string())
}

/// 分享图片保存：前端把 PNG 序列化为字节数组传入，弹出系统保存对话框
/// （plugin-dialog 选保存路径），用户确认后写文件并打开所在目录。
/// png_bytes: PNG 文件字节；suggested_name: 建议文件名（如 "周报-08-28.png"）。
/// 用户取消返回 Ok(None)；成功返回保存路径。
/// async + spawn_blocking：blocking_save_file 不允许在主线程执行（对话框
/// 需要主线程事件循环配合），与含磁盘 IO 的命令一并卸载到阻塞线程池。
#[tauri::command]
async fn save_share_image(
    app: AppHandle,
    png_bytes: Vec<u8>,
    suggested_name: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        let file_path = app
            .dialog()
            .file()
            .add_filter("PNG 图片", &["png"])
            .set_file_name(&suggested_name)
            .blocking_save_file();
        let Some(file_path) = file_path else {
            return Ok(None); // 用户取消
        };
        let path = file_path
            .into_path()
            .map_err(|e| format!("解析保存路径失败: {e}"))?;
        std::fs::write(&path, &png_bytes).map_err(|e| format!("写入图片失败: {e}"))?;
        // 打开所在目录（而非文件本身），与 save_report 行为一致
        if let Some(dir) = path.parent() {
            open::that(dir).map_err(|e| format!("打开目录失败: {e}"))?;
        }
        Ok(Some(path.display().to_string()))
    })
    .await
    .map_err(|e| format!("保存图片任务失败: {e}"))?
}

// ===== 窗口置顶常驻（仅 Windows）=====

/// 置顶状态配置文件路径：~/.agenthud/pin.json（更名前 ~/.zbar，启动自动迁移）
fn pin_config_path() -> Result<std::path::PathBuf, String> {
    Ok(pricing::config_dir()?.join("pin.json"))
}

/// 读取置顶状态。文件不存在或解析失败时默认返回 false（不置顶），
/// 保证首次运行与异常情况下面板行为与原版一致。
fn load_pin() -> Result<bool, String> {
    let path = pin_config_path()?;
    if !path.exists() {
        return Ok(false);
    }
    let data = std::fs::read_to_string(&path)
        .map_err(|e| format!("读取置顶配置失败: {e}"))?;
    // 用 serde_json 解析 { "enabled": true }，兼容缺省字段
    let v: serde_json::Value =
        serde_json::from_str(&data).map_err(|e| format!("解析置顶配置失败: {e}"))?;
    Ok(v.get("enabled").and_then(|b| b.as_bool()).unwrap_or(false))
}

/// 写入置顶状态到 pin.json，持久化以便重启后恢复常驻。
fn save_pin(enabled: bool) -> Result<(), String> {
    let dir = pricing::config_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    let path = pin_config_path()?;
    let data = serde_json::json!({ "enabled": enabled }).to_string();
    std::fs::write(&path, data).map_err(|e| format!("写入置顶配置失败: {e}"))
}

/// get_pin：读取当前窗口置顶状态
#[tauri::command]
fn get_pin() -> Result<bool, String> {
    load_pin()
}

/// set_pin：保存置顶状态并立即应用到 panel 窗口。
/// - enabled=true：保持 always_on_top + 立即显示，确保用户切换后立刻可见常驻
/// - enabled=false：仅取消 always_on_top（面板本就配 alwaysOnTop，此处恢复默认），
///   不主动隐藏，让随后的失焦事件按原逻辑隐藏
#[tauri::command]
fn set_pin(enabled: bool, app: AppHandle) -> Result<(), String> {
    save_pin(enabled)?;
    if let Some(window) = app.get_webview_window("panel") {
        let _ = window.set_always_on_top(enabled);
        if enabled {
            // 开启常驻：立即显示并聚焦，让用户切换后即刻可见
            panel::show(&window);
            let _ = window.set_focus();
        }
    }
    Ok(())
}

// ===== 面板粘滞（皮肤页等需要跨窗口协作的场景临时驻留）=====

/// 面板粘滞标志：true 时失焦不自动隐藏面板。
/// 仅供皮肤页等页面打开期间临时驻留使用（拖文件到面板、看安装进度、
/// 处理系统授权弹窗时需要切到其他窗口）。仅存内存，不持久化，
/// 与 pin.json / set_pin / get_pin 的置顶常驻逻辑互不影响。
static PANEL_STICKY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// set_panel_sticky：设置面板粘滞标志（仅内存，重启即失效，不写 pin.json）。
#[tauri::command]
fn set_panel_sticky(sticky: bool) -> Result<(), String> {
    PANEL_STICKY.store(
        sticky,
        std::sync::atomic::Ordering::Relaxed,
    );
    Ok(())
}

// ===== 面板失焦延迟确认（Windows 模态移动/缩放循环防误隐藏）=====

/// 失焦后是否隐藏面板的判定结果（纯数据，无副作用，便于单测穷举）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
enum PanelHideDecision {
    /// 面板仍处于系统移动/缩放模态循环（GUI_INMOVESIZE）：继续等待，不判定
    Wait,
    /// 确认隐藏：模态循环已结束、pin/sticky 未置位、面板也不再是前台
    Hide,
    /// 不隐藏：pin/sticky 期间被置位，或面板仍是前台窗口（模态循环的"假失焦"），
    /// 或等待模态循环超时（用户一直在拖拽，本就不该隐藏）
    Skip,
}

/// 失焦隐藏的纯判定函数（Win32 查询与文件 IO 全部留在调用方，这里只做决策）。
///
/// 优先级从高到低：
/// 1. pin / sticky：置顶常驻或粘滞期间永不隐藏（与失焦挂点的即时拦截语义一致，
///    后台线程判定时必须复核，因为等待期间状态可能被前端置位）；
/// 2. in_size_move：用户仍在拖拽 → Wait，继续轮询等循环结束；
/// 3. is_foreground：循环结束后面板仍是前台 → Skip。之所以用前台窗口判定而
///    不再信任 Focused 事件，是因为模态循环期间 tao 上报的 Focused(false) 是
///    平台假失焦，事件本身不携带"用户切走"的信息，前台归属才是真实状态；
/// 4. 其余情况（确实切到了别的应用/窗口）→ Hide。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn decide_panel_hide(
    in_size_move: bool,
    is_foreground: bool,
    pinned: bool,
    sticky: bool,
) -> PanelHideDecision {
    if pinned || sticky {
        return PanelHideDecision::Skip;
    }
    if in_size_move {
        return PanelHideDecision::Wait;
    }
    if is_foreground {
        return PanelHideDecision::Skip;
    }
    PanelHideDecision::Hide
}

/// Windows 专属：失焦后的延迟确认实现。模态循环期间主线程被 DefWindowProc
/// 占用，tauri 的窗口调用都会阻塞到循环结束，所以等待与判定全部走纯 Win32
/// 查询（GetGUIThreadInfo / GetForegroundWindow 不经主线程），只在确定要
/// 隐藏后才回调 tauri 的 hide()。
#[cfg(target_os = "windows")]
mod panel_focus_guard {
    // get_webview_window 来自 Manager trait，子模块不继承父模块的 use
    use tauri::Manager;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, GUI_INMOVESIZE,
        GUITHREADINFO,
    };

    /// 初始延迟与轮询间隔共用 100ms：初始延迟给模态循环留出建立时间（太小会
    /// 在循环建立前查询导致漏判），轮询间隔决定循环结束感知的粒度；同时它是
    /// "点击外部 → 面板消失"的新增延迟，100ms 量级用户不可感知。
    const CONFIRM_POLL: std::time::Duration = std::time::Duration::from_millis(100);
    /// 模态循环等待总超时：设 60s 是兜底——用户若持续拖拽超过此时长，直接
    /// 结束且不隐藏（一直在拖拽说明面板始终是用户焦点，隐藏没有意义），
    /// 防止线程在异常场景（循环标志卡死）常驻。
    const CONFIRM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

    /// 防抖标志：同一时刻只允许一个确认线程在跑。失焦 → 聚焦 → 再失焦的
    /// 快速抖动会连续触发本入口，多线程并存虽然因 hide 幂等而基本无害，
    /// 但白白叠耗时与 Win32 轮询，去重更稳。已有线程在跑时本次失焦不重复
    /// 起线程是安全的：在跑线程终判时读的是全局前台归属，覆盖了后续切换。
    static CONFIRM_RUNNING: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);

    /// 查询 hwnd 所属 GUI 线程当前是否处于系统移动/缩放模态循环
    /// （DefWindowProc 的 WM_NCLBUTTONDOWN modal loop 会置 GUI_INMOVESIZE）。
    /// 线程 id 取不到或查询失败时按"不在循环中"处理，走正常失焦判定。
    fn thread_in_size_move(hwnd: HWND) -> bool {
        unsafe {
            let thread_id = GetWindowThreadProcessId(hwnd, None);
            if thread_id == 0 {
                return false;
            }
            let mut info = GUITHREADINFO::default();
            info.cbSize = std::mem::size_of::<GUITHREADINFO>() as u32;
            if GetGUIThreadInfo(thread_id, &mut info).is_err() {
                return false;
            }
            info.flags.contains(GUI_INMOVESIZE)
        }
    }

    /// 面板是否仍是系统前台窗口（模态循环结束后的真实焦点归属）
    fn is_foreground(hwnd: HWND) -> bool {
        unsafe { GetForegroundWindow() == hwnd }
    }

    /// 失焦入口：起后台线程延迟确认是否真的要隐藏。调用方（窗口事件挂点，
    /// 主线程）只负责取 HWND 并转交，不做任何等待。
    pub(crate) fn schedule_delayed_hide_check(app: tauri::AppHandle, hwnd_isize: isize) {
        if CONFIRM_RUNNING
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::Relaxed,
                std::sync::atomic::Ordering::Relaxed,
            )
            .is_err()
        {
            return;
        }
        std::thread::spawn(move || {
            let hwnd = HWND(hwnd_isize as *mut core::ffi::c_void);
            let deadline = std::time::Instant::now() + CONFIRM_TIMEOUT;
            // 先睡一个短延迟：Focused(false) 到达时模态循环可能尚未建立
            //（标志还没置位），立即查询会漏判；100ms 足够循环建立
            std::thread::sleep(CONFIRM_POLL);
            // 是否走到了"循环结束、进入终判"这一步；超时路径保持 false
            let mut reached_final_check = false;
            loop {
                if !thread_in_size_move(hwnd) {
                    // 模态循环已退出（或从未进入）：进入终判
                    reached_final_check = true;
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    // 超时兜底：用户一直在拖拽，不隐藏
                    break;
                }
                std::thread::sleep(CONFIRM_POLL);
            }
            if reached_final_check {
                // 终判：等待期间 pin/sticky 可能被前端置位，必须复核；
                // 前台归属用纯 Win32 查询（主线程此刻可能仍被占用）
                let pinned = super::load_pin().unwrap_or(false);
                let sticky = super::PANEL_STICKY.load(std::sync::atomic::Ordering::Relaxed);
                let foreground = is_foreground(hwnd);
                if super::decide_panel_hide(false, foreground, pinned, sticky)
                    == super::PanelHideDecision::Hide
                {
                    // 确定要隐藏才走 tauri：此刻模态循环已结束，主线程空闲，
                    // hide 不会被循环阻塞
                    if let Some(panel) = app.get_webview_window("panel") {
                        crate::panel::hide(&panel);
                    }
                }
            }
            CONFIRM_RUNNING.store(false, std::sync::atomic::Ordering::Relaxed);
        });
    }
}

// ===== 多设备同步命令 =====

use sync::{
    AutoCleanupServerRequest, CleanupServerRequest, CleanupStatus, DeviceInfo,
    MergeDevicesRequest, RemoteAgentQuotaSnapshot, RemoteAgentQuotaSnapshotRequest,
    RemoteSnapshot, RemoteSnapshotRequest, RemoteUsage, RemoteUsageRequest,
    RenameDeviceRequest, SyncConfig, SyncOutcome,
};

/// 读取同步配置
#[tauri::command]
fn get_sync_config() -> Result<SyncConfig, sync::SyncConfigReadError> {
    sync::read_sync_config()
}

/// 归档损坏的本地同步配置，让页面回到连接表单。
#[tauri::command]
fn recover_sync_config() -> Result<bool, String> {
    sync::recover_sync_config()
}

/// 保存同步配置（仅持久化，不触发网络请求）
#[tauri::command]
fn set_sync_config(config: SyncConfig) -> Result<(), String> {
    sync::save_sync_config(&config)
}

// 以下 sync 系列命令内部直通 sync.rs 的 ureq 同步 HTTP（超时 10-15s），
// 同步 command 在 Tauri v2 跑主线程，网络慢会冻结托盘/窗口事件。
// 统一 async + spawn_blocking 卸载到阻塞线程池（与 fetch_quota 同款模式）。

/// 向服务器注册设备（UI 填写 server_url + master_token + name 后调用）
#[tauri::command]
async fn register_device(req: sync::RegisterRequest) -> Result<SyncConfig, String> {
    tauri::async_runtime::spawn_blocking(move || sync::register_device(req))
        .await
        .map_err(|e| format!("注册设备任务失败: {e}"))?
}

/// 手动触发一次增量上传
#[tauri::command]
async fn sync_now() -> Result<SyncOutcome, String> {
    tauri::async_runtime::spawn_blocking(sync::upload_incremental)
        .await
        .map_err(|e| format!("同步任务失败: {e}"))?
}

/// 断开连接（清凭证，不删服务器数据）
#[tauri::command]
async fn disconnect_device() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(sync::disconnect)
        .await
        .map_err(|e| format!("断开连接任务失败: {e}"))?
}

/// 拉取远端聚合数据（其他设备）。
/// 在前端 30s 后台刷新链路上（每轮 × 4 个范围），必须卸载主线程。
#[tauri::command]
async fn remote_usage(req: RemoteUsageRequest, exact_trend: Option<bool>) -> Result<RemoteUsage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if exact_trend.unwrap_or(false) {
            sync::fetch_hud_remote_usage(req)
        } else {
            sync::fetch_remote_usage(req)
        }
    })
        .await
        .map_err(|e| format!("远端用量任务失败: {e}"))?
}

#[tauri::command]
async fn get_combined_usage(
    source: String,
    device_id: String,
    windows: Vec<(i64, i64)>,
) -> Result<combined_usage::CombinedUsage, String> {
    tauri::async_runtime::spawn_blocking(move || combined_usage::query(&source, &device_id, &windows))
        .await
        .map_err(|e| format!("全部设备用量查询任务失败: {e}"))?
}

/// 拉取远端逐条请求明细（GET /usage_records，请求日志页「全部设备」口径的
/// 原始远端数据；页面常规链路走 request_logs::get_request_logs 的远端合并，
/// 本命令供独立调试 / 备用）。内部为同步 HTTP（ureq，10s 超时），必须卸载
/// 主线程。
#[tauri::command]
async fn remote_usage_records(
    req: sync::RemoteUsageRecordsRequest,
) -> Result<sync::RemoteUsageRecords, String> {
    tauri::async_runtime::spawn_blocking(move || sync::fetch_remote_usage_records(req))
        .await
        .map_err(|e| format!("远端请求明细任务失败: {e}"))?
}

/// 拉取远端额度快照（带 device_id，供对比页/报告页跨设备周额度解析）
#[tauri::command]
async fn remote_snapshots(req: RemoteSnapshotRequest) -> Result<Vec<RemoteSnapshot>, String> {
    tauri::async_runtime::spawn_blocking(move || sync::fetch_remote_snapshots(req))
        .await
        .map_err(|e| format!("远端快照任务失败: {e}"))?
}

/// 拉取远端 Agent 额度快照，供今日增量计算按设备筛选。
#[tauri::command]
async fn remote_agent_quota_snapshots(
    req: RemoteAgentQuotaSnapshotRequest,
) -> Result<Vec<RemoteAgentQuotaSnapshot>, String> {
    tauri::async_runtime::spawn_blocking(move || sync::fetch_remote_agent_quota_snapshots(req))
        .await
        .map_err(|e| format!("远端 Agent 额度快照任务失败: {e}"))?
}

/// 拉取设备列表
#[tauri::command]
async fn list_remote_devices() -> Result<Vec<DeviceInfo>, String> {
    tauri::async_runtime::spawn_blocking(sync::fetch_devices)
        .await
        .map_err(|e| format!("设备列表任务失败: {e}"))?
}

/// 探测同步服务端连通性（主窗口同步页「连通状态」格；无鉴权 GET /health，
/// 超时 connect 2s / 总 5s）。内部为同步 HTTP（ureq），必须卸载主线程。
#[tauri::command]
async fn ping_sync_server() -> Result<sync::SyncPingResult, String> {
    tauri::async_runtime::spawn_blocking(sync::ping_sync_server)
        .await
        .map_err(|e| format!("服务端探测任务失败: {e}"))?
}

/// 查询清理状态
#[tauri::command]
async fn get_cleanup_status() -> Result<CleanupStatus, String> {
    tauri::async_runtime::spawn_blocking(sync::fetch_cleanup_status)
        .await
        .map_err(|e| format!("清理状态任务失败: {e}"))?
}

/// 执行服务端清理
#[tauri::command]
async fn cleanup_server(req: CleanupServerRequest) -> Result<sync::CleanupResult, String> {
    tauri::async_runtime::spawn_blocking(move || sync::cleanup_server(req))
        .await
        .map_err(|e| format!("服务端清理任务失败: {e}"))?
}

/// 合并设备：把来源设备数据并入目标设备后删除来源
#[tauri::command]
async fn merge_devices(req: MergeDevicesRequest) -> Result<sync::MergeResult, String> {
    tauri::async_runtime::spawn_blocking(move || sync::merge_devices(req))
        .await
        .map_err(|e| format!("合并设备任务失败: {e}"))?
}

/// 修改设备显示名
#[tauri::command]
async fn rename_device(req: RenameDeviceRequest) -> Result<sync::RenameResult, String> {
    tauri::async_runtime::spawn_blocking(move || sync::rename_device(req))
        .await
        .map_err(|e| format!("重命名设备任务失败: {e}"))?
}

/// 配置服务端自动清理
#[tauri::command]
async fn set_auto_cleanup(req: AutoCleanupServerRequest) -> Result<sync::AutoCleanupConfig, String> {
    tauri::async_runtime::spawn_blocking(move || sync::set_auto_cleanup(req))
        .await
        .map_err(|e| format!("自动清理配置任务失败: {e}"))?
}

/// 查询本机待上传的记录数（zcode 与 codex/claude 两个派生库、以及注册表内
/// **已声明上传游标**的本地读取型 agent（kimi/dsh/opencode/未来新增）的
/// 「max_rowid − 游标」之和，各取 max(0)），供同步面板显示。
/// codex/claude 与注册表来源查询失败按 0 计（未安装时不应影响其他来源显示）。
/// 注册表来源是否计入由其 `sync_cursor` 声明决定：没有上传通道的来源计 0——
/// 按全量计入会永远报「有待上传」却永远传不上去（假信号），详见
/// `local_agents::LocalAgentSource::sync_cursor`。
/// async + spawn_blocking：派生库首次导入可能解析大量会话文件，不能卡主线程。
#[tauri::command]
async fn pending_upload_count() -> Result<i64, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let cfg = sync::load_sync_config().unwrap_or_default();
        let zcode = if db::db_path().is_ok() {
            (db::max_rowid()? - cfg.last_uploaded_rowid).max(0)
        } else {
            0
        };
        let codex = codex::max_rowid()
            .map(|m| (m - cfg.last_uploaded_codex_rowid).max(0))
            .unwrap_or(0);
        let claude = claude::max_rowid()
            .map(|m| (m - cfg.last_uploaded_claude_rowid).max(0))
            .unwrap_or(0);
        // 注册表来源（kimi/dsh/opencode 均已接入同步上传；未来新增 agent 在
        // 其 sync_cursor 里返回游标即自动计入，未接入的自动计 0）
        let registry = local_agents::pending_rows(local_agents::all(), &cfg);
        Ok(zcode + codex + claude + registry)
    })
    .await
    .map_err(|e| format!("待上传统计任务失败: {e}"))?
}

/// remote_source_presence：服务端出现过的 source 清单（去重）。
/// 前端用它判断「其他设备上传过哪些本地采集型来源」——本机没装该 CLI、
/// 也没录过凭证时，仍然把对应 tab 显示出来（否则别的设备的数据在本机
/// 没有任何入口可看）。复用 remote_models_cached 的 5 分钟缓存（该接口
/// 返回的每条模型记录本就带 source 字段，无需额外的 HTTP 请求）；
/// 未启用同步 / 服务器不可达时返回空列表（静默降级）。
/// async + spawn_blocking：缓存过期时内部是同步 HTTP（ureq），不能卡主线程。
#[tauri::command]
async fn remote_source_presence() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut seen = std::collections::BTreeSet::new();
        for m in sync::remote_models_cached() {
            if !m.source.is_empty() {
                seen.insert(m.source);
            }
        }
        Ok(seen.into_iter().collect())
    })
    .await
    .map_err(|e| format!("远端来源探测任务失败: {e}"))?
}

/// get_trend 的入参：时间范围 + 分桶粒度
#[derive(Debug, Deserialize)]
struct TrendRequest {
    from_ms: i64,
    to_ms: i64,
    /// "hour" | "day"
    bucket: String,
}

/// 趋势图用：桶内单模型的 token 聚合（报告页「用量趋势」按模型分柱用；
/// 花费不需要按模型下发，前端报告图只按 token 维度分系列）。
/// input/output/cache_read 供前端在报告范围内切片聚合后按价格表
/// 重算模型花费（导出 Markdown / 分享卡模型 TOP5 用），旧数据缺省按 0。
#[derive(Debug, Serialize)]
struct TrendBucketModel {
    model_id: String,
    provider_id: String,
    requests: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    total_tokens: i64,
}

/// 趋势图用：单个桶的汇总（含两种货币花费，前端无需再算）
#[derive(Debug, Serialize)]
struct TrendBucket {
    /// 桶标签："14:00"（小时）或 "08-04"（日）
    label: String,
    /// 桶内总 token
    total_tokens: i64,
    /// 桶内总请求数
    requests: i64,
    /// 桶内人民币花费
    cost_cny: f64,
    /// 桶内美元花费
    cost_usd: f64,
    /// 桶内按模型聚合（query_trend 原始结果已带，此处随桶透传给前端；
    /// 空桶省略字段，旧前端不受影响）
    #[serde(skip_serializing_if = "Vec::is_empty")]
    by_model: Vec<TrendBucketModel>,
}

/// 把 query_trend 原始桶内模型聚合收敛为下发结构（留报告图与切片
/// 成本重算所需字段）。
fn bucket_models(
    by_model: &[db::BucketModelStat],
) -> Vec<TrendBucketModel> {
    by_model
        .iter()
        .map(|m| TrendBucketModel {
            model_id: m.model_id.clone(),
            provider_id: m.provider_id.clone(),
            requests: m.requests,
            input_tokens: m.input_tokens,
            output_tokens: m.output_tokens,
            cache_read_tokens: m.cache_read_tokens,
            total_tokens: m.total_tokens,
        })
        .collect()
}

/// get_trend：返回时间范围内的分桶统计，供趋势图使用。
/// 粒度由 bucket 决定（hour/day），桶数随范围自适应。
/// async + spawn_blocking：内部为 SQLite 查询（busy_timeout 3s），前端每 30s
/// 高频调用，与 get_stats 同款卸载到阻塞线程池，避免写入高峰期阻塞主线程。
#[tauri::command]
async fn get_trend(req: TrendRequest) -> Result<Vec<TrendBucket>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let buckets = db::query_trend(req.from_ms, req.to_ms, &req.bucket)?;
        let pricing = load_pricing().unwrap_or_default();
        // 只存美元价：人民币花费 = 美元花费 × 当前汇率（实时折算）
        let fx = load_fx_rate();

        let out = buckets
            .into_iter()
            .map(|b| {
                let cost_usd = b
                    .by_model
                    .iter()
                    .map(|m| cost_for(m, &pricing.usd))
                    .sum::<f64>();
                TrendBucket {
                    label: b.label,
                    total_tokens: b.total_tokens,
                    requests: b.requests,
                    cost_cny: cost_usd * fx,
                    cost_usd,
                    by_model: bucket_models(&b.by_model),
                }
            })
            .collect();

        Ok(out)
    })
    .await
    .map_err(|e| format!("趋势查询任务失败: {e}"))?
}

/// 用量报告「缓存命中率对比」入参：本期与紧邻的上一等长本地自然日区间。
#[derive(Debug, Deserialize)]
struct ReportCacheComparisonRequest {
    from_ms: i64,
    to_ms: i64,
    prev_from_ms: i64,
    prev_to_ms: i64,
    /// 前端按来源可见性筛选后的允许来源；后端仍按固定白名单过滤。
    sources: Vec<String>,
}

/// 主窗口报告专用的轻量只读汇总：两个相邻区间 × 本机七个本地来源一次
/// IPC 返回。只读聚合，不触发导入、不读取请求明细、不请求远端设备。
#[tauri::command]
async fn get_report_cache_comparison(
    req: ReportCacheComparisonRequest,
) -> Result<crate::request_logs::CacheHitComparison, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let pricing = load_pricing().unwrap_or_default().usd;
        let fx_rate = load_fx_rate();
        crate::request_logs::collect_cache_hit_comparison(
            req.from_ms,
            req.to_ms,
            req.prev_from_ms,
            req.prev_to_ms,
            &req.sources,
            &pricing,
            fx_rate,
        )
    })
    .await
    .map_err(|e| format!("缓存命中率对比查询任务失败: {e}"))?
}

/// 调整原生毛玻璃视图的不透明度，让背景保持柔和透出而不让文字穿透。
/// Tauri 会把 NSVisualEffectView 放在 contentView 下方，并用这个 tag 标记它。
#[cfg(target_os = "macos")]
/// panel 窗口 vibrancy 调整（macOS 专属）：popover 材质的透明底与模糊
/// alpha 微调。panel 的建窗收敛到 panel.rs 后，由 ensure_panel_window 在
/// 建窗时调用（启动与设置页开启两条路径共用），setup 里不再单独处理
pub(crate) fn tune_panel_vibrancy(window: &tauri::WebviewWindow) {
    use objc2_app_kit::{NSColor, NSWindow};

    const BLUR_VIEW_TAG: isize = 91_376_254;

    let Ok(ns_window_ptr) = window.ns_window() else {
        return;
    };

    // SAFETY: Tauri 返回的是当前 macOS NSWindow 的有效指针，且 setup 在主线程执行。
    unsafe {
        let ns_window: &NSWindow = &*ns_window_ptr.cast();
        ns_window.setOpaque(false);
        let clear = NSColor::clearColor();
        ns_window.setBackgroundColor(Some(&clear));

        if let Some(content_view) = ns_window.contentView() {
            for view in content_view.subviews().iter() {
                if view.tag() == BLUR_VIEW_TAG {
                    // popover 材质需要保持较高 alpha，才能把后面的文字模糊成
                    // 柔和的背景，而不是直接叠在内容文字上。
                    view.setAlphaValue(0.90);
                    break;
                }
            }
        }
    }
}

/// 切换面板窗口显示/隐藏，并定位到托盘附近（紧贴菜单栏/任务栏）。
/// click_pos: 点击位置（逻辑像素 x, y），来自托盘点击事件。
/// 坐标系：左上角原点，x 向右增，y 向下增。
///
/// panel 缺失（悬浮窗开关关闭被销毁 / 启动未建）时现场重建后再走显隐
/// 切换：托盘左键、全局快捷键、托盘菜单「打开悬浮窗」都收敛到本函数，
/// 都是显式呼出意图，必须作为开关关闭后的可靠重开入口（现场建窗几百
/// ms 冷启动，省内存改造已接受该代价）。panel.json 的开关不在此翻转
/// ——呼出是临时使用，下次启动仍按开关决定是否常驻。
fn toggle_panel(app: &AppHandle, click_pos: Option<(f64, f64)>) {
    if app.get_webview_window("panel").is_none() {
        if let Err(e) = panel::ensure_panel_window(app) {
            eprintln!("[agenthud-panel] 呼出悬浮窗失败: {e}");
            return;
        }
    }
    let Some(window) = app.get_webview_window("panel") else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        panel::hide(&window);
        return;
    }

    let scale = window.scale_factor().unwrap_or(1.0);
    let win_size = window.outer_size().unwrap_or(PhysicalSize {
        width: 360,
        height: 560,
    });
    let win_w = win_size.width as f64 / scale;
    #[cfg(not(target_os = "macos"))]
    let win_h = win_size.height as f64 / scale;

    if let (Some(mon), Some((cx, _cy))) =
        (window.current_monitor().ok().flatten(), click_pos)
    {
        let mon_w = mon.size().width as f64 / scale;
        #[cfg(not(target_os = "macos"))]
        let mon_h = mon.size().height as f64 / scale;

        // 水平：面板右边对齐点击位置（图标在菜单栏右端，面板向左展开），不溢出
        let mut x = cx - win_w + 36.0; // +36 让面板右边略过图标中心，整体更靠右
        let max_x = mon_w - win_w - 4.0;
        if x > max_x {
            x = max_x;
        }
        if x < 4.0 {
            x = 4.0;
        }

        let y = {
            #[cfg(target_os = "macos")]
            {
                // macOS: 左上角原点，菜单栏在顶部（约 25pt）。
                // 面板顶部紧贴菜单栏底部。
                25.0
            }
            #[cfg(target_os = "windows")]
            {
                // Windows: 左上角原点，任务栏在底部。
                // 面板底部紧贴任务栏上方。
                mon_h - win_h - 48.0
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                mon_h - win_h - 48.0
            }
        };
        let _ = window.set_position(LogicalPosition::new(x, y));
    } else if let Some(mon) = window.current_monitor().ok().flatten() {
        // 无点击位置（如全局快捷键唤起）：定位到屏幕右上角（macOS）/右下角（Windows）
        let mon_w = mon.size().width as f64 / scale;
        #[cfg(not(target_os = "macos"))]
        let mon_h = mon.size().height as f64 / scale;

        let x = (mon_w - win_w - 4.0).max(4.0);
        let y = {
            #[cfg(target_os = "macos")]
            {
                25.0
            }
            #[cfg(target_os = "windows")]
            {
                mon_h - win_h - 48.0
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                mon_h - win_h - 48.0
            }
        };
        let _ = window.set_position(LogicalPosition::new(x, y));
    }

    panel::show(&window);
    let _ = window.set_focus();
    // 面板与灵动岛在屏幕上缘重叠：面板打开时若岛正展开，它会盖在面板前面。
    // 主动收起一次；岛的悬停判定在面板可见期间也会被暂停（见
    // island::start_hover_watcher 的 top_popup_visible），否则鼠标在面板
    // 顶部移动会被岛当成悬停而反复撑开 / 收起。
    if crate::island::island_state().expanded {
        if let Err(e) = crate::island::set_expanded_on_main(app, false) {
            eprintln!("[agenthud-island] 收起灵动岛失败: {e}");
        } else {
            // 必须同步广播给前端：macOS 上岛窗口画布固定 780×632，是否展开
            // 完全由前端 open 状态决定；且悬停守护按 Rust 侧标记判定分支。
            // 若只置标记不通知前端，前端会一直显示展开，鼠标移出也不收起。
            let _ = app.emit(crate::island::ISLAND_COLLAPSE_EVENT, ());
        }
    }
    // WKWebView 已知问题：长期隐藏的窗口 show 后首帧可能不立即重绘（白屏）。
    // 微调窗口尺寸强制触发 layer 重新提交（Tauri 社区验证的解法，见 issue #5170）。
    // 偏移方向动态选择：窗口高已达 maxHeight 760（与 tauri.conf.json 一致）时
    // +1 会被 clamp 回 760，两次 set_size 相同、重绘 hack 失效；此时改用 -1
    // （760-1=759 仍大于 minHeight 430，不会被 clamp），保证微调恒有实际
    // 变化、重绘 hack 恒有效。
    if let Ok(size) = window.outer_size() {
        const MAX_HEIGHT_PX: u32 = 760;
        let offset: i32 = if size.height >= MAX_HEIGHT_PX - 1 { -1 } else { 1 };
        let _ = window.set_size(PhysicalSize::new(
            size.width,
            (size.height as i32 + offset) as u32,
        ));
        let _ = window.set_size(size);
    }
}

/// 采集今日（自然日）的总花费（已按币种偏好折算成展示币种的数值）+
/// 总 token + 来源明细。只读 DB/同步服务；共享缓存、种子与事件由
/// `refresh_today_usage` 在提交批次时统一写入/发布。
fn collect_today_usage() -> (crate::today_usage::TodayUsageCollected, i64, f64) {
    let now_ms = crate::today_usage::now_ms();
    let today_start = crate::today_usage::local_day_start(now_ms);

    let stats = db::query_stats(today_start, now_ms);
    let pricing = load_pricing().unwrap_or_default();
    // 货币偏好决定面板 / 灵动岛显示 ¥ 还是 $；人民币花费 = 美元花费 × 当前汇率
    let is_usd = pricing::load_currency() == "usd";
    let fx = load_fx_rate();
    let to_display = |cost_usd: f64| if is_usd { cost_usd } else { cost_usd * fx };

    // 本机数据
    let mut total = stats.as_ref().map(|s| s.overall.total_tokens).unwrap_or(0);
    let mut cost = stats
        .as_ref()
        .map(|s| {
            s.by_model
                .iter()
                .map(|m| cost_for(m, &pricing.usd))
                .sum::<f64>()
        })
        .unwrap_or(0.0);

    // 今日各来源 token（键 = HUD source）。停靠条消费
    // 分来源明细（判断「既没有订阅额度、今日也没有用量」的 agent 该不该
    // 出现在条上，见 today_usage 模块）。本机直读与远端都往这里累加，
    // 查询失败的来源不写键 = 0，语义正好是"今日没用过"。
    let mut by_source: BTreeMap<String, i64> = BTreeMap::new();
    if let Ok(stats) = &stats {
        crate::today_usage::add_source_tokens(&mut by_source, "zai", stats.overall.total_tokens);
    }

    // 多设备同步：合并远端（其他设备）今日数据
    let cfg = sync::load_sync_config().unwrap_or_default();
    // 无法可靠排除本机（缺/空白 device_id）时跳过远端，避免本机副本双计。
    if let Some(exclude_device) =
        crate::today_usage::remote_usage_exclusion(cfg.enabled, &cfg.device_token, &cfg.device_id)
    {
        let req = sync::RemoteUsageRequest {
            from_ms: today_start,
            to_ms: now_ms,
            bucket: "day".to_string(),
            exclude_device: exclude_device.to_string(),
            devices: String::new(),
            source: String::new(),
        };
        // 远端请求失败时静默降级（服务器不可达不影响菜单栏显示）
        if let Ok(remote) = sync::fetch_remote_usage_with_config(req, &cfg) {
            total += remote.overall.total_tokens;
            // 远端不含花费，按 pricing 自算
            cost += remote
                .by_model
                .iter()
                .map(|m| {
                    cost_for_source(
                        &db::ModelStat {
                            model_id: m.model_id.clone(),
                            provider_id: m.provider_id.clone(),
                            requests: m.requests,
                            input_tokens: m.input_tokens,
                            output_tokens: m.output_tokens,
                            cache_read_tokens: m.cache_read_tokens,
                            cache_write_tokens: m.cache_write_tokens,
                            reasoning_tokens: m.reasoning_tokens,
                            total_tokens: m.total_tokens,
                            // 远端数据不带速度指标，仅用于计费
                            speed: Default::default(),
                        },
                        &pricing.usd,
                        &m.source,
                    )
                })
                .sum::<f64>();
            // 同一份远端聚合按 source 归到各 Agent（服务端 source 名 →
            // HUD source：zcode→zai、opencode→opencodego、
            // minimaxcode→minimax），供停靠条做「今日是否用过量」判定；
            // HUD 不展示的来源（未来新增）忽略即可。
            for model in &remote.by_model {
                crate::today_usage::add_source_tokens(
                    &mut by_source,
                    &model.source,
                    model.total_tokens,
                );
            }
        }
    }

    // Cursor：合并今日用量（events 带 120s 缓存；未配置/未登录/失败静默降级，
    // 不影响 ZCode 部分展示，口径与前端汇总页一致：ZCode + Cursor 合计）
    let (cursor_cost_usd, cursor_tokens) =
        cursor::fetch_cursor_usage_totals(today_start, now_ms).unwrap_or_default();
    total += cursor_tokens;
    cost += cursor_cost_usd;
    crate::today_usage::add_source_tokens(&mut by_source, "cursor", cursor_tokens);

    // Codex：合并今日用量（本地导入库；未安装/失败静默降级，
    // 不影响 ZCode/Cursor 部分展示，口径与前端汇总页一致）
    if let Ok(stats) = codex::query_stats(today_start, now_ms) {
        total += stats.overall.total_tokens;
        cost += stats
            .by_model
            .iter()
            .map(|m| cost_for(m, &pricing.usd))
            .sum::<f64>();
        crate::today_usage::add_source_tokens(&mut by_source, "codex", stats.overall.total_tokens);
    }

    // Claude：合并今日用量（本地导入库；未安装/失败静默降级，同上）
    if let Ok(stats) = claude::query_stats(today_start, now_ms) {
        total += stats.overall.total_tokens;
        cost += stats
            .by_model
            .iter()
            .map(|m| cost_for_source(m, &pricing.usd, "claude"))
            .sum::<f64>();
        crate::today_usage::add_source_tokens(&mut by_source, "claude", stats.overall.total_tokens);
    }

    // 注册表内的本地读取型 agent（kimi/dsh/opencode/未来新增）：合并今日用量。
    // 口径与上面 ZCode 段完全一致（token 合计 + by_model 按价格表 cost_for 计费）；
    // 单源查询失败静默跳过（未安装该 agent 时的常态）。新增 agent 只要注册表
    // 加一行就自动计入，不必再改这里。
    for (source, stats) in local_agents::stats(local_agents::all(), today_start, now_ms) {
        total += stats.overall.total_tokens;
        cost += stats
            .by_model
            .iter()
            .map(|m| cost_for_source(m, &pricing.usd, source))
            .sum::<f64>();
        // 后端来源名 → HUD source（opencode → opencodego、minimaxcode →
        // minimax）；注册表未来新增但 HUD 不展示的来源会被忽略。
        crate::today_usage::add_source_tokens(&mut by_source, source, stats.overall.total_tokens);
    }

    let display_cost = to_display(cost);
    (
        crate::today_usage::TodayUsageCollected {
            day_start: today_start,
            tokens: by_source,
            total_tokens: total,
            display_cost,
            is_usd,
        },
        total.saturating_sub(cursor_tokens),
        to_display(cost - cursor_cost_usd).max(0.0),
    )
}

/// 刷新今日（自然日）用量：先取批次序号再采集；采集、提交与发布分离，
/// 只有最新批次能写快照/种子/汇总并推给灵动岛（后者服务首帧补拉）。
///
/// 菜单栏不再显示任何文字（只有图标），所以这里不返回标题、也不调用
/// `set_title`；函数保留是因为「采集 + 推岛」这套副作用仍需要 30 秒一轮。
fn refresh_today_usage(app: &AppHandle) {
    let batch = crate::today_usage::begin_collection();
    let (collected, tray_tokens, tray_cost) = collect_today_usage();
    let _ = crate::today_usage::commit_collection(
        batch,
        collected,
        crate::today_usage::now_ms,
        |summary| {
            update_tray_tooltip(app, tray_tokens, tray_cost, &summary.currency);
            let _ = app.emit("zbar://island-today-usage", summary.clone());
        },
    );
}

/// token 紧凑格式（亿 / 万；不足一万给原值）：tooltip 只有一行，量级比精确值更有用
fn compact_tokens(tokens: i64) -> String {
    let value = tokens as f64;
    if value >= 100_000_000.0 {
        format!("{:.2}亿", value / 100_000_000.0)
    } else if value >= 10_000.0 {
        format!("{:.1}万", value / 10_000.0)
    } else {
        tokens.to_string()
    }
}

/// 托盘 tooltip：把今日花费 / token 挂到图标上，不点开也能看到。
/// 菜单栏文字是刻意去掉的（macOS 上常驻文字会占菜单栏宽度），tooltip 是
/// 零占位的替代；今日还没用量时回落到静态文案，避免「今日 ¥0.00」的噪音。
fn update_tray_tooltip(app: &AppHandle, tokens: i64, cost: f64, currency: &str) {
    let Some(tray) = app.tray_by_id("main") else {
        return;
    };
    if tokens <= 0 {
        let _ = tray.set_tooltip(Some("AgentHUD · 多 Agent 用量监控"));
        return;
    }
    let cost = if currency == "USD" {
        format!("${cost:.2}")
    } else {
        format!("¥{cost:.2}")
    };
    let _ = tray.set_tooltip(Some(&format!(
        "AgentHUD · 今日请求 {} · {} tokens",
        cost,
        compact_tokens(tokens)
    )));
}

/// 阻止 App Nap：菜单栏常驻应用的面板窗口长期隐藏时，macOS 会判定应用空闲并
/// 挂起进程，WKWebView 的 WebContent 进程随之被挂起甚至回收——再次唤起面板时
/// 需整页重载（bundle + React 挂载 + 数据初始化），造成数秒白屏。
/// 启动时声明持续用户活动断言，让 WebView 在窗口隐藏期间保持存活。
/// 用 AllowingIdleSystemSleep 变体：阻止 App Nap 但允许系统空闲睡眠，兼顾笔记本电池。
#[cfg(target_os = "macos")]
fn prevent_app_nap() {
    use objc2_foundation::{NSActivityOptions, NSProcessInfo};

    let activity =
        NSProcessInfo::processInfo().beginActivityWithOptions_reason(
            NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
            &objc2_foundation::NSString::from_str("AgentHUD panel keep-alive"),
        );
    // 断言必须存活整个进程生命周期：forget 防止 drop 触发 endActivity 让断言失效
    std::mem::forget(activity);
}

// ============================================================
// 更名遗留清理：旧应用名（ZBar）与旧 exe 文件名（zai-floating-monitor）
// 的开机自启项一次性移除
// ============================================================

/// 更名遗留清理（旧名 → AgentHUD）：删除旧应用名注册的开机自启项，
/// 防止更名后旧版自启仍随系统拉起造成新旧双开。启动期幂等执行一次：
/// 目标不存在时静默跳过，失败只记中文日志不阻断启动。
/// 返回 true 表示发现"用户曾启用自启、但注册指向旧 exe 文件名"的遗留
/// （2.0.3 及以前主程序名为 zai-floating-monitor.exe，2.0.4 起改名为
/// AgentHUD.exe，旧注册升级后会指向不存在的文件），调用方需在
/// autostart 插件初始化后按启用状态用当前 exe 路径重注册。
#[cfg(windows)]
fn cleanup_legacy_autostart() -> bool {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
    use winreg::RegKey;
    // 与 tauri-plugin-autostart 同款的 HKCU Run 键。清理两类遗留：
    // 1. 旧应用名值 "ZBar"（更名前的 autostart 注册）整条删除；
    // 2. 数据指向旧 exe 文件名的自启值（典型为值名 "AgentHUD" 指向
    //    安装目录里的旧 exe）——删除后由调用方按启用状态重注册新路径，
    //    数据不指向旧 exe 文件名的值（本版或其他程序）一律不触碰
    const OLD_EXE_FILE: &str = "zai-floating-monitor.exe";
    let run_key = r"Software\Microsoft\Windows\CurrentVersion\Run";
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = match hkcu.open_subkey_with_flags(run_key, KEY_READ | KEY_WRITE) {
        Ok(key) => key,
        // Run 键不存在 = 从未配置过自启，静默
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
        Err(e) => {
            eprintln!("[agenthud-startup] 打开注册表自启键失败（不影响启动）: {e}");
            return false;
        }
    };
    // 清理一：旧应用名值 "ZBar"
    match key.delete_value("ZBar") {
        Ok(()) => eprintln!("[agenthud-startup] 已清理更名遗留的旧自启项（ZBar）"),
        // 值不存在 = 无遗留可清，静默
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => eprintln!("[agenthud-startup] 清理更名遗留旧自启项失败（不影响启动）: {e}"),
    }
    // 清理二：指向旧 exe 文件名的自启值。先枚举值名快照再逐个判断删除，
    // 避免边枚举边删导致漏项
    let mut need_reregister = false;
    let value_names: Vec<String> = key
        .enum_values()
        .filter_map(|r| r.ok())
        .map(|(name, _)| name)
        .collect();
    for name in value_names {
        let data = match key.get_value::<String, _>(&name) {
            Ok(data) => data,
            // 非 REG_SZ 值（其他程序写的二进制项等）不参与判断
            Err(_) => continue,
        };
        if data.contains(OLD_EXE_FILE) {
            match key.delete_value(&name) {
                Ok(()) => {
                    eprintln!(
                        "[agenthud-startup] 已清理指向旧程序名（{OLD_EXE_FILE}）的自启项（{name}）"
                    );
                    // 该值存在即代表用户此前处于自启启用状态，删除后按
                    // 新 exe 路径重注册（调用方在插件初始化后执行）
                    need_reregister = true;
                }
                Err(e) => eprintln!(
                    "[agenthud-startup] 清理指向旧程序名的自启项失败（不影响启动）: {name}: {e}"
                ),
            }
        }
    }
    need_reregister
}

/// macOS 同款清理：删除旧 identifier（com.chacca.zbar）派生的
/// LaunchAgent，以及 autostart 插件注册的 AgentHUD.plist 中
/// ProgramArguments 仍指向旧二进制名（zai-floating-monitor）的遗留，
/// 同样 best-effort。返回 true 表示需按启用状态用新路径重注册。
#[cfg(target_os = "macos")]
fn cleanup_legacy_autostart() -> bool {
    let Some(home) = dirs::home_dir() else { return false };
    // 清理一：旧 identifier 派生的 LaunchAgent
    let legacy_plist = home.join("Library/LaunchAgents/com.chacca.zbar.plist");
    if legacy_plist.exists() {
        match std::fs::remove_file(&legacy_plist) {
            Ok(()) => {
                eprintln!("[agenthud-startup] 已清理更名遗留的旧 LaunchAgent（com.chacca.zbar）")
            }
            Err(e) => {
                eprintln!("[agenthud-startup] 清理更名遗留旧 LaunchAgent 失败（不影响启动）: {e}")
            }
        }
    }
    // 清理二：指向旧二进制文件名的自启 LaunchAgent
    let mut need_reregister = false;
    let plist = home.join("Library/LaunchAgents/AgentHUD.plist");
    if let Ok(content) = std::fs::read_to_string(&plist) {
        if content.contains("zai-floating-monitor") {
            match std::fs::remove_file(&plist) {
                Ok(()) => {
                    eprintln!(
                        "[agenthud-startup] 已清理指向旧程序名（zai-floating-monitor）的自启 LaunchAgent（AgentHUD.plist）"
                    );
                    need_reregister = true;
                }
                Err(e) => eprintln!(
                    "[agenthud-startup] 清理指向旧程序名的自启 LaunchAgent 失败（不影响启动）: {e}"
                ),
            }
        }
    }
    need_reregister
}

/// 其他平台无注册表 / LaunchAgent 机制，无遗留可清。
#[cfg(not(any(windows, target_os = "macos")))]
fn cleanup_legacy_autostart() -> bool {
    false
}

/// 应用快捷键配置：先注销全部，再按配置注册。
fn apply_shortcut(app: &AppHandle, cfg: &shortcut::ShortcutConfig) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let gs = app.global_shortcut();
    // 先清掉旧注册，避免重复
    let _ = gs.unregister_all();
    let panel_result = if cfg.enabled {
        gs.on_shortcut(cfg.accelerator.as_str(), move |app, _shortcut, _event| {
            toggle_panel(app, None);
        })
        .map_err(|e| format!("注册快捷键失败（可能被占用或格式非法）: {e}"))
    } else {
        Ok(())
    };
    // 灵动岛热键与面板热键共用同一个插件。面板快捷键被占用/关闭时也必须
    // 尝试注册岛的热键，所以放在 panel_result 之后而不是 ? 提前返回。
    island::register_hotkeys(app);
    island::screenshot::register_hotkeys(app);
    panel_result
}

/// 重新应用面板 + 灵动岛全局快捷键（灵动岛设置页改热键后调用）。
pub(crate) fn refresh_global_shortcuts(app: &AppHandle) {
    let sc = shortcut::load_shortcut();
    if let Err(e) = apply_shortcut(app, &sc) {
        eprintln!("[agenthud-shortcut] {e}");
    }
}

/// 后台线程：每 30 秒刷新一次今日用量（写快照 + 推灵动岛）。
/// 菜单栏已改成纯图标，这个线程不再改任何托盘文字。
fn spawn_today_usage_updater(app: AppHandle) {
    std::thread::spawn(move || loop {
        refresh_today_usage(&app);
        std::thread::sleep(std::time::Duration::from_secs(30));
    });
}

/// 后台线程：每天自动联网刷新一次 USD→CNY 汇率（写回 cursor 配置）。
/// 启动先 sleep 180s 错开启动网络高峰（项目已有 500ms/1500ms/2500ms 错峰惯例，
/// 汇率刷新更低频，无需抢启动窗口）。每轮重新读配置判断 fx_rate_auto——
/// 用户可能中途开关「每日自动更新汇率」，不能启动时读一次就用。
/// 获取失败不动现有汇率值，明日重试。
fn spawn_fx_rate_refresher() {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(180));
        loop {
            if let Ok(cfg) = cursor::load_cursor_config() {
                if cfg.fx_rate_auto {
                    if let Err(e) = cursor::fetch_fx_rate() {
                        eprintln!("[agenthud-fx-rate] 每日汇率刷新失败（明日重试）: {e}");
                    }
                }
            }
            std::thread::sleep(std::time::Duration::from_secs(24 * 3600));
        }
    });
}

/// 构建托盘右键菜单（三项：打开主窗口 / HUD 停靠条（勾选态随当前配置）/
/// 退出 AgentHUD）。抽成独立函数：停靠条开关切换后需按新勾选态整体重建
/// 菜单——CheckMenuItem 持有内部句柄不是可捕获进事件闭包的跨线程对象，
/// 同线程重建整个菜单是最简单可靠的做法（set_menu 只换菜单，托盘上注册
/// 的 on_menu_event 回调不受影响）。
/// 仅 Linux 编译：macOS 26+ ControlCenter 托管菜单栏后，挂 NSMenu 会让
/// 托盘的 TrayIconEvent::Click 全部不再送达（见 setup_tray 注释），macOS
/// 托盘不再挂原生菜单；Windows 已改为自定义托盘面板（见 tray_menu.rs）。
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn build_main_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let open_main_item = MenuItem::with_id(app, "open-main", "打开主窗口", true, None::<&str>)?;
    // 勾选态读当前配置（内部 SQLite 状态库，默认开启；与面板按钮同源）
    let hud_bar_item = CheckMenuItem::with_id(
        app,
        "hud-bar-toggle",
        "灵动岛",
        true,
        island::load_config().enabled,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 AgentHUD", true, None::<&str>)?;
    Menu::with_items(app, &[&open_main_item, &hud_bar_item, &quit_item])
}

/// 重建托盘菜单（勾选态读当前配置）：托盘开关切换后与 hud-bar 窗口异常
/// 销毁（开关复位落盘）后两处共用，保证菜单勾选与实际开关一致。失败只
/// 记日志（托盘仍可用，下次切换再试）。
/// macOS / Windows：托盘不再挂原生菜单（原因同 setup_tray /
/// build_main_menu 注释），本函数保留为空实现——hud_bar.rs 的既有调用点
/// （窗口异常销毁 / 面板开关落盘后）不加 cfg 即可跨平台编译。
pub(crate) fn refresh_tray_menu(app: &AppHandle) {
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if let Some(tray) = app.tray_by_id("main") {
            match build_main_menu(app) {
                Ok(next) => {
                    let _ = tray.set_menu(Some(next));
                }
                Err(e) => eprintln!("[agenthud-tray] 重建托盘菜单失败: {e}"),
            }
        }
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let _ = app; // macOS/Windows 无原生菜单可刷，保留空实现兼容既有调用点
    }
}

static TRAY_UPDATE_VERSION: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn tray_update_version() -> Option<String> {
    TRAY_UPDATE_VERSION.lock().ok()?.clone()
}

// 应用图标带深色底板，放进菜单栏是黑色小方块；这里用从应用图标里抠出来的
// 透明底标志，由 scripts/gen_tray_icon.py 生成，应用图标换了要重新生成。
#[cfg(target_os = "macos")]
const TRAY_ICON: tauri::image::Image<'static> = tauri::include_image!("icons/tray-icon.png");
#[cfg(not(target_os = "macos"))]
const TRAY_ICON: tauri::image::Image<'static> = tauri::include_image!("icons/tray-icon-32.png");

fn tray_icon_with_update_dot(icon: &tauri::image::Image<'_>) -> tauri::image::Image<'static> {
    let (width, height) = (icon.width(), icon.height());
    let mut rgba = icon.rgba().to_vec();
    let size = width.min(height) as f32;
    let radius = size * 0.21;
    let center_x = width as f32 - radius;
    let center_y = radius;

    for (index, pixel) in rgba.chunks_exact_mut(4).enumerate() {
        let x = (index % width as usize) as f32 + 0.5;
        let y = (index / width as usize) as f32 + 0.5;
        let distance_squared = (x - center_x).powi(2) + (y - center_y).powi(2);
        if distance_squared <= (radius * 0.76).powi(2) {
            pixel.copy_from_slice(&[244, 63, 94, 255]);
        } else if distance_squared <= radius.powi(2) {
            pixel.copy_from_slice(&[255, 255, 255, 255]);
        }
    }
    tauri::image::Image::new_owned(rgba, width, height)
}

fn update_tray_badge(app: &AppHandle, version: Option<String>) {
    {
        let Ok(mut current) = TRAY_UPDATE_VERSION.lock() else {
            return;
        };
        if *current == version {
            return;
        }
        *current = version.clone();
    }

    if let Some(tray) = app.tray_by_id("main") {
        let icon = if version.is_some() {
            tray_icon_with_update_dot(&TRAY_ICON)
        } else {
            TRAY_ICON.clone()
        };
        if let Err(error) = tray.set_icon(Some(icon)) {
            eprintln!("[agenthud-tray] 更新提示图标设置失败: {error}");
        }
    }
    let _ = app.emit_to(tray_menu::TRAY_MENU_WINDOW_LABEL, "zbar://tray-update-ready", ());
    let _ = app.emit_to(island::ISLAND_WINDOW_LABEL, "zbar://island-update-ready", version);
}

#[tauri::command]
fn get_ready_update_version() -> Option<String> {
    tray_update_version()
}

#[tauri::command]
fn set_tray_update_ready(window: tauri::WebviewWindow, version: Option<String>) {
    if window.label() == panel::PANEL_WINDOW_LABEL {
        update_tray_badge(window.app_handle(), version);
    }
}

/// 初始化托盘图标
fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    // 菜单栏只显示图标，不再挂文字标题（花费 / token 都去掉了）：macOS 上
    // 常驻文字会占掉菜单栏宝贵宽度，数值明细在悬浮面板与灵动岛里看。
    // 今日用量的采集与灵动岛推送仍由 spawn_today_usage_updater 负责。
    let builder = TrayIconBuilder::with_id("main")
        .icon(TRAY_ICON.clone())
        .tooltip("AgentHUD · 多 Agent 用量监控");

    // 平台分叉（行为隔离的边界线，改托盘逻辑前先读这段）：
    // - Linux：与历史版本完全一致——原生右键菜单（打开主窗口 /
    //   HUD 停靠条 / 退出）+ show_menu_on_left_click(false)（左键不弹菜单，
    //   走下方 Click 分支切换面板）。本分支一行逻辑不改。
    // - Windows：与 macOS 同走自定义面板——不挂原生菜单（Windows 无
    //   macOS 的 NSMenu 事件问题，纯产品决策统一体验），左键切面板、
    //   右键弹 tray_menu 自定义窗口（见下方 Right 分支）。
    // - macOS：**不给托盘挂任何原生 NSMenu**。macOS 26 起菜单栏由
    //   ControlCenter 托管，tray-icon 靠覆盖在 NSStatusBarButton 上的
    //   TrayTarget 子视图拦截 mouseDown 区分左右键的做法失效——只要挂了
    //   NSMenu，系统直接把左键当"打开菜单"处理，应用收不到任何
    //   TrayIconEvent::Click（上游 tauri-apps/tray-icon#355 验证：去掉
    //   setMenu 后左右键事件全部正常送达）。因此 macOS 摘掉原生菜单后
    //   左键恢复切换悬浮面板（原有 Click 分支原样生效），右键改由
    //   tray_menu 模块的自定义 HTML 菜单窗口承担（见下方 Right 分支）。
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let builder = {
        let menu = build_main_menu(app)?;
        builder
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| {
                match event.id().as_ref() {
                    "quit" => app.exit(0),
                    "open-main" => {
                        main_window::open_main_window_from_tray(app, None);
                    }
                    // 灵动岛开关：on_menu_event 本身在主线程回调，可直接
                    // 走建窗/隐藏主体。切换后重建菜单刷新勾选态
                    "hud-bar-toggle" => match island::toggle_from_tray(app) {
                        Ok(_) => refresh_tray_menu(app),
                        Err(e) => eprintln!("[agenthud-island] 切换灵动岛失败: {e}"),
                    },
                    _ => {}
                }
            })
    };
    // macOS/Windows 分叉到此为止：不加 .menu(...)，托盘点击事件全量送达应用

    let _tray = builder
        .on_tray_icon_event(|tray, event| {
            // 左键点击切换面板（mac 和 win 都用左键）；macOS/Windows 额外把
            // 右键送到自定义菜单窗口（原生菜单已摘除，见上方平台分叉注释）
            if let TrayIconEvent::Click {
                button,
                button_state: MouseButtonState::Up,
                position,
                ..
            } = event
            {
                match button {
                    MouseButton::Left => {
                        // macOS/Windows：左键切面板前先收起打开着的自定义菜单，
                        // 避免菜单与面板同时停在屏幕上（失焦收起是异步的，
                        // 这里主动 hide 一次更跟手）。收起统一走 tray_menu
                        // 模块的 collapse_from_tray（同时挂空闲销毁调度，
                        // 120s 无再次使用自动销毁菜单窗口）
                        #[cfg(any(target_os = "macos", target_os = "windows"))]
                        crate::tray_menu::collapse_from_tray(tray.app_handle());
                        // 托盘点击坐标换算的 scale 取自 panel 窗口的
                        // scale_factor——panel 缺失（悬浮窗开关关闭 /
                        // 启动未建，左键会触发 toggle_panel 现场冷建）时
                        // 拿不到可靠 scale，回退 1.0 在高 DPI 下会把点击
                        // 位置换算失真。改为：panel 存在才按点击点定位；
                        // 缺失走无 click_pos 分支（定位屏幕右上/右下角，
                        // 与全局快捷键唤起同口径），冷建后窗口内部会按
                        // 自己的真实 scale 重新定位
                        if tray
                            .app_handle()
                            .get_webview_window(panel::PANEL_WINDOW_LABEL)
                            .is_some()
                        {
                            let scale = tray
                                .app_handle()
                                .get_webview_window(panel::PANEL_WINDOW_LABEL)
                                .and_then(|w| w.scale_factor().ok())
                                .unwrap_or(1.0);
                            let pos = (
                                position.x as f64 / scale,
                                position.y as f64 / scale,
                            );
                            toggle_panel(tray.app_handle(), Some(pos));
                        } else {
                            toggle_panel(tray.app_handle(), None);
                        }
                    }
                    // macOS/Windows：右键弹自定义菜单窗口（已可见时再按 =
                    // 收起）。传物理坐标：菜单窗口自己按目标屏幕的
                    // scale_factor 换算逻辑坐标，多显示器/混合 DPI 下不会
                    // 偏屏。Linux 右键走上方原生菜单，不进本分支
                    #[cfg(any(target_os = "macos", target_os = "windows"))]
                    MouseButton::Right => crate::tray_menu::show_tray_menu(
                        tray.app_handle(),
                        (position.x as f64, position.y as f64),
                    ),
                    _ => {}
                }
            }
        })
        .build(app)?;

    Ok(())
}

// ===== 应用内更新：按界面语言选择更新源（中文优先 Gitee，英文优先 GitHub） =====

/// GitHub 更新源（与 tauri.conf.json plugins.updater.endpoints 保持同步，勿单独修改）
const UPDATER_GITHUB_LATEST: &str =
    "https://github.com/codezwx/AgentHUD/releases/latest/download/latest.json";
/// Gitee 更新源（与 tauri.conf.json plugins.updater.endpoints 保持同步，勿单独修改）
const UPDATER_GITEE_LATEST: &str =
    "https://gitee.com/codezwx/AgentHUD/releases/download/latest/latest.json";

/// check_update 命令的返回：字段与官方插件命令的 Metadata 对齐（camelCase 序列化），
/// 前端 new Update(metadata) 构造后 download/install/close 原样可用。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCheckMeta {
    rid: tauri::ResourceId,
    current_version: String,
    version: String,
    date: Option<String>,
    body: Option<String>,
    raw_json: serde_json::Value,
}

/// 检查更新：中文界面优先 Gitee 源（国内连通性好），英文界面优先 GitHub，另一源自动兜底。
/// 官方 JS check() 的 endpoints 只能来自静态配置，这里通过 updater_builder 动态注入顺序。
/// 入参用 Webview 而非 AppHandle：Update 必须存入 webview 级资源表，
/// 官方插件的 download/install 命令在同一张表里按 rid 取回，存错表会 BadResourceId。
#[tauri::command]
async fn check_update(
    webview: tauri::Webview,
    locale: String,
) -> Result<Option<UpdateCheckMeta>, String> {
    let (primary, fallback) = if locale == "zh" {
        (UPDATER_GITEE_LATEST, UPDATER_GITHUB_LATEST)
    } else {
        (UPDATER_GITHUB_LATEST, UPDATER_GITEE_LATEST)
    };
    let endpoints = [primary, fallback]
        .iter()
        .map(|s| tauri::Url::parse(s).map_err(|e| format!("更新源地址无效: {e}")))
        .collect::<Result<Vec<_>, _>>()?;

    let updater = webview
        .updater_builder()
        .endpoints(endpoints)
        .map_err(|e| format!("更新源配置无效: {e}"))?
        .build()
        .map_err(|e| format!("更新器构建失败: {e}"))?;

    match updater.check().await.map_err(|e| format!("检查更新失败: {e}"))? {
        Some(update) => {
            // 发布日期照官方命令的写法格式化为 RFC3339 字符串
            let date = update
                .date
                .map(|d| d.format(&time::format_description::well_known::Rfc3339))
                .transpose()
                .map_err(|e| format!("更新发布时间格式化失败: {e}"))?;
            Ok(Some(UpdateCheckMeta {
                current_version: update.current_version.clone(),
                version: update.version.clone(),
                date,
                body: update.body.clone(),
                raw_json: update.raw_json.clone(),
                // Update 存入 webview 级资源表拿到 rid，官方 download/install 命令凭 rid 取回
                rid: webview.resources_table().add(update),
            }))
        }
        None => Ok(None),
    }
}

// ===== 系统通知（无人值守自动切换 / 额度重置提醒） =====

/// 等价花费：同样一组 token 在**前端指定的**参考模型上各要多少钱。
///
/// 参考价取自编译期内置表（public/pricing-defaults.json），**不读用户本地
/// 价格表**——这条命令回答的是「换模型要多少钱」，用用户自己配的价反过来算
/// 没有意义。要对比哪些模型由调用方决定（日志页默认取当前范围内最常用的
/// 几个，用户可改选）；内置表里没有的 id 直接跳过。只做展示估算，不参与计费。
#[tauri::command]
fn get_equivalent_costs(
    source: String,
    model_ids: Vec<String>,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
) -> Vec<pricing::EquivalentCost> {
    let separate = pricing::source_is_separate(&source);
    pricing::equivalent_costs(
        &model_ids,
        separate,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens,
        load_fx_rate(),
    )
}

/// 参考价表（「等价花费」的模型选择器用，按输入价降序）。
///
/// 返回的是**运行时合并表**：编译期快照 + models.dev 在线缓存 + 本地价格表，
/// 另带在线表抓取时间（前端据此说明数据新鲜度）。在线缓存由
/// `pricing::spawn_reference_refresher` 每天刷新，新模型发布无需发版即可出现。
#[tauri::command]
fn get_reference_models() -> pricing::ReferenceTable {
    pricing::reference_table()
}

/// 弹系统通知（用于额度用满自动切换 / 额度重置提醒，非关键路径）。
/// macOS 用 osascript display notification；Windows 用 PowerShell toast
/// （app id 借用 PowerShell 自身的 AUMID，任意字符串在部分系统上不弹）；
/// Linux 桌面通知差异大，直接跳过。任何失败都静默——通知只锦上添花，
/// 绝不影响主流程。放线程里执行，PowerShell 冷启动较慢也不阻塞 IPC。
pub(crate) fn notify(title: String, body: String) {
    std::thread::spawn(move || {
        #[cfg(target_os = "macos")]
        {
            // -e 参数不经 shell、由 osascript 按 AppleScript 源码解析：
            // 字符串字面量用双引号，内部只需转义 \ 与 "；裸换行会导致
            // AppleScript 编译失败（通知静默丢失），统一替换为空格
            let esc = |s: &str| {
                s.replace('\\', "\\\\")
                    .replace('"', "\\\"")
                    .replace("\r\n", " ")
                    .replace('\n', " ")
                    .replace('\r', " ")
            };
            let script = format!(
                "display notification \"{}\" with title \"{}\"",
                esc(&body),
                esc(&title)
            );
            let _ = std::process::Command::new("osascript")
                .args(["-e", &script])
                .output();
        }

        #[cfg(windows)]
        {
            // PowerShell 单引号字符串（内部单引号写成两遍）；toast 文本用
            // CreateTextNode 创建，内容自动做 XML 转义，无需手工拼接
            let ps = |s: &str| format!("'{}'", s.replace('\'', "''"));
            let script = format!(
                "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null; \
                 $x=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); \
                 $t=$x.GetElementsByTagName('text'); \
                 $null=$t.Item(0).AppendChild($x.CreateTextNode({title})); \
                 $null=$t.Item(1).AppendChild($x.CreateTextNode({body})); \
                 [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{aumid}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))",
                title = ps(&title),
                body = ps(&body),
                aumid = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}",
            );
            let _ = accounts::run_hidden("powershell", &["-NoProfile", "-Command", &script]);
        }

        // 其他平台（Linux）：无统一通知方案，跳过
        #[cfg(not(any(target_os = "macos", windows)))]
        {
            let _ = (&title, &body);
        }
    });
}

/// 前端 invoke 入口：与内部 notify 同一实现（异步命令，立刻返回）。
#[tauri::command]
async fn show_notification(title: String, body: String) -> Result<(), String> {
    notify(title, body);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 单实例必须最先注册：第二次启动直接退出并唤醒已有窗口，避免两份
        // 进程同时抢全局快捷键（日志里三个热键同时「已被注册」就是这个）。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // panel 缺失（悬浮窗开关关闭后被销毁）时现场重建：二次启动是
            // 显式唤醒意图，不能无声无息。注意回调的线程模型按平台不同：
            // Windows 走 WM_COPYDATA 在主线程执行，macOS 跑在 tokio 工作
            // 线程——建窗铁律（WebviewWindowBuilder / 窗口 API 必须主线程，
            // macOS 分支还会触碰 AppKit 的 NSWindow）按最坏情况统一处理：
            // 整体投递主线程执行（panel.json 开关不翻转，下次启动仍按
            // 开关决定是否常驻）。投递失败（事件循环退出中）只能放弃
            //
            // ⚠️ 冷建入口警示：这里的 ensure_panel_window 在主线程同步
            // build WebView2（wry 0.55.1 无超时）。二次启动恰逢上一实例
            // 退出中、EBWebView 用户数据目录锁未释放时，主线程会在
            // build() 内挂死（同 island/popup.rs 事故记录的机制）。本路径
            // 只在「panel 开关关闭后用户再点图标」这种显式唤醒时走到，
            // 概率低；如后续观察到二次启动挂死，优先考虑给 panel 也加
            // 启动预热或在此处放弃重建只弹通知。
            let app_main = app.clone();
            let _ = app.run_on_main_thread(move || {
                if app_main
                    .get_webview_window(panel::PANEL_WINDOW_LABEL)
                    .is_none()
                {
                    if let Err(e) = panel::ensure_panel_window(&app_main) {
                        eprintln!("[agenthud-panel] 单实例唤醒建窗失败: {e}");
                    }
                }
                if let Some(win) =
                    app_main.get_webview_window(panel::PANEL_WINDOW_LABEL)
                {
                    panel::show(&win);
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            });
        }))
        .plugin(tauri_plugin_positioner::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|window, event| {
            // 独立桌面宠物窗口：位置拖动节流落盘 + 销毁时停轮询复位开关
            // （先于失焦分支处理，宠物窗口不参与面板失焦自动收起逻辑）。
            // 会话悬浮窗（session_hud）同款处理，二者互不影响。
            match event {
                WindowEvent::Moved(pos) => {
                    if window.label() == pet::PET_WINDOW_LABEL {
                        pet::handle_pet_window_moved(window, *pos);
                    } else if window.label() == session_hud::SESSION_HUD_WINDOW_LABEL {
                        session_hud::handle_session_hud_window_moved(window, *pos);
                    } else if window.label() == hud_bar::HUD_BAR_WINDOW_LABEL {
                        hud_bar::handle_hud_bar_window_moved(window, *pos);
                    }
                }
                WindowEvent::Resized(size) => {
                    // 会话悬浮窗自由拖拽宽高：用户拖出的尺寸节流持久化
                    //（与程序自适应 set_size 的回声在挂点内区分，不会
                    // 误存）；宠物窗无此需求
                    if window.label() == session_hud::SESSION_HUD_WINDOW_LABEL {
                        session_hud::handle_session_hud_window_resized(window, *size);
                    }
                }
                WindowEvent::Destroyed => {
                    #[cfg(target_os = "macos")]
                    if window.label() == main_window::MAIN_WINDOW_LABEL {
                        // 主窗口关闭后恢复菜单栏工具形态，避免 Dock 常驻。
                        let _ = window.app_handle().set_activation_policy(tauri::ActivationPolicy::Accessory);
                    }
                    if window.label() == pet::PET_WINDOW_LABEL {
                        pet::handle_pet_window_destroyed(window.app_handle());
                    } else if window.label() == session_hud::SESSION_HUD_WINDOW_LABEL {
                        session_hud::handle_session_hud_window_destroyed(window.app_handle());
                    } else if window.label() == hud_bar::HUD_BAR_WINDOW_LABEL {
                        hud_bar::handle_hud_bar_window_destroyed(window.app_handle());
                    } else if window.label() == panel::PANEL_WINDOW_LABEL {
                        // 下载的更新资源随面板销毁，清除主窗口的就绪提示。
                        update_tray_badge(window.app_handle(), None);
                        let _ = window.emit_to(
                            main_window::MAIN_WINDOW_LABEL,
                            "zbar://remote-update-state",
                            serde_json::Value::Null,
                        );
                    }
                }
                // 主窗口（Dashboard）：**关闭即销毁**——本挂点不拦截 main-window，
                // 放行默认关闭即销毁窗口（省内存改造后不再"关闭=隐藏"：原先隐藏
                // 保留 WebView 常驻秒开，代价是 dashboard 的渲染进程常驻内存）。
                // 下次打开由后台开窗流程重建，
                // 带页跳转经 pending page 补发（见 main_window.rs 的 PENDING_PAGE，
                // 导航事件不会丢）。应用退出仍由托盘"退出 AgentHUD"完成。
                //
                // 本分支只拦"关闭=隐藏"的常驻窗口：灵动岛（默认开启的常驻 HUD）；
                // 设置窗已改为"关闭即销毁"（见下一分支），panel/pet/session-hud
                // 的关闭路径（各自 Destroyed 挂点）不受影响
                WindowEvent::CloseRequested { api, .. } => {
                    if window.label()
                        == island_settings_window::ISLAND_SETTINGS_WINDOW_LABEL
                    {
                        // 灵动岛设置独立窗口：**关闭即销毁**——销毁窗口会同时释放
                        // 该 WebView2 渲染进程（专用工作集约 46 MB），下次打开重走
                        // island_settings_window.rs 的懒建窗路径（冷启动约 300 ms）。
                        // prevent_close + destroy 取代了原先的 prevent_close + hide：
                        // 标题栏由设置页前端自绘，×/Esc 命令路径同样落到销毁；
                        // 未保存的草稿随窗口销毁丢失，保存并应用后关闭才是安全路径。
                        // 岛被总开关关闭时另有收窗分支（island::set_enabled_on_main，
                        // 同样调 destroy_island_settings_window_on_main）。
                        api.prevent_close();
                        let _ = window.destroy();
                    } else if window.label() == island::ISLAND_WINDOW_LABEL {
                        // 灵动岛「关闭」= 隐藏，不销毁 WebView；再次开启秒开
                        api.prevent_close();
                        let _ = window.hide();
                    } else if window.label() == island::screenshot::SHOT_WINDOW_LABEL {
                        // 截图编辑器 Alt+F4 / 系统关闭：清理会话并恢复被隐藏的 HUD。
                        api.prevent_close();
                        island::screenshot::on_overlay_close_requested(window.app_handle());
                    } else if window
                        .label()
                        .starts_with(island::screenshot::PIN_WINDOW_PREFIX)
                    {
                        island::screenshot::on_pin_close_requested(
                            window.app_handle(),
                            window.label(),
                        );
                    }
                }
                _ => {}
            }
            // 失焦时自动隐藏面板（保留窗口本身，不销毁）
            if let WindowEvent::Focused(false) = event {
                if window.label() == "panel" {
                    // 跳过隐藏的两种情况：
                    // 1. pin 置顶常驻（持久化状态，Windows 常驻模式）；
                    // 2. 面板粘滞（内存标志，皮肤页打开期间临时驻留，
                    //    供拖文件/看进度/处理授权弹窗时切窗不隐藏）。
                    if load_pin().unwrap_or(false)
                        || PANEL_STICKY.load(std::sync::atomic::Ordering::Relaxed)
                    {
                        return;
                    }
                    // Windows：失焦不能立即隐藏。顶/左边缘缩放（前端
                    // ResizeHandles 的 startResizeDragging）在 tao/Windows 上
                    // 走 DefWindowProc 的系统模态缩放循环，进入循环时窗口会
                    // 收到一次"假失焦"（WM_KILLFOCUS → Focused(false)），
                    // 立即 hide 会把正在拖拽缩放的面板直接收掉（未置顶时
                    // 顶部/左右上角一拖就消失的根因）。改为交给后台线程延迟
                    // 确认：等模态循环结束后看前台归属，用户真切走了才隐藏
                    //（判定与等待见下方 panel_focus_guard 模块）。
                    // macOS/Linux 没有该模态循环失焦问题，维持原即时隐藏。
                    #[cfg(target_os = "windows")]
                    {
                        // HWND 含裸指针不能跨线程，按 island::passthrough 的
                        // 先例转 isize 传递，线程内再还原
                        if let Ok(hwnd) = window.hwnd() {
                            panel_focus_guard::schedule_delayed_hide_check(
                                window.app_handle().clone(),
                                hwnd.0 as isize,
                            );
                        }
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        let _ = window.hide();
                    }
                }
            }
        })
        .setup(|app| {
            // ZBar → AgentHUD 数据目录迁移（~/.zbar → ~/.agenthud）：必须先于
            // 任何数据消费执行（sqlite 打开、凭证读取、主题落盘、后台采集
            // 线程都晚于这里），迁移内把最终基目录一次性固定进
            // pricing::BASE_DIR；失败自动回退旧目录，本次运行不失忆，下次
            // 启动自动重试
            pricing::migrate_data_dir();

            // 贴图暂存目录清理（temp/pins）：贴图不跨会话保留，上个会话
            // 正常退出 / 崩溃残留的 PNG 全部清掉（见 screenshot.rs 的
            // cleanup_pin_files），避免数据目录被临时文件慢慢撑大
            island::screenshot::cleanup_pin_files();

            // 更名遗留清理：删除旧应用名（ZBar）及旧 exe 文件名
            // （zai-floating-monitor.exe）的开机自启项，防止更名后旧版随系统
            // 启动双开（幂等一次性动作，best-effort 不阻断启动）。返回 true
            // 表示用户此前启用过自启但注册指向旧 exe，需在下方 autostart
            // 插件初始化后用当前 exe 路径重注册，升级后自启不丢
            let reregister_legacy_autostart = cleanup_legacy_autostart();

            // 注册官方开机自启插件：Windows 使用注册表，macOS 使用 LaunchAgent。
            // 插件只在桌面目标启用，移动端不参与构建。
            #[cfg(desktop)]
            {
                app.handle().plugin(tauri_plugin_autostart::init(
                    tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                    None,
                ))?;
                // 旧自启项曾指向旧 exe 且用户处于启用状态：用当前 exe 路径
                // 重注册（enable 为覆盖写，语义与设置页开关一致）
                if reregister_legacy_autostart {
                    use tauri_plugin_autostart::ManagerExt;
                    match app.autolaunch().enable() {
                        Ok(()) => eprintln!(
                            "[agenthud-startup] 已按启用状态重注册开机自启（新程序路径）"
                        ),
                        Err(e) => eprintln!(
                            "[agenthud-startup] 重注册开机自启失败（可在设置页重新开启）: {e}"
                        ),
                    }
                }
                // 应用内更新：检查/下载/安装由前端 @tauri-apps/plugin-updater 驱动
                app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_process::init())?;
            }

            // panel 悬浮窗按设置建窗（panel.rs）：原 tauri.conf.json 静态
            // 定义已移除，改为读 panel.json 的 enabled（缺省 true，保持老
            // 用户体验）按需创建。必须先于下方 macOS vibrancy / Windows
            // 置顶恢复两段执行——它们都按 get_webview_window("panel") 取窗
            // （见 panel.rs 模块 doc 的顺序依赖说明）；开关关闭时不建窗，
            // 一个 WebView 都不留，两段随 if let Some 自然跳过
            panel::start_if_enabled(app.handle());

            // macOS 隐藏 Dock 图标，只保留菜单栏
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);

                // panel 的背景清空与 vibrancy 调整已随建窗收敛到
                // panel::ensure_panel_window（启动与设置页开启共用），
                // 这里不再按窗口取用处理。

                // 常驻活动断言：防止面板长期隐藏时应用被系统挂起、WebView 被回收
                prevent_app_nap();
            }
            setup_tray(app.handle())?;
            // 托盘菜单窗口按需现场建窗（建窗函数幂等）：
            // - tray-menu：首次右键托盘时 show_tray_menu 现场建（隐藏后
            //   120s 无再次使用自动销毁，见 tray_menu.rs）；
            // - shot / rec：启动 2.5s 后由下方「截图覆盖窗口预热」块隐藏预建
            //   （板块隐藏时整段跳过）；热键早于预热、或板块隐藏时，仍由
            //   reuse_overlay / build_recorder_window 的冷建路径现场建。
            // 主窗口预热 v2.0.4 恢复（省内存改造曾取消）：取消预建后改为
            // 点击时冷建，dev 模式 vite 按需编译 dashboard.html 首次加载
            // 8-10 秒，点击「打开主窗口」时主线程同步冷建重页面 WebView
            // 撞上初始化死锁窗口 → 白屏 + 窗口消息泵挂死（PrintWindow 对
            // 挂死窗口阻塞 2 分钟以上是硬证据）。预建把首次加载移到启动期，
            // 主窗口关闭后由后台开窗流程重建。预建失败只记日志，首次打开
            // 也会走后台开窗流程（见 main_window.rs 的
            // prebuild_main_window 注释）。
            if let Err(e) = main_window::prebuild_main_window(app.handle()) {
                eprintln!("[zbar-main-window] 预建主窗口失败: {e}");
            }
            spawn_today_usage_updater(app.handle().clone());
            // 额度重置提醒后台线程：每 30s 读一次内存登记表，不额外发请求
            quota_reminder::spawn();
            // 截图覆盖窗口预热：启动 2.5s（避开启动高峰：托盘/主窗/岛都在
            // 抢 WebView 资源）后把隐藏的 shot.html 建好，之后无论走热键还是
            // HUD 按钮，第一次截图都不再冷启动 WebView，也不会出现「前端
            // 2.5s 内没画好冻结帧、兜底强制 reveal 深色窗」的整屏闪黑。
            // shot_prewarm 自身幂等（窗口已存在直接返回），HUD 截图页打开时
            // 的重复预热是空操作；窗口以 visible(false)+focused(false) 常驻，
            // 不显示、不抢焦点，等真正的截图会话经 reuse_overlay 复用。
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(2500));
                    // 截图板块在设置里被隐藏时整段跳过：覆盖窗 / 录制条都是
                    // 全屏、backgroundThrottling 关闭的隐藏 WebView，建好就
                    // 一直占渲染进程内存，正是「关掉的板块不占资源」要避免的。
                    // 此时不建窗，真正的截图 / 录屏入口仍会现场建窗（只吃一次
                    // WebView 冷启动）；等用户在设置里重新显示，由
                    // island::sync_tab_services → screenshot::set_tab_visible
                    // 延迟预热。
                    if island::load_config()
                        .hidden_tabs
                        .iter()
                        .any(|key| key == "shot")
                    {
                        eprintln!("[zbar-shot] 截图板块已隐藏，跳过启动预热");
                        return;
                    }
                    let app_warm = handle.clone();
                    let _ = tauri::async_runtime::block_on(
                        island::screenshot::shot_prewarm(app_warm),
                    );
                    // 截图覆盖窗口热身后顺带预热录制条窗口（rec.html 空白
                    // 待命页，再延迟 1.5s 避开启动高峰抢 WebView 资源）：
                    // 首次录制复用窗口只走 navigate + 定位 + show，省掉
                    // WebView 冷启动的几百毫秒。失败只记日志，首次录制
                    // 仍能现场建窗。
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                    // 这 1.5s 里用户可能在设置里刚隐藏截图板块：预热前再复查一次
                    //（与 screenshot::set_tab_visible 的延迟复查同款），隐藏就不再
                    // 建录制条窗口，避免关掉的板块留一个隐藏 WebView 占内存。
                    if island::load_config()
                        .hidden_tabs
                        .iter()
                        .any(|key| key == "shot")
                    {
                        eprintln!("[zbar-rec] 截图板块已隐藏，跳过录制窗口预热");
                        return;
                    }
                    let app_rec = handle.clone();
                    if let Err(e) = tauri::async_runtime::block_on(
                        island::screenshot::prewarm_recorder_window(app_rec),
                    ) {
                        eprintln!("[zbar-rec] 预热录制窗口失败: {e}");
                    }
                });
            }
            spawn_fx_rate_refresher();
            // 参考价表后台刷新（models.dev）：新模型发布后「等价花费」选择器
            // 自动跟上，编译期内置表只作离线兜底
            pricing::spawn_reference_refresher();
            // ZCode 换账号自动捕获：每 60s 轮询现场登录并幂等 upsert 快照
            //（首周期延迟 30s，内容未变零写盘）；捕获到新登录时广播事件，
            // 打开着的设置页账号卡片立即刷新（见 accounts::spawn_auto_capture）
            accounts::spawn_auto_capture(app.handle().clone());

            // 旧手动 cookie（~/.zbar/cursor.json 的 cookie_header）一次性迁移到
            // 凭证体系（~/.zbar/credentials/cursor.json）。幂等：已迁移/无旧值
            // 时无操作；原文件保留不删。失败仅记日志不阻断启动（下次启动重试）。
            cursor::migrate_legacy_cookie();

            // 应用全局快捷键配置（启动时若已启用则注册）
            let sc = shortcut::load_shortcut();
            if let Err(e) = apply_shortcut(app.handle(), &sc) {
                eprintln!("[agenthud-shortcut] {e}");
            }

            // Windows 启动时恢复置顶常驻状态：若用户上次开启了置顶，
            // 启动后面板自动显示并常驻（不再因失焦隐藏）。
            // 用条件编译确保 macOS 完全不执行此分支。
            #[cfg(target_os = "windows")]
            {
                if load_pin().unwrap_or(false) {
                    if let Some(panel) = app.get_webview_window("panel") {
                        let _ = panel.set_always_on_top(true);
                        panel::show(&panel);
                        let _ = panel.set_focus();
                    }
                }
            }

            sync::set_app_handle(app.handle().clone());
            sync::spawn_sync_worker();
            // 对话页用量统计条数据源：皮肤已安装时启动后台导出
            // （未安装不启动；安装成功/卸载的启停在 agent_theme 流程挂点）
            agent_theme::usage_feed::start_if_installed();
            // 数据目录迁移配套的强制重注入：注入版主题外链写死了数据目录
            // 路径，目录改名后 asar 里旧引用全部失效，后台线程走既有安装
            // 流程改写引用到新位置（会退出并重启 ZCode——ZCode 需重启才能
            // 加载新 asar）；基目录一致时零开销直接跳过，失败仅记日志下次
            // 启动重试
            agent_theme::reinject_if_theme_base_changed(app.handle().clone());
            // 内置形象（智谱娘）释放到宠物库（默认选中且不可删除）：缺失
            // 或损坏才落盘；已存在且体检通过时按需升级 pet.json（V9 起
            // 内置元数据属软件管理范畴，内容与内置不一致时覆盖）。必须在
            // 宠物窗口恢复/主题渲染之前就位（默认 style 指向它）；失败仅
            // 记日志不阻断启动（下次启动或导入流程重试）
            if let Err(e) = pets::ensure_builtin_pet() {
                eprintln!("[agenthud-pets] 释放内置形象失败: {e}");
            }
            // 释放/升级后立即同步注入版物化（pet-custom.js）：升级把新版
            // states（V9 细分键等）落到用户库后，注入版资产要等这里重物
            // 化才带上新键（悬浮窗走 invoke 实时取数不受影响）。幂等——
            // 内容同比对跳写、皮肤未安装直接返回；失败同样仅记日志不阻断
            // 启动（与上方释放挂点同口径，下次启动或改设置时重试）
            if let Err(e) = pets::sync_theme_custom_pet() {
                eprintln!("[agenthud-pets] 同步注入版宠物物化失败: {e}");
            }
            // 独立桌面宠物（第二阶段）：配置开启时恢复透明悬浮窗并启动
            // 独立状态轮询（未开启零开销，与皮肤安装状态互不依赖）
            pet::start_if_enabled(app.handle());
            // 会话 Token 悬浮窗（Session HUD）：配置开启时恢复悬浮窗并
            // 启动会话快照轮询（未开启零开销，与宠物窗互不依赖）
            session_hud::start_if_enabled(app.handle());
            // HUD 停靠条（hud-bar）：配置开启时恢复贴边停靠条并启动额度
            // 数据线程（未开启零开销，与宠物/会话悬浮窗互不依赖）
            // 灵动岛默认接管 HUD：先把旧停靠条开关落盘关闭，再启动各自的
            // 恢复逻辑，避免两套 HUD 同时出现。
            island::prepare_legacy_bar();
            hud_bar::start_if_enabled(app.handle());
            // 消息等后台服务启动前，先准备 settings.json 并同步剪贴板上限。
            island::settings::ensure_document(app.handle());
            // 「打开应用 / Clash Verge 程序」的启动自动探测：只填空项、不覆盖
            // 用户手动保存过（含显式清空）的值。探测要枚举进程 / 读卸载表，
            // 放后台线程，不阻塞 setup（失败只记日志）。
            let seed_app = app.handle().clone();
            std::thread::spawn(move || {
                tauri::async_runtime::block_on(island::settings::seed_detected_paths(&seed_app));
            });
            // 灵动岛 HUD：顶部毛玻璃胶囊 + 多页展开（默认开启）
            island::start_if_enabled(app.handle());
            // 消息浮窗启动预热：岛与浮窗开关都开启时延迟几秒预建隐藏窗口，
            // 消除「夜间消息到达 → 数据回调线程触发主线程冷建 WebView2」的
            // 挂死窗口期（事故记录与机制见 island/popup.rs 的 ensure_window）
            island::popup::prewarm_if_enabled(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_stats,
            list_models,
            get_pricing,
            set_pricing,
            set_currency,
            check_pricing_updates,
            apply_pricing_updates,
            get_shortcut_config,
            set_shortcut_config,
            unregister_shortcut,
            fetch_quota,
            compute_cost,
            get_trend,
            get_report_cache_comparison,
            save_report,
            // 请求详情「等价花费」：同一组 token 换成参考模型要多少钱（只读内置表）
            get_equivalent_costs,
            // 等价花费的模型选择器：内置参考表全量模型（id + 单价）
            get_reference_models,
            // 工具箱：二维码生成 / 图片压缩与格式转换（纯本机，不联网）
            toolbox::toolbox_qr_png,
            toolbox::toolbox_qr_save,
            toolbox::toolbox_image_inspect,
            toolbox::toolbox_image_save,
            get_sync_config,
            recover_sync_config,
            set_sync_config,
            register_device,
            sync_now,
            disconnect_device,
            remote_usage,
            get_combined_usage,
            remote_usage_records,
            remote_snapshots,
            remote_agent_quota_snapshots,
            list_remote_devices,
            ping_sync_server,
            get_cleanup_status,
            cleanup_server,
            merge_devices,
            rename_device,
            set_auto_cleanup,
            pending_upload_count,
            remote_source_presence,
            get_pin,
            set_pin,
            set_panel_sticky,
            // 悬浮窗启用开关（设置页）：读状态 + 开/关即时建窗/销毁
            //（async + 主线程投递，见 panel.rs 的建窗铁律说明）
            panel::get_panel_enabled,
            panel::set_panel_enabled,
            get_quota_history,
            get_weekly_compare,
            get_weekly_compare_for_snapshots,
            get_today_delta,
            get_agent_quota_periods,
            get_agent_quota_history,
            get_codex_quota_analysis,
            get_provider_quota_history,
            clear_quota_history,
            get_compare_tokens,
            get_compare_tokens_for_agent,
            get_agent_token_summary,
            save_agent_visibility,
            get_cursor_usage,
            refresh_cursor_quota,
            get_cursor_usage_events,
            get_cursor_usage_period,
            load_fx_rate,
            get_cursor_config,
            set_cursor_config,
            fetch_fx_rate,
            get_proxy_config,
            set_proxy_config,
            sync_modelsdev_pricing,
            refresh_cli_quota,
            get_codex_usage,
            get_codex_debug,
            get_claude_usage,
            get_claude_debug,
            get_kimi_usage,
            get_kimi_debug,
            get_dsh_usage,
            get_dsh_debug,
            // App 层 deepseek presence 探测：本地 DSH 平台登录态（grant）是否存在
            dsh::has_dsh_platform_grant,
            get_opencode_usage,
            get_copilot_usage,
            copilot::quota::get_copilot_quota,
            copilot::quota::get_copilot_quota_period,
            get_gemini_usage,
            get_opencode_debug,
            get_minimaxcode_usage,
            get_minimaxcode_debug,
            // 主窗口「请求日志」页：本地来源（scope=all 并入远端其他设备）
            // 的请求级明细分页 + 模型筛选清单（async 命令，内部 spawn_blocking）
            request_logs::get_request_logs,
            request_logs::get_task_request_log,
            request_logs::get_request_log_models,
            list_accounts,
            capture_account,
            switch_account,
            remove_account,
            rename_account,
            account_quotas,
            // 应用级设置（主窗口设置页）：自动捕获开关
            get_app_settings,
            set_auto_capture,
            // 币种来源设置（主窗口设置页）：三态 + 生效币种
            get_currency_setting,
            set_currency_mode,
            check_update,
            set_tray_update_ready,
            get_ready_update_version,
            show_notification,
            projects::get_projects,
            projects::get_project_sessions,
            save_share_image,
            agent_theme::get_agent_theme_state,
            agent_theme::install_agent_theme,
            agent_theme::uninstall_agent_theme,
            agent_theme::get_agent_theme_params,
            agent_theme::set_agent_theme_params,
            agent_theme::set_agent_wallpaper,
            agent_theme::list_agent_wallpapers,
            agent_theme::select_agent_wallpaper,
            agent_theme::set_agent_wallpaper_dir,
            agent_theme::restart_target_app,
            agent_theme::restart_zcode,
            pet::get_pet_config,
            pet::set_pet_config,
            session_hud::get_session_hud_config,
            session_hud::set_session_hud_config,
            // 悬浮窗设置面板滑块专用轻量命令（只改一个字段 + 落盘 + 热推）
            session_hud::set_session_hud_font_scale,
            session_hud::set_session_hud_opacity,
            // 悬浮窗内"×"按钮：总开关置 false（停轮询 + 关窗，与设置页同路径）
            session_hud::close_session_hud,
            // 悬浮窗热区拖拽尺寸会话："用户调整中"标志置位/清除 + 结束即时落盘核校
            session_hud::session_hud_resize_begin,
            session_hud::session_hud_resize_end,
            // 主窗口「会话」页：近 N 小时实时会话账本 + 单会话上下文水位序列
            session_inspect::get_live_sessions,
            session_inspect::tools::get_session_tools,
            // HUD 详情卡（独立窗口）：开卡登记锚点 → 卡片页量尺寸后摆窗口
            // 并 show（此时内容仍是隐藏态，不会被看见）→ 播完退出动画再真
            // 隐藏。条窗口全程不动，hover 期间没有任何窗口几何变化
            hud_bar::hud_card_open,
            hud_bar::hud_card_measure,
            hud_bar::hud_card_close,
            hud_bar::hud_card_hide,
            // 首帧补推（页面 listen 就绪后强制数据线程重推一帧，销毁重开/
            // 页面重载不再丢首帧）+ 悬浮守护用的光标/窗口/卡片几何
            hud_bar::hud_bar_pointer_state,
            hud_bar::hud_bar_refresh,
            // 停靠条拖拽：begin 登记抓取点、move 逐帧算落点并贴边换向、
            // end 吸附落盘（前端 16ms 一拍驱动，替代 startDragging 模态）
            hud_bar::hud_bar_drag_begin,
            hud_bar::hud_bar_drag_move,
            hud_bar::hud_bar_drag_end,
            // 停靠条尺寸调整（拖内侧边/两端/角）：begin 登记初始几何、
            // move 逐帧反解 scale/stretch 并改窗口、end 落盘 + 推布局
            hud_bar::hud_bar_resize_begin,
            hud_bar::hud_bar_resize_move,
            hud_bar::hud_bar_resize_end,
            // 布局/尺寸快照 + 面板顶部 HUD 开关（托盘右键菜单之外的第二入口）
            hud_bar::hud_bar_metrics,
            hud_bar::hud_bar_state,
            hud_bar::hud_bar_set_enabled,
            // ===== 灵动岛 HUD =====
            // 窗口/配置：开关、展开收起、首帧额度快照、配置读写、退出
            island::island_state,
            island::island_config,
            island::island_hotkey_registered,
            island::island_set_config,
            island::island_set_enabled,
            island::island_toggle,
            island::island_set_expanded,
            // 液态画布：前端上报主体（岛本体）尺寸（未上报回退 300×54）
            island::island_set_body_size,
            island::island_set_hover_rect,
            // 收起态右键菜单开关：菜单浮在胶囊热区外，打开期间冻结自动穿透
            island::island_set_context_menu_open,
            // 可穿透（WS_EX_TRANSPARENT + 右键/滚轮钩子）/ 右键菜单关闭后恢复
            island::island_set_passthrough,
            island::island_passthrough_restore,
            // 记住上次标签页
            island::island_set_last_tab,
            island::island_drag_begin,
            island::island_drag_step,
            island::island_drag_end,
            island::island_sync_native_glass,
            island::island_backdrop,
            island::island_quota_snapshot,
            island::island_refresh_quota,
            island::island_today_usage,
            island::island_open_path,
            island::island_set_keyboard,
            island::island_quit,
            // 灵动岛设置文档（~/.agenthud/settings.json）：重做后的 14 页设置窗
            // 读写入口；文档与 IslandConfig 重叠字段双向同步，保存走点路径 patch
            island::settings::island_settings_doc,
            island::settings::island_settings_reload,
            island::settings::island_settings_save,
            island::settings::island_settings_reset,
            island::settings::island_settings_import,
            island::settings::island_settings_export,
            island::settings::island_settings_open_file,
            island::settings::island_settings_reveal_file,
            island::settings::island_settings_paths,
            island::settings::island_settings_window_hide,
            island::settings::island_fonts,
            island::settings::island_monitors,
            island::settings::island_hotkey_status,
            // 翻译（DeepSeek 兼容接口）
            island::translate::island_translate,
            island::translate::platforms::island_translation_platforms,
            island::translate::platforms::island_translation_models,
            // 实时字幕（系统声音 / 麦克风 → Silero VAD → 日语 ASR → 流式翻译）；
            // 状态走 zbar://island-live，单条字幕走 zbar://island-live-caption
            island::live::live_status,
            island::live::live_start,
            island::live::live_stop,
            island::live::live_devices,
            island::live::live_download_models,
            island::live::live_cancel_download,
            island::live::live_captions,
            island::live::live_clear_captions,
            // 天气（Open-Meteo）
            island::weather::island_weather,
            island::weather::island_weather_refresh,
            island::weather::island_weather_bind,
            island::weather::island_weather_unbind,
            island::weather::island_weather_add_city,
            island::weather::island_weather_add_city_exact,
            island::weather::island_weather_remove_city,
            island::weather::island_locate,
            island::weather::weather_locate_now,
            // 股票（腾讯财经）
            island::stocks::island_stocks,
            island::stocks::island_stocks_refresh,
            island::stocks::island_stock_search,
            island::stocks::island_stock_minute,
            // 模型用量（本机请求来源聚合）
            island::island_model_usage,
            // 媒体（Windows SMTC）
            island::media::island_media,
            island::media::island_media_cover,
            island::media::island_media_action,
            // 真实音频峰值（收起态音乐律动条；0..1，失败/非 Windows 返回 0）
            island::audio_peak::island_audio_peak,
            // 歌词（网易云公开接口）
            island::lyrics::island_lyrics,
            // 系统（音量/亮度/Wi-Fi/蓝牙）
            island::system::island_system,
            island::system::island_set_volume,
            island::system::island_toggle_mute,
            island::system::island_set_brightness,
            island::system::island_toggle_radio,
            island::system::island_open_system_settings,
            island::clash::island_clash_status,
            island::clash::island_clash_open,
            island::clash::island_clash_set,
            island::clash::island_clash_set_mode,
            // 剪贴板
            island::clipboard::island_clipboard,
            island::clipboard::island_clipboard_thumbnail,
            island::clipboard::island_clipboard_ocr,
            island::clipboard::island_clipboard_search,
            island::clipboard::island_clipboard_copy,
            island::clipboard::island_clipboard_clear,
            // 剪贴板增强：钉住 / 删除 / 条数上限
            island::clipboard::island_clipboard_pin,
            island::clipboard::island_clipboard_delete,
            island::clipboard::island_clipboard_set_limit,
            island::clipboard::island_clipboard_limit,
            // 提示词片段库（~/.agenthud/snippets.json，纯本机）
            snippets::list_snippets,
            snippets::save_snippet,
            snippets::delete_snippet,
            // 消息（Windows 通知数据库 + 飞书 / 钉钉通知浮窗）
            island::notify::island_notify,
            island::notify::island_notify_mark_read,
            // 按模块（kind）清未读 / 读取模块开关快照（消息页磁贴）
            island::notify::island_notify_mark_read_kind,
            island::notify::island_notify_modules,
            island::notify::island_notify_clear,
            island::notify::island_notify_open,
            island::notify::island_notify_open_settings,
            // 桌面消息玻璃浮窗（label notify-popup，独立透明置顶小窗）：
            // 页面就绪握手（交出冷启动期间攒下的第一批）/ 按堆叠尺寸重新定位
            // 并显示 / 清空后隐藏。出卡本身由 zbar://notify-popup-show 事件推。
            island::popup::notify_popup_ready,
            island::popup::notify_popup_resize,
            island::popup::notify_popup_hide,
            // 截图工作台
            island::screenshot::shot_monitors,
            island::screenshot::shot_windows,
            island::screenshot::shot_settings,
            island::screenshot::shot_set_settings,
            island::screenshot::shot_start,
            island::screenshot::shot_edit_file,
            island::screenshot::shot_session,
            island::screenshot::shot_session_image,
            island::screenshot::shot_cursor_screen,
            island::screenshot::shot_activate_screen,
            island::screenshot::shot_prewarm,
            island::screenshot::shot_ready,
            island::screenshot::shot_mark_painted,
            island::screenshot::shot_close,
            island::screenshot::shot_scroll,
            island::screenshot::shot_record_start,
            island::screenshot::shot_record_state,
            island::screenshot::shot_record_stop,
            island::screenshot::shot_record_audio_devices,
            island::screenshot::shot_record_ffmpeg_status,
            island::screenshot::shot_record_ensure_ffmpeg,
            island::screenshot::shot_record_preview,
            island::screenshot::shot_record_src,
            island::screenshot::shot_record_media,
            island::screenshot::shot_record_export,
            island::screenshot::shot_record_gif_fps,
            island::screenshot::shot_record_close,
            island::screenshot::shot_record_cancel,
            island::screenshot::shot_save,
            island::screenshot::shot_save_as,
            island::screenshot::shot_copy,
            island::screenshot::shot_copy_bitmap,
            island::screenshot::shot_copy_text,
            island::screenshot::shot_history,
            island::screenshot::shot_delete,
            island::screenshot::shot_open,
            island::screenshot::shot_open_folder,
            island::screenshot::shot_pin,
            island::screenshot::shot_pin_file,
            island::screenshot::shot_pin_data,
            island::screenshot::shot_pin_close,
            island::screenshot::shot_copy_file,
            island::screenshot::shot_ocr,
            island::screenshot::shot_ocr_pixels,
            island::screenshot::shot_qr,
            // 主窗口（Dashboard）：托盘菜单与悬浮窗统计页按钮共用的打开入口
            main_window::open_main_window,
            // 灵动岛设置独立窗口：岛展开面板齿轮的打开入口（首开懒创建、
            // 关闭=隐藏；建窗铁律与主窗口同源，见 island_settings_window.rs）
            island_settings_window::open_island_settings_window,
            // 冷建跳页补发：DashboardApp 挂载完成后取走建窗时暂存的跳页
            // 意图（关闭即销毁后 emit 可能赶在监听注册前被丢弃，见
            // main_window.rs 的 PENDING_PAGE）
            main_window::take_pending_dashboard_page,
            // 自定义托盘右键菜单（macOS/Windows）：轻量状态快照（文件读）+
            // 用量页汇总/趋势一次取数（async + spawn_blocking）+ 菜单项
            // 动作分发（同步命令 = 主线程执行，open-main/hud-toggle 的
            // 建窗铁律要求）
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            tray_menu::tray_menu_state,
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            tray_menu::tray_menu_usage,
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            tray_menu::tray_menu_usage_devices,
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            tray_menu::tray_menu_action,
            model_speed::get_model_speed,
            pets::import_pet,
            pets::list_custom_pets,
            pets::delete_custom_pet,
            pets::get_custom_pet_asset,
            provider_credentials::list_provider_credentials,
            provider_credentials::add_provider_credentials,
            provider_credentials::update_provider_credential,
            provider_credentials::remove_provider_credentials,
            provider_credentials::reset_provider_credentials,
            provider_credentials::record_credential_check,
            provider_credentials::has_provider_credentials,
            provider_quota::get_provider_quota,
            // 主窗口「凭证与账号管理」页区块二：各源本地凭证静态概览（只读）
            credential_overview::fetch_credential_overview,
            kimi_oauth::start_kimi_device_auth,
            kimi_oauth::poll_kimi_device_auth,
            kimi_oauth::cancel_kimi_device_auth,
            // 「Agent 与 Skill」页（agent_assets，工作包 A）：本地发现/检查/打包 +
            // 自托管服务端资源库（列表/上传/更新/删除/版本/下载）。
            agent_assets::agent_assets_capabilities,
            agent_assets::agent_assets_server_status,
            agent_assets::agent_assets_discover,
            agent_assets::agent_assets_inspect,
            agent_assets::agent_assets_plan_export,
            agent_assets::agent_assets_pack,
            agent_assets::agent_assets_list_remote,
            agent_assets::agent_assets_upload,
            agent_assets::agent_assets_update_remote,
            agent_assets::agent_assets_delete_remote,
            agent_assets::agent_assets_list_revisions,
            agent_assets::agent_assets_fetch_bundle,
            agent_assets::agent_assets_export_to_disk,
            agent_assets::agent_assets_install,
            agent_assets::agent_assets_import_files,
            // 会议录音（工具箱第 5 子页）：cpal 采集 → 本机 WAV + JSON 侧车，
            // 不依赖 ffmpeg；转写明确不做（前端置灰占位）
            island::meeting::meeting_devices,
            island::meeting::meeting_start,
            island::meeting::meeting_pause,
            island::meeting::meeting_resume,
            island::meeting::meeting_stop,
            island::meeting::meeting_add_mark,
            island::meeting::meeting_state,
            island::meeting::meeting_list,
            island::meeting::meeting_delete,
            island::meeting::meeting_rename,
            island::meeting::meeting_open_folder,
            island::meeting::meeting_privacy,
            island::meeting::meeting_confirm_privacy,
            // 播放（asset 协议放行 wav）与「自动音量」设置
            island::meeting::meeting_audio,
            island::meeting::meeting_settings,
            island::meeting::meeting_set_auto_gain
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = &event {
                main_window::open_main_window_from_tray(_app, None);
            }
            if let tauri::RunEvent::Exit = event {
                // 退出时恢复恒等渐变，避免屏幕停留在暗的软件调光状态
                crate::island::system::restore_gamma();
            }
        });
}

#[cfg(all(test, unix))]
mod cli_usage_only_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_usage_only_skips_quota_even_with_codex_modes() {
        let request: CliUsageRequest = serde_json::from_value(serde_json::json!({
            "from_ms": 10, "to_ms": 20, "bucket": "day", "with_modes": true, "usage_only": true
        })).unwrap();
        assert!(request.with_modes);
        assert_eq!((request.from_ms, request.to_ms), (10, 20));
        assert_eq!(request.bucket, "day");
        let task: Option<()> = request.start_quota(|| panic!("unexpected quota request"));
        assert!(task.is_none());
    }

    #[test]
    fn cli_usage_only_preserves_legacy_and_explicit_live_requests() {
        let mut payload = serde_json::json!({"from_ms": 1, "to_ms": 2, "bucket": "hour"});
        for _ in 0..2 {
            let request: CliUsageRequest = serde_json::from_value(payload.clone()).unwrap();
            assert!(!request.with_modes);
            assert_eq!(request.start_quota(|| 42), Some(42));
            payload["usage_only"] = serde_json::json!(false);
        }
        payload["usage_only"] = serde_json::json!("true");
        assert!(serde_json::from_value::<CliUsageRequest>(payload).is_err());
    }

    #[test]
    fn codex_quota_without_logs_requires_live_confirmation() {
        let build = |limits| codex_snapshot(db::Stats::default(), vec![], vec![], true, limits);
        let mut limits = codex::CodexRateLimits {
            thirty_day_pct: Some(0.0), ..Default::default()
        };
        assert!(build(None).is_err());
        assert!(build(Some(limits.clone())).is_err());
        limits.login_period = Some("active".into());
        let snapshot = build(Some(limits)).unwrap();
        assert!(snapshot.no_local_logs && snapshot.trend.is_empty() && snapshot.mode_usage.is_empty());
        assert_eq!(snapshot.rate_limits.unwrap().thirty_day_pct, Some(0.0));
    }

    #[test]
    fn kimi_quota_without_logs_requires_a_confirmed_current_login() {
        let snapshot = |missing_dir, login: Option<&str>, current: Option<&str>| {
            let limits = kimi::KimiRateLimits {
                login_period: login.map(str::to_owned),
                monthly_pct: Some(0.0),
                ..Default::default()
            };
            kimi_snapshot(
                db::Stats::default(), vec![], missing_dir,
                Ok((Some(limits), false)), current.map(str::to_owned),
            )
        };
        for missing in [true, false] {
            let live = snapshot(missing, Some("a"), Some("a")).unwrap();
            assert!(live.no_local_logs && live.trend.is_empty());
            assert_eq!(live.rate_limits.unwrap().monthly_pct, Some(0.0));
        }
        assert!(snapshot(true, None, None).is_err());
        assert!(snapshot(true, Some("a"), Some("b")).is_err());
        let stale = snapshot(false, Some("a"), Some("b")).unwrap();
        assert!(stale.rate_limits.is_none() && stale.rate_limits_error.is_some());
        assert!(kimi_snapshot(db::Stats::default(), vec![], true, Err("offline".into()), None).is_err());
    }

    #[test]
    fn claude_quota_without_logs_keeps_only_confirmed_live_readings() {
        let req = CliUsageRequest {
            from_ms: 10, to_ms: 20, bucket: "hour".into(), with_modes: false, usage_only: false,
        };
        let limits = claude::parse_usage_response(
            r#"{"seven_day_sonnet":{"utilization":0},"seven_day":{"utilization":42}}"#,
        ).unwrap();
        let snapshot = claude_quota_only(&req, Ok((Some(limits), false))).unwrap();
        assert!(snapshot.no_local_logs);
        assert_eq!(snapshot.rate_limits.unwrap().secondary_pct, Some(42.));
        assert!(snapshot.trend.is_empty() && snapshot.stats.by_model.is_empty());
        assert_eq!((snapshot.stats.from_ms, snapshot.stats.to_ms), (10, 20));
        assert!(claude_quota_only(&req, Ok((None, true))).is_err());
        assert!(claude_quota_only(&req, Err(claude::ClaudeUsageFailure::TokenRejected)).is_err());
    }

    fn info(provider: &str, model: &str) -> db::ModelInfo {
        db::ModelInfo {
            provider_id: provider.to_string(),
            model_id: model.to_string(),
        }
    }

    /// cost_for 的候选查找：第三方 CLI 落盘的「provider 配置名/模型名」
    /// （Kimi Code + 智谱实测为 zhipuai-coding-plan/glm-5.3-flash）要能对上用户
    /// 按裸模型名配置的价格；模型名自身带 "/" 时原始 id 优先，不被截断形态抢走。
    #[test]
    fn cost_normalizes_source_cache_columns_and_charges_cache_writes() {
        struct Usage { input: i64 }
        impl Billable for Usage {
            fn model_id(&self) -> &str { "m" }
            fn input_tokens(&self) -> i64 { self.input }
            fn output_tokens(&self) -> i64 { 20 }
            fn cache_read_tokens(&self) -> i64 { 900 }
            fn cache_write_tokens(&self) -> i64 { 50 }
            fn total_tokens(&self) -> i64 { 1070 }
        }
        let prices = BTreeMap::from([("m".into(), ModelPrice { input: 2.0, output: 10.0,
            cache_read: 0.2, cache_write: Some(2.5) })]);
        let separate = cost_for_source(&Usage { input: 100 }, &prices, "claude");
        let included = cost_for_source(&Usage { input: 1050 }, &prices, "zcode");
        assert!((separate - 705.0 / 1_000_000.0).abs() < 1e-12);
        assert!((separate - included).abs() < 1e-12);
        assert!((cost_for_source(&Usage { input: 100 }, &prices, "kimi") - included).abs() < 1e-12);
    }

    #[test]
    fn cost_for_matches_provider_prefixed_model_id() {
        struct Row {
            model: String,
            input: i64,
            output: i64,
            cache_read: i64,
        }
        impl Billable for Row {
            fn model_id(&self) -> &str {
                &self.model
            }
            fn input_tokens(&self) -> i64 {
                self.input
            }
            fn output_tokens(&self) -> i64 {
                self.output
            }
            fn cache_read_tokens(&self) -> i64 {
                self.cache_read
            }
        }
        let row = |m: &str| Row {
            model: m.to_string(),
            input: 1_000_000,
            output: 1_000_000,
            cache_read: 0,
        };
        let map = BTreeMap::from([
            (
                "GLM-5.3-Flash".to_string(),
                ModelPrice {
                    input: 0.3,
                    output: 1.2,
                    cache_read: 0.03,
                    cache_write: None,
                },
            ),
            (
                "ox-alpha".to_string(),
                ModelPrice {
                    input: 9.0,
                    output: 9.0,
                    cache_read: 9.0,
                    cache_write: None,
                },
            ),
            (
                "stealth/ox-alpha".to_string(),
                ModelPrice {
                    input: 1.0,
                    output: 2.0,
                    cache_read: 0.1,
                    cache_write: None,
                },
            ),
        ]);
        // 带 provider 前缀 → 回退按裸模型名计价：1M×0.3 + 1M×1.2 = 1.5
        let got = cost_for(&row("zhipuai-coding-plan/glm-5.3-flash"), &map);
        assert!((got - 1.5).abs() < 1e-9, "带前缀未对上裸模型名价格: {got}");
        // 名字自带 "/" → 命中自身精确价格（1.0 + 2.0），而非 ox-alpha 的 9+9
        let got = cost_for(&row("stealth/ox-alpha"), &map);
        assert!((got - 3.0).abs() < 1e-9, "被截断形态抢走了价格: {got}");
        // 无前缀的既有行为不变（大小写/点号归一兜底）
        let got = cost_for(&row("glm-5.3-FLASH"), &map);
        assert!((got - 1.5).abs() < 1e-9, "既有归一口径被改坏: {got}");
        // 完全未配价 → 0（不因候选而误命中）
        assert_eq!(cost_for(&row("unknown/nothing"), &map), 0.0);
    }

    /// 多来源模型清单合并：跨来源同名去重、不同来源同名保留、按 model_id 排序
    #[test]
    fn merge_model_lists_dedupes_and_sorts() {
        let zcode = vec![info("zai", "glm-4.6"), info("zai", "glm-4.5-air")];
        let codex = vec![info("codex", "gpt-5.6-sol")];
        // 远端含本地已有的（同 provider+model → 去重）与本地没有的（保留）
        let remote = vec![info("zai", "glm-4.6"), info("claude", "claude-sonnet-4-5")];

        let merged = merge_model_lists(vec![zcode, codex, remote]);

        let ids: Vec<&str> = merged.iter().map(|m| m.model_id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["claude-sonnet-4-5", "glm-4.5-air", "glm-4.6", "gpt-5.6-sol"],
            "按 model_id 排序且无重复"
        );
        // 同名不同来源不去重（cost_for 按模型 id 计价，表单按 model_id 再去重展示）
        assert_eq!(merged.len(), 4);
    }

    /// ZCode 本地库缺失/打开失败时按空列表降级，不阻断价格清单与更新检查
    #[test]
    fn zcode_models_missing_db_degrades_to_empty() {
        assert!(
            zcode_models_or_empty(Err("未找到 ZCode 数据库".into())).is_empty(),
            "ZCode 库缺失应降级为空列表"
        );
        let kept = zcode_models_or_empty(Ok(vec![info("zai", "glm-4.6")]));
        assert_eq!(kept.len(), 1, "正常读取结果原样保留");
        assert_eq!(kept[0].model_id, "glm-4.6");
    }

    const HOUR_MS: i64 = 3_600_000;

    fn remote_bucket(
        label: impl Into<String>,
        tokens: i64,
        requests: i64,
        input_tokens: i64,
        output_tokens: i64,
        cache_tokens: i64,
    ) -> sync::RemoteTrendBucket {
        sync::RemoteTrendBucket {
            codex_modes: Default::default(),
            label: label.into(),
            by_model: vec![sync::RemoteTrendBucketModel {
                source: "zcode".into(),
                model_id: "glm-4.6".into(),
                provider_id: "zai".into(),
                requests,
                input_tokens,
                output_tokens,
                cache_read_tokens: cache_tokens,
                cache_write_tokens: None,
                total_tokens: tokens,
            }],
            total_tokens: tokens,
            requests,
        }
    }

    fn hud_token_sync_config(enabled: bool, token: &str, device_id: &str) -> sync::SyncConfig {
        sync::SyncConfig {
            enabled,
            device_token: token.into(),
            device_id: device_id.into(),
            ..Default::default()
        }
    }

    fn hud_token_usage(
        total_tokens: i64,
        requests: i64,
        trend: Vec<sync::RemoteTrendBucket>,
    ) -> sync::RemoteUsage {
        sync::RemoteUsage {
            from_ms: 0,
            to_ms: 0,
            overall: sync::RemoteOverall {
                requests,
                total_tokens,
                ..Default::default()
            },
            by_model: vec![],
            trend,
            codex_modes: None,
        }
    }

    fn hud_token_records(total_tokens: i64, requests: i64) -> sync::RemoteUsageRecords {
        sync::RemoteUsageRecords {
            by_model: vec![sync::RemoteUsageModelGroup {
                source: "zcode".into(),
                model_id: "glm-4.6".into(),
                provider_id: "zai".into(),
                requests,
                input_tokens: 0,
                output_tokens: 0,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
                total_tokens,
            }],
            ..Default::default()
        }
    }

    /// HUD Token 的今日起点复用共享本地日界线，滚动 24h 严格是 now-24h。
    #[test]
    fn hud_token_ranges_use_shared_local_day_and_rolling_window() {
        use chrono::TimeZone as _;
        let now = 1_730_653_200_000;
        let (today_start, day_start) = hud_token_ranges(now);
        assert_eq!(today_start, crate::today_usage::local_day_start(now));
        assert_eq!(day_start, now - 86_400_000);
        assert!(today_start <= now);
        let local = chrono::Local.timestamp_millis_opt(now).single().unwrap();
        let start = chrono::Local.timestamp_millis_opt(today_start).single().unwrap();
        assert_eq!(start.date_naive(), local.date_naive());
    }

    /// 禁用、无凭证、空/纯空白本机 ID 都不发任何远端请求。
    #[test]
    fn hud_token_remote_gate_skips_unusable_sync_config() {
        let now = 1_700_000_000_000;
        let today_start = crate::today_usage::local_day_start(now);
        let cases = [
            hud_token_sync_config(false, "token", "dev-1"),
            hud_token_sync_config(true, "", "dev-1"),
            hud_token_sync_config(true, "token", ""),
            hud_token_sync_config(true, "token", " \t\n "),
        ];
        for cfg in cases {
            let result = fetch_hud_remote_tokens_with(
                "zai",
                today_start,
                now,
                || Ok(cfg),
                |_, _| -> Result<sync::RemoteUsage, String> {
                    panic!("usage should not be requested")
                },
                |_, _| -> Result<sync::RemoteUsageRecords, String> {
                    panic!("records should not be requested")
                },
            );
            assert!(result.is_none());
        }
    }

    /// 有效配置下三次查询都原样使用同一 exclude_device，并保持来源与汇总口径。
    #[test]
    fn hud_token_remote_queries_share_exclusion_and_source() {
        let now = 1_700_000_000_000;
        let today_start = crate::today_usage::local_day_start(now);
        let cfg = hud_token_sync_config(true, "token", " dev-1 ");
        let usage_requests = std::cell::RefCell::new(Vec::new());
        let records_request = std::cell::RefCell::new(None);
        let seen_configs = std::cell::RefCell::new(Vec::new());
        let day_trend = vec![remote_bucket(now.to_string(), 200, 2, 80, 20, 100)];
        let day = hud_token_usage(200, 2, day_trend.clone());
        let today = hud_token_usage(300, 3, vec![]);
        let records = hud_token_records(5000, 10);
        let remote = fetch_hud_remote_tokens_with(
            "zai",
            today_start,
            now,
            || Ok(cfg),
            |req, used_cfg| {
                seen_configs
                    .borrow_mut()
                    .push(used_cfg as *const sync::SyncConfig as usize);
                usage_requests.borrow_mut().push((
                    req.from_ms,
                    req.to_ms,
                    req.bucket.clone(),
                    req.exclude_device.clone(),
                    req.devices.clone(),
                    req.source.clone(),
                ));
                if req.bucket == "hour" {
                    Ok(day.clone())
                } else {
                    Ok(today.clone())
                }
            },
            |req, used_cfg| {
                seen_configs
                    .borrow_mut()
                    .push(used_cfg as *const sync::SyncConfig as usize);
                *records_request.borrow_mut() = Some(req);
                Ok(records.clone())
            },
        )
        .expect("valid sync config should return remote tokens");

        assert_eq!(
            (
                remote.today_tokens,
                remote.today_requests,
                remote.day_tokens,
                remote.day_requests,
                remote.total_tokens,
                remote.total_requests,
            ),
            (300, 3, 200, 2, 5000, 10)
        );
        assert_eq!(remote.trend.len(), 1);
        assert_eq!(remote.trend[0].label, now.to_string());
        let seen_configs = seen_configs.into_inner();
        assert_eq!(seen_configs.len(), 3);
        assert!(seen_configs.iter().all(|ptr| *ptr == seen_configs[0]));

        let usage_requests = usage_requests.into_inner();
        assert_eq!(usage_requests.len(), 2);
        assert_eq!(
            usage_requests[0],
            (
                now - 86_400_000,
                now,
                "hour".to_string(),
                " dev-1 ".to_string(),
                String::new(),
                "zcode".to_string(),
            )
        );
        assert_eq!(
            usage_requests[1],
            (
                today_start,
                now,
                "day".to_string(),
                " dev-1 ".to_string(),
                String::new(),
                "zcode".to_string(),
            )
        );
        let records_request = records_request
            .into_inner()
            .expect("records query should be issued");
        assert_eq!(records_request.from_ms, 0);
        assert_eq!(records_request.to_ms, now);
        assert_eq!(records_request.source, "zcode");
        assert_eq!(records_request.model_id, "");
        assert_eq!(records_request.exclude_device, " dev-1 ");
        assert_eq!(records_request.devices, "");
        assert_eq!(records_request.limit, 0);
        assert_eq!(records_request.offset, 0);
    }

    /// 任一远端查询失败都整体回退，不返回部分汇总，也不继续请求后续接口。
    #[test]
    fn hud_token_remote_failure_falls_back_without_partial() {
        let now = 1_700_000_000_000;
        let today_start = crate::today_usage::local_day_start(now);
        let cfg = hud_token_sync_config(true, "token", "dev-1");
        let ok_usage = hud_token_usage(1, 1, vec![]);

        let hour_failed = fetch_hud_remote_tokens_with(
            "codex",
            today_start,
            now,
            || Ok(cfg.clone()),
            |req, _| -> Result<sync::RemoteUsage, String> {
                if req.bucket == "hour" {
                    Err("day query failed".into())
                } else {
                    Ok(ok_usage.clone())
                }
            },
            |_, _| -> Result<sync::RemoteUsageRecords, String> {
                panic!("records should not be requested")
            },
        );
        assert!(hour_failed.is_none());

        let today_failed = fetch_hud_remote_tokens_with(
            "codex",
            today_start,
            now,
            || Ok(cfg.clone()),
            |req, _| -> Result<sync::RemoteUsage, String> {
                if req.bucket == "day" {
                    Err("today query failed".into())
                } else {
                    Ok(ok_usage.clone())
                }
            },
            |_, _| -> Result<sync::RemoteUsageRecords, String> {
                panic!("records should not be requested")
            },
        );
        assert!(today_failed.is_none());

        let records_failed = fetch_hud_remote_tokens_with(
            "codex",
            today_start,
            now,
            || Ok(cfg),
            |_, _| Ok(ok_usage.clone()),
            |_, _| -> Result<sync::RemoteUsageRecords, String> {
                Err("records query failed".into())
            },
        );
        assert!(records_failed.is_none());
    }

    /// 远端时间兼容毫秒、秒、UTC 与带偏移 RFC3339；无效/负值/极大值丢弃。
    #[test]
    fn remote_trend_ms_accepts_ms_seconds_and_offset_rfc3339() {
        let ms: i64 = 1_700_000_000_000;
        let utc = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms).unwrap();
        let plus8 = chrono::FixedOffset::east_opt(8 * 3600).unwrap();
        assert_eq!(remote_trend_ms(&ms.to_string()), Some(ms));
        assert_eq!(remote_trend_ms(&(ms / 1000).to_string()), Some(ms));
        assert_eq!(remote_trend_ms(&utc.to_rfc3339()), Some(ms));
        assert_eq!(
            remote_trend_ms(&utc.with_timezone(&plus8).to_rfc3339()),
            Some(ms)
        );
        assert_eq!(remote_trend_ms("not-a-time"), None);
        assert_eq!(remote_trend_ms("-1"), None);
        assert_eq!(remote_trend_ms("9223372036854775807"), None);
        assert_eq!(
            remote_trend_ms("2026-12-16T02:00Z"),
            Some(1_797_386_400_000)
        );
        assert_eq!(
            remote_trend_ms("2026-12-16T10:00:00+0800"),
            Some(1_797_386_400_000)
        );
        assert_eq!(remote_trend_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(remote_trend_ms("0"), None);
        assert_eq!(remote_trend_ms("+1700000000"), None);
        assert_eq!(remote_trend_ms("2026-12-16 02:00:00Z"), None);
        assert_eq!(remote_trend_ms("2026-12-16T02:00:60Z"), None);
    }

    /// HUD 24h 合并兼容严格秒/毫秒和带时区 ISO，并保留按绝对小时分段累加。
    #[test]
    fn merge_remote_trend_accepts_hud_seconds_and_zone_iso_labels() {
        let start = 1_797_386_400_000_i64;
        let to = start + 2 * HOUR_MS;
        let mut buckets = hour_axis(start, to);
        let remote = vec![
            remote_bucket("2026-12-16T02:00Z", 10, 1, 4, 3, 3),
            remote_bucket("2026-12-16T10:00:00+0800", 5, 1, 2, 1, 1),
            remote_bucket("2026-12-16T11:00:00+0800", 20, 2, 8, 6, 4),
            remote_bucket("2026-12-16T12:00:00+0800", 777, 1, 0, 0, 0),
            remote_bucket("2026-12-16 02:00:00Z", 777, 1, 0, 0, 0),
            remote_bucket("2026-12-16T02:00:60Z", 777, 1, 0, 0, 0),
            remote_bucket("+1797386400", 777, 1, 0, 0, 0),
        ];

        merge_remote_trend(&mut buckets, &remote, start, to);

        assert_eq!(buckets.len(), 2);
        assert_eq!(
            (
                buckets[0].tokens,
                buckets[0].requests,
                buckets[0].input_tokens,
                buckets[0].output_tokens,
                buckets[0].cache_tokens,
            ),
            (15, 2, 6, 4, 4)
        );
        assert_eq!(
            (
                buckets[1].tokens,
                buckets[1].requests,
                buckets[1].input_tokens,
                buckets[1].output_tokens,
                buckets[1].cache_tokens,
            ),
            (20, 2, 8, 6, 4)
        );
    }

    /// 远端 24h 桶按绝对小时位置并入：总量、请求和分段逐项相加，轴外跳过。
    #[test]
    fn merge_remote_trend_aligns_by_hour_sum_and_skips_end_boundary() {
        let from = 1_700_000_000_000;
        let start = db::align_bucket_start(from, "hour");
        let to = start + 2 * HOUR_MS;
        let mut buckets = hour_axis(from, to);
        let labels: Vec<String> = buckets.iter().map(|b| b.label.clone()).collect();
        buckets[0].tokens = 10;
        buckets[0].requests = 1;
        buckets[0].input_tokens = 4;
        buckets[0].output_tokens = 3;
        buckets[0].cache_tokens = 3;
        buckets[1].tokens = 100;
        buckets[1].requests = 2;
        buckets[1].input_tokens = 50;
        buckets[1].output_tokens = 20;
        buckets[1].cache_tokens = 30;
        let remote = vec![
            remote_bucket((start + HOUR_MS).to_string(), 100, 2, 40, 10, 50),
            // 恰好等于右端点，属于半开区间之外。
            remote_bucket(to.to_string(), 999, 9, 0, 0, 0),
        ];

        merge_remote_trend(&mut buckets, &remote, from, to);

        assert_eq!(buckets.len(), 2);
        assert_eq!(
            buckets.iter().map(|b| b.label.clone()).collect::<Vec<_>>(),
            labels
        );
        assert_eq!(buckets[0].tokens, 10, "未命中的本地桶保持不变");
        assert_eq!(buckets[1].tokens, 200);
        assert_eq!(buckets[1].requests, 4);
        assert_eq!(buckets[1].input_tokens, 90);
        assert_eq!(buckets[1].output_tokens, 30);
        assert_eq!(buckets[1].cache_tokens, 80);
    }

    /// 首尾不同绝对时间但小时标签相同：必须命中各自位置，不能按字符串找。
    #[test]
    fn merge_remote_trend_matches_same_label_by_absolute_time() {
        let from = 1_700_000_000_000;
        let start = db::align_bucket_start(from, "hour");
        let to = start + 25 * HOUR_MS;
        let mut buckets = hour_axis(from, to);
        for bucket in &mut buckets {
            bucket.label = "14:00".into();
        }
        let remote = vec![
            remote_bucket((start + 24 * HOUR_MS).to_string(), 900, 3, 500, 300, 100),
            remote_bucket((start / 1000).to_string(), 10, 1, 4, 3, 3),
        ];

        merge_remote_trend(&mut buckets, &remote, from, to);

        assert_eq!(buckets.len(), 25);
        assert_eq!(buckets[0].tokens, 10);
        assert_eq!(buckets[0].requests, 1);
        assert_eq!(buckets[24].tokens, 900);
        assert_eq!(buckets[24].requests, 3);
        assert_eq!(buckets[24].input_tokens, 500);
        assert_eq!(buckets[24].output_tokens, 300);
        assert_eq!(buckets[24].cache_tokens, 100);
    }

    /// DST 回拨的连续同标签小时按绝对位置区分；远端乱序与偏移时间也正确。
    #[test]
    fn merge_remote_trend_matches_duplicate_labels_by_absolute_time() {
        let from = 1_700_000_000_000;
        let start = db::align_bucket_start(from, "hour");
        let to = start + 4 * HOUR_MS;
        let mut buckets = hour_axis(from, to);
        buckets[1].label = "01:00".into();
        buckets[2].label = "01:00".into();
        let plus8 = chrono::FixedOffset::east_opt(8 * 3600).unwrap();
        let offset_label = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            start + 2 * HOUR_MS,
        )
        .unwrap()
        .with_timezone(&plus8)
        .to_rfc3339();
        let remote = vec![
            remote_bucket(offset_label, 70, 2, 40, 20, 10),
            remote_bucket((start + HOUR_MS).to_string(), 30, 1, 10, 10, 10),
        ];

        merge_remote_trend(&mut buckets, &remote, from, to);

        assert_eq!(buckets[1].tokens, 30);
        assert_eq!(buckets[2].tokens, 70);
        assert_eq!(buckets[2].input_tokens, 40);
        assert_eq!(buckets[0].tokens, 0);
        assert_eq!(buckets[3].tokens, 0);
    }

    /// 无效、负值、极大值和窗口外时间全部安全跳过。
    #[test]
    fn merge_remote_trend_skips_invalid_negative_extreme_and_out_of_window_times() {
        let from = 1_700_000_000_000;
        let start = db::align_bucket_start(from, "hour");
        let to = start + 2 * HOUR_MS;
        let mut buckets = hour_axis(from, to);
        buckets[0].tokens = 10;
        buckets[1].tokens = 20;
        let remote = vec![
            remote_bucket("not-a-time", 777, 1, 0, 0, 0),
            remote_bucket("-1", 777, 1, 0, 0, 0),
            remote_bucket(i64::MAX.to_string(), 777, 1, 0, 0, 0),
            remote_bucket("1969-12-31T23:59:59Z", 777, 1, 0, 0, 0),
            remote_bucket((start - HOUR_MS).to_string(), 777, 1, 0, 0, 0),
            remote_bucket(to.to_string(), 777, 1, 0, 0, 0),
            remote_bucket(start.to_string(), 5, 1, 3, 1, 1),
        ];

        merge_remote_trend(&mut buckets, &remote, from, to);

        assert_eq!(buckets.len(), 2);
        assert_eq!(buckets[0].tokens, 15);
        assert_eq!(buckets[0].requests, 1);
        assert_eq!(buckets[0].input_tokens, 3);
        assert_eq!(buckets[0].output_tokens, 1);
        assert_eq!(buckets[0].cache_tokens, 1);
        assert_eq!(buckets[1].tokens, 20);
    }

    /// 非整点上界：原始时间等于 to_ms 或晚于它，即使向下对齐到最后一桶也
    /// 必须排除；本地合并和仅远端两条路径一致。
    #[test]
    fn merge_remote_trend_excludes_non_aligned_upper_boundary() {
        let from = 1_700_000_000_000;
        let start = db::align_bucket_start(from, "hour");
        let last_start = start + 2 * HOUR_MS;
        let to = last_start + 30 * 60_000;
        let mut buckets = hour_axis(from, to);
        assert_eq!(buckets.len(), 3);
        let remote = vec![
            remote_bucket(last_start.to_string(), 900, 3, 500, 300, 100),
            remote_bucket(to.to_string(), 777, 1, 0, 0, 0),
            remote_bucket((to + 1).to_string(), 777, 1, 0, 0, 0),
            remote_bucket((to + 60_000).to_string(), 777, 1, 0, 0, 0),
        ];

        merge_remote_trend(&mut buckets, &remote, from, to);

        assert_eq!(
            (
                buckets[2].tokens,
                buckets[2].requests,
                buckets[2].input_tokens,
                buckets[2].output_tokens,
                buckets[2].cache_tokens
            ),
            (900, 3, 500, 300, 100)
        );
        assert_eq!(buckets[0].tokens, 0);
        assert_eq!(buckets[1].tokens, 0);

        let trend = remote_only_trend(from, to, &remote);
        assert_eq!(trend.len(), 3);
        assert_eq!(
            (
                trend[2].tokens,
                trend[2].requests,
                trend[2].input_tokens,
                trend[2].output_tokens,
                trend[2].cache_tokens
            ),
            (900, 3, 500, 300, 100)
        );
        assert_eq!(
            (trend[0].tokens, trend[1].tokens),
            (0, 0)
        );
        assert!(remote_only_trend(
            from,
            to,
            &[
                remote_bucket(to.to_string(), 777, 1, 0, 0, 0),
                remote_bucket((to + 1).to_string(), 777, 1, 0, 0, 0),
            ]
        )
        .is_empty());
    }

    /// 本机为空仅远端时按本地窗口轴铺桶；无窗口内数据保持空态。
    #[test]
    fn remote_trend_only_maps_local_axis_and_segments() {
        let from = 1_700_000_000_000 + 30 * 60_000;
        let start = db::align_bucket_start(from, "hour");
        let to = start + 4 * HOUR_MS;
        let remote = vec![
            remote_bucket((start + 3 * HOUR_MS).to_string(), 900, 3, 500, 300, 100),
            remote_bucket(start.to_string(), 10, 1, 4, 3, 3),
        ];

        let trend = remote_only_trend(from, to, &remote);

        assert_eq!(trend.len(), 4);
        for (index, bucket) in trend.iter().enumerate() {
            assert_eq!(
                bucket.label,
                db::bucket_label(start + index as i64 * HOUR_MS, "hour")
            );
        }
        assert_eq!(
            (
                trend[0].tokens,
                trend[0].requests,
                trend[0].input_tokens,
                trend[0].output_tokens,
                trend[0].cache_tokens
            ),
            (10, 1, 4, 3, 3)
        );
        assert_eq!(
            (
                trend[1].tokens,
                trend[1].requests,
                trend[1].input_tokens,
                trend[1].output_tokens,
                trend[1].cache_tokens
            ),
            (0, 0, 0, 0, 0)
        );
        assert_eq!(
            (
                trend[2].tokens,
                trend[2].requests,
                trend[2].input_tokens,
                trend[2].output_tokens,
                trend[2].cache_tokens
            ),
            (0, 0, 0, 0, 0)
        );
        assert_eq!(
            (
                trend[3].tokens,
                trend[3].requests,
                trend[3].input_tokens,
                trend[3].output_tokens,
                trend[3].cache_tokens
            ),
            (900, 3, 500, 300, 100)
        );
        assert!(remote_only_trend(from, to, &[]).is_empty());
        assert!(remote_only_trend(
            from,
            to,
            &[remote_bucket((start + 4 * HOUR_MS).to_string(), 50, 1, 0, 0, 0)]
        )
        .is_empty());
        assert!(remote_only_trend(
            from,
            to,
            &[remote_bucket(start.to_string(), 0, 0, 0, 0, 0)]
        )
        .is_empty());
    }

    /// 失焦隐藏判定：pin / sticky 在任意组合下都优先放行（永不隐藏）。
    /// 对应面板失焦挂点的既有拦截语义——后台延迟线程的终判必须与之一致。
    #[test]
    fn panel_hide_decision_pin_and_sticky_always_skip() {
        for in_size_move in [false, true] {
            for foreground in [false, true] {
                assert_eq!(
                    decide_panel_hide(in_size_move, foreground, true, false),
                    PanelHideDecision::Skip,
                    "pin 置顶时任何情况都不得隐藏"
                );
                assert_eq!(
                    decide_panel_hide(in_size_move, foreground, false, true),
                    PanelHideDecision::Skip,
                    "sticky 粘滞时任何情况都不得隐藏"
                );
                assert_eq!(
                    decide_panel_hide(in_size_move, foreground, true, true),
                    PanelHideDecision::Skip,
                    "pin + sticky 同时置位时不得隐藏"
                );
            }
        }
    }

    /// 失焦隐藏判定：模态循环期间一律 Wait（本 bug 的核心场景）——
    /// 未置顶 + 顶/左边缘系统缩放循环产生的假失焦，绝不能走向隐藏。
    #[test]
    fn panel_hide_decision_in_size_move_waits() {
        for foreground in [false, true] {
            assert_eq!(
                decide_panel_hide(true, foreground, false, false),
                PanelHideDecision::Wait,
                "用户仍在系统移动/缩放循环中，必须继续等待"
            );
        }
    }

    /// 失焦隐藏判定：模态循环结束后的两种终局——
    /// 仍是前台（假失焦收场）→ Skip；确已切走 → Hide。
    #[test]
    fn panel_hide_decision_after_loop_by_foreground() {
        assert_eq!(
            decide_panel_hide(false, true, false, false),
            PanelHideDecision::Skip,
            "拖拽结束后面板仍是前台（正常收场），不得隐藏"
        );
        assert_eq!(
            decide_panel_hide(false, false, false, false),
            PanelHideDecision::Hide,
            "拖拽结束且用户已切到别的窗口，按原失焦语义隐藏"
        );
    }

    /// 失焦隐藏判定：穷举全部 2^4 组合，保证无遗漏分支且互斥
    ///（Wait/Hide/Skip 恰好覆盖 16 组合中的 2/1/13 种）。
    #[test]
    fn panel_hide_decision_exhaustive_table() {
        let mut wait = 0;
        let mut hide = 0;
        let mut skip = 0;
        for in_size_move in [false, true] {
            for foreground in [false, true] {
                for pinned in [false, true] {
                    for sticky in [false, true] {
                        match decide_panel_hide(in_size_move, foreground, pinned, sticky) {
                            PanelHideDecision::Wait => {
                                wait += 1;
                                assert!(in_size_move && !pinned && !sticky);
                            }
                            PanelHideDecision::Hide => {
                                hide += 1;
                                assert!(!in_size_move && !pinned && !sticky && !foreground);
                            }
                            PanelHideDecision::Skip => skip += 1,
                        }
                    }
                }
            }
        }
        assert_eq!((wait, hide, skip), (2, 1, 13));
    }

    fn cursor_quota_plan() -> cursor::CursorPlanInfo {
        cursor::CursorPlanInfo {
            enabled: Some(true),
            used_cents: Some(500),
            limit_cents: Some(1000),
            remaining_cents: Some(500),
            total_pct: Some(50.0),
            auto_pct: Some(50.0),
            api_pct: Some(50.0),
            weekly: None,
        }
    }

    fn cursor_quota_snapshot(
        login_period: &str,
        day_start: i64,
        auto_daily_pct: f64,
        api_daily_pct: f64,
    ) -> cursor::CursorSnapshot {
        cursor::CursorSnapshot {
            login_period: login_period.into(),
            logged_in: true,
            error: None,
            events_error: None,
            events_incomplete: false,
            account_email: None,
            account_name: None,
            membership_type: Some("pro".into()),
            billing_cycle_start: None,
            billing_cycle_end: Some("2024-12-01T00:00:00Z".into()),
            plan: Some(cursor_quota_plan()),
            on_demand: None,
            personal_budget: None,
            team_pool: None,
            events: None,
            today_quota: Some(cursor::CursorTodayQuota {
                auto_pct: Some(auto_daily_pct),
                api_pct: Some(api_daily_pct),
                day_start,
            }),
            daily: Vec::new(),
            by_model: Vec::new(),
            by_model_daily: Vec::new(),
            current_model: None,
        }
    }

    fn cursor_quota_window(
        key: &str,
        used_pct: f64,
        reset_at: Option<i64>,
    ) -> agent_quota_history::AgentQuotaWindow {
        agent_quota_history::AgentQuotaWindow {
            key: key.into(),
            used_pct,
            reset_at,
        }
    }

    fn cursor_quota_partial_row(
        login_period: &str,
        ts: i64,
        windows: Vec<agent_quota_history::AgentQuotaWindow>,
    ) -> agent_quota_history::AgentQuotaSnapshot {
        agent_quota_history::AgentQuotaSnapshot {
            login_period: Some(login_period.into()),
            source: "cursor".into(),
            ts,
            plan_type: Some("pro".into()),
            windows,
            label: None,
            plan_name: None,
            balance: None,
            message: None,
            grok_monthly: None,
        }
    }

    fn cursor_quota_row(
        login_period: &str,
        ts: i64,
        auto_pct: f64,
        api_pct: f64,
        reset_at: Option<i64>,
    ) -> agent_quota_history::AgentQuotaSnapshot {
        cursor_quota_partial_row(
            login_period,
            ts,
            vec![
                cursor_quota_window("cursor_auto", auto_pct, reset_at),
                cursor_quota_window("cursor_api", api_pct, reset_at),
            ],
        )
    }

    fn cursor_quota_pairs(
        windows: &[agent_quota_history::AgentQuotaWindow],
    ) -> Vec<(&str, f64)> {
        windows
            .iter()
            .map(|window| (window.key.as_str(), window.used_pct))
            .collect()
    }

    /// 回拨日正确日界下，今日 Auto/API 增量两头都保留，且复用当天基线。
    #[test]
    fn cursor_today_quota_history_keeps_baseline_and_increment_windows() {
        let day_start = 1_730_606_400_000;
        let reset_at = parse_iso_ts_ms("2024-12-01T00:00:00Z");
        let snapshot = cursor_quota_snapshot("login-a", day_start, 1.0, 2.0);
        let existing = vec![cursor_quota_row(
            "login-a",
            day_start,
            49.0,
            48.0,
            reset_at,
        )];

        let writes = cursor_today_quota_writes(&snapshot, day_start, &existing).unwrap();

        assert!(writes.baseline.is_empty());
        assert_eq!(writes.current.len(), 2);
        assert_eq!(
            writes
                .current
                .iter()
                .map(|window| (window.key.as_str(), window.used_pct, window.reset_at))
                .collect::<Vec<_>>(),
            vec![
                ("cursor_auto", 50.0, reset_at),
                ("cursor_api", 50.0, reset_at)
            ]
        );
    }

    /// 没有当前登录周期的历史时用当前百分比反推基线，不采用其他登录周期数据。
    #[test]
    fn cursor_today_quota_history_derives_baseline_for_current_login() {
        let day_start = 1_730_606_400_000;
        let reset_at = parse_iso_ts_ms("2024-12-01T00:00:00Z");
        let snapshot = cursor_quota_snapshot("login-a", day_start, 1.0, 2.0);
        let existing = vec![cursor_quota_row(
            "login-b",
            day_start,
            10.0,
            10.0,
            reset_at,
        )];

        let writes = cursor_today_quota_writes(&snapshot, day_start, &existing).unwrap();

        assert_eq!(
            writes
                .baseline
                .iter()
                .map(|window| (window.key.as_str(), window.used_pct))
                .collect::<Vec<_>>(),
            vec![("cursor_auto", 49.0), ("cursor_api", 48.0)]
        );
    }

    /// 昨日算出的今日额度晚到今天才写入时，不得成为今天基线或增量。
    #[test]
    fn cursor_today_quota_history_rejects_yesterday_quota() {
        let day_start = 1_730_606_400_000;
        let snapshot = cursor_quota_snapshot("login-a", day_start - 1, 1.0, 2.0);
        assert!(cursor_today_quota_writes(&snapshot, day_start, &[]).is_none());
    }

    #[test]
    fn cursor_today_quota_history_fills_only_missing_window_in_either_order() {
        let day_start = 1_730_606_400_000;
        let later = day_start + 11 * 3_600_000 + 55 * 60_000;
        let reset_at = parse_iso_ts_ms("2024-12-01T00:00:00Z");
        let snapshot = cursor_quota_snapshot("login-a", day_start, 1.0, 2.0);
        let auto_baseline = cursor_quota_partial_row(
            "login-a",
            day_start,
            vec![cursor_quota_window("cursor_auto", 49.0, reset_at)],
        );
        let auto_current = cursor_quota_partial_row(
            "login-a",
            later,
            vec![cursor_quota_window("cursor_auto", 50.0, reset_at)],
        );
        let api_baseline = cursor_quota_partial_row(
            "login-a",
            day_start,
            vec![cursor_quota_window("cursor_api", 48.0, reset_at)],
        );
        let api_current = cursor_quota_partial_row(
            "login-a",
            later,
            vec![cursor_quota_window("cursor_api", 50.0, reset_at)],
        );

        let auto_first = cursor_today_quota_writes(
            &snapshot,
            day_start,
            &[auto_baseline, auto_current],
        )
        .unwrap();
        assert_eq!(
            cursor_quota_pairs(&auto_first.baseline),
            vec![("cursor_api", 48.0)]
        );
        assert_eq!(
            cursor_quota_pairs(&auto_first.current),
            vec![("cursor_auto", 50.0), ("cursor_api", 50.0)]
        );

        let api_first = cursor_today_quota_writes(
            &snapshot,
            day_start,
            &[api_baseline, api_current],
        )
        .unwrap();
        assert_eq!(
            cursor_quota_pairs(&api_first.baseline),
            vec![("cursor_auto", 49.0)]
        );
        assert_eq!(
            cursor_quota_pairs(&api_first.current),
            vec![("cursor_auto", 50.0), ("cursor_api", 50.0)]
        );
    }

    #[test]
    fn cursor_today_quota_history_repeat_does_not_rebaseline_or_drift() {
        let day_start = 1_730_606_400_000;
        let later = day_start + 11 * 3_600_000 + 55 * 60_000;
        let reset_at = parse_iso_ts_ms("2024-12-01T00:00:00Z");
        let snapshot = cursor_quota_snapshot("login-a", day_start, 1.0, 2.0);
        let mut existing = vec![
            cursor_quota_partial_row(
                "login-a",
                day_start,
                vec![cursor_quota_window("cursor_auto", 49.0, reset_at)],
            ),
            cursor_quota_partial_row(
                "login-a",
                later,
                vec![cursor_quota_window("cursor_auto", 50.0, reset_at)],
            ),
        ];

        let first = cursor_today_quota_writes(&snapshot, day_start, &existing).unwrap();
        assert_eq!(
            cursor_quota_pairs(&first.baseline),
            vec![("cursor_api", 48.0)]
        );
        existing.push(cursor_quota_partial_row(
            "login-a",
            day_start,
            first.baseline,
        ));
        existing.push(cursor_quota_partial_row(
            "login-a",
            later,
            first.current,
        ));

        let second = cursor_today_quota_writes(&snapshot, day_start, &existing).unwrap();
        assert!(second.baseline.is_empty());
        assert_eq!(
            cursor_quota_pairs(&second.current),
            vec![("cursor_auto", 50.0), ("cursor_api", 50.0)]
        );

        existing.push(cursor_quota_row(
            "login-a",
            later + 60_000,
            50.0,
            50.0,
            reset_at,
        ));
        let third = cursor_today_quota_writes(&snapshot, day_start, &existing).unwrap();
        assert!(third.baseline.is_empty());
        assert_eq!(
            cursor_quota_pairs(&third.current),
            vec![("cursor_auto", 50.0), ("cursor_api", 50.0)]
        );
    }

    #[test]
    fn cursor_today_quota_history_same_second_baseline_is_per_window() {
        let day_start = 1_730_606_400_000;
        let reset_at = parse_iso_ts_ms("2024-12-01T00:00:00Z");
        let snapshot = cursor_quota_snapshot("login-a", day_start, 1.0, 2.0);
        let existing = vec![cursor_quota_partial_row(
            "login-a",
            day_start + 900,
            vec![cursor_quota_window("cursor_auto", 49.0, reset_at)],
        )];

        let writes = cursor_today_quota_writes(&snapshot, day_start, &existing).unwrap();

        assert_eq!(
            cursor_quota_pairs(&writes.baseline),
            vec![("cursor_api", 48.0)]
        );
        assert_eq!(
            cursor_quota_pairs(&writes.current),
            vec![("cursor_auto", 50.0), ("cursor_api", 50.0)]
        );
    }

    #[test]
    fn cursor_today_quota_history_isolates_source_login_reset_and_day() {
        let day_start = 1_730_606_400_000;
        let reset_at = parse_iso_ts_ms("2024-12-01T00:00:00Z");
        let other_reset = reset_at.map(|ts| ts + 86_400_000);
        let snapshot = cursor_quota_snapshot("login-a", day_start, 1.0, 2.0);
        let mut other_source = cursor_quota_row("login-a", day_start, 10.0, 10.0, reset_at);
        other_source.source = "codex".into();
        let existing = vec![
            cursor_quota_row("login-b", day_start, 10.0, 10.0, reset_at),
            cursor_quota_row("login-a", day_start, 10.0, 10.0, other_reset),
            other_source,
            cursor_quota_row("login-a", day_start - 1, 10.0, 10.0, reset_at),
        ];

        let writes = cursor_today_quota_writes(&snapshot, day_start, &existing).unwrap();

        assert_eq!(
            cursor_quota_pairs(&writes.baseline),
            vec![("cursor_auto", 49.0), ("cursor_api", 48.0)]
        );
        assert_eq!(
            cursor_quota_pairs(&writes.current),
            vec![("cursor_auto", 50.0), ("cursor_api", 50.0)]
        );
    }
}
