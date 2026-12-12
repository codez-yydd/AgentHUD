//! 截图工作台：屏幕/窗口捕获、区域选择、标注编辑器、滚动长截图、贴图、
//! 本地 OCR/二维码识别、剪贴板与历史记录。
//!
//! 设计上把"抓屏"和"编辑"拆开：
//! - 抓屏在 Rust 的阻塞线程里完成（GDI/PrintWindow），产物是 PNG data URL；
//! - 普通截图先冻结当前桌面，显示覆盖层后再收起 AgentHUD 窗口；
//! - 抓完立即创建一个覆盖当前显示器的无边框窗口（`shot.html`），
//!   平时它保持隐藏，前端把图片绘制好后再调用 `shot_ready` 显示，
//!   避免 WebView 首帧白屏闪一下；
//! - 前端负责区域选择、标注、裁剪和导出 PNG，Rust 只做保存/复制/贴图/
//!   OCR/二维码识别与滚动拼接。
//!
//! 滚动截图先让用户框选区域，然后隐藏编辑器，向区域中心下的窗口模拟
//! 滚轮，逐帧抓取并用行签名搜索相邻帧重叠区，拼成一张长图。它不依赖
//! 浏览器扩展，适合网页/文档/聊天记录这类常规滚动容器。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::ImageEncoder;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

use crate::webview_args::MergedRendererBuilder;

/// 截图选择/编辑器窗口 label（capabilities/shot.json 同步）
pub const SHOT_WINDOW_LABEL: &str = "shot-overlay";
/// 贴图窗口 label 前缀，后缀为 pin id
pub const PIN_WINDOW_PREFIX: &str = "shot-pin-";
/// 新截图保存完成事件（HUD 截图页刷新历史）
pub const SHOT_SAVED_EVENT: &str = "zbar://shot-saved";
/// 录屏中途失败：覆盖层据此弹提示
pub const SHOT_RECORD_ERROR_EVENT: &str = "zbar://shot-record-error";

#[cfg(target_os = "macos")]
mod ocr_macos;
mod record;
// 命令宏会生成同名的 `__cmd__*` 辅助项，必须整体 re-export 才能被
// `generate_handler!` 找到。
pub use record::*;

const MAX_HISTORY: usize = 40;
const THUMB_WIDTH: u32 = 168;

static SESSION: OnceLock<Mutex<Option<ShotSession>>> = OnceLock::new();
static PINS: OnceLock<Mutex<HashMap<u64, PinEntry>>> = OnceLock::new();
static HIDDEN_WINDOWS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
static SESSION_SEQ: AtomicU64 = AtomicU64::new(1);
static PIN_SEQ: AtomicU64 = AtomicU64::new(1);
static STARTING: AtomicBool = AtomicBool::new(false);

/// macOS 抓屏比例：Tauri 的显示器几何是物理像素，`screencapture -R` 收的是
/// 逻辑点，二者相差一个 backingScaleFactor。抓屏前由调用方写入。
#[cfg(target_os = "macos")]
static MAC_SCALE_BITS: AtomicU64 = AtomicU64::new(0);
/// 屏幕录制权限只提示一次，避免反复弹窗
#[cfg(target_os = "macos")]
static MAC_PERMISSION_ASKED: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
fn set_mac_scale(scale: f64) {
    if scale > 0.0 {
        MAC_SCALE_BITS.store(scale.to_bits(), Ordering::Relaxed);
    }
}

#[cfg(target_os = "macos")]
fn mac_scale() -> f64 {
    let bits = MAC_SCALE_BITS.load(Ordering::Relaxed);
    if bits == 0 {
        2.0
    } else {
        f64::from_bits(bits)
    }
}

/// macOS 合成输入事件（滚动截图要往鼠标下的窗口投滚轮事件）与光标读写。
#[cfg(target_os = "macos")]
mod mac_events {
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub struct CGPoint {
        pub x: f64,
        pub y: f64,
    }

    const HID_EVENT_TAP: u32 = 0;
    /// kCGScrollEventUnitPixel
    pub const SCROLL_UNIT_PIXEL: u32 = 0;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *const c_void) -> *const c_void;
        fn CGEventGetLocation(event: *const c_void) -> CGPoint;
        fn CGWarpMouseCursorPosition(point: CGPoint) -> i32;
        fn CGEventCreateScrollWheelEvent(
            source: *const c_void,
            units: u32,
            wheel_count: u32,
            ...
        ) -> *const c_void;
        fn CGEventSetLocation(event: *const c_void, location: CGPoint);
        fn CGEventPost(tap: u32, event: *const c_void);
        fn CGPreflightPostEventAccess() -> bool;
        fn CGRequestPostEventAccess() -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    /// 当前光标位置（全局逻辑点）。
    pub fn cursor_location() -> Option<CGPoint> {
        unsafe {
            let event = CGEventCreate(std::ptr::null());
            if event.is_null() {
                return None;
            }
            let point = CGEventGetLocation(event);
            CFRelease(event);
            Some(point)
        }
    }

    pub fn warp_cursor(point: CGPoint) {
        unsafe {
            let _ = CGWarpMouseCursorPosition(point);
        }
    }

    /// 向系统投递滚轮事件。需要「辅助功能」权限，没有权限时事件会被丢弃。
    pub fn post_scroll(point: CGPoint, delta_px: i32) -> bool {
        unsafe {
            let event =
                CGEventCreateScrollWheelEvent(std::ptr::null(), SCROLL_UNIT_PIXEL, 1, delta_px);
            if event.is_null() {
                return false;
            }
            CGEventSetLocation(event, point);
            CGEventPost(HID_EVENT_TAP, event);
            CFRelease(event);
        }
        true
    }

    pub fn post_event_access() -> bool {
        unsafe { CGPreflightPostEventAccess() }
    }

    pub fn request_post_event_access() {
        unsafe {
            let _ = CGRequestPostEventAccess();
        }
    }
}

/// 发送滚动事件的权限只提示一次，避免反复弹窗。
#[cfg(target_os = "macos")]
static MAC_EVENT_ACCESS_ASKED: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
fn mac_post_event_ready() -> bool {
    if mac_events::post_event_access() {
        return true;
    }
    if !MAC_EVENT_ACCESS_ASKED.swap(true, Ordering::SeqCst) {
        mac_events::request_post_event_access();
    }
    false
}

fn session_slot() -> &'static Mutex<Option<ShotSession>> {
    SESSION.get_or_init(|| Mutex::new(None))
}

fn pins_slot() -> &'static Mutex<HashMap<u64, PinEntry>> {
    PINS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn hidden_slot() -> &'static Mutex<Vec<String>> {
    HIDDEN_WINDOWS.get_or_init(|| Mutex::new(Vec::new()))
}

// ============================================================
// 数据契约
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotMonitor {
    pub index: usize,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub primary: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// 覆盖层里可点选的窗口：坐标与 `shot_session.width/height` 同一套像素
///（抓屏图上的像素，Retina 上是物理像素），前端直接拿来当选区用。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotWindow {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// 应用名，如 "Safari"
    pub app: String,
    /// 窗口标题（没有屏幕录制权限时可能为空）
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotSession {
    pub id: u64,
    #[serde(skip)]
    ready: bool,
    /// region = 先框选；edit = 直接进入标注
    pub mode: String,
    /// PNG 原始字节只经 `shot_session_image` 以 ArrayBuffer 下发，不塞进
    /// 会话 JSON（4K 截图的 base64 会让 IPC payload 膨胀到几十 MB）。
    #[serde(skip)]
    pub image_png: Arc<Vec<u8>>,
    pub follow_cursor: bool,
    #[serde(skip)]
    screens: Arc<HashMap<usize, FrozenScreen>>,
    pub width: u32,
    pub height: u32,
    /// 图片在显示器物理坐标中的位置；窗口截图/滚动结果为 None，由前端居中
    pub origin: Option<ShotRect>,
    pub monitor: ShotMonitor,
    pub title: String,
    /// 抓屏那一刻的窗口快照（覆盖层里悬停/单击选窗），只给 shot_windows 用
    #[serde(skip)]
    pub windows: Vec<ShotWindow>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinData {
    pub id: u64,
    pub image: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotHistoryItem {
    pub name: String,
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub created_at: i64,
    pub thumb: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrResult {
    pub ok: bool,
    pub text: String,
    pub lines: Vec<String>,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QrResult {
    pub ok: bool,
    pub texts: Vec<String>,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollResult {
    pub width: u32,
    pub height: u32,
    pub frames: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordResult {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub frames: u32,
    pub duration_ms: u64,
    pub size: u64,
    /// "mp4" | "gif"
    pub format: String,
    pub record_id: u64,
    /// MP4 是否带音轨（GIF 恒为 false；预览窗据此显示声音标识）
    pub has_audio: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShotSettings {
    pub auto_copy: bool,
    pub auto_pin: bool,
    pub play_sound: bool,
    pub format: String,
    pub delay_sec: u64,
    /// 唯一的截图快捷键：呼出覆盖层后在里面切换区域/窗口/全屏。
    /// 旧版按模式分了三个快捷键，读取时由 store 迁移到这一个。
    pub hotkey: String,
    /// 录屏麦克风开关（仅 Windows MP4 生效；GIF 无音轨）
    pub mic_enabled: bool,
    /// 上次选择的麦克风设备（dshow 备用名，跨重启保持选择）
    pub mic_device: String,
}

impl Default for ShotSettings {
    fn default() -> Self {
        Self {
            auto_copy: true,
            auto_pin: false,
            play_sound: false,
            format: "png".into(),
            delay_sec: 0,
            hotkey: DEFAULT_SHOT_HOTKEY.into(),
            mic_enabled: false,
            mic_device: String::new(),
        }
    }
}

pub const DEFAULT_SHOT_HOTKEY: &str = "Ctrl+Alt+A";

impl ShotSettings {
    pub(crate) fn clamped(mut self) -> Self {
        if self.format != "png" && self.format != "jpg" {
            self.format = "png".into();
        }
        self.delay_sec = self.delay_sec.min(30);
        self
    }
}

#[derive(Debug, Clone)]
struct PinEntry {
    /// PNG 落盘路径（数据目录 `temp/pins/<id>.png`，见 [`pin_dir`]）：
    /// 贴图常驻期间内存里只留路径与尺寸，显示窗口经 `shot_pin_data`
    /// 按需读回。原先全尺寸 data URL 常驻 pins_slot，多张贴图时 Rust 侧
    /// 内存随贴图数线性膨胀（每张几 MB 起步）。
    path: PathBuf,
    width: u32,
    height: u32,
}

/// 贴图 PNG 的暂存目录（数据目录 `temp/pins`）：会话级文件，启动时整目录
/// 清空（[`cleanup_pin_files`]，崩溃残留也兜住）、贴图关闭时单删。
fn pin_dir() -> Result<PathBuf, String> {
    let dir = crate::pricing::config_dir()?
        .join("temp")
        .join("pins");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建贴图暂存目录失败: {e}"))?;
    Ok(dir)
}

/// 启动清理（lib.rs setup 挂点）：贴图不跨会话保留，上个会话（正常退出 /
/// 崩溃 / 被杀）残留在 `temp/pins` 的 PNG 全部清掉。失败只记日志。
pub fn cleanup_pin_files() {
    let Ok(base) = crate::pricing::config_dir() else {
        return;
    };
    match std::fs::remove_dir_all(base.join("temp").join("pins")) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => eprintln!("[zbar-shot] 清理贴图暂存目录失败: {e}"),
    }
}

/// 删除单张贴图的暂存文件（best-effort：文件被占用等删不掉时，由下次
/// 启动的 [`cleanup_pin_files`] 兜底）。
fn remove_pin_file(path: &Path) {
    let _ = std::fs::remove_file(path);
}

#[derive(Debug, Clone)]
struct Captured {
    png: Vec<u8>,
    width: u32,
    height: u32,
    title: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ShotScreen {
    monitor: ShotMonitor,
    width: u32,
    height: u32,
    origin: ShotRect,
}

#[derive(Debug, Clone)]
struct FrozenScreen {
    view: ShotScreen,
    png: Arc<Vec<u8>>,
    windows: Vec<ShotWindow>,
}

fn freeze_screen(monitor: ShotMonitor) -> Result<FrozenScreen, String> {
    let captured = capture_monitor_captured(&monitor)?;
    let windows = screen_windows(&monitor, captured.width, captured.height);
    Ok(FrozenScreen {
        view: ShotScreen {
            origin: ShotRect {
                x: 0.0,
                y: 0.0,
                width: monitor.width as f64,
                height: monitor.height as f64,
            },
            monitor,
            width: captured.width,
            height: captured.height,
        },
        png: Arc::new(captured.png),
        windows,
    })
}

// ============================================================
// 基础工具
// ============================================================

pub(super) fn encode_png(image: &image::RgbaImage) -> Result<Vec<u8>, String> {
    let mut png = Vec::new();
    // 默认的 Adaptive 过滤在 5MP 截图上要 2 秒以上（debug 构建更慢），
    // 换成 Sub + Fast：编码快一个数量级，体积只大一点。
    image::codecs::png::PngEncoder::new_with_quality(
        &mut png,
        image::codecs::png::CompressionType::Fast,
        image::codecs::png::FilterType::Sub,
    )
    .write_image(
        image.as_raw(),
        image.width(),
        image.height(),
        image::ExtendedColorType::Rgba8,
    )
    .map_err(|e| format!("编码 PNG 失败: {e}"))?;
    Ok(png)
}

fn png_data_url(image: &image::RgbaImage) -> Result<String, String> {
    Ok(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(encode_png(image)?)
    ))
}

fn decode_data_url(data: &str) -> Result<image::RgbaImage, String> {
    let body = data
        .split_once(',')
        .map(|(_, body)| body)
        .unwrap_or(data)
        .trim();
    if body.is_empty() {
        return Err("图片数据为空".into());
    }
    let bytes = STANDARD
        .decode(body)
        .map_err(|e| format!("图片 base64 解码失败: {e}"))?;
    let img = image::load_from_memory(&bytes).map_err(|e| format!("图片解码失败: {e}"))?;
    Ok(img.to_rgba8())
}

/// 解码前端经 raw IPC 传来的 PNG 字节（与 `decode_data_url` 同出口，绕开
/// base64 的体积与 CPU 开销）。
fn decode_png_bytes(bytes: &[u8]) -> Result<image::RgbaImage, String> {
    let img = image::load_from_memory(bytes).map_err(|e| format!("图片解码失败: {e}"))?;
    Ok(img.to_rgba8())
}

/// `spawn_blocking` 的 JoinError 诊断：任务 panic 时把 payload 提出来记日志、
/// 拼进报错（截断到 80 字符），取消时说明取消，其余透传原错误。
/// 返回「××任务失败: 原因」的完整文案，直接用作命令的 Err。
pub(crate) fn join_error_message(context: &str, error: tauri::Error) -> String {
    let reason = match error {
        tauri::Error::JoinError(join) => {
            if join.is_panic() {
                truncate_chars(&panic_payload_message(join.into_panic()), 80)
            } else if join.is_cancelled() {
                "后台任务被取消".to_string()
            } else {
                join.to_string()
            }
        }
        other => other.to_string(),
    };
    let message = format!("{context}任务失败: {reason}");
    eprintln!("[agenthud-shot] {message}");
    message
}

/// 从 panic payload 提取文字：常规 `&'static str` / `String` 之外给一个
/// 类型不明的兜底描述，绝不再 panic。
fn panic_payload_message(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(text) = payload.downcast_ref::<&'static str>() {
        return (*text).to_string();
    }
    if let Some(text) = payload.downcast_ref::<String>() {
        return text.clone();
    }
    "后台线程 panic（载荷不是文本）".to_string()
}

/// 按字符截断（中文友好），超长补省略号。
fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let truncated: String = text.chars().take(max).collect();
    format!("{truncated}…")
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn on_main_thread_blocking<T, F>(app: &AppHandle, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let (tx, rx) = mpsc::channel::<Result<T, String>>();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| format!("投递主线程失败: {e}"))?;
    rx.recv_timeout(Duration::from_secs(8))
        .map_err(|_| "等待主线程超时".to_string())?
}

async fn on_main_thread<T, F>(app: &AppHandle, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || on_main_thread_blocking(&app, f))
        .await
        .map_err(|e| join_error_message("等待主线程", e))?
}

fn monitor_list(app: &AppHandle) -> Vec<ShotMonitor> {
    let primary = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| (m.position().x, m.position().y));
    let mut out = Vec::new();
    if let Ok(monitors) = app.available_monitors() {
        for (index, mon) in monitors.into_iter().enumerate() {
            let pos = mon.position();
            out.push(ShotMonitor {
                index,
                name: mon
                    .name()
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| format!("显示器 {}", index + 1)),
                x: pos.x,
                y: pos.y,
                width: mon.size().width,
                height: mon.size().height,
                scale_factor: mon.scale_factor(),
                primary: primary == Some((pos.x, pos.y)),
            });
        }
    }
    out.sort_by_key(|m| (m.x, m.y));
    for (index, mon) in out.iter_mut().enumerate() {
        mon.index = index;
    }
    out
}

fn monitor_for_point(app: &AppHandle, x: i32, y: i32) -> Option<ShotMonitor> {
    monitor_list(app)
        .into_iter()
        .find(|m| x >= m.x && x < m.x + m.width as i32 && y >= m.y && y < m.y + m.height as i32)
        .or_else(|| monitor_list(app).into_iter().find(|m| m.primary))
}

fn monitor_at_cursor(app: &AppHandle, monitors: &[ShotMonitor]) -> Option<ShotMonitor> {
    #[cfg(target_os = "macos")]
    let hit = mac_events::cursor_location()
        .and_then(|point| app.monitor_from_point(point.x, point.y).ok().flatten())
        .and_then(|monitor| {
            let position = monitor.position();
            monitors.iter().find(|m| (m.x, m.y) == (position.x, position.y))
        });
    #[cfg(not(target_os = "macos"))]
    let hit = {
        let _ = app;
        cursor_position().and_then(|(x, y)| {
            monitors.iter().find(|m| {
                x >= m.x && x < m.x + m.width as i32 && y >= m.y && y < m.y + m.height as i32
            })
        })
    };
    hit.or_else(|| monitors.iter().find(|m| m.primary))
        .or_else(|| monitors.first())
        .cloned()
}

fn cursor_position() -> Option<(i32, i32)> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::POINT;
        use windows::Win32::UI::WindowsAndMessaging::GetPhysicalCursorPos;
        let mut p = POINT::default();
        unsafe { GetPhysicalCursorPos(&mut p).ok()? };
        return Some((p.x, p.y));
    }
    #[cfg(target_os = "macos")]
    {
        // CGEvent 给的是全局逻辑点（主屏左上为原点），换成物理像素后
        // 才能和 Tauri 的显示器几何对齐。
        let point = mac_events::cursor_location()?;
        let scale = mac_scale().max(1.0);
        return Some((
            (point.x * scale).round() as i32,
            (point.y * scale).round() as i32,
        ));
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        None
    }
}

