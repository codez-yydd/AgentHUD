//! 灵动岛剪贴板：最近若干条文本 / 图片（**内存历史，退出即清空**）。
//!
//! 用 arboard 轮询系统剪贴板；同一内容不重复入栈。点击历史项经
//! `island_clipboard_copy` 写回剪贴板。
//!
//! 刻意不落盘：剪贴板里经常是密码 / token / 私密内容，写进
//! `~/.agenthud/` 属于凭空多出来的泄漏面。条数上限可调（5–100，默认 10），
//! 钉住的条目不会被新内容挤出、也不会被「清空」清掉；图片条目可转文字
//! （按 ID 复用截图 OCR，原图不进 WebView）。

use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

pub const CLIPBOARD_EVENT: &str = "zbar://island-clipboard";
/// 条数上限：默认 10，可在设置里调到 5–100
const DEFAULT_LIMIT: usize = 10;
const MIN_LIMIT: usize = 5;
const MAX_LIMIT: usize = 100;

static STOP: AtomicBool = AtomicBool::new(false);
static GEN: AtomicU64 = AtomicU64::new(0);
static APP: OnceLock<Mutex<Option<AppHandle>>> = OnceLock::new();
/// 历史容器存 Arc 条目：emit / 命令拉取只克隆指针列表（条数 ≤ 上限），
/// png 大缓冲与文本长串不再随每次推送/拉取整份复制。
static ITEMS: OnceLock<Mutex<Vec<Arc<ClipItem>>>> = OnceLock::new();
// 隐藏板块后重启采集线程也不复用 ID，避免缩略图和 OCR 读到另一条记录。
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static LAST_HASH: AtomicU64 = AtomicU64::new(0);
/// 当前条数上限（AtomicUsize 读多写少：轮询线程每拍都要读）
static LIMIT: AtomicUsize = AtomicUsize::new(DEFAULT_LIMIT);
/// 正在写剪贴板的并发计数（截图复制 / 历史回写）：大于 0 时后台轮询跳过
/// 本拍。Windows 的 OpenClipboard 是独占的，轮询读一张大图要卡住剪贴板
/// 几十毫秒，正好赶上用户点「复制」就会 `ClipboardOccupied`。
static WRITING: AtomicUsize = AtomicUsize::new(0);
/// 写剪贴板前的「让行」请求：置位后轮询线程从下一拍起直接跳过，直到
/// 恢复。WRITING 只能拦住「下一拍」，拦不住正在进行中的一拍（拉全尺寸
/// RGBA 持锁几十毫秒），这里补上这一层。
static PAUSED: AtomicBool = AtomicBool::new(false);
/// 轮询线程正在读剪贴板（poll_once 进行中）；让行方据此等待当前拍让出。
static POLLING: AtomicBool = AtomicBool::new(false);

/// 写剪贴板前调用，返回的 guard drop 时计数减一；轮询线程只在计数为 0
/// 时读剪贴板，避免自己抢自己。
pub(crate) struct ClipboardWriteGuard;

impl Drop for ClipboardWriteGuard {
    fn drop(&mut self) {
        WRITING.fetch_sub(1, Ordering::SeqCst);
    }
}

/// 请求轮询线程暂停，并等正在进行的读拍让出剪贴板（最多 ~150ms：一拍
/// 读大图的持锁时间在几十毫秒量级，150ms 足够它跑完，不至于白等）。
/// 恢复交给 `begin_write` 收尾——届时 WRITING 计数已生效，轮询自然跳拍。
fn suspend_polling_while_reading() {
    PAUSED.store(true, Ordering::SeqCst);
    let deadline = Instant::now() + Duration::from_millis(150);
    while POLLING.load(Ordering::SeqCst) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(5));
    }
}

pub(crate) fn begin_write() -> ClipboardWriteGuard {
    // 先让轮询停拍、等当前读拍退出，再置写计数；恢复暂停标志放在写计数
    // 之后，两个状态无缝衔接，轮询全程不会撞上这次写入。
    suspend_polling_while_reading();
    WRITING.fetch_add(1, Ordering::SeqCst);
    PAUSED.store(false, Ordering::SeqCst);
    ClipboardWriteGuard
}

fn is_writing() -> bool {
    WRITING.load(Ordering::SeqCst) > 0
}

