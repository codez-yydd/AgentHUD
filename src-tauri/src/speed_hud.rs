//! 桌面速度悬浮窗（Speed HUD）：配置、窗口生命周期、本地 Agent Speed 角色包只读发现与
//! 即时的输出速度快照。
//!
//! 组成：
//! 1. `SpeedHudConfig`（`~/.agenthud/speed_hud.json`）：总开关 `enabled`、形态 `mode`
//!    （`dashboard` 速度仪表盘 / `character` 角色）、手选固定 `pin`（`None` = 跟随最快模型）、
//!    `extraDirs`（用户可选的角色包目录）、`customImage`（可选本地自选图）、
//!    `clickThrough`（鼠标穿透）、`pos`（拖动后持久化的逻辑坐标）。
//! 2. 透明悬浮窗（label `speed-hud`，入口 `speed-hud.html`）：transparent + 无边框 + 置顶 +
//!    不抢焦点 + skipTaskbar，拖动经前端 `data-tauri-drag-region`，位置由 `Moved` 事件节流落盘。
//!    鼠标穿透通过 `set_ignore_cursor_events` 原生生效。老窗口（panel/pet/island/...）不受影响。
//! 3. 独立角色库和用户自选目录。下载与校验见 library。
//! 4. 实时快照 `get_speed_hud_snapshot`：每次只查各导入库最近一段有界的 `model_usage` 行
//!    （从不过全量历史、不发网络请求），把每行折算为「生成区间 + 输出 token」样本，再按
//!    近 `LIVE_WINDOW_MS`（3 秒）窗口做并发重叠聚合：
//!      - 行贡献 = 该行输出 token × (与窗口的重叠时长 / 行的生成时长) ÷ 窗口秒数；
//!      - 同一模型多条并发流相加，不同 session 去重计数活跃数；
//!      - 按请求起点到用量事件计算，包含首字延迟，短于 500 ms 的请求按 500 ms 计；
//!      - 活跃日志补齐未入库的回复，并在生成中按会话、模型、来源依次查找测速参考。
//!      - 窗口内没有重叠样本时 `totalTps = 0`、`models = []`，即空闲归零。
//!    今日用量复用 `today_usage::totals()`，额度复用 `hud_bar::latest_usage()`。
//! 5. network 仅在用户启用实时同步后运行，上传本机快照，读取时才合并远端。

pub mod library;
pub mod catalog;
mod activity;
mod live;
mod network;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, WebviewUrl,
    WebviewWindowBuilder,
};

use crate::webview_args::MergedRendererBuilder;

// ============================================================
// 常量
// ============================================================

/// 速度悬浮窗 label（与 capabilities/speed-hud.json、前端事件目标一致）。
pub const SPEED_HUD_WINDOW_LABEL: &str = "speed-hud";
/// 配置热更新事件（payload = SpeedHudConfig）。
pub const SPEED_HUD_CONFIG_EVENT: &str = "zbar://speed-hud-config";

/// 悬浮窗设计稿逻辑尺寸（CSS 像素）：左右各一列玻璃卡，中间留给仪表盘 / 立绘。
/// 实际建窗尺寸 = 设计稿 × `zoom`（用户缩放，默认 0.7）再乘小屏自适应系数
/// （见 `window_scale_for_monitor`）。默认约 462×420 逻辑像素，紧凑贴内容、不铺满屏幕；
/// 前端按 `window.innerWidth / SPEED_HUD_WIDTH` 等比缩放设计稿。
pub const SPEED_HUD_WIDTH: f64 = 660.0;
pub const SPEED_HUD_HEIGHT: f64 = 600.0;
/// 用户缩放（zoom）默认值与可调范围；1.0 = 660×600 设计稿原始大小。
pub const DEFAULT_SPEED_HUD_ZOOM: f64 = 0.7;
pub const MIN_SPEED_HUD_ZOOM: f64 = 0.01;
pub const MAX_SPEED_HUD_ZOOM: f64 = 1.5;
const CONFIG_FILE_NAME: &str = "speed_hud.json";

/// 实时速度聚合窗口（毫秒）：近 3 秒输出速度的并发加权平均。
pub const LIVE_WINDOW_MS: i64 = 3_000;
/// 单次查询回溯下界（毫秒）：只取最近 30 分钟内更新/开始的行，绝不扫全量历史。
pub const LOOKBACK_MS: i64 = 1_800_000;
/// 带状态列的进行中行（running / streaming 等）超过此时长没有更新即视为过期，
/// 不再贡献速度（避免死掉的 running 行让速度永远不归零）。
const IN_FLIGHT_STALE_MS: i64 = 8_000;
/// 最短/最长可信生成窗口（毫秒），与 AgentHUD token_speed 口径一致。
const MIN_SPAN_MS: f64 = 500.0;
const MAX_SPAN_MS: f64 = 900_000.0;
/// 单来源单次快照最多读取行数（防御极端并发把一次轮询拖慢）。
const MAX_ROWS_PER_SOURCE: i64 = 500;
/// 快照缓存 TTL（毫秒）：同一时刻多个消费者（或快速重复 invoke）不重复查库。
const SNAPSHOT_CACHE_TTL_MS: i64 = 250;
/// 慢查询/日志去重时间（毫秒）。
const ERROR_LOG_THROTTLE_MS: i64 = 60_000;

const LIVE_SOURCES: [&str; 8] = [
    "claude",
    "codex",
    "dsh",
    "kimi",
    "opencode",
    "minimaxcode",
    "gemini",
    "copilot",
];

const DEFAULT_ACCENT: &str = "#7c8cff";
const POSE_BANDS: [&str; 5] = ["idle", "cruise", "boost", "overdrive", "redline"];

// ============================================================
// 配置
// ============================================================

/// 速度悬浮窗配置（落盘 `~/.agenthud/speed_hud.json`，原子写）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SpeedHudConfig {
    /// 窗口开关。实时共享可在窗口关闭时独立运行。
    pub enabled: bool,
    /// Explicit opt-in. Publishing also works without a visible HUD.
    pub live_sync: bool,
    pub speed_scope: String,
    pub speed_devices: Vec<String>,
    /// `dashboard`（速度仪表盘）| `character`（角色模式）。
    pub mode: String,
    /// 手选固定：`None` = 自动跟随最快模型；`Some(vendor 或 pack id)` = 固定显示。
    pub pin: Option<String>,
    /// 额外角色包目录（父目录或包目录），只读。
    pub extra_dirs: Vec<String>,
    /// 可选的本地自选角色图片（替代立绘，静态显示 + 速度联动光效）。
    pub custom_image: Option<String>,
    /// 鼠标穿透（原生 set_ignore_cursor_events）；开启后经设置页关闭。
    pub click_through: bool,
    /// 用户缩放：1.0 = 660×600 设计稿原始大小；默认 0.7（约 462×420）。
    /// 小屏还会自动等比缩小到工作区内。
    pub zoom: f64,
    /// 窗口左上角逻辑坐标（拖动后节流持久化）；None = 启动时默认右下角。
    pub pos: Option<(f64, f64)>,
}

impl Default for SpeedHudConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            live_sync: false,
            speed_scope: "all".into(),
            speed_devices: Vec::new(),
            mode: "dashboard".to_string(),
            pin: None,
            extra_dirs: Vec::new(),
            custom_image: None,
            click_through: false,
            zoom: DEFAULT_SPEED_HUD_ZOOM,
            pos: None,
        }
    }
}

impl SpeedHudConfig {
    /// 归一非法/越界值：模式白名单、pin 仅接受 `[a-z0-9-]`、目录去重去空、坐标必须有限。
    pub fn clamped(mut self) -> Self {
        if self.mode != "character" {
            self.mode = "dashboard".to_string();
        }

        if !matches!(self.speed_scope.as_str(), "local" | "all" | "selected") {
            self.speed_scope = "local".into();
        }
        self.speed_devices.retain(|id| !id.is_empty() && id.len() <= 128);
        self.speed_devices.sort();
        self.speed_devices.dedup();
        self.pin = self
            .pin
            .map(|p| p.trim().to_ascii_lowercase())
            .filter(|p| !p.is_empty() && p.len() <= 64 && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        self.extra_dirs = {
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for d in self.extra_dirs.drain(..) {
                let t = d.trim().to_string();
                if t.is_empty() || out.len() >= 16 {
                    continue;
                }
                let key = t.to_ascii_lowercase();
                if seen.insert(key) {
                    out.push(t);
                }
            }
            out
        };
        self.custom_image = self
            .custom_image
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty() && Path::new(p).is_file());
        self.pos = self.pos.and_then(|(x, y)| {
            if x.is_finite() && y.is_finite() {
                Some((x, y))
            } else {
                None
            }
        });
        self.zoom = if self.zoom.is_finite() {
            self.zoom.clamp(MIN_SPEED_HUD_ZOOM, MAX_SPEED_HUD_ZOOM)
        } else {
            DEFAULT_SPEED_HUD_ZOOM
        };
        self
    }
}

/// 配置文件读改写互斥：set_speed_hud_config 与拖动 Moved 落盘可能并发，
/// 用一把锁保证「位置」不会被设置页携带的陈旧 pos 覆盖。
fn config_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn config_path() -> Result<PathBuf, String> {
    Ok(crate::pricing::config_dir()?.join(CONFIG_FILE_NAME))
}

fn read_config_at(path: &Path) -> Option<SpeedHudConfig> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str::<SpeedHudConfig>(&text).ok()
}