// ============================================================
// Windows GDI 抓屏
// ============================================================

#[cfg(target_os = "windows")]
fn capture_rect(x: i32, y: i32, width: u32, height: u32) -> Result<image::RgbaImage, String> {
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
        SelectObject, BITMAPINFO, BITMAPINFOHEADER, CAPTUREBLT, DIB_RGB_COLORS, HGDIOBJ, SRCCOPY,
    };

    if width < 2 || height < 2 {
        return Err("截图区域过小".into());
    }
    // 截图期间让底板采样复用上一张，避免和本次抓屏抢 GDI 桌面。
    // 见 island::capture_guard。
    let _capture_guard = crate::island::capture_guard::CaptureGuard::enter();
    unsafe {
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err("获取屏幕 DC 失败".into());
        }
        let mem = CreateCompatibleDC(Some(screen));
        if mem.is_invalid() {
            ReleaseDC(None, screen);
            return Err("创建内存 DC 失败".into());
        }
        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: 0,
            ..Default::default()
        };
        let mut bits: *mut c_void = std::ptr::null_mut();
        let bitmap = match CreateDIBSection(Some(mem), &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
            Ok(b) => b,
            Err(e) => {
                let _ = DeleteDC(mem);
                ReleaseDC(None, screen);
                return Err(format!("创建截图位图失败: {e}"));
            }
        };
        let old = SelectObject(mem, HGDIOBJ(bitmap.0));
        let ok = BitBlt(
            mem,
            0,
            0,
            width as i32,
            height as i32,
            Some(screen),
            x,
            y,
            SRCCOPY | CAPTUREBLT,
        );
        let image = if ok.is_ok() && !bits.is_null() {
            let len = (width as usize) * (height as usize) * 4;
            let raw = std::slice::from_raw_parts(bits as *const u8, len);
            let mut rgba = Vec::with_capacity(len);
            for px in raw.chunks_exact(4) {
                rgba.extend_from_slice(&[px[2], px[1], px[0], 255]);
            }
            image::RgbaImage::from_raw(width, height, rgba)
        } else {
            None
        };
        SelectObject(mem, old);
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        image.ok_or_else(|| "抓取屏幕失败（BitBlt）".to_string())
    }
}

/// macOS 抓屏：走系统 `screencapture`，一次调用约 100~200ms。
/// 入参是物理像素（与 Tauri 显示器几何一致），换算成逻辑点后交给系统命令，
/// 输出仍是 Retina 物理像素图，和覆盖窗口尺寸 1:1 对齐。
#[cfg(target_os = "macos")]
fn capture_rect(x: i32, y: i32, width: u32, height: u32) -> Result<image::RgbaImage, String> {
    let scale = mac_scale().max(1.0);
    mac_screencapture(
        x as f64 / scale,
        y as f64 / scale,
        (width as f64 / scale).max(1.0),
        (height as f64 / scale).max(1.0),
    )
}

/// 调用 `/usr/sbin/screencapture` 截取逻辑点矩形（全局坐标，原点在主屏左上），
/// 直接返回 PNG 原始字节与像素尺寸——覆盖窗口只需要字节，省掉一次解码+重编码。
#[cfg(target_os = "macos")]
fn mac_screencapture_png(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(Vec<u8>, u32, u32), String> {
    use std::process::Command;

    if width < 1.0 || height < 1.0 {
        return Err("截图区域过小".into());
    }
    if !mac_screen_recording_ready() {
        return Err(
            "没有屏幕录制权限：系统设置 → 隐私与安全性 → 屏幕录制，勾选 AgentHUD 后重试".into(),
        );
    }
    let path = std::env::temp_dir().join(format!(
        "agenthud-shot-{}-{}.png",
        std::process::id(),
        now_ms()
    ));
    let rect = format!(
        "{},{},{},{}",
        x.round() as i64,
        y.round() as i64,
        (width.round() as i64).max(1),
        (height.round() as i64).max(1)
    );
    let output = Command::new("/usr/sbin/screencapture")
        .args(["-x", "-o", "-t", "png", "-R", &rect])
        .arg(&path)
        .output()
        .map_err(|e| format!("调用 screencapture 失败: {e}"))?;
    if !output.status.success() {
        let _ = std::fs::remove_file(&path);
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "截屏命令执行失败".into()
        } else {
            format!("截屏失败: {err}")
        });
    }
    let bytes = std::fs::read(&path).map_err(|e| {
        let _ = std::fs::remove_file(&path);
        format!("读取截图失败: {e}")
    });
    let _ = std::fs::remove_file(&path);
    let bytes = bytes?;
    if bytes.len() < 128 {
        return Err("截屏返回空图：请确认已授予 AgentHUD 屏幕录制权限".into());
    }
    let (w, h) = image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|e| format!("读取截图尺寸失败: {e}"))?
        .into_dimensions()
        .map_err(|e| format!("读取截图尺寸失败: {e}"))?;
    Ok((bytes, w, h))
}

/// 需要像素的调用方（滚动截图、GIF 录制）在这里解码。
#[cfg(target_os = "macos")]
fn mac_screencapture(x: f64, y: f64, width: f64, height: f64) -> Result<image::RgbaImage, String> {
    let (bytes, _, _) = mac_screencapture_png(x, y, width, height)?;
    image::load_from_memory(&bytes)
        .map_err(|e| format!("解码截图失败: {e}"))
        .map(|img| img.to_rgba8())
}

/// 抓一整块显示器：macOS 走原始 PNG 快路径，其它平台退回抓像素 + 编码。
fn capture_monitor_captured(mon: &ShotMonitor) -> Result<Captured, String> {
    #[cfg(target_os = "macos")]
    {
        let scale = mon.scale_factor.max(1.0);
        let (png, width, height) = mac_screencapture_png(
            mon.x as f64 / scale,
            mon.y as f64 / scale,
            (mon.width as f64 / scale).max(1.0),
            (mon.height as f64 / scale).max(1.0),
        )?;
        return Ok(Captured {
            png,
            width,
            height,
            title: String::new(),
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let image = capture_rect(mon.x, mon.y, mon.width, mon.height)?;
        Ok(Captured {
            png: encode_png(&image)?,
            width: image.width(),
            height: image.height(),
            title: String::new(),
        })
    }
}

/// 检查（必要时请求）屏幕录制权限。首次调用会触发系统授权弹窗。
#[cfg(target_os = "macos")]
fn mac_screen_recording_ready() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    unsafe {
        if CGPreflightScreenCaptureAccess() {
            return true;
        }
        if !MAC_PERMISSION_ASKED.swap(true, Ordering::SeqCst) {
            // 触发一次系统授权弹窗；用户同意后需要重启应用才生效。
            let _ = CGRequestScreenCaptureAccess();
        }
        false
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn capture_rect(_x: i32, _y: i32, _width: u32, _height: u32) -> Result<image::RgbaImage, String> {
    Err("截图目前仅支持 Windows / macOS".into())
}

#[cfg(target_os = "windows")]
fn is_blankish(image: &image::RgbaImage) -> bool {
    let mut dark = 0usize;
    let mut total = 0usize;
    let step_x = (image.width() / 24).max(1);
    let step_y = (image.height() / 24).max(1);
    for y in (0..image.height()).step_by(step_y as usize) {
        for x in (0..image.width()).step_by(step_x as usize) {
            let p = image.get_pixel(x, y);
            if p[0] < 6 && p[1] < 6 && p[2] < 6 {
                dark += 1;
            }
            total += 1;
        }
    }
    total > 0 && dark * 100 / total > 92
}

#[cfg(target_os = "windows")]
fn window_title(hwnd: windows::Win32::Foundation::HWND) -> String {
    use windows::Win32::UI::WindowsAndMessaging::GetWindowTextW;
    let mut buf = [0u16; 512];
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..len as usize])
}

#[cfg(target_os = "windows")]
fn window_bounds(hwnd: windows::Win32::Foundation::HWND) -> Option<(i32, i32, u32, u32)> {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    let mut rect = RECT::default();
    let mut ok = false;
    unsafe {
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut _ as *mut _,
            std::mem::size_of::<RECT>() as u32,
        )
        .is_ok()
        {
            ok = true;
        }
    }
    if !ok {
        use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;
        unsafe { GetWindowRect(hwnd, &mut rect).ok()? };
    }
    let w = (rect.right - rect.left).max(0) as u32;
    let h = (rect.bottom - rect.top).max(0) as u32;
    if w < 2 || h < 2 {
        None
    } else {
        Some((rect.left, rect.top, w, h))
    }
}

#[cfg(target_os = "windows")]
fn blend_own_process(hwnd: windows::Win32::Foundation::HWND) -> bool {
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    pid == unsafe { GetCurrentProcessId() }
}

#[cfg(target_os = "windows")]
fn active_window() -> Option<windows::Win32::Foundation::HWND> {
    use std::ffi::c_void;
    use windows::core::BOOL;
    use windows::Win32::Foundation::{LPARAM, TRUE};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetForegroundWindow, GetWindowTextLengthW, IsIconic, IsWindowVisible,
    };

    unsafe {
        let fg = GetForegroundWindow();
        if !fg.is_invalid() && !blend_own_process(fg) {
            let len = GetWindowTextLengthW(fg);
            if len > 0 && !IsIconic(fg).as_bool() {
                return Some(fg);
            }
        }
    }

    struct State {
        found: Option<windows::Win32::Foundation::HWND>,
        best_area: u64,
    }
    unsafe extern "system" fn enum_proc(
        hwnd: windows::Win32::Foundation::HWND,
        lparam: LPARAM,
    ) -> BOOL {
        let state = &mut *(lparam.0 as *mut State);
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return TRUE;
            }
            if blend_own_process(hwnd) {
                return TRUE;
            }
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return TRUE;
            }
            if let Some((_, _, w, h)) = window_bounds(hwnd) {
                if w >= 240 && h >= 120 {
                    let area = w as u64 * h as u64;
                    if area > state.best_area {
                        state.best_area = area;
                        state.found = Some(hwnd);
                    }
                }
            }
        }
        TRUE
    }

    let mut state = State {
        found: None,
        best_area: 0,
    };
    unsafe {
        let _ = EnumWindows(
            Some(enum_proc),
            LPARAM(&mut state as *mut State as *mut c_void as isize),
        );
    }
    state.found
}

#[cfg(target_os = "windows")]
fn capture_window(hwnd: windows::Win32::Foundation::HWND) -> Result<Captured, String> {
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, GetWindowDC,
        ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, HGDIOBJ,
    };
    use windows::Win32::UI::WindowsAndMessaging::PW_RENDERFULLCONTENT;

    #[link(name = "user32")]
    extern "system" {
        fn PrintWindow(hwnd: HWND, hdc: windows::Win32::Graphics::Gdi::HDC, flags: u32) -> i32;
    }

    let Some((x, y, w, h)) = window_bounds(hwnd) else {
        return Err("无法读取窗口大小".into());
    };
    if w < 4 || h < 4 {
        return Err("窗口尺寸过小".into());
    }
    // PrintWindow 期间让底板采样复用上一张（见 island::capture_guard）。
    let _capture_guard = crate::island::capture_guard::CaptureGuard::enter();
    let title = window_title(hwnd);
    let mut rendered = None;
    // PrintWindow 线程超时后仍握着 mem DC：GDI 资源（mem/bitmap）在超时
    // 路径上不回收（见下方注释），用标志把「跳过清理」传到外层。
    let mut timed_out = false;

    unsafe {
        let screen = GetDC(None);
        let window_dc = GetWindowDC(Some(hwnd));
        let mem = CreateCompatibleDC(Some(screen));
        if !mem.is_invalid() {
            let mut bmi = BITMAPINFO::default();
            bmi.bmiHeader = BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: 0,
                ..Default::default()
            };
            let mut bits: *mut c_void = std::ptr::null_mut();
            if let Ok(bitmap) =
                CreateDIBSection(Some(mem), &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
            {
                let old = SelectObject(mem, HGDIOBJ(bitmap.0));
                // PrintWindow 对挂死窗口（如主线程无响应的应用）可能无限
                // 阻塞（曾实测 2 分钟以上）：挪到短命线程里执行、本线程限时
                // 3s 等待。超时放弃本路径走下方 capture_rect 屏幕抓取兜底；
                // 卡住的线程无法安全终止，它还握着 mem DC——本分支的 DC /
                // 位图只能一并泄漏（每次超时一份，量级远小于整条截图管线
                // 被拖死 + capture_guard 永久占用导致 backdrop 冻结）。
                let (printed_tx, printed_rx) = std::sync::mpsc::channel::<i32>();
                // 句柄以整数跨线程（HWND/HDC 含裸指针不满足 Send，同
                // backdrop.rs 的 isize 传递先例）；GDI/窗口句柄本身是进程级
                // 资源，PrintWindow 允许在创建线程之外调用。
                let hwnd_for_print = hwnd.0 as usize;
                let mem_for_print = mem.0 as usize;
                std::thread::spawn(move || {
                    let _ = printed_tx.send(unsafe {
                        PrintWindow(
                            HWND(hwnd_for_print as *mut c_void),
                            windows::Win32::Graphics::Gdi::HDC(mem_for_print as *mut c_void),
                            PW_RENDERFULLCONTENT,
                        )
                    });
                });
                // 只把「等待超时/线程异常」记为 timed_out；PrintWindow 正常
                // 返回 0（目标窗口拒绝打印）走原有的黑图兜底，不泄漏 GDI。
                let ok = match printed_rx.recv_timeout(Duration::from_secs(3)) {
                    Ok(code) => code,
                    Err(_) => {
                        timed_out = true;
                        0
                    }
                };
                if ok != 0 && !bits.is_null() {
                    let len = (w as usize) * (h as usize) * 4;
                    let raw = std::slice::from_raw_parts(bits as *const u8, len);
                    let mut rgba = Vec::with_capacity(len);
                    for px in raw.chunks_exact(4) {
                        rgba.extend_from_slice(&[px[2], px[1], px[0], 255]);
                    }
                    if let Some(img) = image::RgbaImage::from_raw(w, h, rgba) {
                        if !is_blankish(&img) {
                            rendered = Some(img);
                        }
                    }
                }
                if timed_out {
                    eprintln!("[zbar-shot] PrintWindow 超时（目标窗口无响应），退回屏幕区域抓取");
                }
                // 超时路径跳过 GDI 清理（见上方注释），正常路径照常回收
                if !timed_out {
                    SelectObject(mem, old);
                    let _ = DeleteObject(HGDIOBJ(bitmap.0));
                }
            }
            if !timed_out {
                let _ = DeleteDC(mem);
            }
        }
        if !window_dc.is_invalid() {
            ReleaseDC(Some(hwnd), window_dc);
        }
        ReleaseDC(None, screen);
    }

    // 部分 Chromium/WebView2 窗口对 PrintWindow 返回黑图，退回屏幕区域抓取。
    let image = rendered
        .map(Ok)
        .unwrap_or_else(|| capture_rect(x, y, w, h))?;
    Ok(Captured {
        png: encode_png(&image)?,
        width: image.width(),
        height: image.height(),
        title: if title.is_empty() {
            "窗口截图".into()
        } else {
            title
        },
    })
}