fn app_slot() -> &'static Mutex<Option<AppHandle>> {
    APP.get_or_init(|| Mutex::new(None))
}
fn items_slot() -> &'static Mutex<Vec<Arc<ClipItem>>> {
    ITEMS.get_or_init(|| Mutex::new(Vec::new()))
}

/// 列表与事件只传摘要。原文和图片仅供本地搜索、复制、缩略图及 OCR。
#[derive(Debug, Clone, Serialize)]
pub struct ClipItem {
    pub id: u64,
    pub kind: String,
    #[serde(skip)]
    pub text: String,
    pub preview: String,
    pub time: i64,
    pub width: u32,
    pub height: u32,
    /// 钉住：不会被新内容挤出、也不会被「清空」清掉
    pub pinned: bool,
    /// 图片条目的 PNG 原始字节（唯一内存副本；文本条目为空）
    #[serde(skip)]
    png: Arc<Vec<u8>>,
    #[serde(skip)]
    thumb: Arc<Vec<u8>>,
}

fn hash_bytes(bytes: &[u8]) -> u64 {
    let mut h = DefaultHasher::new();
    bytes.hash(&mut h);
    h.finish()
}

/// 展示顺序：钉住的在前，其余保持插入顺序（新的在前）。
/// 用稳定分区，避免交换法把未钉住条目之间的先后顺序打乱。
fn sort_for_display(items: &mut Vec<Arc<ClipItem>>) {
    let (pinned, rest): (Vec<Arc<ClipItem>>, Vec<Arc<ClipItem>>) =
        items.drain(..).partition(|item| item.pinned);
    items.extend(pinned);
    items.extend(rest);
}

/// 超限淘汰：只淘汰最旧的**未钉住**条目；全钉住时宁可超出上限也不丢。
fn prune_to_limit(items: &mut Vec<Arc<ClipItem>>, limit: usize) {
    while items.len() > limit {
        match items.iter().rposition(|item| !item.pinned) {
            Some(index) => {
                items.remove(index);
            }
            None => break,
        }
    }
}

fn clamp_limit(limit: usize) -> usize {
    limit.clamp(MIN_LIMIT, MAX_LIMIT)
}

// 事件只传失效通知。收起时不推送任何历史，展开剪贴板页后再拉最新摘要。
fn emit(app: &AppHandle) {
    let _ = app.emit(CLIPBOARD_EVENT, ());
}

fn push_item(item: ClipItem) {
    let mut guard = match items_slot().lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    guard.retain(|i| i.preview != item.preview || i.kind != item.kind);
    guard.insert(0, Arc::new(item));
    prune_to_limit(&mut guard, LIMIT.load(Ordering::Relaxed));
}

fn clipboard_sequence() -> Option<u32> {
    #[cfg(windows)]
    {
        clipboard_win::seq_num().map(|n| n.get())
    }
    #[cfg(not(windows))]
    {
        None
    }
}

// 只确认成功读取且前后序号一致的快照。独占冲突、延迟渲染、读取期间再次复制均重试。
fn confirmed_sequence(before: Option<u32>, after: Option<u32>, success: bool) -> Option<u32> {
    before.filter(|_| success && before == after)
}

fn image_item(image: image::RgbaImage) -> Result<ClipItem, String> {
    let (width, height) = image.dimensions();
    let png = Arc::new(super::screenshot::encode_png(&image)?);
    // 42×30 CSS 像素，采集时复用解码好的像素，避免打开历史时并发解码多张 4K 图片。
    let thumb = if width <= 144 && height <= 144 {
        png.clone()
    } else {
        let small = image::DynamicImage::ImageRgba8(image).thumbnail(144, 144);
        Arc::new(super::screenshot::encode_png(&small.into_rgba8())?)
    };
    Ok(ClipItem {
        id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
        kind: "image".into(),
        text: String::new(),
        preview: format!("图片 {width}×{height}"),
        time: chrono::Utc::now().timestamp_millis(),
        width,
        height,
        pinned: false,
        png,
        thumb,
    })
}

fn text_preview(text: &str) -> String {
    // 预览只取 80 字，避免为整份源代码分词和拼接。
    text.split_whitespace()
        .flat_map(|word| std::iter::once(' ').chain(word.chars()))
        .skip(1)
        .take(80)
        .collect()
}