fn write_config_at(path: &Path, cfg: &SpeedHudConfig) -> Result<(), String> {
    let json = serde_json::to_string_pretty(cfg).map_err(|e| format!("序列化速度悬浮窗配置失败: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| format!("写入速度悬浮窗配置失败: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("保存速度悬浮窗配置失败: {e}"))
}

/// 读取配置；文件缺失/损坏静默回退默认值（首次使用即默认关闭）。
pub fn load_speed_hud_config() -> SpeedHudConfig {
    let Ok(path) = config_path() else {
        return SpeedHudConfig::default();
    };
    read_config_at(&path).unwrap_or_default().clamped()
}

/// 读取速度悬浮窗配置（设置页 / 悬浮窗初始化）。
#[tauri::command]
pub fn get_speed_hud_config() -> Result<SpeedHudConfig, String> {
    Ok(load_speed_hud_config())
}

/// 保存并即时应用配置（改完即生效）：
/// - 先落盘再动窗口（失败可恢复，Destroyed 幂等）；
/// - 窗口创建/关闭/穿透在主线程序列化执行，命令本身 async 不占主线程；
/// - 已存在窗口时同步推送 `zbar://speed-hud-config` 热更新。
#[tauri::command]
pub async fn set_speed_hud_config(config: SpeedHudConfig, app: AppHandle) -> Result<SpeedHudConfig, String> {
    // 位置只能由窗口 Moved 事件落盘：设置页提交的是它挂载时读到的旧 pos，若直接写回
    // 会覆盖用户刚拖动后的位置。因此这里在锁内保留磁盘上已有的 pos（首次仍为 None）。
    let next = {
        let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        let path = config_path()?;
        let mut next = config.clone().clamped();
        if let Some(existing_pos) = read_config_at(&path).and_then(|c| c.pos) {
            next.pos = Some(existing_pos);
        }
        write_config_at(&path, &next)?;
        next
    };
    network::configure(next.live_sync);
    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    let app_main = app.clone();
    let cfg_main = next.clone();
    app.run_on_main_thread(move || {
        let outcome = apply_config_on_main(&app_main, &cfg_main);
        let _ = tx.send(outcome);
    })
    .map_err(|e| format!("投递速度悬浮窗操作到主线程失败: {e}"))?;
    match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(Ok(())) => Ok(next),
        Ok(Err(e)) => Err(e),
        Err(e) => Err(format!("速度悬浮窗操作超时: {e}")),
    }
}

/// 主线程执行：按配置建窗/关窗并应用穿透；已存在窗口同时推送配置。
fn apply_config_on_main(app: &AppHandle, cfg: &SpeedHudConfig) -> Result<(), String> {
    if !cfg.enabled {
        if let Some(win) = app.get_webview_window(SPEED_HUD_WINDOW_LABEL) {
            let _ = win.close();
        }
        return Ok(());
    }
    let existed = app.get_webview_window(SPEED_HUD_WINDOW_LABEL).is_some();
    ensure_window(app, cfg)?;
    if let Some(win) = app.get_webview_window(SPEED_HUD_WINDOW_LABEL) {
        // 已存在的窗口：缩放（zoom）变化时同步调整尺寸，并把窗口夹回当前显示器内，
        // 避免放大后越出屏幕。新建窗口已在 ensure_window 里按 zoom 定位。
        if existed {
            resize_on_current_monitor(app, &win, cfg.zoom);
        }
        win.set_ignore_cursor_events(cfg.click_through)
            .map_err(|e| format!("应用速度悬浮窗鼠标穿透失败: {e}"))?;
        let _ = app.emit_to(SPEED_HUD_WINDOW_LABEL, SPEED_HUD_CONFIG_EVENT, cfg);
    }
    Ok(())
}

/// Slider preview runs on the main thread. Never create a window or write
/// settings here. The regular configuration command commits the final value.
#[tauri::command]
pub fn preview_speed_hud_zoom(app: AppHandle, zoom: f64) {
    if let Some(win) = app.get_webview_window(SPEED_HUD_WINDOW_LABEL) {
        resize_on_current_monitor(&app, &win, zoom);
    }
}

fn resize_on_current_monitor(app: &AppHandle, win: &tauri::WebviewWindow, zoom: f64) {
    let mon = win.current_monitor().ok().flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    sync_window_geometry(win, mon.as_ref(), zoom);
}

/// 把已存在窗口调整到「660×600 设计稿 × zoom × 小屏自适应」的尺寸；仅在尺寸确有
/// 变化时才 set_size（避免与拖动/系统缩放产生回声），随后把窗口夹回显示器范围内。
fn sync_window_geometry(win: &tauri::WebviewWindow, mon: Option<&tauri::Monitor>, zoom: f64) {
    let factor = window_scale_for_monitor(mon, zoom);
    let target_w = ((SPEED_HUD_WIDTH * factor) * 2.0).round() / 2.0;
    let target_h = ((SPEED_HUD_HEIGHT * factor) * 2.0).round() / 2.0;
    if !(target_w.is_finite() && target_h.is_finite() && target_w > 0.0 && target_h > 0.0) {
        return;
    }
    let scale = win.scale_factor().unwrap_or(1.0).max(0.1);
    let cur = win
        .inner_size()
        .ok()
        .map(|s| (s.width as f64 / scale, s.height as f64 / scale));
    let need_resize = match cur {
        Some((cw, ch)) => (cw - target_w).abs() > 1.5 || (ch - target_h).abs() > 1.5,
        None => true,
    };
    if !need_resize {
        return;
    }
    let _ = win.set_size(LogicalSize::new(target_w, target_h));
    if let Some(mon) = mon {
        let msf = mon.scale_factor().max(0.1);
        let mon_w = mon.size().width as f64 / msf;
        let mon_h = mon.size().height as f64 / msf;
        if let Ok(p) = win.outer_position() {
            let px = p.x as f64 / scale;
            let py = p.y as f64 / scale;
            let left = mon.position().x as f64 / msf;
            let top = mon.position().y as f64 / msf;
            let nx = px.clamp(left, left + (mon_w - target_w).max(0.0));
            let ny = py.clamp(top, top + (mon_h - target_h).max(0.0));
            if (nx - px).abs() > 1.0 || (ny - py).abs() > 1.0 {
                let _ = win.set_position(LogicalPosition::new(nx, ny));
            }
        }
    }
}

/// 应用启动挂点（setup 主线程）：仅当总开关开启时恢复窗口（关闭时零开销）。
pub fn start_if_enabled(app: &AppHandle) {
    let cfg = load_speed_hud_config();
    network::configure(cfg.live_sync);
    if !cfg.enabled {
        return;
    }
    if let Err(e) = ensure_window(app, &cfg) {
        eprintln!("[agenthud-speed-hud] 恢复速度悬浮窗失败: {e}");
        return;
    }
    if let Some(win) = app.get_webview_window(SPEED_HUD_WINDOW_LABEL) {
        if let Err(e) = win.set_ignore_cursor_events(cfg.click_through) {
            eprintln!("[agenthud-speed-hud] 应用鼠标穿透失败: {e}");
        }
    }
}

/// 最终窗口相对设计稿的缩放 = 用户 zoom（默认 0.7）× 小屏自适应系数。
/// 自适应系数最大 1（绝不因屏幕大而放大），屏幕较小时把「设计稿 × zoom」
/// 等比压到工作区宽 86% / 高 88% 以内，避免窗口越出屏幕。
fn window_scale_for_logical_size(screen_w: f64, screen_h: f64, zoom: f64) -> f64 {
    let w = if screen_w.is_finite() && screen_w > 0.0 { screen_w } else { 1920.0 };
    let h = if screen_h.is_finite() && screen_h > 0.0 { screen_h } else { 1080.0 };
    let z = if zoom.is_finite() { zoom.clamp(MIN_SPEED_HUD_ZOOM, MAX_SPEED_HUD_ZOOM) } else { DEFAULT_SPEED_HUD_ZOOM };
    let fit = ((w * 0.86) / (SPEED_HUD_WIDTH * z)).min((h * 0.88) / (SPEED_HUD_HEIGHT * z)).min(1.0);
    z * fit
}

fn window_scale_for_monitor(mon: Option<&tauri::Monitor>, zoom: f64) -> f64 {
    let z = if zoom.is_finite() { zoom.clamp(MIN_SPEED_HUD_ZOOM, MAX_SPEED_HUD_ZOOM) } else { DEFAULT_SPEED_HUD_ZOOM };
    let Some(mon) = mon else {
        return z;
    };
    let scale = if mon.scale_factor() > 0.0 { mon.scale_factor() } else { 1.0 };
    window_scale_for_logical_size(
        mon.size().width as f64 / scale,
        mon.size().height as f64 / scale,
        z,
    )
}

/// 默认位置：主显示器右下（按实际缩放后尺寸），避开底部任务栏；取不到显示器时 (24, 24)。
fn default_window_position(mon: Option<&tauri::Monitor>, win_w: f64, win_h: f64) -> (f64, f64) {
    let Some(mon) = mon else {
        return (24.0, 24.0);
    };
    let scale = if mon.scale_factor() > 0.0 { mon.scale_factor() } else { 1.0 };
    let w = mon.size().width as f64 / scale;
    let h = mon.size().height as f64 / scale;
    let x = (w - win_w - 28.0).max(12.0);
    let y = (h - win_h - 64.0).max(12.0);
    (x, y)
}