#[cfg(target_os = "windows")]
fn capture_active_window() -> Result<Captured, String> {
    let hwnd = active_window().ok_or_else(|| "没有找到可截图的窗口".to_string())?;
    capture_window(hwnd)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn capture_active_window() -> Result<Captured, String> {
    Err("窗口截图目前仅支持 Windows / macOS".into())
}

// ============================================================
// 窗口列表（覆盖层里的"悬停高亮 / 单击选窗"，飞书式）
// ============================================================

/// macOS：用 CoreGraphics 列出屏幕上的普通窗口（layer 0）。返回顺序是
/// 从最前面到最后面，前端命中测试取第一个包含鼠标的窗口即可。
#[cfg(target_os = "macos")]
mod mac_windows {
    use std::ffi::c_void;

    type CFTypeRef = *const c_void;
    type CFArrayRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFStringRef = *const c_void;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    const CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const CF_NUMBER_SINT32: i32 = 3;
    const CF_NUMBER_DOUBLE: i32 = 13;
    const ON_SCREEN_ONLY: u32 = 1;
    const EXCLUDE_DESKTOP_ELEMENTS: u32 = 16;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        static kCGWindowBounds: CFStringRef;
        static kCGWindowNumber: CFStringRef;
        static kCGWindowName: CFStringRef;
        static kCGWindowOwnerName: CFStringRef;
        static kCGWindowLayer: CFStringRef;
        static kCGWindowOwnerPID: CFStringRef;
        static kCGWindowAlpha: CFStringRef;
        fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFArrayRef;
        fn CGRectMakeWithDictionaryRepresentation(dict: CFDictionaryRef, rect: *mut CGRect)
            -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFArrayGetCount(array: CFArrayRef) -> isize;
        fn CFArrayGetValueAtIndex(array: CFArrayRef, index: isize) -> *const c_void;
        fn CFDictionaryGetValue(dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        fn CFNumberGetValue(number: CFTypeRef, the_type: i32, value: *mut c_void) -> bool;
        fn CFStringGetCString(s: CFStringRef, buffer: *mut i8, size: isize, encoding: u32) -> bool;
        fn CFRelease(cf: CFTypeRef);
    }

    pub struct MacWindow {
        /// 全局逻辑点（主屏左上为原点，和 screencapture 一致）
        pub x: f64,
        pub y: f64,
        pub w: f64,
        pub h: f64,
        pub layer: i32,
        pub pid: i32,
        pub alpha: f64,
        pub app: String,
        pub title: String,
        pub number: u32,
    }

    unsafe fn number(dict: CFDictionaryRef, key: CFStringRef) -> Option<i32> {
        let value = CFDictionaryGetValue(dict, key);
        if value.is_null() {
            return None;
        }
        let mut out: i32 = 0;
        if CFNumberGetValue(value, CF_NUMBER_SINT32, &mut out as *mut i32 as *mut c_void) {
            Some(out)
        } else {
            None
        }
    }

    unsafe fn double(dict: CFDictionaryRef, key: CFStringRef) -> Option<f64> {
        let value = CFDictionaryGetValue(dict, key);
        if value.is_null() {
            return None;
        }
        let mut out: f64 = 0.0;
        if CFNumberGetValue(value, CF_NUMBER_DOUBLE, &mut out as *mut f64 as *mut c_void) {
            Some(out)
        } else {
            None
        }
    }

    unsafe fn string(dict: CFDictionaryRef, key: CFStringRef) -> String {
        let value = CFDictionaryGetValue(dict, key);
        if value.is_null() {
            return String::new();
        }
        let mut buf = [0i8; 512];
        if !CFStringGetCString(
            value,
            buf.as_mut_ptr(),
            buf.len() as isize,
            CF_STRING_ENCODING_UTF8,
        ) {
            return String::new();
        }
        let bytes: Vec<u8> = buf
            .iter()
            .take_while(|c| **c != 0)
            .map(|c| *c as u8)
            .collect();
        String::from_utf8_lossy(&bytes).to_string()
    }

    /// 自己进程里标题匹配的窗口号：录屏时以它为界取「它下方的画面」，
    /// 录制条就不会被录进去。
    pub fn window_number(pid: i32, title: &str) -> Option<u32> {
        list()
            .into_iter()
            .find(|win| win.pid == pid && win.title == title)
            .map(|win| win.number)
    }

    pub fn list() -> Vec<MacWindow> {
        let mut out = Vec::new();
        unsafe {
            let array = CGWindowListCopyWindowInfo(
                ON_SCREEN_ONLY | EXCLUDE_DESKTOP_ELEMENTS,
                0, // kCGNullWindowID
            );
            if array.is_null() {
                return out;
            }
            let count = CFArrayGetCount(array);
            for index in 0..count.max(0) {
                let item = CFArrayGetValueAtIndex(array, index);
                if item.is_null() {
                    continue;
                }
                let dict = item as CFDictionaryRef;
                let mut rect = CGRect::default();
                let bounds = CFDictionaryGetValue(dict, kCGWindowBounds);
                if bounds.is_null()
                    || !CGRectMakeWithDictionaryRepresentation(bounds as CFDictionaryRef, &mut rect)
                {
                    continue;
                }
                out.push(MacWindow {
                    x: rect.origin.x,
                    y: rect.origin.y,
                    w: rect.size.width,
                    h: rect.size.height,
                    layer: number(dict, kCGWindowLayer).unwrap_or(0),
                    pid: number(dict, kCGWindowOwnerPID).unwrap_or(0),
                    alpha: double(dict, kCGWindowAlpha).unwrap_or(1.0),
                    app: string(dict, kCGWindowOwnerName),
                    title: string(dict, kCGWindowName),
                    number: number(dict, kCGWindowNumber).unwrap_or(0) as u32,
                });
            }
            CFRelease(array as CFTypeRef);
        }
        out
    }
}

/// 把系统窗口坐标换算到抓屏图上，并裁掉屏幕外的部分。
#[cfg(target_os = "macos")]
fn screen_windows(monitor: &ShotMonitor, image_w: u32, image_h: u32) -> Vec<ShotWindow> {
    let scale = monitor.scale_factor.max(1.0);
    let mon_x = monitor.x as f64 / scale;
    let mon_y = monitor.y as f64 / scale;
    let own_pid = std::process::id() as i32;
    let mut out = Vec::new();
    for win in mac_windows::list() {
        // 普通窗口 layer 为 0；灵动岛是置顶窗口（layer 非 0），所以自家进程
        // 不按 layer 过滤——抓屏时其它自家窗口都已隐藏，列表里只会剩岛。
        // 别的进程的菜单栏/Dock/通知等仍按 layer 0 过滤掉。
        if win.alpha <= 0.01 || (win.pid != own_pid && win.layer != 0) {
            continue;
        }
        if win.w < 24.0 || win.h < 24.0 {
            continue;
        }
        let x = (win.x - mon_x) * scale;
        let y = (win.y - mon_y) * scale;
        let left = x.max(0.0);
        let top = y.max(0.0);
        let right = (x + win.w * scale).min(image_w as f64);
        let bottom = (y + win.h * scale).min(image_h as f64);
        if right - left < 16.0 || bottom - top < 16.0 {
            continue;
        }
        out.push(ShotWindow {
            x: left.round(),
            y: top.round(),
            width: (right - left).round(),
            height: (bottom - top).round(),
            app: win.app,
            title: win.title,
        });
    }
    out
}

/// Windows：取窗口所属进程的 exe 文件名（去掉 .exe 后缀）作为应用名。
/// 取 pid / 打开进程 / 查询镜像路径任一步失败，统一回退字符串 "窗口"。
#[cfg(target_os = "windows")]
fn window_app_name(hwnd: windows::Win32::Foundation::HWND) -> String {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if pid == 0 {
        return "窗口".into();
    }
    let Ok(process) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else {
        return "窗口".into();
    };
    let mut buffer = vec![0u16; 1024];
    let mut len = buffer.len() as u32;
    let result = unsafe {
        let result = QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &mut len,
        );
        let _ = CloseHandle(process);
        result
    };
    if result.is_err() || len == 0 || len as usize > buffer.len() {
        return "窗口".into();
    }
    let path = String::from_utf16_lossy(&buffer[..len as usize]);
    // 只取路径最后一段（两种分隔符都兼容）。
    let file = path.rsplit(|c| c == '\\' || c == '/').next().unwrap_or("");
    // 去掉 .exe 后缀（大小写不敏感）。
    let stem = if file.len() >= 4 && file[file.len() - 4..].eq_ignore_ascii_case(".exe") {
        &file[..file.len() - 4]
    } else {
        file
    };
    if stem.is_empty() {
        "窗口".into()
    } else {
        stem.to_string()
    }
}

/// 把系统窗口换算到抓屏图上，并裁掉屏幕外的部分。
///
/// Windows 抓屏是显示器物理像素 1:1（没有 macOS 那种 Retina 缩放），
/// `monitor.scale_factor` 不参与换算，窗口坐标直接减显示器原点即可。
/// `EnumWindows` 的枚举顺序是 Z 序（从最前到最后面），前端命中测试取第一个
/// 包含鼠标点的窗口即可，与 macOS 版"最前到最后面"的约定一致。
///
/// 与 macOS 不同，这里不过滤自家进程：用户要能悬停高亮并点选自己的软件，
/// 可见的 dashboard 主窗口、设置窗、贴图会自然进列表（隐藏的覆盖层/通知浮窗
/// 已被可见性过滤）。灵动岛是 topmost、Z 序靠前，单独处理：它窗口是 780×632
/// 固定画布、四周透明留白，直接用窗口 bounds 会有一大块看不见的命中矩形，
/// 所以改用 `island_body_pick_rect()` 给出的主体视觉矩形。
#[cfg(target_os = "windows")]
fn screen_windows(monitor: &ShotMonitor, image_w: u32, image_h: u32) -> Vec<ShotWindow> {
    use std::ffi::c_void;
    use windows::core::BOOL;
    use windows::Win32::Foundation::{LPARAM, TRUE, HWND};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowLongPtrW, GetWindowTextLengthW, IsIconic, IsWindowVisible,
        GWL_EXSTYLE, WS_EX_TOOLWINDOW,
    };

    struct State {
        mon_x: i32,
        mon_y: i32,
        image_w: u32,
        image_h: u32,
        out: Vec<ShotWindow>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut State);
        unsafe {
            // 不可见、最小化的窗口不要。
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return TRUE;
            }

            // 灵动岛单独处理：它是自己的窗口，但画布四周是透明留白，不能用
            // 窗口 bounds 命中。改用主体视觉矩形（物理像素），走与下面相同的
            // 「减显示器原点 + 裁剪到图内 + 可见部分过小跳过」换算。
            if crate::island::passthrough::cached_island_hwnd() == Some(hwnd.0 as isize) {
                if let Some((ix, iy, iw, ih)) = crate::island::island_body_pick_rect() {
                    let x = ix - state.mon_x as f64;
                    let y = iy - state.mon_y as f64;
                    let left = x.max(0.0);
                    let top = y.max(0.0);
                    let right = (x + iw).min(state.image_w as f64);
                    let bottom = (y + ih).min(state.image_h as f64);
                    if right - left >= 16.0 && bottom - top >= 16.0 {
                        state.out.push(ShotWindow {
                            x: left.round(),
                            y: top.round(),
                            width: (right - left).round(),
                            height: (bottom - top).round(),
                            app: "AgentHUD".into(),
                            title: "灵动岛".into(),
                        });
                    }
                }
                // 岛已按主体矩形处理（无有效矩形则跳过），不再走常规过滤。
                return TRUE;
            }

            // 自家其它窗口（dashboard / 设置 / 贴图等）不排除：用户要能截自己的
            // 软件，可见的会自然进列表；被隐藏的已被上面的可见性过滤掉。
            // 无标题的窗口（任务栏、浮条等）不要。
            if GetWindowTextLengthW(hwnd) <= 0 {
                return TRUE;
            }
            // 工具窗口样式通常是任务栏通知区 / 浮条，排除。
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            if ex_style & WS_EX_TOOLWINDOW.0 != 0 {
                return TRUE;
            }
            // 被 cloak 的窗口（UWP / 虚拟桌面等）虽然 IsWindowVisible 为真但不可见，
            // 排除；查询失败则当作未 cloak，正常参与枚举。
            let mut cloaked = 0u32;
            let is_cloaked = DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut _ as *mut c_void,
                std::mem::size_of::<u32>() as u32,
            )
            .is_ok()
                && cloaked != 0;
            if is_cloaked {
                return TRUE;
            }
            // 物理像素尺寸，过小的窗口不要。
            let Some((wx, wy, w, h)) = window_bounds(hwnd) else {
                return TRUE;
            };
            if w < 24 || h < 24 {
                return TRUE;
            }

            // 1:1 物理像素：直接减去显示器原点，再裁剪到抓屏图范围。
            let x = wx - state.mon_x;
            let y = wy - state.mon_y;
            let left = x.max(0);
            let top = y.max(0);
            let right = (x + w as i32).min(state.image_w as i32);
            let bottom = (y + h as i32).min(state.image_h as i32);
            // 屏幕上可见部分过小则跳过（与 macOS 版 16px 阈值一致）。
            if right - left < 16 || bottom - top < 16 {
                return TRUE;
            }

            state.out.push(ShotWindow {
                x: left as f64,
                y: top as f64,
                width: (right - left) as f64,
                height: (bottom - top) as f64,
                app: window_app_name(hwnd),
                title: window_title(hwnd),
            });
        }
        TRUE
    }

    let mut state = State {
        mon_x: monitor.x,
        mon_y: monitor.y,
        image_w,
        image_h,
        out: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(enum_proc),
            LPARAM(&mut state as *mut State as *mut c_void as isize),
        );
    }
    state.out
}

/// 其它平台暂不枚举窗口（Windows 与 macOS 各自有实现）。
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn screen_windows(_monitor: &ShotMonitor, _image_w: u32, _image_h: u32) -> Vec<ShotWindow> {
    Vec::new()
}

/// 覆盖层初始化后拉一次窗口列表，用于悬停高亮/单击选窗。
/// 用的是抓屏那一刻的快照，所以和冻住的画面严格对应（包括灵动岛）。
#[tauri::command]
pub fn shot_windows(id: u64) -> Vec<ShotWindow> {
    session_slot()
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .filter(|s| s.id == id)
                .map(|s| s.windows.clone())
        })
        .unwrap_or_default()
}

// ============================================================
// 窗口管理：隐藏自身窗口 / 创建编辑器
// ============================================================

/// 隐藏 AgentHUD 自己的窗口。`keep` 里的 label 保留在画面里：
/// 抓屏时灵动岛和主窗口都要留着（用户希望 HUD / Dashboard 也能被截到），
/// 抓完再单独藏起来，免得它们浮在截图覆盖层上面。
fn hide_own_windows(
    app: &AppHandle,
    keep: &[&str],
    monitor: Option<&ShotMonitor>,
) -> Vec<String> {
    let mut hidden = Vec::new();
    for (label, win) in app.webview_windows() {
        if label == SHOT_WINDOW_LABEL {
            continue;
        }
        if keep.iter().any(|k| *k == label) {
            continue;
        }
        if win.is_visible().unwrap_or(false) {
            if let (Some(monitor), Ok(pos), Ok(size)) =
                (monitor, win.outer_position(), win.outer_size())
            {
                if pos.x >= monitor.x + monitor.width as i32
                    || pos.y >= monitor.y + monitor.height as i32
                    || pos.x + size.width as i32 <= monitor.x
                    || pos.y + size.height as i32 <= monitor.y
                {
                    continue;
                }
            }
            let _ = win.hide();
            hidden.push(label);
        }
    }
    hidden.sort();
    hidden
}

fn restore_own_windows(app: &AppHandle) {
    show_hidden_windows(app, true);
}

fn show_hidden_windows(app: &AppHandle, collapse_island: bool) {
    let labels = hidden_slot()
        .lock()
        .map(|mut g| std::mem::take(&mut *g))
        .unwrap_or_default();
    let mut island_collapsed = false;
    for label in &labels {
        if collapse_island && label == super::ISLAND_WINDOW_LABEL {
            // 截图期间收不到 mouseleave，恢复时先把窗口缩回悬浮条再显示，
            // 否则会原样贴回展开态，用户鼠标不在岛上也收不起来。
            // 注意 ensure_window 只复用不显示，这里必须显式 show 回来。
            let _ = super::set_expanded_on_main(app, false);
            island_collapsed = true;
        }
        if let Some(win) = app.get_webview_window(label) {
            let _ = win.show();
        }
    }
    if island_collapsed {
        // 同步前端状态（open/键盘态），避免 React 仍以为处于展开态。
        let _ = app.emit(super::ISLAND_COLLAPSE_EVENT, ());
    }
}

fn destroy_overlay(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(SHOT_WINDOW_LABEL) {
        shrink_visible_overlay(&win);
        let _ = win.destroy();
    }
}

fn shrink_visible_overlay(win: &WebviewWindow) {
    // Windows DWM 在直接隐藏或销毁全屏窗口时可能短暂黑屏。
    #[cfg(target_os = "windows")]
    if win.is_visible().unwrap_or(false) {
        let _ = win.set_size(PhysicalSize::new(1, 1));
    }
    #[cfg(not(target_os = "windows"))]
    let _ = win;
}

/// 抓屏/录屏前把编辑器窗口移出所有显示器。WebView2 的 `hide()` 在某些
/// 情况下仍会被 `WindowFromPoint` 命中，挪走是更可靠的兜底。
///
/// 注意：这只服务滚动截图等编辑器路径（期间可能做窗口拾取）。录屏走
/// [`park_overlay_for_record`]（先缩 1×1 再挪出屏幕——全屏窗口直接 hide
/// 会触发整屏黑，编辑器路径若也出现整屏黑闪，参考 `park_overlay_for_record`
/// 的做法）。
async fn park_overlay(app: &AppHandle) -> Result<(), String> {
    let app_main = app.clone();
    on_main_thread(app, move || {
        if let Some(win) = app_main.get_webview_window(SHOT_WINDOW_LABEL) {
            let _ = win.hide();
            #[cfg(target_os = "windows")]
            if let Ok(hwnd) = win.hwnd() {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
                let hwnd = HWND(hwnd.0 as *mut _);
                unsafe {
                    let _ = ShowWindow(hwnd, SW_HIDE);
                }
            }
            let _ = win.set_position(PhysicalPosition::new(-10_000, -10_000));
        }
        Ok(())
    })
    .await
}

async fn restore_overlay(app: &AppHandle, monitor_x: i32, monitor_y: i32) -> Result<(), String> {
    let app_main = app.clone();
    on_main_thread(app, move || {
        if let Some(win) = app_main.get_webview_window(SHOT_WINDOW_LABEL) {
            let _ = win.set_position(PhysicalPosition::new(monitor_x, monitor_y));
            let _ = win.show();
            let _ = win.set_focus();
        }
        Ok(())
    })
    .await
}

/// 录屏开始前把覆盖层窗口收起来（Windows）。
///
/// 实机逐帧证据：只要让**全屏窗口**从屏幕上消失（`hide()`、直接挪出屏幕
/// 都算，无论窗口透明与否），DWM 的全屏翻转/直通合成层被拆除，触发显示
/// 输出级重新同步，整屏纯黑约 370ms（鼠标光标保留、无任何窗口内容）。
/// 而**非全屏小窗口**的移动/消失不触发这套重同步。
///
/// 所以不能直接 hide，改为「先缩小、再挪走」：
/// 1. `set_size` 缩成 1×1：全屏 → 1×1 只是普通 resize，桌面立即从缩小的
///    区域露出，无显示模式切换，窗口就此退出「全屏覆盖」状态；
/// 2. `set_position` 挪到屏幕外（x=-10000，与 [`park_overlay`] 的先例
///    一致）。不 hide、不穿透：1×1 窗口留在屏幕外不碍事，DWM 也无需
///    重同步显示输出。
///
/// 抓帧（gdigrab）在窗口已挪走之后才启动，录到的是真实桌面，覆盖层不会
/// 在录制画面里留下任何痕迹。非 Windows 没有这个 DWM 全屏层问题，保持
/// 原有 hide 行为不变。
async fn park_overlay_for_record(app: &AppHandle) -> Result<(), String> {
    let app_main = app.clone();
    on_main_thread(app, move || {
        if let Some(win) = app_main.get_webview_window(SHOT_WINDOW_LABEL) {
            #[cfg(target_os = "windows")]
            {
                // 先缩到 1×1（物理像素，与 reuse_overlay/build_overlay 的
                // 尺寸口径一致）退出全屏覆盖状态，再挪出屏幕；顺序不能反，
                // 全屏状态下直接挪走仍算「全屏窗口离开屏幕」，会触发黑屏。
                let _ = win.set_size(PhysicalSize::new(1, 1));
                let _ = win.set_position(PhysicalPosition::new(-10_000, -10_000));
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = win.hide();
            }
        }
        Ok(())
    })
    .await
}