/// Some(true) 新条目，Some(false) 已读取的重复内容，None 读取失败。
fn poll_once(clip: &mut arboard::Clipboard) -> Option<bool> {
    if let Ok(img) = clip.get_image() {
        if !img.bytes.is_empty() {
            let hash = hash_bytes(img.bytes.as_ref());
            if LAST_HASH.load(Ordering::SeqCst) == hash {
                return Some(false);
            }
            let rgba = image::RgbaImage::from_raw(
                img.width as u32,
                img.height as u32,
                img.bytes.into_owned(),
            )?;
            push_item(image_item(rgba).ok()?);
            LAST_HASH.store(hash, Ordering::SeqCst);
            return Some(true);
        }
    }
    let mut text = clip.get_text().ok()?;
    text.truncate(text.trim_end().len());
    if text.is_empty() {
        return Some(false);
    }
    let hash = hash_bytes(text.as_bytes());
    if LAST_HASH.swap(hash, Ordering::SeqCst) == hash {
        return Some(false);
    }
    push_item(ClipItem {
        id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
        kind: "text".into(),
        preview: text_preview(&text),
        text,
        time: chrono::Utc::now().timestamp_millis(),
        width: 0,
        height: 0,
        pinned: false,
        png: Arc::default(),
        thumb: Arc::default(),
    });
    Some(true)
}

pub fn start(app: AppHandle) {
    if let Ok(mut slot) = app_slot().lock() {
        *slot = Some(app.clone());
    }
    STOP.store(false, Ordering::SeqCst);
    let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    thread::Builder::new()
        .name("zbar-island-clipboard".into())
        .spawn(move || {
            let mut clip = match arboard::Clipboard::new() {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("[agenthud-island] 剪贴板不可用: {e}");
                    return;
                }
            };
            let mut last_sequence = None;
            while !STOP.load(Ordering::Relaxed) && GEN.load(Ordering::SeqCst) == gen {
                // 首拍也捕获当前剪贴板，页面打开就有内容可点；正在写剪贴板
                // 或有写入方请求让行时跳拍，下一拍再读——否则会把用户刚复制
                // 的内容卡在 ClipboardOccupied 上。
                let seq = clipboard_sequence();
                let changed = if is_writing()
                    || PAUSED.load(Ordering::SeqCst)
                    || (seq.is_some() && seq == last_sequence)
                {
                    false
                } else {
                    POLLING.store(true, Ordering::SeqCst);
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        if is_writing() || PAUSED.load(Ordering::SeqCst) {
                            return None;
                        }
                        poll_once(&mut clip)
                    }))
                    .ok()
                    .flatten();
                    last_sequence = confirmed_sequence(seq, clipboard_sequence(), result.is_some());
                    POLLING.store(false, Ordering::SeqCst);
                    result == Some(true)
                };
                if changed {
                    if let Some(app) = app_slot().lock().ok().and_then(|g| g.clone()) {
                        emit(&app);
                    }
                }
                thread::sleep(Duration::from_millis(800));
            }
        })
        .ok();
}

pub fn stop() {
    STOP.store(true, Ordering::SeqCst);
    GEN.fetch_add(1, Ordering::SeqCst);
}

#[tauri::command]
pub fn island_clipboard() -> Vec<Arc<ClipItem>> {
    let mut items = items_slot().lock().map(|g| g.clone()).unwrap_or_default();
    // 钉住的在前，与用户操作后的排序一致。
    sort_for_display(&mut items);
    items
}

fn find_item(id: u64) -> Result<Arc<ClipItem>, String> {
    items_slot()
        .lock()
        .map_err(|_| "剪贴板历史不可用".to_string())?
        .iter()
        .find(|i| i.id == id)
        .cloned()
        .ok_or_else(|| "剪贴板记录不存在".to_string())
}

fn find_image(id: u64) -> Result<Arc<ClipItem>, String> {
    let item = find_item(id)?;
    if item.png.is_empty() {
        return Err("剪贴板记录不是图片".into());
    }
    Ok(item)
}

#[tauri::command]
pub fn island_clipboard_thumbnail(id: u64) -> Result<tauri::ipc::Response, String> {
    Ok(tauri::ipc::Response::new(find_image(id)?.thumb.to_vec()))
}

#[tauri::command]
pub async fn island_clipboard_ocr(id: u64) -> Result<super::screenshot::OcrResult, String> {
    let item = find_image(id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let img = image::load_from_memory(&item.png).map_err(|e| format!("图片解码失败: {e}"))?;
        super::screenshot::ocr_image(img.into_rgba8())
    })
    .await
    .map_err(|e| super::screenshot::join_error_message("OCR", e))?
}