/// 确保 `speed-hud` 窗口存在（透明、无边框、置顶、不抢焦点、不占任务栏）。
/// 已存在时仅返回 Ok（配置推送与穿透由调用方处理）。
fn ensure_window(app: &AppHandle, cfg: &SpeedHudConfig) -> Result<(), String> {
    if app.get_webview_window(SPEED_HUD_WINDOW_LABEL).is_some() {
        return Ok(());
    }
    let mon = app.primary_monitor().ok().flatten();
    let factor = window_scale_for_monitor(mon.as_ref(), cfg.zoom);
    let win_w = (SPEED_HUD_WIDTH * factor * 100.0).round() / 100.0;
    let win_h = (SPEED_HUD_HEIGHT * factor * 100.0).round() / 100.0;
    let (x, y) = cfg.pos.unwrap_or_else(|| default_window_position(mon.as_ref(), win_w, win_h));
    let (px_w, px_h) = ((win_w * 2.0).round() / 2.0, (win_h * 2.0).round() / 2.0);
    let builder = WebviewWindowBuilder::new(
        app,
        SPEED_HUD_WINDOW_LABEL,
        WebviewUrl::App("speed-hud.html".into()),
    )
    .title("AgentHUD Speed")
    .inner_size(px_w, px_h)
    .min_inner_size(1.0, 1.0)
    .position(x, y)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(false)
    // 不抢焦点：不打断用户正在使用的应用；拖动/点击按钮仍由 WebView 处理。
    .focusable(false)
    .focused(false)
    .merged_renderer();

    #[cfg(target_os = "macos")]
    {
        let win = builder.build().map_err(|e| format!("创建速度悬浮窗失败: {e}"))?;
        let _ = win.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
    }
    #[cfg(not(target_os = "macos"))]
    {
        // 与 pet 窗口同款 Windows 钳宽修复：先隐藏建窗、显式 set_size 后显示。
        let win = builder
            .visible(false)
            .build()
            .map_err(|e| format!("创建速度悬浮窗失败: {e}"))?;
        let _ = win.set_size(LogicalSize::new(px_w, px_h));
        let _ = win.show();
    }
    Ok(())
}

// ============================================================
// 位置持久化（Moved 节流落盘）
// ============================================================

static POS_SLOT: OnceLock<Mutex<Option<(f64, f64)>>> = OnceLock::new();
static POS_SAVED_AT: AtomicU64 = AtomicU64::new(0);
const POS_SAVE_THROTTLE_MS: u64 = 800;

fn pos_slot() -> &'static Mutex<Option<(f64, f64)>> {
    POS_SLOT.get_or_init(|| Mutex::new(None))
}

fn persist_pos(pos: (f64, f64)) {
    let Ok(path) = config_path() else {
        return;
    };
    let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut cfg = read_config_at(&path).unwrap_or_default().clamped();
    if cfg.pos == Some(pos) {
        return;
    }
    cfg.pos = Some(pos);
    let _ = write_config_at(&path, &cfg.clamped());
}

/// 窗口 Moved 挂点（lib.rs on_window_event 转发）：物理→逻辑坐标，节流落盘。
pub fn handle_speed_hud_window_moved(win: &tauri::Window, pos: PhysicalPosition<i32>) {
    let scale = win.scale_factor().unwrap_or(1.0);
    if !(scale.is_finite() && scale > 0.0) {
        return;
    }
    let logical = (pos.x as f64 / scale, pos.y as f64 / scale);
    if !(logical.0.is_finite() && logical.1.is_finite()) {
        return;
    }
    if let Ok(mut guard) = pos_slot().lock() {
        *guard = Some(logical);
    }
    let Ok(now) = u64::try_from(chrono::Utc::now().timestamp_millis().max(0)) else {
        return;
    };
    let last = POS_SAVED_AT.load(Ordering::Relaxed);
    if now.saturating_sub(last) < POS_SAVE_THROTTLE_MS {
        return;
    }
    POS_SAVED_AT.store(now, Ordering::Relaxed);
    persist_pos(logical);
}

/// 窗口 Destroyed 挂点：冲刷最终位置；若是用户/系统旁路关闭（配置仍是 enabled），
/// 把总开关复位为 false，避免设置页显示与实况脱节。程序内主动关窗（配置已先写
/// enabled=false）不会触发复位。
pub fn handle_speed_hud_window_destroyed(_app: &AppHandle) {
    let pos = pos_slot().lock().ok().and_then(|g| *g);
    if let Some(p) = pos {
        POS_SAVED_AT.store(
            u64::try_from(chrono::Utc::now().timestamp_millis().max(0)).unwrap_or(0),
            Ordering::Relaxed,
        );
        persist_pos(p);
    }
    let Ok(path) = config_path() else {
        return;
    };
    let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut cfg = read_config_at(&path).unwrap_or_default().clamped();
    if cfg.enabled {
        cfg.enabled = false;
        let _ = write_config_at(&path, &cfg.clamped());
    }
}

// ============================================================
// Agent Speed 角色包只读兼容层
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct CharacterName {
    #[serde(rename = "zh-Hans")]
    pub zh_hans: Option<String>,
    #[serde(rename = "zh-Hant")]
    pub zh_hant: Option<String>,
    pub en: Option<String>,
    pub ja: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct PackManifest {
    format: String,
    version: u32,
    id: String,
    #[serde(rename = "packVersion", default)]
    pack_version: Option<i64>,
    #[serde(default)]
    name: Option<CharacterName>,
    #[serde(default)]
    vendors: Vec<String>,
    #[serde(default)]
    accent: String,
    #[serde(default)]
    motion: Option<serde_json::Value>,
    #[serde(default)]
    artist: Option<serde_json::Value>,
    #[serde(default)]
    license: Option<String>,
    #[serde(default)]
    poses: BTreeMap<String, String>,
    #[serde(default)]
    states: BTreeMap<String, String>,
    #[serde(default)]
    preview: Option<String>,
}

/// 返回给前端的角色包描述（只读扫描结果）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedCharacterPack {
    pub id: String,
    /// 角色包目录（仅信息展示，前端不直接拼文件路径）。
    pub dir: String,
    /// 发现来源：`env` | `agent-speed` | `extra`。
    pub origin: String,
    pub name: CharacterName,
    pub vendors: Vec<String>,
    pub accent: String,
    pub motion: Option<serde_json::Value>,
    pub artist: Option<serde_json::Value>,
    pub license: Option<String>,
    pub pack_version: i64,
    /// 可用的速度档姿势 key（`idle` 必有，其余按档位顺序）。
    pub poses: Vec<String>,
    /// 额外的情绪姿势 key（通过与速度档相同的目录校验）。
    pub states: Vec<String>,
    pub preview_path: Option<String>,
}

struct PackEntry {
    pack: SpeedCharacterPack,
    dir: PathBuf,
    /// pose key → 已验证的 pose 目录（规范路径）。
    pose_dirs: HashMap<String, PathBuf>,
}

fn valid_pack_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn valid_pose_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 32
        && key.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn valid_accent(raw: &str) -> bool {
    let s = raw.trim();
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

/// 相对路径安全拼接：拒绝绝对路径、`..`、空段；canonicalize 后必须仍在包目录内
/// （防符号链接逃逸，等价于上游对包路径的约束）。文件必须存在。
fn safe_relative_join(base: &Path, rel: &str) -> Option<PathBuf> {
    let trimmed = rel.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return None;
    }
    let rel_path = Path::new(trimmed);
    if rel_path.is_absolute() {
        return None;
    }
    if !rel_path
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
    {
        return None;
    }
    let canon_base = fs::canonicalize(base).ok()?;
    let canon = fs::canonicalize(canon_base.join(rel_path)).ok()?;
    if canon.starts_with(&canon_base) {
        Some(canon)
    } else {
        None
    }
}

fn parse_pack_dir(dir: &Path, origin: &str) -> Option<PackEntry> {
    let manifest_path = safe_relative_join(dir, "manifest.json")?;
    if fs::metadata(&manifest_path).ok()?.len() > 2 * 1024 * 1024 {
        return None;
    }
    let text = fs::read_to_string(&manifest_path).ok()?;
    let m: PackManifest = serde_json::from_str(&text).ok()?;
    if m.format != "agent-speed-character-pack" || m.version != 1 || !valid_pack_id(&m.id) {
        return None;
    }
    // poses：每条引用都必须在包内存在 rig.json 与 atlas.png；idle 必须可用。
    let mut pose_dirs: HashMap<String, PathBuf> = HashMap::new();
    for (key, rel) in m.poses.iter().chain(m.states.iter()) {
        if !valid_pose_key(key) {
            continue;
        }
        let Some(pose_dir) = safe_relative_join(dir, rel) else {
            continue;
        };
        if !pose_dir.is_dir() {
            continue;
        }
        let rig_ok = safe_relative_join(&pose_dir, "rig.json").is_some();
        let atlas_ok = safe_relative_join(&pose_dir, "atlas.png").is_some();
        if rig_ok && atlas_ok {
            pose_dirs.entry(key.clone()).or_insert(pose_dir);
        }
    }
    if !m.poses.contains_key("idle") || !pose_dirs.contains_key("idle") {
        return None;
    }
    // 速度档位顺序输出：先固定五档，再补其它已声明的 pose。
    let mut poses: Vec<String> = Vec::new();
    for band in POSE_BANDS {
        if pose_dirs.contains_key(band) {
            poses.push(band.to_string());
        }
    }
    let mut extra: Vec<String> = pose_dirs
        .keys()
        .filter(|k| m.poses.contains_key(*k) && !POSE_BANDS.contains(&k.as_str()))
        .cloned()
        .collect();
    extra.sort();
    poses.extend(extra);

    let mut states: Vec<String> = m.states.keys().filter(|k| pose_dirs.contains_key(*k)).cloned().collect();
    states.sort();

    let preview_path = m
        .preview
        .as_deref()
        .and_then(|p| safe_relative_join(dir, p))
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().to_string());

    let name = m.name.unwrap_or_default();
    let pack = SpeedCharacterPack {
        id: m.id,
        dir: fs::canonicalize(dir)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| dir.to_string_lossy().to_string()),
        origin: origin.to_string(),
        name,
        vendors: m
            .vendors
            .into_iter()
            .map(|v| v.trim().to_ascii_lowercase())
            .filter(|v| !v.is_empty() && v.len() <= 40)
            .collect(),
        accent: if valid_accent(&m.accent) {
            m.accent.trim().to_string()
        } else {
            DEFAULT_ACCENT.to_string()
        },
        motion: m.motion,
        artist: m.artist,
        license: m.license,
        pack_version: m.pack_version.unwrap_or(1),
        poses,
        states,
        preview_path,
    };
    Some(PackEntry {
        pack,
        dir: fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()),
        pose_dirs,
    })
}