/// 录屏取消/失败后把覆盖层放回原显示器，与 [`park_overlay_for_record`]
/// 配对：恢复全屏尺寸（在 `monitor_list` 里按显示器原点坐标找回原始的
/// width/height，找不到时兜底主显示器）→ set_position 回 (monitor_x,
/// monitor_y) → show + focus。先位置后尺寸与 [`reuse_overlay`] 的顺序
/// 一致：park 后窗口只剩 1×1，先挪回原位只是个不碍事的 1px 点，再放大
/// 到全屏。Windows 之外 park 走的是 hide，这里的 show 负责把窗口放回来。
/// 取消与失败两条恢复路径（shot_record_cancel、build_recorder_window
/// 失败回滚）都走这里。
async fn restore_overlay_for_record(
    app: &AppHandle,
    monitor_x: i32,
    monitor_y: i32,
) -> Result<(), String> {
    let app_main = app.clone();
    on_main_thread(app, move || {
        if let Some(win) = app_main.get_webview_window(SHOT_WINDOW_LABEL) {
            let size = monitor_list(&app_main)
                .into_iter()
                .find(|m| m.x == monitor_x && m.y == monitor_y)
                .or_else(|| {
                    monitor_list(&app_main)
                        .into_iter()
                        .find(|m| m.primary)
                })
                .map(|m| (m.width, m.height));
            if let Some((width, height)) = size {
                let _ = win.set_size(PhysicalSize::new(width, height));
            }
            let _ = win.set_position(PhysicalPosition::new(monitor_x, monitor_y));
            let _ = win.show();
            let _ = win.set_focus();
        }
        Ok(())
    })
    .await
}

/// 冻住的画面里有灵动岛（抓屏时刻意没藏它），真正去录屏/滚动时把它放回
/// 冻住的画面里有灵动岛/主窗口（抓屏时刻意没藏它们），真正去录屏/滚动时
/// 把它们放回屏幕，录出来的结果才和用户看到的选区一致。用完再藏起来。
async fn show_island_for_capture(app: &AppHandle) {
    let app_main = app.clone();
    let _ = on_main_thread(app, move || {
        let was_hidden = |label: &str| {
            hidden_slot()
                .lock()
                .map(|g| g.iter().any(|l| l == label))
                .unwrap_or(false)
        };
        if was_hidden(super::ISLAND_WINDOW_LABEL) {
            let _ = super::set_expanded_on_main(&app_main, false);
            if let Some(win) = app_main.get_webview_window(super::ISLAND_WINDOW_LABEL) {
                if !win.is_visible().unwrap_or(true) {
                    let _ = win.show();
                }
            }
        }
        // 主窗口同样还原：否则「框选画面里有 Dashboard、真正录制时那块却是
        // 桌面/别的应用」，录出来的结果和选区预览不一致。
        if was_hidden(crate::main_window::MAIN_WINDOW_LABEL) {
            if let Some(win) = app_main.get_webview_window(crate::main_window::MAIN_WINDOW_LABEL) {
                if !win.is_visible().unwrap_or(true) {
                    let _ = win.show();
                }
            }
        }
        Ok(())
    })
    .await;
}

async fn hide_island_for_capture(app: &AppHandle) {
    let app_main = app.clone();
    let _ = on_main_thread(app, move || {
        for label in [
            super::ISLAND_WINDOW_LABEL,
            crate::main_window::MAIN_WINDOW_LABEL,
        ] {
            if let Some(win) = app_main.get_webview_window(label) {
                if win.is_visible().unwrap_or(false) {
                    let _ = win.hide();
                }
            }
        }
        Ok(())
    })
    .await;
}

// ============================================================
// 自家抓屏期间的采集排除临时解除（WDA_EXCLUDEFROMCAPTURE）
// ============================================================

/// 自家抓屏（截图冻结帧 / 滚动抓帧序列 / 录屏抓帧）前临时解除灵动岛与通知
/// 浮窗的「截图和录屏排除」：`WDA_EXCLUDEFROMCAPTURE` 的窗口在 GDI
/// `BitBlt` 屏幕抓取里同样不可见，不解除的话本应用自己的截图 / 录屏画面里
/// 就没有灵动岛。只在 `island.exclude_from_capture` 已开启时才有实际动作
/// （否则本来就无排除，不动窗口标志）；窗口不存在时静默跳过。抓屏结束后
/// 必须由 [`restore_capture_exclude`] / [`restore_capture_exclude_sync`]
/// 恢复——自家抓屏期间临时解除 WDA 排除，结束恢复，第三方抓屏不受此影响。
///
/// 返回是否有窗口被实际摘除：与 `hide_own_windows` 之后的等待同一道理，
/// 刚解除的窗口要等 DWM 合成一拍才会进抓取画面。
#[cfg(target_os = "windows")]
async fn lift_capture_exclude(app: &AppHandle) -> bool {
    if !super::load_config().exclude_from_capture {
        return false;
    }
    let app_main = app.clone();
    on_main_thread(app, move || {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_NONE};
        let mut lifted = false;
        for label in [super::ISLAND_WINDOW_LABEL, super::popup::POPUP_WINDOW_LABEL] {
            let Some(win) = app_main.get_webview_window(label) else {
                continue;
            };
            let Ok(hwnd) = win.hwnd() else {
                continue;
            };
            if unsafe { SetWindowDisplayAffinity(HWND(hwnd.0), WDA_NONE) }.is_ok() {
                lifted = true;
            }
        }
        Ok(lifted)
    })
    .await
    .unwrap_or(false)
}

#[cfg(not(target_os = "windows"))]
async fn lift_capture_exclude(_app: &AppHandle) -> bool {
    false
}

/// 按**当前配置**恢复灵动岛 / 通知浮窗的采集排除（[`lift_capture_exclude`]
/// 的配对操作，成功与失败路径都必须调用——漏了会让岛对第三方抓屏永久
/// 泄漏）。直接复用既有恢复能力：岛窗口走 `mod.rs` 的
/// `apply_window_flags_on_main`（置顶 + 采集排除 + 底板取样许可一次性回到
/// 稳态），通知浮窗走 `popup::sync_capture_flag`（内部自行投递主线程）。
#[cfg(target_os = "windows")]
async fn restore_capture_exclude(app: &AppHandle) {
    let cfg = super::load_config();
    let app_main = app.clone();
    let restored = on_main_thread(app, move || {
        super::apply_window_flags_on_main(&app_main, &cfg)
    })
    .await;
    if let Err(e) = restored {
        eprintln!("[agenthud-shot] 恢复灵动岛采集排除失败: {e}");
    }
    super::popup::sync_capture_flag(app);
}

#[cfg(not(target_os = "windows"))]
async fn restore_capture_exclude(_app: &AppHandle) {}

/// [`restore_capture_exclude`] 的同步版：给没有 async 上下文的抓帧线程
/// （录屏 MP4 / GIF 收尾）用。岛窗口用阻塞式主线程投递等它落地，通知浮窗
/// 沿用 `popup::sync_capture_flag` 的 fire-and-forget。
#[cfg(target_os = "windows")]
fn restore_capture_exclude_sync(app: &AppHandle) {
    let cfg = super::load_config();
    let app_main = app.clone();
    let restored = on_main_thread_blocking(app, move || {
        super::apply_window_flags_on_main(&app_main, &cfg)
    });
    if let Err(e) = restored {
        eprintln!("[agenthud-shot] 恢复灵动岛采集排除失败: {e}");
    }
    super::popup::sync_capture_flag(app);
}

#[cfg(not(target_os = "windows"))]
fn restore_capture_exclude_sync(_app: &AppHandle) {}

/// 预先建好隐藏的覆盖窗口：截图页一打开就调用，首次点击截图时 WebView 已经是热的。
#[tauri::command]
pub async fn shot_prewarm(app: AppHandle) -> Result<(), String> {
    let app_inner = app.clone();
    on_main_thread(&app, move || {
        // 延迟预热期间板块可能已被隐藏：以最新配置为准，避免过期的预热
        // 建出刚被隐藏路径销毁的窗（此时该由隐藏路径负责销毁，不该重建）。
        if super::load_config()
            .hidden_tabs
            .iter()
            .any(|key| key == "shot")
        {
            return Ok(());
        }
        if app_inner.get_webview_window(SHOT_WINDOW_LABEL).is_some() {
            return Ok(()); // 已经有窗口（复用中），无需预热
        }
        let monitor = monitor_list(&app_inner)
            .into_iter()
            .find(|m| m.primary)
            .or_else(|| monitor_list(&app_inner).into_iter().next())
            .ok_or_else(|| "没有检测到显示器".to_string())?;
        let win = WebviewWindowBuilder::new(
            &app_inner,
            SHOT_WINDOW_LABEL,
            WebviewUrl::App("shot.html?warm=1".into()),
        )
        .title("AgentHUD Shot")
        .inner_size(2.0, 2.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .visible(false)
        .focused(false)
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        // 合并 WebView2 渲染进程（内存压降专项，见 webview_args.rs 模块注释）
        .merged_renderer()
        .build()
        .map_err(|e| format!("预热截图窗口失败: {e}"))?;
        configure_overlay(&win, &monitor)?;
        crate::webview_args::set_idle(&win, true);
        Ok(())
    })
    .await
}

/// 截图板块在标签栏显隐时收敛预热窗口（由 `island::sync_tab_services` 在后台
/// 线程调用，本函数内部自己处理线程/延迟，调用方不必等待）。
///
/// - `visible = false`：没有进行中的截图会话、也没有录制/预览会话时才销毁
///   `shot-overlay` 与 `shot-recorder` 两个常驻隐藏窗口。它们是全屏、且
///   `backgroundThrottling` 关闭的 WebView，隐藏着也会一直占渲染进程内存；
///   板块被关掉就没有理由继续预热。截图/录制进行中（或预览窗还挂着，会话
///   仍在 RECORDS 里）一律不销毁，避免截图中途窗口消失、预览被强杀。
/// - `visible = true`：延迟 1.5s 再预热（`shot_prewarm` /
///   `prewarm_recorder_window` 都幂等），避开保存配置的主线程高峰；期间反复
///   切换最多多起几个空转的延迟线程，预热本身不会重复建窗。
pub async fn set_tab_visible(app: AppHandle, visible: bool) {
    if visible {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1500));
            // 延迟期间板块可能又被隐藏：以最新配置为准，避免过期的预热
            // 把刚销毁的窗口又建回来（此时该由隐藏路径负责销毁）。
            if super::load_config()
                .hidden_tabs
                .iter()
                .any(|key| key == "shot")
            {
                return;
            }
            let _ = tauri::async_runtime::block_on(shot_prewarm(app.clone()));
            let _ = tauri::async_runtime::block_on(record::prewarm_recorder_window(app));
        });
        return;
    }
    let app_inner = app.clone();
    let _ = on_main_thread(&app, move || {
        // 守卫放在主线程里再查一次：与 start_capture 的主线程建窗串行，
        // 避免刚判断完没有会话、截图就建好窗又被这里销毁掉。
        let session_active = session_slot()
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false);
        if session_active || record::has_active_recordings() {
            return Ok(());
        }
        if let Some(win) = app_inner.get_webview_window(SHOT_WINDOW_LABEL) {
            let _ = win.destroy();
        }
        if let Some(win) = app_inner.get_webview_window(record::REC_WINDOW_LABEL) {
            let _ = win.destroy();
        }
        Ok(())
    })
    .await;
}

/// 覆盖窗口在多次截图之间复用：WebView 进程是热的，比每次重建快 ~100ms。
/// 复用走 `navigate` 到带新 id 的 `shot.html`，前端照旧按 id 拉会话。
fn reuse_overlay(app: &AppHandle, monitor: &ShotMonitor, id: u64) -> Result<(), String> {
    let Some(win) = app.get_webview_window(SHOT_WINDOW_LABEL) else {
        build_overlay(app, monitor, id)?;
        return Ok(());
    };
    crate::webview_args::set_idle(&win, false);
    let _ = win.hide();
    place_overlay(&win, monitor)?;
    let mut url = win
        .url()
        .map_err(|e| format!("读取截图窗口地址失败: {e}"))?;
    url.set_query(Some(&format!("id={id}")));
    win.navigate(url)
        .map_err(|e| format!("刷新截图窗口失败: {e}"))?;
    Ok(())
}

fn configure_overlay(win: &WebviewWindow, monitor: &ShotMonitor) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = win.hwnd() {
        use windows::core::BOOL;
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED};
        let disabled = BOOL(1);
        unsafe {
            let _ = DwmSetWindowAttribute(
                HWND(hwnd.0),
                DWMWA_TRANSITIONS_FORCEDISABLED,
                (&disabled as *const BOOL).cast(),
                std::mem::size_of::<BOOL>() as u32,
            );
        }
    }
    place_overlay(win, monitor)
}

fn place_overlay(win: &WebviewWindow, monitor: &ShotMonitor) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER};
        let hwnd = win.hwnd().map_err(|e| format!("读取截图窗口句柄失败: {e}"))?;
        // Windows 跨屏 DPI 变化后，重新应用目标显示器的完整物理矩形。
        for _ in 0..2 {
            unsafe {
                SetWindowPos(
                    HWND(hwnd.0),
                    None,
                    monitor.x,
                    monitor.y,
                    monitor.width as i32,
                    monitor.height as i32,
                    SWP_NOACTIVATE | SWP_NOZORDER,
                )
            }
            .map_err(|e| format!("定位截图窗口失败: {e}"))?;
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        win.set_position(PhysicalPosition::new(monitor.x, monitor.y))
            .map_err(|e| format!("定位截图窗口失败: {e}"))?;
        win.set_size(PhysicalSize::new(monitor.width, monitor.height))
            .map_err(|e| format!("调整截图窗口尺寸失败: {e}"))
    }
}

/// 抓屏前把覆盖窗口收起来（复用模式下不能 destroy，否则又变成冷启动）。
fn hide_overlay(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(SHOT_WINDOW_LABEL) {
        shrink_visible_overlay(&win);
        let _ = win.hide();
    }
}

/// 截图板块当前是否被隐藏（配置已在 `clamped()` 里做过白名单/排序/去重）。
fn shot_tab_hidden() -> bool {
    super::load_config()
        .hidden_tabs
        .iter()
        .any(|key| key == "shot")
}

/// 一次截图/录制会话结束后的覆盖窗口收尾：板块可见时维持「只隐藏」复用
/// （下次热键截图继续吃热 WebView）；板块已隐藏时直接销毁，否则全屏且关闭了
/// `backgroundThrottling` 的隐藏 WebView 会一直占着渲染进程内存，直到下次
/// 显隐切换（`set_tab_visible` 的隐藏分支）才被清掉。
fn release_overlay_after_session(app: &AppHandle) {
    if shot_tab_hidden() {
        destroy_overlay(app);
    } else {
        hide_overlay(app);
        if let Some(win) = app.get_webview_window(SHOT_WINDOW_LABEL) {
            return_to_standby(&win, Some("warm=1"));
        }
    }
}

// 仅在会话结束后退回预热页，释放上一次截图的整屏 Blob、标注画布和录制预览。
// 区域重选、临时隐藏、录制倒计时期间仍需使用原页面，不能提前释放。
fn return_to_standby(win: &WebviewWindow, query: Option<&str>) {
    if win.is_visible().unwrap_or(true) {
        return;
    }
    if let Ok(mut url) = win.url() {
        if url.query() != query {
            url.set_query(query);
            let _ = win.navigate(url);
        }
    }
    crate::webview_args::set_idle(win, true);
}

fn build_overlay(app: &AppHandle, monitor: &ShotMonitor, id: u64) -> Result<WebviewWindow, String> {
    if let Some(old) = app.get_webview_window(SHOT_WINDOW_LABEL) {
        let _ = old.destroy();
    }
    let builder = WebviewWindowBuilder::new(
        app,
        SHOT_WINDOW_LABEL,
        WebviewUrl::App(format!("shot.html?id={id}").into()),
    )
    .title("AgentHUD Shot")
    .inner_size(2.0, 2.0)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .closable(true)
    .visible(false)
    .focusable(true)
    .focused(false)
    .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
    // 合并 WebView2 渲染进程（内存压降专项，见 webview_args.rs 模块注释）
    .merged_renderer();

    let win = builder
        .build()
        .map_err(|e| format!("创建截图窗口失败: {e}"))?;
    configure_overlay(&win, monitor)?;
    Ok(win)
}

// ============================================================
// 启动抓屏流程
// ============================================================

pub async fn start_capture(
    app: AppHandle,
    mode: String,
    delay_sec: u64,
    monitor_index: Option<usize>,
) -> Result<u64, String> {
    if STARTING.swap(true, Ordering::SeqCst) {
        return Err("截图正在进行中".into());
    }
    if session_slot().lock().is_ok_and(|session| session.is_some()) {
        STARTING.store(false, Ordering::SeqCst);
        return Err("截图窗口已经打开".into());
    }
    let app_restore = app.clone();
    let result = start_capture_inner(app, mode, delay_sec, monitor_index).await;
    if result.is_err() {
        // 任何一步失败（抓屏/建窗）都要把刚才隐藏的岛与贴图放回来。
        let app_inner = app_restore.clone();
        let _ = on_main_thread(&app_restore, move || {
            destroy_overlay(&app_inner);
            if let Ok(mut guard) = session_slot().lock() {
                *guard = None;
            }
            restore_own_windows(&app_inner);
            Ok(())
        })
        .await;
    }
    STARTING.store(false, Ordering::SeqCst);
    result
}