fn matches_query(item: &ClipItem, keyword: &str) -> bool {
    item.preview.to_lowercase().contains(keyword) || item.text.to_lowercase().contains(keyword)
}

#[tauri::command]
pub async fn island_clipboard_search(keyword: String) -> Result<Vec<u64>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let items = island_clipboard();
        items
            .iter()
            .filter(|item| matches_query(item, &keyword))
            .map(|item| item.id)
            .collect()
    })
    .await
    .map_err(|e| format!("剪贴板搜索失败: {e}"))
}

#[tauri::command]
pub fn island_clipboard_copy(id: u64) -> Result<(), String> {
    let item = find_item(id)?;
    // 回写期间让轮询线程停一拍，避免它正读着剪贴板时这里打不开。
    let _writing = begin_write();
    // 图片只解码一次，重试时只重写剪贴板
    let rgba = if item.kind == "image" {
        Some(
            image::load_from_memory(&item.png)
                .map_err(|e| format!("图片解码失败: {e}"))?
                .into_rgba8(),
        )
    } else {
        None
    };
    let mut last_err = String::new();
    for attempt in 0..3 {
        match write_clip_item(&item, rgba.as_ref()) {
            Ok(()) => {
                let hash = match rgba.as_ref() {
                    Some(img) => hash_bytes(img.as_raw()),
                    None => hash_bytes(item.text.as_bytes()),
                };
                LAST_HASH.store(hash, Ordering::SeqCst);
                return Ok(());
            }
            Err(e) => last_err = e,
        }
        if attempt < 2 {
            thread::sleep(Duration::from_millis(50));
        }
    }
    Err(last_err)
}

/// 单次回写系统剪贴板（图片 / 文本）。
fn write_clip_item(item: &ClipItem, rgba: Option<&image::RgbaImage>) -> Result<(), String> {
    let mut clip = arboard::Clipboard::new().map_err(|e| format!("剪贴板不可用: {e}"))?;
    match rgba {
        Some(img) => {
            let data = arboard::ImageData {
                width: img.width() as usize,
                height: img.height() as usize,
                bytes: std::borrow::Cow::Borrowed(img.as_raw()),
            };
            clip.set_image(data)
                .map_err(|e| format!("写入图片失败: {e}"))
        }
        None => clip
            .set_text(item.text.as_str())
            .map_err(|e| format!("写入文本失败: {e}")),
    }
}

/// 清空历史：钉住的条目保留（用户明确钉住的东西不该被「清空」顺手带走）。
#[tauri::command]
pub fn island_clipboard_clear() -> Result<(), String> {
    if let Ok(mut guard) = items_slot().lock() {
        guard.retain(|item| item.pinned);
    }
    LAST_HASH.store(0, Ordering::SeqCst);
    Ok(())
}

/// 岛内操作成功后统一重读摘要，避免并发命令用旧列表覆盖新状态。
#[tauri::command]
pub fn island_clipboard_pin(id: u64, pinned: bool) -> Result<(), String> {
    let mut guard = items_slot()
        .lock()
        .map_err(|_| "剪贴板历史不可用".to_string())?;
    let item = guard
        .iter_mut()
        .find(|item| item.id == id)
        .ok_or_else(|| "剪贴板记录不存在".to_string())?;
    Arc::make_mut(item).pinned = pinned;
    Ok(())
}

#[tauri::command]
pub fn island_clipboard_delete(id: u64) -> Result<(), String> {
    let mut guard = items_slot()
        .lock()
        .map_err(|_| "剪贴板历史不可用".to_string())?;
    guard.retain(|item| item.id != id);
    Ok(())
}

#[tauri::command]
pub fn island_clipboard_set_limit(limit: u32) -> Result<(), String> {
    let next = clamp_limit(limit as usize);
    let mut guard = items_slot()
        .lock()
        .map_err(|_| "剪贴板历史不可用".to_string())?;
    LIMIT.store(next, Ordering::Relaxed);
    prune_to_limit(&mut guard, next);
    Ok(())
}

/// 当前条数上限（页面首次渲染读一次）。
#[tauri::command]
pub fn island_clipboard_limit() -> u32 {
    LIMIT.load(Ordering::Relaxed) as u32
}