/// Explicit user directories take priority. No other application is required.
fn character_roots(cfg: &SpeedHudConfig) -> Vec<(PathBuf, &'static str)> {
    let mut roots: Vec<_> = cfg.extra_dirs.iter().map(|d| (PathBuf::from(d), "extra")).collect();
    if let Ok(root) = library::root() {
        roots.push((root, "agenthud"));
    }
    roots
}

fn scan_pack_roots(roots: &[(PathBuf, &'static str)]) -> Vec<PackEntry> {
    let mut out: Vec<PackEntry> = Vec::new();
    let mut seen_roots = HashSet::new();
    let mut seen_dirs: HashSet<String> = HashSet::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    for (root, origin) in roots {
        let Ok(canon_root) = fs::canonicalize(root) else {
            continue;
        };
        if !seen_roots.insert(canon_root.to_string_lossy().to_ascii_lowercase()) {
            continue;
        }
        let mut candidates: Vec<PathBuf> = Vec::new();
        // 根目录本身即包目录
        if canon_root.join("manifest.json").is_file() {
            candidates.push(canon_root.clone());
        } else if canon_root.is_dir() {
            // 额外目录限制扫描量，官方目录允许动态目录扩展及保留旧版。
            if let Ok(rd) = fs::read_dir(&canon_root) {
                let limit = if *origin == "agenthud" { 512 } else { 96 };
                for entry in rd.flatten().take(limit) {
                    let p = entry.path();
                    if !entry.file_name().to_string_lossy().starts_with(".install-") && p.is_dir() && p.join("manifest.json").is_file() {
                        candidates.push(p);
                    }
                }
            }
        }
        candidates.sort();
        for c in candidates {
            let Some(entry) = parse_pack_dir(&c, origin) else {
                continue;
            };
            let id_key = entry.pack.id.to_ascii_lowercase();
            let dir_key = entry.dir.to_string_lossy().to_ascii_lowercase();
            // 同一包目录被多个根覆盖 / 同 id 多份：先发现的根优先（extra > AgentHUD）。
            if seen_dirs.contains(&dir_key) || !seen_ids.insert(id_key) {
                continue;
            }
            seen_dirs.insert(dir_key);
            out.push(entry);
        }
    }
    out
}

// Remember the selected directory, never the atlas. Revalidate the manifest and
// all relative paths when loading. A settings rescan refreshes this index.
type PackIndex = (Vec<PathBuf>, HashMap<String, (PathBuf, String)>);
static PACK_INDEX: OnceLock<Mutex<PackIndex>> = OnceLock::new();

fn discover_packs(cfg: &SpeedHudConfig) -> Vec<PackEntry> {
    let roots = character_roots(cfg);
    let entries = scan_pack_roots(&roots);
    if let Ok(mut cache) = PACK_INDEX.get_or_init(Default::default).lock() {
        cache.0 = roots.into_iter().map(|(dir, _)| dir).collect();
        cache.1 = entries.iter().map(|entry| {
            (entry.pack.id.clone(), (entry.dir.clone(), entry.pack.origin.clone()))
        }).collect();
    }
    entries
}

fn find_pack(cfg: &SpeedHudConfig, pack_id: &str) -> Option<PackEntry> {
    if !valid_pack_id(pack_id) {
        return None;
    }
    let roots: Vec<_> = character_roots(cfg).into_iter().map(|(dir, _)| dir).collect();
    let cached = PACK_INDEX.get_or_init(Default::default).lock().ok().and_then(|cache| {
        if cache.0 == roots { cache.1.get(pack_id).cloned() } else { None }
    });
    if let Some((dir, origin)) = cached {
        if let Some(entry) = parse_pack_dir(&dir, &origin).filter(|e| e.pack.id == pack_id) {
            return Some(entry);
        }
    }
    discover_packs(cfg).into_iter().find(|p| p.pack.id == pack_id)
}

/// 列出已发现且校验通过的本地 Agent Speed 角色包（只读）。返回列表按 id 排序；
/// 调用方可在设置页展示数量、来源与授权信息。不会修改/下载任何角色文件。
#[tauri::command]
pub fn list_speed_characters(app: AppHandle) -> Vec<SpeedCharacterPack> {
    let cfg = load_speed_hud_config();
    let mut packs: Vec<SpeedCharacterPack> = Vec::new();
    for entry in discover_packs(&cfg) {
        // 仅对带预览图的包目录动态放行 asset 协议（设置页只读缩略图用）；
        // 角色播放本身走 speed_character_atlas 原始字节命令，不依赖 asset 协议。
        if let Some(path) = &entry.pack.preview_path {
            let _ = app.asset_protocol_scope().allow_file(path);
        }
        packs.push(entry.pack);
    }
    packs.sort_by(|a, b| a.id.cmp(&b.id));
    packs
}

/// 读取某个角色包某个姿势的 rig.json（只读）。只接受扫描发现过的 pack id 与 pose key。
#[tauri::command]
pub async fn speed_character_rig(pack_id: String, pose: String) -> Result<serde_json::Value, String> {
    if !valid_pose_key(&pose) {
        return Err(format!("非法姿势名: {pose}"));
    }
    let cfg = load_speed_hud_config();
    let entry = find_pack(&cfg, &pack_id).ok_or_else(|| format!("未找到角色包: {pack_id}"))?;
    let pose_dir = entry
        .pose_dirs
        .get(&pose)
        .ok_or_else(|| format!("角色包 {} 没有姿势 {}", pack_id, pose))?;
    let rig_path = safe_relative_join(pose_dir, "rig.json").ok_or("rig.json 路径非法")?;
    let meta = fs::metadata(&rig_path).map_err(|e| format!("读取 rig.json 失败: {e}"))?;
    if meta.len() > 32 * 1024 * 1024 {
        return Err("rig.json 过大".into());
    }
    let bytes = fs::read(&rig_path).map_err(|e| format!("读取 rig.json 失败: {e}"))?;
    let value: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("解析 rig.json 失败: {e}"))?;
    let fmt = value.get("format").and_then(|v| v.as_str()).unwrap_or("");
    let ver = value.get("version").and_then(|v| v.as_u64()).unwrap_or(0);
    if fmt != "agent-speed-character" || ver != 1 {
        return Err(format!("不支持的 rig 格式: {fmt} v{ver}"));
    }
    Ok(value)
}

/// 读取某个角色包某个姿势的 atlas.png 原始字节（只读；经 Tauri 原始 IPC 响应传输，
/// 避免 base64 膨胀）。前端据此创建 Blob URL 并上传为 WebGL 纹理。
#[tauri::command]
pub async fn speed_character_atlas(pack_id: String, pose: String) -> Result<tauri::ipc::Response, String> {
    if !valid_pose_key(&pose) {
        return Err(format!("非法姿势名: {pose}"));
    }
    let cfg = load_speed_hud_config();
    let entry = find_pack(&cfg, &pack_id).ok_or_else(|| format!("未找到角色包: {pack_id}"))?;
    let pose_dir = entry
        .pose_dirs
        .get(&pose)
        .ok_or_else(|| format!("角色包 {} 没有姿势 {}", pack_id, pose))?;
    let atlas_path = safe_relative_join(pose_dir, "atlas.png").ok_or("atlas.png 路径非法")?;
    let meta = fs::metadata(&atlas_path).map_err(|e| format!("读取 atlas.png 失败: {e}"))?;
    if meta.len() > 40 * 1024 * 1024 {
        return Err("atlas.png 过大".into());
    }
    let bytes = fs::read(&atlas_path).map_err(|e| format!("读取 atlas.png 失败: {e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 读取本地自选角色图片（只读），返回 data URL。文件不存在/格式不支持/过大报错。
#[tauri::command]
pub fn speed_local_image_data(path: String) -> Result<String, String> {
    use base64::Engine as _;
    let p = PathBuf::from(path.trim());
    if path.trim().is_empty() || !p.is_file() {
        return Err("本地图片不存在".into());
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => return Err("仅支持 png / jpg / webp / gif / bmp 图片".into()),
    };
    let meta = fs::metadata(&p).map_err(|e| format!("读取本地图片失败: {e}"))?;
    if meta.len() > 32 * 1024 * 1024 {
        return Err("本地图片过大（上限 32 MB）".into());
    }
    let bytes = fs::read(&p).map_err(|e| format!("读取本地图片失败: {e}"))?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{mime};base64,{b64}"))
}

// ============================================================
// 实时速度聚合（只读、有界最近行、近 3 秒并发窗口）
// ============================================================

/// 由一行 `model_usage` 归一出的生成样本（区间 + 输出 token）。纯数据，便于单测。
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct LiveSample {
    pub source: String,
    pub model_id: String,
    pub provider: String,
    pub session_key: String,
    // Source-native id and original start, before clipping to a rolling window.
    pub request_id: String,
    pub origin_ms: Option<i64>,
    pub tokens: f64,
    pub start_ms: i64,
    pub end_ms: i64,
    /// true = 估算/近似样本（进行中流、`timing_estimated` 标记、或整请求 duration
    /// 近似）；前端统一显示 ≈，并与实测贡献分开累计。
    pub provisional: bool,
    /// Usage is not final yet. Only its time interval is reliable.
    pub unfinalized: bool,
    pub ttft_ms: Option<f64>,
    /// true = 纯生成窗口（已扣首字）；false = 整请求近似。
    pub generation: bool,
}

impl LiveSample {
    // Codex stores a settlement sequence locally but emits a response id in
    // the log. Compare original event data, never windowed TPS/import time.
    fn receipt(&self) -> Option<String> {
        if self.source != "codex" || self.unfinalized || self.tokens <= 0.
            || self.end_ms <= self.start_ms || (self.origin_ms.is_some() && self.provisional)
            || (self.origin_ms.is_none() && !self.request_id.starts_with("event:")) {
            return None;
        }
        Some(activity::digest("codex-receipt", &self.session_key, &format!("{}:{}:{}:{}",
            self.start_ms,self.end_ms,self.tokens.to_bits(),self.model_id.to_ascii_lowercase())))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedHudModel {
    #[serde(skip)]
    parts: Vec<network::Part>,
    pub model_id: String,
    /// 展示用 provider（去掉 `account:` 前缀）。
    pub provider: String,
    pub source: String,
    /// 该模型在近 3 秒窗口内的输出速度（tok/s）：并发流相加。
    pub tps: f64,
    /// 实测部分（已完成流的窗口贡献）。
    pub measured_tps: f64,
    /// 估算部分（进行中流 / timing_estimated / 整请求近似的窗口贡献）。
    pub estimated_tps: f64,
    /// 是否含估算/近似成分（true 时前端显示 ≈）。
    pub estimated: bool,
    /// 贡献中的流数量（并发数）。
    pub streams: usize,
    /// 贡献中的不同会话数。
    pub sessions: usize,
    pub last_end_ms: i64,
    /// 贡献流的平均首字延迟（毫秒）；无样本为 None。
    pub ttft_ms: Option<f64>,
    /// 是否全部为 generation 精确窗口（未混入整请求近似）。
    pub generation: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedHudPerformance {
    pub ttft_avg_ms: Option<f64>,
    pub ttft_min_ms: Option<f64>,
    pub ttft_samples: usize,
    /// 对外快照取独立采集的活跃输出请求数。
    pub active_requests: usize,
    /// 对外快照包括未结束的任务和工具调用。
    pub active_sessions: usize,
    /// 最快模型的 tok/s。
    pub peak_model_tps: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedHudSnapshot {
    #[serde(skip)]
    activity: activity::Keys,
    network: Option<network::Network>,
    /// 采样时刻（epoch 毫秒）。
    pub ts: i64,
    pub window_ms: i64,
    pub total_tps: f64,
    pub output_usd_per_sec: Option<f64>,
    /// 任意贡献流为估算/近似 → true。
    pub estimated: bool,
    pub active_streams: usize,
    pub active_sessions: usize,
    pub models: Vec<SpeedHudModel>,
    pub performance: SpeedHudPerformance,
    pub today: Option<crate::today_usage::TodayUsageTotals>,
    pub quota: Option<crate::hud_bar::HudBarUsage>,
}

#[derive(Default)]
struct GroupAgg {
    parts: Vec<network::Part>,
    model_id: String,
    provider: String,
    source: String,
    tps: f64,
    measured_tps: f64,
    estimated_tps: f64,
    sessions: HashSet<String>,
    last_end_ms: i64,
    ttft_sum: f64,
    ttft_n: usize,
    generation: bool,
    all_generation: bool,
}

impl GroupAgg {
    fn new(s: &LiveSample) -> Self {
        Self {
            model_id: s.model_id.clone(),
            provider: short_provider(&s.provider),
            source: s.source.clone(),
            all_generation: true,
            ..Default::default()
        }
    }
}

fn short_provider(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        return "unknown".to_string();
    }
    t.split_once("account:").map(|(_, rest)| rest).unwrap_or(t).to_string()
}

/// 纯聚合函数：把样本按 (model, provider, source) 分组，在 [now-window, now] 上做并发
/// 重叠加权。无重叠样本 → 空模型列表、total 0、estimated false（空闲归零）。
pub(crate) fn aggregate_live(samples: &[LiveSample], now_ms: i64, window_ms: i64) -> (Vec<SpeedHudModel>, SpeedHudPerformance, f64, bool) {
    let win_ms = window_ms.max(1);
    let win_start = now_ms - win_ms;
    let win_sec = win_ms as f64 / 1000.0;
    let mut groups: HashMap<String, GroupAgg> = HashMap::new();
    let mut sessions: HashSet<String> = HashSet::new();
    let mut ttft_sum = 0.0_f64;
    let mut ttft_n = 0usize;
    let mut ttft_min: Option<f64> = None;
    let mut contributions = 0usize;

    for s in samples {
        if !(s.tokens.is_finite() && s.tokens > 0.0) || s.end_ms <= s.start_ms || s.end_ms <= win_start || s.start_ms >= now_ms {
            continue;
        }
        let clipped_start = s.start_ms.max(win_start);
        let clipped_end = s.end_ms.min(now_ms);
        let overlap = (clipped_end - clipped_start) as f64;
        if overlap <= 0.0 {
            continue;
        }
        let duration = (s.end_ms - s.start_ms) as f64;
        let share = (overlap / duration).clamp(0.0, 1.0);
        let tps = s.tokens * share / win_sec;
        if !(tps.is_finite() && tps > 0.0) {
            continue;
        }
        let key = format!(
            "{}\u{1f}{}\u{1f}{}",
            s.model_id.to_ascii_lowercase(),
            s.provider.to_ascii_lowercase(),
            s.source.to_ascii_lowercase()
        );
        let g = groups.entry(key).or_insert_with(|| GroupAgg::new(s));
        g.parts.push(network::Part::new(s,tps));
        g.tps += tps;
        if s.provisional {
            g.estimated_tps += tps;
        } else {
            g.measured_tps += tps;
        }
        g.sessions.insert(s.session_key.clone());
        g.last_end_ms = g.last_end_ms.max(s.end_ms.min(now_ms));
        g.generation = g.generation || s.generation;
        g.all_generation = g.all_generation && s.generation;
        if let Some(t) = s.ttft_ms.filter(|t| t.is_finite() && *t >= 0.0) {
            g.ttft_sum += t;
            g.ttft_n += 1;
            ttft_sum += t;
            ttft_n += 1;
            ttft_min = Some(ttft_min.map(|m| m.min(t)).unwrap_or(t));
        }
        sessions.insert(s.session_key.clone());
        contributions += 1;
    }

    let mut models: Vec<SpeedHudModel> = groups
        .into_values()
        .filter(|g| g.tps > 0.0005)
        .map(|g| SpeedHudModel {
            parts:g.parts,
            model_id: g.model_id,
            provider: g.provider,
            source: g.source,
            tps: g.tps,
            measured_tps: g.measured_tps,
            estimated_tps: g.estimated_tps,
            estimated: g.estimated_tps > 0.0001,
            streams: g.sessions.len(),
            sessions: g.sessions.len(),
            last_end_ms: g.last_end_ms,
            ttft_ms: if g.ttft_n > 0 { Some(g.ttft_sum / g.ttft_n as f64) } else { None },
            generation: g.all_generation,
        })
        .collect();
    models.sort_by(|a, b| {
        b.tps
            .partial_cmp(&a.tps)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.model_id.cmp(&b.model_id))
            .then_with(|| a.source.cmp(&b.source))
    });
    let total_tps = models.iter().fold(0.0, |total, m| total + m.tps);
    let estimated = models.iter().any(|m| m.estimated);
    let active_sessions = sessions.len();
    let peak = models.first().map(|m| m.tps);
    let performance = SpeedHudPerformance {
        ttft_avg_ms: if ttft_n > 0 { Some(ttft_sum / ttft_n as f64) } else { None },
        ttft_min_ms: ttft_min,
        ttft_samples: ttft_n,
        active_requests: contributions,
        active_sessions,
        peak_model_tps: peak,
    };
    (models, performance, total_tps, estimated)
}

#[derive(Debug, Default, Clone)]
struct RawRow {
    request_key: String,
    id: i64,
    session_id: String,
    model_id: String,
    provider_id: Option<String>,
    output_tokens: i64,
    started_at: i64,
    duration_ms: Option<f64>,
    updated_at: Option<i64>,
    completed_at: Option<i64>,
    first_token_at: Option<i64>,
    request_started_at: Option<i64>,
    ttft_ms: Option<f64>,
    status: Option<String>,
    status_tracked: bool,
    timing_estimated: bool,
}

fn valid_ts(ts: Option<i64>) -> Option<i64> {
    ts.filter(|t| *t > 0)
}

fn valid_ttft(ttft: Option<f64>) -> Option<f64> {
    ttft.filter(|t| t.is_finite() && *t > 0.0 && *t <= MAX_SPAN_MS)
}

/// 行 → 生成样本。纯函数（不碰 DB），单测可直接构造 RawRow 验证各来源口径。
fn sample_from_row(source: &str, r: &RawRow, now_ms: i64) -> Option<LiveSample> {
    if r.output_tokens <= 0 || r.model_id.trim().is_empty() {
        return None;
    }
    let tokens = r.output_tokens as f64;
    let status_l = r
        .status
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    // 失败/取消的终端行不贡献输出速度
    if matches!(
        status_l.as_deref(),
        Some("failed" | "error" | "cancelled" | "canceled" | "aborted" | "interrupted" | "timeout")
    ) {
        return None;
    }
    let session_part: String = if r.session_id.is_empty() {
        r.id.to_string()
    } else {
        r.session_id.clone()
    };
    let session_key = format!("{source}:{session_part}");
    let first = valid_ts(r.first_token_at);
    let streaming = r.status_tracked && matches!(status_l.as_deref(), Some("pending" | "running" | "streaming" | "in_progress" | "inprogress" | "started" | "generating"));
    let unfinished_claude = source == "claude" && r.status_tracked && status_l.is_none();
    // DSH stores the message timestamp in started_at. updated_at is import time.
    let end = if streaming {
        let touch = valid_ts(r.updated_at).or(first).unwrap_or(r.started_at);
        if now_ms - touch > IN_FLIGHT_STALE_MS {return None;}
        now_ms
    } else {
        valid_ts(r.completed_at).unwrap_or(r.started_at)
    };
    if end <= 0 || end > now_ms { return None; }
    let ttft = valid_ttft(r.ttft_ms);
    let start = if let Some(start)=valid_ts(r.request_started_at) {
        start
    } else if let Some(duration)=r.duration_ms.filter(|ms|ms.is_finite() && *ms>=0. && *ms<=MAX_SPAN_MS) {
        let waiting = if source=="dsh" {ttft.unwrap_or(0.)}else{0.};
        end - (duration + waiting).round() as i64
    } else if streaming {r.started_at} else {return None};
    if !(0..=MAX_SPAN_MS as i64).contains(&(end-start)) {return None;}
    Some(LiveSample {
        source:source.into(), model_id:r.model_id.clone(), provider:r.provider_id.clone().unwrap_or_default(),
        request_id: if r.session_id.trim().is_empty() || r.request_key.is_empty() {
            String::new()
        } else if source=="codex" {
            format!("event:{}:{}",r.request_key,r.started_at)
        } else if source=="kimi" {
            r.request_key.replace('\\',"/")
        } else {r.request_key.clone()},
        // Imported sequence numbers are not interchangeable with response ids.
        origin_ms: None,
        session_key,tokens,start_ms:start.min(end-MIN_SPAN_MS as i64),end_ms:end,
        provisional:streaming || r.timing_estimated || unfinished_claude,
        unfinalized:(source == "claude" && streaming) || unfinished_claude,
        ttft_ms:ttft.or_else(||first.filter(|f| *f>start && *f<=end).map(|f|(f-start) as f64)),
        generation:false,
    })
}

fn live_source_db_path(source: &str) -> Option<PathBuf> {
    match source {
        "codex" => crate::codex::codex_db_path().ok(),
        "claude" => crate::claude::claude_db_path().ok(),
        "kimi" => crate::kimi::kimi_db_path().ok(),
        "dsh" => crate::dsh::dsh_db_path().ok(),
        "opencode" => crate::opencode::opencode_db_path().ok(),
        "minimaxcode" => crate::minimaxcode::minimaxcode_db_path().ok(),
        "gemini" => crate::gemini_usage::path().ok(),
        "copilot" => crate::copilot::path().ok(),
        _ => None,
    }
}

/// 错误日志节流：同一来源同一错误 60 秒内只打印一次（每秒轮询不刷屏）。
fn log_error_throttled(source: &str, msg: &str) {
    static LAST: OnceLock<Mutex<HashMap<String, (i64, String)>>> = OnceLock::new();
    let map = LAST.get_or_init(|| Mutex::new(HashMap::new()));
    let now = chrono::Utc::now().timestamp_millis();
    if let Ok(mut guard) = map.lock() {
        let entry = guard.get(source);
        let should_log = match entry {
            Some((ts, prev)) => *prev != msg || now - *ts >= ERROR_LOG_THROTTLE_MS,
            None => true,
        };
        if should_log {
            eprintln!("[agenthud-speed-hud] {source}: {msg}");
            guard.insert(source.to_string(), (now, msg.to_string()));
        }
    }
}

fn collect_source_samples(source: &str, now_ms: i64, activity: &mut activity::Activity) -> Result<Vec<LiveSample>, String> {
    let Some(path) = live_source_db_path(source) else {
        return Ok(Vec::new());
    };
    if !path.is_file() {
        return Ok(Vec::new());
    }
    // 只读优先；WAL 库在缺少 -shm 时只读打开可能失败，回退普通打开后立即
    // PRAGMA query_only=ON，保证本模块不产生任何写入。
    let conn = rusqlite::Connection::open_with_flags(
        &path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .or_else(|_| rusqlite::Connection::open(&path))
    .map_err(|e| format!("打开导入库失败: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_millis(250));
    let _ = conn.pragma_update(None, "query_only", "ON");

    let mut col_stmt = conn
        .prepare("PRAGMA table_info(model_usage)")
        .map_err(|e| format!("读取表结构失败: {e}"))?;
    let cols: HashSet<String> = col_stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("读取表结构失败: {e}"))?
        .filter_map(|r| r.ok())
        .collect();
    if cols.is_empty() || !cols.contains("id") || !cols.contains("started_at") || !cols.contains("output_tokens") {
        return Ok(Vec::new());
    }
    let mut exprs: Vec<&str> = vec!["id", "session_id", "model_id", "provider_id", "output_tokens", "started_at"];
    let optional = [
        "duration_ms",
        "updated_at",
        "completed_at",
        "first_token_at",
        "request_started_at",
        "time_to_first_token_ms",
        "status",
        "timing_estimated",
        "dedupe_key", "event_seq", "event_key",
    ];
    for c in optional {
        if cols.contains(c) {
            exprs.push(c);
        }
    }
    let idx = |name: &str| exprs.iter().position(|c| *c == name);
    let (i_id, i_session, i_model, i_provider, i_output, i_started) = (
        idx("id"),
        idx("session_id"),
        idx("model_id"),
        idx("provider_id"),
        idx("output_tokens"),
        idx("started_at"),
    );
    let (Some(i_id), Some(i_output), Some(i_started)) = (i_id, i_output, i_started) else {
        return Ok(Vec::new());
    };
    let (i_session, i_model, i_provider) = (i_session, i_model, i_provider);
    let i_duration = idx("duration_ms");
    let i_updated = idx("updated_at");
    let i_completed = idx("completed_at");
    let i_first = idx("first_token_at");
    let i_req_started = idx("request_started_at");
    let i_ttft = idx("time_to_first_token_ms");
    let i_key = idx("dedupe_key").or(idx("event_key")).or(idx("event_seq"));
    let i_status = idx("status");
    let i_timing_estimated = idx("timing_estimated");

    // 有界时间过滤：只读最近 LOOKBACK_MS 毫秒内有更新/开始的行；绝不扫全表历史。
    let cutoff = now_ms - LOOKBACK_MS;
    let time_where = if cols.contains("updated_at") && cols.contains("completed_at") {
        format!("(updated_at >= {cutoff} OR completed_at >= {cutoff} OR started_at >= {cutoff})")
    } else if cols.contains("updated_at") {
        format!("(updated_at >= {cutoff} OR started_at >= {cutoff})")
    } else if cols.contains("completed_at") {
        format!("(completed_at >= {cutoff} OR started_at >= {cutoff})")
    } else {
        format!("started_at >= {cutoff}")
    };
    // 有界查询（关键）：内层只按主键 id 倒序取最近固定行数（走主键索引，代价 O(limit)，
    // 与历史总量无关），外层再对这至多 MAX_ROWS_PER_SOURCE 行做时间过滤。这样即使
    // updated_at / completed_at 没有索引、OR 无法走索引，也绝不会扫描全表历史。
    let sql = format!(
        "SELECT * FROM (SELECT {} FROM model_usage ORDER BY id DESC LIMIT {}) WHERE {} ORDER BY id DESC",
        exprs.join(", "),
        MAX_ROWS_PER_SOURCE,
        time_where
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("查询最近行失败: {e}"))?;
    let map_err_to_string = |e: rusqlite::Error| format!("读取最近行失败: {e}");
    let rows = stmt
        .query_map([], |row| {
            let get_opt_i64 = |i: Option<usize>| -> rusqlite::Result<Option<i64>> {
                match i {
                    Some(i) => row.get::<_, Option<i64>>(i),
                    None => Ok(None),
                }
            };
            let get_opt_f64 = |i: Option<usize>| -> rusqlite::Result<Option<f64>> {
                match i {
                    Some(i) => row.get::<_, Option<f64>>(i),
                    None => Ok(None),
                }
            };
            let get_opt_string = |i: Option<usize>| -> rusqlite::Result<Option<String>> {
                match i {
                    Some(i) => row.get::<_, Option<String>>(i),
                    None => Ok(None),
                }
            };
            Ok(RawRow {
                request_key: i_key.and_then(|i|row.get::<_,String>(i).ok().or_else(||row.get::<_,i64>(i).ok().map(|v|v.to_string()))).unwrap_or_default(),
                id: row.get::<_, Option<i64>>(i_id)?.unwrap_or(0),
                session_id: i_session.and_then(|i| row.get::<_, Option<String>>(i).ok().flatten()).unwrap_or_default(),
                model_id: i_model.and_then(|i| row.get::<_, Option<String>>(i).ok().flatten()).unwrap_or_default(),
                provider_id: get_opt_string(i_provider)?,
                output_tokens: row.get::<_, Option<i64>>(i_output)?.unwrap_or(0),
                started_at: row.get::<_, Option<i64>>(i_started)?.unwrap_or(0),
                duration_ms: get_opt_f64(i_duration)?,
                updated_at: get_opt_i64(i_updated)?,
                completed_at: get_opt_i64(i_completed)?,
                first_token_at: get_opt_i64(i_first)?,
                request_started_at: get_opt_i64(i_req_started)?,
                ttft_ms: get_opt_f64(i_ttft)?,
                status: get_opt_string(i_status)?,
                status_tracked: i_status.is_some(),
                timing_estimated: get_opt_i64(i_timing_estimated)?.map(|v| v != 0).unwrap_or(false),
            })
        })
        .map_err(map_err_to_string)?;
    let mut out = Vec::new();
    for row in rows {
        let raw = row.map_err(map_err_to_string)?;
        activity.row(source,&raw,now_ms);
        if let Some(sample) = sample_from_row(source, &raw, now_ms) {
            out.push(sample);
        }
    }
    if source == "kimi" { activity.kimi(&conn, now_ms); }
    Ok(out)
}

#[derive(Clone)]
struct CachedSnapshot {
    ts: i64,
    snapshot: SpeedHudSnapshot,
}

static SNAPSHOT_CACHE: OnceLock<Mutex<Option<CachedSnapshot>>> = OnceLock::new();

// Output-only USD estimate. Missing prices must not appear as free usage.
fn output_rate(models: &mut [SpeedHudModel], now_ms: i64) -> Option<f64> {
    if models.is_empty() { return None; }
    static PRICES: OnceLock<Mutex<Option<(i64, crate::pricing::PricingConfig)>>> = OnceLock::new();
    let mut prices = PRICES.get_or_init(Default::default).lock().ok()?;
    if !matches!(prices.as_ref(), Some((then, _)) if (0..30_000).contains(&(now_ms - then))) {
        *prices = Some((now_ms, crate::pricing::load_pricing().ok()?));
    }
    let map = &prices.as_ref()?.1.usd;
    let mut total = Some(0.0);
    for model in models {
        let unit = crate::pricing::priced_cost_parts_for_model(
            map, &model.model_id, &model.source, 0, 1, 0, 0, 1,
        ).map(|(price,_)|price);
        for part in &mut model.parts {
            part.cost = unit.map(|price| price * part.tps);
        }
        total = total.zip(unit).map(|(sum,price)|sum + price * model.tps);
    }
    total
}

fn collect_snapshot(now_ms: i64) -> SpeedHudSnapshot {
    let mut samples: Vec<LiveSample> = Vec::new();
    let mut activity = activity::Activity::default();
    for source in LIVE_SOURCES {
        match collect_source_samples(source, now_ms, &mut activity) {
            Ok(mut rows) => samples.append(&mut rows),
            Err(e) => log_error_throttled(source, &e),
        }
    }
    activity.native(now_ms);
    live::merge(&mut samples, now_ms, &mut activity);
    let (mut models, mut performance, total_tps, estimated) = aggregate_live(&samples, now_ms, LIVE_WINDOW_MS);
    let activity = activity.finish(&mut models);
    let active_streams = activity.streams.len();
    let active_sessions = activity.sessions.len();
    performance.active_sessions = active_sessions;
    performance.active_requests = active_streams;
    // 今日用量与额度均为 AgentHUD 既有后台缓存的只读快照；不触发新采集。
    let today = crate::today_usage::totals();
    // 额度条目里的账号备注可能包含完整账号/邮箱：展示前统一脱敏（只保留首 2 尾 1），
    // 避免悬浮窗在桌面被旁人看到完整账号。
    let quota = crate::hud_bar::latest_usage().map(|mut usage| {
        for agent in usage.agents.iter_mut() {
            if let Some(acc) = agent.account.as_mut() {
                *acc = mask_account(acc);
            }
        }
        usage
    });
    SpeedHudSnapshot {
        activity,
        network: None,
        ts: now_ms,
        window_ms: LIVE_WINDOW_MS,
        total_tps,
        output_usd_per_sec: output_rate(&mut models, now_ms),
        estimated,
        active_streams,
        active_sessions,
        models,
        performance,
        today,
        quota,
    }
}

/// 账号脱敏：空串原样；≤3 个字符全部遮住；更长只保留首 2 与尾 1 个字符。
pub(crate) fn mask_account(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 3 {
        return "•••".to_string();
    }
    let head: String = chars.iter().take(2).collect();
    let tail = chars[chars.len() - 1];
    format!("{head}…{tail}")
}

/// 读取实时速度快照（只读；近 3 秒并发窗口）。同一时刻 250ms 内的重复调用复用缓存。
#[tauri::command]
pub async fn get_speed_hud_snapshot() -> Result<SpeedHudSnapshot, String> {
    tauri::async_runtime::spawn_blocking(|| network::display(local_snapshot()))
        .await.map_err(|e| format!("速度快照任务失败: {e}"))
}

// The collector is serialized so the publisher and the overlay share one
// local frame. Remote frames are never placed in this cache.
fn local_snapshot() -> SpeedHudSnapshot {
    let mut guard = SNAPSHOT_CACHE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    let now_ms = chrono::Utc::now().timestamp_millis();
    if let Some(c) = guard.as_ref() {
        if (0..=SNAPSHOT_CACHE_TTL_MS).contains(&(now_ms - c.ts)) {
            return c.snapshot.clone();
        }
    }
    let snapshot = collect_snapshot(now_ms);
    *guard = Some(CachedSnapshot { ts: snapshot.ts, snapshot: snapshot.clone() });
    snapshot
}

// ============================================================
// 单元测试（不依赖真实用户库与 Tauri 运行时）
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(model: &str, tokens: f64, start: i64, end: i64, provisional: bool, session: &str) -> LiveSample {
        LiveSample {
            source: "dsh".into(),
            model_id: model.into(),
            provider: "opencode-go".into(),
            session_key: session.into(),
            request_id: String::new(), origin_ms: None,
            tokens,
            start_ms: start,
            end_ms: end,
            provisional,
            unfinalized: false,
            ttft_ms: Some(400.0),
            generation: true,
        }
    }

    #[test]
    fn config_clamps_invalid_values() {
        let cfg = SpeedHudConfig {
            mode: "weird".into(),
            pin: Some("  OpenAI !!".into()),
            extra_dirs: vec![" ".into(), "C:/a".into(), "c:/A".into()],
            custom_image: Some("Z:/missing/file.png".into()),
            zoom: 99.0,
            pos: Some((f64::NAN, 3.0)),
            ..Default::default()
        }
        .clamped();
        assert_eq!(cfg.mode, "dashboard");
        assert_eq!(cfg.pin, None);
        assert_eq!(cfg.extra_dirs, vec!["C:/a".to_string()]);
        assert_eq!(cfg.custom_image, None);
        assert_eq!(cfg.pos, None);
        assert_eq!(cfg.zoom, MAX_SPEED_HUD_ZOOM);
        let d = SpeedHudConfig::default();
        assert!((d.zoom - DEFAULT_SPEED_HUD_ZOOM).abs() < 1e-9);
        assert_eq!(d.clamped().zoom, DEFAULT_SPEED_HUD_ZOOM);
        let bad = SpeedHudConfig { zoom: f64::NAN, ..Default::default() }.clamped();
        assert_eq!(bad.zoom, DEFAULT_SPEED_HUD_ZOOM);
        let ok = SpeedHudConfig { pin: Some(" OpenAI ".into()), mode: "character".into(), ..Default::default() }.clamped();
        assert_eq!(ok.pin.as_deref(), Some("openai"));
        assert_eq!(ok.mode, "character");
    }

    #[test]
    fn concurrent_streams_add_up_and_do_not_double_count() {
        let now = 100_000;
        let a = sample("m1", 100.0, now - 2_000, now, true, "dsh:s1");
        let b = sample("m1", 60.0, now - 2_000, now, true, "dsh:s2");
        let other = LiveSample { source: "codex".into(), session_key: "codex:s3".into(), model_id: "m2".into(), ..sample("m2", 30.0, now - 6_000, now, false, "codex:s3") };
        let (models, perf, total, estimated) = aggregate_live(&[a, b, other], now, 6_000);
        assert_eq!(models.len(), 2);
        let m1 = models.iter().find(|m| m.model_id == "m1").unwrap();
        // Both streams fall entirely inside the window, so all 160 tokens count.
        let expected = (100.0 + 60.0) / 6.0;
        assert!((m1.tps - expected).abs() < 1e-9, "got {} expected {}", m1.tps, expected);
        assert_eq!(m1.streams, 2);
        assert_eq!(m1.sessions, 2);
        assert!(m1.estimated);
        assert!(estimated);
        let m2 = models.iter().find(|m| m.model_id == "m2").unwrap();
        assert!((m2.tps - 30.0 / 6.0).abs() < 1e-9);
        assert!(!m2.estimated);
        assert_eq!(perf.active_requests, 3);
        assert_eq!(perf.active_sessions, 3);
        assert!((total - (expected + 30.0 / 6.0)).abs() < 1e-9);
    }

    #[test]
    fn idle_after_window_returns_exact_zero() {
        let now = 100_000;
        let old = sample("m1", 100.0, now - 12_000, now - 6_000, false, "dsh:s1");
        let (models, perf, total, estimated) = aggregate_live(&[old], now, 6_000);
        assert!(models.is_empty());
        assert_eq!(total, 0.0);
        assert!(!estimated);
        assert_eq!(perf.active_requests, 0);
        assert_eq!(perf.ttft_avg_ms, None);
    }

    #[test]
    fn finished_stream_contributes_only_its_overlap() {
        let now = 100_000;
        // 3s stream ended 1s ago: overlaps window for 3s → 300 tokens * 3/3 / 6s = 50 tok/s
        let s = sample("m1", 300.0, now - 4_000, now - 1_000, false, "dsh:s1");
        let (models, _, total, estimated) = aggregate_live(&[s], now, 6_000);
        assert!((total - 50.0).abs() < 1e-9, "total={total}");
        assert!(!estimated);
        assert_eq!(models.len(), 1);
        // A six-second response ending four seconds ago overlaps for two seconds.
        let partial = sample("m1", 300.0, now - 10_000, now - 4_000, false, "dsh:s1");
        let (_, _, partial_rate, _) = aggregate_live(&[partial], now, 6_000);
        assert!((partial_rate - 100.0 / 6.0).abs() < 1e-9);
        // ended 7s ago → no overlap → zero
        let gone = sample("m1", 300.0, now - 10_000, now - 7_000, false, "dsh:s1");
        let (models, _, total, _) = aggregate_live(&[gone], now, 6_000);
        assert!(models.is_empty());
        assert_eq!(total, 0.0);
    }

    #[test]
    fn provisional_rows_are_separated_in_group() {
        let now = 100_000;
        let a = sample("m1", 60.0, now - 6_000, now, true, "dsh:s1");
        let b = sample("m1", 120.0, now - 3_000, now - 300, false, "dsh:s2");
        let (models, _, _, estimated) = aggregate_live(&[a, b], now, 6_000);
        let m = &models[0];
        assert!(m.estimated_tps > 0.0);
        assert!(m.measured_tps > 0.0);
        assert!(estimated);
        assert!((m.tps - (m.estimated_tps + m.measured_tps)).abs() < 1e-9);
    }

    #[test]
    fn request_identity_does_not_depend_on_rowid_or_window() {
        let mut r=RawRow{id:1,session_id:"s".into(),request_key:"s:3:8".into(),model_id:"m".into(),output_tokens:60,started_at:9000,duration_ms:Some(2000.),..Default::default()};
        let first=sample_from_row("dsh",&r,9500).unwrap();
        r.id=88;
        r.updated_at=Some(10400);
        let second=sample_from_row("dsh",&r,10500).unwrap();
        let parts=|sample,now|aggregate_live(&[sample],now,3000).0.remove(0).parts.remove(0);
        let a=serde_json::to_value(parts(first,9500)).unwrap();
        let b=serde_json::to_value(parts(second,10500)).unwrap();
        assert_eq!(a["id"],b["id"]);
        assert!(a["id"].is_string());
        assert_ne!(a["tps"],b["tps"]);
        r.session_id.clear();
        let unknown=sample_from_row("dsh",&r,10500).unwrap();
        assert!(serde_json::to_value(parts(unknown,10500)).unwrap().get("id").is_none());
    }

    #[test]
    fn row_status_and_provisional_flags() {
        let now = 100_000;
        // Streaming includes first-token latency.
        let r = RawRow {
            request_key: String::new(), id: 1, session_id: "s".into(), model_id: "m".into(), provider_id: Some("p".into()),
            output_tokens: 50, started_at: now - 5_000, duration_ms: None,
            updated_at: Some(now - 500), completed_at: None, first_token_at: Some(now - 4_000),
            request_started_at: Some(now - 5_000), ttft_ms: Some(1000.0), status: Some("streaming".into()), status_tracked: true,
            timing_estimated: false,
        };
        let s = sample_from_row("codex", &r, now).unwrap();
        assert!(s.provisional);
        assert_eq!((s.start_ms, s.end_ms), (now - 5_000, now));
        // failed row skipped
        let mut bad = r.clone(); bad.status = Some("failed".into());
        assert!(sample_from_row("codex", &bad, now).is_none());
        // Whole response interval, including TTFT
        let mut done = r.clone(); done.status = Some("completed".into()); done.completed_at = Some(now - 500);
        let s = sample_from_row("claude", &done, now).unwrap();
        assert!(!s.provisional && !s.generation);
        assert_eq!((s.start_ms, s.end_ms), (now - 5_000, now - 500));
        // timing_estimated=1 → 实测生成窗口也带 ≈ 估算标记
        let mut te = done.clone(); te.timing_estimated = true;
        let s = sample_from_row("codex", &te, now).unwrap();
        assert!(s.provisional && !s.generation);
        // 过期 running 行（8s 没有更新）必须丢弃，避免速度永不归零
        let mut stale = r.clone();
        stale.updated_at = Some(now - IN_FLIGHT_STALE_MS - 1);
        assert!(sample_from_row("claude", &stale, now).is_none());
        // A recent import must not move the response into the live window.
        let mut row = RawRow {
            id:2, session_id:"s".into(),model_id:"deepseek".into(),
            output_tokens:100, started_at:now-4000, updated_at:Some(now),
            duration_ms:Some(2000.), ttft_ms:Some(300.), ..Default::default()
        };
        let s=sample_from_row("dsh",&row,now).unwrap();
        assert_eq!((s.start_ms,s.end_ms),(now-6300,now-4000));
        assert!(!s.provisional);
        assert_eq!(aggregate_live(&[s],now,LIVE_WINDOW_MS).2,0.);
        row.duration_ms=Some(50.);
        assert_eq!(sample_from_row("dsh",&row,now).unwrap().start_ms,now-4500);
        row.duration_ms=Some(901_000.);
        assert!(sample_from_row("dsh",&row,now).is_none());
        row.output_tokens=0;
        assert!(sample_from_row("dsh",&row,now).is_none());
    }

    #[test]
    fn safe_relative_join_blocks_traversal() {
        let dir = std::env::temp_dir().join(format!("agenthud-speed-hud-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("poses/idle")).unwrap();
        fs::write(dir.join("poses/idle/rig.json"), b"{}").unwrap();
        fs::write(dir.join("manifest.json"), b"{}").unwrap();
        assert!(safe_relative_join(&dir, "poses/idle/rig.json").is_some());
        assert!(safe_relative_join(&dir, "../x").is_none());
        assert!(safe_relative_join(&dir, "C:/Windows/win.ini").is_none());
        assert!(safe_relative_join(&dir, "/etc/passwd").is_none());
        assert!(safe_relative_join(&dir, "missing.json").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pack_parser_accepts_valid_and_rejects_bad_manifest() {
        let dir = std::env::temp_dir().join(format!("agenthud-speed-hud-pack-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("poses/idle")).unwrap();
        fs::write(dir.join("poses/idle/rig.json"), b"{}").unwrap();
        fs::write(dir.join("poses/idle/atlas.png"), b"png").unwrap();
        let manifest = r##"{
            "format":"agent-speed-character-pack","version":1,"id":"unit-test","packVersion":4,
            "name":{"zh-Hans":"单测娘","en":"Unit-chan"},"vendors":["OpenAI"],"accent":"#10A37F",
            "poses":{"idle":"poses/idle","boost":"poses/missing"},
            "states":{"think":"poses/think"},"preview":"preview.png"
        }"##;
        fs::write(dir.join("manifest.json"), manifest).unwrap();
        let entry = parse_pack_dir(&dir, "extra").expect("valid pack");
        assert_eq!(entry.pack.id, "unit-test");
        assert_eq!(entry.pack.vendors, vec!["openai".to_string()]);
        assert_eq!(entry.pack.poses, vec!["idle".to_string()]);
        assert_eq!(entry.pack.name.en.as_deref(), Some("Unit-chan"));
        assert!(entry.pose_dirs.contains_key("idle"));
        // bad format rejected
        fs::write(dir.join("manifest.json"), manifest.replace("agent-speed-character-pack", "other")).unwrap();
        assert!(parse_pack_dir(&dir, "extra").is_none());
        // traversal pose rejected → idle missing → pack rejected
        fs::write(dir.join("manifest.json"), manifest.replace("poses/idle", "../idle")).unwrap();
        assert!(parse_pack_dir(&dir, "extra").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn accent_must_be_hex_colour() {
        assert!(valid_accent("#10A37F"));
        assert!(!valid_accent("red"));
        assert!(!valid_accent("#12345"));
        assert!(!valid_accent("#GGGGGG"));
    }

    #[test]
    fn window_scale_defaults_compact_and_auto_fits_small_screens() {
        // 1080p / 1440p：默认 0.7 → 462×420（约 440×400 档），大屏不会被放大
        let s = window_scale_for_logical_size(1920.0, 1080.0, DEFAULT_SPEED_HUD_ZOOM);
        assert!((s - 0.7).abs() < 1e-9, "s={s}");
        assert!(((SPEED_HUD_WIDTH * s - 462.0).abs()) < 0.01);
        assert!(((SPEED_HUD_HEIGHT * s - 420.0).abs()) < 0.01);
        assert_eq!(window_scale_for_logical_size(2560.0, 1440.0, 0.7), 0.7);
        for percent in 1..=150 {
            let zoom = percent as f64 / 100.0;
            let cfg = SpeedHudConfig { zoom, ..Default::default() }.clamped();
            assert_eq!(cfg.zoom, zoom);
            assert_eq!(window_scale_for_logical_size(1920.0, 1080.0, cfg.zoom), zoom);
        }
        assert_eq!(window_scale_for_logical_size(1920.0, 1080.0, 0.0), 0.01);
        assert_eq!(window_scale_for_logical_size(1920.0, 1080.0, 2.0), 1.5);
        // 100% 缩放 = 设计稿 660×600
        assert_eq!(window_scale_for_logical_size(1920.0, 1080.0, 1.0), 1.0);
        // 1366×768：默认仍为 0.7（462×420 完整落在屏内）
        let s2 = window_scale_for_logical_size(1366.0, 768.0, 0.7);
        assert!((s2 - 0.7).abs() < 1e-9);
        // 极小屏 800×480 且 zoom=1.4：自动缩到高 88% 以内
        let s3 = window_scale_for_logical_size(800.0, 480.0, 1.4);
        assert!(s3 < 1.4);
        assert!(SPEED_HUD_HEIGHT * s3 <= 480.0 * 0.88 + 0.01);
        assert!(SPEED_HUD_WIDTH * s3 <= 800.0 * 0.86 + 0.01);
        // 非法输入兜底
        assert_eq!(window_scale_for_logical_size(f64::NAN, -1.0, f64::NAN), DEFAULT_SPEED_HUD_ZOOM);
    }

    #[test]
    fn quota_accounts_are_masked() {
        assert_eq!(mask_account(""), "");
        assert_eq!(mask_account("ab"), "•••");
        assert_eq!(mask_account("alice@example.com"), "al…m");
        assert!(!mask_account("alice@example.com").contains('@'));
        assert!(!mask_account("user_123456").contains("12345"));
    }

    /// 真实本机库只读审计（手动运行）：cargo test --lib speed_hud::tests::local_sources_live_audit -- --ignored --nocapture
    /// 只打印来源数量、模型名与速度，不打印任何会话内容或隐私字段。
    #[test]
    #[ignore]
    fn local_sources_live_audit() {
        let now = chrono::Utc::now().timestamp_millis();
        for source in LIVE_SOURCES {
            let start = std::time::Instant::now();
            match collect_source_samples(source, now, &mut activity::Activity::default()) {
                Ok(samples) => {
                    let provisional = samples.iter().filter(|s| s.provisional).count();
                    println!(
                        "[audit] {source}: {} samples ({} provisional) in {:?}",
                        samples.len(),
                        provisional,
                        start.elapsed()
                    );
                }
                Err(e) => println!("[audit] {source}: ERR {e}"),
            }
        }
        let start = std::time::Instant::now();
        let snap = collect_snapshot(now);
        println!(
            "[audit] total {:.2} tok/s estimated={} models={} today={:?} quota_agents={} elapsed={:?}",
            snap.total_tps,
            snap.estimated,
            snap.models.len(),
            snap.today.as_ref().map(|t| (t.tokens, t.cost, t.currency.as_str())),
            snap.quota.as_ref().map(|q| q.agents.len()).unwrap_or(0),
            start.elapsed()
        );
        for m in &snap.models {
            println!(
                "[audit]   {} @ {} [{}] {:.2} tok/s streams={} estimated={} gen={}",
                m.model_id, m.provider, m.source, m.tps, m.streams, m.estimated, m.generation
            );
        }
    }
}