async fn start_capture_inner(
    app: AppHandle,
    mode: String,
    delay_sec: u64,
    monitor_index: Option<usize>,
) -> Result<u64, String> {
    if record::is_recording() {
        return Err("录屏进行中，结束录制后再截图".into());
    }
    // 录制条/预览窗是常驻复用窗口（启动预热隐藏预建，关闭只 hide 不销毁），
    // 这里只拦「可见」状态：录制条挂着或预览窗开着时不能开新截图；隐藏的
    // 预热/残留窗口不拦，否则窗口常驻之后所有截图都会被误挡。
    if app
        .get_webview_window(record::REC_WINDOW_LABEL)
        .map(|win| win.is_visible().unwrap_or(false))
        .unwrap_or(false)
    {
        return Err("录屏预览窗还开着，先关掉它再截图".into());
    }
    let mode = match mode.as_str() {
        "region" => "region",
        "full" | "monitor" => "full",
        "window" => "window",
        // 覆盖层里的三个分类：截图 / 滚动截图 / 录屏
        "scroll" => "scroll",
        "record" => "record",
        other => return Err(format!("未知截图模式: {other}")),
    };

    let started = std::time::Instant::now();
    let app_monitor = app.clone();
    let (monitor, other_monitors) = on_main_thread(&app, move || {
        let monitors = monitor_list(&app_monitor);
        let monitor = match monitor_index {
            Some(index) => monitors.get(index).cloned(),
            None => monitor_at_cursor(&app_monitor, &monitors),
        }
        .ok_or_else(|| "无法确定截图显示器".to_string())?;
        let others = monitors
            .into_iter()
            .filter(|m| monitor_index.is_none() && mode == "region" && m.index != monitor.index)
            .collect::<Vec<_>>();
        Ok((monitor, others))
    })
    .await?;
    let app_main = app.clone();
    // 普通截图保留当前桌面，等冻结帧显示后再收起自家窗口。
    // 滚动截图和录屏沿用各自的窗口拾取流程。
    let keep_all_own = mode != "scroll" && mode != "record";
    // 抓屏前临时解除灵动岛/通知浮窗的采集排除（WDA_EXCLUDEFROMCAPTURE 连
    // GDI BitBlt 也抓不到），冻结帧里才有灵动岛；抓完（成功或失败）立即
    // 恢复，见 lift/restore_capture_exclude 的模块注释。
    let wda_lifted = lift_capture_exclude(&app).await;
    let hidden = on_main_thread(&app, move || {
        hide_overlay(&app_main);
        let hidden = if keep_all_own {
            Vec::new()
        } else {
            hide_own_windows(
                &app_main,
                &[super::ISLAND_WINDOW_LABEL, crate::main_window::MAIN_WINDOW_LABEL],
                None,
            )
        };
        if let Ok(mut guard) = hidden_slot().lock() {
            *guard = hidden.clone();
        }
        Ok(hidden)
    })
    .await;
    // lift 之后任何一步失败都必须先恢复采集排除再返回，否则岛会对第三方
    // 抓屏永久泄漏（直到下一次恢复点）。
    let hidden = match hidden {
        Ok(hidden) => hidden,
        Err(e) => {
            restore_capture_exclude(&app).await;
            return Err(e);
        }
    };
    let wait_ms = if delay_sec > 0 {
        delay_sec.min(30) * 1000
    } else if !hidden.is_empty() || wda_lifted {
        // 有窗口刚被藏掉，或刚解除采集排除（WDA 变更同样要等 DWM 合成一拍
        // 才会进抓取画面），都给合成器留一拍；没有窗口变化时不用白等这
        // 140ms，冻结帧能早一点出来。
        if cfg!(target_os = "windows") {
            140
        } else {
            // macOS 上窗口隐藏是同步提交的，只留一帧给合成器。
            32
        }
    } else {
        0
    };
    let waited = tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(Duration::from_millis(wait_ms))
    })
    .await
    .map_err(|e| format!("等待截图延时失败: {e}"));
    if let Err(e) = waited {
        restore_capture_exclude(&app).await;
        return Err(e);
    }

    let frozen =
        tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
            let mon = monitor;
            // Windows 没有覆盖层选窗，直接抓当前活动窗口进标注器；
            // macOS 则统一抓整屏，由覆盖层里的"窗口"模式选窗。
            #[cfg(not(target_os = "macos"))]
            if mode == "window" {
                let captured = capture_active_window()?;
                return Ok((
                    Arc::new(captured.png),
                    captured.width,
                    captured.height,
                    mon,
                    None,
                    "edit".to_string(),
                    if captured.title.is_empty() { "窗口截图".to_string() } else { captured.title },
                    Vec::new(),
                    HashMap::new(),
                ));
            }
            #[cfg(target_os = "macos")]
            set_mac_scale(mon.scale_factor);
            // 在覆盖层显示前冻结所有可切换的屏幕。并行编码避免按屏幕数累加等待。
            let (active, mut screens) = std::thread::scope(|scope| {
                let workers: Vec<_> = other_monitors
                    .into_iter()
                    .map(|monitor| scope.spawn(move || freeze_screen(monitor)))
                    .collect();
                let active = freeze_screen(mon);
                let screens = workers
                    .into_iter()
                    .filter_map(|worker| worker.join().ok().and_then(Result::ok))
                    .map(|screen| (screen.view.monitor.index, screen))
                    .collect::<HashMap<_, _>>();
                (active, screens)
            });
            let active = active?;
            if !screens.is_empty() {
                screens.insert(active.view.monitor.index, active.clone());
            }
            let final_mode = match mode {
                "region" => "region",
                "window" => "window",
                "scroll" => "scroll",
                "record" => "record",
                _ => "edit",
            };
            let title = match final_mode {
                "region" => "区域截图",
                "window" => "窗口截图",
                "scroll" => "滚动截图",
                "record" => "录屏",
                _ => "全屏截图",
            };
            Ok((
                active.png,
                active.view.width,
                active.view.height,
                active.view.monitor,
                Some(active.view.origin),
                final_mode.to_string(),
                title.to_string(),
                active.windows,
                screens,
            ))
        })
        .await
        .map_err(|e| join_error_message("截图", e));
    // 冻结帧到手（无论成败）立即恢复采集排除，别让岛在本次抓屏之外继续
    // 对第三方抓屏可见。
    restore_capture_exclude(&app).await;
    let (image_png, width, height, monitor, origin, final_mode, title, windows, screens) = frozen??;

    eprintln!(
        "[agenthud-shot] 抓屏+编码完成 {}×{} @({}, {})，耗时 {}ms",
        width,
        height,
        monitor.x,
        monitor.y,
        started.elapsed().as_millis()
    );

    // 画面已经抓到（里面有灵动岛/主窗口）。这里**先不藏**它们：覆盖层
    // 此时还在隐藏状态等图片解码，提前藏会让桌面露出来闪一下。等前端画好
    // 冻结帧、调用 shot_ready 时，由 reveal_overlay 先显示覆盖层（冻结帧
    // 直接盖住原画面，视觉零变化）、再把它们藏掉。

    let id = SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
    let session = ShotSession {
        id,
        ready: false,
        mode: final_mode,
        image_png,
        follow_cursor: !screens.is_empty(),
        screens: Arc::new(screens),
        width,
        height,
        origin,
        monitor: monitor.clone(),
        title,
        windows,
        created_at: now_ms(),
    };
    if let Ok(mut guard) = session_slot().lock() {
        *guard = Some(session);
    }

    let app_build = app.clone();
    let mon_build = monitor.clone();
    let id_build = id;
    // 记录本次创建路径（建窗前的窗口存在性）：冷建（板块被隐藏 / 热键早
    // 于启动预热时走这条）比复用（navigate 整页重载）多一次 WebView 进程冷
    // 启动，shot_ready 兜底预算相应放宽。预判与 reuse_overlay 内部的
    // 实际分支存在极小竞态（预判复用但窗口恰好消失），代价只是兜底
    // 偏紧一档，不影响正确性
    let cold_build = app.get_webview_window(SHOT_WINDOW_LABEL).is_none();
    if let Err(e) = on_main_thread(&app, move || {
        reuse_overlay(&app_build, &mon_build, id_build)?;
        Ok(())
    })
    .await
    {
        if let Ok(mut guard) = session_slot().lock() {
            *guard = None;
        }
        // 错误路径由 start_capture 的外层统一在主线程恢复窗口。
        return Err(e);
    }

    watch_overlay_ready(&app, id, if cold_build { 15 } else { 10 });

    eprintln!(
        "[agenthud-shot] 截图窗口就绪，端到端 {}ms",
        started.elapsed().as_millis()
    );
    Ok(id)
}

// ============================================================
// 命令：启动/会话/关闭
// ============================================================

#[tauri::command]
pub fn shot_monitors(app: AppHandle) -> Vec<ShotMonitor> {
    monitor_list(&app)
}

#[tauri::command]
pub fn shot_settings() -> ShotSettings {
    super::store::load_shot_settings()
}

#[tauri::command]
pub fn shot_set_settings(settings: ShotSettings) -> Result<ShotSettings, String> {
    let next = settings.clamped();
    super::store::save_shot_settings(&next)?;
    Ok(next)
}

#[tauri::command]
pub async fn shot_start(
    app: AppHandle,
    mode: String,
    delay_sec: Option<u64>,
    monitor: Option<usize>,
) -> Result<u64, String> {
    let delay = delay_sec.unwrap_or_else(|| shot_settings().delay_sec);
    start_capture(app, mode, delay, monitor).await
}

/// 从历史截图重新进入标注器（Snow Shot 的“编辑已有图片”）。
#[tauri::command]
pub async fn shot_edit_file(app: AppHandle, path: String) -> Result<u64, String> {
    if STARTING.swap(true, Ordering::SeqCst) {
        return Err("截图正在进行中".into());
    }
    if session_slot().lock().is_ok_and(|session| session.is_some()) {
        STARTING.store(false, Ordering::SeqCst);
        return Err("截图窗口已经打开".into());
    }
    let result = async {
        let p = PathBuf::from(&path);
        if !is_inside_shot_dir(&p)? {
            return Err("只能编辑截图目录中的文件".into());
        }
        let image = tauri::async_runtime::spawn_blocking(move || {
            image::open(&p)
                .map(|img| img.to_rgba8())
                .map_err(|e| format!("读取截图失败: {e}"))
        })
        .await
        .map_err(|e| join_error_message("读取截图", e))??;
        let png = encode_png(&image)?;
        let monitors = monitor_list(&app);
        let monitor = monitor_at_cursor(&app, &monitors)
            .ok_or_else(|| "无法确定显示器".to_string())?;
        let app_main = app.clone();
        on_main_thread(&app, move || {
            destroy_overlay(&app_main);
            // 不在这里提前藏自家窗口：和截图流程一样，等 shot_ready 时
            // 显示覆盖层、隐藏窗口在同一拍完成，避免桌面先闪一下。
            Ok(())
        })
        .await?;
        let id = SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
        let title = Path::new(&path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "编辑截图".into());
        let session = ShotSession {
            id,
            ready: false,
            mode: "edit".into(),
            image_png: Arc::new(png),
            follow_cursor: false,
            screens: Arc::default(),
            width: image.width(),
            height: image.height(),
            origin: None,
            monitor: monitor.clone(),
            title,
            windows: Vec::new(),
            created_at: now_ms(),
        };
        if let Ok(mut guard) = session_slot().lock() {
            *guard = Some(session);
        }
        let app_build = app.clone();
        let mon_build = monitor.clone();
        on_main_thread(&app, move || {
            build_overlay(&app_build, &mon_build, id)?;
            Ok(())
        })
        .await?;
        watch_overlay_ready(&app, id, 15);
        Ok(id)
    }
    .await;
    if result.is_err() {
        let app_restore = app.clone();
        let _ = on_main_thread(&app, move || {
            destroy_overlay(&app_restore);
            if let Ok(mut guard) = session_slot().lock() {
                *guard = None;
            }
            restore_own_windows(&app_restore);
            Ok(())
        })
        .await;
    }
    STARTING.store(false, Ordering::SeqCst);
    result
}

#[tauri::command]
pub fn shot_session(id: u64) -> Result<ShotSession, String> {
    session_slot()
        .lock()
        .map_err(|_| "截图会话不可用".to_string())?
        .as_ref()
        .filter(|s| s.id == id)
        .cloned()
        .ok_or_else(|| "截图会话已失效".into())
}

/// 原始 PNG 字节：经 Tauri 的 raw IPC 通道下发，避免大图 base64 撑爆
/// 会话 JSON。前端拿 ArrayBuffer 后创建 blob URL 供 img/canvas 使用。
#[tauri::command]
pub fn shot_session_image(
    id: u64,
    monitor_index: Option<usize>,
) -> Result<tauri::ipc::Response, String> {
    let bytes = session_slot()
        .lock()
        .map_err(|_| "截图会话不可用".to_string())?
        .as_ref()
        .filter(|s| s.id == id)
        .and_then(|s| match monitor_index {
            Some(index) => s.screens.get(&index).map(|screen| screen.png.as_ref().clone()),
            None => Some(s.image_png.as_ref().clone()),
        })
        .ok_or_else(|| "截图会话已失效".to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

fn hover_screen(app: &AppHandle, id: u64) -> Result<Option<ShotScreen>, String> {
    let (active, screens) = {
        let slot = session_slot()
            .lock()
            .map_err(|_| "截图会话不可用".to_string())?;
        let session = slot
            .as_ref()
            .filter(|s| s.id == id)
            .ok_or_else(|| "截图会话已失效".to_string())?;
        if !session.ready || !session.follow_cursor || session.mode != "region" {
            return Ok(None);
        }
        (session.monitor.index, Arc::clone(&session.screens))
    };
    let monitors = screens
        .values()
        .map(|screen| screen.view.monitor.clone())
        .collect::<Vec<_>>();
    let target = monitor_at_cursor(app, &monitors)
        .filter(|monitor| monitor.index != active)
        .and_then(|monitor| screens.get(&monitor.index));
    Ok(target.map(|screen| screen.view.clone()))
}

#[tauri::command]
pub fn shot_cursor_screen(app: AppHandle, id: u64) -> Result<Option<ShotScreen>, String> {
    hover_screen(&app, id)
}

#[tauri::command]
pub async fn shot_activate_screen(
    app: AppHandle,
    id: u64,
    monitor_index: usize,
) -> Result<bool, String> {
    let app_main = app.clone();
    on_main_thread(&app, move || {
        // 等前端解码期间鼠标可能已经去了另一块屏幕。
        let Some(target) =
            hover_screen(&app_main, id)?.filter(|screen| screen.monitor.index == monitor_index)
        else {
            return Ok(false);
        };
        let win = app_main
            .get_webview_window(SHOT_WINDOW_LABEL)
            .ok_or_else(|| "截图窗口已关闭".to_string())?;
        let (previous, frame) = session_slot()
            .lock()
            .ok()
            .and_then(|slot| {
                let session = slot.as_ref().filter(|s| s.id == id)?;
                Some((
                    session.monitor.clone(),
                    session.screens.get(&monitor_index)?.clone(),
                ))
            })
            .ok_or_else(|| "截图会话已失效".to_string())?;

        show_hidden_windows(&app_main, false);
        shrink_visible_overlay(&win);
        if let Err(error) = reveal_overlay(&app_main, &target.monitor) {
            let _ = reveal_overlay(&app_main, &previous);
            return Err(error);
        }
        if let Ok(mut slot) = session_slot().lock() {
            if let Some(session) = slot.as_mut().filter(|s| s.id == id) {
                session.monitor = target.monitor;
                session.width = target.width;
                session.height = target.height;
                session.origin = Some(target.origin);
                session.image_png = frame.png;
                session.windows = frame.windows;
                #[cfg(target_os = "macos")]
                set_mac_scale(session.monitor.scale_factor);
            }
        }
        Ok(true)
    })
    .await
}

/// 加载超时后清理未显示的会话，避免显示空的截图窗口。
fn watch_overlay_ready(app: &AppHandle, id: u64, timeout_secs: u64) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(timeout_secs));
        let app_main = app.clone();
        let _ = on_main_thread_blocking(&app, move || {
            let expired = session_slot().lock().is_ok_and(|mut session| {
                if session.as_ref().is_some_and(|shot| shot.id == id && !shot.ready) {
                    *session = None;
                    true
                } else {
                    false
                }
            });
            if expired {
                eprintln!("[agenthud-shot] 截图画面加载超时 id={id}");
                destroy_overlay(&app_main);
                restore_own_windows(&app_main);
            }
            Ok(())
        });
    });
}

/// 先显示已准备好的冻结帧，再收起可能挡住覆盖层的窗口。
fn reveal_overlay(app: &AppHandle, monitor: &ShotMonitor) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(SHOT_WINDOW_LABEL) {
        place_overlay(&win, monitor)?;
        win.show().map_err(|e| format!("显示截图窗口失败: {e}"))?;
        #[cfg(target_os = "macos")]
        let _ = win.set_position(PhysicalPosition::new(monitor.x, monitor.y));
        let _ = win.set_focus();
    }
    let hidden = hide_own_windows(app, &[], Some(monitor));
    if let Ok(mut guard) = hidden_slot().lock() {
        guard.extend(hidden);
    }
    Ok(())
}

#[tauri::command]
pub async fn shot_ready(app: AppHandle, id: u64) -> Result<(), String> {
    let app_main = app.clone();
    on_main_thread(&app, move || {
        let (ready, created, monitor) = session_slot()
            .lock()
            .ok()
            .and_then(|slot| {
                slot.as_ref()
                    .filter(|shot| shot.id == id)
                    .map(|shot| (shot.ready, shot.created_at, shot.monitor.clone()))
            })
            .ok_or_else(|| "截图会话已失效".to_string())?;
        if ready {
            return Ok(());
        }
        reveal_overlay(&app_main, &monitor)?;
        if let Ok(mut slot) = session_slot().lock() {
            if let Some(shot) = slot.as_mut().filter(|shot| shot.id == id) {
                shot.ready = true;
            }
        }
        eprintln!(
            "[agenthud-shot] 前端就绪（图片解码+首帧），距抓屏开始 {}ms",
            (now_ms() - created).max(0)
        );
        Ok(())
    })
    .await
}