/// 只有独立设置窗口改上限时才需要跨窗口通知。
pub(super) fn apply_settings_limit(limit: u32) -> Result<(), String> {
    island_clipboard_set_limit(limit)?;
    if let Some(app) = app_slot().lock().ok().and_then(|slot| slot.clone()) {
        emit(&app);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: u64, pinned: bool) -> ClipItem {
        ClipItem {
            id,
            kind: "text".into(),
            text: format!("t{id}"),
            preview: format!("t{id}"),
            time: id as i64,
            width: 0,
            height: 0,
            pinned,
            png: Arc::default(),
            thumb: Arc::default(),
        }
    }

    fn ids(items: &[Arc<ClipItem>]) -> Vec<u64> {
        items.iter().map(|item| item.id).collect()
    }

    /// 超限时淘汰最旧的未钉住条目，钉住的必须活着
    #[test]
    fn prune_drops_oldest_unpinned_only() {
        let mut items = vec![
            Arc::new(item(4, false)),
            Arc::new(item(3, true)),
            Arc::new(item(2, false)),
            Arc::new(item(1, false)),
        ];
        prune_to_limit(&mut items, 3);
        assert_eq!(ids(&items), vec![4, 3, 2]);
    }

    /// 全部钉住时宁可超出上限，也不能悄悄丢用户钉住的东西
    #[test]
    fn prune_keeps_all_when_everything_pinned() {
        let mut items = vec![
            Arc::new(item(3, true)),
            Arc::new(item(2, true)),
            Arc::new(item(1, true)),
        ];
        prune_to_limit(&mut items, 2);
        assert_eq!(ids(&items), vec![3, 2, 1]);
    }

    /// 展示顺序：钉住的在前，未钉住的相对顺序不变（稳定分区）
    #[test]
    fn display_order_is_stable_partition() {
        let mut items = vec![
            Arc::new(item(4, false)),
            Arc::new(item(3, true)),
            Arc::new(item(2, false)),
            Arc::new(item(1, true)),
        ];
        sort_for_display(&mut items);
        assert_eq!(ids(&items), vec![3, 1, 4, 2]);
    }

    /// 上限夹到 5..=100
    #[test]
    fn limit_is_clamped_to_sane_range() {
        assert_eq!(clamp_limit(1), MIN_LIMIT);
        assert_eq!(clamp_limit(1000), MAX_LIMIT);
        assert_eq!(clamp_limit(42), 42);
    }

    /// begin_write 全程置写计数、不残留暂停标志：写期间轮询必须跳拍
    /// （is_writing 为真），guard drop 后一切复原。
    #[test]
    fn begin_write_marks_writing_and_resumes_polling() {
        assert!(!is_writing(), "测试前提：没有并发写入");
        {
            let _guard = begin_write();
            assert!(is_writing(), "写入期间写计数必须生效");
            assert!(!PAUSED.load(Ordering::SeqCst), "让行标志用完即清");
        }
        assert!(!is_writing(), "guard drop 后写计数必须归零");
    }

    #[test]
    fn history_wire_excludes_full_text_and_image_bytes() {
        let mut text = item(1, false);
        text.text = format!("{} 附件 MixedCase", "文".repeat(10000));
        text.preview = text_preview(&text.text);
        assert!(matches_query(&text, "附件 mixedcase"));
        assert_eq!(text.preview.chars().count(), 80);
        assert_eq!(text_preview("   abc  \n  def "), "abc def");
        let img = image_item(image::RgbaImage::from_pixel(
            400,
            300,
            image::Rgba([3, 7, 11, 255]),
        ))
        .unwrap();
        assert_eq!(image::load_from_memory(&img.thumb).unwrap().width(), 144);
        assert_eq!(image::load_from_memory(&img.png).unwrap().width(), 400);
        let wire = serde_json::to_value([text, img]).unwrap();
        for row in wire.as_array().unwrap() {
            for key in ["text", "image", "png", "thumb"] {
                assert!(row.get(key).is_none());
            }
        }
        assert!(wire.to_string().len() < 1024);
    }

    #[test]
    fn retry_busy_clipboard_or_concurrent_update() {
        assert_eq!(confirmed_sequence(None, None, true), None);
        assert_eq!(confirmed_sequence(Some(5), Some(5), false), None);
        assert_eq!(confirmed_sequence(Some(5), Some(6), true), None);
        assert_eq!(confirmed_sequence(Some(5), Some(5), true), Some(5));
    }
}