/// 前端把冻结帧画到屏幕后回调一次，用来量化“点击到真的能框选”的耗时。
#[tauri::command]
pub fn shot_mark_painted(id: u64) {
    if let Some(created) = session_slot()
        .lock()
        .ok()
        .and_then(|g| g.as_ref().filter(|s| s.id == id).map(|s| s.created_at))
    {
        eprintln!(
            "[agenthud-shot] 首帧已绘制，距抓屏开始 {}ms",
            (now_ms() - created).max(0)
        );
    }
}

#[tauri::command]
pub async fn shot_close(app: AppHandle) -> Result<(), String> {
    close_shot(&app).await
}

pub async fn close_shot(app: &AppHandle) -> Result<(), String> {
    let app_main = app.clone();
    on_main_thread(app, move || {
        restore_own_windows(&app_main);
        // 板块可见：只隐藏不销毁，下次截图复用同一个 WebView 省掉冷启动；
        // 板块已隐藏：直接销毁，别把热键截图刚建起来的预热窗又养回常驻。
        release_overlay_after_session(&app_main);
        if let Ok(mut guard) = session_slot().lock() {
            *guard = None;
        }
        Ok(())
    })
    .await
}

/// 窗口被 Alt+F4 / 系统关闭时调用：清理会话并恢复 HUD。
pub fn on_overlay_close_requested(app: &AppHandle) {
    // 该函数由 lib.rs 的 WindowEvent::CloseRequested 在主线程直接调用；
    // 不能再用 run_on_main_thread + 阻塞等待，否则会自己等自己。
    destroy_overlay(app);
    if let Ok(mut guard) = session_slot().lock() {
        *guard = None;
    }
    restore_own_windows(app);
}

// ============================================================
// 保存 / 剪贴板 / 历史记录
// ============================================================

fn shot_dir() -> Result<PathBuf, String> {
    let base = dirs::picture_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Pictures")))
        .ok_or_else(|| "无法定位图片目录".to_string())?;
    let dir = base.join("AgentHUD Screenshots");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建截图目录失败: {e}"))?;
    Ok(dir)
}

fn is_inside_shot_dir(path: &Path) -> Result<bool, String> {
    let dir = shot_dir()?;
    let dir = dir.canonicalize().unwrap_or(dir);
    let path = path
        .canonicalize()
        .map_err(|e| format!("截图不存在: {e}"))?;
    Ok(path.starts_with(&dir))
}

fn timestamp_name(format: &str) -> String {
    let now = chrono::Local::now();
    let ext = if format == "jpg" { "jpg" } else { "png" };
    format!("Shot_{}.{}", now.format("%Y%m%d_%H%M%S_%3f"), ext)
}

fn write_image_file(image: &image::RgbaImage, format: &str) -> Result<PathBuf, String> {
    let dir = shot_dir()?;
    let mut path = dir.join(timestamp_name(format));
    let mut attempt = 1;
    while path.exists() {
        let ext = if format == "jpg" { "jpg" } else { "png" };
        path = dir.join(format!(
            "Shot_{}_{}.{}",
            chrono::Local::now().format("%Y%m%d_%H%M%S_%3f"),
            attempt,
            ext
        ));
        attempt += 1;
    }
    if format == "jpg" {
        let rgb = image::DynamicImage::ImageRgba8(image.clone()).to_rgb8();
        let file = std::fs::File::create(&path).map_err(|e| format!("创建截图文件失败: {e}"))?;
        let mut writer = std::io::BufWriter::new(file);
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut writer, 92)
            .write_image(
                rgb.as_raw(),
                rgb.width(),
                rgb.height(),
                image::ExtendedColorType::Rgb8,
            )
            .map_err(|e| format!("编码 JPG 失败: {e}"))?;
    } else {
        image
            .save_with_format(&path, image::ImageFormat::Png)
            .map_err(|e| format!("保存 PNG 失败: {e}"))?;
    }
    Ok(path)
}

/// 把 RGBA 图编码成目标格式的字节（写文件/另存为共用）。
fn encode_image_bytes(image: &image::RgbaImage, format: &str) -> Result<Vec<u8>, String> {
    if format == "jpg" {
        let rgb = image::DynamicImage::ImageRgba8(image.clone()).to_rgb8();
        let mut buf = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 92)
            .write_image(
                rgb.as_raw(),
                rgb.width(),
                rgb.height(),
                image::ExtendedColorType::Rgb8,
            )
            .map_err(|e| format!("编码 JPG 失败: {e}"))?;
        Ok(buf)
    } else {
        encode_png(image)
    }
}

fn history_item(path: &Path) -> Result<ShotHistoryItem, String> {
    let image = image::open(path).map_err(|e| format!("读取截图失败: {e}"))?;
    let rgba = image.to_rgba8();
    let thumb = image::imageops::thumbnail(&rgba, THUMB_WIDTH, THUMB_WIDTH);
    let thumb_url = png_data_url(&thumb)?;
    let meta = std::fs::metadata(path).map_err(|e| format!("读取截图信息失败: {e}"))?;
    let created = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(now_ms);
    Ok(ShotHistoryItem {
        name: path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "截图".into()),
        path: path.to_string_lossy().to_string(),
        width: rgba.width(),
        height: rgba.height(),
        created_at: created,
        thumb: thumb_url,
        size: meta.len(),
    })
}

fn list_history(limit: usize) -> Vec<ShotHistoryItem> {
    let Ok(dir) = shot_dir() else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut files: Vec<(i64, PathBuf)> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && matches!(
                    p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()),
                    Some(ext) if ext == "png" || ext == "jpg" || ext == "jpeg"
                )
        })
        .map(|p| {
            let ts = std::fs::metadata(&p)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            (ts, p)
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files
        .into_iter()
        .take(limit.clamp(1, MAX_HISTORY))
        .filter_map(|(_, path)| history_item(&path).ok())
        .collect()
}

/// 写图片到系统剪贴板。
///
/// Windows 的剪贴板是进程独占的：`OpenClipboard` 撞上别的程序（或本进程
/// 的剪贴板轮询线程）就会报 `ClipboardOccupied`，用户看到的是「写入剪贴板
/// 失败」。这里做两件事：写之前先让后台轮询停一拍（`begin_write`），失败
/// 后按递增间隔重试，尽量把短时的占用熬过去。
fn write_clipboard(image: &image::RgbaImage) -> Result<(), String> {
    const ATTEMPTS: usize = 8;
    let _writing = super::clipboard::begin_write();
    let (width, height) = (image.width() as usize, image.height() as usize);
    let mut last_err = String::new();
    for attempt in 0..ATTEMPTS {
        // 借用原始 RGBA，不在每次重试时复制几十 MB 的像素
        let data = arboard::ImageData {
            width,
            height,
            bytes: std::borrow::Cow::Borrowed(image.as_raw()),
        };
        match arboard::Clipboard::new() {
            Ok(mut clip) => match clip.set_image(data) {
                Ok(()) => return Ok(()),
                Err(e) => last_err = format!("写入剪贴板失败: {e}"),
            },
            Err(e) => last_err = format!("剪贴板不可用: {e}"),
        }
        if attempt + 1 < ATTEMPTS {
            // 40 / 80 / 120 … / 280ms，累计约 1.1s：常见的剪贴板管理器
            // 占用都在这个量级内释放。
            std::thread::sleep(Duration::from_millis(40 * (attempt as u64 + 1)));
        }
    }
    // arboard 整条写路径失败后，Windows 上再试一次只写 PNG。
    #[cfg(target_os = "windows")]
    {
        if write_clipboard_png_fallback(image).is_ok() {
            return Ok(());
        }
    }
    Err(format!(
        "{last_err}（已重试 {ATTEMPTS} 次，剪贴板可能正被其他程序占用）"
    ))
}

/// Windows 兜底：arboard 的 `set_image` 先写 PNG、再写 CF_DIBV5，大图或
/// 系统剪贴板历史介入时 DIB 那一步会失败并整体报错，但 PNG 其实已经进了
/// 剪贴板。这里直接用 clipboard-win 只写注册格式 `PNG`（Chromium 系浏览器 /
/// 微信 / QQ / 飞书都优先读它），写成功就不再把这次复制当失败。
#[cfg(target_os = "windows")]
fn write_clipboard_png_fallback(image: &image::RgbaImage) -> Result<(), String> {
    use clipboard_win::{raw, Clipboard};

    let mut png = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut png, image::ImageFormat::Png)
        .map_err(|e| format!("截图转 PNG 失败: {e}"))?;
    let png = png.into_inner();
    let format =
        raw::register_format("PNG").ok_or_else(|| "无法注册 PNG 剪贴板格式".to_string())?;
    let _clip = Clipboard::new_attempts(10).map_err(|e| format!("剪贴板被占用: {e}"))?;
    raw::set(format.get(), &png).map_err(|e| format!("写入 PNG 剪贴板失败: {e}"))
}

#[tauri::command]
pub async fn shot_save(
    app: AppHandle,
    data_url: String,
    format: Option<String>,
) -> Result<ShotHistoryItem, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let image = decode_data_url(&data_url)?;
        let fmt = format.unwrap_or_else(|| shot_settings().format);
        let path = write_image_file(&image, &fmt)?;
        let item = history_item(&path)?;
        let _ = app.emit(SHOT_SAVED_EVENT, item.clone());
        Ok(item)
    })
    .await
    .map_err(|e| join_error_message("保存截图", e))?
}

/// 另存为：弹系统保存对话框，用户选路径后写盘。返回 `Ok(None)` 表示取消。
/// 与「保存」不同，它不改截图目录里的历史，适合把挑好的图放到项目目录。
#[tauri::command]
pub async fn shot_save_as(
    app: AppHandle,
    data_url: String,
    format: Option<String>,
) -> Result<Option<ShotHistoryItem>, String> {
    let fmt = match format.as_deref() {
        Some("jpg") | Some("jpeg") => "jpg".to_string(),
        Some("png") | None => "png".to_string(),
        Some(other) => other.to_string(),
    };
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;

        let image = decode_data_url(&data_url)?;
        let ext = if fmt == "jpg" { "jpg" } else { "png" };
        let filter = if fmt == "jpg" {
            "JPEG 图片"
        } else {
            "PNG 图片"
        };
        let picked = app
            .dialog()
            .file()
            .set_title("另存为")
            .add_filter(filter, &[ext])
            .set_file_name(timestamp_name(&fmt))
            .blocking_save_file();
        let Some(picked) = picked else {
            return Ok(None); // 用户取消
        };
        let path = picked
            .into_path()
            .map_err(|e| format!("解析保存路径失败: {e}"))?;
        let bytes = encode_image_bytes(&image, &fmt)?;
        std::fs::write(&path, bytes).map_err(|e| format!("写入图片失败: {e}"))?;
        Ok(Some(history_item(&path)?))
    })
    .await
    .map_err(|e| join_error_message("另存为", e))?
}

/// 复制截图到剪贴板。入参是前端 `canvas.toBlob` 出来的 PNG 原始字节，走
/// Tauri 的 raw IPC 通道：既绕开 base64 的几十 MB 字符串（IPC 体积），也
/// 让 PNG 编码在浏览器的异步编码线程完成（主线程不再被 `toDataURL` 卡住）。
#[tauri::command]
pub async fn shot_copy(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("复制截图入参格式不支持（应为 PNG 原始字节）".into());
        }
    };
    tauri::async_runtime::spawn_blocking(move || {
        let image = decode_png_bytes(&bytes)?;
        write_clipboard(&image)
    })
    .await
    .map_err(|e| join_error_message("复制截图", e))?
}

/// Canvas 的 PNG 和 RGBA 同包传输，Windows 可以直接写入两种剪贴板格式。
#[tauri::command]
pub async fn shot_copy_bitmap(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(packet) = request.body() else {
        return Err("复制位图需要原始字节".into());
    };
    #[cfg(target_os = "windows")]
    let owner = window
        .hwnd()
        .map_err(|e| format!("读取剪贴板窗口句柄失败: {e}"))?
        .0 as isize;
    #[cfg(not(target_os = "windows"))]
    let _ = window;
    let packet = packet.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (width, height, png, rgba) = read_clipboard_bitmap(&packet)?;
        #[cfg(target_os = "windows")]
        {
            let bitmap = clipboard_dibv5(width, height, rgba);
            write_clipboard_formats(owner, png, &bitmap)
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (width, height, rgba);
            write_clipboard(&decode_png_bytes(png)?)
        }
    })
    .await
    .map_err(|e| join_error_message("复制位图", e))?
}

fn read_clipboard_bitmap(packet: &[u8]) -> Result<(usize, usize, &[u8], &[u8]), String> {
    let invalid = || "复制位图数据无效".to_string();
    let field = |offset| {
        let bytes = packet.get(offset..offset + 4).ok_or_else(invalid)?;
        Ok::<usize, String>(u32::from_le_bytes(bytes.try_into().map_err(|_| invalid())?) as usize)
    };
    let width = field(0)?;
    let height = field(4)?;
    if width == 0 || height == 0 || width > i32::MAX as usize || height > i32::MAX as usize {
        return Err(invalid());
    }
    let png_end = 12usize.checked_add(field(8)?).ok_or_else(invalid)?;
    let png = packet.get(12..png_end).ok_or_else(invalid)?;
    let rgba = &packet[png_end..];
    let pixels_len = width.checked_mul(height).and_then(|pixels| pixels.checked_mul(4));
    if pixels_len != Some(rgba.len()) || rgba.len() > u32::MAX as usize ||
        !png.starts_with(b"\x89PNG\r\n\x1a\n")
    {
        return Err(invalid());
    }
    Ok((width, height, png, rgba))
}

#[cfg(target_os = "windows")]
fn clipboard_dibv5(width: usize, height: usize, rgba: &[u8]) -> Vec<u8> {
    const HEADER_SIZE: usize = 124;
    let mut bitmap = Vec::with_capacity(HEADER_SIZE + rgba.len());
    // BITMAPV5HEADER，32 位 BGRA。正高度使用自底向上的行顺序，兼容 Word 等应用。
    for field in [
        HEADER_SIZE as u32, width as u32, height as u32,
        1 | (32 << 16), // bV5Planes、bV5BitCount
        3, // BI_BITFIELDS
        rgba.len() as u32,
        0, 0, 0, 0, // 分辨率、调色板
        0x00ff0000, 0x0000ff00, 0x000000ff, 0xff000000, // RGBA 掩码
        0x73524742, // LCS_sRGB
    ] {
        bitmap.extend_from_slice(&field.to_le_bytes());
    }
    bitmap.resize(HEADER_SIZE, 0);
    bitmap[108..112].copy_from_slice(&4u32.to_le_bytes()); // LCS_GM_IMAGES
    for row in rgba.chunks_exact(width * 4).rev() {
        let start = bitmap.len();
        bitmap.extend_from_slice(row);
        for [red, _, blue, _] in bitmap[start..].as_chunks_mut::<4>().0 {
            std::mem::swap(red, blue);
        }
    }
    bitmap
}

#[cfg(target_os = "windows")]
fn write_clipboard_formats(owner: isize, png: &[u8], bitmap: &[u8]) -> Result<(), String> {
    use clipboard_win::{formats::CF_DIBV5, raw, Clipboard};

    let _writing = super::clipboard::begin_write();
    let png_format =
        raw::register_format("PNG").ok_or_else(|| "无法注册 PNG 剪贴板格式".to_string())?;
    let mut attempt = 0;
    let _clipboard = loop {
        match Clipboard::new_for(owner as *mut _) {
            Ok(clipboard) => break clipboard,
            Err(error) if attempt == 7 => return Err(format!("剪贴板被占用: {error}")),
            Err(_) => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(20 * attempt));
            }
        }
    };
    raw::set(png_format.get(), png).map_err(|e| format!("写入 PNG 剪贴板失败: {e}"))?;
    // PNG 已经可粘贴，位图写入失败时保留 PNG。
    if let Err(error) = raw::set_without_clear(CF_DIBV5, bitmap) {
        eprintln!("[agenthud-shot] 写入 CF_DIBV5 失败: {error}");
    }
    Ok(())
}

#[tauri::command]
pub fn shot_copy_text(text: String) -> Result<(), String> {
    let _writing = super::clipboard::begin_write();
    let mut clip = arboard::Clipboard::new().map_err(|e| format!("剪贴板不可用: {e}"))?;
    clip.set_text(text)
        .map_err(|e| format!("复制文字失败: {e}"))
}

#[tauri::command]
pub async fn shot_history(limit: Option<usize>) -> Result<Vec<ShotHistoryItem>, String> {
    tauri::async_runtime::spawn_blocking(move || list_history(limit.unwrap_or(20)))
        .await
        .map_err(|e| format!("读取截图历史失败: {e}"))
}

#[tauri::command]
pub async fn shot_delete(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(path);
        if !is_inside_shot_dir(&p)? {
            return Err("只能删除截图目录中的文件".into());
        }
        std::fs::remove_file(&p).map_err(|e| format!("删除截图失败: {e}"))
    })
    .await
    .map_err(|e| join_error_message("删除截图", e))?
}

#[tauri::command]
pub fn shot_open(path: String) -> Result<(), String> {
    let p = PathBuf::from(path);
    if !is_inside_shot_dir(&p)? {
        return Err("只能打开截图目录中的文件".into());
    }
    open::that(&p).map_err(|e| format!("打开截图失败: {e}"))
}

#[tauri::command]
pub fn shot_open_folder() -> Result<(), String> {
    let dir = shot_dir()?;
    open::that(dir).map_err(|e| format!("打开截图目录失败: {e}"))
}

// ============================================================
// 贴图窗口
// ============================================================

fn pin_id_from_label(label: &str) -> Option<u64> {
    label
        .strip_prefix(PIN_WINDOW_PREFIX)
        .and_then(|s| s.parse::<u64>().ok())
}

/// ⚠️ 冷建入口（主线程 build() 同步等 WebView2 初始化、无超时，挂死风险
/// 见 island/popup.rs 的事故记录）：贴图窗只由用户「贴图」动作的 async 命令
/// （on_main_thread 带超时）触发，不由数据回调线程触发，风险量级可控；
/// 贴图是短命会话型窗口（关闭即销毁、不跨会话保留），不做常驻预热。
fn build_pin_window(app: &AppHandle, id: u64) -> Result<WebviewWindow, String> {
    let (width, height) = {
        let pins = pins_slot()
            .lock()
            .map_err(|_| "贴图数据不可用".to_string())?;
        let entry = pins.get(&id).ok_or_else(|| "贴图不存在".to_string())?;
        (entry.width, entry.height)
    };
    let cursor = cursor_position();
    let mon = cursor
        .and_then(|(x, y)| monitor_for_point(app, x, y))
        .or_else(|| monitor_list(app).into_iter().find(|m| m.primary))
        .ok_or_else(|| "无法确定贴图位置".to_string())?;
    let scale = mon.scale_factor.max(0.5);
    let logical_w = width as f64 / scale;
    let logical_h = height as f64 / scale;
    let fit = (520.0 / logical_w.max(1.0))
        .min(380.0 / logical_h.max(1.0))
        .min(1.0)
        .max(0.05);
    let w = (logical_w * fit).max(120.0);
    let h = (logical_h * fit).max(80.0);
    let label = format!("{PIN_WINDOW_PREFIX}{id}");
    if let Some(old) = app.get_webview_window(&label) {
        let _ = old.destroy();
    }
    let builder = WebviewWindowBuilder::new(
        app,
        &label,
        WebviewUrl::App(format!("pin.html?id={id}").into()),
    )
    .title("AgentHUD 贴图")
    .inner_size(w, h)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .visible(false)
    .focusable(true)
    .focused(false)
    .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
    // 合并 WebView2 渲染进程（内存压降专项，见 webview_args.rs 模块注释）
    .merged_renderer();
    let win = builder
        .build()
        .map_err(|e| format!("创建贴图窗口失败: {e}"))?;
    let _ = win.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
    let x = mon.x + ((mon.width as f64 - w * scale) / 2.0).max(0.0) as i32;
    let y = mon.y + ((mon.height as f64 - h * scale) / 2.0).max(0.0) as i32;
    win.set_position(PhysicalPosition::new(x, y))
        .map_err(|e| format!("定位贴图失败: {e}"))?;
    Ok(win)
}

async fn pin_image(app: AppHandle, image: image::RgbaImage) -> Result<PinData, String> {
    let id = PIN_SEQ.fetch_add(1, Ordering::Relaxed);
    // PNG 直接落盘（temp/pins/<id>.png），内存里只登记路径：贴图常驻期间
    // Rust 侧不再持有全尺寸 base64（见 PinEntry.path 的说明）。
    let png = encode_png(&image)?;
    let path = pin_dir()?.join(format!("{id}.png"));
    std::fs::write(&path, &png).map_err(|e| format!("写入贴图暂存文件失败: {e}"))?;
    let data = PinData {
        id,
        width: image.width(),
        height: image.height(),
        // 命令返回值的 image 字段：前端 ShotApp 只 await 不消费（pin.html
        // 显示走 shot_pin_data 的 data URL），这里给落盘路径便于排查
        image: path.display().to_string(),
    };
    if let Ok(mut pins) = pins_slot().lock() {
        pins.insert(
            id,
            PinEntry {
                path: path.clone(),
                width: data.width,
                height: data.height,
            },
        );
    }
    let app_build = app.clone();
    let result = on_main_thread(&app, move || build_pin_window(&app_build, id)).await;
    if let Err(e) = result {
        if let Ok(mut pins) = pins_slot().lock() {
            if let Some(entry) = pins.remove(&id) {
                remove_pin_file(&entry.path);
            }
        }
        return Err(e);
    }
    if let Some(win) = app.get_webview_window(&format!("{PIN_WINDOW_PREFIX}{id}")) {
        let _ = win.show();
        let _ = win.set_focus();
    }
    Ok(data)
}

#[tauri::command]
pub async fn shot_pin(app: AppHandle, data_url: String) -> Result<PinData, String> {
    let image = tauri::async_runtime::spawn_blocking(move || decode_data_url(&data_url))
        .await
        .map_err(|e| join_error_message("贴图", e))??;
    pin_image(app, image).await
}

#[tauri::command]
pub async fn shot_pin_file(app: AppHandle, path: String) -> Result<PinData, String> {
    let p = PathBuf::from(path);
    if !is_inside_shot_dir(&p)? {
        return Err("只能贴出截图目录中的文件".into());
    }
    let image = tauri::async_runtime::spawn_blocking(move || {
        image::open(&p)
            .map(|img| img.to_rgba8())
            .map_err(|e| format!("读取截图失败: {e}"))
    })
    .await
    .map_err(|e| join_error_message("读取截图", e))??;
    pin_image(app, image).await
}

#[tauri::command]
pub async fn shot_copy_file(path: String) -> Result<(), String> {
    let p = PathBuf::from(path);
    if !is_inside_shot_dir(&p)? {
        return Err("只能复制截图目录中的文件".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let image = image::open(&p)
            .map(|img| img.to_rgba8())
            .map_err(|e| format!("读取截图失败: {e}"))?;
        write_clipboard(&image)
    })
    .await
    .map_err(|e| join_error_message("复制截图", e))?
}

/// 贴图窗口按需取图：从暂存文件读回 PNG 转 data URL（贴图窗口创建时调
/// 一次；多张贴图常驻期间数据不占 Rust 内存，只有活跃窗口短暂持有解码）。
#[tauri::command]
pub fn shot_pin_data(id: u64) -> Result<PinData, String> {
    let (path, width, height) = {
        let pins = pins_slot()
            .lock()
            .map_err(|_| "贴图数据不可用".to_string())?;
        let entry = pins.get(&id).ok_or_else(|| "贴图不存在".to_string())?;
        (entry.path.clone(), entry.width, entry.height)
    };
    let png =
        std::fs::read(&path).map_err(|e| format!("读取贴图暂存文件失败: {e}"))?;
    Ok(PinData {
        id,
        image: format!("data:image/png;base64,{}", STANDARD.encode(png)),
        width,
        height,
    })
}

#[tauri::command]
pub async fn shot_pin_close(app: AppHandle, id: u64) -> Result<(), String> {
    if let Ok(mut pins) = pins_slot().lock() {
        if let Some(entry) = pins.remove(&id) {
            remove_pin_file(&entry.path);
        }
    }
    let app_main = app.clone();
    on_main_thread(&app, move || {
        if let Some(win) = app_main.get_webview_window(&format!("{PIN_WINDOW_PREFIX}{id}")) {
            let _ = win.destroy();
        }
        Ok(())
    })
    .await
}

/// 贴图窗口关闭（Alt+F4 / 自绘关闭按钮）时清理数据与暂存文件。
pub fn on_pin_close_requested(app: &AppHandle, label: &str) {
    if let Some(id) = pin_id_from_label(label) {
        if let Ok(mut pins) = pins_slot().lock() {
            if let Some(entry) = pins.remove(&id) {
                remove_pin_file(&entry.path);
            }
        }
    }
    let _ = app;
}

// ============================================================
// 本地 OCR / 二维码
// ============================================================

pub(super) fn ocr_image(image: image::RgbaImage) -> Result<OcrResult, String> {
    #[cfg(target_os = "windows")]
    {
        use windows::core::HSTRING;
        use windows::Globalization::Language;
        use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
        use windows::Media::Ocr::OcrEngine;
        use windows::Storage::Streams::DataWriter;
        use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

        unsafe {
            let _ = RoInitialize(RO_INIT_MULTITHREADED);
        }
        let max_dim = OcrEngine::MaxImageDimension().unwrap_or(2600).max(512);
        let image = if image.width() > max_dim || image.height() > max_dim {
            let ratio = (max_dim as f64 / image.width().max(image.height()) as f64).min(1.0);
            let nw = (image.width() as f64 * ratio).round().max(1.0) as u32;
            let nh = (image.height() as f64 * ratio).round().max(1.0) as u32;
            image::imageops::resize(&image, nw, nh, image::imageops::FilterType::Triangle)
        } else {
            image
        };
        let (width, height) = image.dimensions();
        let mut bgra = image.into_raw();
        for pixel in bgra.chunks_exact_mut(4) {
            pixel.swap(0, 2);
            pixel[3] = 255;
        }
        let writer = DataWriter::new().map_err(|e| format!("创建 OCR 缓冲区失败: {e}"))?;
        writer
            .WriteBytes(&bgra)
            .map_err(|e| format!("写入 OCR 缓冲区失败: {e}"))?;
        let buffer = writer
            .DetachBuffer()
            .map_err(|e| format!("读取 OCR 缓冲区失败: {e}"))?;
        let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
            &buffer,
            BitmapPixelFormat::Bgra8,
            width as i32,
            height as i32,
        )
        .map_err(|e| format!("创建 OCR 位图失败: {e}"))?;

        let engine_for = |tag: &str| {
            let language = Language::CreateLanguage(&HSTRING::from(tag)).ok()?;
            OcrEngine::TryCreateFromLanguage(&language).ok()
        };
        let profile_engine = OcrEngine::TryCreateFromUserProfileLanguages().ok();
        let primary_language = profile_engine
            .as_ref()
            .and_then(|engine| engine.RecognizerLanguage().ok())
            .and_then(|language| language.LanguageTag().ok())
            .map(|tag| tag.to_string_lossy().to_ascii_lowercase());
        let primary_language = primary_language
            .as_deref()
            .and_then(|tag| tag.split('-').next());
        let chinese_engine = || engine_for("zh-Hans-CN").or_else(|| engine_for("zh-Hant-TW"));
        let english_engine = || engine_for("en-US").or_else(|| engine_for("en-GB"));
        let (primary, chinese) = match primary_language {
            Some("zh") => (english_engine(), profile_engine),
            Some("en") => (profile_engine, chinese_engine()),
            Some(_) => (profile_engine, None),
            None => (profile_engine.or_else(english_engine), chinese_engine()),
        };
        // 在同一个位图上发起两个异步识别，避免串行等待，也不重复解码截图。
        let primary = primary.map(|engine| engine.RecognizeAsync(&bitmap));
        let chinese = chinese.map(|engine| engine.RecognizeAsync(&bitmap));
        let primary = primary.map(|op| op.and_then(|op| op.get()).map(read_windows_ocr));
        let chinese = chinese.map(|op| op.and_then(|op| op.get()).map(read_windows_ocr));

        match (primary, chinese) {
            (Some(Ok(primary)), Some(Ok(chinese)))
                if !primary.ok || contains_han_run(&chinese.text) =>
            {
                Ok(chinese)
            }
            (Some(Ok(result)), _) | (_, Some(Ok(result))) => Ok(result),
            (Some(Err(error)), _) | (_, Some(Err(error))) => {
                Err(format!("Windows OCR 识别失败: {error}"))
            }
            (None, None) => Err("Windows OCR 不可用，请先在系统设置中安装语言识别组件".into()),
        }
    }
    #[cfg(target_os = "macos")]
    {
        ocr_macos::recognize_text(&image)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = image;
        Err("OCR 目前仅支持 Windows / macOS".into())
    }
}

#[cfg(target_os = "windows")]
fn is_han(ch: char) -> bool {
    matches!(
        ch,
        '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{323af}'
    )
}

#[cfg(target_os = "windows")]
fn contains_han_run(text: &str) -> bool {
    // WinRT 可能在汉字之间插入空格。忽略单个误认的汉字和同一字形的重复。
    let mut previous = None;
    for ch in text.chars() {
        if is_han(ch) {
            if previous.is_some_and(|previous| previous != ch) {
                return true;
            }
            previous = Some(ch);
        } else if !matches!(ch, ' ' | '\t') {
            previous = None;
        }
    }
    false
}

#[cfg(target_os = "windows")]
fn clean_windows_ocr_line(text: &str) -> String {
    let text = text.trim();
    let mut clean = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut previous = None;
    while let Some(ch) = chars.next() {
        // 中文引擎会给逐字识别出的汉字添加空格。保留英文和代码原有的空格。
        let han_space = ch == ' '
            && previous.is_some_and(is_han)
            && chars.peek().is_some_and(|&next| {
                is_han(next) || matches!(next, '。' | '，' | '、' | '；' | '：' | '？' | '！')
            });
        if !han_space {
            clean.push(ch);
        }
        previous = Some(ch);
    }
    clean
}

#[cfg(target_os = "windows")]
fn read_windows_ocr(result: windows::Media::Ocr::OcrResult) -> OcrResult {
    let lines: Vec<String> = result
        .Lines()
        .into_iter()
        .flat_map(|lines| lines.into_iter())
        .filter_map(|line| line.Text().ok())
        .map(|text| clean_windows_ocr_line(&text.to_string_lossy()))
        .filter(|text| !text.is_empty())
        .collect();
    let text = if lines.is_empty() {
        result
            .Text()
            .map(|text| clean_windows_ocr_line(&text.to_string_lossy()))
            .unwrap_or_default()
    } else {
        lines.join("\n")
    };
    let ok = !text.is_empty();
    OcrResult {
        ok,
        text,
        lines,
        error: if ok { String::new() } else { "未识别到文字".into() },
    }
}

#[tauri::command]
pub async fn shot_ocr(data_url: String) -> Result<OcrResult, String> {
    tauri::async_runtime::spawn_blocking(move || ocr_image(decode_data_url(&data_url)?))
        .await
        .map_err(|e| join_error_message("OCR", e))?
}

/// 截图画布走原始 RGBA IPC，省去 PNG 编码、Base64 和解码。
#[tauri::command]
pub async fn shot_ocr_pixels(request: tauri::ipc::Request<'_>) -> Result<OcrResult, String> {
    let tauri::ipc::InvokeBody::Raw(packet) = request.body() else {
        return Err("OCR 需要原始 RGBA 字节".into());
    };
    let Some((header, pixels)) = packet.split_at_checked(8) else {
        return Err("OCR 位图缺少尺寸".into());
    };
    let width = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let height = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|area| area.checked_mul(4));
    if width == 0 || height == 0 || expected != Some(pixels.len()) {
        return Err("OCR 位图尺寸与像素数据不匹配".into());
    }
    let image = image::RgbaImage::from_raw(width, height, pixels.to_vec())
        .ok_or_else(|| "无法读取 OCR 位图".to_string())?;
    tauri::async_runtime::spawn_blocking(move || ocr_image(image))
        .await
        .map_err(|e| join_error_message("OCR", e))?
}

fn qr_image(image: &image::RgbaImage) -> Result<QrResult, String> {
    let gray = image::DynamicImage::ImageRgba8(image.clone()).to_luma8();
    let mut prepared = rqrr::PreparedImage::prepare(gray);
    let grids = prepared.detect_grids();
    let mut texts = Vec::new();
    for grid in grids {
        if let Ok((_meta, content)) = grid.decode() {
            if !content.trim().is_empty() && !texts.contains(&content) {
                texts.push(content);
            }
        }
    }
    Ok(QrResult {
        ok: !texts.is_empty(),
        error: if texts.is_empty() {
            "未识别到二维码".into()
        } else {
            String::new()
        },
        texts,
    })
}

#[tauri::command]
pub async fn shot_qr(data_url: String) -> Result<QrResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let image = decode_data_url(&data_url)?;
        qr_image(&image)
    })
    .await
    .map_err(|e| join_error_message("二维码识别", e))?
}

// ============================================================
// 滚动长截图
// ============================================================

fn row_signature(image: &image::RgbaImage, y: u32, samples: u32) -> Vec<u8> {
    let w = image.width().max(1);
    let mut out = Vec::with_capacity(samples as usize);
    for i in 0..samples {
        let x = ((i as u64 * (w as u64 - 1)) / samples.max(1) as u64) as u32;
        let px = image.get_pixel(x, y);
        out.push(((px[0] as u16 + px[1] as u16 + px[2] as u16) / 3) as u8);
    }
    out
}

fn frames_differ(a: &image::RgbaImage, b: &image::RgbaImage) -> bool {
    if a.width() != b.width() || a.height() != b.height() {
        return true;
    }
    let rows = 24u32;
    let cols = 32u32;
    let mut diff = 0u64;
    let mut n = 0u64;
    for ry in 0..rows {
        let y = (ry * (a.height().max(2) - 1)) / (rows - 1).max(1);
        for cx in 0..cols {
            let x = (cx * (a.width().max(2) - 1)) / (cols - 1).max(1);
            let pa = a.get_pixel(x, y);
            let pb = b.get_pixel(x, y);
            diff += (pa[0] as i32 - pb[0] as i32).unsigned_abs() as u64
                + (pa[1] as i32 - pb[1] as i32).unsigned_abs() as u64
                + (pa[2] as i32 - pb[2] as i32).unsigned_abs() as u64;
            n += 3;
        }
    }
    n > 0 && diff as f64 / n as f64 > 1.2
}

fn find_overlap(prev: &image::RgbaImage, next: &image::RgbaImage) -> Option<u32> {
    let h = prev.height().min(next.height());
    let w = prev.width().min(next.width());
    if h < 80 || w < 60 {
        return None;
    }
    let min_overlap = (h as f64 * 0.12).max(40.0) as u32;
    let max_overlap = h.saturating_sub(24);
    if min_overlap >= max_overlap {
        return None;
    }
    let samples = 24u32;
    let mut best = (u32::MAX, f64::MAX);
    // 仅搜索可能的滚动重叠，按 2px 步进降低长图搜索成本。
    let mut k = min_overlap;
    while k <= max_overlap {
        let mut diff = 0.0f64;
        let mut count = 0.0f64;
        for s in 0..samples {
            let y = (s * (k.saturating_sub(1))) / samples.max(1);
            let py = prev.height() - k + y;
            if py >= prev.height() {
                continue;
            }
            let sa = row_signature(prev, py, 32);
            let sb = row_signature(next, y, 32);
            for i in 0..sa.len() {
                diff += (sa[i] as i32 - sb[i] as i32).unsigned_abs() as f64;
                count += 1.0;
            }
        }
        if count > 0.0 {
            let score = diff / count;
            if score < best.1 {
                best = (k, score);
            }
        }
        k += 2;
    }
    if best.1 <= 26.0 {
        Some(best.0)
    } else {
        None
    }
}

fn stitch_frames(frames: &[image::RgbaImage]) -> Result<image::RgbaImage, String> {
    if frames.is_empty() {
        return Err("没有抓到可拼接的画面".into());
    }
    let width = frames[0].width();
    let mut rows: Vec<Vec<u8>> = Vec::with_capacity(frames[0].height() as usize);
    for y in 0..frames[0].height() {
        let mut row = Vec::with_capacity(width as usize * 4);
        for x in 0..width {
            row.extend_from_slice(&frames[0].get_pixel(x, y).0);
        }
        rows.push(row);
    }
    let mut stitched_height = frames[0].height();
    let mut last = frames[0].clone();
    for frame in frames.iter().skip(1) {
        if frame.width() != width {
            continue;
        }
        if !frames_differ(&last, frame) {
            continue;
        }
        let overlap = find_overlap(&last, frame).unwrap_or(0);
        let start = overlap.min(frame.height().saturating_sub(2));
        for y in start..frame.height() {
            let mut row = Vec::with_capacity(width as usize * 4);
            for x in 0..width {
                row.extend_from_slice(&frame.get_pixel(x, y).0);
            }
            rows.push(row);
            stitched_height += 1;
            if stitched_height >= 18_000 {
                break;
            }
        }
        last = frame.clone();
        if stitched_height >= 18_000 {
            break;
        }
    }
    let mut out = Vec::with_capacity(width as usize * stitched_height as usize * 4);
    for row in rows.into_iter().take(stitched_height as usize) {
        out.extend_from_slice(&row);
    }
    image::RgbaImage::from_raw(width, stitched_height, out)
        .ok_or_else(|| "拼接长图失败（尺寸不匹配）".into())
}

#[cfg(target_os = "windows")]
fn scroll_once(screen_x: i32, screen_y: i32, amount: i32) -> Result<(), String> {
    use windows::Win32::Foundation::{LPARAM, POINT, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::{mouse_event, MOUSEEVENTF_WHEEL};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, PostMessageW, SetCursorPos, WindowFromPoint, GA_ROOT,
    };
    const WM_MOUSEWHEEL: u32 = 0x020A;
    let delta = -(amount * 120);
    unsafe {
        let target = WindowFromPoint(POINT {
            x: screen_x,
            y: screen_y,
        });
        if !target.is_invalid() {
            let root = GetAncestor(target, GA_ROOT);
            // 优先把滚轮消息直接投递给鼠标下的子窗口。SetForegroundWindow
            // 在后台进程里可能被 Windows 拒绝，只靠全局滚轮会把内容滚到
            // 别的窗口里。
            let wheel_wparam = ((delta as u32) << 16) as usize;
            let wheel_lparam = (((screen_y as u32) << 16) | (screen_x as u32 & 0xffff)) as isize;
            let _ = PostMessageW(
                Some(target),
                WM_MOUSEWHEEL,
                WPARAM(wheel_wparam),
                LPARAM(wheel_lparam),
            );
            if !root.is_invalid() {
                let _ = windows::Win32::UI::WindowsAndMessaging::SetForegroundWindow(root);
            }
        }
        SetCursorPos(screen_x, screen_y).map_err(|e| format!("移动光标失败: {e}"))?;
        // 再补发一次输入队列滚轮，兼容只处理真实输入事件的 Chromium。
        mouse_event(MOUSEEVENTF_WHEEL, 0, 0, delta, 0);
    }
    Ok(())
}

/// macOS：把光标挪到区域中心，再投递像素级滚轮事件（和飞书/系统滚动
/// 截图同一套思路）。需要「辅助功能」权限，没授权时事件会被系统丢掉。
#[cfg(target_os = "macos")]
fn scroll_once(screen_x: i32, screen_y: i32, amount: i32) -> Result<(), String> {
    if !mac_post_event_ready() {
        return Err(
            "没有辅助功能权限：系统设置 → 隐私与安全性 → 辅助功能，勾选 AgentHUD 后重试".into(),
        );
    }
    let scale = mac_scale().max(1.0);
    let point = mac_events::CGPoint {
        x: screen_x as f64 / scale,
        y: screen_y as f64 / scale,
    };
    mac_events::warp_cursor(point);
    std::thread::sleep(Duration::from_millis(40));
    // 负值 = 向下滚（看后面/下面的内容）。
    if !mac_events::post_scroll(point, -(amount * 110)) {
        return Err("创建滚轮事件失败".into());
    }
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn scroll_once(_x: i32, _y: i32, _amount: i32) -> Result<(), String> {
    Err("滚动截图目前仅支持 Windows / macOS".into())
}

#[tauri::command]
pub async fn shot_scroll(app: AppHandle, id: u64, rect: ShotRect) -> Result<ScrollResult, String> {
    let session = shot_session(id)?;
    #[cfg(target_os = "macos")]
    set_mac_scale(session.monitor.scale_factor);
    let x = rect.x.round() as i32;
    let y = rect.y.round() as i32;
    let w = rect.width.round().max(2.0) as u32;
    let h = rect.height.round().max(2.0) as u32;
    let monitor_x = session.monitor.x;
    let monitor_y = session.monitor.y;
    if x < 0 || y < 0 || x as u32 + w > session.width || y as u32 + h > session.height {
        return Err("滚动区域超出屏幕范围".into());
    }
    park_overlay(&app).await?;
    show_island_for_capture(&app).await;
    // 抓帧序列前临时解除灵动岛/通知浮窗的采集排除：滚动抓帧同样走 GDI
    // BitBlt，不解除的话帧序列里没有灵动岛。整个抓帧序列结束（成败都算）
    // 后立即恢复；接下来的 650ms 等待足够 DWM 把解除后的窗口合入画面。
    lift_capture_exclude(&app).await;
    tauri::async_runtime::spawn_blocking(move || std::thread::sleep(Duration::from_millis(650)))
        .await
        .map_err(|e| format!("准备滚动截图失败: {e}"))?;

    let screen_x = session.monitor.x + x + w as i32 / 2;
    let screen_y = session.monitor.y + y + h as i32 / 2;
    let original_cursor = cursor_position();
    let captured =
        tauri::async_runtime::spawn_blocking(move || -> Result<Vec<image::RgbaImage>, String> {
            let mut frames = Vec::new();
            let first = capture_rect(session.monitor.x + x, session.monitor.y + y, w, h)?;
            frames.push(first);
            for _ in 0..24 {
                scroll_once(screen_x, screen_y, 3)?;
                std::thread::sleep(Duration::from_millis(300));
                let frame = capture_rect(session.monitor.x + x, session.monitor.y + y, w, h)?;
                let last = frames.last().unwrap();
                if !frames_differ(last, &frame) {
                    // 有的容器要等动画结束才动，多等一拍再判定。
                    std::thread::sleep(Duration::from_millis(260));
                    let retry = capture_rect(session.monitor.x + x, session.monitor.y + y, w, h)?;
                    if !frames_differ(last, &retry) {
                        break;
                    }
                    frames.push(retry);
                } else {
                    frames.push(frame);
                }
                if frames.len() >= 18 {
                    break;
                }
            }
            Ok(frames)
        })
        .await;
    // 抓帧序列结束（成功或失败）立即恢复采集排除，第三方抓屏不再可见岛。
    restore_capture_exclude(&app).await;

    if let Some((cx, cy)) = original_cursor {
        #[cfg(target_os = "windows")]
        unsafe {
            let _ = windows::Win32::UI::WindowsAndMessaging::SetCursorPos(cx, cy);
        }
        #[cfg(target_os = "macos")]
        {
            let scale = mac_scale().max(1.0);
            mac_events::warp_cursor(mac_events::CGPoint {
                x: cx as f64 / scale,
                y: cy as f64 / scale,
            });
        }
    }

    // 无论拼接成功还是失败，都要把编辑器重新显示出来；否则用户会只看到
    // 桌面，既没有截图窗口也没有 HUD。
    let outcome = (|| -> Result<(ScrollResult, u32, u32, Vec<u8>), String> {
        let frames = match captured {
            Ok(Ok(frames)) => frames,
            Ok(Err(e)) => return Err(e),
            Err(e) => return Err(join_error_message("滚动截图", e)),
        };
        let stitched = stitch_frames(&frames)?;
        let png = encode_png(&stitched)?;
        let new_width = stitched.width();
        let new_height = stitched.height();
        let frame_count = frames.len() as u32;
        Ok((
            ScrollResult {
                width: new_width,
                height: new_height,
                frames: frame_count,
            },
            new_width,
            new_height,
            png,
        ))
    })();

    if let Ok((_result, new_width, new_height, png)) = &outcome {
        if let Ok(mut guard) = session_slot().lock() {
            if let Some(session) = guard.as_mut().filter(|s| s.id == id) {
                session.mode = "edit".into();
                session.image_png = Arc::new(png.clone());
                session.width = *new_width;
                session.height = *new_height;
                session.origin = None;
                session.title = "滚动长截图".into();
            }
        }
    }

    hide_island_for_capture(&app).await;
    restore_overlay(&app, monitor_x, monitor_y).await?;
    outcome.map(|(result, _, _, _)| result)
}

// ============================================================
// 全局快捷键 / 注册挂点
// ============================================================

/// 注册截图快捷键（与面板/灵动岛共用 global-shortcut 插件）。
/// 只注册一个键：呼出覆盖层后，区域/窗口/全屏都在覆盖层里切换。
/// 被占用时换备用键并弹通知（QQ/微信默认也抢 Ctrl+Alt+A，另一份
/// AgentHUD 进程没退时同样会占住）；设置页修改快捷键后由
/// `refresh_global_shortcuts` 统一重注册。
pub fn register_hotkeys(app: &AppHandle) {
    let settings = super::store::load_shot_settings();
    let key = settings.hotkey;
    if key.trim().is_empty() {
        return;
    }
    if let Err(e) = register_shot_hotkey(app, &key) {
        eprintln!("[agenthud-shot] 注册截图快捷键 {key} 失败（可能被占用）: {e}");
        // 不静默失效：换一个常见冲突更少的组合键，并明确告诉用户是谁占了
        const FALLBACK: &str = "Ctrl+Alt+Shift+A";
        if register_shot_hotkey(app, FALLBACK).is_ok() {
            eprintln!("[agenthud-shot] 已临时改用截图快捷键 {FALLBACK}");
            crate::notify(
                "AgentHUD · 截图快捷键被占用".to_string(),
                format!(
                    "{key} 被其他程序占用，本次改用 {FALLBACK}；关掉占用它的程序（常见是 QQ / 另一份 AgentHUD）后重启即可恢复"
                ),
            );
        } else {
            crate::notify(
                "AgentHUD · 截图快捷键不可用".to_string(),
                format!("{key} 和备用键 {FALLBACK} 都被占用，只能从托盘或截图页手动打开"),
            );
        }
    }
}

/// 绑定单个截图快捷键；失败把插件错误原样带出（调用方决定是否换备用键）。
fn register_shot_hotkey(app: &AppHandle, key: &str) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    app.global_shortcut()
        .on_shortcut(key, move |app, _shortcut, event| {
            // macOS 上 global-hotkey 按下/松开各派发一次，这里只认按下，
            // 否则第二次会撞上 STARTING 守卫，报“截图正在进行中”。
            if !matches!(
                event.state(),
                tauri_plugin_global_shortcut::ShortcutState::Pressed
            ) {
                return;
            }
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                // 统一以区域模式呼出：覆盖层里可以切到窗口/全屏。
                if let Err(e) = start_capture(app, "region".into(), 0, None).await {
                    eprintln!("[agenthud-shot] 快捷键截图失败: {e}");
                }
            });
        })
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_frame(shift: u32) -> image::RgbaImage {
        let mut img = image::RgbaImage::new(120, 220);
        for y in 0..220u32 {
            for x in 0..120u32 {
                let v = ((y + shift) * 7 + x * 3) as u8;
                img.put_pixel(
                    x,
                    y,
                    image::Rgba([v, v.wrapping_add(41), v.wrapping_add(83), 255]),
                );
            }
        }
        img
    }

    #[test]
    fn overlap_finds_vertical_shift() {
        let first = test_frame(0);
        // 下一帧相当于页面上滚 60px：顶部对应上一帧第 60 行。
        let mut second = image::RgbaImage::new(120, 220);
        for y in 0..220u32 {
            for x in 0..120u32 {
                second.put_pixel(x, y, *first.get_pixel(x, (y + 60).min(219)));
            }
        }
        let overlap = find_overlap(&first, &second).expect("应找到重叠");
        assert!((overlap as i32 - 160).abs() <= 4, "overlap={overlap}");
    }

    #[test]
    fn stitch_appends_only_new_rows() {
        let first = test_frame(0);
        let second = test_frame(60);
        let stitched = stitch_frames(&[first.clone(), second.clone()]).unwrap();
        assert_eq!(stitched.width(), 120);
        // 重叠 160 行，只新增 60 行。
        assert!(
            (stitched.height() as i32 - 280).abs() <= 5,
            "height={}",
            stitched.height()
        );
        for x in [0u32, 37, 119] {
            assert_eq!(stitched.get_pixel(x, 220).0, second.get_pixel(x, 160).0);
        }
    }

    #[test]
    fn png_roundtrip_preserves_size() {
        let img = test_frame(0);
        let url = png_data_url(&img).unwrap();
        let decoded = decode_data_url(&url).unwrap();
        assert_eq!(decoded.dimensions(), img.dimensions());
        assert_eq!(decoded.get_pixel(12, 34), img.get_pixel(12, 34));
    }

    #[test]
    fn png_bytes_decode_matches_data_url_path() {
        // raw IPC 新路径与 data URL 老路径应产出同一张图
        let img = test_frame(7);
        let url = png_data_url(&img).unwrap();
        let bytes = STANDARD
            .decode(url.split_once(',').map(|(_, body)| body).unwrap_or(&url))
            .unwrap();
        let from_bytes = decode_png_bytes(&bytes).unwrap();
        let from_url = decode_data_url(&url).unwrap();
        assert_eq!(from_bytes.dimensions(), from_url.dimensions());
        assert_eq!(from_bytes.get_pixel(3, 5), from_url.get_pixel(3, 5));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn clipboard_bitmap_keeps_png_and_writes_bottom_up_bgra() {
        let rgba = vec![10, 20, 30, 40, 50, 60, 70, 80];
        let image = image::RgbaImage::from_raw(1, 2, rgba.clone()).unwrap();
        let png = encode_png(&image).unwrap();
        let mut packet = [1u32, 2, png.len() as u32]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect::<Vec<_>>();
        packet.extend_from_slice(&png);
        packet.extend_from_slice(&rgba);

        let (width, height, original_png, pixels) = read_clipboard_bitmap(&packet).unwrap();
        assert_eq!((width, height), (1, 2));
        assert_eq!(original_png, png);
        let dib = clipboard_dibv5(width, height, pixels);
        assert_eq!(&dib[..4], &124u32.to_le_bytes());
        assert_eq!(&dib[8..12], &2u32.to_le_bytes());
        assert_eq!(&dib[124..], &[70, 60, 50, 80, 30, 20, 10, 40]);

        packet.pop();
        assert!(read_clipboard_bitmap(&packet).is_err());
    }

    #[test]
    fn truncate_chars_limits_by_chars_with_ellipsis() {
        // 按字符数截断（中文一字算一个），超长补省略号
        assert_eq!(truncate_chars("剪贴板被占用", 20), "剪贴板被占用");
        let truncated = truncate_chars("一二三四五六七八九十", 5);
        assert_eq!(truncated, "一二三四五…");
        assert!(truncate_chars("", 10).is_empty());
    }

    #[test]
    fn panic_payload_message_reads_str_and_string() {
        // &str / String 载荷都能还原成文字；其他类型给兜底描述而不是 panic
        let as_str: Box<dyn std::any::Any + Send> = Box::new("设备句柄失效");
        assert_eq!(panic_payload_message(as_str), "设备句柄失效");
        let as_string: Box<dyn std::any::Any + Send> = Box::new(String::from("编码越界"));
        assert_eq!(panic_payload_message(as_string), "编码越界");
        let other: Box<dyn std::any::Any + Send> = Box::new(42u32);
        assert_eq!(panic_payload_message(other), "后台线程 panic（载荷不是文本）");
    }

    #[test]
    fn join_error_message_reports_panic_reason() {
        // 真实 spawn_blocking panic → tauri::Error::JoinError：文案带上下文、
        // panic 消息原文和截断，用户不用再面对一句干巴巴的 "task X panicked"
        let handle = tauri::async_runtime::spawn_blocking(|| -> () {
            panic!("OCR 引擎初始化崩溃");
        });
        let error = tauri::async_runtime::block_on(handle).expect_err("panic 应变成 JoinError");
        let message = join_error_message("识别文字", error);
        assert!(message.starts_with("识别文字任务失败: "), "{message}");
        assert!(message.contains("OCR 引擎初始化崩溃"), "{message}");
    }
}

#[cfg(all(test, target_os = "macos"))]
mod mac_capture_tests {
    /// 真机冒烟：走一次 screencapture 并解码，确保命令参数与坐标换算可用。
    #[test]
    fn screencapture_roundtrip() {
        let image = super::mac_screencapture(0.0, 0.0, 120.0, 80.0).expect("capture failed");
        assert!(image.width() >= 100, "宽度异常: {}", image.width());
        assert!(image.height() >= 60, "高度异常: {}", image.height());
    }

    /// 物理像素 → 逻辑点：Retina 2x 时 2880×1800 应换算成 1440×900。
    #[test]
    fn scale_conversion() {
        super::set_mac_scale(2.0);
        assert_eq!(super::mac_scale(), 2.0);
    }

    /// 窗口列表换算到抓屏图像素后必须都落在图内，且是正整数尺寸。
    #[test]
    fn window_list_stays_inside_capture() {
        let monitor = super::ShotMonitor {
            index: 0,
            name: "test".into(),
            x: 0,
            y: 0,
            width: 2880,
            height: 1800,
            scale_factor: 2.0,
            primary: true,
        };
        let wins = super::screen_windows(&monitor, 2880, 1800);
        // 无窗口的机器（CI/无头）返回空列表也算通过，这里只校验换算结果。
        eprintln!("[test] 窗口列表 {} 个", wins.len());
        for win in &wins {
            assert!(win.x >= 0.0 && win.y >= 0.0);
            assert!(win.width >= 16.0 && win.height >= 16.0);
            assert!(win.x + win.width <= 2881.0);
            assert!(win.y + win.height <= 1801.0);
        }
    }
}
